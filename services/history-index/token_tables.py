"""Token tables kept by the cloud archive, and the routes that read them.

Two keepers, each with its own state key, so neither can wipe the other:

* The wire keeper (update_token_wire, state 'tokens_wire_state') counts what the
  archived transactions say: every token issue, send and burn, every wallet's tokens,
  and every pool's history replayed from its confirmed instructions. It is rebuilt
  from block 1 whenever it cannot be trusted, like the other kept tables.
* The mirror keeper (update_token_mirror, state 'tokens_mirror_state') keeps a copy of
  the node's token, pool and launch lists, read a few pages at a time before the
  refresh's writer transaction. A revision change never resets it; a version change
  builds a new generation beside the one being served.

Nothing here writes to the node, and chain text (names, symbols, descriptions) is
stored cut to fixed lengths and never used to load anything.
"""
import base64
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import time
import unicodedata
from urllib.parse import quote
import urllib.request

import wire

# Raise the mirror's number whenever token_fold.json changes on a host that already holds token
# tables: the folded names and symbols kept there were written with the old map. Raise the
# wire's number whenever what a transaction adds to the wire tables changes.
TOKENS_WIRE_VERSION = 4
TOKENS_MIRROR_VERSION = 2
# What the token routes answer, said in coverage (tokens.wire.routes): 2 adds the trades route,
# the symbol list, the last confirmed move, launch outcomes, starters, the oldest-first search
# order and a pool's last 24 hours. A site reads the new parts only where coverage says 2.
TOKEN_ROUTES_VERSION = 2
# The wire keeper's work per refresh, checked between chunks.
WIRE_STEP_BLOCKS = 20_000
WIRE_STEP_TRANSACTIONS = 50_000
# With NODE_SECONDS this is what the token tables may add to a refresh. The two together stay
# under four seconds with room for the chunk in hand when the time is up.
WIRE_STEP_SECONDS = 1.5
WIRE_CHUNK_BLOCKS = 1000
WIRE_CHUNK_TRANSACTIONS = 2000
# More outcome changes than this at once (an offline receipt import, say) rebuild the
# wire tables in steps instead of correcting each one in this refresh.
WIRE_MAX_DIRTY = 10_000
# Pool instructions replayed per refresh; a pool with more left continues next time.
# Past the wire keeper's deadline only REPLAY_MINIMUM more are taken, so replays always
# move on, even while a long rebuild uses the rest of the time.
REPLAY_STEP = 20_000
REPLAY_MINIMUM = 500
# Node reads per refresh, before the writer transaction, in three reserved shares.
NODE_SECONDS = 2
NODE_READS = 30
EXACT_READS = 12
SWEEP_READS = {'tokens': 10, 'pools': 3, 'contracts': 2}
LAUNCH_READS = 3
NODE_TIMEOUT = 3
NODE_BYTES = 256 * 1024
STAGED_ROWS = 5000
SWEEP_LIMIT = 100
NODE_URL = 'http://127.0.0.1:50008'
# A mirrored token named again by a confirmed instruction is read again after about an
# hour (Mainnet makes a block about every three seconds). A confirmed issue or burn changes
# the token's supply, so it is read again whenever its copy is older than that block: as a
# 'supply' read, which takes only the exact reads left after first reads, contract reads
# and the hourly re-reads, so a flood of issues never delays those or the sweep.
REREAD_SLOTS = 1200
# Rows of an older generation deleted per refresh once a newer one is served.
MIRROR_DELETE_ROWS = 10_000
# Request bounds, as for /history/accounts.
QUERY_SECONDS = 2
QUERY_VM_STEPS = 5_000_000
PAGE = 25
TRADES_PAGE = 25
PRICES_PAGE = 500
ADDRESS_PAGE = 10
POOLS_SHOWN = 20
CAP = 1001
META_IDS = 25
# A pool's last 24 hours (recent_window): confirmed swaps counted up to this many, and blocks
# looked at per step while finding the first block of the day.
RECENT_CAP = 10_001
DAY_MS = 86_400_000
BLOCK_PROBE = 8
# Calls kept for a pool from its first one, whether or not a contract_deploy made it: a pool a
# launch makes when it finishes has none, but its trades are calls with these methods.
POOL_METHODS = ('swap_a_to_b', 'swap_b_to_a', 'add_liquidity', 'remove_liquidity')
# Registry rows looked at for one page of tokens no wallet has received yet.
TAIL_SCAN = 20_000
NAME_MAX, SYMBOL_MAX, POLICY_MAX, DESCRIPTION_MAX = 64, 20, 32, 280
XRS, USDC, PRICE_POOL = 'xrs_native', 'xeris_usdc', 'xrs-xusdc-mainnet-v1'

TOKEN_ID = re.compile(r'[A-Za-z0-9_-]{1,128}')
# The node's lists can hold other printable IDs (a space, say). They are mirrored and
# marked odd_id, but never taken from an instruction and never put in a route path.
LISTED_ID = re.compile(r'[\x20-\x7e]{1,128}')
ACCOUNT = re.compile(r'[1-9A-HJ-NP-Za-km-z]{32,44}')
U64 = re.compile(r'(?:0|[1-9][0-9]{0,19})')
U64_MAX = 2**64 - 1
ID_ORDER = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz'

# Launch pools proven from the node's own reads (update_pool_anchors). A pool a launch makes when
# it finishes has an ID of this form, with the launch contract's ID inside it.
LAUNCH_POOL = re.compile(r'lp_([A-Za-z0-9_-]+)_xrs_pool')
LAUNCH_HOLDER = '__launchpad_pool__'
# pool_gate's pool ID for an instruction that could change every launch pool (wXRS moved from
# the launchpad's holder).
EVERY_LAUNCH_POOL = '*'
# Raise when a rule below changes what a proof means: every anchor is then worked out again.
ANCHOR_RULES = 1
STATE_CAP = 64                # candidate states kept while walking back from a read
FEE_EVIDENCE = 10**6          # the fee, in raw units, of a swap that checks a pool's arithmetic
OBS_PER_REFRESH = 64          # node reads of pools kept a refresh
OBS_PENDING_PER_POOL = 3
OBS_EVAL = 128                # reads judged clean or busy a refresh
ANCHOR_POOLS = 8              # pools bound, and pools walked back, a refresh
ANCHOR_STEPS = 20_000         # candidate states stepped back over a refresh
CHECKS = 64                   # confirmations, self-tests and gate checks a refresh
CHECK_CALLS = 2_000           # calls replayed to compare two reads that disagree
ANCHOR_SECONDS = 0.25
OBS_PRUNE = 256
RECHECKS = 1_000              # proofs of another epoch or rules version set to be worked out again a refresh
OLD_EVENTS = 10_000           # events of a replaced stretch deleted a refresh
MATCH_SLOTS = 400             # a replayed pool wants a read when its last match is older than this

WIRE_TABLES = ('token_move', 'token_activity', 'address_token', 'pool_call', 'pool_event', 'pool_replay', 'tokens_dirty',
               'call_index', 'pool_gate')
MIRROR_TABLES = ('token_registry', 'pool_registry', 'token_pool', 'launch', 'token_absent', 'token_unreadable', 'token_queue')
# Node reads of pools and what was proven from them: kept through wire rebuilds, never reset.
ANCHOR_TABLES = ('pool_obs', 'pool_anchor', 'pool_check')
TOKEN_TABLES = WIRE_TABLES + MIRROR_TABLES + ANCHOR_TABLES
SEARCH_PROBE = "CREATE VIRTUAL TABLE temp.fts_probe USING fts5(a, tokenize='trigram')"
# Going back to the code before the token tables (CLOUD-OPERATIONS.txt prints the same
# statements): the search table first, on the host whose SQLite made it, which removes
# its five tables with it; then the plain tables and the two state keys.
GOING_BACK = ('DROP TABLE IF EXISTS token_search; '
              + ' '.join('DROP TABLE IF EXISTS %s;' % name for name in TOKEN_TABLES)
              + " DELETE FROM metadata WHERE key IN ('tokens_wire_state','tokens_mirror_state','tokens_anchor_state',"
              "'cloud_receipt_priority_cursor');")

SCHEMA = '''
CREATE TABLE IF NOT EXISTS token_move(token_id TEXT NOT NULL,slot INTEGER NOT NULL,position INTEGER NOT NULL,ix INTEGER NOT NULL,
  signature TEXT NOT NULL,kind TEXT NOT NULL,from_addr TEXT,to_addr TEXT,amount_raw TEXT NOT NULL,outcome TEXT NOT NULL,
  PRIMARY KEY(token_id,slot DESC,position DESC,ix DESC)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS token_move_slot ON token_move(slot,position,ix);
CREATE INDEX IF NOT EXISTS token_move_unknown ON token_move(slot) WHERE outcome='unknown';
CREATE INDEX IF NOT EXISTS token_move_from ON token_move(from_addr,token_id,slot) WHERE outcome='confirmed';
CREATE INDEX IF NOT EXISTS token_move_to ON token_move(to_addr,token_id,slot) WHERE outcome='confirmed';
CREATE TABLE IF NOT EXISTS token_activity(token_id TEXT PRIMARY KEY,first_seen_slot INTEGER NOT NULL,last_slot INTEGER NOT NULL,
  sends_confirmed INTEGER NOT NULL,sends_all INTEGER NOT NULL,mints_confirmed INTEGER NOT NULL,mint_sum_raw TEXT NOT NULL,
  burns_confirmed INTEGER NOT NULL,burn_sum_raw TEXT NOT NULL,receivers_confirmed INTEGER NOT NULL,last_confirmed_slot INTEGER);
CREATE INDEX IF NOT EXISTS token_activity_receivers ON token_activity(receivers_confirmed DESC,token_id);
CREATE TABLE IF NOT EXISTS address_token(address TEXT NOT NULL,token_id TEXT NOT NULL,first_slot INTEGER NOT NULL,
  last_slot INTEGER NOT NULL,received_moves INTEGER NOT NULL,moves INTEGER NOT NULL,PRIMARY KEY(address,token_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS address_token_order ON address_token(address,first_slot DESC,token_id);
CREATE TABLE IF NOT EXISTS pool_call(pool_id TEXT NOT NULL,slot INTEGER NOT NULL,position INTEGER NOT NULL,ix INTEGER NOT NULL,
  signature TEXT NOT NULL,method TEXT NOT NULL,args TEXT,outcome TEXT NOT NULL,PRIMARY KEY(pool_id,slot,position,ix)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS pool_call_slot ON pool_call(slot,position,ix);
CREATE INDEX IF NOT EXISTS pool_call_unknown ON pool_call(slot) WHERE outcome='unknown';
CREATE INDEX IF NOT EXISTS pool_call_swap ON pool_call(pool_id,slot) WHERE outcome='confirmed' AND method IN ('swap_a_to_b','swap_b_to_a');
CREATE TABLE IF NOT EXISTS pool_event(pool_id TEXT NOT NULL,slot INTEGER NOT NULL,position INTEGER NOT NULL,ix INTEGER NOT NULL,
  signature TEXT,kind TEXT NOT NULL,amount_in TEXT,side TEXT,reserve_a TEXT NOT NULL,reserve_b TEXT NOT NULL,
  total_lp_shares TEXT,PRIMARY KEY(pool_id,slot,position,ix)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS pool_event_slot ON pool_event(slot);
CREATE TABLE IF NOT EXISTS pool_replay(pool_id TEXT PRIMARY KEY,status TEXT NOT NULL,through_slot INTEGER,through_position INTEGER,
  through_ix INTEGER,waiting_signature TEXT,stopped_reason TEXT,token_a TEXT,token_b TEXT,fee_bps INTEGER,reserve_a TEXT,
  reserve_b TEXT,last_event_slot INTEGER NOT NULL,pending INTEGER NOT NULL,waiting_for TEXT,proof TEXT,served_from_slot INTEGER,
  served_from_position INTEGER,served_from_ix INTEGER,served_through_slot INTEGER,served_through_position INTEGER,
  served_through_ix INTEGER,start_from TEXT,start_slot INTEGER,checked_slot INTEGER,launch_id TEXT,cleared_from_slot INTEGER,
  cleared_from_position INTEGER,cleared_from_ix INTEGER,cleared_until_slot INTEGER,sweep INTEGER);
CREATE INDEX IF NOT EXISTS pool_replay_a ON pool_replay(token_a,last_event_slot);
CREATE INDEX IF NOT EXISTS pool_replay_b ON pool_replay(token_b,last_event_slot);
CREATE INDEX IF NOT EXISTS pool_replay_pending ON pool_replay(pool_id) WHERE pending=1;
CREATE TABLE IF NOT EXISTS tokens_dirty(slot INTEGER PRIMARY KEY);
CREATE TABLE IF NOT EXISTS call_index(target TEXT NOT NULL,slot INTEGER NOT NULL,position INTEGER NOT NULL,ix INTEGER NOT NULL,
  signature TEXT NOT NULL,kind TEXT NOT NULL,outcome TEXT NOT NULL,PRIMARY KEY(target,slot,position,ix)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS call_index_slot ON call_index(slot,position,ix);
CREATE TABLE IF NOT EXISTS pool_gate(pool_id TEXT NOT NULL,slot INTEGER NOT NULL,position INTEGER NOT NULL,ix INTEGER NOT NULL,
  signature TEXT NOT NULL,kind TEXT NOT NULL,outcome TEXT NOT NULL,cleared INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(pool_id,slot,position,ix)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS pool_gate_slot ON pool_gate(slot,position,ix);
CREATE TABLE IF NOT EXISTS pool_obs(obs_id INTEGER PRIMARY KEY,pool_id TEXT NOT NULL,refresh INTEGER NOT NULL,source TEXT NOT NULL,
  lo_slot INTEGER NOT NULL,hi_slot INTEGER,node_slot INTEGER NOT NULL,token_a TEXT,token_b TEXT,fee_bps INTEGER,reserve_a TEXT,
  reserve_b TEXT,verdict TEXT NOT NULL,hi_hash TEXT,epoch INTEGER,role TEXT);
CREATE INDEX IF NOT EXISTS pool_obs_pool ON pool_obs(pool_id,obs_id);
CREATE INDEX IF NOT EXISTS pool_obs_pending ON pool_obs(hi_slot) WHERE verdict='pending';
CREATE INDEX IF NOT EXISTS pool_obs_new ON pool_obs(obs_id) WHERE verdict='clean' AND role IS NULL;
CREATE INDEX IF NOT EXISTS pool_obs_spent ON pool_obs(obs_id) WHERE verdict IN ('busy','void') OR role IS NOT NULL;
CREATE TABLE IF NOT EXISTS pool_anchor(pool_id TEXT PRIMARY KEY,launch_id TEXT,status TEXT NOT NULL,reason TEXT,created_slot INTEGER,
  bound_slot INTEGER,bound_position INTEGER,bound_ix INTEGER,anchor_obs INTEGER,check_obs INTEGER,from_kind TEXT,from_slot INTEGER,
  from_position INTEGER,from_ix INTEGER,state_a TEXT,state_b TEXT,fee_bps INTEGER,derive_hi INTEGER,derive_hash TEXT,epoch INTEGER,
  rules_version INTEGER,fails INTEGER NOT NULL DEFAULT 0,work TEXT,h_a TEXT,h_b TEXT,h_equal INTEGER);
CREATE INDEX IF NOT EXISTS pool_anchor_work ON pool_anchor(status) WHERE status IN ('binding','walking','derived','recheck');
CREATE INDEX IF NOT EXISTS pool_anchor_hi ON pool_anchor(derive_hi);
CREATE INDEX IF NOT EXISTS pool_anchor_from ON pool_anchor(from_slot);
CREATE TABLE IF NOT EXISTS pool_check(pool_id TEXT PRIMARY KEY,match_obs INTEGER,match_hi INTEGER,match_hash TEXT,disagree_obs INTEGER,
  disagreements INTEGER NOT NULL DEFAULT 0,diverged INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS token_registry(token_id TEXT NOT NULL,generation INTEGER NOT NULL,name TEXT NOT NULL,symbol TEXT NOT NULL,
  decimals INTEGER,current_supply TEXT,max_supply TEXT,mint_authority TEXT,mint_policy TEXT,created_slot INTEGER,
  fold_symbol TEXT NOT NULL,fold_name TEXT NOT NULL,odd_id INTEGER NOT NULL,rwa_hash TEXT,read_at_slot INTEGER NOT NULL,
  PRIMARY KEY(token_id,generation));
CREATE INDEX IF NOT EXISTS token_registry_newest ON token_registry(generation,created_slot DESC,token_id);
CREATE INDEX IF NOT EXISTS token_registry_symbol ON token_registry(generation,fold_symbol,created_slot DESC,token_id);
DROP INDEX IF EXISTS token_registry_name;
CREATE INDEX IF NOT EXISTS token_registry_name_newest ON token_registry(generation,fold_name,created_slot DESC,token_id);
CREATE INDEX IF NOT EXISTS token_registry_id ON token_registry(generation,token_id COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS token_registry_maker ON token_registry(generation,mint_authority,created_slot DESC,token_id);
CREATE INDEX IF NOT EXISTS token_registry_read ON token_registry(read_at_slot);
CREATE TABLE IF NOT EXISTS pool_registry(pool_id TEXT NOT NULL,generation INTEGER NOT NULL,token_a TEXT,token_b TEXT,
  reserve_a TEXT,reserve_b TEXT,fee_bps INTEGER,is_active INTEGER,read_at_slot INTEGER NOT NULL,created_slot INTEGER,owner TEXT,
  PRIMARY KEY(pool_id,generation));
CREATE INDEX IF NOT EXISTS pool_registry_generation ON pool_registry(generation);
CREATE INDEX IF NOT EXISTS pool_registry_read ON pool_registry(read_at_slot);
CREATE TABLE IF NOT EXISTS token_pool(generation INTEGER NOT NULL,token_id TEXT NOT NULL,pool_id TEXT NOT NULL,quote_token TEXT,
  quote_side_xrs TEXT,read_at_slot INTEGER NOT NULL,PRIMARY KEY(generation,token_id,pool_id));
CREATE INDEX IF NOT EXISTS token_pool_size ON token_pool(generation,token_id,quote_side_xrs DESC,pool_id);
CREATE INDEX IF NOT EXISTS token_pool_read ON token_pool(generation,token_id,read_at_slot);
CREATE TABLE IF NOT EXISTS launch(contract_id TEXT NOT NULL,generation INTEGER NOT NULL,token_id TEXT,creator TEXT,xrs_collected TEXT,
  target TEXT,tokens_remaining TEXT,trade_count INTEGER,finalized INTEGER,dex_pool_id TEXT,description TEXT,
  read_at_slot INTEGER NOT NULL,created_slot INTEGER,owner TEXT,contract_type TEXT,total_supply TEXT,
  PRIMARY KEY(contract_id,generation));
CREATE INDEX IF NOT EXISTS launch_creator ON launch(generation,creator,created_slot DESC,token_id);
CREATE INDEX IF NOT EXISTS launch_token ON launch(generation,token_id);
CREATE INDEX IF NOT EXISTS launch_open ON launch(generation,finalized,read_at_slot);
CREATE INDEX IF NOT EXISTS launch_read ON launch(read_at_slot);
CREATE INDEX IF NOT EXISTS launch_pool ON launch(generation,dex_pool_id);
CREATE TABLE IF NOT EXISTS token_absent(token_id TEXT PRIMARY KEY,absent_at_slot INTEGER NOT NULL,evidence_slot INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS token_unreadable(list TEXT NOT NULL,after TEXT NOT NULL,skipped_id TEXT,at_slot INTEGER NOT NULL,
  PRIMARY KEY(list,after));
CREATE TABLE IF NOT EXISTS token_queue(kind TEXT NOT NULL,id TEXT NOT NULL,slot INTEGER NOT NULL,PRIMARY KEY(kind,id));
'''


def canonical(value):
    return json.dumps(wire.json_safe(value), sort_keys=True, separators=(',', ':'), allow_nan=False)


# ---- Folding names and symbols ------------------------------------------------------

RULES = json.loads(Path(__file__).with_name('token_fold.json').read_text('utf-8'))
_SINGLE = {ord(key): value for key, value in RULES['single'].items()}
_SEQUENCES = [tuple(pair) for pair in RULES['sequences']]


# Characters that draw as nothing: Unicode's Default_Ignorable_Code_Point set (which
# holds the Hangul fillers U+115F, U+1160, U+3164 and U+FFA0 although they are letters)
# and U+2800, the braille blank, a symbol that is not in that set. The site removes the
# same characters before it shows chain text (shownText in src/verified-tokens.mjs).
BLANK = re.compile('[­͏؜ᅟᅠ឴឵᠋-᠏​-‏‪-‮⁠-⁯'
                   '⠀ㅤ︀-️﻿ﾠ￰-￸\U0001bca0-\U0001bca3\U0001d173-\U0001d17a'
                   '\U000e0000-\U000e0fff]')


def searchable(text):
    """The comparison form of chain text as it is stored and searched: the characters that
    draw as nothing are removed first (also after NFKC, which turns U+3164 into U+1160), so a
    name or symbol made only of them folds to '' and can never be found as a blank."""
    if type(text) is not str:
        return ''
    return fold(BLANK.sub('', unicodedata.normalize('NFKC', BLANK.sub('', text))))


def fold(text):
    """The comparison form of a name or symbol, by the steps in token_fold.json."""
    if type(text) is not str:
        return ''
    text = unicodedata.normalize('NFKC', text).lower()
    text = ''.join(c for c in unicodedata.normalize('NFD', text) if not unicodedata.category(c).startswith('M'))
    text = text.translate(_SINGLE)
    text = ''.join(c for c in text if unicodedata.category(c)[0] in 'LN')
    for old, new in _SEQUENCES:
        text = text.replace(old, new)
    return text


# The node lists IDs in the byte order of their UTF-8 text and does not keep them to the
# usual characters (Testnet has IDs with spaces), so one token is read after a cursor that
# leaves no room between itself and the token: the ID with its last character lowered by
# one byte, then the character whose bytes sort above every other, many times over. Only
# an ID that itself holds that run can sort in between, and the exact read looks past those.
TOP, TOP_RUN = '\U0010ffff', 32
# A list cursor: 1 to 256 UTF-16 units of well-formed text with no control characters.
CURSOR_UNITS = 256
_CONTROL = re.compile('[\x00-\x1f\x7f-\x9f]')


def just_below(token_id):
    """The cursor just below token_id, as the site's justBelow: after=<it> starts at token_id.

    Never None; raises ValueError for text that is not a token ID.
    """
    if type(token_id) is not str or not TOKEN_ID.fullmatch(token_id):
        raise ValueError('not a token ID')
    return token_id[:-1] + chr(ord(token_id[-1]) - 1) + TOP * TOP_RUN


def utf16_units(value):
    return sum(2 if ord(c) > 0xFFFF else 1 for c in value)


def is_cursor_text(value):
    """True for a list cursor: any well-formed text of 1 to 256 UTF-16 units, no control characters.

    The node gives the last ID of a page as the cursor of the next, and its IDs are not kept
    to the usual characters, so refusing one would end a sweep at the first odd ID.
    """
    return (type(value) is str and 1 <= len(value) and utf16_units(value) <= CURSOR_UNITS
            and not _CONTROL.search(value) and not any(0xD800 <= ord(c) <= 0xDFFF for c in value))


def sorts_before(a, b):
    """True when a sorts before b in the byte order of their UTF-8 text (the node's list order)."""
    return a.encode('utf-8', 'surrogatepass') < b.encode('utf-8', 'surrogatepass')


# ---- Opening: the search table --------------------------------------------------------

def search_available(db):
    try:
        db.execute(SEARCH_PROBE)
    except sqlite3.Error:
        return False
    db.execute('DROP TABLE temp.fts_probe')
    return True


NAME_INDEX = ('CREATE INDEX IF NOT EXISTS token_registry_name_newest '
              'ON token_registry(generation,fold_name,created_slot DESC,token_id)')


# read_node takes the queue in this order (supply reads last) by walking this index, without
# reading and sorting the whole queue.
QUEUE_INDEX = "CREATE INDEX IF NOT EXISTS token_queue_order ON token_queue(kind='supply')"
QUEUE_ORDER = "SELECT kind,id FROM token_queue ORDER BY kind='supply',rowid LIMIT ?"


# Columns and indexes added to token tables after they were first made: SCHEMA runs only while
# the tables are missing, so an archive that already has them gets these on its next open.
LATER_COLUMNS = (('token_activity', 'last_confirmed_slot', 'INTEGER'), ('launch', 'owner', 'TEXT'),
                 ('launch', 'contract_type', 'TEXT'), ('launch', 'total_supply', 'TEXT'),
                 ('pool_registry', 'created_slot', 'INTEGER'), ('pool_registry', 'owner', 'TEXT'),
                 ('pool_replay', 'cleared_from_slot', 'INTEGER'), ('pool_replay', 'cleared_from_position', 'INTEGER'),
                 ('pool_replay', 'cleared_from_ix', 'INTEGER'), ('pool_replay', 'cleared_until_slot', 'INTEGER'),
                 ('pool_replay', 'sweep', 'INTEGER'))
LATER_INDEXES = {
    'token_registry_name_newest': NAME_INDEX,
    'token_queue_order': QUEUE_INDEX,
    'pool_call_swap': "CREATE INDEX IF NOT EXISTS pool_call_swap ON pool_call(pool_id,slot) WHERE outcome='confirmed' "
                      "AND method IN ('swap_a_to_b','swap_b_to_a')",
    'launch_pool': 'CREATE INDEX IF NOT EXISTS launch_pool ON launch(generation,dex_pool_id)',
    'pool_replay_proven': 'CREATE INDEX IF NOT EXISTS pool_replay_proven ON pool_replay(status,pending) WHERE proof IS NOT NULL',
    'pool_replay_sweep': 'CREATE INDEX IF NOT EXISTS pool_replay_sweep ON pool_replay(pool_id) WHERE sweep=1'}


# The token tables of the release before launch pools were proven (wire 2, mirror 1): an archive
# that holds exactly these opens, and gains the rest (history_index.KNOWN_TABLES lists both sets).
EARLIER_TOKEN_TABLES = ('token_move', 'token_activity', 'address_token', 'pool_call', 'pool_event', 'pool_replay', 'tokens_dirty',
                        'token_registry', 'pool_registry', 'token_pool', 'launch', 'token_absent', 'token_unreadable', 'token_queue')
# Wire tables whose shape changed in a way ALTER TABLE cannot make (pool_event.signature may now be
# null): made again, empty, from SCHEMA. The wire is rebuilt from block 1 anyway.
RESHAPED = ('pool_event', 'pool_replay')


def reshaped(db):
    """True when pool_replay lacks the proof columns or pool_event still requires a signature."""
    replay = {row[1] for row in db.execute('PRAGMA table_info(pool_replay)')}
    event = {row[1]: row[3] for row in db.execute('PRAGMA table_info(pool_event)')}
    return bool(replay) and ('proof' not in replay or bool(event.get('signature')))


def name_index(db):
    """Bring the token tables of an archive made by an earlier build up to this one's shape.

    Gives it the indexes it lacks (the newest-first name index replaces the old one) and the
    columns added since, each as a nullable last column. A wire or mirror built by the earlier
    code is rebuilt anyway, as their version numbers changed with the columns. pool_event and
    pool_replay made before launch pools were proven are made again, empty, with the wire's state
    removed, so the wire is rebuilt into them.
    """
    again = reshaped(db)
    have = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='index' AND name IN (%s)"
                                         % ','.join('?' * len(LATER_INDEXES)), tuple(LATER_INDEXES))}
    missing = [(table, column, kind) for table, column, kind in LATER_COLUMNS
               if column not in {row[1] for row in db.execute('PRAGMA table_info(%s)' % table)}]
    if len(have) == len(LATER_INDEXES) and not missing and not again:
        return
    db.execute('BEGIN IMMEDIATE')
    try:
        if again:
            for table in RESHAPED:
                db.execute('DROP TABLE IF EXISTS %s' % table)
            for statement in SCHEMA.split(';'):
                if any(re.search(r'\b(TABLE IF NOT EXISTS|ON) %s\(' % table, statement) for table in RESHAPED):
                    db.execute(statement)
            db.execute("DELETE FROM metadata WHERE key='tokens_wire_state'")
            missing = [(table, column, kind) for table, column, kind in LATER_COLUMNS
                       if column not in {row[1] for row in db.execute('PRAGMA table_info(%s)' % table)}]
        for table, column, kind in missing:
            db.execute('ALTER TABLE %s ADD COLUMN %s %s' % (table, column, kind))
        for sql in LATER_INDEXES.values():
            db.execute(sql)
        db.execute('DROP INDEX IF EXISTS token_registry_name')
    except BaseException:
        db.rollback()
        raise
    db.commit()


def create_search(db):
    """Create token_search after the derived-table block, only where the probe works.

    Every open with the derived tables comes here, so the name index is brought up to date first.
    """
    name_index(db)
    if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='token_search'").fetchone():
        return True
    if not search_available(db):
        return False
    db.execute('BEGIN IMMEDIATE')
    try:
        db.execute("CREATE VIRTUAL TABLE token_search USING fts5(token_id,symbol,name,tokenize='trigram')")
        # A host that gains FTS5 later fills it from the rows it already has.
        db.execute('INSERT INTO token_search(rowid,token_id,symbol,name) '
                   'SELECT rowid,lower(token_id),fold_symbol,fold_name FROM token_registry')
    except BaseException:
        db.rollback()
        raise
    db.commit()
    return True


def has_search(db):
    return db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='token_search'").fetchone() is not None


# ---- Small helpers ------------------------------------------------------------------

def state_of(index, key):
    try:
        value = json.loads(index.meta(key) or 'null')
    except ValueError:
        return None
    return value if type(value) is dict else None


def tip_of(db):
    return db.execute('SELECT max(slot) FROM blocks').fetchone()[0]


def amount(value):
    """A u64 amount as a decimal string, from a JSON number or a digit string; else None."""
    if type(value) is int and 0 <= value <= U64_MAX:
        return str(value)
    if type(value) is str and U64.fullmatch(value) and int(value) <= U64_MAX:
        return value
    return None


def small(value, low=0, high=2**53 - 1):
    if type(value) is str and value.isascii() and value.isdigit() and len(value) <= 16:
        value = int(value)
    return value if type(value) is int and low <= value <= high else None


def text(value, limit):
    if type(value) is not str:
        return ''
    value = ''.join(c for c in value if unicodedata.category(c) not in ('Cc', 'Cs'))
    return value[:limit]


def instruction_outcomes(tx, count):
    status = tx.get('status')
    if status in ('confirmed', 'failed'):
        return [status] * count
    if status == 'partial':
        try:
            ran = tx['receipt']['evidence']['meta']['instructionOutcomes']
            if len(ran) == count and all(type(item.get('ok')) is bool for item in ran):
                return ['confirmed' if item['ok'] else 'failed' for item in ran]
        except (KeyError, TypeError, AttributeError):
            pass
    return ['unknown'] * count


def decoded_instructions(tx):
    """Each instruction decoded again from its stored bytes, not from the stored fields."""
    result = []
    for position, instruction in enumerate(tx.get('instructions') or []):
        try:
            raw = base64.b64decode(instruction.get('data_base64') or '', validate=True)
            decoded, _ = wire.describe_instruction(raw)
        except (ValueError, TypeError, AttributeError):
            decoded = {'type': 'unparsed_instruction'}
        result.append((position, decoded))
    return result


def queue(db, kind, ident, slot):
    # Only an ID the node's routes can carry is ever read one at a time.
    if type(ident) is not str or not TOKEN_ID.fullmatch(ident):
        return
    db.execute('INSERT OR IGNORE INTO token_queue(kind,id,slot) VALUES(?,?,?)', (kind, ident, slot))


def mirrored_token(db, token_id):
    return db.execute('SELECT max(read_at_slot) FROM token_registry WHERE token_id=?', (token_id,)).fetchone()[0]


def queued(db, token_id):
    return db.execute("SELECT 1 FROM token_queue WHERE kind IN ('token','supply') AND id=? LIMIT 1",
                      (token_id,)).fetchone() is not None


def queue_token(db, token_id, slot, supply=False):
    """Queue an exact read for a token a confirmed instruction names, when it is needed.

    supply: the instruction changed the token's supply (an issue or a burn), so a copy
    read before its block is out of date whatever its age. A token is queued once at a
    time, so the queue never holds more than one row for it.
    """
    read_at = mirrored_token(db, token_id)
    if read_at is not None:
        if slot - read_at > REREAD_SLOTS:
            # The hourly re-read keeps its place ahead of the supply reads: a supply read
            # already waiting for this token is raised to one.
            db.execute("UPDATE token_queue SET kind='token' WHERE kind='supply' AND id=?", (token_id,))
            if not queued(db, token_id):
                queue(db, 'token', token_id, slot)
        elif supply and read_at < slot and not queued(db, token_id):
            queue(db, 'supply', token_id, slot)
        return
    absent = db.execute('SELECT absent_at_slot FROM token_absent WHERE token_id=?', (token_id,)).fetchone()
    if absent is None or slot > absent[0]:
        queue(db, 'token', token_id, slot)


# ---- The wire keeper ---------------------------------------------------------------

KINDS = {'token_mint': 'mint', 'token_transfer': 'send', 'token_burn': 'burn'}
# Wrapping XRS issues wXRS (xrs_native) to the signer and unwrapping burns it from the
# signer, the same raw amount: the instruction names only the amount, and the node's
# receipt names the signer. On Mainnet the wraps less the unwraps equal wXRS's supply.
WRAPS = {'wrap_xrs': 'mint', 'unwrap_xrs': 'burn'}


def participants(kind, sender, receiver):
    """(address, received) pairs of one move; one wallet is counted once per move."""
    found = {}
    if kind in ('send', 'burn') and sender:
        found[sender] = 0
    if kind in ('send', 'mint') and receiver:
        found[receiver] = 1
    return found


class Activity:
    """Running changes to token_activity and address_token, written once per chunk."""

    def __init__(self, db):
        self.db, self.tokens, self.addresses = db, {}, {}

    def token(self, token_id):
        if token_id not in self.tokens:
            row = self.db.execute('SELECT * FROM token_activity WHERE token_id=?', (token_id,)).fetchone()
            self.tokens[token_id] = dict(row) if row else {
                'token_id': token_id, 'first_seen_slot': None, 'last_slot': None, 'sends_confirmed': 0, 'sends_all': 0,
                'mints_confirmed': 0, 'mint_sum_raw': '0', 'burns_confirmed': 0, 'burn_sum_raw': '0',
                'receivers_confirmed': 0, 'last_confirmed_slot': None, 'recount': False}
            self.tokens[token_id].setdefault('recount', False)
            self.tokens[token_id].setdefault('recount_confirmed', False)
        return self.tokens[token_id]

    def address(self, address, token_id):
        key = (address, token_id)
        if key not in self.addresses:
            row = self.db.execute('SELECT * FROM address_token WHERE address=? AND token_id=?', key).fetchone()
            self.addresses[key] = dict(row) if row else {'address': address, 'token_id': token_id, 'first_slot': None,
                                                         'last_slot': None, 'received_moves': 0, 'moves': 0}
            self.addresses[key].setdefault('recount', False)
        return self.addresses[key]

    def apply(self, sign, move, outcome):
        """Add (sign 1) or take back (sign -1) one move counted with this outcome."""
        token_id, kind, slot = move['token_id'], move['kind'], move['slot']
        row = self.token(token_id)
        if sign > 0:
            row['first_seen_slot'] = slot if row['first_seen_slot'] is None else min(row['first_seen_slot'], slot)
            row['last_slot'] = slot if row['last_slot'] is None else max(row['last_slot'], slot)
        else:
            row['recount'] = True
        if kind == 'send':
            row['sends_all'] += sign
        if outcome != 'confirmed':
            return
        last = row['last_confirmed_slot']
        if sign > 0:
            row['last_confirmed_slot'] = slot if last is None else max(last, slot)
        elif last is not None and slot >= last:
            # Only a confirmed move taken back at or above the last one can lower it; failed and
            # unknown moves, and older confirmed ones, never cost a recount.
            row['recount_confirmed'] = True
        raw = int(move['amount_raw'])
        if kind == 'send':
            row['sends_confirmed'] += sign
        elif kind == 'mint':
            row['mints_confirmed'] += sign
            row['mint_sum_raw'] = str(int(row['mint_sum_raw']) + sign * raw)
        else:
            row['burns_confirmed'] += sign
            row['burn_sum_raw'] = str(int(row['burn_sum_raw']) + sign * raw)
        for address, received in participants(kind, move['from_addr'], move['to_addr']).items():
            held = self.address(address, token_id)
            before = held['received_moves']
            held['moves'] += sign
            held['received_moves'] += sign * received
            if sign > 0:
                held['first_slot'] = slot if held['first_slot'] is None else min(held['first_slot'], slot)
                held['last_slot'] = slot if held['last_slot'] is None else max(held['last_slot'], slot)
            else:
                held['recount'] = True
            if before == 0 and held['received_moves'] > 0:
                row['receivers_confirmed'] += 1
            elif before > 0 and held['received_moves'] == 0:
                row['receivers_confirmed'] -= 1

    def write(self):
        db = self.db
        for (address, token_id), held in self.addresses.items():
            if held['moves'] <= 0:
                db.execute('DELETE FROM address_token WHERE address=? AND token_id=?', (address, token_id))
                continue
            if held['recount']:
                # Only a move taken back can lower the edges: two indexed lookups, no scan.
                edges = [db.execute('SELECT min(slot),max(slot) FROM token_move INDEXED BY ' + name + " WHERE outcome='confirmed' AND "
                                    + column + '=? AND token_id=?', (address, token_id)).fetchone()
                         for name, column in (('token_move_from', 'from_addr'), ('token_move_to', 'to_addr'))]
                low = [e[0] for e in edges if e[0] is not None]
                high = [e[1] for e in edges if e[1] is not None]
                if not low:
                    db.execute('DELETE FROM address_token WHERE address=? AND token_id=?', (address, token_id))
                    continue
                held['first_slot'], held['last_slot'] = min(low), max(high)
            db.execute('INSERT OR REPLACE INTO address_token VALUES(?,?,?,?,?,?)', (
                address, token_id, held['first_slot'], held['last_slot'], held['received_moves'], held['moves']))
        for token_id, row in self.tokens.items():
            if row['recount']:
                first, last = db.execute('SELECT min(slot),max(slot) FROM token_move WHERE token_id=?', (token_id,)).fetchone()
                row['first_seen_slot'], row['last_slot'] = first, last
            if row['first_seen_slot'] is None:
                db.execute('DELETE FROM token_activity WHERE token_id=?', (token_id,))
                continue
            if row['recount_confirmed']:
                # Down the primary key from the newest move to the first confirmed one.
                found = db.execute("SELECT slot FROM token_move WHERE token_id=? AND outcome='confirmed' "
                                   'ORDER BY slot DESC,position DESC,ix DESC LIMIT 1', (token_id,)).fetchone()
                row['last_confirmed_slot'] = found[0] if found else None
            db.execute('INSERT OR REPLACE INTO token_activity(token_id,first_seen_slot,last_slot,sends_confirmed,sends_all,'
                       'mints_confirmed,mint_sum_raw,burns_confirmed,burn_sum_raw,receivers_confirmed,last_confirmed_slot) '
                       'VALUES(?,?,?,?,?,?,?,?,?,?,?)', (
                           token_id, row['first_seen_slot'], row['last_slot'], row['sends_confirmed'], row['sends_all'],
                           row['mints_confirmed'], row['mint_sum_raw'], row['burns_confirmed'], row['burn_sum_raw'],
                           row['receivers_confirmed'], row['last_confirmed_slot']))
        self.tokens.clear()
        self.addresses.clear()


def call_arguments(decoded):
    """The amounts a pool call names: JSON arguments, or two little-endian u64 for a swap."""
    args = decoded.get('args_json')
    found = {}
    if type(args) is dict:
        for key in ('amount', 'min_output', 'amount_a', 'amount_b', 'min_amount_a', 'min_amount_b'):
            value = amount(args.get(key))
            if value is not None:
                found[key] = value
        return found
    try:
        raw = base64.b64decode(decoded.get('args_base64') or '', validate=True)
    except (ValueError, TypeError):
        return found
    if len(raw) == 16 and str(decoded.get('method', '')).startswith('swap_'):
        found['amount'] = str(int.from_bytes(raw[:8], 'little'))
        found['min_output'] = str(int.from_bytes(raw[8:], 'little'))
    return found


def deploy_arguments(decoded):
    try:
        params = json.loads(decoded.get('params_json') or '')
    except (ValueError, TypeError, RecursionError):
        return None
    if type(params) is not dict:
        return None
    a, b = params.get('token_a'), params.get('token_b')
    values = {'token_a': a, 'token_b': b, 'amount_a': amount(params.get('amount_a')),
              'amount_b': amount(params.get('amount_b')), 'fee_bps': small(params.get('fee_bps'), 0, 9999)}
    if not all(type(v) is str and TOKEN_ID.fullmatch(v) for v in (a, b)) or None in values.values():
        return None
    return values


def launch_of(pool_id):
    """The launch contract a launch pool's ID names, or None for any other ID."""
    found = LAUNCH_POOL.fullmatch(pool_id) if type(pool_id) is str else None
    return found.group(1) if found and len(found.group(1)) <= 128 else None


def pool_of_launch(contract_id):
    pool = 'lp_%s_xrs_pool' % contract_id
    return pool if len(pool) <= 128 and launch_of(pool) == contract_id else None


def touch_anchor(db, pool_id):
    """A launch pool to be bound: a new row, or one found unbound read again (its reads changed)."""
    if launch_of(pool_id) is None:
        return
    db.execute("INSERT OR IGNORE INTO pool_anchor(pool_id,status) VALUES(?,'binding')", (pool_id,))
    db.execute("UPDATE pool_anchor SET status='binding',reason=NULL WHERE pool_id=? AND status='unprovable' AND reason='not_bound'",
               (pool_id,))


def bound_launch(db, contract_id):
    """The launch pool bound to this launch contract, with the block it was created at; else None."""
    pool = pool_of_launch(contract_id)
    if pool is None:
        return None
    row = db.execute('SELECT created_slot FROM pool_anchor WHERE pool_id=? AND launch_id=?', (pool, contract_id)).fetchone()
    return (pool, row[0]) if row and row[0] is not None else None


def add_gate(db, pool_id, slot, position, ix, signature, kind, outcome):
    db.execute('INSERT OR IGNORE INTO pool_gate(pool_id,slot,position,ix,signature,kind,outcome) VALUES(?,?,?,?,?,?,?)',
               (pool_id, slot, position, ix, signature, kind, outcome))
    # A proven replay looks again: it stops at the gate. A replay already waiting looks again when
    # what it waits for arrives, and one already marked needs nothing more, so a run of moves from
    # the launchpad's holder marks each running replay once (by the pool_replay_proven index).
    if pool_id == EVERY_LAUNCH_POOL:
        db.execute("UPDATE pool_replay SET pending=1 WHERE proof IS NOT NULL AND status='running' AND pending=0")
    else:
        db.execute("UPDATE pool_replay SET pending=1 WHERE pool_id=? AND proof IS NOT NULL AND status!='stopped'", (pool_id,))


def known_contract(db, contract_id):
    """A contract this archive knows the kind of: a pool (replayed, listed or a launch's) or a launch.

    A pool_replay row alone is not enough: any call with a pool's method, failed ones included,
    keeps a stopped 'no_deploy' row for its contract, whatever that contract is. An ID shaped like a
    launch's pool is one only while no deploy to it went through (a launch makes its pool without
    one, and anyone can send one to such an ID with a program of their own)."""
    return ((launch_of(contract_id) is not None
             and db.execute("SELECT 1 FROM call_index WHERE target=? AND kind='deploy' AND outcome!='failed' LIMIT 1",
                            (contract_id,)).fetchone() is None)
            or db.execute("SELECT 1 FROM pool_replay WHERE pool_id=? AND (proof IS NOT NULL OR NOT (status='stopped' "
                          "AND stopped_reason IN ('no_deploy','not_proven')))", (contract_id,)).fetchone() is not None
            or db.execute('SELECT 1 FROM pool_registry WHERE pool_id=? LIMIT 1', (contract_id,)).fetchone() is not None
            or db.execute('SELECT 1 FROM launch WHERE contract_id=? LIMIT 1', (contract_id,)).fetchone() is not None)


def index_instruction(db, tx, slot, position, ix, decoded, outcome, state):
    """call_index and pool_gate rows of one instruction.

    call_index keeps every contract call and deploy, and every move whose sender or receiver is
    no wallet address (a contract or a holder such as the launchpad's). pool_gate keeps, for launch
    pools, each instruction that could change one without being a call to it: a move to or from
    the pool or its launch, a call to its launch at or after the pool's creation (written here once
    the pool is bound, and from call_index when it is bound), and a move of its token or of wXRS
    from the launchpad's holder.
    """
    kind, signature = decoded.get('type'), tx['signature']
    if kind in ('contract_call', 'contract_deploy'):
        contract = decoded.get('contract_id')
        if type(contract) is not str or not TOKEN_ID.fullmatch(contract):
            return
        db.execute('INSERT OR IGNORE INTO call_index VALUES(?,?,?,?,?,?,?)',
                   (contract, slot, position, ix, signature, 'call' if kind == 'contract_call' else 'deploy', outcome))
        bound = bound_launch(db, contract)
        if bound and slot >= bound[1]:
            add_gate(db, bound[0], slot, position, ix, signature, 'launch_call', outcome)
        if kind == 'contract_call' and not known_contract(db, contract):
            state['unknown_call'] = (slot, position, ix, signature, outcome)
        return
    if kind not in KINDS and kind != 'native_transfer':
        return
    token = XRS if kind == 'native_transfer' else decoded.get('token_id')
    if type(token) is str and token.startswith('lp_') and TOKEN_ID.fullmatch(token):
        state['lp_tokens'].add(token)
    for end in ('from', 'to'):
        target = decoded.get(end)
        if type(target) is not str or ACCOUNT.fullmatch(target) or not TOKEN_ID.fullmatch(target):
            continue
        db.execute('INSERT OR IGNORE INTO call_index VALUES(?,?,?,?,?,?,?)', (target, slot, position, ix, signature, 'move', outcome))
        if launch_of(target):
            add_gate(db, target, slot, position, ix, signature, 'pool_move', outcome)
        bound = bound_launch(db, target)
        if bound:
            add_gate(db, bound[0], slot, position, ix, signature, 'launch_move', outcome)
        # Only a move out of the launchpad's holder can come from a change to a launch pool; a
        # move into it, which anyone can send, changes no pool's reserves.
        if target == LAUNCH_HOLDER and end == 'from':
            if token == XRS:
                add_gate(db, EVERY_LAUNCH_POOL, slot, position, ix, signature, 'holder_move', outcome)
            elif type(token) is str and launch_of(token + '_xrs_pool'):
                add_gate(db, token + '_xrs_pool', slot, position, ix, signature, 'holder_move', outcome)


def ingest(db, tx, slot, position, activity, touched, state):
    """Record one transaction's token moves and pool instructions."""
    instructions = decoded_instructions(tx)
    outcomes = instruction_outcomes(tx, len(instructions))
    moves = []
    found = {'unknown_call': None, 'lp_tokens': set()}
    for ix, decoded in instructions:
        index_instruction(db, tx, slot, position, ix, decoded, outcomes[ix], found)
    if found['unknown_call']:
        # A program the archive does not know, in a transaction that moves a launch token: it
        # could have changed that token's pool, so the pool's history waits for a read there.
        at = found['unknown_call']
        for token in sorted(found['lp_tokens']):
            if launch_of(token + '_xrs_pool'):
                add_gate(db, token + '_xrs_pool', at[0], at[1], at[2], at[3], 'program', at[4])

    def add(token_id, ix, kind, sender, receiver, raw, outcome):
        move = {'token_id': token_id, 'slot': slot, 'position': position, 'ix': ix, 'signature': tx['signature'],
                'kind': kind, 'from_addr': sender if type(sender) is str and ACCOUNT.fullmatch(sender) else None,
                'to_addr': receiver if type(receiver) is str and ACCOUNT.fullmatch(receiver) else None,
                'amount_raw': raw, 'outcome': outcome}
        moves.append(move)
        activity.apply(1, move, outcome)
        if outcome == 'confirmed':
            queue_token(db, token_id, slot, supply=kind != 'send')

    for ix, decoded in instructions:
        kind, outcome = decoded.get('type'), outcomes[ix]
        if kind in KINDS:
            token_id = decoded.get('token_id')
            raw = amount(decoded.get('amount_raw'))
            if type(token_id) is not str or not TOKEN_ID.fullmatch(token_id) or raw is None:
                state['odd_ids'] += 1
                continue
            add(token_id, ix, KINDS[kind], decoded.get('from'), decoded.get('to'), raw, outcome)
        elif kind in WRAPS:
            signer, raw = tx.get('signer'), amount(decoded.get('amount_raw'))
            if type(signer) is not str or not ACCOUNT.fullmatch(signer) or raw is None:
                continue
            wrap = WRAPS[kind] == 'mint'
            add(XRS, ix, WRAPS[kind], None if wrap else signer, signer if wrap else None, raw, outcome)
        elif kind == 'contract_deploy':
            contract = decoded.get('contract_id')
            if type(contract) is not str or not TOKEN_ID.fullmatch(contract):
                continue
            queue(db, 'contract', contract, slot)
            if str(decoded.get('contract_type', '')).lower() != 'swap':
                continue
            params = deploy_arguments(decoded)
            record_call(db, contract, slot, position, ix, tx['signature'], '__deploy__', params, outcome, touched)
            if params and outcome == 'confirmed':
                for token_id in (params['token_a'], params['token_b']):
                    queue_token(db, token_id, slot)
        elif kind == 'contract_call':
            contract, method = decoded.get('contract_id'), decoded.get('method')
            if type(contract) is not str or not TOKEN_ID.fullmatch(contract) or type(method) is not str:
                continue
            # A pool's calls are kept from its first one: a deployed pool's, and also those of a
            # pool a launch made when it finished (no deploy), known by a pool method, by a launch
            # pool's ID, or as the pool a mirrored launch names.
            if (db.execute('SELECT 1 FROM pool_replay WHERE pool_id=?', (contract,)).fetchone()
                    or method in POOL_METHODS or launch_of(contract)
                    or (type(state.get('serving')) is int and db.execute(
                        'SELECT 1 FROM launch INDEXED BY launch_pool WHERE generation=? AND dex_pool_id=? LIMIT 1',
                        (state['serving'], contract)).fetchone())):
                record_call(db, contract, slot, position, ix, tx['signature'], method[:64], call_arguments(decoded),
                            outcome, touched)
            if outcome == 'confirmed' and (
                    db.execute('SELECT 1 FROM pool_replay WHERE pool_id=?', (contract,)).fetchone()
                    or db.execute('SELECT 1 FROM pool_registry WHERE pool_id=? LIMIT 1', (contract,)).fetchone()
                    or db.execute('SELECT 1 FROM launch WHERE contract_id=? LIMIT 1', (contract,)).fetchone()):
                queue(db, 'contract', contract, slot)
    if moves:
        db.executemany('INSERT INTO token_move VALUES(?,?,?,?,?,?,?,?,?,?)', [
            (m['token_id'], m['slot'], m['position'], m['ix'], m['signature'], m['kind'], m['from_addr'], m['to_addr'],
             m['amount_raw'], m['outcome']) for m in moves])
        state['move_rows'] += len(moves)


def record_call(db, pool, slot, position, ix, signature, method, args, outcome, touched):
    """Keep one call to a pool. A pool first met by a call other than its deploy (a launch's pool,
    or a contract that is no pool at all) is kept stopped, 'no_deploy': its calls are counted, but
    without its starting reserves nothing can be replayed. A deploy met later starts its replay.

    A deploy counts only when it did not fail: anyone can send a failed deploy to a launch pool's
    predictable ID, and the confirmed swaps before it must not be replayed as if no pool existed.
    A deploy whose outcome is not known yet counts until it fails (the outcome change sets the
    replay again, by reset_replay)."""
    db.execute('INSERT INTO pool_call VALUES(?,?,?,?,?,?,?,?)', (
        pool, slot, position, ix, signature, method, None if args is None else canonical(args), outcome))
    if launch_of(pool) and outcome == 'confirmed':
        # A launch pool met by a call that went through: bound once the node's reads of it and its
        # launch agree. Anyone can send calls that fail to any ID, and those must not queue bindings
        # and reads ahead of a real launch's pool (which a read of its launch or of itself also finds).
        db.execute("INSERT OR IGNORE INTO pool_anchor(pool_id,status) VALUES(?,'binding')", (pool,))
    row = db.execute('SELECT status,stopped_reason FROM pool_replay WHERE pool_id=?', (pool,)).fetchone()
    tokens = (args or {}) if method == '__deploy__' else {}
    deployed = method == '__deploy__' and outcome != 'failed'
    if row is None and deployed:
        db.execute('INSERT INTO pool_replay(pool_id,status,token_a,token_b,last_event_slot,pending) VALUES(?,?,?,?,?,1)',
                   (pool, 'running', tokens.get('token_a'), tokens.get('token_b'), slot))
    elif row is None:
        db.execute("INSERT INTO pool_replay(pool_id,status,stopped_reason,last_event_slot,pending) "
                   "VALUES(?,'stopped','no_deploy',?,0)", (pool, slot))
    elif deployed and tuple(row) == ('stopped', 'no_deploy'):
        # Calls came before the deploy: replay from the start.
        db.execute("UPDATE pool_replay SET status='running',through_slot=NULL,through_position=NULL,through_ix=NULL,"
                   'waiting_signature=NULL,stopped_reason=NULL,token_a=?,token_b=?,fee_bps=NULL,reserve_a=NULL,reserve_b=NULL,'
                   'last_event_slot=max(last_event_slot,?),pending=1 WHERE pool_id=?',
                   (tokens.get('token_a'), tokens.get('token_b'), slot, pool))
    else:
        db.execute('UPDATE pool_replay SET last_event_slot=max(last_event_slot,?),pending=1 WHERE pool_id=?', (slot, pool))
    touched.add(pool)


def key_of(row, prefix=''):
    return (row[prefix + 'slot'], row[prefix + 'position'], row[prefix + 'ix'])


UNSERVED = ("status='stopped',stopped_reason='not_proven',through_slot=NULL,through_position=NULL,through_ix=NULL,"
            'waiting_signature=NULL,waiting_for=NULL,proof=NULL,served_from_slot=NULL,served_from_position=NULL,'
            'served_from_ix=NULL,served_through_slot=NULL,served_through_position=NULL,served_through_ix=NULL,start_from=NULL,'
            'start_slot=NULL,checked_slot=NULL,launch_id=NULL,fee_bps=NULL,reserve_a=NULL,reserve_b=NULL,pending=0,'
            'cleared_from_slot=NULL,cleared_from_position=NULL,cleared_from_ix=NULL,cleared_until_slot=NULL,sweep=NULL')


def unserve(db, pool):
    """A launch pool's history is no longer proven: nothing of it is served, and its events go."""
    db.execute('DELETE FROM pool_event WHERE pool_id=?', (pool,))
    db.execute('UPDATE pool_replay SET ' + UNSERVED + ' WHERE pool_id=?', (pool,))
    # Gates cleared by reads compared with that history are not taken as cleared any more.
    db.execute('UPDATE pool_gate SET cleared=0 WHERE pool_id=? AND cleared=1', (pool,))


def recheck(db, pool):
    """Work a pool's proof out again from its reads, serving nothing of it until then."""
    db.execute("UPDATE pool_anchor SET status='recheck',reason=NULL WHERE pool_id=? AND status IN ('walking','derived','confirmed')",
               (pool,))
    unserve(db, pool)


def anchored(db, pool):
    """True for a launch pool whose replay starts at a proven point, or whose proof is under way."""
    row = db.execute('SELECT proof FROM pool_replay WHERE pool_id=?', (pool,)).fetchone()
    if row and row[0] is not None:
        return True
    return db.execute("SELECT 1 FROM pool_anchor WHERE pool_id=? AND status IN ('derived','confirmed')", (pool,)).fetchone() is not None


def cleared_range(db, pool):
    """The gates of every launch pool that a read cleared for this pool: those with
    cleared_from < key and slot < cleared_until (one range, kept on its replay), or None."""
    row = db.execute('SELECT cleared_from_slot,cleared_from_position,cleared_from_ix,cleared_until_slot FROM pool_replay '
                     'WHERE pool_id=?', (pool,)).fetchone()
    if row is None or row[0] is None or row[3] is None:
        return None
    return (row[0], row[1], row[2]), row[3]


GATE_RANGE = ("SELECT * FROM pool_gate WHERE pool_id=? AND (slot,position,ix)>(?,?,?) AND (slot,position,ix)<(?,?,?) "
              "AND outcome!='failed' AND cleared=0 ORDER BY slot %s,position %s,ix %s LIMIT ?")


def gates_between(db, pool, after, before, limit=None, newest=False):
    """The gates of a launch pool with after < key < before that did not fail and are not cleared,
    in key order (the newest first with newest): its own, and those of every launch pool outside
    the range a read cleared for it. Each is one indexed range, so cleared gates are never read."""
    order = ('DESC',) * 3 if newest else ('ASC',) * 3
    take = -1 if limit is None else limit
    ranges = [(pool, after, before)]
    cleared = cleared_range(db, pool)
    if cleared is None:
        ranges.append((EVERY_LAUNCH_POOL, after, before))
    else:
        start, until = cleared
        # Below the cleared range: after < key <= start.
        if after < start:
            ranges.append((EVERY_LAUNCH_POOL, after, min(before, (start[0], start[1], start[2] + 1))))
        # Above it: slot >= until.
        ranges.append((EVERY_LAUNCH_POOL, max(after, (until - 1, 2**62, 2**62)), before))
    found = []
    for ident, low, high in ranges:
        if low < high:
            found.extend(db.execute(GATE_RANGE % order, (ident, *low, *high, take)).fetchall())
    found.sort(key=key_of, reverse=newest)
    return found if limit is None else found[:limit]


def last_gate(db, pool, after, before):
    """The last gate of a launch pool with after < key < before (as gates_between), or None."""
    found = gates_between(db, pool, after, before, limit=1, newest=True)
    return found[0] if found else None


NEVER = (2**53, 0, 0)


def next_gate(db, pool, after):
    found = gates_between(db, pool, after, NEVER, limit=1)
    return found[0] if found else None


def reset_replay(db, pool):
    """Set a pool's replay back to its last kept event; the calls after it are replayed again."""
    replay = db.execute('SELECT proof FROM pool_replay WHERE pool_id=?', (pool,)).fetchone()
    if replay and replay[0] is not None:
        # A launch pool's proven stretch: back to its last event, never before its first row.
        start = db.execute('SELECT from_slot,from_position,from_ix FROM pool_anchor WHERE pool_id=?', (pool,)).fetchone()
        last = None if start is None or start[0] is None else db.execute(
            'SELECT * FROM pool_event WHERE pool_id=? AND (slot,position,ix)>=(?,?,?) ORDER BY slot DESC,position DESC,ix DESC LIMIT 1',
            (pool, *start)).fetchone()
        if last is None:
            recheck(db, pool)
            return
        db.execute("UPDATE pool_replay SET status='running',through_slot=?,through_position=?,through_ix=?,waiting_signature=NULL,"
                   'waiting_for=NULL,stopped_reason=NULL,reserve_a=?,reserve_b=?,pending=1 WHERE pool_id=?',
                   (*key_of(last), last['reserve_a'], last['reserve_b'], pool))
        return
    if not db.execute('SELECT 1 FROM pool_call WHERE pool_id=? LIMIT 1', (pool,)).fetchone():
        db.execute('DELETE FROM pool_replay WHERE pool_id=?', (pool,))
        db.execute('DELETE FROM pool_event WHERE pool_id=?', (pool,))
        return
    if not db.execute("SELECT 1 FROM pool_call WHERE pool_id=? AND method='__deploy__' AND outcome!='failed' LIMIT 1",
                      (pool,)).fetchone():
        # Its calls are kept but no deploy made it (a launch's pool): it stays not replayed.
        db.execute('DELETE FROM pool_event WHERE pool_id=?', (pool,))
        db.execute("UPDATE pool_replay SET status='stopped',through_slot=NULL,through_position=NULL,through_ix=NULL,"
                   "waiting_signature=NULL,stopped_reason='no_deploy',token_a=NULL,token_b=NULL,fee_bps=NULL,reserve_a=NULL,"
                   'reserve_b=NULL,last_event_slot=(SELECT max(slot) FROM pool_call WHERE pool_id=?),pending=0 WHERE pool_id=?',
                   (pool, pool))
        return
    last = db.execute('SELECT * FROM pool_event WHERE pool_id=? ORDER BY slot DESC,position DESC,ix DESC LIMIT 1',
                      (pool,)).fetchone()
    newest = db.execute('SELECT max(slot) FROM pool_call WHERE pool_id=?', (pool,)).fetchone()[0]
    if last is None:
        db.execute('UPDATE pool_replay SET status=?,through_slot=NULL,through_position=NULL,through_ix=NULL,'
                   'waiting_signature=NULL,stopped_reason=NULL,fee_bps=NULL,reserve_a=NULL,reserve_b=NULL,'
                   'last_event_slot=?,pending=1 WHERE pool_id=?', ('running', newest, pool))
    else:
        db.execute('UPDATE pool_replay SET status=?,through_slot=?,through_position=?,through_ix=?,waiting_signature=NULL,'
                   'stopped_reason=NULL,reserve_a=?,reserve_b=?,last_event_slot=?,pending=1 WHERE pool_id=?',
                   ('running', last['slot'], last['position'], last['ix'], last['reserve_a'], last['reserve_b'], newest, pool))


def swap_output(reserve_in, reserve_out, amount_in, fee_bps):
    """Constant product with the fee taken from the input: the fee is rounded down on its
    own, so a very small input can pay no fee at all, and the output is rounded down.

    This is the rule that lands on the node's reserves for every swap on Mainnet,
    including the 141-unit swap at block 192,727, where rounding the input after the
    fee instead would pay 9,835,629 rather than the node's 9,905,883.
    """
    net = amount_in - amount_in * fee_bps // 10_000
    return reserve_out * net // (reserve_in + net)


def replay_pools(db, budget, deadline=None):
    """Replay pools with instructions left, in pool order, within budget instructions."""
    pending = [row[0] for row in db.execute('SELECT pool_id FROM pool_replay WHERE pending=1 ORDER BY pool_id')]
    used = 0
    for pool in pending:
        late = deadline is not None and time.monotonic() >= deadline
        left = min(budget, REPLAY_MINIMUM) - used if late else budget - used
        if left <= 0:
            break
        used += replay_pool(db, pool, left)


def replay_pool(db, pool, budget):
    r = dict(db.execute('SELECT * FROM pool_replay WHERE pool_id=?', (pool,)).fetchone())
    if r['status'] == 'stopped':
        db.execute('UPDATE pool_replay SET pending=0 WHERE pool_id=?', (pool,))
        return 0
    after = (r['through_slot'], r['through_position'], r['through_ix']) if r['through_slot'] is not None else (-1, -1, -1)
    # A launch pool's replay never passes a gate: what it could have changed is known only from a read.
    gate = next_gate(db, pool, after) if r['proof'] is not None else None
    rows = db.execute('SELECT * FROM pool_call WHERE pool_id=? AND (slot,position,ix)>(?,?,?) ORDER BY slot,position,ix LIMIT ?',
                      (pool, *after, budget + 1)).fetchall()
    reserves = None if r['reserve_a'] is None else [int(r['reserve_a']), int(r['reserve_b'])]
    fee, status, waiting, reason, used, waiting_for = r['fee_bps'], 'running', None, None, 0, None
    for row in rows[:budget]:
        if gate is not None and key_of(row) > key_of(gate):
            status, waiting, waiting_for = 'waiting', gate['signature'], 'check'
            break
        used += 1
        if row['outcome'] == 'unknown':
            # Nothing past an instruction whose outcome is not known yet is written.
            status, waiting, waiting_for = 'waiting', row['signature'], 'outcome'
            break
        position = (row['slot'], row['position'], row['ix'])
        if row['outcome'] == 'failed':
            after = position
            continue
        args = json.loads(row['args']) if row['args'] else None
        event, reason, before = None, None, None if reserves is None else list(reserves)
        if row['method'] == '__deploy__':
            if reserves is not None:
                reason = 'created_twice'
            elif args is None:
                reason = 'unreadable_deploy'
            else:
                reserves, fee = [int(args['amount_a']), int(args['amount_b'])], args['fee_bps']
                event = ('pool_created', None, None)
        elif reserves is None:
            reason = 'not_created'
        elif row['method'] == 'add_liquidity':
            # The pool takes exactly the amounts asked only when the minimums equal them;
            # anything else needs the contract's own share rule, which is not documented.
            if not args or any(k not in args for k in ('amount_a', 'amount_b', 'min_amount_a', 'min_amount_b')) \
                    or args['min_amount_a'] != args['amount_a'] or args['min_amount_b'] != args['amount_b']:
                reason = 'liquidity_rule'
            else:
                reserves = [reserves[0] + int(args['amount_a']), reserves[1] + int(args['amount_b'])]
                event = ('liquidity_added', None, None)
        elif row['method'] in ('swap_a_to_b', 'swap_b_to_a'):
            if not args or 'amount' not in args or 'min_output' not in args:
                reason = 'unreadable_arguments'
            else:
                value, side = int(args['amount']), 'a' if row['method'] == 'swap_a_to_b' else 'b'
                given, taken = (0, 1) if side == 'a' else (1, 0)
                out = swap_output(reserves[given], reserves[taken], value, fee)
                if out < int(args['min_output']):
                    reason = 'below_minimum'
                else:
                    reserves[given] += value
                    reserves[taken] -= out
                    event = ('swap', str(value), side)
        else:
            # A method whose effect is not documented (remove_liquidity among them).
            reason = 'unknown_method'
        if reason is None and not (0 < reserves[0] <= U64_MAX and 0 < reserves[1] <= U64_MAX):
            reason = 'out_of_range'
        if reason:
            status = 'stopped'
            break
        after = position
        if event[0] != 'pool_created' and reserves == before:
            # A confirmed swap or deposit that moved nothing (an amount of 0) is no event:
            # every row of a pool's history changes its reserves.
            continue
        db.execute('INSERT INTO pool_event VALUES(?,?,?,?,?,?,?,?,?,?,?)', (
            pool, row['slot'], row['position'], row['ix'], row['signature'], event[0], event[1], event[2],
            str(reserves[0]), str(reserves[1]), None))
    if status == 'running' and gate is not None and len(rows) <= budget:
        # Every call before the gate is replayed: the history waits there for a read.
        status, waiting, waiting_for = 'waiting', gate['signature'], 'check'
    done = status != 'running' or len(rows) <= budget
    db.execute('UPDATE pool_replay SET status=?,through_slot=?,through_position=?,through_ix=?,waiting_signature=?,'
               'stopped_reason=?,fee_bps=?,reserve_a=?,reserve_b=?,pending=?,waiting_for=? WHERE pool_id=?', (
                   status, None if after[0] < 0 else after[0], None if after[0] < 0 else after[1],
                   None if after[0] < 0 else after[2], waiting, reason, fee,
                   None if reserves is None else str(reserves[0]), None if reserves is None else str(reserves[1]),
                   0 if done else 1, waiting_for, pool))
    return max(used, 1)


def reorganised(db, slot):
    """Blocks above slot were replaced: proofs that read or started above it are worked out again,
    reads whose window reaches above it are judged again on the new blocks (never deleted), and
    matches above it are forgotten. A read whose window starts above it may show the pool after
    calls of the replaced blocks, so it proves nothing on the new ones ('void')."""
    pools = {row[0] for row in db.execute(
        'SELECT pool_id FROM pool_anchor WHERE derive_hi>? UNION SELECT pool_id FROM pool_anchor WHERE from_slot>? '
        'UNION SELECT pool_id FROM pool_replay WHERE served_through_slot>?', (slot, slot, slot))}
    for pool in sorted(pools):
        recheck(db, pool)
    db.execute("UPDATE pool_obs SET verdict='void',hi_hash=NULL,role=NULL WHERE lo_slot>?", (slot,))
    db.execute("UPDATE pool_obs SET verdict='pending',hi_hash=NULL,role=NULL WHERE hi_slot>? AND lo_slot<=?", (slot, slot))
    db.execute('UPDATE pool_check SET match_obs=NULL,match_hi=NULL,match_hash=NULL WHERE match_hi>?', (slot,))
    # Gates of every launch pool in the new blocks were never cleared.
    db.execute('UPDATE pool_replay SET cleared_from_slot=NULL,cleared_from_position=NULL,cleared_from_ix=NULL,cleared_until_slot=NULL '
               'WHERE cleared_from_slot>?', (slot,))
    db.execute('UPDATE pool_replay SET cleared_until_slot=? WHERE cleared_until_slot>?', (slot + 1, slot + 1))


def gate_outcome_changed(db, pool, slot, old, new):
    """A gate's outcome changed: replays waiting at it look again, and proofs that read past it are
    worked out again, unless it was not known and went through. No proof changes then: the walk
    back stops at every gate that did not fail, so a proof that read past this one was made from
    a state at or after it, and the walk would stop there again."""
    if old == 'unknown' and new == 'confirmed':
        if pool == EVERY_LAUNCH_POOL:
            db.execute("UPDATE pool_replay SET pending=1 WHERE proof IS NOT NULL AND status='waiting'")
        else:
            db.execute('UPDATE pool_replay SET pending=1 WHERE pool_id=? AND proof IS NOT NULL', (pool,))
        return
    if pool == EVERY_LAUNCH_POOL:
        for (found,) in db.execute('SELECT pool_id FROM pool_anchor WHERE derive_hi>=?', (slot,)).fetchall():
            recheck(db, found)
        db.execute("UPDATE pool_replay SET pending=1 WHERE proof IS NOT NULL AND status='waiting'")
        return
    proven = db.execute('SELECT derive_hi FROM pool_anchor WHERE pool_id=?', (pool,)).fetchone()
    if proven and proven[0] is not None and proven[0] >= slot:
        recheck(db, pool)
    db.execute('UPDATE pool_replay SET pending=1 WHERE pool_id=? AND proof IS NOT NULL', (pool,))


def proofs_hold(db):
    """Before a launch pool's replay goes on, the block its proof read at is still the one kept."""
    for row in db.execute('SELECT a.pool_id,a.derive_hi,a.derive_hash FROM pool_replay r JOIN pool_anchor a ON a.pool_id=r.pool_id '
                          'WHERE r.pending=1 AND r.proof IS NOT NULL').fetchall():
        if row[1] is not None and block_hash_at(db, row[1]) != row[2]:
            recheck(db, row[0])


def block_hash_at(db, slot):
    """The hash of the last block at or below slot (a read's window can end between blocks)."""
    found = db.execute('SELECT hash FROM blocks WHERE slot<=? ORDER BY slot DESC LIMIT 1', (slot,)).fetchone()
    return found[0] if found else None


def transaction_count_through(db, through):
    """Transactions stored at or below a slot, without counting the whole history."""
    import history_index
    running = history_index.running_counts(db)
    if running is None:
        return db.execute('SELECT count(*) FROM transactions WHERE slot<=?', (through,)).fetchone()[0]
    return running['transactions'] - db.execute('SELECT count(*) FROM transactions WHERE slot>?', (through,)).fetchone()[0]


def take_back(db, rows, activity, state):
    for row in rows:
        move = dict(row)
        db.execute('DELETE FROM token_move WHERE token_id=? AND slot=? AND position=? AND ix=?',
                   (move['token_id'], move['slot'], move['position'], move['ix']))
        activity.apply(-1, move, move['outcome'])
        state['move_rows'] -= 1


def update_token_wire(index, reorg_slot=None, budget=None):
    """Bring the wire tables up to the blocks committed in this transaction.

    The caller holds the writer transaction (and a savepoint for this keeper). Every
    transaction at or below the watermark through_slot is counted. One call takes on
    at most WIRE_STEP_BLOCKS blocks, WIRE_STEP_TRANSACTIONS transactions and
    WIRE_STEP_SECONDS seconds, checked between chunks.
    """
    deadline = time.monotonic() + (WIRE_STEP_SECONDS if budget is None else budget)
    db = index.db
    revision = int(index.meta('revision') or 0)
    old = state_of(index, 'tokens_wire_state')
    usable = (old is not None and old.get('version') == TOKENS_WIRE_VERSION and old.get('status') in ('building', 'ready')
              and all(type(old.get(k)) is int for k in ('through_slot', 'revision', 'move_rows', 'odd_ids', 'transactions')))
    # A replacement this call was not told about, or more than one, starts again.
    if usable and old['revision'] != (revision - 1 if reorg_slot is not None else revision):
        usable = False
    mirror = state_of(index, 'tokens_mirror_state') or {}
    # The mirror's served generation, for the pools its launches name (ingest).
    state = {'move_rows': 0, 'odd_ids': 0, 'serving': mirror.get('serving_generation'),
             'epoch': (old or {}).get('epoch') if type((old or {}).get('epoch')) is int else 0}

    def reset():
        for table in WIRE_TABLES:
            db.execute('DELETE FROM ' + table)
        # A new epoch: every launch pool's proof is worked out again over the rebuilt rows. It is
        # above every epoch an anchor was proven in, even when this state was lost.
        seen = (state_of(index, 'tokens_anchor_state') or {}).get('epoch')
        state.update(move_rows=0, odd_ids=0, epoch=max(state['epoch'], seen if type(seen) is int else 0) + 1)
        return 0
    through = old['through_slot'] if usable else reset()
    if usable:
        state.update(move_rows=old['move_rows'], odd_ids=old['odd_ids'])
    activity, touched = Activity(db), set()
    if reorg_slot is not None and reorg_slot < through:
        # Bounded by the rows removed: each one is taken back from the running sums.
        take_back(db, db.execute('SELECT * FROM token_move WHERE slot>?', (reorg_slot,)).fetchall(), activity, state)
        pools = {row[0] for row in db.execute('SELECT DISTINCT pool_id FROM pool_call WHERE slot>?', (reorg_slot,))}
        pools |= {row[0] for row in db.execute('SELECT DISTINCT pool_id FROM pool_event WHERE slot>?', (reorg_slot,))}
        # Proofs that rest on a replaced block are worked out again, before any event is drawn from them.
        reorganised(db, reorg_slot)
        db.execute('DELETE FROM pool_call WHERE slot>?', (reorg_slot,))
        db.execute('DELETE FROM pool_event WHERE slot>?', (reorg_slot,))
        db.execute('DELETE FROM call_index WHERE slot>?', (reorg_slot,))
        db.execute('DELETE FROM pool_gate WHERE slot>?', (reorg_slot,))
        for pool in sorted(pools):
            reset_replay(db, pool)
        activity.write()
        through = reorg_slot
    elif through:
        # Blocks or transactions stored or removed at or below the watermark without a
        # replacement (an offline import into a copied index): start again.
        block = index.block(through)
        if (block is None or block['hash'] != old.get('through_hash')
                or transaction_count_through(db, through) != old['transactions']):
            through = reset()
    # Outcomes that arrived after their transactions were counted.
    dirty = [row[0] for row in db.execute('SELECT slot FROM tokens_dirty WHERE slot<=? ORDER BY slot', (through,))]
    db.execute('DELETE FROM tokens_dirty')
    if len(dirty) > WIRE_MAX_DIRTY:
        through, dirty = reset(), []
    for slot in dirty:
        for tx_row in db.execute('SELECT signature,position,data FROM transactions WHERE slot=?', (slot,)).fetchall():
            tx = json.loads(tx_row['data'])
            outcomes = instruction_outcomes(tx, len(tx.get('instructions') or []))
            for move in db.execute('SELECT * FROM token_move INDEXED BY token_move_slot WHERE slot=? AND position=?',
                                   (slot, tx_row['position'])).fetchall():
                new = outcomes[move['ix']] if move['ix'] < len(outcomes) else 'unknown'
                if new == move['outcome']:
                    continue
                move = dict(move)
                db.execute('UPDATE token_move SET outcome=? WHERE token_id=? AND slot=? AND position=? AND ix=?',
                           (new, move['token_id'], slot, move['position'], move['ix']))
                activity.apply(-1, move, move['outcome'])
                activity.apply(1, move, new)
                if new == 'confirmed':
                    queue_token(db, move['token_id'], slot, supply=move['kind'] != 'send')
            for table, column in (('call_index', 'target'), ('pool_gate', 'pool_id')):
                for row in db.execute('SELECT %s,ix,outcome FROM %s INDEXED BY %s_slot WHERE slot=? AND position=?'
                                      % (column, table, table), (slot, tx_row['position'])).fetchall():
                    new = outcomes[row[1]] if row[1] < len(outcomes) else 'unknown'
                    if new == row[2]:
                        continue
                    db.execute('UPDATE %s SET outcome=? WHERE %s=? AND slot=? AND position=? AND ix=?' % (table, column),
                               (new, row[0], slot, tx_row['position'], row[1]))
                    if table == 'pool_gate':
                        gate_outcome_changed(db, row[0], slot, row[2], new)
            for call in db.execute('SELECT * FROM pool_call INDEXED BY pool_call_slot WHERE slot=? AND position=?',
                                   (slot, tx_row['position'])).fetchall():
                new = outcomes[call['ix']] if call['ix'] < len(outcomes) else 'unknown'
                if new == call['outcome']:
                    continue
                db.execute('UPDATE pool_call SET outcome=? WHERE pool_id=? AND slot=? AND position=? AND ix=?',
                           (new, call['pool_id'], slot, call['position'], call['ix']))
                replay = db.execute('SELECT through_slot,through_position,through_ix FROM pool_replay WHERE pool_id=?',
                                    (call['pool_id'],)).fetchone()
                if anchored(db, call['pool_id']):
                    # A launch pool: a proof that read past this call, or a replay that passed it, is
                    # worked out again; a call still ahead of the replay only lets it go on.
                    proven = db.execute('SELECT derive_hi FROM pool_anchor WHERE pool_id=?', (call['pool_id'],)).fetchone()
                    if (proven and proven[0] is not None and proven[0] >= slot) or (
                            replay and replay[0] is not None and (slot, call['position'], call['ix']) <= tuple(replay)):
                        recheck(db, call['pool_id'])
                elif replay and (call['method'] == '__deploy__' or replay[0] is not None
                                 and (slot, call['position'], call['ix']) <= tuple(replay)):
                    # An outcome before the replay's position changed, or a deploy's outcome
                    # (it decides whether the pool is replayed at all): replay this pool again.
                    db.execute('DELETE FROM pool_event WHERE pool_id=?', (call['pool_id'],))
                    reset_replay(db, call['pool_id'])
                db.execute('UPDATE pool_replay SET pending=1 WHERE pool_id=?', (call['pool_id'],))
                if new == 'confirmed':
                    queue(db, 'contract', call['pool_id'], slot)
                    if launch_of(call['pool_id']):
                        db.execute("INSERT OR IGNORE INTO pool_anchor(pool_id,status) VALUES(?,'binding')", (call['pool_id'],))
    activity.write()
    blocks_taken = transactions_taken = 0
    while (blocks_taken < WIRE_STEP_BLOCKS and transactions_taken < WIRE_STEP_TRANSACTIONS
           and time.monotonic() < deadline):
        slots = [row[0] for row in db.execute('SELECT slot FROM blocks WHERE slot>? ORDER BY slot LIMIT ?',
                                              (through, min(WIRE_CHUNK_BLOCKS, WIRE_STEP_BLOCKS - blocks_taken)))]
        if not slots:
            break
        allowed = min(WIRE_CHUNK_TRANSACTIONS, WIRE_STEP_TRANSACTIONS - transactions_taken)
        end = slots[-1]
        rows = db.execute('SELECT slot,position,signature,data FROM transactions WHERE slot>? AND slot<=? '
                          'ORDER BY slot,position LIMIT ?', (through, end, allowed + 1)).fetchall()
        if len(rows) > allowed:
            cut = rows[allowed]['slot']
            if cut == rows[0]['slot']:
                if transactions_taken:
                    break
                # One block alone holds more than the chunk: it is taken whole.
                end = cut
                rows = db.execute('SELECT slot,position,signature,data FROM transactions WHERE slot=? ORDER BY position',
                                  (cut,)).fetchall()
            else:
                end = cut - 1
                rows = [row for row in rows if row['slot'] < cut]
        for row in rows:
            ingest(db, json.loads(row['data']), row['slot'], row['position'], activity, touched, state)
        activity.write()
        blocks_taken += sum(1 for slot in slots if slot <= end)
        transactions_taken += len(rows)
        through = end
    proofs_hold(db)
    replay_pools(db, REPLAY_STEP, deadline)
    tip = tip_of(db)
    block = index.block(through) if through else None
    result = {'version': TOKENS_WIRE_VERSION, 'status': 'ready' if tip is not None and through == tip else 'building',
              'through_slot': through, 'through_hash': block['hash'] if block else None, 'tip_slot': tip,
              'revision': revision, 'move_rows': state['move_rows'], 'odd_ids': state['odd_ids'],
              'transactions': transaction_count_through(db, through), 'epoch': state['epoch']}
    index.setmeta('tokens_wire_state', canonical(result))
    return result


# ---- Node reads (outside the writer transaction) -----------------------------------

class NodeOversized(ValueError):
    """An answer past NODE_BYTES; prefix holds what was read of it."""

    def __init__(self, prefix=b''):
        super().__init__('native answer exceeds bound')
        self.prefix = prefix


class NodeMissing(ValueError):
    """The node answered that the thing asked for does not exist."""


def fetch_node(path, timeout=NODE_TIMEOUT):
    """One GET from the same host's node: no proxy, no redirects, identity encoding, bounded."""
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *_args, **_kwargs):
            raise ValueError('native API redirect rejected')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    request = urllib.request.Request(NODE_URL + path, headers={'Accept': 'application/json', 'Cache-Control': 'no-store',
                                                               'Accept-Encoding': 'identity'})
    try:
        response = opener.open(request, timeout=max(0.05, min(NODE_TIMEOUT, timeout)))
    except urllib.error.HTTPError as error:
        if error.code == 404:
            raise NodeMissing(path) from None
        raise
    with response:
        if response.status != 200 or response.headers.get('Content-Encoding', 'identity') != 'identity':
            raise ValueError('invalid native API response')
        raw = response.read(NODE_BYTES + 1)
    if len(raw) > NODE_BYTES:
        raise NodeOversized(raw[:NODE_BYTES])
    return json.loads(raw)


LIST_ROUTES = {'tokens': ('/v2/tokens', 'data', 'token_id'), 'pools': ('/v2/pools', 'pools', 'pool_id'),
               'contracts': ('/v2/contracts', 'contracts', 'contract_id')}


def list_path(name, limit, after):
    route = LIST_ROUTES[name][0] + '?limit=' + str(limit)
    return route + ('&after=' + quote(after, safe='') if after is not None else '')


def first_id(prefix, field):
    """The first row's ID in the start of an answer too big to read, when it is a valid cursor."""
    match = re.search(rb'"' + field.encode() + rb'"\s*:\s*("(?:[^"\\\x00-\x1f]|\\.){1,3072}")', prefix)
    if not match:
        return None
    try:
        ident = json.loads(match.group(1).decode('utf-8'))
    except ValueError:
        return None
    return ident if is_cursor_text(ident) else None


# Rows read past IDs that sit between an exact read's cursor and its token (as the site).
EXACT_SCAN = 100


def list_rows(value):
    return value.get('data') if type(value) is dict else None


def exact_token(get, ident):
    """One token by its exact ID: its row, or None when the node's list proves it absent.

    Raises ValueError when the answers prove neither, so the token stays queued. The first
    row after the cursor just below the ID is the token, or a row that sorts after it (the
    token is absent), or a row made of the cursor's own padding that sorts before it: then
    one wider read from the same cursor looks past such rows, as the site's token() does.
    """
    after = just_below(ident)
    data = list_rows(get(list_path('tokens', 1, after)))
    if type(data) is not list:
        raise ValueError('invalid token list')
    if not data:
        return None
    row = data[0]
    if type(row) is not dict or type(row.get('token_id')) is not str:
        raise ValueError('invalid token row')
    if row['token_id'] == ident:
        return row
    if not sorts_before(row['token_id'], ident):
        return None
    answer = get(list_path('tokens', EXACT_SCAN, after))
    wide = list_rows(answer)
    if type(wide) is not list or not all(type(r) is dict and type(r.get('token_id')) is str for r in wide):
        raise ValueError('invalid token list')
    for entry in wide:
        if entry['token_id'] == ident:
            return entry
    if any(not sorts_before(r['token_id'], ident) for r in wide):
        return None
    # A short page is the end of the list only when the node says so too: a node that
    # gives fewer rows than asked for while more follow sets next_after.
    if len(wide) < EXACT_SCAN and answer.get('next_after') is None:
        return None
    raise ValueError('token not reached')


def read_node(index, fetch, clock=time.monotonic):
    """The reads for one refresh: exact reads, list pages, then open launches.

    Runs before the writer transaction and returns the staged answers; nothing is
    written here. At most NODE_READS reads and NODE_SECONDS seconds, in three
    reserved shares; reads a share does not use pass to the next one.
    """
    db = index.db
    deadline = clock() + NODE_SECONDS
    staged, reads, rows = [], 0, 0
    state = state_of(index, 'tokens_mirror_state') or {}
    lists = state.get('lists') if type(state.get('lists')) is dict else {}

    def get(path):
        nonlocal reads
        left = deadline - clock()
        if left <= 0 or reads >= NODE_READS:
            raise TimeoutError
        reads += 1
        return fetch(path, timeout=left)

    def room():
        return reads < NODE_READS and clock() < deadline and rows < STAGED_ROWS

    share = EXACT_READS

    def exact_get(path):
        # The exact reads never take more than their own share: a read it cannot afford
        # (an exact token's wider read, say) waits for the next refresh, still queued.
        nonlocal share
        if share <= 0:
            raise TimeoutError
        share -= 1
        return get(path)

    # The node's slot comes first, from the exact reads' share: every pool state read after it is
    # known to describe the ledger at or after that slot (update_token_mirror keeps them as
    # observations of launch pools). Without it no observation is kept this refresh.
    share -= 1
    tip = tip_of(db) or 0
    try:
        stats = get('/v2/stats')
        slot = stats.get('current_slot') if type(stats) is dict else None
        staged.append({'read': 'stats', 'slot': small(slot), 'tip': tip})
    except TimeoutError:
        return staged
    except Exception:
        staged.append({'read': 'stats', 'slot': None, 'tip': tip})
    # Re-reads after an issue or a burn take only what the other exact reads leave.
    for kind, ident in db.execute(QUEUE_ORDER, (EXACT_READS,)).fetchall():
        if not room() or share <= 0:
            break
        before = share
        try:
            if kind in ('token', 'supply'):
                # Only a row past the ID, or the end of the list, says the token is absent;
                # anything else, a list route the node says is missing included, leaves it queued.
                staged.append({'read': 'token', 'kind': kind, 'id': ident, 'row': exact_token(exact_get, ident)})
            else:
                try:
                    value = exact_get('/v2/contract/' + quote(ident, safe=''))
                except NodeMissing:
                    value = None
                staged.append({'read': 'contract', 'id': ident, 'value': value})
            rows += 1
        except TimeoutError:
            break
        except Exception:
            staged.append({'read': 'failed', 'kind': kind, 'id': ident})
        finally:
            if share == before:
                share -= 1
    # The sweep: unused exact reads pass to it, shared out in the same proportions.
    extra = max(0, share)
    for name, count in SWEEP_READS.items():
        allowed = count + (extra if name == 'tokens' else 0)
        status = lists.get(name) if type(lists.get(name)) is dict else {}
        after = status.get('after')
        limit = SWEEP_LIMIT
        while allowed > 0 and room():
            try:
                value = get(list_path(name, limit, after))
            except NodeOversized as error:
                allowed -= 1
                if limit > 1:
                    limit = 10 if limit > 10 else 1
                    continue
                # One row alone is too big: it is recorded and passed.
                skipped = first_id(error.prefix, LIST_ROUTES[name][2])
                staged.append({'read': 'unreadable', 'list': name, 'after': after or '', 'skipped': skipped})
                staged.append({'read': 'page', 'list': name, 'after': after, 'rows': [], 'next': skipped})
                if skipped is None:
                    break
                after, limit = skipped, SWEEP_LIMIT
                continue
            except TimeoutError:
                break
            except Exception:
                break
            allowed -= 1
            field = LIST_ROUTES[name][1]
            found = value.get(field) if type(value) is dict else None
            if type(found) is not list:
                break
            whole = [row for row in found[:limit] if type(row) is dict]
            found = whole[:STAGED_ROWS - rows]
            rows += len(found)
            following = value.get('next_after')
            if len(found) and (len(value.get(field)) > limit or len(found) < len(whole)):
                # A page cut here (by the limit or the staging bound) goes on after its last kept row.
                following = found[-1].get(LIST_ROUTES[name][2])
            # Any well-formed ID is a cursor (sent on percent-encoded); such a row is still
            # kept only by the odd-ID rule, but it never ends or loops the sweep.
            following = following if is_cursor_text(following) else None
            if following is not None and after is not None and not sorts_before(after, following):
                # A cursor that does not move on ends this sweep rather than loop.
                following = None
            staged.append({'read': 'page', 'list': name, 'after': after, 'rows': found, 'next': following})
            if following is None:
                after = None
                break
            # A smaller page that worked is kept for the rest of this refresh, until the
            # row too big to read is passed; the next refresh starts at full size again.
            after = following
    # Launches still open, the longest unread first.
    serving = state.get('serving_generation')
    if type(serving) is int:
        for (contract,) in db.execute('SELECT contract_id FROM launch WHERE generation=? AND finalized=0 '
                                      'ORDER BY read_at_slot LIMIT ?', (serving, max(0, NODE_READS - reads))).fetchall():
            if not room():
                break
            try:
                staged.append({'read': 'contract', 'id': contract, 'value': get('/v2/contract/' + quote(contract, safe=''))})
                rows += 1
            except NodeMissing:
                staged.append({'read': 'contract', 'id': contract, 'value': None})
            except TimeoutError:
                break
            except Exception:
                pass
    return staged


# ---- The mirror keeper -------------------------------------------------------------

def registry_fields(row):
    token_id = row.get('token_id')
    if type(token_id) is not str or not LISTED_ID.fullmatch(token_id):
        return None
    name, symbol = text(row.get('name'), NAME_MAX), text(row.get('symbol'), SYMBOL_MAX)
    rwa = row.get('rwa_metadata')
    return {'token_id': token_id, 'name': name, 'symbol': symbol, 'decimals': small(row.get('decimals'), 0, 255),
            'current_supply': amount(row.get('current_supply')), 'max_supply': amount(row.get('max_supply')),
            'mint_authority': text(row.get('mint_authority'), 128) or None,
            'mint_policy': text(row.get('mint_policy'), POLICY_MAX) or None,
            'created_slot': small(row.get('created_slot')),
            'fold_symbol': searchable(symbol), 'fold_name': searchable(name), 'odd_id': 0 if TOKEN_ID.fullmatch(token_id) else 1,
            'rwa_hash': None if rwa is None else hashlib.sha256(canonical(rwa).encode()).hexdigest()}


REGISTRY_FIELDS = ('name', 'symbol', 'decimals', 'current_supply', 'max_supply', 'mint_authority', 'mint_policy',
                   'created_slot', 'fold_symbol', 'fold_name', 'odd_id', 'rwa_hash')


def fts_write(db, rowid, values=None):
    """One change to the search table: delete the row, then add it again when values are given."""
    db.execute('DELETE FROM token_search WHERE rowid=?', (rowid,))
    if values is not None:
        db.execute('INSERT INTO token_search(rowid,token_id,symbol,name) VALUES(?,?,?,?)', (rowid, *values))


class Mirror:
    def __init__(self, index, state, tip):
        self.db, self.state, self.tip = index.db, state, tip
        self.search = has_search(index.db)

    def generations(self):
        return sorted({g for g in (self.state['generation'], self.state['serving_generation']) if type(g) is int})

    def token(self, fields, everywhere=True):
        """An exact read is written to every generation kept; a sweep page only to the one being built."""
        db = self.db
        for generation in (self.generations() if everywhere else [self.state['generation']]):
            old = db.execute('SELECT rowid,* FROM token_registry WHERE token_id=? AND generation=?',
                             (fields['token_id'], generation)).fetchone()
            if old is None:
                cursor = db.execute('INSERT INTO token_registry(token_id,generation,read_at_slot,' + ','.join(REGISTRY_FIELDS)
                                    + ') VALUES(?,?,?' + ',?' * len(REGISTRY_FIELDS) + ')',
                                    (fields['token_id'], generation, self.tip, *(fields[k] for k in REGISTRY_FIELDS)))
                if self.search:
                    fts_write(db, cursor.lastrowid, (fields['token_id'].lower(), fields['fold_symbol'], fields['fold_name']))
                if generation == self.state['generation']:
                    self.state['registry_count'] += 1
            elif any(old[k] != fields[k] for k in REGISTRY_FIELDS):
                db.execute('UPDATE token_registry SET read_at_slot=?,' + ','.join(k + '=?' for k in REGISTRY_FIELDS)
                           + ' WHERE rowid=?', (self.tip, *(fields[k] for k in REGISTRY_FIELDS), old['rowid']))
                if self.search and (old['fold_symbol'], old['fold_name']) != (fields['fold_symbol'], fields['fold_name']):
                    fts_write(db, old['rowid'], (fields['token_id'].lower(), fields['fold_symbol'], fields['fold_name']))
            else:
                db.execute('UPDATE token_registry SET read_at_slot=? WHERE rowid=?', (self.tip, old['rowid']))
            # A launch keeps its token's created_slot, so a maker's launches are read in
            # the maker list's own order by an index, never sorted whole.
            db.execute('UPDATE launch SET created_slot=? WHERE generation=? AND token_id=? AND created_slot IS NOT ?',
                       (fields['created_slot'], generation, fields['token_id'], fields['created_slot']))
        db.execute('DELETE FROM token_absent WHERE token_id=?', (fields['token_id'],))

    def xrs_value(self, quote_token, raw):
        if raw is None:
            return None
        value = int(raw)
        if quote_token == USDC:
            pool = self.db.execute('SELECT reserve_a,reserve_b,token_a FROM pool_registry WHERE pool_id=? '
                                   'ORDER BY read_at_slot DESC LIMIT 1', (PRICE_POOL,)).fetchone()
            if not pool or pool['reserve_a'] is None or pool['reserve_b'] is None:
                return None
            xrs, usdc = (int(pool['reserve_a']), int(pool['reserve_b'])) if pool['token_a'] == XRS else \
                (int(pool['reserve_b']), int(pool['reserve_a']))
            if usdc <= 0:
                return None
            value = value * xrs // usdc
        elif quote_token != XRS:
            return None
        return str(min(value, 10**20 - 1)).zfill(20)

    def pool(self, row, everywhere=True, contract=None):
        """One pool's state. contract: the contract read's own fields (owner, created_slot), which a
        list row does not carry; a list row keeps those of the pool's last contract read."""
        pool_id = row.get('pool_id')
        if type(pool_id) is not str or not LISTED_ID.fullmatch(pool_id):
            return
        a, b = row.get('token_a'), row.get('token_b')
        a = a if type(a) is str and LISTED_ID.fullmatch(a) else None
        b = b if type(b) is str and LISTED_ID.fullmatch(b) else None
        active = row.get('is_active')
        values = (a, b, amount(row.get('reserve_a')), amount(row.get('reserve_b')), small(row.get('fee_bps'), 0, 10_000),
                  None if type(active) is not bool else int(active))
        for generation in (self.generations() if everywhere else [self.state['generation']]):
            if contract is not None:
                kept = (small(contract.get('created_slot')), text(contract.get('owner'), 64) or None)
            else:
                found = self.db.execute('SELECT created_slot,owner FROM pool_registry WHERE pool_id=? AND generation=?',
                                        (pool_id, generation)).fetchone()
                kept = tuple(found) if found else (None, None)
            self.db.execute('INSERT OR REPLACE INTO pool_registry(pool_id,generation,token_a,token_b,reserve_a,reserve_b,fee_bps,'
                            'is_active,read_at_slot,created_slot,owner) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
                            (pool_id, generation, *values, self.tip, *kept))
            for token_id, quote_token, side in ((a, b, values[3]), (b, a, values[2])):
                if token_id is None:
                    continue
                self.db.execute('INSERT OR REPLACE INTO token_pool VALUES(?,?,?,?,?,?)', (
                    generation, token_id, pool_id, quote_token, self.xrs_value(quote_token, side), self.tip))

    def launch(self, contract_id, value, owner=None, contract_type=None):
        """One launch contract's state; owner and contract_type are the contract's own, as the chain records them."""
        token_id = value.get('token_id')
        pool = value.get('dex_pool_id')
        finalized = value.get('finalized')
        values = (token_id if type(token_id) is str and LISTED_ID.fullmatch(token_id) else None,
                  text(value.get('creator'), 64) or None, amount(value.get('xrs_collected')),
                  amount(value.get('target_liquidity_xrs')), amount(value.get('tokens_remaining')),
                  small(value.get('trade_count')), None if type(finalized) is not bool else int(finalized),
                  pool if type(pool) is str and TOKEN_ID.fullmatch(pool) else None,
                  text(value.get('description'), DESCRIPTION_MAX), text(owner, 64) or None,
                  text(contract_type, 32) or None, amount(value.get('total_supply')))
        for generation in self.generations():
            created = None
            if values[0] is not None:
                found = self.db.execute('SELECT created_slot FROM token_registry WHERE token_id=? AND generation=?',
                                        (values[0], generation)).fetchone()
                created = found[0] if found else None
            self.db.execute('INSERT OR REPLACE INTO launch(contract_id,generation,token_id,creator,xrs_collected,target,'
                            'tokens_remaining,trade_count,finalized,dex_pool_id,description,owner,contract_type,total_supply,'
                            'read_at_slot,created_slot) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
                            (contract_id, generation, *values, self.tip, created))
        if values[0] and TOKEN_ID.fullmatch(values[0]):
            queue(self.db, 'token', values[0], self.tip)
        if values[7]:
            queue(self.db, 'contract', values[7], self.tip)
        # A finished launch's pool is bound again from this read (its launch facts may have changed).
        if values[6] and values[7] and values[7] == pool_of_launch(contract_id):
            touch_anchor(self.db, values[7])

    def contract(self, contract_id, answer):
        """One contract read; returns the pool state it holds (for observations), else None."""
        contract = answer.get('contract') if type(answer) is dict else None
        state = contract.get('state') if type(contract) is dict else None
        if type(state) is not dict:
            return None
        if type(state.get('Launchpad')) is dict:
            kind = contract.get('contract_type', contract.get('type'))
            self.launch(contract_id, state['Launchpad'], contract.get('owner'), kind if type(kind) is str else None)
        elif type(state.get('Swap')) is dict:
            swap = state['Swap']
            if 'token_a' in swap and 'token_b' in swap:
                row = {'pool_id': contract_id, 'is_active': contract.get('is_active', swap.get('is_active')), **swap}
                self.pool(row, contract=contract)
                if launch_of(contract_id):
                    touch_anchor(self.db, contract_id)
                return row
        return None


LAUNCH_KEPT = ('token_id,creator,xrs_collected,target,tokens_remaining,trade_count,finalized,dex_pool_id,description,'
               'read_at_slot,created_slot,owner,contract_type,total_supply')


def fresh_lists(started):
    return {name: {'after': None, 'started_slot': started, 'completed_start': None, 'completed_end': None}
            for name in SWEEP_READS}


def update_token_mirror(index, staged, reorg_slot=None):
    """Write one refresh's staged node reads into the mirror tables.

    The caller holds the writer transaction and a savepoint for this keeper. A version
    change starts a new generation; the one being served stays served until the new
    one has finished a whole sweep, and its rows are then removed in bounded steps.
    """
    db, tip = index.db, tip_of(index.db) or 0
    old = state_of(index, 'tokens_mirror_state')
    if old is None or type(old.get('generation')) is not int or type(old.get('lists')) is not dict:
        old = {'version': TOKENS_MIRROR_VERSION, 'generation': 1, 'serving_generation': None, 'lists': fresh_lists(tip),
               'generation_started_slot': tip, 'cycles_completed': 0, 'registry_count': 0, 'swept_tokens': 0}
    state = dict(old)
    if state.get('version') != TOKENS_MIRROR_VERSION:
        state.update(version=TOKENS_MIRROR_VERSION, generation=state['generation'] + 1, lists=fresh_lists(tip),
                     generation_started_slot=tip, registry_count=0, swept_tokens=0)
    state['lists'] = {name: dict(state['lists'].get(name) or fresh_lists(tip)[name]) for name in SWEEP_READS}
    state['search_mode'] = 'trigram' if has_search(db) else 'prefix'
    mirror = Mirror(index, state, tip)
    # The refresh this is, for the observations of pools read in it (two reads of a pool in one
    # refresh that differ prove nothing); the reads of the refresh before end their window now.
    state['refresh'] = (state.get('refresh') if type(state.get('refresh')) is int else 0) + 1
    db.execute("UPDATE pool_obs SET hi_slot=max(?,node_slot)+2 WHERE hi_slot IS NULL AND verdict='pending' AND refresh<?",
               (tip, state['refresh']))
    observed, stats = [], None
    if reorg_slot is not None:
        # Rows read above the common ancestor may describe the replaced blocks: read them again.
        for (token_id,) in db.execute('SELECT DISTINCT token_id FROM token_registry WHERE read_at_slot>?', (reorg_slot,)).fetchall():
            if TOKEN_ID.fullmatch(token_id):
                queue(db, 'token', token_id, tip)
        for table, column in (('launch', 'contract_id'), ('pool_registry', 'pool_id')):
            for (ident,) in db.execute(f'SELECT DISTINCT {column} FROM {table} WHERE read_at_slot>?', (reorg_slot,)).fetchall():
                if TOKEN_ID.fullmatch(ident):
                    queue(db, 'contract', ident, tip)
    for item in staged:
        read = item['read']
        if read == 'token':
            # Only the entry read: one queued since (a later issue, say) waits for its own read.
            db.execute('DELETE FROM token_queue WHERE kind=? AND id=?', (item.get('kind', 'token'), item['id']))
            # None is staged only when the node's list proved the token absent (exact_token).
            if item.get('row') is not None:
                fields = registry_fields(item['row'])
                if fields:
                    mirror.token(fields)
            else:
                db.execute('INSERT OR REPLACE INTO token_absent VALUES(?,?,?)', (item['id'], tip, tip))
        elif read == 'stats':
            stats = item
        elif read == 'contract':
            db.execute("DELETE FROM token_queue WHERE kind='contract' AND id=?", (item['id'],))
            if item.get('value') is not None:
                found = mirror.contract(item['id'], item['value'])
                if found is not None:
                    observed.append(('contract', found))
        elif read == 'failed':
            # Tried again later, behind the others.
            db.execute('DELETE FROM token_queue WHERE kind=? AND id=?', (item['kind'], item['id']))
            queue(db, item['kind'], item['id'], tip)
        elif read == 'unreadable':
            db.execute('INSERT OR REPLACE INTO token_unreadable VALUES(?,?,?,?)',
                       (item['list'], item['after'], item['skipped'], tip))
        elif read == 'page':
            status = state['lists'][item['list']]
            if status.get('after') != item['after']:
                continue
            for row in item['rows']:
                if item['list'] == 'tokens':
                    fields = registry_fields(row) if type(row) is dict else None
                    if fields:
                        mirror.token(fields, everywhere=False)
                        state['swept_tokens'] += 1
                elif item['list'] == 'pools':
                    mirror.pool(row, everywhere=False)
                    if type(row) is dict:
                        observed.append(('list', row))
                else:
                    ident, kind = row.get('contract_id'), row.get('type')
                    if (type(ident) is str and TOKEN_ID.fullmatch(ident) and kind == 'Launchpad'
                            and not db.execute('SELECT 1 FROM launch WHERE contract_id=? AND generation=?',
                                               (ident, state['generation'])).fetchone()):
                        # A launch an older generation holds is carried into the one being built, so
                        # none is missing at the switch; every one is also queued, and that read
                        # (written to every generation kept) replaces the copy in the new form.
                        db.execute(f'INSERT INTO launch(contract_id,generation,{LAUNCH_KEPT}) SELECT contract_id,?,'
                                   f'{LAUNCH_KEPT} FROM launch WHERE contract_id=? ORDER BY generation DESC LIMIT 1',
                                   (state['generation'], ident))
                        queue(db, 'contract', ident, tip)
            if item['next'] is None:
                # This list's sweep is complete; the next one starts now.
                status.update(after=None, completed_start=status['started_slot'], completed_end=tip, started_slot=tip)
                if item['list'] == 'tokens':
                    state['cycles_completed'] += 1
                    state['swept_tokens'] = 0
            else:
                status['after'] = item['next']
    keep_observations(db, stats, observed, state['refresh'], tip)
    lists = state['lists']
    complete = all(type(lists[n]['completed_start']) is int and lists[n]['completed_start'] >= state['generation_started_slot']
                   for n in SWEEP_READS)
    if complete and state['serving_generation'] != state['generation']:
        state['serving_generation'] = state['generation']
    # Rows of an older generation go once a newer one is served, a bounded number a refresh.
    serving = state['serving_generation']
    if type(serving) is int:
        left = MIRROR_DELETE_ROWS
        rowids = [r[0] for r in db.execute('SELECT rowid FROM token_registry WHERE generation<? LIMIT ?', (serving, left))]
        for rowid in rowids:
            if mirror.search:
                fts_write(db, rowid)
            db.execute('DELETE FROM token_registry WHERE rowid=?', (rowid,))
        left -= len(rowids)
        for table in ('pool_registry', 'token_pool', 'launch'):
            if left <= 0:
                break
            left -= db.execute(f'DELETE FROM {table} WHERE rowid IN (SELECT rowid FROM {table} WHERE generation<? LIMIT ?)',
                               (serving, left)).rowcount
    if state['serving_generation'] == state['generation']:
        # What the answers say about the sweeps describes the generation they are served
        # from: while an older one is still served, its last values are kept.
        state['cycle_started_slot'] = lists['tokens']['completed_start']
        state['swept_through_slot'] = lists['tokens']['completed_end']
        state['pools_cycle_started_slot'] = lists['pools']['completed_start']
    index.setmeta('tokens_mirror_state', canonical(state))
    return state


def wants_read(db, pool_id, tip):
    """True for a pool whose history needs a node read: a launch pool being bound or proven, or one
    waiting at a gate, and any replayed pool with no match in the last MATCH_SLOTS blocks and a
    call since, or one stopped by a confirmed divergence."""
    anchor = db.execute('SELECT status FROM pool_anchor WHERE pool_id=?', (pool_id,)).fetchone()
    if anchor and anchor[0] in ('binding', 'walking', 'derived', 'recheck'):
        return True
    replay = db.execute('SELECT status,stopped_reason,waiting_for,proof,last_event_slot FROM pool_replay WHERE pool_id=?',
                        (pool_id,)).fetchone()
    if replay is None:
        return False
    check = db.execute('SELECT match_hi,diverged FROM pool_check WHERE pool_id=?', (pool_id,)).fetchone()
    if replay['waiting_for'] == 'check' or (check and check[1]):
        return True
    replayed = replay['proof'] is not None or replay['status'] != 'stopped'
    if not replayed:
        return False
    last = check[0] if check and check[0] is not None else None
    return last is None or (tip - last > MATCH_SLOTS and replay['last_event_slot'] > last)


def keep_observations(db, stats, observed, refresh, tip):
    """Pool states read this refresh, kept for the pools that want one (wants_read): at most
    OBS_PER_REFRESH a refresh and OBS_PENDING_PER_POOL waiting a pool. Each holds the window it
    was read in: from the node's slot read first (or the ledger end before the reads, if lower),
    less two blocks, to the next refresh's ledger end (or the node's slot, if higher), plus two.
    Nothing is kept when the node's slot was not read or is behind the ledger."""
    if not stats or stats.get('slot') is None or stats['slot'] < stats['tip'] - 2:
        return 0
    lo, kept = min(stats['tip'], stats['slot']) - 2, 0
    for source, row in observed:
        if kept >= OBS_PER_REFRESH:
            break
        pool_id = row.get('pool_id')
        if type(pool_id) is not str or not TOKEN_ID.fullmatch(pool_id) or not wants_read(db, pool_id, tip):
            continue
        a, b = row.get('token_a'), row.get('token_b')
        ra, rb, fee = amount(row.get('reserve_a')), amount(row.get('reserve_b')), small(row.get('fee_bps'), 0, 10_000)
        if not (type(a) is str and type(b) is str and ra and rb and fee is not None):
            continue
        # Reads still to be judged count: those whose window is open, and clean ones the replay has
        # not reached yet (step d leaves them for a later refresh).
        waiting = db.execute("SELECT obs_id,verdict,role FROM pool_obs WHERE pool_id=? AND (verdict='pending' "
                             "OR (verdict='clean' AND role IS NULL)) ORDER BY obs_id", (pool_id,)).fetchall()
        if len(waiting) >= OBS_PENDING_PER_POOL:
            # A read held by an outcome not known yet, or a clean one the replay has not reached,
            # makes room (the oldest such read that no proof or check names), so an outcome that
            # never arrives cannot stop the pool's reads or pile them up.
            named = set(db.execute('SELECT anchor_obs,check_obs FROM pool_anchor WHERE pool_id=?', (pool_id,)).fetchone() or ())
            named |= set(db.execute('SELECT match_obs,disagree_obs FROM pool_check WHERE pool_id=?', (pool_id,)).fetchone() or ())
            held = [row[0] for row in waiting if (row[1] == 'clean' or row[2] == 'unknown') and row[0] not in named]
            if not held:
                continue
            db.execute('DELETE FROM pool_obs WHERE obs_id=?', (held[0],))
        db.execute('INSERT INTO pool_obs(pool_id,refresh,source,lo_slot,node_slot,token_a,token_b,fee_bps,reserve_a,reserve_b,verdict) '
                   "VALUES(?,?,?,?,?,?,?,?,?,?,'pending')", (pool_id, refresh, source, lo, stats['slot'], a[:128], b[:128], fee, ra, rb))
        kept += 1
    return kept


# ---- The anchor keeper: proven histories for launch pools ----------------------------
#
# A pool a launch makes when it finishes has no deploy, so its starting reserves are not in any
# instruction. They are worked out backwards from the node's own reads of the pool instead:
# a read taken while no instruction that can touch the pool lies in its window ('clean') is the
# pool's exact state there, and stepping back over the pool's calls from it gives every state
# that could have led to it. Only a state that is the one possibility is ever served, and only
# once a second read, or the launch's own figures, have checked the pool's arithmetic.

BOUND = ('walking', 'derived', 'confirmed', 'recheck')
STOPS = ('unknown_method', 'liquidity_rule', 'unreadable_arguments', 'below_minimum', 'out_of_range', 'created_twice',
         'not_created', 'unreadable_deploy')


def preimage(after_out, reserve_in, amount_in, fee_bps):
    """Every reserve_out with reserve_out - swap_output(reserve_in, reserve_out, amount_in, fee_bps) == after_out."""
    net = amount_in - amount_in * fee_bps // 10_000
    d = reserve_in + net
    low = (after_out - 1) * d // reserve_in + 1
    high = after_out * d // reserve_in
    return range(max(low, 1), min(high, U64_MAX) + 1)


def followable(call):
    """The call's arguments, when the replay knows exactly what it does to the reserves; else None."""
    try:
        args = json.loads(call['args']) if call['args'] else None
    except ValueError:
        return None
    if type(args) is not dict:
        return None
    if call['method'] in ('swap_a_to_b', 'swap_b_to_a') and 'amount' in args and 'min_output' in args:
        return args
    if call['method'] == 'add_liquidity' and all(k in args for k in ('amount_a', 'amount_b', 'min_amount_a', 'min_amount_b')) \
            and args['min_amount_a'] == args['amount_a'] and args['min_amount_b'] == args['amount_b']:
        return args
    return None


def forward_step(state, call, fee, args=None):
    """The state after one call, by the replay's own rule; None where the replay would stop. args
    are the call's arguments already read by followable, when the caller has them."""
    args = followable(call) if args is None else args
    if args is None:
        return None
    a, b = state
    if call['method'] == 'add_liquidity':
        a, b = a + int(args['amount_a']), b + int(args['amount_b'])
    elif call['method'] == 'swap_a_to_b':
        x = int(args['amount'])
        out = swap_output(a, b, x, fee)
        if out < int(args['min_output']):
            return None
        a, b = a + x, b - out
    else:
        x = int(args['amount'])
        out = swap_output(b, a, x, fee)
        if out < int(args['min_output']):
            return None
        a, b = a - out, b + x
    return (a, b) if 0 < a <= U64_MAX and 0 < b <= U64_MAX else None


def forward(state, calls, fee):
    for call in calls:
        state = forward_step(state, call, fee)
        if state is None:
            return None
    return state


def back_step(states, call, fee, args=None):
    """Every state before one call that gives a state of states after it; None when more than STATE_CAP."""
    args = followable(call) if args is None else args
    found = set()
    for a2, b2 in states:
        if call['method'] == 'add_liquidity':
            options = [(a2 - int(args['amount_a']), b2 - int(args['amount_b']))]
        else:
            x, least = int(args['amount']), int(args['min_output'])
            given = a2 - x if call['method'] == 'swap_a_to_b' else b2 - x
            if given <= 0:
                continue
            taken_after = b2 if call['method'] == 'swap_a_to_b' else a2
            span = preimage(taken_after, given, x, fee)
            if len(span) > STATE_CAP:
                return None
            options = [(given, r) if call['method'] == 'swap_a_to_b' else (r, given) for r in span if r - taken_after >= least]
        for option in options:
            if 0 < option[0] <= U64_MAX and 0 < option[1] <= U64_MAX:
                found.add(option)
                if len(found) > STATE_CAP:
                    return None
    return found


def evidence(calls, fee):
    """True when one of the calls is a swap whose fee is at least FEE_EVIDENCE raw units."""
    for call in calls:
        if call['method'] in ('swap_a_to_b', 'swap_b_to_a') and call['outcome'] == 'confirmed':
            args = followable(call)
            if args and int(args['amount']) * fee // 10_000 >= FEE_EVIDENCE:
                return True
    return False


def swaps_between(db, pool, low_slot, high_slot):
    """The pool's confirmed swaps with low_slot < slot < high_slot, by their own index."""
    return db.execute("SELECT * FROM pool_call INDEXED BY pool_call_swap WHERE pool_id=? AND outcome='confirmed' "
                      "AND method IN ('swap_a_to_b','swap_b_to_a') AND slot>? AND slot<?", (pool, low_slot, high_slot))


def read_state(obs):
    return (int(obs['reserve_a']), int(obs['reserve_b']))


def same_pool_state(obs, token_a, token_b, fee, reserves):
    return (obs['token_a'], obs['token_b'], obs['fee_bps']) == (token_a, token_b, fee) and read_state(obs) == tuple(reserves)


def calls_in(db, pool, after, before):
    """The pool's calls that did not fail with after < key < before, newest first (a cursor)."""
    return db.execute("SELECT * FROM pool_call WHERE pool_id=? AND (slot,position,ix)>(?,?,?) AND (slot,position,ix)<(?,?,?) "
                      "AND outcome!='failed' ORDER BY slot DESC,position DESC,ix DESC", (pool, *after, *before))


def walk_back(db, pool, lower, read, fee, limit, budget_is_barrier, deadline=None):
    """Steps back from a clean read over the pool's calls, to its lower bound or the first barrier.

    Returns None when the step budget ran out (or the deadline passed) and is not to be taken as a
    barrier (the walk is taken again next refresh), else {'m', 'state', 'calls', 'reached',
    'stop_key', 'members', 'steps'}: calls are the calls walked over, oldest first; m is how many
    of them come before the proven point (the state after calls[m - 1], or for 0 the state at the
    lower bound when the walk reached it, else the state right after the barrier it stopped at);
    reached is True when the walk got to the lower bound itself; stop_key is the key of that
    barrier (the last gate before the read, or the call it could not step back over), None when it
    reached the lower bound; members are C (every state there that lands exactly on the read), or
    None when it did not get there; 'contradiction' when no state leads to the read.

    steps counts the states stepped back over. The replay forward of the states at the lower bound
    meets the same states again (each one there is a state the walk back stepped over, or one of
    at most STATE_CAP at the lower bound), so it is held to that many; the deadline bounds both.
    """
    before = (read['lo_slot'], -1, -1)
    # In the backward walk a gate is a barrier: only the last one before the read is needed.
    gate = last_gate(db, pool, lower, before)
    stop = key_of(gate) if gate is not None else lower
    reached, stop_key = gate is None, None if gate is None else stop
    target = read_state(read)
    states, walked, single, steps = {target}, [], (0, target), 0
    late = lambda: deadline is not None and time.monotonic() >= deadline
    for call in calls_in(db, pool, stop, before):
        args = followable(call) if call['outcome'] != 'unknown' else None
        if args is None:
            reached, stop_key = False, key_of(call)
            break
        if steps + len(states) > limit or (len(walked) % 1024 == 1023 and late()):
            if not budget_is_barrier:
                return None
            reached, stop_key = False, key_of(call)
            break
        steps += len(states)
        earlier = back_step(states, call, fee, args)
        if earlier is None:
            reached, stop_key = False, key_of(call)
            break
        if not earlier:
            return {'contradiction': True, 'steps': steps}
        walked.append((call, args))
        states = earlier
        if len(states) == 1:
            single = (len(walked), next(iter(states)))
    walked.reverse()
    calls = [call for call, _ in walked]
    n = len(calls)
    members = None
    if reached:
        # Every state at the lower bound, replayed forward together: states that meet are one from
        # there on, so each step costs only the distinct states at it. parents[j] maps each state
        # after calls[j] to the states before it that give it.
        parents, current, forward_steps = [], set(states), 0
        for j, (call, args) in enumerate(walked):
            if forward_steps + len(current) > steps + STATE_CAP or (j % 1024 == 1023 and late()):
                if not budget_is_barrier:
                    return None
                # Out of budget: what the walk back alone proved stands, drawn at the lower bound.
                parents, reached, stop_key = None, False, stop
                break
            forward_steps += len(current)
            following = {}
            for state in current:
                after = forward_step(state, call, fee, args)
                if after is not None:
                    following.setdefault(after, set()).add(state)
            parents.append(following)
            current = set(following)
        if parents is not None:
            if target not in current:
                return {'contradiction': True, 'steps': steps}
            # The states on the lines that land on the read, newest first; members are those at the
            # lower bound, and m is the first step where one state is left.
            alive, lines = {target}, [{target}]
            for following in reversed(parents):
                alive = set().union(*(following[state] for state in alive))
                lines.append(alive)
            lines.reverse()
            members = sorted(lines[0])
            m = next(j for j in range(n + 1) if len(lines[j]) == 1)
            state = next(iter(lines[m]))
    if members is None:
        m, state = n - single[0], single[1]
    # The proven state, replayed forward with the archive's own arithmetic, must land on the read.
    landed = state
    for call, args in walked[m:]:
        landed = forward_step(landed, call, fee, args)
        if landed is None:
            break
    if landed != target:
        return {'contradiction': True, 'steps': steps}
    return {'m': m, 'state': state, 'calls': calls, 'reached': reached, 'stop_key': stop_key, 'members': members,
            'steps': steps}


def anchor_state(index):
    value = state_of(index, 'tokens_anchor_state') or {}
    return {'version': ANCHOR_RULES, 'status': value.get('status', 'ready'),
            'epoch': value.get('epoch') if type(value.get('epoch')) is int else 0,
            'lost': value.get('lost') if type(value.get('lost')) is int else 0,
            'checks_after': value.get('checks_after') if type(value.get('checks_after')) is int else 0,
            'bind_after': value.get('bind_after') if type(value.get('bind_after')) is int else 0,
            'walk_after': value.get('walk_after') if type(value.get('walk_after')) is int else 0,
            'counts': value.get('counts') if type(value.get('counts')) is dict else {}}


def anchors_in_turn(db, where, after):
    """Up to ANCHOR_POOLS anchors matching where, taken round from the rowid after: a pool that
    cannot go on (no clean read yet, an outcome not known) never keeps the others from their turn."""
    sql = 'SELECT rowid AS turn,* FROM pool_anchor WHERE ' + where + ' AND rowid>? AND rowid<=? ORDER BY rowid LIMIT ?'
    rows = db.execute(sql, (after, 2**62, ANCHOR_POOLS)).fetchall()
    if len(rows) < ANCHOR_POOLS and after > 0:
        rows += db.execute(sql, (0, after, ANCHOR_POOLS - len(rows))).fetchall()
    return rows


def bind(db, anchor, serving, through, epoch):
    """The binding rule: the pool and its launch read from the node agree that the launch made this
    pool when it finished, at block G, and nothing below G called the pool. Otherwise the pool
    stays unbound (no_deploy), and is bound again when a new read of it or its launch arrives."""
    pool = anchor['pool_id']
    launch_id = launch_of(pool)
    token = 'lp_' + launch_id
    launch = db.execute('SELECT * FROM launch WHERE contract_id=? AND generation=?', (launch_id, serving)).fetchone()
    found = db.execute('SELECT * FROM pool_registry WHERE pool_id=? AND generation=?', (pool, serving)).fetchone()

    def unbound(reason):
        db.execute("UPDATE pool_anchor SET status='unprovable',reason=?,launch_id=?,epoch=?,rules_version=? WHERE pool_id=?",
                   (reason, launch_id, epoch, ANCHOR_RULES, pool))
    if launch is None or found is None or found['owner'] is None:
        # Read the pool and its launch; the read of either sets this pool to be bound again.
        queue(db, 'contract', pool, through)
        queue(db, 'contract', launch_id, through)
        return unbound('not_bound')
    if not (launch['contract_type'] == 'Launchpad' and launch['finalized'] == 1 and launch['dex_pool_id'] == pool
            and launch['token_id'] == token and found['owner'] == LAUNCH_HOLDER
            and {found['token_a'], found['token_b']} == {token, XRS} and found['token_a'] != found['token_b']
            and type(found['created_slot']) is int and found['created_slot'] >= 1):
        return unbound('not_bound')
    # A deploy to the pool's or the launch's ID that went through means some other contract holds
    # it. A failed one changed nothing (anyone can send one to these predictable IDs); one whose
    # outcome is not known yet holds the binding until it is.
    deploys = {row[0] for row in db.execute("SELECT outcome FROM pool_call WHERE pool_id=? AND method='__deploy__' "
                                            "AND outcome!='failed'", (pool,))}
    deploys |= {row[0] for row in db.execute("SELECT outcome FROM call_index WHERE target IN (?,?) AND kind='deploy' "
                                             "AND outcome!='failed'", (pool, launch_id))}
    if 'confirmed' in deploys:
        return unbound('not_bound')
    if deploys:
        return None
    created = found['created_slot']
    if through < created:
        return None
    if db.execute("SELECT 1 FROM pool_call WHERE pool_id=? AND slot<? AND outcome='confirmed' LIMIT 1", (pool, created)).fetchone():
        return unbound('call_before_creation')
    if db.execute("SELECT 1 FROM pool_call WHERE pool_id=? AND slot<? AND outcome='unknown' LIMIT 1", (pool, created)).fetchone():
        return None
    # The pool starts at the last call to its launch in block G that did not fail and comes before
    # the pool's first call there: the graduation. Without one, at the start of block G.
    first = db.execute('SELECT position,ix FROM pool_call WHERE pool_id=? AND slot=? ORDER BY position,ix LIMIT 1',
                       (pool, created)).fetchone()
    first = tuple(first) if first else (2**31, 0)
    graduation = db.execute("SELECT position,ix FROM call_index WHERE target=? AND slot=? AND kind='call' AND outcome!='failed' "
                            'AND (position,ix)<(?,?) ORDER BY position DESC,ix DESC LIMIT 1', (launch_id, created, *first)).fetchone()
    lower = (created, *graduation) if graduation else (created, -1, -1)
    lp_first = found['token_a'] == token
    supply, collected = launch['total_supply'], launch['xrs_collected']
    h = (supply, collected) if lp_first else (collected, supply)
    # The launch's calls and moves since G, which could change the pool without calling it: ingest
    # gates them only once the pool is bound. Moves to or from the pool's own ID are gated at ingest
    # whatever the binding, and call_index and pool_gate are built and cut back together.
    for row in db.execute("SELECT * FROM call_index WHERE target=? AND slot>=? AND kind!='deploy'", (launch_id, created)).fetchall():
        add_gate(db, pool, row['slot'], row['position'], row['ix'], row['signature'],
                 'launch_call' if row['kind'] == 'call' else 'launch_move', row['outcome'])
    db.execute("UPDATE pool_anchor SET status='walking',reason=NULL,launch_id=?,created_slot=?,bound_slot=?,bound_position=?,"
               'bound_ix=?,anchor_obs=NULL,check_obs=NULL,from_kind=NULL,from_slot=NULL,from_position=NULL,from_ix=NULL,'
               'state_a=NULL,state_b=NULL,fee_bps=NULL,derive_hi=NULL,derive_hash=NULL,epoch=?,rules_version=?,fails=0,work=?,'
               'h_a=?,h_b=?,h_equal=NULL WHERE pool_id=?',
               (launch_id, created, *lower, epoch, ANCHOR_RULES, canonical({'lower': 'creation'}), h[0], h[1], pool))
    return True


def clean_read(db, obs):
    """A read still judged clean on the blocks kept now."""
    if obs is None or obs['verdict'] != 'clean':
        return False
    if block_hash_at(db, obs['hi_slot']) != obs['hi_hash']:
        db.execute("UPDATE pool_obs SET verdict='pending',hi_hash=NULL,role=NULL WHERE obs_id=?", (obs['obs_id'],))
        return False
    return True


def ensure_replay(db, pool, slot):
    db.execute("INSERT OR IGNORE INTO pool_replay(pool_id,status,stopped_reason,last_event_slot,pending) "
               "VALUES(?,'stopped','not_proven',?,0)", (pool, slot))


def derive(db, anchor, read, result, epoch):
    """Write a new proven point: its first row, the replay's position there, and the anchor."""
    pool, calls, m, state = anchor['pool_id'], result['calls'], result['m'], result['state']
    lower = key_of(anchor, 'bound_')
    work = json.loads(anchor['work'] or '{}')
    creation = work.get('lower') == 'creation'
    h = (int(anchor['h_a']), int(anchor['h_b'])) if anchor['h_a'] is not None and anchor['h_b'] is not None else None
    unique = result['reached'] and result['members'] is not None and len(result['members']) == 1 and m == 0
    h_equal = int(state == h) if creation and unique and h is not None else None
    kind = None
    if creation and unique and state == h and lower[1] >= 0:
        kind, first = 'pool_created', lower
    else:
        kind = 'first_known'
        # A state proven only after a barrier (a gate, or a call the walk could not step back over)
        # is drawn at that barrier, never at the lower bound below it.
        start = lower if result['reached'] else tuple(result['stop_key'])
        if m == 0 and start[1] < 0:
            if not calls:
                return False
            m, state = 1, forward_step(state, calls[0], read['fee_bps'])
        first = start if m == 0 else key_of(calls[m - 1])
    ensure_replay(db, pool, first[0])
    db.execute('DELETE FROM pool_event WHERE pool_id=? AND (slot,position,ix)>=(?,?,?)', (pool, *first))
    db.execute('INSERT INTO pool_event VALUES(?,?,?,?,NULL,?,NULL,NULL,?,?,NULL)', (pool, *first, kind, str(state[0]), str(state[1])))
    replay = db.execute('SELECT * FROM pool_replay WHERE pool_id=?', (pool,)).fetchone()
    old_stretch = replay['proof'] is not None and replay['served_from_slot'] is not None and replay['served_through_slot'] is not None \
        and kind == 'first_known' and not creation
    identity = kind == 'pool_created' and m == 0 and not calls
    db.execute("UPDATE pool_replay SET status='running',stopped_reason=NULL,waiting_signature=NULL,waiting_for=NULL,through_slot=?,"
               "through_position=?,through_ix=?,token_a=?,token_b=?,fee_bps=?,reserve_a=?,reserve_b=?,proof='derived',pending=1,"
               'launch_id=? WHERE pool_id=?', (*first, read['token_a'], read['token_b'], read['fee_bps'], str(state[0]), str(state[1]),
                                              anchor['launch_id'], pool))
    if identity:
        # The read is the creation itself (no call between them): that one row is served at once.
        db.execute("UPDATE pool_replay SET served_from_slot=?,served_from_position=?,served_from_ix=?,served_through_slot=?,"
                   "served_through_position=?,served_through_ix=?,start_from='creation',start_slot=?,checked_slot=? WHERE pool_id=?",
                   (*first, *first, first[0], read['lo_slot'], pool))
    elif not old_stretch:
        db.execute('UPDATE pool_replay SET served_from_slot=NULL,served_from_position=NULL,served_from_ix=NULL,served_through_slot=NULL,'
                   'served_through_position=NULL,served_through_ix=NULL,start_from=NULL,start_slot=NULL,checked_slot=NULL WHERE pool_id=?',
                   (pool,))
    db.execute("UPDATE pool_anchor SET status='derived',anchor_obs=?,from_kind=?,from_slot=?,from_position=?,from_ix=?,state_a=?,"
               'state_b=?,fee_bps=?,derive_hi=?,derive_hash=?,epoch=?,rules_version=?,h_equal=? WHERE pool_id=?',
               (read['obs_id'], 'creation' if kind == 'pool_created' else 'later', *first, str(state[0]), str(state[1]),
                read['fee_bps'], read['hi_slot'], read['hi_hash'], epoch, ANCHOR_RULES, h_equal, pool))
    db.execute("UPDATE pool_obs SET role='anchor' WHERE obs_id=?", (read['obs_id'],))
    # (a) The walk reached the creation, the launch's own figures are one of the states that land
    # on the read, and a swap in between paid a fee large enough to check the arithmetic.
    if creation and result['reached'] and h is not None and h in result['members'] and evidence(calls, read['fee_bps']):
        confirm(db, pool, read)
    replay_pool(db, pool, REPLAY_MINIMUM)
    return True


def confirm(db, pool, read):
    """The anchor is checked: its replay is served from its first row on."""
    anchor = db.execute('SELECT * FROM pool_anchor WHERE pool_id=?', (pool,)).fetchone()
    first = key_of(anchor, 'from_')
    db.execute("UPDATE pool_anchor SET status='confirmed',check_obs=? WHERE pool_id=?", (read['obs_id'], pool))
    db.execute("UPDATE pool_replay SET proof='confirmed',served_from_slot=?,served_from_position=?,served_from_ix=?,"
               'served_through_slot=NULL,served_through_position=NULL,served_through_ix=NULL,start_from=?,start_slot=?,checked_slot=?,'
               'launch_id=? WHERE pool_id=?', (*first, anchor['from_kind'], first[0], read['lo_slot'], anchor['launch_id'], pool))
    # A stretch served before this one goes, a bounded number of events a refresh (it is no
    # longer served either way: only events from the first row on are read); sweep_old_events
    # takes the rest on later refreshes.
    if old_events(db, pool, first, OLD_EVENTS) >= OLD_EVENTS:
        db.execute('UPDATE pool_replay SET sweep=1 WHERE pool_id=?', (pool,))
    record_match(db, pool, read)


def old_events(db, pool, first, limit):
    """Delete up to limit events of the pool below its first served row; returns how many went."""
    return db.execute('DELETE FROM pool_event WHERE pool_id=? AND (slot,position,ix) IN (SELECT slot,position,ix FROM pool_event '
                      'WHERE pool_id=? AND (slot,position,ix)<(?,?,?) LIMIT ?)', (pool, pool, *first, limit)).rowcount


def sweep_old_events(db, budget):
    """The events of replaced stretches beyond what confirm deleted, at most budget a refresh."""
    for row in db.execute("SELECT pool_id,proof,served_from_slot,served_from_position,served_from_ix FROM pool_replay "
                          'INDEXED BY pool_replay_sweep WHERE sweep=1 ORDER BY pool_id LIMIT ?', (ANCHOR_POOLS,)).fetchall():
        if budget <= 0:
            break
        gone = 0
        if row[1] == 'confirmed' and row[2] is not None:
            gone = old_events(db, row[0], (row[2], row[3], row[4]), budget)
            budget -= gone
        if gone == 0 or budget > 0:
            db.execute('UPDATE pool_replay SET sweep=NULL WHERE pool_id=?', (row[0],))


def record_match(db, pool, read):
    db.execute('INSERT OR IGNORE INTO pool_check(pool_id) VALUES(?)', (pool,))
    db.execute('UPDATE pool_check SET match_obs=?,match_hi=?,match_hash=? WHERE pool_id=?',
               (read['obs_id'], read['hi_slot'], read['hi_hash'], pool))
    db.execute("UPDATE pool_replay SET checked_slot=? WHERE pool_id=? AND proof='confirmed'", (read['lo_slot'], pool))
    db.execute("UPDATE pool_obs SET role=coalesce(role,'match') WHERE obs_id=?", (read['obs_id'],))


def reanchor(db, pool, lower, kind):
    """The pool's history broke at lower (a gate, a stop, or the last match before a divergence):
    a new proof is worked out from there. What was served stays served (and says it waits) until
    the new stretch is confirmed."""
    replay = db.execute('SELECT * FROM pool_replay WHERE pool_id=?', (pool,)).fetchone()
    if replay is not None and replay['proof'] == 'confirmed' and replay['served_from_slot'] is not None:
        if replay['served_through_slot'] is None:
            last = db.execute('SELECT slot,position,ix FROM pool_event WHERE pool_id=? AND (slot,position,ix)<=(?,?,?) '
                              'ORDER BY slot DESC,position DESC,ix DESC LIMIT 1',
                              (pool, *(key_of(replay, 'through_') if replay['through_slot'] is not None else lower))).fetchone()
            if last is None:
                unserve(db, pool)
            else:
                db.execute('UPDATE pool_replay SET served_through_slot=?,served_through_position=?,served_through_ix=? WHERE pool_id=?',
                           (*last, pool))
    elif replay is not None and replay['served_through_slot'] is None:
        unserve(db, pool)
    db.execute("UPDATE pool_replay SET status='stopped',stopped_reason='not_proven',pending=0 WHERE pool_id=? AND proof IS NOT NULL",
               (pool,))
    db.execute("UPDATE pool_anchor SET status='walking',bound_slot=?,bound_position=?,bound_ix=?,anchor_obs=NULL,check_obs=NULL,"
               'derive_hi=NULL,derive_hash=NULL,work=? WHERE pool_id=?', (*lower, canonical({'lower': kind}), pool))


def failed_pair(db, anchor, read):
    """A read that refutes the derived state: it becomes the next anchor read; after three, the pool
    is not proven at all (until the rules or the wire's epoch change)."""
    pool, fails = anchor['pool_id'], anchor['fails'] + 1
    replay = db.execute('SELECT served_through_slot,proof FROM pool_replay WHERE pool_id=?', (pool,)).fetchone()
    first = key_of(anchor, 'from_') if anchor['from_slot'] is not None else None
    if replay is not None and replay['served_through_slot'] is not None and anchor['from_kind'] != 'creation' and first:
        # A stretch proven before stays served; only the refuted one goes.
        db.execute('DELETE FROM pool_event WHERE pool_id=? AND (slot,position,ix)>=(?,?,?)', (pool, *first))
        db.execute("UPDATE pool_replay SET status='stopped',stopped_reason='not_proven',pending=0 WHERE pool_id=?", (pool,))
    else:
        unserve(db, pool)
    if fails >= 3:
        db.execute("UPDATE pool_anchor SET status='unprovable',reason='node_disagrees',fails=? WHERE pool_id=?", (fails, pool))
        unserve(db, pool)
    else:
        db.execute("UPDATE pool_anchor SET status='walking',fails=?,anchor_obs=?,derive_hi=NULL,derive_hash=NULL WHERE pool_id=?",
                   (fails, None if read is None else read['obs_id'], pool))
    if read is not None:
        db.execute("UPDATE pool_obs SET role='held' WHERE obs_id=?", (read['obs_id'],))


def replay_passed(db, replay, pool, slot):
    """True when the replay has taken every call of the pool at or below slot (and, for a launch
    pool, is held at no gate at or below it)."""
    if replay['through_slot'] is None or replay['status'] == 'stopped':
        return False
    after = key_of(replay, 'through_')
    if db.execute('SELECT 1 FROM pool_call WHERE pool_id=? AND (slot,position,ix)>(?,?,?) AND slot<=? LIMIT 1',
                  (pool, *after, slot)).fetchone():
        return False
    return replay['proof'] is None or not gates_between(db, pool, after, (slot + 1, -1, -1), limit=1)


def state_before(db, pool, slot, start=None):
    """The pool's replayed state just before block slot: its newest event below it (from start on)."""
    clause, params = '', []
    if start is not None:
        clause, params = 'AND (slot,position,ix)>=(?,?,?) ', list(start)
    return db.execute('SELECT * FROM pool_event WHERE pool_id=? AND slot<? ' + clause + 'ORDER BY slot DESC,position DESC,ix DESC LIMIT 1',
                      (pool, slot, *params)).fetchone()


def shadow(db, pool, start_key, state, until_slot, fee):
    """The state a replay from state after start_key reaches just before until_slot, by at most
    CHECK_CALLS calls; None when a call cannot be followed or there are more."""
    calls = db.execute("SELECT * FROM pool_call WHERE pool_id=? AND (slot,position,ix)>(?,?,?) AND slot<? AND outcome!='failed' "
                       'ORDER BY slot,position,ix LIMIT ?', (pool, *start_key, until_slot, CHECK_CALLS + 1)).fetchall()
    if len(calls) > CHECK_CALLS or any(c['outcome'] == 'unknown' for c in calls):
        return None, []
    return forward(state, calls, fee), calls


def self_test(db, pool, replay, anchor, read):
    """A clean read the replay has passed is compared with the replay's state there. A match is
    recorded; a disagreement is only counted, unless an earlier disagreeing read from another
    refresh, replayed forward, lands on this one with a swap large enough to check the arithmetic
    between them: a confirmed divergence."""
    start = key_of(anchor, 'from_') if anchor is not None and anchor['from_slot'] is not None else None
    event = state_before(db, pool, read['lo_slot'], start)
    if event is None:
        return 'seen'
    if same_pool_state(read, replay['token_a'], replay['token_b'], replay['fee_bps'], (int(event['reserve_a']), int(event['reserve_b']))):
        record_match(db, pool, read)
        return 'match'
    db.execute('INSERT OR IGNORE INTO pool_check(pool_id) VALUES(?)', (pool,))
    check = db.execute('SELECT * FROM pool_check WHERE pool_id=?', (pool,)).fetchone()
    db.execute('UPDATE pool_check SET disagreements=disagreements+1 WHERE pool_id=?', (pool,))
    earlier = None if check['disagree_obs'] is None else \
        db.execute('SELECT * FROM pool_obs WHERE obs_id=?', (check['disagree_obs'],)).fetchone()
    db.execute('UPDATE pool_check SET disagree_obs=? WHERE pool_id=?', (read['obs_id'], pool))
    if earlier is not None and earlier['refresh'] != read['refresh'] and earlier['lo_slot'] < read['lo_slot'] and clean_read(db, earlier) \
            and (earlier['token_a'], earlier['token_b'], earlier['fee_bps']) == (read['token_a'], read['token_b'], read['fee_bps']):
        landed, calls = shadow(db, pool, (earlier['hi_slot'] + 1, -1, -1), read_state(earlier), read['lo_slot'], read['fee_bps'])
        if landed == read_state(read) and evidence(calls, read['fee_bps']):
            diverge(db, pool, replay, anchor, check)
    return 'disagree'


def diverge(db, pool, replay, anchor, check):
    """Two reads agree with each other and not with the replay: the replay stops at its last match."""
    db.execute('UPDATE pool_check SET diverged=1 WHERE pool_id=?', (pool,))
    limit = check['match_hi']
    if replay['proof'] is not None:
        if limit is None:
            limit = anchor['derive_hi'] if anchor and anchor['derive_hi'] is not None else None
        if limit is None:
            return recheck(db, pool)
        db.execute('DELETE FROM pool_event WHERE pool_id=? AND slot>?', (pool, limit))
        db.execute('UPDATE pool_replay SET served_through_slot=NULL WHERE pool_id=?', (pool,))
        replay = db.execute('SELECT * FROM pool_replay WHERE pool_id=?', (pool,)).fetchone()
        last = db.execute('SELECT slot,position,ix FROM pool_event WHERE pool_id=? ORDER BY slot DESC,position DESC,ix DESC LIMIT 1',
                          (pool,)).fetchone()
        db.execute('UPDATE pool_replay SET through_slot=?,through_position=?,through_ix=? WHERE pool_id=?',
                   (*(last if last else (None, None, None)), pool))
        return reanchor(db, pool, (limit + 1, -1, -1), 'match')
    # A deployed pool: its events above the last match go, and its replay stops there.
    if limit is None:
        first = db.execute('SELECT slot,position,ix FROM pool_event WHERE pool_id=? ORDER BY slot,position,ix LIMIT 1', (pool,)).fetchone()
        if first is None:
            return None
        db.execute('DELETE FROM pool_event WHERE pool_id=? AND (slot,position,ix)>(?,?,?)', (pool, *first))
    else:
        db.execute('DELETE FROM pool_event WHERE pool_id=? AND slot>?', (pool, limit))
    last = db.execute('SELECT * FROM pool_event WHERE pool_id=? ORDER BY slot DESC,position DESC,ix DESC LIMIT 1', (pool,)).fetchone()
    db.execute("UPDATE pool_replay SET status='stopped',stopped_reason='node_disagrees',waiting_signature=NULL,waiting_for=NULL,"
               'through_slot=?,through_position=?,through_ix=?,reserve_a=?,reserve_b=?,pending=0 WHERE pool_id=?',
               (*key_of(last), last['reserve_a'], last['reserve_b'], pool))


def resume(db, pool, replay, read):
    """A pool stopped by a divergence starts again by itself when a later read equals a replay from
    its last match."""
    check = db.execute('SELECT * FROM pool_check WHERE pool_id=?', (pool,)).fetchone()
    if check['disagree_obs'] is not None:
        last = db.execute('SELECT refresh,lo_slot FROM pool_obs WHERE obs_id=?', (check['disagree_obs'],)).fetchone()
        if last is not None and (last[0] == read['refresh'] or last[1] >= read['lo_slot']):
            return 'seen'
    if replay['through_slot'] is None:
        return 'seen'
    landed, _calls = shadow(db, pool, key_of(replay, 'through_'), (int(replay['reserve_a']), int(replay['reserve_b'])),
                            read['lo_slot'], replay['fee_bps'])
    if landed is None or not same_pool_state(read, replay['token_a'], replay['token_b'], replay['fee_bps'], landed):
        return 'seen'
    db.execute('UPDATE pool_check SET diverged=0 WHERE pool_id=?', (pool,))
    db.execute("UPDATE pool_replay SET status='running',stopped_reason=NULL,pending=1 WHERE pool_id=?", (pool,))
    replay_pool(db, pool, REPLAY_MINIMUM)
    record_match(db, pool, read)
    return 'match'


def clear_gates(db, pool, replay, until_slot):
    """Mark every gate of the pool after the replay's position and before until_slot cleared (a
    read there equals the held state). Its own gates are marked one by one; the gates of every
    launch pool are cleared as one range kept on its replay, never copied per pool."""
    through = key_of(replay, 'through_')
    db.execute('UPDATE pool_gate SET cleared=1 WHERE pool_id=? AND (slot,position,ix)>(?,?,?) AND slot<? AND cleared=0',
               (pool, *through, until_slot))
    cleared = cleared_range(db, pool)
    start = through
    if cleared is not None and cleared[0] <= through and through[0] < cleared[1]:
        # The new range follows on from the one kept: one range covers both.
        start, until_slot = cleared[0], max(until_slot, cleared[1])
    db.execute('UPDATE pool_replay SET cleared_from_slot=?,cleared_from_position=?,cleared_from_ix=?,cleared_until_slot=? '
               'WHERE pool_id=?', (*start, until_slot, pool))


def judge(db, read, replay, anchor):
    """What one new clean read does for its pool (step d). Returns its role."""
    pool = read['pool_id']
    if anchor is not None and anchor['status'] in ('binding', 'walking', 'recheck'):
        return 'held'
    if replay is None:
        return 'seen'
    if anchor is not None and anchor['status'] == 'unprovable':
        return 'seen'
    gate = next_gate(db, pool, key_of(replay, 'through_')) \
        if replay['proof'] is not None and replay['waiting_for'] == 'check' and replay['through_slot'] is not None else None
    if gate is not None and read['lo_slot'] > gate['slot']:
        # The replay waits at a gate. With no call of the pool since it, a read equal to the held
        # state shows the gate changed nothing; anything else starts a new proof from the gate.
        calls = db.execute("SELECT 1 FROM pool_call WHERE pool_id=? AND (slot,position,ix)>(?,?,?) AND slot<=? AND outcome!='failed' "
                           'LIMIT 1', (pool, *key_of(gate), read['hi_slot'])).fetchone()
        if calls is None and same_pool_state(read, replay['token_a'], replay['token_b'], replay['fee_bps'],
                                             (int(replay['reserve_a']), int(replay['reserve_b']))):
            clear_gates(db, pool, replay, read['lo_slot'])
            db.execute("UPDATE pool_replay SET status='running',waiting_signature=NULL,waiting_for=NULL,pending=1 WHERE pool_id=?",
                       (pool,))
            if anchor is not None and anchor['status'] == 'derived':
                proven = db.execute('SELECT * FROM pool_obs WHERE obs_id=?', (anchor['anchor_obs'],)).fetchone()
                if proven is not None and proven['refresh'] != read['refresh'] and \
                        any(evidence([c], read['fee_bps']) for c in swaps_between(db, pool, proven['hi_slot'], read['lo_slot'])):
                    confirm(db, pool, read)
            record_match(db, pool, read)
            replay_pool(db, pool, REPLAY_MINIMUM)
            return 'match'
        reanchor(db, pool, key_of(gate), 'gate')
        return 'held'
    if anchor is not None and anchor['status'] == 'derived':
        proven = db.execute('SELECT * FROM pool_obs WHERE obs_id=?', (anchor['anchor_obs'],)).fetchone()
        if proven is None:
            return 'seen'
        if proven['refresh'] == read['refresh'] or read['lo_slot'] <= proven['hi_slot']:
            return 'seen'
        if not replay_passed(db, replay, pool, read['hi_slot']):
            return None
        event = state_before(db, pool, read['lo_slot'], key_of(anchor, 'from_'))
        if event is not None and same_pool_state(read, replay['token_a'], replay['token_b'], replay['fee_bps'],
                                                 (int(event['reserve_a']), int(event['reserve_b']))):
            # (b) A later read from another refresh lands where the replay is, with a swap in
            # between whose fee checks the arithmetic.
            if any(evidence([c], read['fee_bps']) for c in swaps_between(db, pool, proven['hi_slot'], read['lo_slot'])):
                confirm(db, pool, read)
                return 'check'
            record_match(db, pool, read)
            return 'match'
        failed_pair(db, anchor, read)
        return 'held'
    check = db.execute('SELECT diverged FROM pool_check WHERE pool_id=?', (pool,)).fetchone()
    if replay['proof'] is None and replay['status'] == 'stopped' and replay['stopped_reason'] == 'node_disagrees' and check and check[0]:
        return resume(db, pool, replay, read)
    if replay['proof'] is None and replay['status'] == 'stopped' and replay['stopped_reason'] in ('no_deploy', 'not_proven'):
        return 'seen'
    if not replay_passed(db, replay, pool, read['hi_slot']):
        return None if replay['status'] != 'stopped' else 'seen'
    return self_test(db, pool, replay, anchor, read)


def verdicts(db, through, limit):
    """Step a: reads whose window has ended and that the wire has passed are judged clean (no call
    of the pool and no gate of it in the window went through), busy, or left pending (an outcome
    there is not known yet). Two reads of a pool from one refresh that differ are both void."""
    done = 0
    for obs in db.execute("SELECT * FROM pool_obs INDEXED BY pool_obs_pending WHERE verdict='pending' AND hi_slot IS NOT NULL "
                          'AND hi_slot<=? ORDER BY hi_slot DESC LIMIT ?', (through, limit)).fetchall():
        done += 1
        if db.execute('SELECT verdict FROM pool_obs WHERE obs_id=?', (obs['obs_id'],)).fetchone()[0] != 'pending':
            continue
        pool = obs['pool_id']
        twins = db.execute("SELECT * FROM pool_obs WHERE pool_id=? AND refresh=? AND obs_id!=? AND verdict!='void'",
                           (pool, obs['refresh'], obs['obs_id'])).fetchall()
        if any(not same_pool_state(t, obs['token_a'], obs['token_b'], obs['fee_bps'], read_state(obs)) for t in twins):
            db.execute("UPDATE pool_obs SET verdict='void',role=NULL WHERE pool_id=? AND refresh=?", (pool, obs['refresh']))
            continue
        outcomes = {row[0] for row in db.execute('SELECT outcome FROM pool_call WHERE pool_id=? AND slot BETWEEN ? AND ?',
                                                 (pool, obs['lo_slot'], obs['hi_slot']))}
        outcomes |= {gate['outcome'] for gate in gates_between(db, pool, (obs['lo_slot'], -1, -1), (obs['hi_slot'] + 1, -1, -1))}
        outcomes.discard('failed')
        if 'confirmed' in outcomes:
            db.execute("UPDATE pool_obs SET verdict='busy',role=NULL WHERE obs_id=?", (obs['obs_id'],))
        elif not outcomes:
            db.execute("UPDATE pool_obs SET verdict='clean',hi_hash=?,role=NULL WHERE obs_id=?",
                       (block_hash_at(db, obs['hi_slot']), obs['obs_id']))
        else:
            db.execute("UPDATE pool_obs SET role='unknown' WHERE obs_id=?", (obs['obs_id'],))
    return done


def prune(db, limit):
    """Step f: reads no longer needed go: busy and void ones, used ones nothing refers to, and a
    pool's clean reads held for its proof beyond the earliest OBS_PENDING_PER_POOL (the walk
    starts from the earliest)."""
    held = db.execute("DELETE FROM pool_obs WHERE obs_id IN (SELECT o.obs_id FROM pool_obs o WHERE o.role='held' AND "
                      "(SELECT count(*) FROM pool_obs e WHERE e.pool_id=o.pool_id AND e.role='held' AND "
                      '(e.lo_slot,e.obs_id)<(o.lo_slot,o.obs_id))>=? LIMIT ?)', (OBS_PENDING_PER_POOL, limit)).rowcount
    limit -= held
    referred = 'SELECT anchor_obs FROM pool_anchor WHERE anchor_obs IS NOT NULL UNION SELECT check_obs FROM pool_anchor ' \
               'WHERE check_obs IS NOT NULL UNION SELECT match_obs FROM pool_check WHERE match_obs IS NOT NULL ' \
               'UNION SELECT disagree_obs FROM pool_check WHERE disagree_obs IS NOT NULL'
    return db.execute('DELETE FROM pool_obs WHERE obs_id IN (SELECT obs_id FROM pool_obs INDEXED BY pool_obs_spent '
                      "WHERE (verdict IN ('busy','void') OR role IS NOT NULL) AND (verdict IN ('busy','void') OR role!='held') "
                      'AND obs_id NOT IN (' + referred + ') ORDER BY obs_id LIMIT ?)', (limit,)).rowcount


def update_pool_anchors(index, budget=None):
    """Prove launch pools' histories from the node's reads (the steps a to g of this keeper).

    The caller holds the writer transaction and a savepoint for this keeper, after the mirror
    keeper. Its rows are never reset: a fault rolls back this refresh's step only.
    """
    db = index.db
    deadline = time.monotonic() + (ANCHOR_SECONDS if budget is None else budget)
    state = anchor_state(index)
    wire_state = state_of(index, 'tokens_wire_state') or {}
    mirror = state_of(index, 'tokens_mirror_state') or {}
    serving = mirror.get('serving_generation')
    if wire_state.get('version') == TOKENS_WIRE_VERSION and type(wire_state.get('through_slot')) is int \
            and type(wire_state.get('epoch')) is int:
        through, epoch = wire_state['through_slot'], wire_state['epoch']
        state['epoch'] = max(state['epoch'], epoch)
        # (g) Proofs made by other rules or over other wire rows are worked out again.
        for (pool,) in db.execute("SELECT pool_id FROM pool_anchor WHERE status IN ('walking','derived','confirmed') "
                                  'AND (epoch IS NOT ? OR rules_version IS NOT ?) LIMIT ?', (epoch, ANCHOR_RULES, RECHECKS)).fetchall():
            recheck(db, pool)
        db.execute("UPDATE pool_anchor SET status='binding',reason=NULL WHERE status='unprovable' AND reason!='not_bound' "
                   'AND (epoch IS NOT ? OR rules_version IS NOT ?)', (epoch, ANCHOR_RULES))
        # (a) Verdicts.
        verdicts(db, through, OBS_EVAL)
        # A replay that stopped at a call it cannot follow starts a new proof after that call.
        for row in db.execute("SELECT r.pool_id,r.through_slot,r.through_position,r.through_ix FROM pool_replay r JOIN pool_anchor a "
                              "ON a.pool_id=r.pool_id WHERE r.status='stopped' AND r.proof IS NOT NULL AND a.status IN "
                              "('derived','confirmed') AND r.stopped_reason IN (%s) LIMIT ?" % ','.join('?' * len(STOPS)),
                              (*STOPS, ANCHOR_POOLS)).fetchall():
            after = (row[1], row[2], row[3]) if row[1] is not None else (-1, -1, -1)
            stop = db.execute("SELECT slot,position,ix FROM pool_call WHERE pool_id=? AND (slot,position,ix)>(?,?,?) AND outcome!='failed' "
                              'ORDER BY slot,position,ix LIMIT 1', (row[0], *after)).fetchone()
            if stop is not None:
                reanchor(db, row[0], tuple(stop), 'stop')
        # (b) Binding.
        if type(serving) is int:
            for anchor in anchors_in_turn(db, "status IN ('binding','recheck')", state['bind_after']):
                if time.monotonic() >= deadline:
                    break
                if anchor['status'] == 'recheck':
                    unserve(db, anchor['pool_id'])
                bind(db, anchor, serving, through, epoch)
                state['bind_after'] = anchor['turn']
        # (c) Walks back from the earliest clean read after each pool's lower bound.
        left, first = ANCHOR_STEPS, True
        for anchor in anchors_in_turn(db, "status='walking'", state['walk_after']):
            if time.monotonic() >= deadline or left <= 0:
                break
            pool = anchor['pool_id']
            read = None
            if anchor['anchor_obs'] is not None:
                read = db.execute('SELECT * FROM pool_obs WHERE obs_id=?', (anchor['anchor_obs'],)).fetchone()
                if not clean_read(db, read):
                    if read is None:
                        state['lost'] += 1
                    read = None
                    db.execute('UPDATE pool_anchor SET anchor_obs=NULL WHERE pool_id=?', (pool,))
            if read is None:
                # Any clean read (one already used to prove or check the pool included), but none
                # found useless.
                for found in db.execute("SELECT * FROM pool_obs WHERE pool_id=? AND verdict='clean' AND (role IS NULL OR role!='seen') "
                                        'AND lo_slot>? ORDER BY lo_slot,obs_id', (pool, anchor['bound_slot'])).fetchall():
                    if clean_read(db, found):
                        read = found
                        break
            if read is None:
                state['walk_after'] = anchor['turn']
                continue
            result = walk_back(db, pool, key_of(anchor, 'bound_'), read, read['fee_bps'], left, first, deadline)
            first = False
            if result is None:
                break
            state['walk_after'] = anchor['turn']
            left -= result['steps']
            if result.get('contradiction'):
                failed_pair(db, anchor, None)
                db.execute("UPDATE pool_obs SET role='seen' WHERE obs_id=?", (read['obs_id'],))
                continue
            derive(db, anchor, read, result, epoch)
        # (d) Confirmations, self-tests and gate checks, one new clean read each. A read the replay
        # has not reached yet stays to be judged later; the reads are taken round from a cursor, so
        # such reads never keep the others from being judged.
        def unjudged(after):
            return db.execute("SELECT * FROM pool_obs INDEXED BY pool_obs_new WHERE verdict='clean' AND role IS NULL "
                              'AND obs_id>? ORDER BY obs_id LIMIT ?', (after, CHECKS)).fetchall()
        cursor = state['checks_after']
        reads = unjudged(cursor)
        if not reads and cursor:
            cursor, reads = 0, unjudged(0)
        state['checks_after'] = reads[-1]['obs_id'] if len(reads) == CHECKS else 0
        for read in reads:
            if time.monotonic() >= deadline:
                state['checks_after'] = cursor
                break
            cursor = read['obs_id']
            if not clean_read(db, read):
                continue
            pool = read['pool_id']
            replay = db.execute('SELECT * FROM pool_replay WHERE pool_id=?', (pool,)).fetchone()
            anchor = db.execute('SELECT * FROM pool_anchor WHERE pool_id=?', (pool,)).fetchone()
            role = judge(db, read, replay, anchor)
            if role is not None:
                db.execute('UPDATE pool_obs SET role=coalesce(role,?) WHERE obs_id=?', (role, read['obs_id']))
        # Old events of replaced stretches that confirm left.
        sweep_old_events(db, OLD_EVENTS)
        # (f) Prune.
        prune(db, OBS_PRUNE)
    counts = {status: 0 for status in ('bound', 'derived', 'confirmed', 'unprovable')}
    for status, number in db.execute('SELECT status,count(*) FROM pool_anchor GROUP BY status'):
        if status in BOUND:
            counts['bound'] += number
        if status in counts:
            counts[status] += number
    counts['h1_differs'] = db.execute('SELECT count(*) FROM pool_anchor WHERE h_equal=0').fetchone()[0]
    counts['disagreements'], counts['diverged'] = db.execute(
        'SELECT coalesce(sum(disagreements),0),coalesce(sum(diverged),0) FROM pool_check').fetchone()
    state.update(status='ready', counts=counts)
    index.setmeta('tokens_anchor_state', canonical(state))
    return state


def anchors_part(index):
    """coverage.tokens.anchors: how many launch pools are bound, derived, confirmed and unprovable,
    and the counters an operator watches."""
    value = state_of(index, 'tokens_anchor_state') or {}
    counts = value.get('counts') if type(value.get('counts')) is dict else {}
    out = {'status': value.get('status', 'building') if value.get('status') in ('ready', 'unavailable') else 'building'}
    for key in ('bound', 'derived', 'confirmed', 'unprovable', 'h1_differs', 'disagreements', 'diverged'):
        out[key] = counts.get(key) if type(counts.get(key)) is int else 0
    out['lost'] = value.get('lost') if type(value.get('lost')) is int else 0
    return out


# ---- What coverage says ------------------------------------------------------------

def slot_or_none(value):
    return value if type(value) is int and value >= 0 else None


def coverage_part(index):
    wire_state = state_of(index, 'tokens_wire_state') or {}
    mirror = state_of(index, 'tokens_mirror_state') or {}
    return {'wire': {'status': wire_state.get('status', 'building'), 'through_slot': wire_state.get('through_slot'),
                     'tip_slot': wire_state.get('tip_slot'), 'routes': TOKEN_ROUTES_VERSION},
            'mirror': {'status': 'ready' if type(mirror.get('serving_generation')) is int else 'building',
                       'swept_through_slot': slot_or_none(mirror.get('swept_through_slot')),
                       'cycle_started_slot': slot_or_none(mirror.get('cycle_started_slot'))},
            'search_mode': 'trigram' if has_search(index.db) else 'prefix', 'anchors': anchors_part(index)}


# ---- Routes ------------------------------------------------------------------------

ROUTES = {
    'tokens_receivers': 'both', 'tokens_newest': 'mirror', 'tokens_maker': 'mirror', 'tokens_search': 'mirror',
    'tokens_symbol': 'mirror', 'tokens_meta': 'mirror', 'token': 'mirror', 'token_moves': 'wire', 'pool_prices': 'wire',
    'pool_trades': 'wire', 'address_tokens': 'wire'}
CURSOR_ROUTES = ('tokens_receivers', 'tokens_newest', 'tokens_maker', 'tokens_symbol', 'token_moves', 'pool_prices',
                 'pool_trades', 'address_tokens')
# The routes that answer registry rows: each row also carries the block time its token was made.
REGISTRY_ROUTES = ('tokens_receivers', 'tokens_newest', 'tokens_maker', 'tokens_search', 'tokens_symbol')


def match(path, params):
    """(kind, identifier) for a token route path, or None when the path is not one.

    The symbol list's identifier is its text folded as names and symbols are stored, so its
    cursors are bound to the symbol they list.
    """
    found = re.fullmatch(r'/history/tokens/(receivers|newest|search|meta|symbol)', path)
    if found:
        kind = 'tokens_' + found.group(1)
        allowed = {'q'} if kind == 'tokens_search' else {'ids'} if kind == 'tokens_meta' else \
            {'q', 'cursor'} if kind == 'tokens_symbol' else {'cursor'}
        if not set(params) <= allowed or kind in ('tokens_search', 'tokens_meta') and set(params) != allowed \
                or kind == 'tokens_symbol' and 'q' not in params:
            raise ValueError('invalid token query')
        if kind != 'tokens_symbol':
            return kind, None
        value = params['q']
        value = search_text(value[0] if type(value) is list and len(value) == 1 else value)
        if value is None:
            raise ValueError('invalid search text')
        return kind, searchable(value)
    for pattern, kind, query in ((r'/history/tokens/maker/([1-9A-HJ-NP-Za-km-z]{32,44})', 'tokens_maker', {'cursor'}),
                                 (r'/history/token/([A-Za-z0-9_-]{1,128})', 'token', set()),
                                 (r'/history/token/([A-Za-z0-9_-]{1,128})/moves', 'token_moves', {'cursor'}),
                                 (r'/history/pool/([A-Za-z0-9_-]{1,128})/prices', 'pool_prices', {'cursor'}),
                                 (r'/history/pool/([A-Za-z0-9_-]{1,128})/trades', 'pool_trades', {'cursor'}),
                                 (r'/history/address/([1-9A-HJ-NP-Za-km-z]{32,44})/tokens', 'address_tokens', {'cursor'})):
        found = re.fullmatch(pattern, path)
        if found:
            if not set(params) <= query:
                raise ValueError('invalid token query')
            return kind, found.group(1)
    if re.match(r'/history/(tokens|token|pool)(/|$)', path) or re.fullmatch(r'/history/address/[^/]+/tokens', path):
        raise ValueError('invalid token route')
    return None


def valid_before(kind, before):
    """The shape of a cursor's position for each token route."""
    integer = lambda n, low=0: type(n) is int and low <= n < 2**53
    listed = lambda v: type(v) is str and LISTED_ID.fullmatch(v) is not None
    if type(before) is not list:
        return False
    if kind in ('tokens_receivers', 'tokens_newest', 'tokens_maker', 'tokens_symbol'):
        return len(before) == 2 and integer(before[0]) and listed(before[1])
    if kind in ('token_moves', 'pool_prices', 'pool_trades'):
        return len(before) == 3 and integer(before[0], 1) and integer(before[1]) and before[1] < 4096 \
            and integer(before[2]) and before[2] < 256
    if kind == 'address_tokens':
        return len(before) == 2 and integer(before[0], 1) and type(before[1]) is str and TOKEN_ID.fullmatch(before[1]) is not None
    return False


# Unicode's White_Space characters that are not in category Zs (those are found by category).
# U+FEFF is not white space.
SEARCH_SPACE = '\t\n\x0b\x0c\r\x85\u2028\u2029'


def search_trim(value):
    start, end = 0, len(value)
    while start < end and (value[start] in SEARCH_SPACE or unicodedata.category(value[start]) == 'Zs'):
        start += 1
    while end > start and (value[end - 1] in SEARCH_SPACE or unicodedata.category(value[end - 1]) == 'Zs'):
        end -= 1
    return value[start:end]


def search_text(value):
    """The text that may be searched as a token name, by the steps of token_search.json, or None.

    NFKC; white space trimmed, then one leading '$' and white space again; 1 to 64 code
    points of letters (L), digits (N), spaces, '_' or '-', with combining marks (Mn, Mc)
    only right after a letter, a digit or another such mark; at least one letter or digit.
    """
    if type(value) is not str or utf16_units(value) > 1024:
        return None
    value = search_trim(unicodedata.normalize('NFKC', value))
    if value.startswith('$'):
        value = search_trim(value[1:])
    if not 1 <= len(value) <= 64:
        return None
    joins = False
    for c in value:
        kind = unicodedata.category(c)
        if kind[0] in 'LN':
            joins = True
        elif kind in ('Mn', 'Mc') and joins:
            pass
        elif c in ' _-':
            joins = False
        else:
            return None
    if not any(unicodedata.category(c)[0] in 'LN' for c in value):
        return None
    return value


def meta_ids(value):
    if type(value) is not str or not 1 <= len(value) <= 1024:
        return None
    ids = value.split(',')
    if not 1 <= len(ids) <= META_IDS or not all(TOKEN_ID.fullmatch(i) for i in ids):
        return None
    return list(dict.fromkeys(ids))


class Guard:
    """A VM-step and time budget over the queries of one answer."""

    def __init__(self, db):
        self.db, self.steps, self.deadline = db, 0, time.monotonic() + QUERY_SECONDS

    def __enter__(self):
        def progress():
            self.steps += 1000
            return int(self.steps > QUERY_VM_STEPS or time.monotonic() >= self.deadline)
        self.db.set_progress_handler(progress, 1000)
        return self

    def __exit__(self, *_args):
        self.db.set_progress_handler(None, 0)
        if time.monotonic() >= self.deadline:
            raise ValueError('token query exceeded time bound')


def wire_ready(state, coverage):
    tip = coverage.get('tip')
    return (state is not None and state.get('version') == TOKENS_WIRE_VERSION and state.get('status') == 'ready'
            and tip is not None and state.get('through_slot') == tip['slot'] and state.get('revision') == coverage.get('revision'))


def registry_out(row, receivers=None, with_receivers=False):
    out = {'token_id': row['token_id'], 'name': row['name'], 'symbol': row['symbol'], 'decimals': row['decimals'],
           'current_supply': row['current_supply'], 'max_supply': row['max_supply'],
           'mint_authority': row['mint_authority'], 'mint_policy': row['mint_policy'], 'created_slot': row['created_slot'],
           'odd_id': bool(row['odd_id']), 'rwa_hash': row['rwa_hash'], 'read_at_slot': row['read_at_slot']}
    if with_receivers:
        out['receivers_confirmed'] = receivers
    return out


def stamps(db, slots):
    slots = sorted({s for s in slots if type(s) is int})
    found = {}
    for start in range(0, len(slots), 500):
        part = slots[start:start + 500]
        for slot, stamp in db.execute("SELECT slot,json_extract(data,'$.poh_timestamp') FROM blocks WHERE slot IN (%s)"
                                      % ','.join('?' * len(part)), part):
            found[slot] = stamp if type(stamp) is int and 0 < stamp < 2**53 else None
    return found


def encode_cursor(kind, ident, revision, tip, before):
    value = {'kind': kind, 'address': ident, 'revision': revision, 'tip_slot': tip['slot'], 'tip_hash': tip['hash'],
             'before': before}
    return base64.urlsafe_b64encode(canonical(value).encode()).decode().rstrip('=')


def answer(index, coverage, kind, ident, query, cursor):
    """The data of one token route on one read snapshot; the caller has checked the cursor."""
    db = index.db
    wire_state = state_of(index, 'tokens_wire_state')
    mirror = state_of(index, 'tokens_mirror_state') or {}
    serving = mirror.get('serving_generation')
    wired, mirrored = wire_ready(wire_state, coverage), type(serving) is int
    need = ROUTES[kind]
    tip, before = coverage.get('tip'), None
    if cursor:
        value = json.loads(base64.urlsafe_b64decode(cursor + '=' * (-len(cursor) % 4)))
        tip, before = {'slot': value['tip_slot'], 'hash': value['tip_hash']}, value['before']
    if (need in ('wire', 'both') and not wired) or (need in ('mirror', 'both') and not mirrored) or tip is None:
        state = wire_state or {}
        return {'data': None, 'progress': {
            'status': (state.get('status', 'building') if need != 'mirror' and not wired else 'building'),
            'complete_through_slot': state.get('through_slot'), 'tip_slot': coverage['tip']['slot'] if coverage.get('tip') else None,
            'swept_tokens': mirror.get('swept_tokens', 0), 'registry_count': mirror.get('registry_count', 0)},
            'error': {'code': 'not_ready', 'message': 'The token tables are not ready yet.'}}
    result = {'snapshot_tip': tip}
    if wired:
        result['counted_through_slot'] = wire_state['through_slot']
    if mirrored:
        # Left out when not known for the generation served: an answer never carries a null slot.
        for key in ('swept_through_slot', 'cycle_started_slot'):
            if slot_or_none(mirror.get(key)) is not None:
                result[key] = mirror[key]
    revision = int(index.meta('revision') or 0)
    page = {'token_moves': PAGE, 'pool_prices': PRICES_PAGE, 'pool_trades': TRADES_PAGE, 'address_tokens': ADDRESS_PAGE}.get(kind, PAGE)
    # One Guard for the whole answer: the block-time lookup of a list page counts against the
    # same steps and seconds as the reader.
    with Guard(db):
        data, extra, *resume = ROUTE_READERS[kind](db, serving, wired, ident, query, tip, before, page)
        # Every answer carries next and truncated; only the paged routes ever set them.
        result.update(next=None, truncated=False)
        if kind in CURSOR_ROUTES:
            more = len(data) > page
            data = data[:page]
            if more:
                result.update(next=encode_cursor(kind, ident, revision, tip, extra(data[-1])), truncated=True)
            elif resume and resume[0] is not None:
                # A reader that stopped at its own bound gives where the next page goes on from.
                result.update(next=encode_cursor(kind, ident, revision, tip, resume[0]), truncated=True)
        elif kind == 'tokens_search':
            result['more'], result['same_symbol_count'] = extra
            result['equal_order'] = 'oldest'
        if kind in REGISTRY_ROUTES:
            made_times(db, data, tip)
    result['data'] = data
    return result


def made_times(db, rows, tip):
    """Sets created_time_ms on a page of registry rows, from one stamps() read of the page's
    created slots: None for the first block, a block above the answer's tip, or one whose time
    is not known (as the token record has it)."""
    made = lambda row: row['created_slot'] if type(row['created_slot']) is int and 0 < row['created_slot'] <= tip['slot'] else None
    times = stamps(db, [made(row) for row in rows])
    for row in rows:
        row['created_time_ms'] = times.get(made(row))


def receivers_of(db, ids, wired):
    if not wired or not ids:
        return {}
    marks = ','.join('?' * len(ids))
    return dict(db.execute(f'SELECT token_id,receivers_confirmed FROM token_activity WHERE token_id IN ({marks})', ids).fetchall())


def read_receivers(db, serving, wired, _ident, _query, _tip, before, page):
    rows = []
    if before is None or before[0] > 0:
        clause, params = '', []
        if before is not None:
            clause, params = 'AND (a.receivers_confirmed<? OR (a.receivers_confirmed=? AND a.token_id>?)) ', [before[0], before[0], before[1]]
        for row in db.execute('SELECT r.*,a.receivers_confirmed AS receivers FROM token_activity a INDEXED BY token_activity_receivers '
                              'JOIN token_registry r ON r.token_id=a.token_id AND r.generation=? WHERE a.receivers_confirmed>0 '
                              + clause + 'ORDER BY a.receivers_confirmed DESC,a.token_id LIMIT ?', (serving, *params, page + 1)):
            rows.append(registry_out(row, row['receivers'], True))
        before = None
    resume = None
    if len(rows) <= page:
        # Tokens no wallet has received yet, by ID along the primary key ('+' keeps SQLite
        # off the generation indexes, which would sort). At most TAIL_SCAN registry rows
        # are looked at a page; a page cut short there goes on from the last row looked at.
        after, scanned = before[1] if before is not None else '', 0
        for row in db.execute('SELECT r.*,EXISTS(SELECT 1 FROM token_activity a WHERE a.token_id=r.token_id '
                              'AND a.receivers_confirmed>0) AS received FROM token_registry r WHERE r.token_id>? '
                              'AND +r.generation=? ORDER BY r.token_id LIMIT ?', (after, serving, TAIL_SCAN)):
            scanned += 1
            after = row['token_id']
            if not row['received']:
                rows.append(registry_out(row, 0, True))
                if len(rows) > page:
                    break
        if len(rows) <= page and scanned == TAIL_SCAN:
            resume = [0, after]
    return rows, lambda row: [row['receivers_confirmed'], row['token_id']], resume


def newest_clause(before, tip, alias='r'):
    clause, params = f'AND {alias}.created_slot IS NOT NULL AND {alias}.created_slot<=? ', [tip['slot']]
    if before is not None:
        clause += f'AND ({alias}.created_slot<? OR ({alias}.created_slot=? AND {alias}.token_id>?)) '
        params += [before[0], before[0], before[1]]
    return clause, params


def read_newest(db, serving, wired, _ident, _query, tip, before, page):
    clause, params = newest_clause(before, tip)
    found = db.execute('SELECT r.* FROM token_registry r INDEXED BY token_registry_newest WHERE r.generation=? ' + clause
                       + 'ORDER BY r.created_slot DESC,r.token_id LIMIT ?', (serving, *params, page + 1)).fetchall()
    receivers = receivers_of(db, [row['token_id'] for row in found], wired)
    return ([registry_out(row, receivers.get(row['token_id'], 0), wired) for row in found],
            lambda row: [row['created_slot'], row['token_id']])


def maker_rows(db, serving, address, before, tip, limit):
    """A maker's tokens, newest first: two index walks in the same order, merged.

    Tokens without a created_slot are never listed, as in the newest order."""
    clause, params = newest_clause(before, tip)
    by_authority = db.execute('SELECT r.* FROM token_registry r INDEXED BY token_registry_maker WHERE r.generation=? '
                              'AND r.mint_authority=? ' + clause + 'ORDER BY r.created_slot DESC,r.token_id LIMIT ?',
                              (serving, address, *params, limit)).fetchall()
    clause, params = newest_clause(before, tip, 'l')
    # A launch counts only for the token whose own mint authority is that launch contract, so a
    # contract that names someone else's token can neither list it nor give it an outcome.
    by_launch = db.execute('SELECT r.*,l.contract_id AS launch_contract,l.finalized AS launch_finalized,'
                           'l.dex_pool_id AS launch_pool,l.read_at_slot AS launch_read_at_slot FROM launch l '
                           'INDEXED BY launch_creator JOIN token_registry r ON r.token_id=l.token_id '
                           'AND r.generation=l.generation WHERE l.generation=? AND l.creator=? ' + clause
                           + 'AND r.created_slot=l.created_slot AND r.mint_authority=l.contract_id '
                           'ORDER BY l.created_slot DESC,l.token_id LIMIT ?', (serving, address, *params, limit)).fetchall()
    merged = {row['token_id']: row for row in [*by_authority, *by_launch]}
    return sorted(merged.values(), key=lambda row: (-row['created_slot'], row['token_id']))[:limit]


def launch_outcome(row):
    """A maker row's launch, from the launch walk's own columns: None for a token no launch made."""
    if 'launch_contract' not in row.keys() or row['launch_contract'] is None:
        return None
    return {'contract_id': row['launch_contract'], 'finalized': None if row['launch_finalized'] is None else bool(row['launch_finalized']),
            'dex_pool_id': row['launch_pool'], 'read_at_slot': row['launch_read_at_slot']}


def read_maker(db, serving, wired, address, _query, tip, before, page):
    found = maker_rows(db, serving, address, before, tip, page + 1)
    receivers = receivers_of(db, [row['token_id'] for row in found], wired)
    return ([{**registry_out(row, receivers.get(row['token_id'], 0), wired), 'launch': launch_outcome(row)} for row in found],
            lambda row: [row['created_slot'], row['token_id']])


def is_address32(value):
    """True for base58 text that is exactly 32 bytes (a wallet address)."""
    if type(value) is not str or not ACCOUNT.fullmatch(value):
        return False
    number = 0
    for c in value:
        number = number * 58 + B58.index(c)
    return (number.bit_length() + 7) // 8 + len(value) - len(value.lstrip('1')) == 32


B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'


def starters(db, serving, rows):
    """The wallet that started each row's launch: only when the token's mint authority is a launch
    contract (an ID, not a wallet) whose launch names the token, and the launch's creator is a
    32-byte address equal to the contract's owner as the chain records it. One lookup a row."""
    out = {}
    for row in rows:
        authority, found = row['mint_authority'], None
        if type(authority) is str and TOKEN_ID.fullmatch(authority) and not ACCOUNT.fullmatch(authority):
            launch = db.execute('SELECT token_id,creator,owner FROM launch WHERE contract_id=? AND generation=?',
                                (authority, serving)).fetchone()
            if launch and launch['token_id'] == row['token_id'] and is_address32(launch['creator']) \
                    and launch['creator'] == launch['owner']:
                found = launch['creator']
        out[row['token_id']] = found
    return out


def found_rows(db, serving, wired, rows):
    """Search and symbol-list rows: registry fields, receiving wallets, and the launch's starter."""
    receivers = receivers_of(db, [row['token_id'] for row in rows], wired)
    started = starters(db, serving, rows)
    return [{**registry_out(row, receivers.get(row['token_id'], 0), wired), 'launch_creator': started[row['token_id']]}
            for row in rows]


def oldest_first(rows):
    """Rows of one or more walks merged in the equal group's order: created slot up, then ID down."""
    unique = list({row['token_id']: row for row in rows}.values())
    unique.sort(key=lambda row: row['token_id'], reverse=True)
    unique.sort(key=lambda row: row['created_slot'])
    return unique


def read_search(db, serving, wired, _ident, query, _tip, _before, page):
    """Exact ID, then folded symbol or name equal, oldest first, then prefixes, then substrings.

    Each step reads at most page + 1 rows by its index, never a sort over everything. The
    whole matches come before every prefix, so a token whose name is the whole text is never
    pushed out by 25 longer symbols or names that start with it. Equal symbols and names are
    one group, oldest first, each walk going backwards along its newest-first index; tokens
    with no created slot come after them, by ID.
    """
    q = search_text(query.get('q'))
    if q is None:
        raise ValueError('invalid search text')
    folded, found, more = searchable(q), {}, False

    def take(rows):
        nonlocal more
        for row in rows:
            if row['token_id'] in found:
                continue
            if len(found) == page:
                more = True
                return
            found[row['token_id']] = row
    if TOKEN_ID.fullmatch(q):
        take(db.execute('SELECT * FROM token_registry INDEXED BY token_registry_id WHERE generation=? AND token_id=? COLLATE NOCASE '
                        'LIMIT ?', (serving, q, page + 1)))
    if folded:
        walks = (('token_registry_symbol', 'fold_symbol'), ('token_registry_name_newest', 'fold_name'))
        take(oldest_first([row for index, column in walks for row in db.execute(
            f'SELECT * FROM token_registry INDEXED BY {index} WHERE generation=? AND {column}=? AND created_slot IS NOT NULL '
            'ORDER BY created_slot ASC,token_id DESC LIMIT ?', (serving, folded, page + 1))]))
        if not more:
            undated = [row for index, column in walks for row in db.execute(
                f'SELECT * FROM token_registry INDEXED BY {index} WHERE generation=? AND {column}=? AND created_slot IS NULL '
                'ORDER BY token_id LIMIT ?', (serving, folded, page + 1))]
            take(sorted({row['token_id']: row for row in undated}.values(), key=lambda row: row['token_id']))
        end = folded + '\U0010ffff'
        if not more:
            take(db.execute('SELECT * FROM token_registry INDEXED BY token_registry_symbol WHERE generation=? AND fold_symbol>? '
                            'AND fold_symbol<? ORDER BY fold_symbol,created_slot DESC,token_id LIMIT ?',
                            (serving, folded, end, page + 1)))
        if not more:
            take(db.execute('SELECT * FROM token_registry INDEXED BY token_registry_name_newest WHERE generation=? '
                            'AND fold_name>=? AND fold_name<? ORDER BY fold_name,created_slot DESC,token_id LIMIT ?',
                            (serving, folded, end, page + 1)))
    if not more and TOKEN_ID.fullmatch(q):
        take(db.execute('SELECT * FROM token_registry INDEXED BY token_registry_id WHERE generation=? '
                        'AND token_id>=? COLLATE NOCASE AND token_id<? COLLATE NOCASE ORDER BY token_id COLLATE NOCASE LIMIT ?',
                        (serving, q, q + '\x7f', page + 1)))
    if not more and len(folded) >= 3 and has_search(db):
        take(db.execute('SELECT r.* FROM token_search s JOIN token_registry r ON r.rowid=s.rowid WHERE token_search MATCH ? '
                        'AND r.generation=? ORDER BY s.rowid DESC LIMIT ?', ('"' + folded + '"', serving, page + 1)))
    same = capped(db, 'SELECT 1 FROM token_registry WHERE generation=? AND fold_symbol=?', (serving, folded)) if folded else 0
    return found_rows(db, serving, wired, list(found.values())), (more, same)


def read_symbol(db, serving, wired, folded, _query, tip, before, page):
    """Every token whose folded symbol is the text, oldest first (created slot up, then ID down),
    made at or below the answer's tip; a page goes on after its cursor's [created_slot, token_id].
    A text that folds to nothing (only characters that draw as nothing) lists no token, as search
    finds none: the symbols that fold to '' are blanks, never a match."""
    order = lambda row: [row['created_slot'], row['token_id']]
    if not folded:
        return [], order
    clause, params = 'AND created_slot IS NOT NULL AND created_slot<=? ', [tip['slot']]
    if before is not None:
        clause += 'AND (created_slot>? OR (created_slot=? AND token_id<?)) '
        params += [before[0], before[0], before[1]]
    found = db.execute('SELECT * FROM token_registry INDEXED BY token_registry_symbol WHERE generation=? AND fold_symbol=? '
                       + clause + 'ORDER BY created_slot ASC,token_id DESC LIMIT ?', (serving, folded, *params, page + 1)).fetchall()
    return found_rows(db, serving, wired, found), order


def read_meta(db, serving, _wired, _ident, query, _tip, _before, _page):
    ids = meta_ids(query.get('ids'))
    if ids is None:
        raise ValueError('invalid ids')
    marks = ','.join('?' * len(ids))
    found = {row['token_id']: row for row in db.execute(
        f'SELECT token_id,symbol,name,decimals,read_at_slot FROM token_registry WHERE generation=? AND token_id IN ({marks})',
        (serving, *ids))}
    return [dict(found[i]) for i in ids if i in found], None


def capped(db, sql, params):
    return db.execute('SELECT count(*) FROM (' + sql + ' LIMIT ' + str(CAP) + ')', params).fetchone()[0]


def read_token(db, serving, wired, token_id, _query, tip, _before, _page):
    row = db.execute('SELECT * FROM token_registry WHERE token_id=? AND generation=?', (token_id, serving)).fetchone()
    if row is None:
        return None, None
    activity = db.execute('SELECT * FROM token_activity WHERE token_id=?', (token_id,)).fetchone() if wired else None
    launch = db.execute('SELECT * FROM launch WHERE generation=? AND token_id=? ORDER BY read_at_slot DESC LIMIT 1',
                        (serving, token_id)).fetchone()
    pools = db.execute('SELECT p.pool_id,p.quote_token,p.read_at_slot,g.token_a,g.token_b,g.reserve_a,g.reserve_b,g.fee_bps,'
                       'g.is_active FROM token_pool p INDEXED BY token_pool_size LEFT JOIN pool_registry g ON g.pool_id=p.pool_id '
                       'AND g.generation=p.generation WHERE p.generation=? AND p.token_id=? ORDER BY p.quote_side_xrs DESC,p.pool_id '
                       'LIMIT ?', (serving, token_id, POOLS_SHOWN)).fetchall()
    pool_count = capped(db, 'SELECT 1 FROM token_pool WHERE generation=? AND token_id=?', (serving, token_id))
    out = registry_out(row)
    makers = [m for m in ([launch['creator']] if launch and launch['creator'] else []) + [row['mint_authority']] if m]
    maker_ids = set()
    for maker in dict.fromkeys(makers):
        if ACCOUNT.fullmatch(maker):
            maker_ids.update(r['token_id'] for r in maker_rows(db, serving, maker, None, tip, CAP))
    out.update(
        activity=None if activity is None else {**{k: activity[k] for k in (
            'first_seen_slot', 'last_slot', 'sends_confirmed', 'sends_all', 'mints_confirmed', 'mint_sum_raw',
            'burns_confirmed', 'burn_sum_raw', 'receivers_confirmed')}, **last_confirmed(db, token_id, activity)},
        launch=None if launch is None else {k: (bool(launch[k]) if k == 'finalized' and launch[k] is not None else launch[k])
                                            for k in ('contract_id', 'token_id', 'creator', 'xrs_collected', 'target',
                                                      'tokens_remaining', 'trade_count', 'finalized', 'dex_pool_id',
                                                      'description', 'read_at_slot')},
        pools=[{'pool_id': p['pool_id'], 'token_a': p['token_a'], 'token_b': p['token_b'], 'quote_token': p['quote_token'],
                'reserve_a': p['reserve_a'], 'reserve_b': p['reserve_b'], 'fee_bps': p['fee_bps'],
                'is_active': None if p['is_active'] is None else bool(p['is_active']), 'read_at_slot': p['read_at_slot']}
               for p in pools],
        pool_count=pool_count,
        pools_complete=pools_complete(db, serving, wired, token_id, pools, pool_count, launch),
        same_symbol_count=capped(db, 'SELECT 1 FROM token_registry WHERE generation=? AND fold_symbol=? AND token_id!=?',
                                 (serving, row['fold_symbol'], token_id)) if row['fold_symbol'] else 0,
        maker_count=min(len(maker_ids), CAP),
        created_time_ms=stamps(db, [row['created_slot']]).get(row['created_slot']) if row['created_slot'] else None)
    return out, None


def last_confirmed(db, token_id, activity):
    """The token's last issue, send or burn that went through: its block (kept in token_activity),
    the block's time, and its signature by one seek down the primary key; all three None when no
    confirmed move is counted."""
    slot, signature = activity['last_confirmed_slot'], None
    if slot is not None:
        found = db.execute("SELECT signature FROM token_move WHERE token_id=? AND slot=? AND outcome='confirmed' "
                           'ORDER BY position DESC,ix DESC LIMIT 1', (token_id, slot)).fetchone()
        signature = found[0] if found else None
    if signature is None:
        return {'last_confirmed_slot': None, 'last_confirmed_time_ms': None, 'last_confirmed_signature': None}
    return {'last_confirmed_slot': slot, 'last_confirmed_time_ms': stamps(db, [slot]).get(slot), 'last_confirmed_signature': signature}


def pools_complete(db, serving, wired, token_id, pools, pool_count, launch=None):
    """True only when the last finished pool sweep started after the token's newest pool
    event, and every listed pool was read after it; never without the wire tables, and
    never while the token's launch, or the pool its graduation made, is still to be read."""
    if not wired:
        return False
    mirror = {}
    try:
        mirror = json.loads(db.execute("SELECT value FROM metadata WHERE key='tokens_mirror_state'").fetchone()[0])
    except (TypeError, ValueError):
        return False
    # The start of the last whole pool sweep of the generation served, never of one still being built.
    started = mirror.get('pools_cycle_started_slot')
    if type(started) is not int:
        return False
    if launch is not None:
        # A graduation makes its pool by a call to the launch, not by a deploy, so it is
        # not a pool event: the pool is known only once the launch and then the pool are read.
        waiting = [i for i in (launch['contract_id'], launch['dex_pool_id']) if i]
        if db.execute('SELECT 1 FROM token_queue WHERE kind=\'contract\' AND id IN (%s) LIMIT 1'
                      % ','.join('?' * len(waiting)), waiting).fetchone():
            return False
        if launch['finalized'] and launch['dex_pool_id'] and launch['dex_pool_id'] not in {p['pool_id'] for p in pools} \
                and not db.execute('SELECT 1 FROM token_pool WHERE generation=? AND token_id=? AND pool_id=?',
                                   (serving, token_id, launch['dex_pool_id'])).fetchone():
            return False
    # Each a single step down an index, however many pools the token has.
    newest = max([-1] + [found[0] for side in ('a', 'b') for found in [db.execute(
        f'SELECT last_event_slot FROM pool_replay INDEXED BY pool_replay_{side} WHERE token_{side}=? '
        'ORDER BY last_event_slot DESC LIMIT 1', (token_id,)).fetchone()] if found])
    if started <= newest:
        return False
    if pool_count > len(pools):
        found = db.execute('SELECT read_at_slot FROM token_pool INDEXED BY token_pool_read WHERE generation=? AND token_id=? '
                           'ORDER BY read_at_slot LIMIT 1', (serving, token_id)).fetchone()
        oldest = found[0] if found else None
    else:
        oldest = min((p['read_at_slot'] for p in pools), default=None)
    return oldest is None or oldest > newest


def read_moves(db, _serving, _wired, token_id, _query, tip, before, page):
    clause, params = '', []
    if before is not None:
        clause, params = 'AND (slot,position,ix)<(?,?,?) ', before
    found = db.execute('SELECT * FROM token_move WHERE token_id=? AND slot<=? ' + clause
                       + 'ORDER BY slot DESC,position DESC,ix DESC LIMIT ?', (token_id, tip['slot'], *params, page + 1)).fetchall()
    times = stamps(db, [row['slot'] for row in found])
    return ([{'signature': r['signature'], 'slot': r['slot'], 'position': r['position'], 'ix': r['ix'], 'kind': r['kind'],
              'from_addr': r['from_addr'], 'to_addr': r['to_addr'], 'amount_raw': r['amount_raw'], 'outcome': r['outcome'],
              'block_time_ms': times.get(r['slot'])} for r in found],
            lambda row: [row['slot'], row['position'], row['ix']])


def served(db, pool_id):
    """The stretch of a pool's events that is served, as an SQL clause and its parameters: every
    event of a deployed pool; for a launch pool, only its proven stretch (none while it is being
    proven)."""
    replay = db.execute('SELECT * FROM pool_replay WHERE pool_id=?', (pool_id,)).fetchone()
    if replay is None or replay['proof'] is None:
        return '', []
    if replay['served_from_slot'] is None:
        return 'AND 0 ', []
    clause, params = 'AND (slot,position,ix)>=(?,?,?) ', list(key_of(replay, 'served_from_'))
    if replay['served_through_slot'] is not None:
        clause += 'AND (slot,position,ix)<=(?,?,?) '
        params += list(key_of(replay, 'served_through_'))
    return clause, params


def read_prices(db, _serving, _wired, pool_id, _query, tip, before, page):
    clause, params = served(db, pool_id)
    if before is not None:
        clause, params = clause + 'AND (slot,position,ix)<(?,?,?) ', params + list(before)
    found = db.execute('SELECT * FROM pool_event WHERE pool_id=? AND slot<=? ' + clause
                       + 'ORDER BY slot DESC,position DESC,ix DESC LIMIT ?', (pool_id, tip['slot'], *params, page + 1)).fetchall()
    times = stamps(db, [row['slot'] for row in found])
    return ([{'signature': r['signature'], 'slot': r['slot'], 'position': r['position'], 'ix': r['ix'], 'kind': r['kind'],
              'amount_in': r['amount_in'], 'side': r['side'], 'reserve_a': r['reserve_a'], 'reserve_b': r['reserve_b'],
              'total_lp_shares': r['total_lp_shares'], 'block_time_ms': times.get(r['slot'])} for r in found],
            lambda row: [row['slot'], row['position'], row['ix']])


def read_trades(db, _serving, _wired, pool_id, _query, tip, before, page):
    """A page of a pool's history as trades: each event with what went into and came out of the
    pool, worked out from the event before it. The page's one extra row both shows that a next
    page exists and is the last row's event before it. Only a pool's creation has no event
    before it; anything else without one, a swap whose amount in is not what the replay
    recorded, or liquidity that took something out, fails the answer.

    A launch pool's proven stretch starts with a row that is no trade: 'first_known' (the state
    from which its history is proven; not listed, only the row before the first trade) or its
    creation, which carries the launch contract and no signature or signer."""
    clause, params = served(db, pool_id)
    if before is not None:
        clause, params = clause + 'AND (slot,position,ix)<(?,?,?) ', params + list(before)
    found = db.execute('SELECT * FROM pool_event WHERE pool_id=? AND slot<=? ' + clause
                       + 'ORDER BY slot DESC,position DESC,ix DESC LIMIT ?', (pool_id, tip['slot'], *params, page + 1)).fetchall()
    launch = db.execute('SELECT launch_id FROM pool_replay WHERE pool_id=? AND proof IS NOT NULL', (pool_id,)).fetchone()
    shown = found[:page]
    times = stamps(db, [row['slot'] for row in shown])
    signers = {}
    if shown:
        marks = ','.join('?' * len(shown))
        signers = dict(db.execute("SELECT signature,json_extract(data,'$.signer') FROM transactions WHERE signature IN (%s)" % marks,
                                  [row['signature'] for row in shown]).fetchall())
    rows = []
    for n, event in enumerate(shown):
        if event['kind'] == 'first_known':
            continue
        previous = found[n + 1] if n + 1 < len(found) else None
        row = trade_row(event, previous, times.get(event['slot']), signers.get(event['signature']))
        if event['kind'] == 'pool_created' and launch is not None:
            row['launch_contract'] = launch[0]
        rows.append(row)
    if len(found) > page and found[page]['kind'] != 'first_known':
        # Only its position is used (answer() cuts the page to its size and continues after it).
        rows.append({'slot': found[page]['slot'], 'position': found[page]['position'], 'ix': found[page]['ix']})
    return rows, lambda row: [row['slot'], row['position'], row['ix']]


def trade_row(event, previous, time_ms, signer):
    """One trades row. A swap paid one side in (in_<side>) and the other out (out_<other>); liquidity
    and a creation put both sides in. Exact whole numbers, from the reserves the replay kept."""
    reserves = (int(event['reserve_a']), int(event['reserve_b']))
    ins, outs = [str(reserves[0]), str(reserves[1])], [None, None]
    if previous is not None and previous['kind'] == 'first_known' and event['kind'] == 'pool_created':
        raise ValueError('a pool created after its first known state')
    if event['kind'] == 'pool_created':
        if previous is not None:
            raise ValueError('a pool created twice')
    elif previous is None:
        raise ValueError('a pool event without the one before it')
    else:
        change = (reserves[0] - int(previous['reserve_a']), reserves[1] - int(previous['reserve_b']))
        if event['kind'] == 'swap':
            given = 0 if event['side'] == 'a' else 1
            if event['side'] not in ('a', 'b') or change[given] != int(event['amount_in']) or change[1 - given] > 0:
                raise ValueError('a swap that does not balance')
            ins[given], ins[1 - given] = str(change[given]), None
            outs[1 - given] = str(-change[1 - given])
        else:
            if min(change) < 0:
                raise ValueError('liquidity added that took something out')
            ins = [str(change[0]), str(change[1])]
    return {'signature': event['signature'], 'slot': event['slot'], 'position': event['position'], 'ix': event['ix'],
            'kind': event['kind'], 'side': event['side'], 'in_a': ins[0], 'in_b': ins[1], 'out_a': outs[0], 'out_b': outs[1],
            'reserve_a': event['reserve_a'], 'reserve_b': event['reserve_b'],
            'signer': signer if is_address32(signer) else None, 'block_time_ms': time_ms}


def dated_block(db, slot, later):
    """The first block at or after slot (later) or before it (not later) whose time is known, among
    BLOCK_PROBE blocks: ((slot, ms), True); (None, True) when those blocks have no time; (None,
    False) when there is no block at all on that side."""
    sql = ("SELECT slot,json_extract(data,'$.poh_timestamp') FROM blocks WHERE slot>=? ORDER BY slot LIMIT ?" if later
           else "SELECT slot,json_extract(data,'$.poh_timestamp') FROM blocks WHERE slot<? ORDER BY slot DESC LIMIT ?")
    rows = db.execute(sql, (slot, BLOCK_PROBE)).fetchall()
    for found, stamp in rows:
        if type(stamp) is int and 0 < stamp < 2**53:
            return (found, stamp), True
    return None, bool(rows)


def recent_window(db, pool_id, tip):
    """A pool's last 24 hours, measured back from the time of the answer's tip block: the first
    dated block of the window (found by halving, at most 42 steps of BLOCK_PROBE blocks, then
    checked against the dated block before it), its confirmed swap calls (counted up to
    RECENT_CAP by their own index), whether a call's outcome in it is not known yet, and the
    reserves after the pool's last event before it. None when a block time it needs is missing."""
    through = tip['slot']
    through_ms = stamps(db, [through]).get(through)
    if through_ms is None:
        return None
    target, low, high, since = through_ms - DAY_MS, 1, through, (through, through_ms)
    while low < high:
        middle = (low + high) // 2
        found, _ = dated_block(db, middle, True)
        if found is None:
            return None
        if found[1] >= target:
            high, since = middle, found
        else:
            low = middle + 1
    # The bracket check of spec trades 6.1. On one read of the blocks it holds by the halving
    # itself, even with times that go backwards (the block before the find was probed and found
    # older); it stays so that a halving that ever lands wrong gives no window, not a short one.
    before, any_before = dated_block(db, since[0], False)
    if (before is None and any_before) or (before is not None and before[1] >= target):
        return None
    swaps = db.execute("SELECT count(*) FROM (SELECT 1 FROM pool_call INDEXED BY pool_call_swap WHERE pool_id=? "
                       "AND outcome='confirmed' AND method IN ('swap_a_to_b','swap_b_to_a') AND slot BETWEEN ? AND ? LIMIT ?)",
                       (pool_id, since[0], through, RECENT_CAP)).fetchone()[0]
    unknown = db.execute("SELECT 1 FROM pool_call INDEXED BY pool_call_unknown WHERE outcome='unknown' AND slot BETWEEN ? AND ? "
                         'AND pool_id=? LIMIT 1', (since[0], through, pool_id)).fetchone()
    clause, params = served(db, pool_id)
    opened = db.execute('SELECT slot,reserve_a,reserve_b FROM pool_event WHERE pool_id=? AND slot<? ' + clause
                        + 'ORDER BY slot DESC,position DESC,ix DESC LIMIT 1', (pool_id, since[0], *params)).fetchone()
    return {'since_slot': since[0], 'through_slot': through, 'through_ms': through_ms, 'swaps': swaps,
            'unknown': 1 if unknown else 0, 'open': None if opened is None else dict(opened)}


def complete_through(db, replay, pool_id, tip):
    """The block up to which every call of the pool is in its history: the block before the first
    call the replay has not passed, or the tip when there is none. None without a replay, or when
    it stopped (nothing past its position will be added). A launch pool's history also ends before
    its first gate, and at its served stretch: before the first call or gate after it."""
    if replay is None:
        return None
    explicit = replay['proof'] is not None and replay['served_through_slot'] is not None
    if replay['proof'] is not None and replay['served_from_slot'] is None:
        return None
    if replay['status'] == 'stopped' and not explicit:
        return None
    if explicit:
        after = key_of(replay, 'served_through_')
    else:
        after = (replay['through_slot'], replay['through_position'], replay['through_ix']) \
            if replay['through_slot'] is not None else (-1, -1, -1)
    found = db.execute('SELECT slot FROM pool_call WHERE pool_id=? AND (slot,position,ix)>(?,?,?) AND slot<=? '
                       'ORDER BY slot,position,ix LIMIT 1', (pool_id, *after, tip['slot'])).fetchone()
    end = tip['slot'] if found is None else found[0] - 1
    if replay['proof'] is not None:
        gate = next_gate(db, pool_id, after)
        if gate is not None and gate['slot'] <= tip['slot']:
            end = min(end, gate['slot'] - 1)
    return end


NOT_PROVEN = {'status': 'stopped', 'through_slot': None, 'waiting_signature': None, 'stopped_reason': 'not_proven',
              'start': None, 'waiting_for': None}


def replay_out(db, replay, pool_id):
    """The replay as an answer says it: its status, how far it went, why it waits or stopped, and
    for a launch pool where its proven history starts and the block a node read last checked it.

    A launch pool still being proven answers stopped (not_proven), one found not provable stopped
    (no_deploy, or node_disagrees when the node's reads disagree with every history), and one
    whose proven stretch is served while the next is checked, waiting for a check."""
    if replay is None:
        return None
    anchor = db.execute('SELECT status,reason FROM pool_anchor WHERE pool_id=?', (pool_id,)).fetchone()
    base = {'status': replay['status'], 'through_slot': replay['through_slot'], 'waiting_signature': replay['waiting_signature'],
            'stopped_reason': replay['stopped_reason'], 'start': None, 'waiting_for': replay['waiting_for']}
    if replay['proof'] is None:
        if anchor is not None and anchor['status'] in BOUND:
            return dict(NOT_PROVEN)
        if anchor is not None and anchor['status'] == 'unprovable' and replay['stopped_reason'] in ('no_deploy', 'not_proven'):
            return {**NOT_PROVEN, 'stopped_reason': 'node_disagrees' if anchor['reason'] == 'node_disagrees' else 'no_deploy'}
        if replay['stopped_reason'] == 'not_proven':
            return {**NOT_PROVEN, 'stopped_reason': 'no_deploy'}
        return base
    if replay['served_from_slot'] is None:
        return dict(NOT_PROVEN)
    base['start'] = {'from': replay['start_from'], 'from_slot': replay['start_slot'], 'checked_through_slot': replay['checked_slot'],
                     'launch_id': replay['launch_id']}
    if replay['served_through_slot'] is not None:
        base.update(status='waiting', through_slot=replay['served_through_slot'], waiting_signature=None, stopped_reason=None,
                    waiting_for='check')
    return base


def read_address(db, _serving, _wired, address, _query, tip, before, page):
    clause, params = '', []
    if before is not None:
        clause, params = 'AND (first_slot<? OR (first_slot=? AND token_id>?)) ', [before[0], before[0], before[1]]
    found = db.execute('SELECT * FROM address_token INDEXED BY address_token_order WHERE address=? AND first_slot<=? ' + clause
                       + 'ORDER BY first_slot DESC,token_id LIMIT ?', (address, tip['slot'], *params, page + 1)).fetchall()
    return ([{'token_id': r['token_id'], 'first_slot': r['first_slot'], 'last_slot': r['last_slot'],
              'received_moves': r['received_moves'], 'moves': r['moves']} for r in found],
            lambda row: [row['first_slot'], row['token_id']])


ROUTE_READERS = {'tokens_receivers': read_receivers, 'tokens_newest': read_newest, 'tokens_maker': read_maker,
                 'tokens_search': read_search, 'tokens_symbol': read_symbol, 'tokens_meta': read_meta, 'token': read_token,
                 'token_moves': read_moves, 'pool_prices': read_prices, 'pool_trades': read_trades, 'address_tokens': read_address}


def route_answer(index, coverage, kind, ident, query, cursor):
    """answer() plus the per-route extras that are not a page of rows, under their own Guard.

    pool_prices and pool_trades: the replay, and complete_through_slot; the first prices page
    also the pool's last 24 hours (recent). tokens_symbol: the count of tokens with the folded
    symbol (total), as tokens_search says it (same_symbol_count).
    """
    result = answer(index, coverage, kind, ident, query, cursor)
    if result.get('data') is None:
        return result
    db = index.db
    serving = (state_of(index, 'tokens_mirror_state') or {}).get('serving_generation')
    with Guard(db):
        if kind in ('pool_prices', 'pool_trades'):
            replay = db.execute('SELECT * FROM pool_replay WHERE pool_id=?', (ident,)).fetchone()
            result['replay'] = replay_out(db, replay, ident)
            result['complete_through_slot'] = complete_through(db, replay, ident, result['snapshot_tip'])
            if kind == 'pool_prices' and not cursor:
                result['recent'] = recent_window(db, ident, result['snapshot_tip'])
        elif kind == 'address_tokens':
            result['total'] = capped(db, 'SELECT 1 FROM address_token WHERE address=?', (ident,))
        elif kind == 'tokens_symbol':
            result['total'] = capped(db, 'SELECT 1 FROM token_registry WHERE generation=? AND fold_symbol=?',
                                     (serving, ident)) if ident else 0
    return result

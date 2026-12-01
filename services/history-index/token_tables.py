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
TOKENS_WIRE_VERSION = 3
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

WIRE_TABLES = ('token_move', 'token_activity', 'address_token', 'pool_call', 'pool_event', 'pool_replay', 'tokens_dirty')
MIRROR_TABLES = ('token_registry', 'pool_registry', 'token_pool', 'launch', 'token_absent', 'token_unreadable', 'token_queue')
TOKEN_TABLES = WIRE_TABLES + MIRROR_TABLES
SEARCH_PROBE = "CREATE VIRTUAL TABLE temp.fts_probe USING fts5(a, tokenize='trigram')"
# Going back to the code before the token tables (CLOUD-OPERATIONS.txt prints the same
# statements): the search table first, on the host whose SQLite made it, which removes
# its five tables with it; then the plain tables and the two state keys.
GOING_BACK = ('DROP TABLE IF EXISTS token_search; '
              + ' '.join('DROP TABLE IF EXISTS %s;' % name for name in TOKEN_TABLES)
              + " DELETE FROM metadata WHERE key IN ('tokens_wire_state','tokens_mirror_state','cloud_receipt_priority_cursor');")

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
  signature TEXT NOT NULL,kind TEXT NOT NULL,amount_in TEXT,side TEXT,reserve_a TEXT NOT NULL,reserve_b TEXT NOT NULL,
  total_lp_shares TEXT,PRIMARY KEY(pool_id,slot,position,ix)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS pool_event_slot ON pool_event(slot);
CREATE TABLE IF NOT EXISTS pool_replay(pool_id TEXT PRIMARY KEY,status TEXT NOT NULL,through_slot INTEGER,through_position INTEGER,
  through_ix INTEGER,waiting_signature TEXT,stopped_reason TEXT,token_a TEXT,token_b TEXT,fee_bps INTEGER,reserve_a TEXT,
  reserve_b TEXT,last_event_slot INTEGER NOT NULL,pending INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS pool_replay_a ON pool_replay(token_a,last_event_slot);
CREATE INDEX IF NOT EXISTS pool_replay_b ON pool_replay(token_b,last_event_slot);
CREATE INDEX IF NOT EXISTS pool_replay_pending ON pool_replay(pool_id) WHERE pending=1;
CREATE TABLE IF NOT EXISTS tokens_dirty(slot INTEGER PRIMARY KEY);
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
  reserve_a TEXT,reserve_b TEXT,fee_bps INTEGER,is_active INTEGER,read_at_slot INTEGER NOT NULL,PRIMARY KEY(pool_id,generation));
CREATE INDEX IF NOT EXISTS pool_registry_generation ON pool_registry(generation);
CREATE INDEX IF NOT EXISTS pool_registry_read ON pool_registry(read_at_slot);
CREATE TABLE IF NOT EXISTS token_pool(generation INTEGER NOT NULL,token_id TEXT NOT NULL,pool_id TEXT NOT NULL,quote_token TEXT,
  quote_side_xrs TEXT,read_at_slot INTEGER NOT NULL,PRIMARY KEY(generation,token_id,pool_id));
CREATE INDEX IF NOT EXISTS token_pool_size ON token_pool(generation,token_id,quote_side_xrs DESC,pool_id);
CREATE INDEX IF NOT EXISTS token_pool_read ON token_pool(generation,token_id,read_at_slot);
CREATE TABLE IF NOT EXISTS launch(contract_id TEXT NOT NULL,generation INTEGER NOT NULL,token_id TEXT,creator TEXT,xrs_collected TEXT,
  target TEXT,tokens_remaining TEXT,trade_count INTEGER,finalized INTEGER,dex_pool_id TEXT,description TEXT,
  read_at_slot INTEGER NOT NULL,created_slot INTEGER,owner TEXT,PRIMARY KEY(contract_id,generation));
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
LATER_COLUMNS = (('token_activity', 'last_confirmed_slot', 'INTEGER'), ('launch', 'owner', 'TEXT'))
LATER_INDEXES = {
    'token_registry_name_newest': NAME_INDEX,
    'token_queue_order': QUEUE_INDEX,
    'pool_call_swap': "CREATE INDEX IF NOT EXISTS pool_call_swap ON pool_call(pool_id,slot) WHERE outcome='confirmed' "
                      "AND method IN ('swap_a_to_b','swap_b_to_a')",
    'launch_pool': 'CREATE INDEX IF NOT EXISTS launch_pool ON launch(generation,dex_pool_id)'}


def name_index(db):
    """Bring the token tables of an archive made by an earlier build up to this one's shape.

    Gives it the indexes it lacks (the newest-first name index replaces the old one) and the
    columns added since, each as a nullable last column. A wire or mirror built by the earlier
    code is rebuilt anyway, as their version numbers changed with the columns.
    """
    have = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='index' AND name IN (%s)"
                                         % ','.join('?' * len(LATER_INDEXES)), tuple(LATER_INDEXES))}
    missing = [(table, column, kind) for table, column, kind in LATER_COLUMNS
               if column not in {row[1] for row in db.execute('PRAGMA table_info(%s)' % table)}]
    if len(have) == len(LATER_INDEXES) and not missing:
        return
    db.execute('BEGIN IMMEDIATE')
    try:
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


def ingest(db, tx, slot, position, activity, touched, state):
    """Record one transaction's token moves and pool instructions."""
    instructions = decoded_instructions(tx)
    outcomes = instruction_outcomes(tx, len(instructions))
    moves = []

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
            # pool a launch made when it finished (no deploy), known by a pool method or as the
            # pool a mirrored launch names.
            if (db.execute('SELECT 1 FROM pool_replay WHERE pool_id=?', (contract,)).fetchone()
                    or method in POOL_METHODS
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


def reset_replay(db, pool):
    """Set a pool's replay back to its last kept event; the calls after it are replayed again."""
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
    rows = db.execute('SELECT * FROM pool_call WHERE pool_id=? AND (slot,position,ix)>(?,?,?) ORDER BY slot,position,ix LIMIT ?',
                      (pool, *after, budget + 1)).fetchall()
    reserves = None if r['reserve_a'] is None else [int(r['reserve_a']), int(r['reserve_b'])]
    fee, status, waiting, reason, used = r['fee_bps'], 'running', None, None, 0
    for row in rows[:budget]:
        used += 1
        if row['outcome'] == 'unknown':
            # Nothing past an instruction whose outcome is not known yet is written.
            status, waiting = 'waiting', row['signature']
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
    done = status != 'running' or len(rows) <= budget
    db.execute('UPDATE pool_replay SET status=?,through_slot=?,through_position=?,through_ix=?,waiting_signature=?,'
               'stopped_reason=?,fee_bps=?,reserve_a=?,reserve_b=?,pending=? WHERE pool_id=?', (
                   status, None if after[0] < 0 else after[0], None if after[0] < 0 else after[1],
                   None if after[0] < 0 else after[2], waiting, reason, fee,
                   None if reserves is None else str(reserves[0]), None if reserves is None else str(reserves[1]),
                   0 if done else 1, pool))
    return max(used, 1)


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
    state = {'move_rows': 0, 'odd_ids': 0, 'serving': mirror.get('serving_generation')}

    def reset():
        for table in WIRE_TABLES:
            db.execute('DELETE FROM ' + table)
        state.update(move_rows=0, odd_ids=0)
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
        db.execute('DELETE FROM pool_call WHERE slot>?', (reorg_slot,))
        db.execute('DELETE FROM pool_event WHERE slot>?', (reorg_slot,))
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
            for call in db.execute('SELECT * FROM pool_call INDEXED BY pool_call_slot WHERE slot=? AND position=?',
                                   (slot, tx_row['position'])).fetchall():
                new = outcomes[call['ix']] if call['ix'] < len(outcomes) else 'unknown'
                if new == call['outcome']:
                    continue
                db.execute('UPDATE pool_call SET outcome=? WHERE pool_id=? AND slot=? AND position=? AND ix=?',
                           (new, call['pool_id'], slot, call['position'], call['ix']))
                replay = db.execute('SELECT through_slot,through_position,through_ix FROM pool_replay WHERE pool_id=?',
                                    (call['pool_id'],)).fetchone()
                if replay and (call['method'] == '__deploy__' or replay[0] is not None
                               and (slot, call['position'], call['ix']) <= tuple(replay)):
                    # An outcome before the replay's position changed, or a deploy's outcome
                    # (it decides whether the pool is replayed at all): replay this pool again.
                    db.execute('DELETE FROM pool_event WHERE pool_id=?', (call['pool_id'],))
                    reset_replay(db, call['pool_id'])
                db.execute('UPDATE pool_replay SET pending=1 WHERE pool_id=?', (call['pool_id'],))
                if new == 'confirmed':
                    queue(db, 'contract', call['pool_id'], slot)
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
    replay_pools(db, REPLAY_STEP, deadline)
    tip = tip_of(db)
    block = index.block(through) if through else None
    result = {'version': TOKENS_WIRE_VERSION, 'status': 'ready' if tip is not None and through == tip else 'building',
              'through_slot': through, 'through_hash': block['hash'] if block else None, 'tip_slot': tip,
              'revision': revision, 'move_rows': state['move_rows'], 'odd_ids': state['odd_ids'],
              'transactions': transaction_count_through(db, through)}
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

    def pool(self, row, everywhere=True):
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
            self.db.execute('INSERT OR REPLACE INTO pool_registry VALUES(?,?,?,?,?,?,?,?,?)',
                            (pool_id, generation, *values, self.tip))
            for token_id, quote_token, side in ((a, b, values[3]), (b, a, values[2])):
                if token_id is None:
                    continue
                self.db.execute('INSERT OR REPLACE INTO token_pool VALUES(?,?,?,?,?,?)', (
                    generation, token_id, pool_id, quote_token, self.xrs_value(quote_token, side), self.tip))

    def launch(self, contract_id, value, owner=None):
        """One launch contract's state; owner is the contract's owner as the chain records it."""
        token_id = value.get('token_id')
        pool = value.get('dex_pool_id')
        finalized = value.get('finalized')
        values = (token_id if type(token_id) is str and LISTED_ID.fullmatch(token_id) else None,
                  text(value.get('creator'), 64) or None, amount(value.get('xrs_collected')),
                  amount(value.get('target_liquidity_xrs')), amount(value.get('tokens_remaining')),
                  small(value.get('trade_count')), None if type(finalized) is not bool else int(finalized),
                  pool if type(pool) is str and TOKEN_ID.fullmatch(pool) else None,
                  text(value.get('description'), DESCRIPTION_MAX), text(owner, 64) or None)
        for generation in self.generations():
            created = None
            if values[0] is not None:
                found = self.db.execute('SELECT created_slot FROM token_registry WHERE token_id=? AND generation=?',
                                        (values[0], generation)).fetchone()
                created = found[0] if found else None
            self.db.execute('INSERT OR REPLACE INTO launch(contract_id,generation,token_id,creator,xrs_collected,target,'
                            'tokens_remaining,trade_count,finalized,dex_pool_id,description,owner,read_at_slot,created_slot) '
                            'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', (contract_id, generation, *values, self.tip, created))
        if values[0] and TOKEN_ID.fullmatch(values[0]):
            queue(self.db, 'token', values[0], self.tip)
        if values[7]:
            queue(self.db, 'contract', values[7], self.tip)

    def contract(self, contract_id, answer):
        contract = answer.get('contract') if type(answer) is dict else None
        state = contract.get('state') if type(contract) is dict else None
        if type(state) is not dict:
            return
        if type(state.get('Launchpad')) is dict:
            self.launch(contract_id, state['Launchpad'], contract.get('owner'))
        elif type(state.get('Swap')) is dict:
            swap = state['Swap']
            if 'token_a' in swap and 'token_b' in swap:
                self.pool({'pool_id': contract_id, 'is_active': contract.get('is_active', swap.get('is_active')), **swap})


LAUNCH_KEPT = ('token_id,creator,xrs_collected,target,tokens_remaining,trade_count,finalized,dex_pool_id,description,'
               'read_at_slot,created_slot,owner')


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
        elif read == 'contract':
            db.execute("DELETE FROM token_queue WHERE kind='contract' AND id=?", (item['id'],))
            if item.get('value') is not None:
                mirror.contract(item['id'], item['value'])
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
            'search_mode': 'trigram' if has_search(index.db) else 'prefix'}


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


def read_prices(db, _serving, _wired, pool_id, _query, tip, before, page):
    clause, params = '', []
    if before is not None:
        clause, params = 'AND (slot,position,ix)<(?,?,?) ', before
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
    recorded, or liquidity that took something out, fails the answer."""
    clause, params = '', []
    if before is not None:
        clause, params = 'AND (slot,position,ix)<(?,?,?) ', before
    found = db.execute('SELECT * FROM pool_event WHERE pool_id=? AND slot<=? ' + clause
                       + 'ORDER BY slot DESC,position DESC,ix DESC LIMIT ?', (pool_id, tip['slot'], *params, page + 1)).fetchall()
    shown = found[:page]
    times = stamps(db, [row['slot'] for row in shown])
    signers = {}
    if shown:
        marks = ','.join('?' * len(shown))
        signers = dict(db.execute("SELECT signature,json_extract(data,'$.signer') FROM transactions WHERE signature IN (%s)" % marks,
                                  [row['signature'] for row in shown]).fetchall())
    rows = []
    for n, event in enumerate(shown):
        previous = found[n + 1] if n + 1 < len(found) else None
        rows.append(trade_row(event, previous, times.get(event['slot']), signers.get(event['signature'])))
    if len(found) > page:
        # Only its position is used (answer() cuts the page to its size and continues after it).
        rows.append({'slot': found[page]['slot'], 'position': found[page]['position'], 'ix': found[page]['ix']})
    return rows, lambda row: [row['slot'], row['position'], row['ix']]


def trade_row(event, previous, time_ms, signer):
    """One trades row. A swap paid one side in (in_<side>) and the other out (out_<other>); liquidity
    and a creation put both sides in. Exact whole numbers, from the reserves the replay kept."""
    reserves = (int(event['reserve_a']), int(event['reserve_b']))
    ins, outs = [str(reserves[0]), str(reserves[1])], [None, None]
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
    opened = db.execute('SELECT slot,reserve_a,reserve_b FROM pool_event WHERE pool_id=? AND slot<? '
                        'ORDER BY slot DESC,position DESC,ix DESC LIMIT 1', (pool_id, since[0])).fetchone()
    return {'since_slot': since[0], 'through_slot': through, 'through_ms': through_ms, 'swaps': swaps,
            'unknown': 1 if unknown else 0, 'open': None if opened is None else dict(opened)}


def complete_through(db, replay, pool_id, tip):
    """The block up to which every call of the pool is in its history: the block before the first
    call the replay has not passed, or the tip when there is none. None without a replay, or when
    it stopped (nothing past its position will be added)."""
    if replay is None or replay['status'] == 'stopped':
        return None
    after = (replay['through_slot'], replay['through_position'], replay['through_ix']) \
        if replay['through_slot'] is not None else (-1, -1, -1)
    found = db.execute('SELECT slot FROM pool_call WHERE pool_id=? AND (slot,position,ix)>(?,?,?) AND slot<=? '
                       'ORDER BY slot,position,ix LIMIT 1', (pool_id, *after, tip['slot'])).fetchone()
    return tip['slot'] if found is None else found[0] - 1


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
            replay = db.execute('SELECT status,through_slot,through_position,through_ix,waiting_signature,stopped_reason '
                                'FROM pool_replay WHERE pool_id=?', (ident,)).fetchone()
            result['replay'] = None if replay is None else {k: replay[k] for k in (
                'status', 'through_slot', 'waiting_signature', 'stopped_reason')}
            result['complete_through_slot'] = complete_through(db, replay, ident, result['snapshot_tip'])
            if kind == 'pool_prices' and not cursor:
                result['recent'] = recent_window(db, ident, result['snapshot_tip'])
        elif kind == 'address_tokens':
            result['total'] = capped(db, 'SELECT 1 FROM address_token WHERE address=?', (ident,))
        elif kind == 'tokens_symbol':
            result['total'] = capped(db, 'SELECT 1 FROM token_registry WHERE generation=? AND fold_symbol=?',
                                     (serving, ident)) if ident else 0
    return result

"""Cloud-owned derived history; source ledger/keys/node are never modified.

Requires an operator-supplied, already verified history-index baseline. The
unchanged local L1 supplies canonicality; v4 work/Merkle ancestry is recomputed,
not producer signatures, difficulty or recovery certificates. A failed refresh
retains old public history marked stale, and disables the network-identity gate.
"""
import argparse
import base64
from collections import OrderedDict, deque
import datetime
import hashlib
import http.client
import io
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
import sys
import threading
import time
from urllib.parse import parse_qs, urlsplit
import urllib.request

import history_index as h
import backup_batches
import token_tables
from wire import b58, decode, encode, octets, work_hash

ROSTER_HASH = 'a94a54b7e54ba8920674fb634f383e7cd4bf0315ffcd6d922f0b26b43c4d2da9'
ROSTER_FILE_SHA256 = '9cc06424a588a3f5e20957d423208b80814dfc5d2d3116c2fd9bb0c2ba28cda8'
STABLE_RECORDS = 1000
MAX_LINE = 4 * 1024 * 1024
MAX_FILE = 32 * 1024**3
MAX_SUFFIX_BYTES = 128 * 1024 * 1024
MAX_SUFFIX_RECORDS = 5000
WORK_CACHE_RECORDS = MAX_SUFFIX_RECORDS
MAX_RESPONSE = 4 * 1024 * 1024
MAX_ANCHOR_AGE = 120
MAX_TIP_LAG = 100
REFRESH_SECONDS = 5
OPERATION_SECONDS = 300
HASH = re.compile(r'^[0-9a-f]{64}$')
ACCOUNT_QUERY_SECONDS = 2
ACCOUNT_QUERY_VM_STEPS = 5_000_000
# Requests answered at once, each on its own thread with its own read-only SQLite
# snapshot. The unit allows 16 tasks (TasksMax); the refresh worker, its receipt
# child and the accept loop need some of them. A request beyond the cap is answered
# 503 with Retry-After straight away, so a slow route never queues the others.
MAX_REQUESTS = 8
# How long one connection may take in total to send its request, and again in
# total to take its answer. Each is one deadline, not a timeout per read or write.
REQUEST_SECONDS = 3
# How long the accept loop spends answering a refused connection.
REFUSE_SECONDS = 0.05
RETRY_SECONDS = 2
ACCOUNT = re.compile(r'^[1-9A-HJ-NP-Za-km-z]{32,44}$')
SIGNATURE = re.compile(r'^[1-9A-HJ-NP-Za-km-z]{64,88}$')
# Outcomes checked per refresh. Token and pool instructions come first, with their own
# rotating cursor; the other unknown transactions keep their rotation of up to
# RECEIPT_ROTATION a refresh, and so are never starved by token activity.
RECEIPT_BATCH = 16
RECEIPT_ROTATION = 4
RECEIPT_SECONDS = 4
RECEIPT_RESPONSE = 256 * 1024
RECEIPT_ID = 'xeris-archive-receipt-v1'
DAILY_VERSION = 1
# The first-recorded table behind /history/accounts is kept the same way as the daily
# summary: built behind a watermark in bounded steps inside the refresh.
ACCOUNTS_VERSION = 1
ACCOUNTS_STEP_BLOCKS = 20_000
ACCOUNTS_STEP_SECONDS = 3
ACCOUNTS_CHUNK = 1000
SYSTEM_ADDRESS = '1' * 32
# Blocks the daily summary takes on in one refresh, and the time it may spend. The
# first build over an existing archive therefore runs over several refreshes.
DAILY_STEP_BLOCKS = 20_000
DAILY_STEP_SECONDS = 3
DAILY_CHUNK = 1000
# More changed days than this in one refresh (after an offline import, say) rebuilds
# the summary in bounded steps rather than recomputing every day at once.
DAILY_MAX_CHANGED_DAYS = 64
DAILY_MAX_SPAN = 10_000
DAILY_OUTCOMES = ('confirmed', 'partial', 'failed', 'unknown')
# Every kind wire.py names. A kind a later decoder adds is counted as well.
DAILY_KINDS = ('native_transfer', 'token_transfer', 'token_mint', 'token_burn', 'contract_call',
               'contract_deploy', 'wrap_xrs', 'unwrap_xrs', 'unparsed_instruction')
DAILY_KIND = re.compile(r'^[a-z][a-z0-9_]{0,63}$')
DAILY_TOKEN = re.compile(r'^[\x21-\x7e]{1,128}$')
DAILY_AMOUNT = re.compile(r'^(?:0|[1-9][0-9]{0,19})$')
# Timestamps are milliseconds; a time in the year 10000 or later is not a day.
DAILY_LAST_MS = 253_402_300_800_000
# Token IDs kept in one day's token_transfers: the busiest, so the answer stays small
# and within what readers accept. Every transfer is still counted in kinds.
DAILY_TOKENS = 1000
# 2026-11-23T00:00:00Z, the day of block 1. An earlier time (a producer whose
# clock reset after a reboot, say) is no day of this chain.
DAILY_FIRST_MS = 1_795_392_000_000
# A time further ahead of the block before it than this is not believed either,
# so one block dated years ahead cannot add years of empty days. Only the first
# block after a halt longer than this is affected; the next one compares with it.
DAILY_LEAD_MS = 86_400_000


class CursorError(ValueError):
    def __init__(self, status):
        self.status = status
        super().__init__('Archive page expired; restart pagination.' if status == 410 else 'Invalid pagination cursor.')


class GenerationChanged(ValueError):
    """A healthy publication superseded this request's read snapshot."""


def require(value, message):
    if not value:
        raise ValueError(message)


def parse(raw):
    def pairs(items):
        result = {}
        for key, value in items:
            require(key not in result, 'duplicate JSON key')
            result[key] = value
        return result
    return json.loads(raw, object_pairs_hook=pairs,
                      parse_constant=lambda _: (_ for _ in ()).throw(ValueError('invalid JSON number')))


def opened_public(path, maximum):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= maximum, 'invalid public file')
        return os.fdopen(fd, 'rb')
    except BaseException:
        os.close(fd)
        raise


def public_bytes(path, maximum):
    with opened_public(path, maximum) as stream:
        raw = stream.read(maximum + 1)
    require(len(raw) <= maximum, 'public file exceeds bound')
    return raw


def identity(info):
    return info.st_dev, info.st_ino


def fetch_live():
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *_args, **_kwargs):
            raise ValueError('native API redirect rejected')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    request = urllib.request.Request('http://127.0.0.1:50008/v2/blocks?page=1&page_size=100',
                                     headers={'Accept': 'application/json', 'Cache-Control': 'no-store'})
    with opener.open(request, timeout=3) as response:
        require(response.status == 200 and response.headers.get('Content-Encoding', 'identity') == 'identity',
                'invalid native API response')
        raw = response.read(256 * 1024 + 1)
    require(len(raw) <= 256 * 1024, 'native response exceeds bound')
    return parse(raw)


def _receipt_arguments(signature, slot):
    require(type(signature) is str and SIGNATURE.fullmatch(signature)
            and type(slot) is int and 0 < slot < 2**53, 'invalid receipt lookup')


def _receipt_http(signature, slot):
    """Disposable child: fixed local read RPC and exact block route only."""
    _receipt_arguments(signature, slot)
    def read(path, body=None):
        connection = http.client.HTTPConnection('127.0.0.1', 50008, timeout=1)
        try:
            connection.request('POST' if body else 'GET', path, body,
                {'Accept': 'application/json', 'Content-Type': 'application/json', 'Accept-Encoding': 'identity'})
            response = connection.getresponse()
            require(response.status == 200 and response.getheader('Content-Encoding', 'identity').lower() == 'identity'
                    and response.getheader('Content-Type', '').split(';', 1)[0].strip().lower() == 'application/json',
                    'native receipt response unavailable')
            declared = response.getheader('Content-Length')
            require(declared is None or declared.isascii() and declared.isdigit() and int(declared) <= RECEIPT_RESPONSE,
                    'native receipt response exceeds bound')
            raw = response.read(RECEIPT_RESPONSE + 1)
            require(0 < len(raw) <= RECEIPT_RESPONSE, 'native receipt response exceeds bound')
            return parse(raw)
        finally:
            connection.close()
    reply = read('/', json.dumps({'jsonrpc': '2.0', 'id': RECEIPT_ID, 'method': 'getTransaction',
                                 'params': [signature]}, separators=(',', ':')).encode())
    require(type(reply) is dict and set(reply) == {'jsonrpc', 'id', 'result'}
            and reply['jsonrpc'] == '2.0' and reply['id'] == RECEIPT_ID, 'invalid native receipt envelope')
    return {'receipt': reply['result'], 'block': read('/v2/block/slot/' + str(slot)) if reply['result'] is not None else None}


def fetch_receipt(signature, slot, *, deadline):
    """Hard parent deadline also covers a stalled/slow-drip local response."""
    _receipt_arguments(signature, slot)
    remaining = min(1.0, deadline - time.monotonic())
    require(math.isfinite(remaining) and remaining > 0, 'receipt batch deadline exceeded')
    request = json.dumps({'signature': signature, 'slot': slot}, separators=(',', ':')).encode()
    result = subprocess.run([sys.executable, '-E', '-s', str(Path(__file__).resolve()), '--read-receipt'],
        input=request, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=remaining, check=False,
        env={'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8'})
    require(result.returncode == 0 and 0 < len(result.stdout) <= RECEIPT_RESPONSE * 2 + 128,
            'native receipt reader unavailable')
    value = parse(result.stdout)
    require(type(value) is dict and set(value) == {'receipt', 'block'}, 'invalid native receipt reader result')
    return value


def plausible(stamp):
    return type(stamp) is int and DAILY_FIRST_MS <= stamp < DAILY_LAST_MS


def utc_day(stamp, previous=None):
    """The UTC day of a block time, or None when the block has no usable time.

    previous is the stored time of the block before it. It only counts when it is
    plausible itself, so one bad time never takes the next block's day with it.
    """
    if not plausible(stamp) or plausible(previous) and stamp > previous + DAILY_LEAD_MS:
        return None
    return (datetime.date(1970, 1, 1) + datetime.timedelta(days=stamp // 86_400_000)).isoformat()


def daily_figures(index, day):
    """Recompute one day from its stored rows, or None when it holds no block.

    Outcomes are counted as stored, and an unknown outcome is never counted as a
    success: XRS moved sums only native transfers whose instruction is known to have
    run. Active wallets are the transactions' signers, not every listed address.
    """
    first, last, count = index.db.execute(
        'SELECT min(slot),max(slot),count(*) FROM daily_blocks WHERE day=?', (day,)).fetchone()
    if not count:
        return None
    proposers = {}
    for proposer, blocks in index.db.execute(
            "SELECT json_extract(b.data,'$.proposer'),count(*) FROM daily_blocks d JOIN blocks b ON b.slot=d.slot "
            'WHERE d.day=? GROUP BY 1', (day,)):
        if type(proposer) is str and ACCOUNT.fullmatch(proposer):
            proposers[proposer] = blocks
    outcomes = dict.fromkeys(DAILY_OUTCOMES, 0)
    kinds = dict.fromkeys(DAILY_KINDS, 0)
    tokens, signers, moved, unknown = {}, set(), 0, 0
    for (raw,) in index.db.execute(
            'SELECT t.data FROM daily_blocks d JOIN transactions t ON t.slot=d.slot WHERE d.day=?', (day,)):
        tx = json.loads(raw)
        status = tx.get('status') if tx.get('status') in DAILY_OUTCOMES else 'unknown'
        outcomes[status] += 1
        if type(tx.get('signer')) is str and ACCOUNT.fullmatch(tx['signer']):
            signers.add(tx['signer'])
        ran = []
        if status == 'partial':
            try:
                ran = [item['ok'] is True for item in tx['receipt']['evidence']['meta']['instructionOutcomes']]
            except (KeyError, TypeError):
                ran = []
        seen = set()
        for position, instruction in enumerate(tx.get('instructions') or []):
            decoded = instruction.get('decoded') if type(instruction) is dict else None
            decoded = decoded if type(decoded) is dict else {}
            kind = decoded.get('type')
            kind = kind if type(kind) is str and DAILY_KIND.fullmatch(kind) else 'unparsed_instruction'
            seen.add(kind)
            succeeded = status == 'confirmed' or position < len(ran) and ran[position]
            amount = decoded.get('amount_raw')
            if kind == 'native_transfer' and type(amount) is str and DAILY_AMOUNT.fullmatch(amount):
                if succeeded:
                    moved += int(amount)
                elif status == 'unknown':
                    unknown += int(amount)
            token = decoded.get('token_id')
            if kind == 'token_transfer' and type(token) is str and DAILY_TOKEN.fullmatch(token):
                counted = tokens.setdefault(token, {'total': 0, 'confirmed': 0})
                counted['total'] += 1
                counted['confirmed'] += 1 if succeeded else 0
        # A transaction counts once under each kind it contains.
        for kind in seen:
            kinds[kind] = kinds.get(kind, 0) + 1
    if len(tokens) > DAILY_TOKENS:
        busiest = sorted(tokens.items(), key=lambda item: (-item[1]['total'], -item[1]['confirmed'], item[0]))
        tokens = dict(busiest[:DAILY_TOKENS])
    new = index.db.execute('SELECT count(*) FROM daily_signers WHERE day=?', (day,)).fetchone()[0]
    return {'day': day, 'first_slot': first, 'last_slot': last, 'blocks': count, 'proposers': proposers,
            'transactions': {'total': sum(outcomes.values()), **outcomes}, 'kinds': kinds,
            'xrs_moved_raw': str(moved), 'xrs_unknown_raw': str(unknown), 'token_transfers': tokens,
            'active': len(signers), 'new': new}


def stored_day(db, slot):
    """The day of one stored block from its time and the time of the block before it.

    False when the block is not stored at all.
    """
    row = db.execute("SELECT json_extract(data,'$.poh_timestamp') FROM blocks WHERE slot=?", (slot,)).fetchone()
    if row is None:
        return False
    previous = db.execute("SELECT json_extract(data,'$.poh_timestamp') FROM blocks WHERE slot<? "
                          'ORDER BY slot DESC LIMIT 1', (slot,)).fetchone()
    return utc_day(row[0], previous[0] if previous else None)


def update_daily(index, reorg_slot=None, budget=None):
    """Bring the daily summary up to the blocks committed in this transaction.

    The caller holds the writer transaction. Every block at or below the watermark
    through_slot is counted. One call takes on at most DAILY_STEP_BLOCKS new blocks,
    so the first build over a large existing archive runs over several refreshes,
    and the route answers not ready until the watermark reaches the tip.
    reorg_slot is the common ancestor when this refresh replaced blocks.
    """
    deadline = time.monotonic() + (DAILY_STEP_SECONDS if budget is None else budget)
    revision = int(index.meta('revision') or 0)
    state = parse(index.meta('daily_state') or 'null')
    usable = (type(state) is dict and state.get('version') == DAILY_VERSION
              and state.get('status') in ('building', 'ready') and type(state.get('through_slot')) is int
              and type(state.get('revision')) is int)
    # A replacement this call was not told about, or more than one, starts again.
    if usable and state['revision'] != (revision - 1 if reorg_slot is not None else revision):
        usable = False
    db, changed = index.db, set()

    def reset():
        for table in ('daily', 'daily_blocks', 'daily_signers', 'daily_dirty'):
            db.execute('DELETE FROM ' + table)
        changed.clear()
        return 0
    through = state['through_slot'] if usable else reset()
    if reorg_slot is not None and reorg_slot < through:
        changed.update(day for (day,) in db.execute('SELECT DISTINCT day FROM daily_blocks WHERE slot>?', (reorg_slot,)))
        db.execute('DELETE FROM daily_blocks WHERE slot>?', (reorg_slot,))
        db.execute('DELETE FROM daily_signers WHERE slot>?', (reorg_slot,))
        through = reorg_slot
    # A block stored or removed below the watermark without a revision change (an
    # offline backfill into a copied index, say) leaves the counted blocks short of
    # the stored ones. Nothing else would ever notice, so count both and start again.
    if through and (db.execute('SELECT count(*) FROM daily_blocks').fetchone()[0]
                    != db.execute('SELECT count(*) FROM blocks WHERE slot<=?', (through,)).fetchone()[0]):
        through = reset()
    # Outcomes that arrived later, and times filled in later, for blocks already counted.
    # Later blocks are counted with their current values when the watermark reaches them.
    # A time filled in also decides whether the next block's time is believed.
    dirty = set()
    for (slot,) in db.execute('SELECT slot FROM daily_dirty WHERE slot<=? ORDER BY slot', (through,)).fetchall():
        dirty.add(slot)
        following = db.execute('SELECT min(slot) FROM blocks WHERE slot>?', (slot,)).fetchone()[0]
        if following is not None and following <= through:
            dirty.add(following)
    for slot in sorted(dirty):
        old = db.execute('SELECT day FROM daily_blocks WHERE slot=?', (slot,)).fetchone()
        day = stored_day(db, slot)
        if old:
            changed.add(old[0])
        if day is False:
            db.execute('DELETE FROM daily_blocks WHERE slot=?', (slot,))
            continue
        changed.add(day)
        db.execute('INSERT OR REPLACE INTO daily_blocks VALUES(?,?)', (slot, day))
        db.execute('UPDATE daily_signers SET day=? WHERE slot=?', (day, slot))
    db.execute('DELETE FROM daily_dirty')
    if len(changed) > DAILY_MAX_CHANGED_DAYS:
        through = reset()
    taken = 0
    while taken < DAILY_STEP_BLOCKS and time.monotonic() < deadline:
        rows = db.execute("SELECT slot,json_extract(data,'$.poh_timestamp') FROM blocks WHERE slot>? ORDER BY slot LIMIT ?",
                          (through, min(DAILY_CHUNK, DAILY_STEP_BLOCKS - taken))).fetchall()
        if not rows:
            break
        previous = db.execute("SELECT json_extract(data,'$.poh_timestamp') FROM blocks WHERE slot<? "
                              'ORDER BY slot DESC LIMIT 1', (rows[0][0],)).fetchone()
        previous, days = previous[0] if previous else None, {}
        for slot, stamp in rows:
            days[slot], previous = utc_day(stamp, previous), stamp
        db.executemany('INSERT OR REPLACE INTO daily_blocks VALUES(?,?)', days.items())
        # Blocks are taken in slot order, so the row kept is each signer's first signing.
        db.executemany('INSERT OR IGNORE INTO daily_signers VALUES(?,?,?)', [
            (signer, slot, days[slot]) for slot, signer in db.execute(
                "SELECT slot,json_extract(data,'$.signer') FROM transactions WHERE slot>? AND slot<=? "
                'ORDER BY slot,position', (through, rows[-1][0])).fetchall()
            if type(signer) is str and ACCOUNT.fullmatch(signer)])
        changed.update(days.values())
        through, taken = rows[-1][0], taken + len(rows)
    for day in sorted(day for day in changed if day is not None):
        figures = daily_figures(index, day)
        if figures is None:
            db.execute('DELETE FROM daily WHERE day=?', (day,))
        else:
            db.execute('INSERT OR REPLACE INTO daily VALUES(?,?)', (day, h.canonical(figures)))
    tip = db.execute('SELECT max(slot) FROM blocks').fetchone()[0]
    undated = {'blocks': db.execute('SELECT count(*) FROM daily_blocks WHERE day IS NULL').fetchone()[0],
               'transactions': db.execute('SELECT count(*) FROM daily_blocks d JOIN transactions t ON t.slot=d.slot '
                                          'WHERE d.day IS NULL').fetchone()[0]}
    state = {'version': DAILY_VERSION, 'status': 'ready' if tip is not None and through == tip else 'building',
             'through_slot': through, 'tip_slot': tip, 'revision': revision, 'undated': undated}
    index.setmeta('daily_state', h.canonical(state))
    return state


def daily_answer(index, coverage):
    """The kept summary for one read snapshot, or None while it is not ready."""
    state = parse(index.meta('daily_state') or 'null')
    tip = coverage.get('tip')
    if not (type(state) is dict and state.get('version') == DAILY_VERSION and state.get('status') == 'ready'
            and tip and state.get('through_slot') == tip['slot'] and state.get('revision') == coverage.get('revision')):
        progress = state if type(state) is dict else {}
        return None, {'status': progress.get('status', 'building'),
                      'complete_through_slot': progress.get('through_slot'), 'tip_slot': tip['slot'] if tip else None}
    stored = [json.loads(raw) for (raw,) in index.db.execute('SELECT data FROM daily ORDER BY day')]
    days = []
    if stored:
        first, last = (datetime.date.fromisoformat(stored[i]['day']) for i in (0, -1))
        require(0 <= (last - first).days < DAILY_MAX_SPAN, 'daily summary span exceeds bound')
        by_day = {value['day']: value for value in stored}
        for offset in range((last - first).days + 1):
            day = (first + datetime.timedelta(days=offset)).isoformat()
            # A calendar day with no block at all is shown as an empty finished day.
            value = by_day.get(day) or {
                'day': day, 'first_slot': None, 'last_slot': None, 'blocks': 0, 'proposers': {},
                'transactions': {'total': 0, **dict.fromkeys(DAILY_OUTCOMES, 0)},
                'kinds': dict.fromkeys(DAILY_KINDS, 0), 'xrs_moved_raw': '0', 'xrs_unknown_raw': '0',
                'token_transfers': {}, 'active': 0, 'new': 0}
            value['finished'] = offset < (last - first).days
            days.append(value)
    return {'complete_through_slot': state['through_slot'], 'days': days, 'undated': state['undated']}, None


def account_counts(db, through):
    """Blocks, and address rows of transactions, at or below the watermark.

    With SQLite's running counts (history_index.RUNNING_TRIGGERS) only the rows above the
    watermark are counted, so the cost follows the new blocks, not the whole history.
    """
    running = h.running_counts(db)
    if running is None:
        return (db.execute('SELECT count(*) FROM blocks WHERE slot<=?', (through,)).fetchone()[0],
                db.execute('SELECT count(*) FROM transactions t JOIN addresses a ON a.signature=t.signature '
                           'WHERE t.slot<=?', (through,)).fetchone()[0])
    return (running['blocks'] - db.execute('SELECT count(*) FROM blocks WHERE slot>?', (through,)).fetchone()[0],
            running['addresses'] - db.execute('SELECT count(*) FROM transactions t JOIN addresses a ON a.signature=t.signature '
                                              'WHERE t.slot>?', (through,)).fetchone()[0])


def update_accounts(index, reorg_slot=None, budget=None):
    """Bring each address's first recorded slot up to the blocks of this transaction.

    Follows update_daily: the caller holds the writer transaction, every block at or
    below the watermark through_slot is counted, one call takes on at most
    ACCOUNTS_STEP_BLOCKS new blocks, and the route answers not ready until the
    watermark reaches the tip. An appearance is an address row of a transaction or a
    block's proposer, as before; the system address is left out.
    """
    deadline = time.monotonic() + (ACCOUNTS_STEP_SECONDS if budget is None else budget)
    revision = int(index.meta('revision') or 0)
    state = parse(index.meta('accounts_state') or 'null')
    usable = (type(state) is dict and state.get('version') == ACCOUNTS_VERSION
              and state.get('status') in ('building', 'ready')
              and all(type(state.get(key)) is int for key in ('through_slot', 'revision', 'blocks', 'appearances')))
    # A replacement this call was not told about, or more than one, starts again.
    if usable and state['revision'] != (revision - 1 if reorg_slot is not None else revision):
        usable = False
    db = index.db

    def reset():
        db.execute('DELETE FROM account_first')
        return 0
    through = state['through_slot'] if usable else reset()
    if reorg_slot is not None and reorg_slot < through:
        # Rows at or below the common ancestor are untouched by the replacement, and an
        # address first seen there keeps that slot. Later ones are counted again.
        db.execute('DELETE FROM account_first WHERE slot>?', (reorg_slot,))
        through = reorg_slot
    elif through and account_counts(db, through) != (state['blocks'], state['appearances']):
        # A block or address row stored or removed below the watermark without a
        # revision change (an offline import into a copied index, say). Start again.
        through = reset()
    taken = 0
    while taken < ACCOUNTS_STEP_BLOCKS and time.monotonic() < deadline:
        rows = db.execute("SELECT slot,json_extract(data,'$.proposer') FROM blocks WHERE slot>? ORDER BY slot LIMIT ?",
                          (through, min(ACCOUNTS_CHUNK, ACCOUNTS_STEP_BLOCKS - taken))).fetchall()
        if not rows:
            break
        first = {}
        for slot, proposer in rows:
            first.setdefault(proposer, slot)
        for address, slot in db.execute(
                'SELECT a.address,min(t.slot) FROM transactions t JOIN addresses a ON a.signature=t.signature '
                'WHERE t.slot>? AND t.slot<=? GROUP BY a.address', (through, rows[-1][0])).fetchall():
            if slot < first.get(address, slot + 1):
                first[address] = slot
        # Blocks are taken in slot order, so a row already kept is the earlier one.
        db.executemany('INSERT OR IGNORE INTO account_first VALUES(?,?)', [
            (address, slot) for address, slot in first.items()
            if type(address) is str and ACCOUNT.fullmatch(address) and address != SYSTEM_ADDRESS])
        through, taken = rows[-1][0], taken + len(rows)
    tip = db.execute('SELECT max(slot) FROM blocks').fetchone()[0]
    blocks, appearances = account_counts(db, through)
    state = {'version': ACCOUNTS_VERSION, 'status': 'ready' if tip is not None and through == tip else 'building',
             'through_slot': through, 'tip_slot': tip, 'revision': revision,
             'blocks': blocks, 'appearances': appearances}
    index.setmeta('accounts_state', h.canonical(state))
    return state


class CloudArchive:
    def __init__(self, index_path, ledger_path, roster_path, ruleset_path,
                 fetch_live=fetch_live, clock=time.time, fetch_receipt=None, fetch_node=None):
        self.path, self.roster, self.ruleset = map(Path, (ledger_path, roster_path, ruleset_path))
        index_path = Path(index_path)
        require(index_path.exists() and not index_path.is_symlink()
                and index_path.resolve() != self.path.resolve(), 'verified separate baseline required')
        self.index_path = index_path
        self.fetch_live, self.clock = fetch_live, clock
        self.fetch_receipt = fetch_receipt
        # Reads of the same host's node for the token mirror; None reads nothing.
        self.fetch_node = fetch_node
        self.lock = threading.RLock()
        self.state_lock = threading.Lock()
        self.failed = True
        self.epoch = 0
        # Exact-record work results only; canonicality is rechecked on every publication.
        self.verified_work = OrderedDict()
        self.verified_prefix = None

    def now(self):
        now = self.clock()
        require(type(now) in (int, float) and math.isfinite(now) and now > 0, 'invalid clock')
        return now

    def metadata(self):
        require(public_bytes(self.ruleset, 64).strip() == h.CHAIN.encode(), 'wrong source ruleset')
        require(hashlib.sha256(public_bytes(self.roster, 32768)).hexdigest() == ROSTER_FILE_SHA256,
                'wrong genesis roster file')

    def read_index(self):
        # Existing Index query methods work against a query-only SQLite snapshot.
        # Public reads do not acquire the writer lock or run schema/PRAGMA writes.
        index = object.__new__(h.Index)
        index.path, index.db = self.index_path, h.readonly(self.index_path)
        return index

    @staticmethod
    def validate_cursor(index, kind, address, cursor):
        if cursor is None:
            return
        try:
            require(type(cursor) is str and re.fullmatch(r'[A-Za-z0-9_-]{1,1024}', cursor), 'cursor encoding')
            raw = base64.b64decode(cursor + '=' * (-len(cursor) % 4), altchars=b'-_', validate=True)
            require(base64.urlsafe_b64encode(raw).decode().rstrip('=') == cursor, 'noncanonical cursor')
            value = parse(raw)
            integer = lambda n, minimum=0: type(n) is int and minimum <= n < 2**53
            require(type(value) is dict and set(value) == {'kind', 'address', 'revision', 'tip_slot', 'tip_hash', 'before'}
                    and value['kind'] == kind and value['address'] == address
                    and integer(value['revision']) and integer(value['tip_slot'], 1)
                    and type(value['tip_hash']) is str and HASH.fullmatch(value['tip_hash']), 'cursor shape')
            before = value['before']
            if kind in token_tables.CURSOR_ROUTES:
                require(token_tables.valid_before(kind, before), 'token cursor position')
            elif kind == 'accounts':
                require(type(before) is list and len(before) == 2 and integer(before[0], 1)
                        and type(before[1]) is str and ACCOUNT.fullmatch(before[1])
                        and before[1] != '1' * 32, 'account cursor position')
            else:
                require(integer(before, 1) if kind == 'blocks' else type(before) is list and len(before) == 2
                        and integer(before[0], 1) and integer(before[1]) and before[1] < 4096, 'cursor position')
        except Exception:
            raise CursorError(400) from None
        anchor = index.block(value['tip_slot'])
        if value['revision'] != int(index.meta('revision') or 0) or not anchor or anchor['hash'] != value['tip_hash']:
            raise CursorError(410)

    def source_matches(self, stream, captured_identity, size):
        opened, current = os.fstat(stream.fileno()), self.path.stat(follow_symlinks=False)
        require(stat.S_ISREG(current.st_mode) and identity(opened) == identity(current) == captured_identity
                and size <= opened.st_size <= MAX_FILE and size <= current.st_size <= MAX_FILE,
                'source replaced or truncated')

    @staticmethod
    def hash_prefix(stream, size, deadline):
        stream.seek(0)
        digest = hashlib.sha256()
        remaining = size
        while remaining:
            require(time.monotonic() < deadline, 'prefix audit timed out')
            raw = stream.read(min(1024 * 1024, remaining))
            require(raw, 'source prefix truncated')
            digest.update(raw)
            remaining -= len(raw)
        return digest

    @staticmethod
    def checkpoint_detail(block):
        transactions = []
        for tx in block['transactions']:
            parsed, _ = decode(encode(tx))
            # Included is deliberately not execution-confirmed. Raw instructions
            # and their amounts remain available without invented transfer totals.
            transactions.append({'signature': parsed['signature'], 'block_slot': block['slot'],
                                 'from': parsed['signer'], 'to': '', 'tx_type': 'transaction',
                                 'status': 'included', 'details': {'instructions': parsed['instructions']}})
        return {'slot': block['slot'], 'hash': octets(block['hash'], 32).hex(), 'nonce': block['nonce'],
                'proposer': b58(octets(block['proposer'], 32)), 'poh_timestamp': block['poh_timestamp'],
                'merkle_root': octets(block['merkle_root'], 32).hex(),
                'transaction_count': len(transactions), 'transactions': transactions}

    def initialize(self):
        """Derive a stable byte anchor only from the supplied verified baseline."""
        with self.lock:
            self.metadata()
            index = h.Index(self.index_path, daily=True)
            try:
                require(index.block(h.CHECKPOINT_SLOT)['hash'] == h.CHECKPOINT_HASH, 'wrong baseline checkpoint')
                existing = index.meta('cloud_anchor')
                if existing:
                    return parse(existing)
                prefix = parse(index.meta('ledger_prefix') or 'null')
                require(type(prefix) is dict and prefix.get('prefix_rehashed') is True
                        and type(prefix.get('records')) is int and prefix['records'] > STABLE_RECORDS
                        and prefix.get('header_commitments_recomputed') == prefix['records']
                        and type(prefix.get('bytes')) is int and 0 < prefix['bytes'] <= MAX_FILE,
                        'verified baseline prefix evidence required')
                boundary = prefix['records'] - STABLE_RECORDS
                digest, count, anchor, checkpoint = hashlib.sha256(), 0, None, None
                deadline = time.monotonic() + OPERATION_SECONDS
                with opened_public(self.path, MAX_FILE) as stream:
                    captured_identity = identity(os.fstat(stream.fileno()))
                    while stream.tell() < prefix['bytes']:
                        require(time.monotonic() < deadline, 'baseline initialization timed out')
                        offset = stream.tell()
                        raw = stream.readline(MAX_LINE + 1)
                        require(raw.endswith(b'\n') and len(raw) <= MAX_LINE
                                and stream.tell() <= prefix['bytes'], 'invalid baseline record')
                        digest.update(raw)
                        block = parse(raw)
                        old = index.block(block['slot'])
                        require(old and old['hash'] == octets(block['hash'], 32).hex(), 'baseline source mismatch')
                        count += 1
                        if count == boundary:
                            anchor = {'slot': block['slot'], 'hash': old['hash'], 'bytes': stream.tell(),
                                      'sha256': digest.hexdigest(), 'records': count}
                        if block['slot'] == h.CHECKPOINT_SLOT:
                            checkpoint = {'data': self.checkpoint_detail(block), 'offset': offset,
                                          'length': len(raw), 'sha256': hashlib.sha256(raw).hexdigest()}
                    require(count == prefix['records'] and digest.hexdigest() == prefix['sha256']
                            and anchor and checkpoint, 'baseline prefix proof mismatch')
                    require(self.hash_prefix(stream, prefix['bytes'], deadline).hexdigest() == digest.hexdigest(),
                            'baseline prefix changed during initialization')
                    self.source_matches(stream, captured_identity, prefix['bytes'])
                with h.atomic(index.db):
                    index.setmeta('cloud_anchor', h.canonical(anchor))
                    index.setmeta('cloud_checkpoint', h.canonical(checkpoint))
                    if not index.meta('cloud_generation'):
                        # Preserve an accessible immutable-history baseline even
                        # if the first live refresh cannot reach the native API.
                        # Zero explicitly means no live verification time yet.
                        baseline = {'tip': {'slot': block['slot'], 'hash': old['hash']},
                                    'verified_at_ms': 0, 'anchor_slot': None, 'anchor_hash': None,
                                    'source_identity': list(captured_identity), 'source_bytes': prefix['bytes']}
                        baseline['id'] = hashlib.sha256(h.canonical(baseline).encode()).hexdigest()
                        index.setmeta('cloud_generation', h.canonical(baseline))
                        index.setmeta('cloud_coverage', h.canonical(index.coverage()))
                return anchor
            finally:
                index.close()

    def match_live(self, index):
        value = self.fetch_live()
        require(type(value) is dict and value.get('success') is True, 'native API unavailable')
        rows = value.get('data')
        # Retain overlap while the node advances during background refreshes.
        # Both the native tip and selected archived overlap must be fresh.
        # Every shared block must match by hash and timestamp, even when it is old.
        require(type(rows) is list and 2 <= len(rows) <= 100, 'native API lacks completed anchor')
        for row in rows:
            require(type(row) is dict and type(row.get('slot')) is int and 0 < row['slot'] < 2**53
                    and type(row.get('hash')) is str and HASH.fullmatch(row['hash']), 'invalid native block')
        require(all(a['slot'] > b['slot'] for a, b in zip(rows, rows[1:])), 'unordered native feed')
        tip = index.db.execute('SELECT slot,hash FROM blocks ORDER BY slot DESC LIMIT 1').fetchone()
        require(tip and abs(tip['slot'] - rows[0]['slot']) <= MAX_TIP_LAG, 'archive/native tip lag too large')
        native_timestamp = rows[0].get('poh_timestamp')
        require(type(native_timestamp) is int and
                0 <= self.now() - native_timestamp / 1000 <= MAX_ANCHOR_AGE,
                'newest native completed block stale or future dated')
        selected, newest = None, None
        for position, row in enumerate(rows):
            archived = index.block(row['slot'])
            if archived:
                require(archived['hash'] == row['hash'] and archived['poh_timestamp'] == row.get('poh_timestamp'),
                        'native completed anchor mismatch')
                if position == 0:
                    newest = row
                elif selected is None:
                    selected = row
        fresh = lambda row: row is not None and type(row.get('poh_timestamp')) is int and \
            0 <= self.now() - row['poh_timestamp'] / 1000 <= MAX_ANCHOR_AGE
        # Keep the older completed anchor when fresh. On a sparse chain the
        # newest completed block may be the only fresh overlap; do not reject it.
        if not fresh(selected):
            selected = newest
        require(selected is not None, 'no live completed overlap')
        require(fresh(selected), 'native completed anchor stale or future dated')
        return selected

    def refresh(self):
        with self.lock:
            try:
                result = self._refresh()
            except BaseException:
                with self.state_lock:
                    self.failed = True
                    self.epoch += 1
                raise
            with self.state_lock:
                self.failed = False
                self.epoch += 1
            return result

    def receipt_updates(self, index, deadline):
        """Optional bounded outcome enrichment, including older unknown rows.

        Caller holds the derived writer transaction and rechecks canonical source
        bytes after these reads. No unverified RPC effect/address is imported.
        Missing or malformed optional receipts do not invalidate valid blocks.
        """
        if self.fetch_receipt is None:
            return [], None
        deadline = min(deadline, time.monotonic() + RECEIPT_SECONDS)
        def stored(key):
            value = parse(index.meta(key) or 'null')
            require(value is None or type(value) is list and len(value) == 3
                    and type(value[0]) is int and type(value[1]) is int and type(value[2]) is str,
                    'invalid stored receipt cursor')
            return value
        cursor, first = stored('cloud_receipt_cursor'), stored('cloud_receipt_priority_cursor')
        # A query budget prevents scanning an arbitrarily large known-history
        # table from delaying canonical publication. No per-request scan occurs.
        steps = 0
        def progress():
            nonlocal steps
            steps += 1000
            return int(steps > 500_000 or time.monotonic() >= deadline)
        index.db.set_progress_handler(progress, 1000)
        try:
            # Token and pool instructions still waiting on an outcome come first. The
            # partial indexes hold only unknown rows, so this reads no known history. A pool's
            # calls come first only for a pool that is replayed or bound to its launch: anyone
            # can call any ID, and calls to a pool nothing is drawn from must not crowd out the rest.
            conditions, params = '', []
            if first:
                conditions, params = ' AND (t.slot,t.position,t.signature)<(?,?,?)', list(first)
            try:
                priority = index.db.execute(
                    'SELECT DISTINCT t.signature,t.slot,t.position FROM (SELECT signature FROM token_move INDEXED BY token_move_unknown '
                    "WHERE outcome='unknown' UNION SELECT c.signature FROM pool_call c INDEXED BY pool_call_unknown "
                    "WHERE c.outcome='unknown' AND (EXISTS (SELECT 1 FROM pool_replay r WHERE r.pool_id=c.pool_id "
                    "AND NOT (r.status='stopped' AND r.stopped_reason IN ('no_deploy','not_proven'))) OR EXISTS (SELECT 1 FROM pool_anchor a "
                    "WHERE a.pool_id=c.pool_id AND a.status IN ('walking','derived','confirmed','recheck')))) u "
                    "JOIN transactions t ON t.signature=u.signature WHERE json_extract(t.data,'$.status')='unknown'" + conditions
                    + ' ORDER BY t.slot DESC,t.position DESC,t.signature DESC LIMIT ?',
                    (*params, RECEIPT_BATCH - RECEIPT_ROTATION)).fetchall()
            except sqlite3.OperationalError as error:
                if getattr(error, 'sqlite_errorcode', None) == sqlite3.SQLITE_INTERRUPT:
                    raise
                priority = []
            conditions = "json_extract(data,'$.status')='unknown'"
            params = []
            if cursor:
                conditions += ' AND (slot,position,signature)<(?,?,?)'
                params.extend(cursor)
            rows = index.db.execute('SELECT signature,slot,position FROM transactions WHERE ' + conditions
                + ' ORDER BY slot DESC,position DESC,signature DESC LIMIT ?', (*params, RECEIPT_ROTATION)).fetchall()
        except sqlite3.OperationalError as error:
            if getattr(error, 'sqlite_errorcode', None) != sqlite3.SQLITE_INTERRUPT:
                raise
            return [], {'checked': 0, 'imported': 0, 'unavailable_or_invalid': 0, 'rejected': 0,
                        'cursor': cursor, 'priority_cursor': first, 'query_budget_exhausted': True,
                        'observed_at_ms': int(self.now() * 1000)}
        finally:
            index.db.set_progress_handler(None, 0)
        updates, rejected, last, first_last, seen = [], 0, None, None, set()
        tagged = [(True, row) for row in priority] + [(False, row) for row in rows]
        first_checked = rotated = 0
        for in_priority, row in tagged:
            if time.monotonic() >= deadline:
                break
            if in_priority:
                first_checked += 1
                first_last = [row['slot'], row['position'], row['signature']]
            else:
                rotated += 1
                last = [row['slot'], row['position'], row['signature']]
            if row['signature'] in seen:
                continue
            seen.add(row['signature'])
            try:
                value = self.fetch_receipt(row['signature'], row['slot'], deadline=deadline)
                require(time.monotonic() < deadline, 'receipt batch deadline exceeded')
                tx, block = index.transaction(row['signature']), index.block(row['slot'])
                require(type(value) is dict and set(value) == {'receipt', 'block'}, 'invalid receipt response')
                receipt, observed = value['receipt'], value['block']
                if receipt is None:
                    continue
                require(type(receipt) is dict and type(receipt.get('slot')) is int and receipt['slot'] == tx['slot']
                        and type(receipt.get('transaction')) is dict and receipt['transaction'].get('signatures') == tx['signatures'],
                        'receipt transaction identity mismatch')
                meta = receipt.get('meta')
                require(type(meta) is dict, 'missing execution evidence')
                outcomes = meta.get('instructionOutcomes')
                require(type(outcomes) is list and len(outcomes) == len(tx['instructions']) and len(outcomes) > 0
                        and all(type(item) is dict and set(item) == {'index', 'ok'} and type(item['index']) is int
                                and item['index'] == position and type(item['ok']) is bool for position, item in enumerate(outcomes)),
                        'incomplete execution outcomes')
                first_failed = next((item['index'] for item in outcomes if not item['ok']), None)
                expected = None if first_failed is None else {'InstructionError': [first_failed, 'ExecutionFailed']}
                require('err' in meta and h.canonical(meta['err']) == h.canonical(expected), 'outcome error mismatch')
                require(type(observed) is dict and observed.get('success') is True and type(observed.get('data')) is dict,
                        'native canonical block unavailable')
                header = observed['data']
                require(type(header.get('slot')) is int and header['slot'] == block['slot']
                        and tx['block_hash'] == header.get('hash') == block['hash']
                        and header.get('merkle_root') == block['merkle_root'], 'receipt canonical block mismatch')
                members = header.get('transactions')
                require(type(members) is list and type(header.get('transaction_count')) is int
                        and header['transaction_count'] == len(members) == block['transaction_count']
                        and all(type(member) is dict for member in members)
                        and [member.get('signature') for member in members] == block['transactions']
                        and members[tx['position']]['signature'] == tx['signature'], 'receipt canonical membership mismatch')
                # Preserve complete outcomes, not unvalidated summary transfers
                # or address attribution. Exact effects remain decoded from wire.
                updates.append((tx['signature'], {'slot': tx['slot'], 'transaction': {'signatures': tx['signatures']},
                    'meta': {'instructionOutcomes': outcomes, 'err': expected},
                    'canonical_block': {'slot': block['slot'], 'hash': block['hash']}}))
            except (ValueError, KeyError, IndexError, TypeError, OSError, subprocess.SubprocessError):
                rejected += 1
        next_cursor = last if last is not None and (len(rows) == RECEIPT_ROTATION or rotated < len(rows)) else None
        next_first = (first_last if first_last is not None
                      and (len(priority) == RECEIPT_BATCH - RECEIPT_ROTATION or first_checked < len(priority)) else None)
        checked = len(seen)
        return updates, {'checked': checked, 'imported': len(updates), 'unavailable_or_invalid': checked - len(updates),
                         'rejected': rejected, 'cursor': next_cursor, 'priority_cursor': next_first,
                         'observed_at_ms': int(self.now() * 1000)}

    @staticmethod
    def prefix_key(anchor):
        """Every persisted fact that gives the stable prefix its meaning."""
        return tuple(anchor[key] for key in ('bytes', 'sha256', 'slot', 'hash', 'records'))

    def _refresh(self):
        """One bounded transactional derived-index refresh; no L1 writes."""
        with self.lock:
            self.initialize()
            index = h.Index(self.index_path, daily=True)
            try:
                anchor = parse(index.meta('cloud_anchor'))
                deadline = time.monotonic() + OPERATION_SECONDS
                with opened_public(self.path, MAX_FILE) as stream:
                    start = os.fstat(stream.fileno())
                    require(anchor['bytes'] <= start.st_size, 'stable prefix truncated')
                    anchor_key = self.prefix_key(anchor)
                    kept = self.verified_prefix
                    if kept is not None and kept[0] == anchor_key:
                        digest = kept[1].copy()
                    else:
                        digest = self.hash_prefix(stream, anchor['bytes'], deadline)
                    require(digest.hexdigest() == anchor['sha256'], 'deep source divergence; explicit rebuild required')
                    # Caching the already persisted anchor after this full check is
                    # safe even if a later suffix/native check fails: it advances no
                    # canonical fact. Only a fully committed refresh may move it.
                    if kept is None or kept[0] != anchor_key:
                        self.verified_prefix = (anchor_key, digest.copy())
                    anchor_digest = digest.copy()
                    stream.seek(anchor['bytes'])
                    records, boundaries = [], deque(maxlen=STABLE_RECORDS + 1)
                    last_slot, last_hash, end = anchor['slot'], anchor['hash'], anchor['bytes']
                    consumed, total = 0, anchor['records']
                    while stream.tell() < start.st_size:
                        require(time.monotonic() < deadline, 'suffix verification timed out')
                        raw = stream.readline(min(MAX_LINE + 1, start.st_size - stream.tell()))
                        require(len(raw) <= MAX_LINE, 'oversized public block')
                        if not raw.endswith(b'\n'):
                            break
                        consumed += len(raw)
                        require(consumed <= MAX_SUFFIX_BYTES and len(records) < MAX_SUFFIX_RECORDS,
                                'suffix exceeds bounded refresh; operator catchup required')
                        block = parse(raw)
                        normalized, txs = h.normalize_block(block, [encode(tx) for tx in block['transactions']], 'cloud-ledger')
                        require(normalized['slot'] > last_slot and normalized['previous_hash'] == last_hash,
                                'suffix parent/order mismatch')
                        envelope = octets(block['proposer_sig'])
                        require(envelope[:8] in (b'XRSRV3\0\0', b'XRSGAP3\0') and envelope[8:40].hex() == ROSTER_HASH,
                                'wrong recovery roster commitment')
                        fingerprint = hashlib.sha256(raw).digest()
                        if self.verified_work.get(fingerprint) != normalized['hash']:
                            require(work_hash(block) == normalized['hash'], 'v4 header commitment mismatch')
                            self.verified_work[fingerprint] = normalized['hash']
                            if len(self.verified_work) > WORK_CACHE_RECORDS:
                                self.verified_work.popitem(last=False)
                        self.verified_work.move_to_end(fingerprint)
                        records.append((normalized, txs))
                        digest.update(raw)
                        last_slot, last_hash, end = normalized['slot'], normalized['hash'], stream.tell()
                        total += 1
                        boundaries.append(({'slot': last_slot, 'hash': last_hash, 'bytes': end,
                                            'sha256': digest.hexdigest(), 'records': total}, digest.copy()))
                    require(records, 'no canonical suffix after stable anchor')
                    self.source_matches(stream, identity(start), end)
                    # The token mirror's node reads happen here, before the writer
                    # transaction, so they never hold it; they are only staged.
                    staged = []
                    if self.fetch_node is not None:
                        try:
                            staged = token_tables.read_node(index, self.fetch_node)
                        except Exception:
                            staged = []
                    if len(boundaries) > STABLE_RECORDS:
                        next_anchor, next_prefix = boundaries[0]
                    else:
                        next_anchor, next_prefix = anchor, anchor_digest
                    with h.atomic(index.db):
                        common, change = anchor, None
                        for position, (block, _txs) in enumerate(records):
                            old = index.block(block['slot'])
                            if old and old['hash'] == block['hash']:
                                common = {'slot': block['slot'], 'hash': block['hash']}
                            elif old or index.db.execute('SELECT 1 FROM blocks WHERE slot>=? LIMIT 1', (block['slot'],)).fetchone():
                                change = position
                                break
                            else:
                                break
                        reorg_slot = None
                        if change is not None:
                            index.replace_suffix(common['slot'], common['hash'], records[change:])
                            reorg_slot = common['slot']
                        else:
                            for block, txs in records:
                                index._put(block, txs)
                            require(index.db.execute('SELECT max(slot) FROM blocks').fetchone()[0] == last_slot,
                                    'source is a shorter prefix; explicit rebuild required')
                        live = self.match_live(index)
                        receipt_updates, receipt_refresh = self.receipt_updates(index, deadline)
                        self.metadata()
                        for signature, receipt in receipt_updates:
                            index._receipt(signature, receipt, 'same-node-rpc-canonical-block')
                        if receipt_refresh is not None:
                            index.setmeta('cloud_receipt_cursor', h.canonical(receipt_refresh['cursor']))
                            index.setmeta('cloud_receipt_priority_cursor', h.canonical(receipt_refresh['priority_cursor']))
                            index.setmeta('cloud_receipt_refresh', h.canonical(receipt_refresh))
                        # Same transaction as the blocks and outcomes it counts, and
                        # before coverage, so one generation's summary and tip agree.
                        self.keep_daily(index, reorg_slot)
                        self.keep_accounts(index, reorg_slot)
                        self.keep_token_wire(index, reorg_slot)
                        self.keep_token_mirror(index, staged, reorg_slot)
                        self.keep_pool_anchors(index)
                        verified = self.now()
                        generation = {'tip': {'slot': last_slot, 'hash': last_hash},
                                      'verified_at_ms': int(verified * 1000),
                                      'anchor_slot': live['slot'], 'anchor_hash': live['hash'],
                                      'source_identity': list(identity(start)), 'source_bytes': end}
                        generation['id'] = hashlib.sha256(h.canonical(generation).encode()).hexdigest()
                        index.setmeta('cloud_anchor', h.canonical(next_anchor))
                        index.setmeta('cloud_generation', h.canonical(generation))
                        index.setmeta('ledger_prefix', h.canonical({'bytes': end, 'sha256': digest.hexdigest(),
                            'records': total, 'header_commitments_recomputed': total,
                            'prefix_rehashed': True, 'observer_matches': 0}))
                        # Compute chain-wide coverage once per background refresh,
                        # not once per public HTTP request.
                        coverage = index.coverage()
                        # Status words and slots only; the site asks no token route without it.
                        coverage['tokens'] = token_tables.coverage_part(index)
                        if receipt_refresh is not None:
                            coverage['receipt_refresh'] = receipt_refresh
                        index.setmeta('cloud_coverage', h.canonical(coverage))
                        # Last inside the transaction: any source rewrite rolls back all staged rows.
                        require(self.hash_prefix(stream, end, deadline).hexdigest() == digest.hexdigest(),
                                'source prefix changed during native verification')
                        self.source_matches(stream, identity(start), end)
                    self.verified_prefix = (self.prefix_key(next_anchor), next_prefix.copy())
                    return generation
            finally:
                index.close()

    @staticmethod
    def keep_daily(index, reorg_slot):
        return CloudArchive.kept(index, update_daily, 'daily_state', DAILY_VERSION, reorg_slot)

    @staticmethod
    def keep_accounts(index, reorg_slot):
        return CloudArchive.kept(index, update_accounts, 'accounts_state', ACCOUNTS_VERSION, reorg_slot)

    @staticmethod
    def keep_token_wire(index, reorg_slot):
        return CloudArchive.kept(index, token_tables.update_token_wire, 'tokens_wire_state',
                                 token_tables.TOKENS_WIRE_VERSION, reorg_slot)

    @staticmethod
    def keep_token_mirror(index, staged, reorg_slot):
        """Like kept(), but a failure leaves the mirror's state as it was: its rows are read
        from the node over many refreshes and are never thrown away for one fault."""
        try:
            with h.atomic(index.db):
                return token_tables.update_token_mirror(index, staged, reorg_slot)
        except Exception:
            if not index.db.in_transaction:
                raise
            return None

    @staticmethod
    def keep_pool_anchors(index):
        """After the mirror: launch pools' proofs, in their own savepoint. A fault rolls back this
        refresh's step and marks the keeper unavailable in coverage; its rows, worked out from node
        reads that cannot all be read again, are never reset."""
        try:
            with h.atomic(index.db):
                return token_tables.update_pool_anchors(index)
        except Exception:
            if not index.db.in_transaction:
                raise
            try:
                with h.atomic(index.db):
                    state = token_tables.state_of(index, 'tokens_anchor_state') or {}
                    index.setmeta('tokens_anchor_state', h.canonical({**state, 'status': 'unavailable'}))
            except Exception:
                pass
            return None

    @staticmethod
    def kept(index, update, key, version, reorg_slot):
        """Optional: a failure in a kept table is recorded and never fails the refresh.

        Its writes roll back to a savepoint, it is marked unavailable (its route
        answers not ready), and the next refresh rebuilds it in steps.
        """
        try:
            with h.atomic(index.db):
                return update(index, reorg_slot)
        except Exception:
            if not index.db.in_transaction:
                # SQLite itself ended the refresh transaction (disk full, I/O
                # error); carrying on would no longer commit as one step.
                raise
            try:
                with h.atomic(index.db):
                    index.setmeta(key, h.canonical({'version': version, 'status': 'unavailable'}))
            except Exception:
                pass
            return None

    def checkpoint(self):
        # A healthy background publication can supersede a native read. Retry
        # once with a fresh SQLite snapshot; repeated publication only fails
        # this request and does not invalidate the latest verified generation.
        for attempt in range(2):
            try:
                return self._checkpoint()
            except GenerationChanged:
                if attempt == 1:
                    raise

    def _checkpoint(self):
        # Queries use their own coherent read snapshot while the writer verifies
        # the next generation. No HTTP request waits on a ledger scan.
        with self.state_lock:
            require(not self.failed, 'archive refresh unavailable')
            epoch = self.epoch
        index = self.read_index()
        try:
            generation = parse(index.meta('cloud_generation') or 'null')
            require(generation and 0 <= self.now() * 1000 - generation['verified_at_ms'] <= MAX_ANCHOR_AGE * 1000,
                    'archive generation stale')
            self.metadata()
            checkpoint = parse(index.meta('cloud_checkpoint'))
            with opened_public(self.path, MAX_FILE) as stream:
                self.source_matches(stream, tuple(generation['source_identity']), generation['source_bytes'])
                stream.seek(checkpoint['offset'])
                require(hashlib.sha256(stream.read(checkpoint['length'])).hexdigest() == checkpoint['sha256'],
                        'checkpoint source changed')
                live = self.match_live(index)
                self.source_matches(stream, tuple(generation['source_identity']), generation['source_bytes'])
            now = self.now()
            with self.state_lock:
                require(not self.failed, 'archive refresh unavailable')
                if self.epoch != epoch:
                    raise GenerationChanged('archive generation changed during native verification')
                require(0 <= now * 1000 - generation['verified_at_ms'] <= MAX_ANCHOR_AGE * 1000,
                        'archive generation stale')
                return {'success': True, 'data': checkpoint['data'], 'attestation': {
                    'chain_id': h.CHAIN, 'generation': generation['id'], 'anchor_slot': live['slot'],
                    'anchor_hash': live['hash'], 'observed_at_ms': int(now * 1000),
                    'prefix_verified_at_ms': generation['verified_at_ms']}}
        except GenerationChanged:
            raise
        except BaseException as error:
            with self.state_lock:
                # A new canonical generation can legitimately disagree with an
                # old read snapshot. It must pass every check on the retry.
                if isinstance(error, Exception) and not self.failed and self.epoch != epoch:
                    raise GenerationChanged('archive generation superseded failed read') from None
                self.failed = True
                self.epoch += 1
            raise
        finally:
            index.close()

    def historical(self, kind, identifier=None, limit=100, cursor=None):
        require(type(limit) is int and 1 <= limit <= 100 and
                (cursor is None or type(cursor) is str and len(cursor) <= 1024), 'invalid pagination')
        index = self.read_index()
        try:
            result = self.envelope(index)
            coverage = result['coverage']
            def timed(rows):
                # Read-time annotation only: stored signed records are never rewritten.
                # A transaction's time is its block's time, so every list can show it
                # without one extra block lookup per row.
                slots = sorted({row['slot'] for row in rows if type(row.get('slot')) is int})
                stamps = {}
                for start in range(0, len(slots), 500):
                    part = slots[start:start + 500]
                    for found in index.db.execute(
                            "SELECT slot,json_extract(data,'$.poh_timestamp') AS stamp FROM blocks WHERE slot IN (%s)"
                            % ','.join('?' * len(part)), part):
                        stamps[found['slot']] = found['stamp']
                for row in rows:
                    stamp = stamps.get(row.get('slot'))
                    row['block_time_ms'] = stamp if type(stamp) is int and 0 < stamp < 2**53 else None
                return rows
            if kind == 'coverage':
                result['data'] = coverage
            elif kind == 'accounts':
                result.update(self.accounts(index, coverage, limit, cursor))
            elif kind == 'daily':
                data, progress = daily_answer(index, coverage)
                result['data'] = data
                if data is None:
                    result['daily'] = progress
                    result['error'] = {'code': 'not_ready', 'message': 'The daily summary is not ready yet.'}
            elif kind in ('block', 'transaction'):
                result['data'] = index.block(identifier) if kind == 'block' else index.transaction(identifier)
                if kind == 'transaction' and result['data'] is not None:
                    timed([result['data']])
            elif kind in ('blocks', 'transactions', 'address'):
                self.validate_cursor(index, 'transactions' if kind == 'address' else kind,
                                     identifier if kind == 'address' else None, cursor)
                result.update(index._page('transactions' if kind == 'address' else kind, limit, cursor,
                                          identifier if kind == 'address' else None, coverage))
                result['coverage'] = coverage
                if kind != 'blocks':
                    timed(result['data'])
            elif kind == 'search':
                require(type(identifier) is str and re.fullmatch(r'(?:[1-9][0-9]{0,15}|[a-f0-9]{64}|[1-9A-HJ-NP-Za-km-z]{32,88})', identifier),
                        'invalid search identifier')
                block = index.block(identifier)
                transaction = index.transaction(identifier) if block is None else None
                if block is not None:
                    result.update(type='block', data=block)
                elif transaction is not None:
                    result.update(type='transaction', data=timed([transaction])[0])
                elif index.db.execute('SELECT 1 FROM addresses WHERE address=? LIMIT 1', (identifier,)).fetchone():
                    page = index._page('transactions', limit, None, identifier, coverage)
                    timed(page['data'])
                    result.update(type='address', data={'address': identifier, 'transactions': page['data'],
                                  'cursor': page['cursor'], 'page': 1, 'page_size': limit,
                                  'snapshot_tip': page['snapshot_tip']})
                else:
                    result.update(type='not_found', data=None)
            else:
                raise ValueError('unsupported history query')
            return result
        finally:
            index.close()

    def envelope(self, index):
        generation = parse(index.meta('cloud_generation') or 'null')
        coverage = parse(index.meta('cloud_coverage')) if index.meta('cloud_coverage') else index.coverage()
        coverage.update(list_page_size=100, block_shard_size=1000)
        coverage['verified_at_ms'] = generation['verified_at_ms'] if generation else None
        coverage['stale'] = self.failed or not generation or not 0 <= self.now() * 1000 - generation['verified_at_ms'] <= MAX_ANCHOR_AGE * 1000
        return {'generation': generation['id'] if generation else None, 'coverage': coverage}

    def tokens(self, kind, identifier, query, cursor=None):
        """One token route on its own read snapshot; see token_tables.route_answer."""
        index = self.read_index()
        try:
            result = self.envelope(index)
            self.validate_cursor(index, kind, identifier, cursor)
            result.update(token_tables.route_answer(index, result['coverage'], kind, identifier, query, cursor))
            return result
        finally:
            index.close()

    def accounts(self, index, coverage, limit, cursor):
        """Earliest indexed activity, never inferred wallet creation or balance.

        Pages through the first-recorded table the refresh keeps; no request scans
        blocks or addresses. While that table is still being built for the current
        tip, the answer is "not ready" at once. A deterministic VM budget and wall
        deadline still bound the page read.
        """
        self.validate_cursor(index, 'accounts', None, cursor)
        tip, before = coverage['tip'], None
        if cursor:
            value = parse(base64.urlsafe_b64decode(cursor + '=' * (-len(cursor) % 4)))
            tip = {'slot': value['tip_slot'], 'hash': value['tip_hash']}
            before = value['before']
        common = {'basis': 'earliest_indexed_activity', 'snapshot_tip': tip}
        if not tip:
            return {**common, 'data': [], 'cursor': None, 'truncated': False}
        state = parse(index.meta('accounts_state') or 'null')
        current = coverage['tip']
        if not (type(state) is dict and state.get('version') == ACCOUNTS_VERSION and state.get('status') == 'ready'
                and current and state.get('through_slot') == current['slot']
                and state.get('revision') == coverage.get('revision')):
            progress = state if type(state) is dict else {}
            return {'data': None, 'accounts': {'status': progress.get('status', 'building'),
                                               'complete_through_slot': progress.get('through_slot'),
                                               'tip_slot': current['slot'] if current else None},
                    'error': {'code': 'not_ready', 'message': 'First recorded activity is not ready yet.'}}
        deadline, steps = time.monotonic() + ACCOUNT_QUERY_SECONDS, 0
        def progress():
            nonlocal steps
            steps += 1000
            return int(steps > ACCOUNT_QUERY_VM_STEPS or time.monotonic() >= deadline)
        # The table is kept at the current tip. Rows first seen after a cursor's own
        # tip are left out, so a later page keeps the snapshot its first page had.
        query = ("SELECT f.address,f.slot AS first_seen_slot,json_extract(b.data,'$.poh_timestamp') AS stamp "
                 'FROM account_first f LEFT JOIN blocks b ON b.slot=f.slot WHERE f.slot<=? ')
        params = [tip['slot']]
        if before:
            query += 'AND (f.slot,f.address)>(?,?) '
            params.extend(before)
        index.db.set_progress_handler(progress, 1000)
        try:
            rows = index.db.execute(query + 'ORDER BY f.slot,f.address LIMIT ?', (*params, limit + 1)).fetchall()
        finally:
            index.db.set_progress_handler(None, 0)
        require(time.monotonic() < deadline, 'account query exceeded time bound')
        more, data = len(rows) > limit, []
        for row in rows[:limit]:
            require(type(row['address']) is str and ACCOUNT.fullmatch(row['address'])
                    and type(row['first_seen_slot']) is int and 0 < row['first_seen_slot'] <= tip['slot'],
                    'invalid indexed account appearance')
            stamp = row['stamp']
            data.append({'address': row['address'], 'first_seen_slot': row['first_seen_slot'],
                         'first_seen_timestamp_ms': stamp if type(stamp) is int and 0 < stamp < 2**53 else None})
        next_cursor = None
        if more:
            last = data[-1]
            value = {'kind': 'accounts', 'address': None, 'revision': int(index.meta('revision') or 0),
                     'tip_slot': tip['slot'], 'tip_hash': tip['hash'],
                     'before': [last['first_seen_slot'], last['address']]}
            next_cursor = base64.urlsafe_b64encode(h.canonical(value).encode()).decode().rstrip('=')
        return {**common, 'data': data, 'cursor': next_cursor, 'truncated': more}

    def dispatch(self, target, method='GET'):
        """Pure request routing, injectable in tests without binding a socket."""
        if method != 'GET':
            return 405, {'error': 'Only GET is supported'}
        try:
            require(type(target) is str and len(target) <= 2048 and '%' not in target.split('?')[0], 'invalid path')
            url = urlsplit(target)
            require(not url.scheme and not url.netloc and not url.fragment, 'absolute request target rejected')
            params = parse_qs(url.query, keep_blank_values=True)
            if url.path == '/history/backup':
                return 200, backup_batches.answer(self, params, max_age=MAX_ANCHOR_AGE, max_bytes=MAX_RESPONSE)
            route = token_tables.match(url.path, params)
            if route is not None:
                require(all(len(v) == 1 and len(v[0]) <= 1024 for v in params.values()), 'invalid query')
                kind, identifier = route
                result = self.tokens(kind, identifier, {k: v[0] for k, v in params.items() if k != 'cursor'},
                                     params.get('cursor', [None])[0])
                if (result.get('error') or {}).get('code') == 'not_ready':
                    return 503, result
                return (404 if result.get('data') is None else 200), result
            allowed = {'q'} if url.path == '/history/search' else {'cursor'}
            require(all(k in allowed and len(v) == 1 and len(v[0]) <= 1024 for k, v in params.items()), 'invalid query')
            if url.path == f'/v2/block/slot/{h.CHECKPOINT_SLOT}' and not params:
                return 200, self.checkpoint()
            if url.path == '/health' and not params:
                coverage = self.historical('coverage')['coverage']
                ready = not coverage['stale']
                return (200 if ready else 503), {'ready': ready, 'verified_at_ms': coverage['verified_at_ms']}
            if url.path == '/history/search':
                require(set(params) == {'q'}, 'search query required')
                result = self.historical('search', params['q'][0])
                return (404 if result.get('data') is None else 200), result
            match = re.fullmatch(r'/history/(coverage|blocks|transactions|block|transaction|address|accounts|daily)(?:/([A-Za-z0-9_-]{1,128}))?', url.path)
            if not match:
                return 404, {'error': 'Unknown history endpoint'}
            kind, identifier = match.groups()
            require((identifier is not None) == (kind in ('block', 'transaction', 'address')), 'invalid identifier')
            require(not params or kind in ('blocks', 'transactions', 'address', 'accounts'), 'cursor not supported')
            result = self.historical(kind, identifier, cursor=params.get('cursor', [None])[0])
            if kind in ('daily', 'accounts') and result['data'] is None:
                # Not built yet (or being rebuilt): a temporary state, not a missing record.
                return 503, result
            return (404 if result.get('data') is None else 200), result
        except backup_batches.BackupError as error:
            return error.status, {'error': {'code': error.code, 'message': str(error)}}
        except CursorError as error:
            return error.status, {'error': {'code': 'cursor_expired' if error.status == 410 else 'invalid_cursor',
                                          'message': str(error)}}
        except Exception:
            return 503, {'error': 'Archive request unavailable'}


def answer(status, value):
    """The bytes and headers of one reply; every 503 asks the reader to wait and retry."""
    raw = h.canonical(value).encode()
    if len(raw) > MAX_RESPONSE:
        status, raw = 503, b'{"error":"Response exceeds public bound"}'
    headers = {'Content-Type': 'application/json', 'Content-Length': str(len(raw)),
               'Cache-Control': 'no-store', 'X-Xeris-Network': 'mainnet',
               'X-Xeris-Chain-Id': h.CHAIN, 'Connection': 'close'}
    if status == 503:
        headers['Retry-After'] = str(RETRY_SECONDS)
    return status, headers, raw


class BoundedServer(ThreadingHTTPServer):
    """One thread per request, never more than `slots` at once.

    Safe because every request opens and closes its own read-only SQLite snapshot,
    and the refresh worker writes on its own thread under its own lock.
    """
    daemon_threads = True
    # Nothing waits for request threads on close; each ends with its socket timeout.
    block_on_close = False

    def __init__(self, address, handler, slots=MAX_REQUESTS):
        self.slots = threading.BoundedSemaphore(slots)
        super().__init__(address, handler)

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            self.refuse(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            # No thread started, so nothing else would give the slot back.
            self.slots.release()
            self.shutdown_request(request)
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()

    def refuse(self, request):
        """Answer 503 on the accept loop itself, spending at most a few milliseconds."""
        _status, headers, raw = answer(503, {'error': 'Archive busy'})
        head = 'HTTP/1.0 503 Service Unavailable\r\n' + ''.join(
            f'{key}: {value}\r\n' for key, value in headers.items()) + '\r\n'
        try:
            request.settimeout(REFUSE_SECONDS)
            # Read what has arrived of the request first: closing a socket with unread
            # bytes resets it, and the reader would then lose the answer.
            try:
                request.recv(65536)
            except OSError:
                pass
            request.sendall(head.encode('ascii') + raw)
        except OSError:
            pass
        finally:
            self.shutdown_request(request)


class DeadlineReader(io.RawIOBase):
    """Reads from a socket under one deadline for the whole request.

    A socket timeout applies to each receive, so a client sending a byte now and then
    would never reach it and would keep its slot for as long as it liked. Every
    receive here gets only the time left, and none starts once the deadline passed.
    """

    def __init__(self, connection, deadline, clock=time.monotonic):
        self.connection, self.deadline, self.clock = connection, deadline, clock

    def readable(self):
        return True

    def readinto(self, buffer):
        left = self.deadline - self.clock()
        if left <= 0:
            raise TimeoutError('request deadline passed')
        self.connection.settimeout(left)
        return self.connection.recv_into(buffer)


def make_server(archive, address=('127.0.0.1', 56003), slots=MAX_REQUESTS):
    class Handler(BaseHTTPRequestHandler):
        def setup(self):
            super().setup()
            self.connection.settimeout(REQUEST_SECONDS)
            # Replace the plain reader, closing it so the socket is not held open.
            self.rfile.close()
            self.rfile = io.BufferedReader(DeadlineReader(self.connection, time.monotonic() + REQUEST_SECONDS))

        def log_message(self, *_args):
            pass

        def do_GET(self):
            self.reply(*archive.dispatch(self.path))

        def do_POST(self):
            self.reply(*archive.dispatch(self.path, 'POST'))

        def reply(self, status, value):
            status, headers, raw = answer(status, value)
            self.send_response(status)
            for key, val in headers.items():
                self.send_header(key, val)
            # The answer has its own deadline; a send's timeout bounds that whole send.
            deadline = time.monotonic() + REQUEST_SECONDS
            self.connection.settimeout(REQUEST_SECONDS)
            self.end_headers()
            self.connection.settimeout(max(0.001, deadline - time.monotonic()))
            self.wfile.write(raw)
            self.close_connection = True

    return BoundedServer(address, Handler, slots)


def serve(archive):
    def worker():
        while True:
            try:
                archive.refresh()
            except Exception:
                print('Archive refresh unavailable; existing history retained as stale.', flush=True)
            time.sleep(REFRESH_SECONDS)
    threading.Thread(target=worker, daemon=True).start()
    make_server(archive).serve_forever(poll_interval=0.5)


if __name__ == '__main__':
    if sys.argv[1:] == ['--read-receipt']:
        try:
            raw = sys.stdin.buffer.read(1025)
            require(0 < len(raw) <= 1024, 'receipt request exceeds bound')
            request = parse(raw)
            require(type(request) is dict and set(request) == {'signature', 'slot'}, 'invalid receipt request')
            result = json.dumps(_receipt_http(request['signature'], request['slot']), separators=(',', ':'), allow_nan=False).encode()
            require(len(result) <= RECEIPT_RESPONSE * 2 + 128, 'receipt response exceeds bound')
            sys.stdout.buffer.write(result)
        except Exception:
            raise SystemExit(1)
        raise SystemExit(0)
    parser = argparse.ArgumentParser()
    parser.add_argument('--index', required=True)
    parser.add_argument('--ledger', default='/var/lib/xeris/mainnet-v4/ledger.dat')
    parser.add_argument('--roster', default='/etc/xeris/genesis-roster.json')
    parser.add_argument('--ruleset', default='/var/lib/xeris/mainnet-v4/.xeris-mainnet-ruleset')
    options = parser.parse_args()
    serve(CloudArchive(options.index, options.ledger, options.roster, options.ruleset, fetch_receipt=fetch_receipt,
                       fetch_node=token_tables.fetch_node))

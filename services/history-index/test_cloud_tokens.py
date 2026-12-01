"""Token tables and routes: synthetic public history and a stand-in node only."""
import base64
import copy
import hashlib
import http.client
import json
from pathlib import Path
import sqlite3
import struct
import tempfile
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import cloud_archive as cloud
import history_index as history
import test_cloud_archive_independent as fixtures
import token_tables as tokens
from wire import b58, describe_instruction, encode, merkle, short, work_hash

ROOT = Path(__file__).resolve().parent


def wallet(n):
    return b58(bytes([n]) * 32)


def string(value):
    raw = value.encode()
    return struct.pack('<Q', len(raw)) + raw


def mint(token, to, amount):
    return struct.pack('<I', 0) + string(token) + string(to) + struct.pack('<Q', amount)


def send(token, sender, receiver, amount):
    return struct.pack('<I', 1) + string(token) + string(sender) + string(receiver) + struct.pack('<Q', amount)


def burn(token, sender, amount):
    return struct.pack('<I', 2) + string(token) + string(sender) + struct.pack('<Q', amount)


def call(contract, method, args):
    args = args if type(args) is bytes else json.dumps(args).encode()
    return struct.pack('<I', 4) + string(contract) + string(method) + struct.pack('<Q', len(args)) + args


def deploy(contract, params, kind='swap'):
    return struct.pack('<I', 5) + string(contract) + string(kind) + string(json.dumps(params))


def wrap(amount, unwrap=False):
    return struct.pack('<I', 14 if unwrap else 13) + struct.pack('<Q', amount)


def native(sender, receiver, amount):
    return struct.pack('<I', 11) + string(sender) + string(receiver) + struct.pack('<Q', amount)


def tx(seed, signer, *instructions):
    """A signed-looking transaction: one signature from seed, one key, the given instructions."""
    vec = lambda values: [list(short(len(values))), *values]
    signature = hashlib.sha256(b'sig' + seed.to_bytes(4, 'big')).digest() * 2
    return {'signatures': vec([list(signature)]), 'message': {
        'header': {'num_required_signatures': 1, 'num_readonly_signed_accounts': 0, 'num_readonly_unsigned_accounts': 0},
        'account_keys': vec([list(bytes([signer]) * 32)]), 'recent_blockhash': [0] * 32,
        'instructions': vec([{'program_id_index': 0, 'accounts': vec([]), 'data': vec(list(data))} for data in instructions])}}


def signature_of(value):
    return b58(bytes(value['signatures'][1]))


def chain(slots, parent=None, branch=1, txs=None):
    result, previous = [], [] if parent is None else parent
    for slot in slots:
        body = list((txs or {}).get(slot, []))
        wires = [base64.b64decode(encode(value), validate=True) for value in body]
        record = {'slot': slot, 'nonce': branch, 'poh_timestamp': (1960 + slot) * 1000, 'proposer': [1] * 32,
                  'previous_hash': previous, 'poh_hash': [branch] * 32,
                  'proposer_sig': list(b'XRSRV3\0\0' + bytes.fromhex('a' * 64) + b'\0'),
                  'merkle_root': list(bytes.fromhex(merkle(wires))), 'transactions': body}
        record['hash'] = list(bytes.fromhex(work_hash(record)))
        result.append(record)
        previous = record['hash']
    return result


# Slot 2 is the fixture's pinned checkpoint and stays empty, so the mints come last, at slot 8.
POOL = {'token_a': 'xrs_native', 'token_b': 'tok_a', 'amount_a': 1_000_000, 'amount_b': 500, 'fee_bps': 30}
FIRST = {
    8: [tx(1, 10, mint('tok_a', wallet(11), 1000), mint('tok_b', wallet(12), 50))],
    3: [tx(2, 11, send('tok_a', wallet(11), wallet(13), 100)), tx(3, 12, burn('tok_b', wallet(12), 5))],
    4: [tx(4, 10, deploy('pool_ab', POOL))],
    5: [tx(5, 13, call('pool_ab', 'swap_a_to_b', {'amount': 1000, 'min_output': 0}))],
    6: [tx(6, 13, send('bad token', wallet(13), wallet(14), 1), send('tok_a', wallet(13), wallet(14), 10))],
}


class FakeNode:
    """The node's token, pool and contract lists, answered as the node does: by ID, after a cursor."""

    def __init__(self):
        self.tokens = {}
        self.pools = {}
        self.contracts = {}
        self.huge = set()
        self.calls = []
        self.missing_contracts = set()
        # The node's slot (/v2/stats); the archive keeps no pool reads while it is behind the ledger.
        self.current = lambda: 0
        for token_id, symbol, name in (('tok_a', 'TKA', 'Token A'), ('tok_b', 'TKB', 'Token B'),
                                       ('xeris_usdc', 'xUSDC', 'Xeris USD Coin'), ('xrs_native', 'wXRS', 'Wrapped XRS')):
            self.token(token_id, symbol, name)
        self.pool('pool_ab', 'xrs_native', 'tok_a', 1_001_000, 500)

    def token(self, token_id, symbol, name, created=0, authority=None):
        self.tokens[token_id] = {'token_id': token_id, 'name': name, 'symbol': symbol, 'decimals': 6,
                                 'current_supply': 1000, 'max_supply': 10**18, 'mint_authority': authority or wallet(10),
                                 'mint_policy': 'Standard', 'created_slot': created, 'rwa_metadata': None}

    def pool(self, pool_id, a, b, ra, rb):
        self.pools[pool_id] = {'pool_id': pool_id, 'token_a': a, 'token_b': b, 'reserve_a': ra, 'reserve_b': rb,
                               'fee_bps': 30, 'is_active': True}
        self.contracts[pool_id] = {'contract_id': pool_id, 'type': 'Swap', 'created_slot': 4, 'is_active': True, 'owner': wallet(10)}

    def __call__(self, path, timeout=None):
        self.calls.append(path)
        from urllib.parse import parse_qs, urlsplit
        url = urlsplit(path)
        query = {k: v[0] for k, v in parse_qs(url.query, keep_blank_values=True).items()}
        if url.path == '/v2/stats':
            return {'current_slot': self.current(), 'total_transactions': 0, 'total_accounts': 0, 'validator_count': 1}
        if url.path.startswith('/v2/contract/'):
            ident = url.path[len('/v2/contract/'):]
            if ident in self.missing_contracts:
                raise tokens.NodeMissing(ident)
            if ident in self.pools:
                pool, listed = self.pools[ident], self.contracts.get(ident, {})
                return {'success': True, 'contract': {'contract_id': ident, 'contract_type': 'Swap', 'is_active': True,
                                                      'owner': listed.get('owner'), 'created_slot': listed.get('created_slot'),
                                                      'state': {'Swap': dict(pool)}}}
            value = self.contracts.get(ident)
            if value is None or 'state' not in value:
                raise tokens.NodeMissing(ident)
            return {'success': True, 'contract': value}
        lists = {'/v2/tokens': ('data', self.tokens), '/v2/pools': ('pools', self.pools),
                 '/v2/contracts': ('contracts', self.contracts)}
        field, rows = lists[url.path]
        limit, after = int(query.get('limit', 100)), query.get('after')
        ids = sorted(i for i in rows if after is None or i > after)
        page = ids[:limit]
        if any(i in self.huge for i in page):
            body = json.dumps({field: [rows[i] for i in page]}).encode()
            raise tokens.NodeOversized(body[:200])
        return {'success': True, field: [copy.deepcopy(rows[i]) for i in page],
                'next_after': page[-1] if len(ids) > limit else None, 'count': len(rows)}


def oracle(path):
    """Moves, sums and holdings worked out from nothing, straight from the stored transactions."""
    db = history.readonly(path)
    try:
        moves = []
        for row in db.execute('SELECT slot,position,data FROM transactions ORDER BY slot,position'):
            value = json.loads(row['data'])
            outcome = value['status'] if value['status'] in ('confirmed', 'failed') else 'unknown'
            for ix, instruction in enumerate(value['instructions']):
                decoded = describe_instruction(base64.b64decode(instruction['data_base64']))[0]
                if decoded.get('type') in tokens.KINDS and tokens.TOKEN_ID.fullmatch(decoded['token_id']):
                    moves.append((decoded['token_id'], row['slot'], row['position'], ix, value['signature'],
                                  tokens.KINDS[decoded['type']], decoded.get('from'), decoded.get('to'),
                                  decoded['amount_raw'], outcome))
                elif decoded.get('type') in ('wrap_xrs', 'unwrap_xrs'):
                    wrapped = decoded['type'] == 'wrap_xrs'
                    moves.append(('xrs_native', row['slot'], row['position'], ix, value['signature'],
                                  'mint' if wrapped else 'burn', None if wrapped else value['signer'],
                                  value['signer'] if wrapped else None, decoded['amount_raw'], outcome))
    finally:
        db.close()
    activity, held = {}, {}
    for token_id, slot, _p, _i, _s, kind, sender, receiver, raw, outcome in moves:
        a = activity.setdefault(token_id, {'first_seen_slot': slot, 'last_slot': slot, 'sends_confirmed': 0, 'sends_all': 0,
                                           'mints_confirmed': 0, 'mint_sum_raw': 0, 'burns_confirmed': 0, 'burn_sum_raw': 0,
                                           'receivers': set(), 'last_confirmed_slot': None})
        a['first_seen_slot'], a['last_slot'] = min(a['first_seen_slot'], slot), max(a['last_slot'], slot)
        a['sends_all'] += kind == 'send'
        if outcome != 'confirmed':
            continue
        a['last_confirmed_slot'] = max(a['last_confirmed_slot'] or 0, slot)
        a[{'send': 'sends_confirmed', 'mint': 'mints_confirmed', 'burn': 'burns_confirmed'}[kind]] += 1
        if kind != 'send':
            a[kind + '_sum_raw'] += int(raw)
        for address, received in tokens.participants(kind, sender, receiver).items():
            h = held.setdefault((address, token_id), [slot, slot, 0, 0])
            h[0], h[1] = min(h[0], slot), max(h[1], slot)
            h[2] += received
            h[3] += 1
            if received:
                a['receivers'].add(address)
    for a in activity.values():
        a['mint_sum_raw'], a['burn_sum_raw'] = str(a['mint_sum_raw']), str(a['burn_sum_raw'])
        a['receivers_confirmed'] = len(a.pop('receivers'))
    return sorted(moves), activity, {k: tuple(v) for k, v in held.items()}


def kept(path):
    db = history.readonly(path)
    try:
        moves = sorted(tuple(r) for r in db.execute('SELECT * FROM token_move'))
        activity = {r['token_id']: {k: r[k] for k in r.keys() if k != 'token_id'} for r in db.execute('SELECT * FROM token_activity')}
        held = {(r['address'], r['token_id']): (r['first_slot'], r['last_slot'], r['received_moves'], r['moves'])
                for r in db.execute('SELECT * FROM address_token')}
        return moves, activity, held
    finally:
        db.close()


def unstarted(test):
    test.unstarted = True
    return test


class TokenService(unittest.TestCase):
    """The archive service over a chain with token moves and one pool."""
    first = FIRST

    def setUp(self):
        self.fixture = fixtures.IndependentCloudArchiveTests('runTest')
        with patch.object(fixtures, 'blocks', lambda *_a, **_k: chain(range(1, 9), txs=self.first)):
            self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.service = self.fixture.service
        self.outcomes = {}
        self.service.fetch_receipt = self.observed
        self.node = FakeNode()
        self.node.current = lambda: self.fixture.records[-1]['slot']
        self.service.fetch_node = self.node
        if not getattr(getattr(self, self._testMethodName), 'unstarted', False):
            self.fixture.start()
            self.settle()

    def observed(self, signature, slot, *, deadline):
        """Every instruction ran, unless self.outcomes says otherwise (None: no answer yet)."""
        record = next(value for value in self.fixture.records if value['slot'] == slot)
        normalized, txs = history.normalize_block(record, [encode(value) for value in record['transactions']], 'fixture')
        found = next(value for value in txs if value['signature'] == signature)
        oks = self.outcomes.get(signature, [True] * len(found['instructions']))
        if oks is None:
            return {'receipt': None, 'block': None}
        failed = next((i for i, ok in enumerate(oks) if not ok), None)
        return {'receipt': {'slot': slot, 'transaction': {'signatures': found['signatures']}, 'meta': {
                    'err': None if failed is None else {'InstructionError': [failed, 'ExecutionFailed']},
                    'instructionOutcomes': [{'index': i, 'ok': ok} for i, ok in enumerate(oks)]}},
                'block': {'success': True, 'data': {'slot': slot, 'hash': normalized['hash'],
                          'merkle_root': normalized['merkle_root'], 'transaction_count': len(txs),
                          'transactions': [{'signature': value['signature']} for value in txs]}}}

    def settle(self, times=3):
        for _ in range(times):
            self.service.refresh()

    def grow(self, slots, txs=None, keep=None, branch=7):
        records = self.fixture.records if keep is None else self.fixture.records[:keep]
        self.fixture.records = records + chain(slots, records[-1]['hash'], branch=branch, txs=txs)
        self.fixture.ledger.write_bytes(fixtures.serialized(self.fixture.records))
        self.fixture.clock = 1960 + self.fixture.records[-1]['slot'] + 30
        self.service.refresh()

    def state(self, key='tokens_wire_state'):
        db = history.readonly(self.fixture.index_path)
        try:
            row = db.execute('SELECT value FROM metadata WHERE key=?', (key,)).fetchone()
            return json.loads(row[0]) if row else None
        finally:
            db.close()

    def query(self, sql, params=()):
        db = history.readonly(self.fixture.index_path)
        try:
            return [tuple(r) for r in db.execute(sql, params)]
        finally:
            db.close()

    def get(self, path, status=200):
        code, body = self.service.dispatch(path)
        self.assertEqual(code, status, (path, body))
        return body

    def pages(self, path):
        rows, cursor = [], None
        while True:
            body = self.get(path + ('?cursor=' + cursor if cursor else ''))
            rows.extend(body['data'])
            cursor = body['next']
            self.assertEqual(body['truncated'], cursor is not None)
            if cursor is None:
                return rows


class WireKeeperTests(TokenService):
    def test_kept_rows_equal_a_count_from_nothing_before_and_after_growth(self):
        self.assertEqual(kept(self.fixture.index_path), oracle(self.fixture.index_path))
        moves, activity, held = kept(self.fixture.index_path)
        self.assertEqual(activity['tok_a']['mint_sum_raw'], '1000')
        self.assertEqual(activity['tok_a']['receivers_confirmed'], 3)
        self.assertEqual(activity['tok_b']['burn_sum_raw'], '5')
        state = self.state()
        self.assertEqual((state['status'], state['through_slot'], state['move_rows'], state['odd_ids']), ('ready', 8, 5, 1))
        self.assertEqual(state['move_rows'], len(moves))
        self.grow(range(9, 12), {10: [tx(20, 14, send('tok_b', wallet(12), wallet(15), 7))]})
        self.settle()
        self.assertEqual(kept(self.fixture.index_path), oracle(self.fixture.index_path))
        self.assertEqual(self.state()['move_rows'], 6)
        rows = self.pages('/history/token/tok_a/moves')
        self.assertEqual([(r['slot'], r['kind']) for r in rows], [(8, 'mint'), (6, 'send'), (3, 'send')])
        self.assertEqual(rows[0]['block_time_ms'], 1968000)

    @unstarted
    def test_failed_moves_never_reach_wallets_or_receiving_counts(self):
        self.outcomes[signature_of(FIRST[3][0])] = [False]
        self.fixture.start()
        self.settle()
        moves, activity, held = kept(self.fixture.index_path)
        self.assertIn('failed', {m[-1] for m in moves})
        # The failed send at slot 3 gave wallet 13 nothing; the later send from it still counts
        # it as a mover, never as a receiver.
        self.assertEqual(held[(wallet(13), 'tok_a')][2], 0)
        self.assertEqual(activity['tok_a']['receivers_confirmed'], 2)
        self.assertEqual(activity['tok_a']['sends_all'] - activity['tok_a']['sends_confirmed'], 1)
        self.assertEqual(kept(self.fixture.index_path), oracle(self.fixture.index_path))

    def test_ids_outside_the_pattern_are_counted_and_dropped(self):
        self.assertEqual(self.state()['odd_ids'], 1)
        self.assertFalse(self.query("SELECT 1 FROM token_move WHERE token_id='bad token'"))
        sent = next(r for r in self.get('/history/token/tok_a/moves')['data'] if r['slot'] == 6)
        self.assertEqual((sent['ix'], sent['to_addr']), (1, wallet(14)))
        # The row keys are the table's own names, the ones the site checks for.
        self.assertEqual(set(sent), {'signature', 'slot', 'position', 'ix', 'kind', 'from_addr', 'to_addr', 'amount_raw',
                                     'outcome', 'block_time_ms'})

    @unstarted
    def test_the_routes_answer_not_ready_at_once_while_the_rows_are_built(self):
        with patch.object(tokens, 'WIRE_STEP_BLOCKS', 3), patch.object(tokens, 'WIRE_CHUNK_BLOCKS', 2):
            self.fixture.start()
            progress = []
            for _ in range(2):
                with patch.object(tokens, 'QUERY_VM_STEPS', 0), patch.object(tokens, 'QUERY_SECONDS', 0):
                    status, body = self.service.dispatch('/history/token/tok_a/moves')
                self.assertEqual((status, body['error']['code']), (503, 'not_ready'))
                self.assertIsNone(body['data'])
                self.assertEqual(body['progress']['tip_slot'], 8)
                self.assertEqual(set(body['progress']), {'status', 'complete_through_slot', 'tip_slot', 'swept_tokens',
                                                         'registry_count'})
                progress.append(body['progress']['complete_through_slot'])
                self.assertEqual(cloud.answer(status, body)[1]['Retry-After'], str(cloud.RETRY_SECONDS))
                for path in ('/health', '/history/coverage', '/history/blocks', '/history/daily', '/history/accounts'):
                    self.assertEqual(self.service.dispatch(path)[0], 200, path)
                self.assertTrue(self.service.checkpoint()['success'])
                self.service.refresh()
            self.assertEqual(progress, [3, 6])
        self.settle()
        self.assertEqual(self.state()['status'], 'ready')
        self.assertEqual(kept(self.fixture.index_path), oracle(self.fixture.index_path))

    def test_a_later_page_costs_a_bounded_read_however_many_moves_there_are(self):
        many = {9: [tx(100 + n, 20, *[send('tok_a', wallet(11), wallet(30 + (n % 50)), 1) for _ in range(40)])
                    for n in range(30)]}
        self.grow(range(9, 10), many)
        self.settle(2)
        self.assertGreater(self.state()['move_rows'], 1200)
        with patch.object(tokens, 'QUERY_VM_STEPS', 30_000):
            rows = self.pages('/history/token/tok_a/moves')
        self.assertEqual(len(rows), 1203)
        self.assertEqual(rows, sorted(rows, key=lambda r: (r['slot'], r['position'], r['ix']), reverse=True))

    def test_a_reorganisation_takes_back_only_the_replaced_moves_and_expires_cursors(self):
        self.grow(range(9, 12), {10: [tx(30, 14, send('tok_a', wallet(13), wallet(16), 3))]})
        self.settle()
        first = self.get('/history/token/tok_a/moves')
        self.assertIsNone(first['next'])
        many = self.get('/history/address/' + wallet(16) + '/tokens')
        self.assertEqual(many['total'], 1)
        old = self.service.tokens('token_moves', 'tok_a', {}, None)
        # A cursor from before: ask for one row a page by hand.
        with patch.object(tokens, 'PAGE', 1):
            cursor = self.service.tokens('token_moves', 'tok_a', {}, None)['next']
        self.assertIsNotNone(cursor)
        with patch.object(tokens, 'take_back', wraps=tokens.take_back) as taken:
            self.grow(range(10, 13), {11: [tx(31, 14, send('tok_a', wallet(13), wallet(17), 4))]}, keep=9, branch=9)
        rows = [r for call_args in taken.call_args_list for r in call_args.args[1]]
        self.assertEqual([r['slot'] for r in rows], [10])
        self.settle()
        self.assertEqual(self.state()['revision'], 1)
        self.assertEqual(kept(self.fixture.index_path), oracle(self.fixture.index_path))
        self.assertEqual(self.get('/history/address/' + wallet(16) + '/tokens')['total'], 0)
        self.assertEqual(self.service.dispatch('/history/token/tok_a/moves?cursor=' + cursor)[0], 410)
        self.assertEqual(old['counted_through_slot'], 11)

    @unstarted
    def test_a_reorganisation_while_building_starts_from_the_common_ancestor(self):
        with patch.object(tokens, 'WIRE_STEP_BLOCKS', 3), patch.object(tokens, 'WIRE_CHUNK_BLOCKS', 1):
            self.fixture.start()
            self.assertEqual(self.state()['through_slot'], 3)
            self.grow(range(6, 9), {7: [tx(40, 15, mint('tok_c', wallet(18), 9))]}, keep=5, branch=9)
            self.assertEqual(self.state()['through_slot'], 6)
            self.grow(range(9, 10), branch=9)
        self.settle()
        self.assertEqual(self.state()['status'], 'ready')
        self.assertEqual(kept(self.fixture.index_path), oracle(self.fixture.index_path))

    def store_offline(self, slot_txs):
        """A transaction stored below the watermark without a replacement, as an offline import into a copy would."""
        index = history.Index(self.fixture.index_path)
        try:
            with history.atomic(index.db):
                row = index.db.execute('SELECT data FROM transactions LIMIT 1').fetchone()
                value = json.loads(row[0])
                value.update(signature='offline' + 'x' * 57, signatures=['offline' + 'x' * 57], slot=slot_txs, status='confirmed',
                             instructions=[{'index': 0, 'program_id': wallet(1), 'accounts': [],
                                            'data_base64': base64.b64encode(mint('tok_d', wallet(19), 4)).decode(),
                                            'decoded': {}}])
                index.db.execute('INSERT INTO transactions VALUES(?,?,?,?)', (value['signature'], slot_txs, 9, history.canonical(value)))
        finally:
            index.close()

    def test_rows_stored_below_the_watermark_without_a_revision_change_are_noticed(self):
        self.store_offline(3)
        self.service.refresh()
        self.assertIn('tok_d', {m[0] for m in kept(self.fixture.index_path)[0]})
        self.assertEqual(kept(self.fixture.index_path), oracle(self.fixture.index_path))

    def test_a_replaced_watermark_block_is_noticed(self):
        index = history.Index(self.fixture.index_path)
        try:
            with history.atomic(index.db):
                state = json.loads(index.meta('tokens_wire_state'))
                index.setmeta('tokens_wire_state', history.canonical({**state, 'through_hash': 'f' * 64}))
                index.db.execute("UPDATE token_activity SET sends_all=99 WHERE token_id='tok_a'")
        finally:
            index.close()
        self.service.refresh()
        self.assertEqual(kept(self.fixture.index_path), oracle(self.fixture.index_path))

    def test_the_kept_count_of_moves_follows_inserts_and_deletes(self):
        state = self.state()
        self.assertEqual(state['move_rows'], self.query('SELECT count(*) FROM token_move')[0][0])
        self.grow(range(9, 12), {10: [tx(32, 14, send('tok_a', wallet(13), wallet(16), 3)) ]})
        self.grow(range(10, 12), keep=9, branch=11)
        self.assertEqual(self.state()['move_rows'], self.query('SELECT count(*) FROM token_move')[0][0])

    def test_a_revision_change_the_call_was_not_told_about_rebuilds_the_rows(self):
        index = history.Index(self.fixture.index_path)
        try:
            with history.atomic(index.db):
                index.db.execute("UPDATE token_activity SET mint_sum_raw='999' WHERE token_id='tok_a'")
                index.setmeta('revision', 1)
                state = tokens.update_token_wire(index, budget=60)
        finally:
            index.close()
        self.assertEqual(state['revision'], 1)
        self.assertEqual(kept(self.fixture.index_path), oracle(self.fixture.index_path))

    def test_rows_marked_ready_below_the_current_tip_are_not_served(self):
        state = self.state()
        index = history.Index(self.fixture.index_path)
        try:
            index.setmeta('tokens_wire_state', history.canonical({**state, 'through_slot': 7}))
            index.db.commit()
        finally:
            index.close()
        status, body = self.service.dispatch('/history/token/tok_a/moves')
        self.assertEqual((status, body['error']['code']), (503, 'not_ready'))
        self.assertEqual(body['progress']['complete_through_slot'], 7)

    def test_a_failure_in_the_wire_keeper_leaves_every_other_route_healthy(self):
        with patch.object(tokens, 'ingest', side_effect=RuntimeError('token fault')):
            self.grow(range(9, 11), {9: [tx(33, 14, mint('tok_a', wallet(20), 1))]})
        self.assertFalse(self.service.failed)
        status, body = self.service.dispatch('/history/token/tok_a/moves')
        self.assertEqual((status, body['progress']['status']), (503, 'unavailable'))
        for path in ('/health', '/history/coverage', '/history/daily', '/history/accounts', '/history/tokens/newest'):
            self.assertEqual(self.service.dispatch(path)[0], 200, path)
        self.assertTrue(self.service.checkpoint()['success'])
        self.settle()
        self.assertEqual(kept(self.fixture.index_path), oracle(self.fixture.index_path))
        self.assertEqual(self.get('/history/token/tok_a/moves')['counted_through_slot'], 10)

    def test_the_wire_rows_roll_back_with_a_failed_refresh(self):
        with patch.object(history.Index, 'coverage', side_effect=RuntimeError('late fault')):
            with self.assertRaises(RuntimeError):
                self.grow(range(9, 11), {9: [tx(34, 14, mint('tok_a', wallet(20), 1))]})
        self.assertEqual(self.state()['through_slot'], 8)
        self.assertNotIn('tok_a', {m[0] for m in kept(self.fixture.index_path)[0] if m[1] == 9})
        self.service.refresh()
        self.assertEqual(self.state()['through_slot'], 10)

    def test_late_outcomes_correct_counted_moves(self):
        sig = signature_of(tx(35, 14, mint('tok_e', wallet(21), 8)))
        self.outcomes[sig] = None
        self.grow(range(9, 10), {9: [tx(35, 14, mint('tok_e', wallet(21), 8))]})
        self.settle(2)
        self.assertEqual(self.query("SELECT outcome FROM token_move WHERE token_id='tok_e'"), [('unknown',)])
        self.assertFalse(self.query("SELECT 1 FROM address_token WHERE token_id='tok_e'"))
        del self.outcomes[sig]
        self.settle(2)
        self.assertEqual(self.query("SELECT outcome FROM token_move WHERE token_id='tok_e'"), [('confirmed',)])
        self.assertEqual(self.query("SELECT receivers_confirmed FROM token_activity WHERE token_id='tok_e'"), [(1,)])
        self.assertEqual(kept(self.fixture.index_path), oracle(self.fixture.index_path))


class MirrorSurvivalTests(TokenService):
    def mirror(self):
        return (self.state('tokens_mirror_state')['serving_generation'],
                self.query('SELECT token_id,generation,read_at_slot FROM token_registry ORDER BY token_id'))

    def test_the_mirror_survives_a_wire_rebuild_and_a_revision_change(self):
        served, rows = self.mirror()
        self.assertEqual(served, 1)
        self.assertEqual([r[0] for r in rows], ['tok_a', 'tok_b', 'xeris_usdc', 'xrs_native'])
        with patch.object(tokens, 'ingest', side_effect=RuntimeError('token fault')):
            self.grow(range(9, 10), {9: [tx(90, 14, mint('tok_a', wallet(20), 1))]})
        self.assertEqual(self.state()['status'], 'unavailable')
        self.service.fetch_node = None
        self.grow(range(9, 11), keep=8, branch=21)
        self.assertEqual(self.state('tokens_mirror_state')['serving_generation'], 1)
        self.assertEqual([r[:2] for r in self.mirror()[1]], [r[:2] for r in rows])
        self.assertEqual(self.get('/history/tokens/newest')['data'][0]['token_id'], 'tok_a')
        # Rows read above the common ancestor are read again.
        self.assertEqual(self.query("SELECT count(*) FROM token_queue WHERE kind='token'"), [(4,)])

    def test_a_fault_in_the_mirror_leaves_its_state_and_rows_as_they_were(self):
        before = self.state('tokens_mirror_state')
        with patch.object(tokens.Mirror, 'token', side_effect=RuntimeError('mirror fault')):
            self.grow(range(9, 10))
        self.assertEqual(self.state('tokens_mirror_state'), before)
        self.assertFalse(self.service.failed)
        self.assertEqual(self.get('/history/token/tok_b')['data']['symbol'], 'TKB')


class ReceiptPriorityTests(TokenService):
    first = {**FIRST, 7: [tx(50 + n, 16, native(wallet(16), wallet(17), n + 1)) for n in range(6)]}

    @unstarted
    def test_sixteen_outcomes_a_refresh_with_token_and_pool_instructions_first(self):
        calls = []
        def fetch(signature, slot, **kwargs):
            calls.append(slot)
            return {'receipt': None, 'block': None}
        self.service.fetch_receipt = fetch
        self.fixture.start()
        # The first refresh has no token rows yet: the ordinary rotation of four.
        self.assertEqual(len(calls), cloud.RECEIPT_ROTATION)
        calls.clear()
        self.service.refresh()
        self.assertEqual(sorted(calls[:6]), [3, 3, 4, 5, 6, 8])
        self.assertLessEqual(len(calls), cloud.RECEIPT_BATCH)
        # The ordinary rotation still goes on after them.
        self.assertIn(7, calls[6:])


class PoolReplayTests(TokenService):
    def events(self, pool='pool_ab'):
        return self.query('SELECT slot,kind,amount_in,side,reserve_a,reserve_b FROM pool_event WHERE pool_id=? ORDER BY slot,position,ix',
                          (pool,))

    def replay(self, pool='pool_ab'):
        return self.get('/history/pool/%s/prices' % pool)['replay']

    def test_a_confirmed_swap_follows_the_constant_product_rule(self):
        net = 1000 * 9970 // 10000
        out = 500 * net // (1_000_000 + net)
        self.assertEqual(self.events(), [(4, 'pool_created', None, None, '1000000', '500'),
                                         (5, 'swap', '1000', 'a', '1001000', str(500 - out))])
        body = self.get('/history/pool/pool_ab/prices')
        self.assertEqual([row['slot'] for row in body['data']], [5, 4])
        self.assertEqual(body['replay'], {'status': 'running', 'through_slot': 5, 'waiting_signature': None,
                                          'stopped_reason': None, 'start': None, 'waiting_for': None})

    def test_a_failed_call_is_skipped(self):
        failed = tx(60, 13, call('pool_ab', 'swap_a_to_b', {'amount': 5, 'min_output': 0}))
        self.outcomes[signature_of(failed)] = [False]
        self.grow(range(9, 11), {9: [failed], 10: [tx(61, 13, call('pool_ab', 'swap_b_to_a', {'amount': 7, 'min_output': 0}))]})
        self.settle()
        self.assertEqual([e[0] for e in self.events()], [4, 5, 10])
        self.assertEqual(self.replay()['status'], 'running')

    def test_an_unknown_outcome_makes_the_pool_wait_and_a_late_outcome_resumes_it(self):
        waiting = tx(62, 13, call('pool_ab', 'swap_a_to_b', {'amount': 5, 'min_output': 0}))
        self.outcomes[signature_of(waiting)] = None
        self.grow(range(9, 11), {9: [waiting], 10: [tx(63, 13, call('pool_ab', 'swap_b_to_a', {'amount': 7, 'min_output': 0}))]})
        self.settle()
        self.assertEqual([e[0] for e in self.events()], [4, 5])
        self.assertEqual(self.replay(), {'status': 'waiting', 'through_slot': 5, 'waiting_signature': signature_of(waiting),
                                         'stopped_reason': None, 'start': None, 'waiting_for': 'outcome'})
        del self.outcomes[signature_of(waiting)]
        self.settle()
        self.assertEqual([e[0] for e in self.events()], [4, 5, 9, 10])
        self.assertEqual(self.replay()['status'], 'running')

    def test_a_confirmed_unknown_method_stops_that_pool_only(self):
        other = {'token_a': 'xrs_native', 'token_b': 'tok_b', 'amount_a': 10, 'amount_b': 10, 'fee_bps': 0}
        self.grow(range(9, 13), {9: [tx(64, 13, deploy('pool_cd', other))],
                                 10: [tx(65, 13, call('pool_ab', 'remove_liquidity', {'shares': 5}))],
                                 11: [tx(66, 13, call('pool_ab', 'swap_a_to_b', {'amount': 5, 'min_output': 0}))],
                                 12: [tx(67, 13, call('pool_cd', 'swap_a_to_b', {'amount': 5, 'min_output': 0}))]})
        self.settle()
        self.assertEqual(self.replay(), {'status': 'stopped', 'through_slot': 5, 'waiting_signature': None,
                                         'stopped_reason': 'unknown_method', 'start': None, 'waiting_for': None})
        self.assertEqual([e[0] for e in self.events()], [4, 5])
        self.assertEqual([e[0] for e in self.events('pool_cd')], [9, 12])
        self.assertEqual(self.replay('pool_cd')['status'], 'running')

    def test_binary_swap_arguments_are_two_little_endian_numbers(self):
        args = struct.pack('<QQ', 2000, 1)
        self.grow(range(9, 10), {9: [tx(68, 13, call('pool_ab', 'swap_b_to_a', args))]})
        self.settle()
        last = self.events()[-1]
        self.assertEqual(last[:4], (9, 'swap', '2000', 'b'))

    def test_a_confirmed_swap_or_deposit_that_moves_nothing_writes_no_event(self):
        self.grow(range(9, 12), {9: [tx(71, 13, call('pool_ab', 'swap_a_to_b', {'amount': 0, 'min_output': 0}))],
                                 10: [tx(72, 13, call('pool_ab', 'add_liquidity', {'amount_a': 0, 'amount_b': 0,
                                                                                    'min_amount_a': 0, 'min_amount_b': 0}))],
                                 11: [tx(73, 13, call('pool_ab', 'swap_b_to_a', {'amount': 4, 'min_output': 0}))]})
        self.settle()
        self.assertEqual([e[:3] for e in self.events()][1:], [(5, 'swap', '1000'), (11, 'swap', '4')])
        self.assertEqual(self.replay()['through_slot'], 11)
        # Replayed again from the last kept event after a reorganisation, still without them.
        self.grow(range(11, 13), {12: [tx(74, 13, call('pool_ab', 'swap_b_to_a', {'amount': 0, 'min_output': 0}))]},
                  keep=10, branch=13)
        self.settle()
        self.assertEqual([e[0] for e in self.events()], [4, 5])
        self.assertEqual(self.replay(), {'status': 'running', 'through_slot': 12, 'waiting_signature': None,
                                         'stopped_reason': None, 'start': None, 'waiting_for': None})

    def test_a_reorganisation_sets_the_replay_back_to_its_last_kept_event(self):
        self.grow(range(9, 11), {10: [tx(69, 13, call('pool_ab', 'swap_b_to_a', {'amount': 9, 'min_output': 0}))]})
        self.settle()
        self.assertEqual([e[0] for e in self.events()], [4, 5, 10])
        self.grow(range(10, 12), {11: [tx(70, 13, call('pool_ab', 'swap_b_to_a', {'amount': 3, 'min_output': 0}))]},
                  keep=9, branch=12)
        self.settle()
        self.assertEqual([e[:3] for e in self.events()][-1], (11, 'swap', '3'))
        self.assertEqual([e[0] for e in self.events()], [4, 5, 11])


class SeedReplayTests(unittest.TestCase):
    """The archive's replay of the price pool equals data/price-seed.json, entry by entry."""

    def test_replay_equals_the_committed_seed(self):
        seed = json.loads((ROOT.parent.parent / 'data' / 'price-seed.json').read_text())
        instructions = []
        for n, entry in enumerate(seed['entries']):
            amounts = entry['amounts']
            if entry['event'] == 'pool_created':
                data = deploy(seed['pool_id'], {'token_a': seed['token_a'], 'token_b': seed['token_b'], 'fee_bps': entry['fee_bps'],
                                                'amount_a': int(amounts['amount_a']), 'amount_b': int(amounts['amount_b'])})
            elif entry['event'] == 'liquidity_added':
                a, b = int(amounts['amount_a']), int(amounts['amount_b'])
                data = call(seed['pool_id'], 'add_liquidity', {'amount_a': a, 'amount_b': b, 'min_amount_a': a,
                                                               'min_amount_b': b, 'min_lp_shares': 1})
            else:
                method = 'swap_' + amounts['direction']
                # One swap carries binary arguments, as one on Mainnet does.
                args = struct.pack('<QQ', int(amounts['amount_in']), int(amounts['amount_out'])) if n == 1 else \
                    {'amount': int(amounts['amount_in']), 'min_output': int(amounts['amount_out'])}
                data = call(seed['pool_id'], method, args)
            instructions.append(data)
        with Synthetic() as index:
            for n, data in enumerate(instructions):
                index.block([raw([data], seed=n)], status='confirmed')
            with history.atomic(index.db):
                tokens.update_token_wire(index, budget=60)
            rows = index.db.execute('SELECT kind,reserve_a,reserve_b FROM pool_event WHERE pool_id=? ORDER BY slot',
                                    (seed['pool_id'],)).fetchall()
        self.assertEqual([tuple(r) for r in rows], [(e['event'], e['reserve_a'], e['reserve_b']) for e in seed['entries']])
        self.assertEqual((rows[-1][1], rows[-1][2]), (seed['checked']['reserve_a'], seed['checked']['reserve_b']))

    def test_the_two_later_mainnet_swaps_land_on_the_reserves_the_node_reports(self):
        # After the seed, Mainnet has two swaps with binary arguments (blocks 192,723 and
        # 192,727); the node then reported reserves 2466055293455 and 35101886. The second
        # pays out only if a fee rounded down to nothing is charged on its 141-unit input.
        seed = json.loads((ROOT.parent.parent / 'data' / 'price-seed.json').read_text())
        with Synthetic() as index:
            index.block([raw([deploy(seed['pool_id'], {'token_a': seed['token_a'], 'token_b': seed['token_b'], 'fee_bps': 30,
                                                       'amount_a': int(seed['checked']['reserve_a']),
                                                       'amount_b': int(seed['checked']['reserve_b'])})], seed=1)], status='confirmed')
            index.block([raw([call(seed['pool_id'], 'swap_a_to_b', struct.pack('<QQ', 10_000_000, 140))], seed=2)], status='confirmed')
            index.block([raw([call(seed['pool_id'], 'swap_b_to_a', struct.pack('<QQ', 141, 9_856_354))], seed=3)], status='confirmed')
            with history.atomic(index.db):
                tokens.update_token_wire(index, budget=60)
            rows = index.db.execute('SELECT kind,reserve_a,reserve_b FROM pool_event WHERE pool_id=? ORDER BY slot',
                                    (seed['pool_id'],)).fetchall()
            replay = index.db.execute('SELECT status FROM pool_replay').fetchone()[0]
        self.assertEqual(replay, 'running')
        self.assertEqual(tuple(rows[-1]), ('swap', '2466055293455', '35101886'))


def raw(instructions, seed=0, signer=7):
    """Wire bytes of a transaction, base64; used without a ledger."""
    signature = hashlib.sha256(b'raw' + seed.to_bytes(8, 'big')).digest() * 2
    out = short(1) + signature + bytes([1, 0, 0]) + short(1) + bytes([signer]) * 32 + bytes(32) + short(len(instructions))
    for data in instructions:
        out += b'\0' + short(0) + short(len(data)) + data
    return base64.b64encode(out).decode()


class Synthetic:
    """An index with blocks put directly (no ledger, no work hash), for the keepers and routes alone.

    index.block(list_of_wires, status) adds a block; index.block(slot) still reads one.
    """

    def __enter__(self):
        self.directory = tempfile.TemporaryDirectory()
        self.index = history.Index(Path(self.directory.name) / 'index.sqlite3', daily=True)
        self.slot, self.hash = 0, ''
        return Wrapper(self.index, self.add)

    def add(self, wires, status=None):
        slot = self.slot + 1
        block = {'slot': slot, 'hash': hashlib.sha256(b'block%d' % slot).hexdigest(), 'previous_hash': self.hash,
                 'merkle_root': merkle([base64.b64decode(w) for w in wires]), 'proposer': wallet(1),
                 'poh_timestamp': 1_800_000_000_000 + slot}
        normalized, txs = history.normalize_block(block, wires, 'test')
        with history.atomic(self.index.db):
            self.index._put(normalized, txs)
            if status:
                self.index.db.execute("UPDATE transactions SET data=json_set(data,'$.status',?) WHERE slot=?", (status, slot))
        self.slot, self.hash = slot, normalized['hash']
        return slot

    def __exit__(self, *args):
        self.index.close()
        self.directory.cleanup()


class Wrapper:
    """The index, with block(wires, status) adding a block and every other attribute passed through."""

    def __init__(self, index, add):
        object.__setattr__(self, '_index', index)
        object.__setattr__(self, '_add', add)

    def block(self, value, status=None):
        if type(value) is list:
            return self._add(value, status)
        return self._index.block(value)

    def __getattr__(self, name):
        return getattr(self._index, name)


def coverage(index):
    value = index.coverage()
    value['revision'] = int(index.meta('revision') or 0)
    return value


class BurstTests(unittest.TestCase):
    def test_a_burst_of_50000_transactions_adds_at_most_four_seconds_to_a_refresh(self):
        with Synthetic() as index:
            db = index.db
            data = base64.b64encode(send('tok_a', wallet(11), wallet(12), 1)).decode()
            with history.atomic(db):
                previous = ''
                for slot in range(1, 51):
                    digest = hashlib.sha256(b'burst%d' % slot).hexdigest()
                    db.execute('INSERT INTO blocks VALUES(?,?,?,?)', (slot, digest, previous,
                                                                     history.canonical({'slot': slot, 'hash': digest})))
                    previous = digest
                    db.executemany('INSERT INTO transactions VALUES(?,?,?,?)', [
                        ('s%d_%d' % (slot, n), slot, n, history.canonical({'signature': 's%d_%d' % (slot, n), 'status': 'confirmed',
                                                                         'instructions': [{'data_base64': data}]}))
                        for n in range(1000)])
            node = FakeNode()
            for n in range(5000):
                node.token('t%05d' % n, 'T', 'T')

            def slow(path, timeout=None):
                time.sleep(0.15)
                return node(path, timeout)
            with history.atomic(db):
                # Launch pools waiting to be bound and walked, each with a read to walk back from.
                db.executemany("INSERT INTO pool_anchor(pool_id,status,bound_slot,bound_position,bound_ix) VALUES(?,?,0,-1,-1)",
                               [('lp_b%04d_xrs_pool' % n, 'binding' if n % 2 else 'walking') for n in range(5000)])
                db.executemany("INSERT INTO pool_obs(pool_id,refresh,source,lo_slot,hi_slot,node_slot,token_a,token_b,fee_bps,"
                               "reserve_a,reserve_b,verdict) VALUES(?,1,'list',1,40,3,'a','b',30,'5','5','pending')",
                               [('lp_b%04d_xrs_pool' % n,) for n in range(0, 5000, 2)])
            started = time.monotonic()
            staged = tokens.read_node(index, slow)
            with history.atomic(db):
                state = tokens.update_token_wire(index)
                tokens.update_token_mirror(index, staged)
                tokens.update_pool_anchors(index)
            elapsed = time.monotonic() - started
            self.assertLessEqual(elapsed, 4.0)
            self.assertGreater(state['through_slot'], 0)
            # The next refreshes carry on from the watermark.
            for _ in range(60):
                if state['status'] == 'ready':
                    break
                with history.atomic(db):
                    state = tokens.update_token_wire(index)
            self.assertEqual((state['status'], state['move_rows']), ('ready', 50_000))


class MirrorTests(unittest.TestCase):
    def setUp(self):
        self.context = Synthetic()
        self.index = self.context.__enter__()
        self.addCleanup(self.context.__exit__, None, None, None)
        self.index.block([])
        self.node = FakeNode()

    def refresh(self, node=None):
        staged = tokens.read_node(self.index, node or self.node)
        with history.atomic(self.index.db):
            return tokens.update_token_mirror(self.index, staged)

    def rows(self, sql, params=()):
        return [tuple(r) for r in self.index.db.execute(sql, params)]

    def answer(self, kind, ident=None, query=None):
        return tokens.route_answer(self.index, coverage(self.index), kind, ident, query or {}, None)

    def test_one_sweep_makes_the_mirror_ready_and_newest_lists_it(self):
        self.assertEqual(self.answer('tokens_newest')['error']['code'], 'not_ready')
        state = self.refresh()
        self.assertEqual(state['serving_generation'], 1)
        self.assertEqual(state['cycles_completed'], 1)
        body = self.answer('tokens_newest')
        self.assertEqual({r['token_id'] for r in body['data']}, {'tok_a', 'tok_b', 'xeris_usdc', 'xrs_native'})
        self.assertEqual(body['swept_through_slot'], 1)
        self.assertEqual(body['cycle_started_slot'], 1)
        self.assertNotIn('counted_through_slot', body)

    def test_a_generation_change_serves_the_old_rows_until_the_new_sweep_completes(self):
        self.refresh()
        for n in range(30):
            self.node.token('n%03d' % n, 'N', 'New %d' % n)
        with patch.object(tokens, 'TOKENS_MIRROR_VERSION', tokens.TOKENS_MIRROR_VERSION + 1), patch.object(tokens, 'SWEEP_LIMIT', 5), \
                patch.object(tokens, 'SWEEP_READS', {'tokens': 1, 'pools': 1, 'contracts': 1}), \
                patch.object(tokens, 'EXACT_READS', 0), patch.object(tokens, 'MIRROR_DELETE_ROWS', 3):
            state = self.refresh()
            self.assertEqual((state['generation'], state['serving_generation']), (2, 1))
            for _ in range(10):
                # The old generation is served whole until the new one has swept everything.
                self.assertEqual(len(self.answer('tokens_newest')['data']), 4)
                state = self.refresh()
                if state['serving_generation'] == 2:
                    break
            self.assertEqual(state['serving_generation'], 2)
            self.assertEqual(len(self.answer('tokens_newest')['data']), 25)
            # The switch removed three old rows at once; the next refresh the last one.
            self.assertEqual(self.rows('SELECT count(*) FROM token_registry WHERE generation=1'), [(1,)])
            self.refresh()
            self.assertEqual(self.rows('SELECT count(*) FROM token_registry WHERE generation=1'), [(0,)])
        self.assertEqual(len(self.answer('tokens_search', query={'q': 'New'})['data']), 25)

    def test_the_sweep_slots_describe_the_generation_served_until_the_new_one_is_served(self):
        self.refresh()
        first = tokens.tip_of(self.index.db)
        for n in range(10):
            self.node.token('n%03d' % n, 'N', 'New %d' % n)
        for n in range(30):
            self.node.pool('p%03d' % n, 'xrs_native', 'tok_a', 1000, 1000)
        self.index.block([])

        def said():
            body, part = self.answer('tokens_newest'), tokens.coverage_part(self.index)['mirror']
            return ((body.get('cycle_started_slot'), body.get('swept_through_slot')),
                    (part['cycle_started_slot'], part['swept_through_slot']))
        with patch.object(tokens, 'TOKENS_MIRROR_VERSION', tokens.TOKENS_MIRROR_VERSION + 1), patch.object(tokens, 'SWEEP_LIMIT', 5), \
                patch.object(tokens, 'SWEEP_READS', {'tokens': 1, 'pools': 1, 'contracts': 1}), \
                patch.object(tokens, 'EXACT_READS', 0):
            bumped = tokens.tip_of(self.index.db)
            state = self.refresh()
            seen_new_tokens_sweep = False
            while state['serving_generation'] == 1:
                seen_new_tokens_sweep |= type(state['lists']['tokens']['completed_start']) is int
                # Neither the start of the new sweep, nor nothing, while the old rows are served.
                self.assertEqual(said(), ((first, first), (first, first)))
                self.assertEqual(state['pools_cycle_started_slot'], first)
                self.index.block([])
                state = self.refresh()
            self.assertTrue(seen_new_tokens_sweep)
            started = state['lists']['tokens']['completed_start']
            self.assertGreaterEqual(started, bumped)
            self.assertEqual(said()[0], (started, state['lists']['tokens']['completed_end']))
            self.assertEqual(state['pools_cycle_started_slot'], state['lists']['pools']['completed_start'])

    def test_an_answer_leaves_out_a_sweep_slot_it_does_not_know(self):
        self.refresh()
        with history.atomic(self.index.db):
            state = json.loads(self.index.meta('tokens_mirror_state'))
            state['cycle_started_slot'] = state['swept_through_slot'] = None
            self.index.setmeta('tokens_mirror_state', tokens.canonical(state))
        body = self.answer('tokens_newest')
        self.assertNotIn('cycle_started_slot', body)
        self.assertNotIn('swept_through_slot', body)
        part = tokens.coverage_part(self.index)['mirror']
        self.assertEqual((part['status'], part['cycle_started_slot'], part['swept_through_slot']), ('ready', None, None))

    def test_an_oversized_page_is_read_again_smaller_then_one_row_is_skipped(self):
        for n in range(30):
            self.node.token('m%03d' % n, 'M', 'M')
        self.node.huge.add('m005')
        staged = tokens.read_node(self.index, self.node)
        lists = [c for c in self.node.calls if c.startswith('/v2/tokens')]
        self.assertEqual(lists[:8], ['/v2/tokens?limit=100', '/v2/tokens?limit=10', '/v2/tokens?limit=1']
                         + ['/v2/tokens?limit=1&after=m00%d' % n for n in range(5)])
        self.assertEqual(lists[8], '/v2/tokens?limit=100&after=m005')
        with history.atomic(self.index.db):
            tokens.update_token_mirror(self.index, staged)
        self.assertEqual(self.rows('SELECT list,after,skipped_id FROM token_unreadable'), [('tokens', 'm004', 'm005')])
        self.assertEqual(self.rows("SELECT count(*) FROM token_registry WHERE token_id LIKE 'm%'"), [(29,)])

    def test_a_token_the_node_does_not_have_is_not_read_again_without_new_evidence(self):
        with history.atomic(self.index.db):
            tokens.queue(self.index.db, 'token', 'ghost', 1)
        self.refresh()
        self.assertEqual(self.rows('SELECT token_id,absent_at_slot FROM token_absent'), [('ghost', 1)])
        exact = [c for c in self.node.calls if 'limit=1&' in c]
        self.assertEqual(len(exact), 1)
        self.assertEqual(exact[0], '/v2/tokens?limit=1&after=ghoss' + '%F4%8F%BF%BF' * 32)
        with history.atomic(self.index.db):
            tokens.queue_token(self.index.db, 'ghost', 1)
        self.assertFalse(self.rows('SELECT 1 FROM token_queue'))
        with history.atomic(self.index.db):
            tokens.queue_token(self.index.db, 'ghost', 2)
        self.assertEqual(self.rows('SELECT kind,id FROM token_queue'), [('token', 'ghost')])

    def test_the_cursor_just_below_an_id_is_the_sites_rule(self):
        top = '\U0010ffff' * 32
        self.assertEqual(tokens.just_below('xeris_usdc'), 'xeris_usdb' + top)
        self.assertEqual(tokens.just_below('ab-'), 'ab,' + top)
        self.assertEqual(tokens.just_below('-'), ',' + top)
        self.assertEqual(tokens.just_below('a0'), 'a/' + top)
        self.assertEqual(tokens.just_below('A'), '@' + top)
        self.assertEqual(tokens.just_below('a'), '`' + top)
        self.assertEqual(tokens.just_below('_'), '^' + top)
        self.assertEqual(tokens.list_path('tokens', 1, tokens.just_below('-')), '/v2/tokens?limit=1&after=%2C' + '%F4%8F%BF%BF' * 32)
        for bad in ('', 'a b', 'xeris_usdb~', 'a' * 129, None, 5):
            with self.assertRaises(ValueError):
                tokens.just_below(bad)
        # Whatever other characters the node's IDs hold, the first ID after the cursor is the token itself.
        ids = ['-', 'a', 'a-', 'a0', 'ab', 'ab-', 'xeris_usdb', 'xeris_usdbz', 'xeris_usdb~', 'xeris_usdb{', 'xeris_usdbé',
               'xeris_usdb中', 'xeris_usdb\U0001f600', 'xeris_usdb ', 'xeris_usdb\U0010ffff', 'xeris_usdc', 'xeris_usdc-',
               'Z', '_', ',', ',\U0010ffff\U0010ffff', '', ' ']
        ordered = sorted(ids, key=lambda i: i.encode())
        for ident in ids:
            if tokens.TOKEN_ID.fullmatch(ident):
                below = tokens.just_below(ident)
                self.assertEqual([i for i in ordered if tokens.sorts_before(below, i)][0], ident)
                self.assertTrue(tokens.sorts_before(below, ident))

    def test_ids_made_to_sit_just_under_a_real_one_do_not_hide_it(self):
        for ident in ('xeris_usdb~', 'xeris_usdb{', 'xeris_usdbé', 'xeris_usdb中', 'xeris_usdbzzzz', 'xeris_usdb '):
            self.node.token(ident, 'xUSDC', 'Xeris USD Coin')
        with history.atomic(self.index.db):
            tokens.queue(self.index.db, 'token', 'xeris_usdc', 1)
        staged = tokens.read_node(self.index, self.node)
        self.assertEqual([(s['id'], s['row']['token_id']) for s in staged if s['read'] == 'token'], [('xeris_usdc', 'xeris_usdc')])
        self.assertEqual([c for c in self.node.calls if 'after=xeris' in c],
                         ['/v2/tokens?limit=1&after=xeris_usdb' + '%F4%8F%BF%BF' * 32])

    def exact(self, ident):
        return tokens.exact_token(lambda path: self.node(path), ident)

    def test_an_id_made_of_the_cursors_padding_is_looked_past(self):
        cursor = 'xeris_usdb' + '%F4%8F%BF%BF' * 32
        self.node.token('xeris_usdb' + '\U0010ffff' * 40, 'P', 'Padding')
        self.assertEqual(self.exact('xeris_usdc')['token_id'], 'xeris_usdc')
        self.assertEqual(self.node.calls, ['/v2/tokens?limit=1&after=' + cursor, '/v2/tokens?limit=100&after=' + cursor])
        # A row past the ID proves it absent; so does the end of the list.
        self.node.token('ghoss' + '\U0010ffff' * 33, 'P', 'Padding')
        self.assertIsNone(self.exact('ghost'))
        self.node.token('zzy' + '\U0010ffff' * 33, 'P', 'Padding')
        self.assertIsNone(self.exact('zzz'))
        self.assertIsNone(self.exact('zzzz'))

    def test_a_token_the_answers_do_not_reach_stays_unknown_and_queued(self):
        for n in range(100):
            self.node.token('xeris_usdb' + '\U0010ffff' * 32 + '%03d' % n, 'P', 'Padding')
        with self.assertRaises(ValueError):
            self.exact('xeris_usdc')

        def unread(path, timeout=None):
            if path.startswith('/v2/tokens?limit=1&'):
                raise tokens.NodeMissing(path)
            return self.node(path, timeout)

        def garbage(path, timeout=None):
            if path.startswith('/v2/tokens?limit=1&'):
                return {'data': ['xeris_usdc']}
            return self.node(path, timeout)
        for node in (self.node, unread, garbage):
            with history.atomic(self.index.db):
                tokens.queue(self.index.db, 'token', 'xeris_usdc', 1)
            staged = [s for s in tokens.read_node(self.index, node) if s['read'] not in ('page', 'stats')]
            self.assertEqual(staged[0], {'read': 'failed', 'kind': 'token', 'id': 'xeris_usdc'})
            # Only the exact read's own answer is written: the token is neither absent nor gone from the queue.
            with history.atomic(self.index.db):
                tokens.update_token_mirror(self.index, staged)
            self.assertFalse(self.rows('SELECT 1 FROM token_absent'))
            self.assertEqual(self.rows("SELECT kind,id FROM token_queue WHERE id='xeris_usdc'"), [('token', 'xeris_usdc')])

    def test_a_short_page_the_node_does_not_call_the_end_does_not_prove_a_token_absent(self):
        # A node that gives at most 50 rows a request, with more after them.
        def capped(path, timeout=None):
            return self.node(path.replace('limit=100', 'limit=50'), timeout)
        for n in range(60):
            self.node.token('xeris_usdb' + '\U0010ffff' * 32 + '%03d' % n, 'P', 'Padding')
        with self.assertRaises(ValueError):
            tokens.exact_token(capped, 'xeris_usdc')
        with history.atomic(self.index.db):
            tokens.queue(self.index.db, 'token', 'xeris_usdc', 1)
        self.refresh(capped)
        self.assertFalse(self.rows('SELECT 1 FROM token_absent'))
        self.assertEqual(self.rows("SELECT kind,id FROM token_queue WHERE id='xeris_usdc'"), [('token', 'xeris_usdc')])
        # The node's own end of the list still proves it.
        self.assertIsNone(tokens.exact_token(capped, 'xeris_usdd'))

    def test_exact_reads_never_take_the_other_shares_reads(self):
        for n in range(1000):
            self.node.token('r%04d' % n, 'R', 'Plain')
        ids = ['t%02d' % n for n in range(12)]
        with history.atomic(self.index.db):
            for ident in ids:
                # A row made of the cursor's padding comes first, so each token costs two reads.
                self.node.token(ident[:-1] + chr(ord(ident[-1]) - 1) + '\U0010ffff' * 33, 'P', 'Padding')
                self.node.token(ident, 'T', 'Token')
                tokens.queue(self.index.db, 'token', ident, 1)
        staged = tokens.read_node(self.index, self.node)
        exact = [c for c in self.node.calls if '%F4%8F%BF%BF' in c]
        # The node's slot is the share's first read.
        self.assertEqual(self.node.calls[0], '/v2/stats')
        self.assertEqual(len(exact), tokens.EXACT_READS - 1)
        self.assertEqual([s['id'] for s in staged if s['read'] == 'token'], ids[:5])
        self.assertFalse([s for s in staged if s['read'] == 'failed'])
        lists = [c.split('?')[0] for c in self.node.calls if '%F4%8F%BF%BF' not in c and c != '/v2/stats']
        self.assertEqual(lists.count('/v2/tokens'), tokens.SWEEP_READS['tokens'])
        self.assertIn('/v2/pools', lists)
        self.assertIn('/v2/contracts', lists)
        # The tokens left are still queued for the next refresh.
        with history.atomic(self.index.db):
            tokens.update_token_mirror(self.index, staged)
        self.assertEqual(self.rows("SELECT id FROM token_queue WHERE kind='token' ORDER BY id"), [(i,) for i in ids[5:]])

    def test_a_supply_read_is_queued_only_for_a_copy_older_than_the_block(self):
        self.refresh()
        read_at = self.rows("SELECT read_at_slot FROM token_registry WHERE token_id='tok_a'")[0][0]
        with history.atomic(self.index.db):
            # A rebuild counting old blocks again reads nothing again.
            tokens.queue_token(self.index.db, 'tok_a', read_at, supply=True)
            tokens.queue_token(self.index.db, 'tok_b', read_at + 1)
        self.assertFalse(self.rows('SELECT 1 FROM token_queue'))
        with history.atomic(self.index.db):
            tokens.queue_token(self.index.db, 'tok_a', read_at + 1, supply=True)
            tokens.queue_token(self.index.db, 'tok_a', read_at + 2, supply=True)
        self.assertEqual(self.rows('SELECT kind,id FROM token_queue'), [('supply', 'tok_a')])

    def test_a_send_after_the_hour_raises_a_waiting_supply_read_to_the_hourly_re_read(self):
        self.refresh()
        read_at = self.rows("SELECT read_at_slot FROM token_registry WHERE token_id='tok_a'")[0][0]
        with history.atomic(self.index.db):
            tokens.queue_token(self.index.db, 'tok_a', read_at + 1, supply=True)
            tokens.queue_token(self.index.db, 'tok_a', read_at + tokens.REREAD_SLOTS)
        self.assertEqual(self.rows('SELECT kind,id FROM token_queue'), [('supply', 'tok_a')])
        with history.atomic(self.index.db):
            tokens.queue_token(self.index.db, 'tok_a', read_at + tokens.REREAD_SLOTS + 5)
        self.assertEqual(self.rows('SELECT kind,id FROM token_queue'), [('token', 'tok_a')])
        # An issue after the hour is the hourly re-read too, and is never lowered again.
        with history.atomic(self.index.db):
            tokens.queue_token(self.index.db, 'tok_b', read_at + tokens.REREAD_SLOTS + 5, supply=True)
            tokens.queue_token(self.index.db, 'tok_a', read_at + tokens.REREAD_SLOTS + 6, supply=True)
        self.assertEqual(self.rows('SELECT kind,id FROM token_queue ORDER BY id'), [('token', 'tok_a'), ('token', 'tok_b')])

    def test_the_queue_is_taken_in_order_through_its_index_without_a_sort(self):
        plan = ' '.join(row[-1] for row in self.index.db.execute('EXPLAIN QUERY PLAN ' + tokens.QUEUE_ORDER, (12,)))
        self.assertIn('token_queue_order', plan)
        self.assertNotIn('TEMP B-TREE', plan)

    def test_supply_reads_take_only_the_exact_reads_the_others_leave(self):
        for n in range(30):
            self.node.token('s%02d' % n, 'S', 'Supply')
        self.refresh()
        self.node.calls.clear()
        with history.atomic(self.index.db):
            for n in range(30):
                tokens.queue(self.index.db, 'supply', 's%02d' % n, 5)
            tokens.queue(self.index.db, 'token', 'tok_a', 5)
            tokens.queue(self.index.db, 'contract', 'pool_ab', 5)
        staged = tokens.read_node(self.index, self.node)
        read = [(s.get('kind', 'contract'), s['id']) for s in staged if s['read'] in ('token', 'contract')]
        self.assertEqual(read[:2], [('token', 'tok_a'), ('contract', 'pool_ab')])
        self.assertEqual(len(read), tokens.EXACT_READS - 1)
        self.assertEqual({kind for kind, _ in read[2:]}, {'supply'})
        # The sweep keeps its own reads.
        lists = [c.split('?')[0] for c in self.node.calls if '%F4%8F%BF%BF' not in c and '/v2/contract/' not in c]
        self.assertIn('/v2/tokens', lists)
        self.assertIn('/v2/pools', lists)
        with history.atomic(self.index.db):
            tokens.queue(self.index.db, 'supply', 'tok_a', 6)
            tokens.update_token_mirror(self.index, staged)
        # Only the entries read leave the queue; one queued after the read stays.
        self.assertEqual(self.rows("SELECT count(*) FROM token_queue WHERE kind='supply'"), [(30 - 9 + 1,)])
        self.assertEqual(self.rows("SELECT kind FROM token_queue WHERE id='tok_a'"), [('supply',)])

    def test_the_sweep_goes_on_past_ids_written_with_any_characters(self):
        for n in range(250):
            self.node.token('p%03d' % n, 'P', 'Plain')
        odd = ('p098 é', 'p150 x', 'p196~', 'pé', 'q中', 'q\U0001f600')
        for ident in odd:
            self.node.token(ident, 'O', 'Odd')
        ordered = sorted(self.node.tokens, key=lambda i: i.encode())
        self.assertEqual((ordered[99], ordered[199]), ('p098 é', 'p196~'))
        state = self.refresh()
        self.assertEqual(state['cycles_completed'], 1)
        pages = [c for c in self.node.calls if c.startswith('/v2/tokens')]
        self.assertEqual(pages, ['/v2/tokens?limit=100', '/v2/tokens?limit=100&after=p098%20%C3%A9',
                                 '/v2/tokens?limit=100&after=p196~'])
        kept = dict(self.rows('SELECT token_id,odd_id FROM token_registry'))
        self.assertTrue(all(kept.get('p%03d' % n) == 0 for n in range(250)))
        # Such rows are kept only by the odd-ID rule: printable ones marked odd, others not at all.
        self.assertEqual({i: kept.get(i) for i in odd},
                         {'p098 é': None, 'p150 x': 1, 'p196~': 1, 'pé': None, 'q中': None, 'q\U0001f600': None})
        self.assertEqual(len(kept), 256)
        # The next refresh starts the list again rather than stopping or looping.
        self.node.calls.clear()
        self.assertEqual(self.refresh()['cycles_completed'], 2)
        self.assertEqual([c for c in self.node.calls if c.startswith('/v2/tokens')][0], '/v2/tokens?limit=100')

    def test_a_cursor_is_any_well_formed_text_without_control_characters(self):
        for good in ('a', 'p098 é', 'xeris_usdb~', '\U0010ffff' * 128, 'x' * 256, '中', ' '):
            self.assertTrue(tokens.is_cursor_text(good), good)
        for bad in ('', 'x' * 257, '\U0010ffff' * 129, 'a\tb', 'a\x00', 'a\x7f', 'a\x85', '\ud800', 'a\udc00', None, 5):
            self.assertFalse(tokens.is_cursor_text(bad), bad)
        # A cursor that does not move on ends the sweep rather than loop.
        def stuck(path, timeout=None):
            answer = self.node(path, timeout)
            if path.startswith('/v2/tokens'):
                answer['next_after'] = 'p é' if 'after' not in path else 'a'
            return answer
        staged = [s for s in tokens.read_node(self.index, stuck) if s['read'] == 'page' and s['list'] == 'tokens']
        self.assertEqual([(s['after'], s['next']) for s in staged], [(None, 'p é'), ('p é', None)])

    def test_a_row_too_big_to_read_is_passed_whatever_its_id_holds(self):
        for n in range(30):
            self.node.token('m%03d' % n, 'M', 'M')
        self.node.token('m004 é"\\', 'M', 'M')
        self.node.huge.add('m004 é"\\')
        staged = tokens.read_node(self.index, self.node)
        with history.atomic(self.index.db):
            tokens.update_token_mirror(self.index, staged)
        self.assertEqual(self.rows('SELECT list,after,skipped_id FROM token_unreadable'), [('tokens', 'm004', 'm004 é"\\')])
        self.assertIn('/v2/tokens?limit=100&after=m004%20%C3%A9%22%5C', self.node.calls)
        self.assertEqual(self.rows("SELECT count(*) FROM token_registry WHERE token_id LIKE 'm%'"), [(30,)])

    def test_only_rows_that_changed_rewrite_the_search_table(self):
        self.refresh()
        with patch.object(tokens, 'fts_write', wraps=tokens.fts_write) as written:
            self.refresh()
            self.assertEqual(written.call_count, 0)
            self.node.tokens['tok_a']['current_supply'] = 999
            self.refresh()
            self.assertEqual(written.call_count, 0)
            self.node.tokens['tok_a']['name'] = 'Renamed'
            self.refresh()
            self.assertEqual(written.call_count, 1)
        self.assertEqual(self.rows("SELECT current_supply FROM token_registry WHERE token_id='tok_a'"), [('999',)])
        self.assertEqual(self.answer('tokens_search', query={'q': 'renamed'})['data'][0]['token_id'], 'tok_a')

    def test_a_launch_is_read_with_its_token_and_pool(self):
        self.node.contracts['lp1'] = {'contract_id': 'lp1', 'type': 'Launchpad', 'created_slot': 1, 'is_active': True,
                                      'owner': wallet(40), 'state': {'Launchpad': {
                                          'creator': wallet(40), 'description': 'x' * 400, 'token_id': 'lp_lp1',
                                          'target_liquidity_xrs': 10, 'xrs_collected': 3, 'tokens_remaining': 5,
                                          'trade_count': 1, 'finalized': False, 'dex_pool_id': None}}}
        self.node.token('lp_lp1', 'LP', 'Launch one', created=1, authority='lp1')
        self.refresh()
        self.refresh()
        self.refresh()
        launch = self.rows('SELECT contract_id,creator,finalized,length(description) FROM launch')
        self.assertEqual(launch, [('lp1', wallet(40), 0, 280)])
        body = self.answer('token', 'lp_lp1')['data']
        self.assertEqual(body['launch']['creator'], wallet(40))
        self.assertEqual(self.answer('tokens_maker', wallet(40))['data'][0]['token_id'], 'lp_lp1')
        self.assertEqual(body['maker_count'], 1)

    def test_a_launch_read_before_a_generation_change_is_kept_by_the_new_generation(self):
        self.node.contracts['lp1'] = {'contract_id': 'lp1', 'type': 'Launchpad', 'created_slot': 1, 'is_active': True,
                                      'owner': wallet(40), 'state': {'Launchpad': {
                                          'creator': wallet(40), 'description': 'done', 'token_id': 'lp_lp1',
                                          'target_liquidity_xrs': 10, 'xrs_collected': 10, 'tokens_remaining': 0,
                                          'trade_count': 4, 'finalized': True, 'dex_pool_id': None}}}
        self.node.token('lp_lp1', 'LP', 'Launch one', created=1, authority='lp1')
        for _ in range(3):
            self.refresh()
        self.assertEqual(self.rows('SELECT contract_id,generation FROM launch'), [('lp1', 1)])
        with patch.object(tokens, 'TOKENS_MIRROR_VERSION', tokens.TOKENS_MIRROR_VERSION + 1):
            state = self.refresh()
            while state['serving_generation'] == 1:
                state = self.refresh()
        # Served from the refresh that switched generations on, never missing for a sweep.
        self.assertEqual(self.rows('SELECT contract_id,generation FROM launch'), [('lp1', 2)])
        self.assertEqual(self.answer('tokens_maker', wallet(40))['data'][0]['token_id'], 'lp_lp1')

    def test_a_launch_carried_into_a_new_generation_is_read_again_in_the_new_form(self):
        self.node.contracts['lp1'] = {'contract_id': 'lp1', 'type': 'Launchpad', 'created_slot': 1, 'is_active': True,
                                      'owner': wallet(40), 'state': {'Launchpad': {
                                          'creator': wallet(40), 'description': 'd' * 200, 'token_id': 'lp_lp1',
                                          'target_liquidity_xrs': 10, 'xrs_collected': 10, 'tokens_remaining': 0,
                                          'trade_count': 4, 'finalized': True, 'dex_pool_id': None}}}
        self.node.token('lp_lp1', 'LP', 'Launch one', created=1, authority='lp1')
        for _ in range(3):
            self.refresh()
        self.assertEqual(self.rows('SELECT generation,length(description) FROM launch'), [(1, 200)])
        # A new version stands for any change to how a launch is stored: here, a shorter description.
        with patch.object(tokens, 'TOKENS_MIRROR_VERSION', tokens.TOKENS_MIRROR_VERSION + 1), patch.object(tokens, 'DESCRIPTION_MAX', 50):
            state = self.refresh()
            while state['serving_generation'] == 1:
                state = self.refresh()
            for _ in range(5):
                self.refresh()
        self.assertEqual(self.rows('SELECT generation,length(description) FROM launch'), [(2, 50)])
        self.assertEqual(self.rows('SELECT kind,id FROM token_queue'), [])

    def test_text_is_cut_and_the_metadata_is_only_hashed(self):
        self.node.tokens['tok_a'].update(name='N' * 100, symbol='S' * 40, mint_policy='P' * 50, rwa_metadata={'doc': 'x'})
        self.refresh()
        row = self.answer('token', 'tok_a')['data']
        self.assertEqual((len(row['name']), len(row['symbol']), len(row['mint_policy'])), (64, 20, 32))
        self.assertEqual(row['rwa_hash'], hashlib.sha256(b'{"doc":"x"}').hexdigest())


class RouteTests(unittest.TestCase):
    """Routes over a mirror filled directly, many rows at a time."""

    def setUp(self):
        self.context = Synthetic()
        self.index = self.context.__enter__()
        self.addCleanup(self.context.__exit__, None, None, None)
        self.index.block([])
        with history.atomic(self.index.db):
            self.index.setmeta('tokens_mirror_state', tokens.canonical({
                'version': 1, 'generation': 1, 'serving_generation': 1, 'lists': tokens.fresh_lists(1),
                'swept_through_slot': 1, 'cycle_started_slot': 1}))
            tokens.update_token_wire(self.index, budget=60)

    def put(self, rows):
        db = self.index.db
        with history.atomic(db):
            for n, (token_id, symbol, name, created) in enumerate(rows):
                cursor = db.execute('INSERT INTO token_registry(token_id,generation,name,symbol,decimals,created_slot,fold_symbol,'
                                    'fold_name,odd_id,read_at_slot,mint_authority) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
                                    (token_id, 1, name, symbol, 6, created, tokens.searchable(symbol), tokens.searchable(name), 0, 1, wallet(9)))
                if tokens.has_search(db):
                    tokens.fts_write(db, cursor.lastrowid, (token_id.lower(), tokens.searchable(symbol), tokens.searchable(name)))

    def answer(self, kind, ident=None, query=None):
        return tokens.route_answer(self.index, coverage(self.index), kind, ident, query or {}, None)

    def test_search_order_exact_id_then_symbol_then_prefix_then_substring(self):
        self.put([('xeris_usdc', 'xUSDC', 'Xeris USD Coin', 0)]
                 + [('copy%02d' % n, 'xUSDC', 'Copy', 100 + n) for n in range(30)]
                 + [('pre', 'xUSDCplus', 'Plus', 5), ('mid', 'AxUSDC', 'Middle', 6)])
        body = self.answer('tokens_search', query={'q': 'xeris_usdc'})
        self.assertEqual(body['data'][0]['token_id'], 'xeris_usdc')
        body = self.answer('tokens_search', query={'q': 'хUSDC'})
        self.assertEqual(len(body['data']), 25)
        self.assertTrue(body['more'])
        self.assertEqual([r['token_id'] for r in body['data'][:3]], ['xeris_usdc', 'copy00', 'copy01'])
        self.put([('another', 'QQQ', 'Moonbeam', 7), ('other2', 'ZZZ', 'Big moon', 8)])
        body = self.answer('tokens_search', query={'q': '$moon'})
        self.assertEqual([r['token_id'] for r in body['data']], ['another', 'other2'])
        self.assertFalse(body['more'])
        for bad in ('', 'a' * 65, 'a/b', 'a%b', '<x>'):
            with self.assertRaises(ValueError):
                self.answer('tokens_search', query={'q': bad})

    def test_a_whole_name_comes_before_every_prefix(self):
        # 30 newer tokens whose symbols start with the text, and 30 longer names that do.
        self.put([('sym%02d' % n, 'WILDFLUX12%d' % n, 'Other %d' % n, 100 + n) for n in range(30)]
                 + [('long%02d' % n, 'L%d' % n, 'Wild Flux 12%d' % n, 200 + n) for n in range(30)]
                 + [('wild_flux_12', 'WFX', 'Wild Flux 12', 1), ('wf_symbol', 'wild-flux 12', 'Something', 0)])
        for mode in ('trigram', 'prefix'):
            with patch.object(tokens, 'has_search', wraps=tokens.has_search if mode == 'trigram' else lambda db: False):
                body = self.answer('tokens_search', query={'q': 'Wild Flux 12'})
            ids = [r['token_id'] for r in body['data']]
            # Symbol equal first, then name equal, then the prefixes.
            self.assertEqual(ids[:2], ['wf_symbol', 'wild_flux_12'], mode)
            self.assertEqual(len(ids), 25)
            self.assertTrue(body['more'])
        # The exact ID still comes before a symbol or name that equals the text.
        self.put([('wildflux12', 'X', 'Y', 2)])
        self.assertEqual([r['token_id'] for r in self.answer('tokens_search', query={'q': 'Wild Flux 12'})['data'][:2]],
                         ['wf_symbol', 'wild_flux_12'])
        self.assertEqual(self.answer('tokens_search', query={'q': 'wildflux12'})['data'][0]['token_id'], 'wildflux12')

    def test_equal_names_come_oldest_first_and_starting_names_newest_first_whatever_order_they_were_mirrored_in(self):
        # Mirrored in ID order, as the sweep does, while the newest have the lowest IDs.
        self.put([('pp%02d' % n, 'P%d' % n, 'Pepe', 500 - n) for n in range(30)]
                 + [('pl%02d' % n, 'L%d' % n, 'Pepelaugh', 300 - n) for n in range(3)]
                 + [('pz%02d' % n, 'Z%d' % n, 'Pepez', 100 - n) for n in range(3)])
        for mode in ('trigram', 'prefix'):
            with patch.object(tokens, 'has_search', wraps=tokens.has_search if mode == 'trigram' else lambda db: False):
                body = self.answer('tokens_search', query={'q': 'Pepe'})
                self.assertEqual([r['token_id'] for r in body['data']], ['pp%02d' % n for n in range(29, 4, -1)], mode)
                self.assertTrue(body['more'])
                # Starting names: by name, then newest first within each name.
                body = self.answer('tokens_search', query={'q': 'pepel'})
                self.assertEqual([r['token_id'] for r in body['data']], ['pl00', 'pl01', 'pl02'], mode)
        db = self.index.db
        with history.atomic(db):
            db.execute("DELETE FROM token_registry WHERE fold_name='pepe'")
        body = self.answer('tokens_search', query={'q': 'pep'})
        self.assertEqual([r['token_id'] for r in body['data']][:6], ['pl00', 'pl01', 'pl02', 'pz00', 'pz01', 'pz02'])

    def test_a_name_or_symbol_that_draws_as_nothing_is_never_found_as_a_blank(self):
        blanks = ('ㅤ', '⠀⠀⠀', 'ᅟᅠ', 'ﾠ', '​᠎', 'ㅤ ⠀')
        for value in blanks:
            fields = tokens.registry_fields({'token_id': 't_blank', 'name': value, 'symbol': value})
            self.assertEqual((fields['fold_name'], fields['fold_symbol']), ('', ''), repr(value))
            # The stored text itself is left as the node gave it; the site decides how to show it.
            self.assertEqual(fields['symbol'], value)
        # Padding around a real symbol is not part of it, so it is compared as the plain symbol.
        self.assertEqual(tokens.registry_fields({'token_id': 't', 'symbol': 'ㅤPEPE⠀'})['fold_symbol'], 'pepe')
        self.put([('t_blank%d' % n, value, value, n) for n, value in enumerate(blanks)]
                 + [('t_pad', 'ㅤPEPE', 'Pepe⠀', 9), ('pepe1', 'PEPE', 'Pepe', 8)])
        for q in ('ㅤ', 'ㅤㅤㅤ', 'ﾠ', 'ᅠ ᅠ', '$ㅤ'):
            self.assertEqual(self.answer('tokens_search', query={'q': q})['data'], [], repr(q))
        self.assertEqual([r['token_id'] for r in self.answer('tokens_search', query={'q': 'pepe'})['data']], ['pepe1', 't_pad'])
        self.assertEqual([r['token_id'] for r in self.answer('tokens_search', query={'q': 'ㅤpepe'})['data']],
                         ['pepe1', 't_pad'])
        if tokens.has_search(self.index.db):
            # The search table stays whole with rows whose folded text is empty.
            self.index.db.execute("INSERT INTO token_search(token_search) VALUES('integrity-check')")
            self.assertEqual({r['token_id'] for r in self.answer('tokens_search', query={'q': 'epe'})['data']},
                             {'t_pad', 'pepe1'})

    def test_the_search_text_follows_the_one_shared_rule(self):
        rule = json.loads((ROOT / 'token_search.json').read_text('utf-8'))
        self.assertEqual(len(rule['vectors']), 37)
        for case in rule['vectors']:
            self.assertEqual(tokens.search_text(case['in']), case['out'], case['in'])
        for value in (None, 5, ['PEPE'], 'a' * 1025, '\U0001f600' * 513, '\ud800a', '\x1cPEPE', 'PEPE\ufeff'):
            self.assertIsNone(tokens.search_text(value), value)
        self.assertEqual(tokens.search_text(' ' * 1000 + 'PEPE' + ' ' * 20), 'PEPE')
        # U+0085 is in Unicode's white-space list, as the site trims it; U+FEFF is not.
        self.assertEqual(tokens.search_text('PEPE\x85'), 'PEPE')
        # The route searches with the text after the rule's second step.
        self.put([('another', 'QQQ', 'Moonbeam', 7), ('pepe1', 'PEPE', 'Pepe', 8)])
        with patch.object(tokens, 'search_text', wraps=tokens.search_text) as checked:
            for q, found in (('  $moon ', ['another']), ('ＰＥＰＥ', ['pepe1']), ('$ PEPE', ['pepe1'])):
                self.assertEqual([r['token_id'] for r in self.answer('tokens_search', query={'q': q})['data']], found, q)
            self.assertEqual(checked.call_count, 3)
        for q in ('́a', 'a_́', '$$PEPE', 'PEPE⃝', '---'):
            with self.assertRaises(ValueError):
                self.answer('tokens_search', query={'q': q})

    def test_search_without_the_trigram_table_finds_whole_and_starting_words(self):
        self.put([('another', 'QQQ', 'Moonbeam', 7), ('other2', 'ZZZ', 'Big moon', 8)])
        with patch.object(tokens, 'has_search', return_value=False):
            body = self.answer('tokens_search', query={'q': 'moon'})
        self.assertEqual([r['token_id'] for r in body['data']], ['another'])

    def test_same_symbol_count_stops_at_1001(self):
        self.put([('t%04d' % n, 'SAME', 'Same', n) for n in range(1100)])
        data = self.answer('token', 't0001')['data']
        self.assertEqual(data['same_symbol_count'], 1001)
        self.assertEqual(data['created_time_ms'], 1_800_000_000_001)

    def test_meta_answers_only_the_ids_asked(self):
        self.put([('a1', 'A', 'Alpha', 1), ('b1', 'B', 'Beta', 2)])
        body = self.answer('tokens_meta', query={'ids': 'b1,zz,a1'})
        self.assertEqual([r['token_id'] for r in body['data']], ['b1', 'a1'])
        self.assertEqual(set(body['data'][0]), {'token_id', 'symbol', 'name', 'decimals', 'read_at_slot'})
        for bad in ('', ','.join(['a'] * 26), 'a b', 'x' * 1025):
            with self.assertRaises(ValueError):
                self.answer('tokens_meta', query={'ids': bad})

    def test_pools_complete_only_after_a_pool_sweep_that_followed_the_newest_pool_event(self):
        self.put([('tok', 'TOK', 'Token', 1)])
        db = self.index.db

        def set_state(completed, read_at, event, building=None):
            with history.atomic(db):
                state = json.loads(self.index.meta('tokens_mirror_state'))
                state['pools_cycle_started_slot'] = completed
                state['lists']['pools']['completed_start'] = completed if building is None else building
                self.index.setmeta('tokens_mirror_state', tokens.canonical(state))
                db.execute('DELETE FROM token_pool')
                db.execute('DELETE FROM pool_replay')
                db.execute('INSERT INTO token_pool VALUES(1,?,?,?,?,?)', ('tok', 'p1', 'xrs_native', '00000000000000000010', read_at))
                db.execute("INSERT INTO pool_replay(pool_id,status,token_a,token_b,last_event_slot,pending) VALUES('p1','running','xrs_native','tok',?,0)",
                           (event,))
        set_state(None, 5, 3)
        self.assertFalse(self.answer('token', 'tok')['data']['pools_complete'])
        set_state(4, 5, 3)
        self.assertTrue(self.answer('token', 'tok')['data']['pools_complete'])
        set_state(3, 5, 3)
        self.assertFalse(self.answer('token', 'tok')['data']['pools_complete'])
        set_state(4, 3, 3)
        self.assertFalse(self.answer('token', 'tok')['data']['pools_complete'])
        # A pool sweep of a generation still being built does not count for the one served.
        set_state(None, 5, 3, building=4)
        self.assertFalse(self.answer('token', 'tok')['data']['pools_complete'])

    def test_a_page_of_500_prices_stays_far_below_the_answer_cap(self):
        db = self.index.db
        with history.atomic(db):
            db.executemany('INSERT INTO pool_event VALUES(?,?,?,?,?,?,?,?,?,?,?)', [
                ('p1', 1, n, 0, 'S' * 88, 'swap', '18446744073709551615', 'a', '18446744073709551615', '18446744073709551615', None)
                for n in range(600)])
        body = tokens.route_answer(self.index, coverage(self.index), 'pool_prices', 'p1', {}, None)
        self.assertEqual(len(body['data']), 500)
        self.assertTrue(body['truncated'])
        self.assertLess(len(history.canonical(body)), cloud.MAX_RESPONSE // 8)

    def test_search_on_a_million_tokens_stays_under_the_query_bounds(self):
        db = self.index.db
        with history.atomic(db):
            db.executemany('INSERT INTO token_registry(token_id,generation,name,symbol,created_slot,fold_symbol,fold_name,'
                           'odd_id,read_at_slot) VALUES(?,1,?,?,?,?,?,0,1)',
                           (('k%07d' % n, 'nm%d' % n, 's%d' % (n % 997), n, 's' + str(n % 997).translate(str.maketrans('015', 'ois')),
                             'nm' + str(n).translate(str.maketrans('015', 'ois'))) for n in range(1_000_000)))
            db.execute('INSERT INTO token_search(rowid,token_id,symbol,name) SELECT rowid,lower(token_id),fold_symbol,fold_name '
                       'FROM token_registry')
        with patch.object(tokens, 'QUERY_VM_STEPS', 200_000):
            started = time.monotonic()
            body = self.answer('tokens_search', query={'q': 'nm9999'})
            self.assertLess(time.monotonic() - started, 1)
            # A substring common to many names: 25 newest by rowid, no sort over all of them.
            body = self.answer('tokens_search', query={'q': '9876'})
            self.assertEqual(len(body['data']), 25)
            self.assertTrue(body['more'])
            ids = [r['token_id'] for r in body['data']]
            self.assertEqual(ids, sorted(ids, reverse=True))
            self.assertEqual(self.answer('tokens_search', query={'q': 'k0000007'})['data'][0]['token_id'], 'k0000007')
            # Tokens made after the answer's tip are left out, by the index's own order.
            newest = self.answer('tokens_newest')
            self.assertEqual([r['token_id'] for r in newest['data']], ['k0000001', 'k0000000'])
        # 30 newer symbols that start with 'nm42' do not push out the token named 'nm42'
        # (k0000042): the whole matches come first, the symbol equal before the name.
        insert = ('INSERT INTO token_registry(token_id,generation,name,symbol,created_slot,fold_symbol,fold_name,odd_id,'
                  'read_at_slot) VALUES(?,1,?,?,?,?,?,0,1)')
        with history.atomic(db):
            db.executemany(insert, [('sx%02d' % n, 'other', 'nm42x%d' % n, 2_000_000 + n, tokens.searchable('nm42x%d' % n),
                                     'other') for n in range(30)] + [('sym_nm42', 'other', 'NM42', 3, 'nm42', 'other')])
        with patch.object(tokens, 'QUERY_VM_STEPS', 200_000):
            body = self.answer('tokens_search', query={'q': 'NM42'})
        self.assertEqual([r['token_id'] for r in body['data'][:2]], ['sym_nm42', 'k0000042'])
        self.assertTrue(body['more'])
        # 2,000 more tokens named exactly 'nm42', mirrored in ID order while the newest have
        # the lowest IDs: the oldest read by walking the name index backwards, with no sort over all of them.
        with history.atomic(db):
            db.executemany(insert, [('nx%04d' % n, 'nm42', 'q', 2_002_100 - n, 'q', 'nm42') for n in range(2000)])
        plan = ' '.join(r[3] for r in db.execute(
            'EXPLAIN QUERY PLAN SELECT * FROM token_registry INDEXED BY token_registry_name_newest WHERE generation=1 AND '
            "fold_name='nm42' AND created_slot IS NOT NULL ORDER BY created_slot ASC,token_id DESC LIMIT 26"))
        self.assertNotIn('TEMP B-TREE', plan)
        plan = ' '.join(r[3] for r in db.execute(
            'EXPLAIN QUERY PLAN SELECT * FROM token_registry INDEXED BY token_registry_name_newest WHERE generation=1 AND '
            "fold_name>='nm42' AND fold_name<'nm42\U0010ffff' ORDER BY fold_name,created_slot DESC,token_id LIMIT 26"))
        self.assertNotIn('TEMP B-TREE', plan)
        with patch.object(tokens, 'QUERY_VM_STEPS', 200_000):
            body = self.answer('tokens_search', query={'q': 'NM42'})
        self.assertEqual([r['token_id'] for r in body['data']], ['sym_nm42', 'k0000042'] + ['nx%04d' % n for n in range(1999, 1976, -1)])
        self.assertTrue(body['more'])


    def cursor(self, kind, before, ident=None):
        tip = coverage(self.index)['tip']
        return tokens.encode_cursor(kind, ident, int(self.index.meta('revision') or 0), tip, before)

    def test_every_answer_has_next_and_truncated(self):
        self.put([('a1', 'A', 'Alpha', 1)])
        for kind, ident, query in (('tokens_search', None, {'q': 'alpha'}), ('tokens_meta', None, {'ids': 'a1'}),
                                   ('token', 'a1', None), ('tokens_newest', None, None)):
            body = self.answer(kind, ident, query)
            self.assertIsNone(body['next'], kind)
            self.assertIs(body['truncated'], False, kind)

    def test_rows_leave_out_receiving_wallets_while_the_wire_tables_rebuild(self):
        self.put([('a1', 'A', 'Alpha', 1)])
        with patch.object(tokens, 'wire_ready', return_value=False):
            for kind, ident, query in (('tokens_newest', None, None), ('tokens_maker', wallet(9), None),
                                       ('tokens_search', None, {'q': 'alpha'})):
                rows = self.answer(kind, ident, query)['data']
                self.assertEqual([r['token_id'] for r in rows], ['a1'], kind)
                self.assertNotIn('receivers_confirmed', rows[0], kind)
        self.assertEqual(self.answer('tokens_newest')['data'][0]['receivers_confirmed'], 0)

    def grow(self, blocks):
        for _ in range(blocks):
            self.index.block([])
        with history.atomic(self.index.db):
            tokens.update_token_wire(self.index, budget=60)

    def test_list_rows_carry_the_block_time_their_token_was_made_from_one_read_a_page(self):
        self.grow(4)
        self.assertEqual(coverage(self.index)['tip']['slot'], 5)
        self.put([('a1', 'A', 'Alpha', 2), ('b1', 'B', 'Beta', 4), ('c1', 'C', 'Gamma', 7), ('d1', 'D', 'Delta', 0),
                  ('e1', 'E', 'Epsilon', None)])
        real, reads = tokens.stamps, []

        def stamps(db, slots):
            # Block 4's time is not known.
            slots = list(slots)
            reads.append(slots)
            return {s: t for s, t in real(db, slots).items() if s != 4}
        time = lambda slot: 1_800_000_000_000 + slot
        expected = {'a1': time(2), 'b1': None, 'c1': None, 'd1': None, 'e1': None}
        with patch.object(tokens, 'stamps', stamps):
            for kind, ident, query, ids in (('tokens_newest', None, None, ['b1', 'a1', 'd1']),
                                            ('tokens_maker', wallet(9), None, ['b1', 'a1', 'd1']),
                                            ('tokens_receivers', None, None, ['a1', 'b1', 'c1', 'd1', 'e1']),
                                            ('tokens_search', None, {'q': 'Gamma'}, ['c1'])):
                reads.clear()
                rows = self.answer(kind, ident, query)['data']
                self.assertEqual([r['token_id'] for r in rows], ids, kind)
                self.assertEqual({r['token_id']: r['created_time_ms'] for r in rows}, {i: expected[i] for i in ids}, kind)
                # One lookup for the page, of the page's own slots at or below the tip only.
                self.assertEqual(len(reads), 1, kind)
                self.assertTrue(all(s is None or 0 < s <= 5 for s in reads[0]), kind)
            # The record and the names read keep their own shapes.
            self.assertEqual(self.answer('token', 'a1')['data']['created_time_ms'], time(2))
            self.assertNotIn('created_time_ms', self.answer('tokens_meta', query={'ids': 'a1'})['data'][0])
        # Once the chain has reached block 7, Gamma has its time; a page that goes on from a
        # cursor made at block 5 still gives none, as its rows are read at that tip.
        older = self.cursor('tokens_receivers', [0, 'b1'])
        self.grow(2)
        self.assertEqual(self.answer('tokens_search', query={'q': 'Gamma'})['data'][0]['created_time_ms'], time(7))
        body = tokens.route_answer(self.index, coverage(self.index), 'tokens_receivers', None, {}, older)
        self.assertEqual({r['token_id']: r['created_time_ms'] for r in body['data']}, {'c1': None, 'd1': None, 'e1': None})

    def test_the_block_time_lookup_counts_against_the_answers_one_budget(self):
        self.put([('a1', 'A', 'Alpha', 1)])
        now = [1000.0]
        readers, real_stamps = dict(tokens.ROUTE_READERS), tokens.stamps

        def slow(reader):
            def read(*args):
                now[0] += 1.5  # most of the answer's 2 s, but still inside it
                return reader(*args)
            return read

        def stamps(db, slots):
            now[0] += 1.0  # the lookup takes the answer past 2 s
            return real_stamps(db, slots)
        clock = SimpleNamespace(monotonic=lambda: now[0])
        with patch.object(tokens, 'time', clock), patch.object(tokens, 'stamps', stamps), \
                patch.dict(tokens.ROUTE_READERS, {k: slow(r) for k, r in readers.items()}):
            for kind, ident, query in (('tokens_newest', None, None), ('tokens_maker', wallet(9), None),
                                       ('tokens_receivers', None, None), ('tokens_search', None, {'q': 'alpha'})):
                with self.assertRaisesRegex(ValueError, 'time bound', msg=kind):
                    self.answer(kind, ident, query)
            # Inside the bound the answer is whole.
            with patch.object(tokens, 'QUERY_SECONDS', 3):
                self.assertEqual(self.answer('tokens_newest')['data'][0]['token_id'], 'a1')

    def test_a_token_without_a_created_slot_leaves_its_maker_records_working(self):
        self.put([('a1', 'A', 'Alpha', 1), ('nodate', 'N', 'No date', None)])
        self.assertEqual(self.answer('token', 'nodate')['data']['maker_count'], 1)
        self.assertEqual(self.answer('token', 'a1')['data']['maker_count'], 1)
        self.assertEqual([r['token_id'] for r in self.answer('tokens_maker', wallet(9))['data']], ['a1'])

    def test_pools_are_not_complete_while_a_graduation_pool_is_still_to_be_read(self):
        self.put([('lpx', 'LPX', 'Launched', 1)])
        db = self.index.db

        def set_state(finalized, queued, pool):
            with history.atomic(db):
                state = json.loads(self.index.meta('tokens_mirror_state'))
                state['pools_cycle_started_slot'] = 10
                self.index.setmeta('tokens_mirror_state', tokens.canonical(state))
                for table in ('launch', 'token_queue', 'token_pool'):
                    db.execute('DELETE FROM ' + table)
                db.execute('INSERT INTO launch(contract_id,generation,token_id,creator,finalized,dex_pool_id,read_at_slot,'
                           'created_slot) VALUES(?,1,?,?,?,?,5,1)', ('launch_x', 'lpx', wallet(8), finalized,
                                                                    'lp_lpx_xrs_pool' if finalized else None))
                for ident in queued:
                    tokens.queue(db, 'contract', ident, 5)
                if pool:
                    db.execute('INSERT INTO token_pool VALUES(1,?,?,?,?,?)', ('lpx', 'lp_lpx_xrs_pool', 'xrs_native', None, 11))
        set_state(0, ['launch_x'], False)
        self.assertFalse(self.answer('token', 'lpx')['data']['pools_complete'])
        set_state(1, ['lp_lpx_xrs_pool'], False)
        self.assertFalse(self.answer('token', 'lpx')['data']['pools_complete'])
        set_state(1, [], False)
        self.assertFalse(self.answer('token', 'lpx')['data']['pools_complete'])
        set_state(1, [], True)
        self.assertTrue(self.answer('token', 'lpx')['data']['pools_complete'])
        set_state(0, [], False)
        self.assertTrue(self.answer('token', 'lpx')['data']['pools_complete'])

    def test_the_record_of_a_token_in_a_million_pools_stays_under_the_query_bounds(self):
        self.put([('xrs_native', 'wXRS', 'Wrapped XRS', 0)])
        db = self.index.db
        with history.atomic(db):
            state = json.loads(self.index.meta('tokens_mirror_state'))
            state['pools_cycle_started_slot'] = 2_000_000
            self.index.setmeta('tokens_mirror_state', tokens.canonical(state))
            db.executemany('INSERT INTO token_pool VALUES(1,?,?,?,?,?)', (
                ('xrs_native', 'lp_%07d_xrs_pool' % n, 'lp_%07d' % n, None, 1_000_000 + n) for n in range(1_000_000)))
            db.executemany("INSERT INTO pool_replay(pool_id,status,token_a,token_b,last_event_slot,pending) "
                           "VALUES(?,'running',?,'xrs_native',?,0)",
                           (('p%07d' % n, 'lp_%07d' % n, n) for n in range(1_000_000)))
        data = self.answer('token', 'xrs_native')['data']
        self.assertEqual(len(data['pools']), 20)
        self.assertEqual(data['pools'][0]['pool_id'], 'lp_0000000_xrs_pool')
        self.assertEqual(data['pool_count'], 1001)
        self.assertTrue(data['pools_complete'])

    def test_the_tail_of_the_receiving_wallets_order_stays_under_the_query_bounds(self):
        db = self.index.db
        with history.atomic(db):
            db.executemany('INSERT INTO token_registry(token_id,generation,name,symbol,created_slot,fold_symbol,fold_name,'
                           "odd_id,read_at_slot) VALUES(?,1,'n','s',1,'s','n',0,1)",
                           (('k%07d' % n,) for n in range(1_000_000)))
            db.executemany("INSERT INTO token_activity VALUES(?,1,1,1,1,0,'0',0,'0',?,NULL)",
                           (('k%07d' % n, 1 + n % 7) for n in range(1_000_000)))
            db.executemany('INSERT INTO token_registry(token_id,generation,name,symbol,created_slot,fold_symbol,fold_name,'
                           "odd_id,read_at_slot) VALUES(?,1,'n','s',1,'s','n',0,1)",
                           (('z%02d' % n,) for n in range(30)))
        found, cursor, pages = [], self.cursor('tokens_receivers', [0, '']), 0
        while cursor:
            body = tokens.route_answer(self.index, coverage(self.index), 'tokens_receivers', None, {}, cursor)
            self.assertEqual(body['truncated'], body['next'] is not None)
            self.assertTrue(all(r['receivers_confirmed'] == 0 for r in body['data']))
            found += [r['token_id'] for r in body['data']]
            cursor, pages = body['next'], pages + 1
        self.assertEqual(found, ['z%02d' % n for n in range(30)])
        self.assertLessEqual(pages, 1_000_000 // tokens.TAIL_SCAN + 3)

    def test_the_tokens_of_a_maker_with_a_hundred_thousand_launches_stay_under_the_query_bounds(self):
        db, maker = self.index.db, wallet(8)
        with history.atomic(db):
            db.executemany('INSERT INTO token_registry(token_id,generation,name,symbol,created_slot,fold_symbol,fold_name,'
                           "odd_id,read_at_slot,mint_authority) VALUES(?,1,'n','s',?,'s','n',0,1,?)",
                           (('t%06d' % n, n % 2, 'c%06d' % n) for n in range(100_000)))
            db.executemany('INSERT INTO launch(contract_id,generation,token_id,creator,read_at_slot,created_slot) '
                           'VALUES(?,1,?,?,1,?)', (('c%06d' % n, 't%06d' % n, maker, n % 2) for n in range(100_000)))
        self.put([('t_tip', 'T', 'At the tip', 1)])
        body = self.answer('tokens_maker', maker)
        rows = [(r['created_slot'], r['token_id']) for r in body['data']]
        self.assertEqual(rows[:3], [(1, 't000001'), (1, 't000003'), (1, 't000005')])
        self.assertTrue(body['truncated'])
        self.assertEqual(self.answer('token', 't000001')['data']['maker_count'], 1001)

    def test_a_launch_keeps_its_token_created_slot(self):
        state = {'generation': 1, 'serving_generation': 1, 'registry_count': 0}
        mirror = tokens.Mirror(self.index, state, 7)
        with history.atomic(self.index.db):
            mirror.launch('launch_q', {'token_id': 'tq', 'creator': wallet(8), 'finalized': False})
            self.assertEqual(self.index.db.execute('SELECT created_slot FROM launch').fetchone()[0], None)
            mirror.token(tokens.registry_fields({'token_id': 'tq', 'name': 'Q', 'symbol': 'Q', 'created_slot': 1,
                                                 'mint_authority': 'launch_q'}))
            self.assertEqual(self.index.db.execute('SELECT created_slot FROM launch').fetchone()[0], 1)
            mirror.launch('launch_q', {'token_id': 'tq', 'creator': wallet(8), 'finalized': True})
            self.assertEqual(self.index.db.execute('SELECT created_slot FROM launch').fetchone()[0], 1)
        self.assertEqual([r['token_id'] for r in self.answer('tokens_maker', wallet(8))['data']], ['tq'])


class OpeningTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.path = Path(self.directory.name) / 'index.sqlite3'

    def tables(self):
        db = sqlite3.connect(self.path)
        try:
            return {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        finally:
            db.close()

    def test_a_host_without_fts5_trigram_opens_in_prefix_mode(self):
        with patch.object(tokens, 'SEARCH_PROBE', "CREATE VIRTUAL TABLE temp.fts_probe USING fts5(a, tokenize='nosuch')"):
            history.Index(self.path, daily=True).close()
        self.assertEqual(self.tables(), history.TABLES | history.DAILY_TABLES | history.ACCOUNT_TABLES | history.TOKEN_TABLES)
        index = history.Index(self.path)
        self.assertEqual(tokens.coverage_part(index)['search_mode'], 'prefix')
        index.close()
        # A later SQLite with the trigram tokenizer adds the table and fills it.
        history.Index(self.path, daily=True).close()
        self.assertIn('token_search', self.tables())
        self.assertIn(self.tables(), history.KNOWN_TABLES)

    def test_an_archive_without_the_queue_order_index_gets_it_on_open(self):
        history.Index(self.path, daily=True).close()
        db = sqlite3.connect(self.path)
        db.execute('DROP INDEX token_queue_order')
        db.commit()
        db.close()
        index = history.Index(self.path, daily=True)
        try:
            names = {r[0] for r in index.db.execute("SELECT name FROM sqlite_master WHERE type='index'")}
            self.assertIn('token_queue_order', names)
        finally:
            index.close()

    def test_an_archive_with_the_old_name_index_gets_the_newest_first_one_on_open(self):
        history.Index(self.path, daily=True).close()
        db = sqlite3.connect(self.path)
        db.execute('DROP INDEX token_registry_name_newest')
        db.execute('CREATE INDEX token_registry_name ON token_registry(generation,fold_name)')
        db.execute("INSERT INTO token_registry(token_id,generation,name,symbol,created_slot,fold_symbol,fold_name,odd_id,"
                   "read_at_slot) VALUES('old',1,'Pepe','A',1,'a','pepe',0,1),('new',1,'Pepe','B',2,'b','pepe',0,1)")
        db.commit()
        db.close()
        index = history.Index(self.path, daily=True)
        try:
            names = {r[0] for r in index.db.execute("SELECT name FROM sqlite_master WHERE type='index'")}
            self.assertIn('token_registry_name_newest', names)
            self.assertNotIn('token_registry_name', names)
            rows, (more, _same) = tokens.read_search(index.db, 1, False, None, {'q': 'pepe'}, None, None, 25)
            self.assertEqual([r['token_id'] for r in rows], ['old', 'new'])
            self.assertFalse(more)
        finally:
            index.close()

    def test_the_table_check_accepts_both_token_sets_and_nothing_else(self):
        history.Index(self.path, daily=True).close()
        self.assertEqual(self.tables(), history.KNOWN_TABLES[-1])
        db = sqlite3.connect(self.path)
        db.execute('DROP TABLE token_search')
        db.commit()
        db.close()
        self.assertEqual(self.tables(), history.KNOWN_TABLES[-2])
        history.Index(self.path).close()
        db = sqlite3.connect(self.path)
        db.execute('DROP TABLE token_queue')
        db.commit()
        db.close()
        with self.assertRaisesRegex(ValueError, 'unrelated index database'):
            history.Index(self.path)

    def test_an_archive_with_the_earlier_token_tables_opens_and_gains_the_new_ones(self):
        history.Index(self.path, daily=True).close()
        db = sqlite3.connect(self.path)
        for name in set(tokens.TOKEN_TABLES) - set(tokens.EARLIER_TOKEN_TABLES):
            db.execute('DROP TABLE %s' % name)
        db.commit()
        db.close()
        self.assertEqual(self.tables() - history.SEARCH_TABLES,
                         history.TABLES | history.DAILY_TABLES | history.ACCOUNT_TABLES | history.EARLIER_TOKEN_TABLES)
        history.Index(self.path, daily=True).close()
        self.assertEqual(self.tables(), history.KNOWN_TABLES[-1])

    def test_going_back_leaves_a_set_the_earlier_code_knows(self):
        history.Index(self.path, daily=True).close()
        db = sqlite3.connect(self.path)
        db.executescript(tokens.GOING_BACK)
        db.close()
        self.assertEqual(self.tables(), history.TABLES | history.DAILY_TABLES | history.ACCOUNT_TABLES)
        self.assertIn(self.tables(), history.KNOWN_TABLES[:3])
        history.Index(self.path).close()
        operations = (ROOT / 'CLOUD-OPERATIONS.txt').read_text()
        self.assertIn(tokens.GOING_BACK, operations)

    def test_fold_gives_every_shared_vector(self):
        rules = json.loads((ROOT / 'token_fold.json').read_text())
        for vector in rules['vectors']:
            self.assertEqual(tokens.fold(vector['in']), vector['out'], vector['in'])
        for value in (None, 5, ['x'], {'a': 1}):
            self.assertEqual(tokens.fold(value), '')


class SupplyRereadTests(TokenService):
    """A confirmed issue or burn reads its token again, whatever the age of the mirrored copy."""

    def exact_reads(self, token_id):
        return [c for c in self.node.calls if c.startswith('/v2/tokens?limit=1&after=' + token_id[:-1])]

    def test_an_issue_after_the_copy_queues_a_supply_read_and_the_next_refresh_makes_it(self):
        self.assertEqual(self.query("SELECT max(read_at_slot) FROM token_registry WHERE token_id='tok_a'"), [(8,)])
        self.node.tokens['tok_a']['current_supply'] = 1_001_000
        self.node.calls.clear()
        self.grow(range(9, 11), {10: [tx(80, 10, mint('tok_a', wallet(11), 1_000_000))]})
        # Two blocks after the copy, far inside the hourly re-read: queued for its supply.
        self.assertEqual(self.query('SELECT kind,id FROM token_queue'), [('supply', 'tok_a')])
        self.assertFalse(self.exact_reads('tok_a'))
        self.service.refresh()
        self.assertEqual(len(self.exact_reads('tok_a')), 1)
        self.assertFalse(self.query("SELECT 1 FROM token_queue WHERE id='tok_a'"))
        self.assertEqual(self.get('/history/token/tok_a')['data']['current_supply'], '1001000')

    def test_a_burn_queues_a_supply_read_and_a_send_does_not(self):
        self.grow(range(9, 11), {9: [tx(81, 11, send('tok_a', wallet(11), wallet(13), 1))],
                                 10: [tx(82, 12, burn('tok_b', wallet(12), 1))]})
        self.assertEqual(self.query('SELECT kind,id FROM token_queue'), [('supply', 'tok_b')])

    def test_an_issue_whose_outcome_turns_confirmed_later_queues_a_supply_read(self):
        late = tx(88, 10, mint('tok_a', wallet(11), 5))
        self.outcomes[signature_of(late)] = None
        self.grow(range(9, 11), {10: [late]})
        self.settle(1)
        self.assertEqual(self.query("SELECT outcome FROM token_move WHERE signature=?", (signature_of(late),)), [('unknown',)])
        self.assertFalse(self.query('SELECT 1 FROM token_queue'))
        # The list sweep has read the copy again since; make it one read before the issue.
        db = sqlite3.connect(self.fixture.index_path)
        with db:
            db.execute("UPDATE token_registry SET read_at_slot=9 WHERE token_id='tok_a'")
        db.close()
        del self.outcomes[signature_of(late)]
        for _ in range(3):
            if self.query("SELECT outcome FROM token_move WHERE signature=?", (signature_of(late),)) == [('confirmed',)]:
                break
            self.service.refresh()
        self.assertEqual(self.query("SELECT outcome FROM token_move WHERE signature=?", (signature_of(late),)), [('confirmed',)])
        self.assertEqual(self.query('SELECT kind,id FROM token_queue'), [('supply', 'tok_a')])

    def test_a_failed_issue_queues_nothing(self):
        failed = tx(83, 10, mint('tok_a', wallet(11), 5))
        self.outcomes[signature_of(failed)] = [False]
        self.grow(range(9, 11), {10: [failed]})
        self.settle(1)
        self.assertFalse(self.query('SELECT 1 FROM token_queue'))


class WrapTests(TokenService):
    """Wrapping XRS issues wXRS to the signer; unwrapping burns it from the signer."""

    def test_wraps_and_unwraps_are_counted_as_issues_and_burns_of_wxrs(self):
        failed = tx(86, 15, wrap(9))
        self.outcomes[signature_of(failed)] = [False]
        self.grow(range(9, 12), {9: [tx(84, 14, wrap(500))], 10: [tx(85, 14, wrap(200, unwrap=True))], 11: [failed]})
        self.settle()
        self.assertEqual(self.query("SELECT slot,kind,from_addr,to_addr,amount_raw,outcome FROM token_move "
                                    "WHERE token_id='xrs_native' ORDER BY slot"),
                         [(9, 'mint', None, wallet(14), '500', 'confirmed'), (10, 'burn', wallet(14), None, '200', 'confirmed'),
                          (11, 'mint', None, wallet(15), '9', 'failed')])
        self.assertEqual(self.query("SELECT mints_confirmed,mint_sum_raw,burns_confirmed,burn_sum_raw,receivers_confirmed "
                                    "FROM token_activity WHERE token_id='xrs_native'"), [(1, '500', 1, '200', 1)])
        self.assertEqual(self.query("SELECT address,received_moves,moves FROM address_token WHERE token_id='xrs_native'"),
                         [(wallet(14), 1, 2)])
        self.assertEqual(kept(self.fixture.index_path), oracle(self.fixture.index_path))
        moves = self.get('/history/token/xrs_native/moves')['data']
        self.assertEqual([(m['kind'], m['amount_raw']) for m in moves], [('mint', '9'), ('burn', '200'), ('mint', '500')])

    def test_a_wrap_reads_wxrs_again_for_its_new_supply(self):
        self.grow(range(9, 10), {9: [tx(87, 14, wrap(500))]})
        self.assertEqual(self.query('SELECT kind,id FROM token_queue'), [('supply', 'xrs_native')])

    def test_the_mainnet_wraps_less_the_unwraps_give_the_supply_the_node_reports(self):
        # Every wrap_xrs and unwrap_xrs on Mainnet up to block 215,256, all confirmed, against
        # wXRS's current_supply on the node at that time.
        wraps = [709_700_000_000, 33_383_761_746, 702_542_079_735, 1_053_813_119_603, 10_000_000]
        unwraps = [33_383_761_746, 9_905_883]
        txs = {9 + n: [tx(90 + n, 14, wrap(value))] for n, value in enumerate(wraps)}
        txs.update({14 + n: [tx(95 + n, 14, wrap(value, unwrap=True))] for n, value in enumerate(unwraps)})
        self.grow(range(9, 16), txs)
        self.settle()
        row = self.query("SELECT mint_sum_raw,burn_sum_raw FROM token_activity WHERE token_id='xrs_native'")[0]
        self.assertEqual(int(row[0]) - int(row[1]), 2_466_055_293_455)


class CursorSnapshotTests(TokenService):
    def test_a_later_page_keeps_its_cursors_tip_while_rows_carry_the_current_read(self):
        for n in range(30):
            self.node.token('c%02d' % n, 'C', 'Cursor %d' % n)
        self.settle(2)
        first = self.get('/history/tokens/newest')
        self.assertEqual(first['snapshot_tip']['slot'], 8)
        self.grow(range(9, 13))
        self.settle(2)
        later = self.get('/history/tokens/newest?cursor=' + first['next'])
        # The page answers as of the cursor's tip; the mirror's rows were read since.
        self.assertEqual(later['snapshot_tip'], first['snapshot_tip'])
        self.assertEqual({row['read_at_slot'] for row in later['data']}, {12})


class CoverageTests(TokenService):
    def test_coverage_carries_token_status_words_and_slots_only(self):
        body = self.get('/history/coverage')
        part = body['coverage']['tokens']
        self.assertEqual(set(part), {'wire', 'mirror', 'search_mode', 'anchors'})
        self.assertEqual(part['anchors'], {'status': 'ready', 'bound': 0, 'derived': 0, 'confirmed': 0, 'unprovable': 0,
                                           'h1_differs': 0, 'disagreements': 0, 'diverged': 0, 'lost': 0})
        self.assertEqual(part['wire'], {'status': 'ready', 'through_slot': 8, 'tip_slot': 8, 'routes': 2})
        self.assertEqual(part['mirror']['status'], 'ready')
        self.assertEqual(part['search_mode'], 'trigram')

    def test_running_counts_give_the_same_coverage_as_counting_everything(self):
        self.grow(range(9, 12), {10: [tx(80, 14, mint('tok_a', wallet(20), 1))]})
        self.grow(range(10, 12), keep=9, branch=13)
        index = history.Index(self.fixture.index_path)
        try:
            running = index.coverage()
            self.assertIsNotNone(history.running_counts(index.db))
            with patch.object(history, 'running_counts', return_value=None):
                counted = index.coverage()
            self.assertEqual(running, counted)
            self.assertEqual(cloud.account_counts(index.db, 9),
                             (index.db.execute('SELECT count(*) FROM blocks WHERE slot<=9').fetchone()[0],
                              index.db.execute('SELECT count(*) FROM transactions t JOIN addresses a USING(signature) '
                                               'WHERE t.slot<=9').fetchone()[0]))
        finally:
            index.close()

    def test_the_search_route_trims_the_text_as_the_shared_rule_says(self):
        self.assertEqual([r['token_id'] for r in self.get('/history/tokens/search?q=%20%20%24TKA%20')['data']], ['tok_a'])
        self.assertEqual([r['token_id'] for r in self.get('/history/tokens/search?q=%24+TKA')['data']], ['tok_a'])
        for q in ('%CC%81a', 'a_%CC%81', 'TKA%E2%83%9D', '%24%24TKA'):
            self.assertNotEqual(self.service.dispatch('/history/tokens/search?q=' + q)[0], 200, q)

    def test_token_routes_answer_through_their_own_paths_only(self):
        self.assertEqual(self.get('/history/token/tok_a')['data']['symbol'], 'TKA')
        self.assertEqual(self.service.dispatch('/history/token/nothing')[0], 404)
        for path in ('/history/tokens/search', '/history/tokens/search?q=a&cursor=x', '/history/token/tok_a?cursor=x',
                     '/history/tokens/meta?ids=a&q=b', '/history/tokens', '/history/token/a%20b', '/history/tokens/newest?q=a',
                     '/history/address/notanaddress/tokens'):
            self.assertEqual(self.service.dispatch(path)[0], 503, path)
        self.assertEqual(self.service.dispatch('/history/tokens/newest', 'POST')[0], 405)
        receivers = self.pages('/history/tokens/receivers')
        self.assertEqual([r['token_id'] for r in receivers][:2], ['tok_a', 'tok_b'])
        self.assertEqual(receivers[0]['receivers_confirmed'], 3)
        newest = self.get('/history/tokens/newest')
        self.assertEqual(newest['counted_through_slot'], 8)
        tip = self.get('/history/coverage')['coverage']['tip']
        cursor_of_other = base64.urlsafe_b64encode(history.canonical({
            'kind': 'blocks', 'address': None, 'revision': 0, 'tip_slot': tip['slot'], 'tip_hash': tip['hash'],
            'before': 5}).encode()).decode().rstrip('=')
        self.assertEqual(self.service.dispatch('/history/token/tok_a/moves?cursor=' + cursor_of_other)[0], 400)
        token = self.get('/history/token/tok_a')['data']
        self.assertEqual([p['pool_id'] for p in token['pools']], ['pool_ab'])
        self.assertEqual(token['activity']['mint_sum_raw'], '1000')


LAUNCH_POOL = 'lp_lp1_xrs_pool'
BUY = tx(200, 16, call('lp1', 'buy', {'amount': 5}))
SWAP_B = tx(201, 16, call(LAUNCH_POOL, 'swap_b_to_a', {'amount': 50, 'min_output': 0}))
SWAP_A = tx(202, 17, call(LAUNCH_POOL, 'swap_a_to_b', {'amount': 9, 'min_output': 0}))
ADDED = tx(203, 17, call(LAUNCH_POOL, 'add_liquidity', {'amount_a': 1, 'amount_b': 1, 'min_amount_a': 1, 'min_amount_b': 1}))
NO_DEPLOY = {'status': 'stopped', 'through_slot': None, 'waiting_signature': None, 'stopped_reason': 'no_deploy', 'start': None,
             'waiting_for': None}


class GraduationPoolTests(TokenService):
    """A pool a launch makes when it finishes: no contract_deploy, then trades."""
    first = {**FIRST, 7: [BUY, SWAP_B, SWAP_A, ADDED]}

    def calls(self, pool=LAUNCH_POOL):
        return self.query('SELECT slot,method,outcome FROM pool_call WHERE pool_id=? ORDER BY slot,position,ix', (pool,))

    @unstarted
    def test_a_graduation_pool_keeps_every_call_is_not_replayed_and_counts_its_confirmed_swaps(self):
        self.outcomes[signature_of(SWAP_A)] = [False]
        self.fixture.start()
        self.settle()
        self.assertEqual(self.calls(), [(7, 'swap_b_to_a', 'confirmed'), (7, 'swap_a_to_b', 'failed'), (7, 'add_liquidity', 'confirmed')])
        # The launch contract's own call is no pool's.
        self.assertFalse(self.calls('lp1'))
        self.assertFalse(self.query('SELECT 1 FROM pool_event WHERE pool_id=?', (LAUNCH_POOL,)))
        prices = self.get('/history/pool/%s/prices' % LAUNCH_POOL)
        self.assertEqual((prices['data'], prices['replay'], prices['complete_through_slot']), ([], NO_DEPLOY, None))
        self.assertEqual(prices['recent'], {'since_slot': 1, 'through_slot': 8, 'through_ms': 1968000, 'swaps': 1, 'unknown': 0,
                                            'open': None})
        trades = self.get('/history/pool/%s/trades' % LAUNCH_POOL)
        self.assertEqual((trades['data'], trades['replay'], trades['complete_through_slot']), ([], NO_DEPLOY, None))
        self.assertNotIn('recent', trades)
        # A deployed pool is replayed as before.
        self.assertEqual(self.get('/history/pool/pool_ab/prices')['replay']['status'], 'running')

    def test_a_swap_method_call_to_a_contract_that_is_no_pool_only_adds_a_stopped_row(self):
        before = self.query('SELECT pool_id,status FROM pool_replay ORDER BY pool_id')
        self.grow(range(9, 10), {9: [tx(204, 18, call('tok_b', 'swap_a_to_b', {'amount': 3, 'min_output': 0}))]})
        self.settle()
        after = self.query('SELECT pool_id,status,stopped_reason FROM pool_replay ORDER BY pool_id')
        self.assertEqual([r for r in after if r[0] == 'tok_b'], [('tok_b', 'stopped', 'no_deploy')])
        self.assertEqual([r[:2] for r in after if r[0] != 'tok_b'], before)
        self.assertFalse(self.query("SELECT 1 FROM pool_event WHERE pool_id='tok_b'"))
        self.assertEqual(kept(self.fixture.index_path), oracle(self.fixture.index_path))

    def test_a_reorganisation_of_a_graduation_pool_keeps_it_not_replayed(self):
        self.grow(range(9, 11), {10: [tx(205, 16, call(LAUNCH_POOL, 'swap_b_to_a', {'amount': 4, 'min_output': 0}))]})
        self.settle()
        self.assertEqual(self.get('/history/pool/%s/prices' % LAUNCH_POOL)['recent']['swaps'], 3)
        self.grow(range(10, 13), {11: [tx(206, 16, call(LAUNCH_POOL, 'swap_a_to_b', {'amount': 2, 'min_output': 0})),
                                       tx(207, 16, call(LAUNCH_POOL, 'remove_liquidity', {'shares': 1}))]}, keep=9, branch=14)
        self.settle()
        self.assertEqual([c[:2] for c in self.calls()][-2:], [(11, 'swap_a_to_b'), (11, 'remove_liquidity')])
        self.assertNotIn(10, [c[0] for c in self.calls()])
        prices = self.get('/history/pool/%s/prices' % LAUNCH_POOL)
        self.assertEqual((prices['replay'], prices['data'], prices['recent']['swaps']), (NO_DEPLOY, [], 3))

    def test_a_deploy_after_calls_to_its_id_starts_the_replay_from_the_start(self):
        early = tx(208, 18, call('pool_late', 'swap_a_to_b', {'amount': 5, 'min_output': 0}))
        self.outcomes[signature_of(early)] = [False]
        late = {'token_a': 'xrs_native', 'token_b': 'tok_b', 'amount_a': 1000, 'amount_b': 1000, 'fee_bps': 0}
        self.grow(range(9, 10), {9: [early]})
        self.settle()
        self.assertEqual(self.get('/history/pool/pool_late/prices')['replay'], NO_DEPLOY)
        self.grow(range(10, 12), {10: [tx(209, 18, deploy('pool_late', late))],
                                  11: [tx(210, 18, call('pool_late', 'swap_a_to_b', {'amount': 10, 'min_output': 0}))]})
        self.settle()
        body = self.get('/history/pool/pool_late/prices')
        self.assertEqual([(r['slot'], r['kind']) for r in body['data']], [(11, 'swap'), (10, 'pool_created')])
        self.assertEqual((body['replay']['status'], body['complete_through_slot']), ('running', 11))

    def test_a_failed_deploy_to_a_launch_pool_keeps_it_not_replayed(self):
        params = {'token_a': 'xrs_native', 'token_b': 'tok_b', 'amount_a': 1000, 'amount_b': 1000, 'fee_bps': 0}
        failed, waiting = tx(213, 18, deploy(LAUNCH_POOL, params)), tx(214, 18, deploy(LAUNCH_POOL, params))
        self.outcomes[signature_of(failed)] = [False]
        self.grow(range(9, 11), {10: [failed]})
        self.settle()
        self.assertEqual(self.calls()[-1], (10, '__deploy__', 'failed'))
        prices = self.get('/history/pool/%s/prices' % LAUNCH_POOL)
        self.assertEqual((prices['replay'], prices['data'], prices['recent']['swaps']), (NO_DEPLOY, [], 2))
        # A reorganisation that keeps the failed deploy leaves the pool as it was.
        self.grow(range(10, 13), {11: [failed]}, keep=9, branch=15)
        self.settle()
        self.assertEqual(self.get('/history/pool/%s/prices' % LAUNCH_POOL)['replay'], NO_DEPLOY)
        # A deploy whose outcome is not known yet counts until the node says it failed.
        self.outcomes[signature_of(waiting)] = None
        self.grow(range(13, 14), {13: [waiting]})
        self.settle()
        self.assertEqual(self.get('/history/pool/%s/prices' % LAUNCH_POOL)['replay']['stopped_reason'], 'not_created')
        self.outcomes[signature_of(waiting)] = [False]
        for _ in range(3):
            if self.calls()[-1] == (13, '__deploy__', 'failed'):
                break
            self.service.refresh()
        self.settle()
        self.assertEqual(self.calls()[-1], (13, '__deploy__', 'failed'))
        self.assertEqual(self.get('/history/pool/%s/prices' % LAUNCH_POOL)['replay'], NO_DEPLOY)
        self.assertEqual(kept(self.fixture.index_path), oracle(self.fixture.index_path))

    def test_the_launch_day_routes_answer_through_the_real_server_as_dispatch_does(self):
        # The archive's own HTTP server on a socket, as the Function reaches it: the graduation
        # pool's prices and trades, the symbol list and its cursor, and coverage routes 2.
        self.grow(range(9, 11), {10: [tx(215, 16, call(LAUNCH_POOL, 'swap_b_to_a', {'amount': 4, 'min_output': 0}))]})
        self.settle()
        server = cloud.make_server(self.service, ('127.0.0.1', 0))
        thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.05}, daemon=True)
        thread.start()

        def stop():
            server.shutdown()
            server.server_close()
            thread.join(5)
        self.addCleanup(stop)

        def fetch(path):
            connection = http.client.HTTPConnection('127.0.0.1', server.server_address[1], timeout=10)
            try:
                connection.request('GET', path)
                response = connection.getresponse()
                return response.status, response.getheader('Content-Type'), json.loads(response.read())
            finally:
                connection.close()
        coverage_status, kind, body = fetch('/history/coverage')
        self.assertEqual((coverage_status, kind), (200, 'application/json'))
        self.assertEqual(body['coverage']['tokens']['wire']['routes'], 2)
        prices = fetch('/history/pool/%s/prices' % LAUNCH_POOL)
        self.assertEqual(prices[0], 200)
        self.assertEqual((prices[2]['replay'], prices[2]['data'], prices[2]['complete_through_slot'], prices[2]['recent']['swaps']),
                         (NO_DEPLOY, [], None, 3))
        trades = fetch('/history/pool/%s/trades' % LAUNCH_POOL)
        self.assertEqual((trades[0], trades[2]['replay'], trades[2]['data']), (200, NO_DEPLOY, []))
        self.assertNotIn('recent', trades[2])
        deployed = fetch('/history/pool/pool_ab/trades')
        self.assertEqual(deployed[2], self.get('/history/pool/pool_ab/trades'))
        self.assertTrue(deployed[2]['data'])
        symbol = fetch('/history/tokens/symbol?q=%24%20tka')
        self.assertEqual((symbol[0], [r['token_id'] for r in symbol[2]['data']], symbol[2]['total']), (200, ['tok_a'], 1))
        self.assertEqual(fetch('/history/tokens/symbol?q=%E3%85%A4')[2]['data'], [])
        for path in ('/history/tokens/symbol', '/history/tokens/symbol?q=%3Cb%3E', '/history/pool/%s/trades?q=1' % LAUNCH_POOL):
            # A bad query is answered as dispatch answers it (503, as every token route's).
            self.assertEqual(fetch(path)[0], self.service.dispatch(path)[0], path)
            self.assertEqual(fetch(path)[0], 503, path)

    @unstarted
    def test_calls_to_the_pool_a_mirrored_launch_names_are_kept_whatever_their_method(self):
        self.node.contracts['lp1'] = {'contract_id': 'lp1', 'type': 'Launchpad', 'created_slot': 1, 'is_active': True,
                                      'owner': wallet(40), 'state': {'Launchpad': {
                                          'creator': wallet(40), 'token_id': 'lp_lp1', 'finalized': True,
                                          'dex_pool_id': 'lp_other_pool'}}}
        self.node.token('lp_lp1', 'LP', 'Launch one', created=1, authority='lp1')
        self.fixture.start()
        self.settle()
        self.assertEqual(self.query("SELECT dex_pool_id,owner FROM launch WHERE contract_id='lp1'"), [('lp_other_pool', wallet(40))])
        self.grow(range(9, 10), {9: [tx(211, 16, call('lp_other_pool', 'collect_fees', {})),
                                     tx(212, 16, call('some_contract', 'collect_fees', {}))]})
        self.assertEqual(self.calls('lp_other_pool'), [(9, 'collect_fees', 'confirmed')])
        self.assertFalse(self.calls('some_contract'))


class LastConfirmedTests(TokenService):
    def activity(self, token_id='tok_a'):
        return self.get('/history/token/' + token_id)['data']['activity']

    def test_the_last_confirmed_move_skips_failed_and_unknown_ones_and_follows_a_reorganisation(self):
        first = self.activity()
        self.assertEqual((first['last_confirmed_slot'], first['last_confirmed_time_ms'], first['last_confirmed_signature']),
                         (8, 1968000, signature_of(FIRST[8][0])))
        failed = tx(220, 11, send('tok_a', wallet(11), wallet(13), 1))
        waiting = tx(221, 11, send('tok_a', wallet(11), wallet(13), 2))
        self.outcomes[signature_of(failed)] = [False]
        self.outcomes[signature_of(waiting)] = None
        self.grow(range(9, 12), {9: [failed], 10: [waiting]})
        self.settle()
        now = self.activity()
        self.assertEqual((now['last_slot'], now['last_confirmed_slot']), (10, 8))
        self.assertEqual(kept(self.fixture.index_path), oracle(self.fixture.index_path))
        # The send whose outcome was not known goes through.
        del self.outcomes[signature_of(waiting)]
        self.settle()
        now = self.activity()
        self.assertEqual((now['last_confirmed_slot'], now['last_confirmed_signature']), (10, signature_of(waiting)))
        # A reorganisation that replaces block 10 lowers it again.
        self.grow(range(10, 12), keep=9, branch=15)
        self.settle()
        self.assertEqual(self.activity()['last_confirmed_slot'], 8)
        self.assertEqual(kept(self.fixture.index_path), oracle(self.fixture.index_path))
        # A token with no confirmed move has none of the three.
        stuck = tx(222, 11, mint('tok_f', wallet(11), 3))
        self.outcomes[signature_of(stuck)] = None
        self.grow(range(12, 13), {12: [stuck]})
        self.node.token('tok_f', 'TKF', 'Token F')
        self.settle()
        self.assertEqual({k: v for k, v in self.activity('tok_f').items() if k.startswith('last_confirmed')},
                         {'last_confirmed_slot': None, 'last_confirmed_time_ms': None, 'last_confirmed_signature': None})


class LastConfirmedRecountTests(unittest.TestCase):
    def test_failed_moves_taken_back_cost_no_recount_and_a_confirmed_one_does(self):
        with Synthetic() as index:
            db = index.db

            def move(slot, outcome):
                return {'token_id': 'tok', 'kind': 'send', 'slot': slot, 'position': 0, 'ix': 0, 'signature': 's%d' % slot,
                        'from_addr': wallet(1), 'to_addr': wallet(2), 'amount_raw': '1', 'outcome': outcome}

            def put(rows):
                db.executemany('INSERT INTO token_move VALUES(?,?,?,?,?,?,?,?,?,?)', [
                    (m['token_id'], m['slot'], 0, 0, m['signature'], 'send', m['from_addr'], m['to_addr'], '1', m['outcome']) for m in rows])
            activity, statements = tokens.Activity(db), []
            with history.atomic(db):
                confirmed = move(5, 'confirmed')
                put([confirmed])
                activity.apply(1, confirmed, 'confirmed')
                activity.write()
                failed = [move(6 + n, 'failed') for n in range(2000)]
                put(failed)
                for m in failed:
                    activity.apply(1, m, 'failed')
                activity.write()
                db.set_trace_callback(statements.append)
                db.execute('DELETE FROM token_move WHERE slot>5')
                for m in failed:
                    activity.apply(-1, m, 'failed')
                activity.write()
                db.set_trace_callback(None)
                self.assertEqual(db.execute('SELECT last_slot,last_confirmed_slot FROM token_activity').fetchone()[:], (5, 5))
                self.assertFalse([s for s in statements if "outcome='confirmed' ORDER BY slot DESC" in s])
                # Taking back the confirmed move itself does look for the one before it.
                older = move(3, 'confirmed')
                put([older])
                activity.apply(1, older, 'confirmed')
                activity.write()
                db.set_trace_callback(statements.append)
                db.execute('DELETE FROM token_move WHERE slot=5')
                activity.apply(-1, confirmed, 'confirmed')
                activity.write()
                db.set_trace_callback(None)
                self.assertTrue([s for s in statements if "outcome='confirmed' ORDER BY slot DESC" in s])
                self.assertEqual(db.execute('SELECT last_confirmed_slot FROM token_activity').fetchone()[0], 3)


class PoolHistoryTests(TokenService):
    """The trades route and how far a pool's history is complete, over pool_ab."""

    def test_trades_list_each_change_with_what_went_in_and_out(self):
        self.grow(range(9, 11), {9: [tx(230, 13, call('pool_ab', 'add_liquidity', {'amount_a': 2000, 'amount_b': 1, 'min_amount_a': 2000,
                                                                                 'min_amount_b': 1}))],
                                 10: [tx(231, 14, call('pool_ab', 'swap_b_to_a', {'amount': 7, 'min_output': 0}))]})
        self.settle()
        body = self.get('/history/pool/pool_ab/trades')
        self.assertNotIn('recent', body)
        self.assertEqual((body['replay']['status'], body['complete_through_slot'], body['next']), ('running', 10, None))
        rows = body['data']
        self.assertEqual(set(rows[0]), {'signature', 'slot', 'position', 'ix', 'kind', 'side', 'in_a', 'in_b', 'out_a', 'out_b',
                                        'reserve_a', 'reserve_b', 'signer', 'block_time_ms'})
        shape = [(r['slot'], r['kind'], r['side'], r['in_a'], r['in_b'], r['out_a'], r['out_b'], r['signer']) for r in rows]
        a_before = 1_003_000
        out_a = a_before - int(rows[0]['reserve_a'])
        self.assertEqual(shape, [(10, 'swap', 'b', None, '7', str(out_a), None, wallet(14)),
                                 (9, 'liquidity_added', None, '2000', '1', None, None, wallet(13)),
                                 # The swap of 1,000 paid out nothing: 0, not a missing figure.
                                 (5, 'swap', 'a', '1000', None, None, '0', wallet(13)),
                                 (4, 'pool_created', None, '1000000', '500', None, None, wallet(10))])
        self.assertEqual(out_a, tokens.swap_output(501, a_before, 7, 30))
        self.assertEqual(rows[-1]['block_time_ms'], 1964000)

    def test_a_trades_cursor_expires_with_a_reorganisation(self):
        with patch.object(tokens, 'TRADES_PAGE', 1):
            first = self.get('/history/pool/pool_ab/trades')
            self.assertEqual(len(first['data']), 1)
            second = self.get('/history/pool/pool_ab/trades?cursor=' + first['next'])
            self.assertEqual([r['kind'] for r in second['data']], ['pool_created'])
            self.assertEqual(second['data'][0]['in_a'], '1000000')
            self.grow(range(8, 10), keep=7, branch=16)
            self.assertEqual(self.service.dispatch('/history/pool/pool_ab/trades?cursor=' + first['next'])[0], 410)

    def test_the_history_is_complete_to_the_tip_or_to_the_block_before_a_call_not_replayed(self):
        self.assertEqual(self.get('/history/pool/pool_ab/prices')['complete_through_slot'], 8)
        waiting = tx(232, 13, call('pool_ab', 'swap_a_to_b', {'amount': 5, 'min_output': 0}))
        self.outcomes[signature_of(waiting)] = None
        self.grow(range(9, 12), {10: [waiting], 11: [tx(233, 13, call('pool_ab', 'swap_b_to_a', {'amount': 3, 'min_output': 0}))]})
        self.settle()
        prices, trades = self.get('/history/pool/pool_ab/prices'), self.get('/history/pool/pool_ab/trades')
        self.assertEqual(prices['replay']['status'], 'waiting')
        self.assertEqual((prices['complete_through_slot'], trades['complete_through_slot']), (9, 9))
        self.assertEqual(prices['recent']['unknown'], 1)
        del self.outcomes[signature_of(waiting)]
        self.settle()
        self.assertEqual(self.get('/history/pool/pool_ab/prices')['complete_through_slot'], 11)
        self.grow(range(12, 13), {12: [tx(234, 13, call('pool_ab', 'remove_liquidity', {'shares': 1}))]})
        self.settle()
        stopped = self.get('/history/pool/pool_ab/prices')
        self.assertEqual((stopped['replay']['status'], stopped['complete_through_slot']), ('stopped', None))
        # Only the first page carries the last 24 hours.
        with patch.object(tokens, 'PRICES_PAGE', 1):
            first = self.get('/history/pool/pool_ab/prices')
            self.assertIn('recent', first)
            self.assertNotIn('recent', self.get('/history/pool/pool_ab/prices?cursor=' + first['next']))

    def test_the_symbol_list_pages_oldest_first_and_its_cursor_expires(self):
        for n in range(30):
            self.node.token('sym%02d' % n, 'SYM', 'Symbol %d' % n, created=1 + n % 7)
        self.settle(2)
        with patch.object(tokens, 'PAGE', 20):
            first = self.get('/history/tokens/symbol?q=%24sym')
            second = self.get('/history/tokens/symbol?q=SYM&cursor=' + first['next'])
        rows = first['data'] + second['data']
        self.assertEqual((first['total'], len(first['data']), len(second['data']), second['next']), (30, 20, 10, None))
        self.assertEqual([r['token_id'] for r in rows],
                         [r[1] for r in sorted(((1 + n % 7, 'sym%02d' % n) for n in range(30)), key=lambda x: (x[0], [-ord(c) for c in x[1]]))])
        self.assertTrue(all('launch_creator' in r and r['launch_creator'] is None for r in rows))
        # A cursor is bound to its symbol, and expires with a reorganisation.
        self.assertEqual(self.service.dispatch('/history/tokens/symbol?q=TKA&cursor=' + first['next'])[0], 400)
        for path in ('/history/tokens/symbol', '/history/tokens/symbol?q=%3Cb%3E', '/history/tokens/symbol?q=SYM&ids=a'):
            self.assertEqual(self.service.dispatch(path)[0], 503, path)
        self.grow(range(8, 10), keep=7, branch=17)
        self.assertEqual(self.service.dispatch('/history/tokens/symbol?q=SYM&cursor=' + first['next'])[0], 410)


class OlderReleaseTests(TokenService):
    def test_a_version_2_wire_and_a_version_1_mirror_open_gain_the_new_columns_and_are_built_again(self):
        self.node.contracts['lp1'] = {'contract_id': 'lp1', 'type': 'Launchpad', 'created_slot': 1, 'is_active': True,
                                      'owner': wallet(40), 'state': {'Launchpad': {'creator': wallet(40), 'token_id': 'lp_lp1',
                                                                                    'finalized': False, 'dex_pool_id': None}}}
        self.node.token('lp_lp1', 'LP', 'Launch one', created=1, authority='lp1')
        self.settle()
        db = sqlite3.connect(self.fixture.index_path)
        with db:
            db.execute('DROP INDEX pool_call_swap')
            db.execute('DROP INDEX launch_pool')
            db.execute('ALTER TABLE token_activity DROP COLUMN last_confirmed_slot')
            db.execute('ALTER TABLE launch DROP COLUMN owner')
            for key, version in (('tokens_wire_state', 2), ('tokens_mirror_state', 1)):
                state = json.loads(db.execute('SELECT value FROM metadata WHERE key=?', (key,)).fetchone()[0])
                db.execute('UPDATE metadata SET value=? WHERE key=?', (history.canonical({**state, 'version': version}), key))
        db.close()
        self.settle(6)
        columns = lambda table: {r[1] for r in self.query('PRAGMA table_info(%s)' % table)}
        self.assertIn('last_confirmed_slot', columns('token_activity'))
        self.assertIn('owner', columns('launch'))
        indexes = {r[0] for r in self.query("SELECT name FROM sqlite_master WHERE type='index'")}
        self.assertTrue({'pool_call_swap', 'launch_pool'} <= indexes)
        self.assertEqual((self.state()['version'], self.state()['status']), (tokens.TOKENS_WIRE_VERSION, 'ready'))
        self.assertEqual(kept(self.fixture.index_path), oracle(self.fixture.index_path))
        mirror = self.state('tokens_mirror_state')
        self.assertEqual((mirror['version'], mirror['serving_generation']), (tokens.TOKENS_MIRROR_VERSION, 2))
        self.assertEqual(self.query('SELECT generation,owner FROM launch'), [(2, wallet(40))])
        self.assertEqual(self.get('/history/coverage')['coverage']['tokens']['wire']['routes'], 2)


    def test_pool_tables_of_the_release_before_launch_pools_are_made_again_and_the_wire_rebuilt_into_them(self):
        self.settle()
        before = self.get('/history/pool/pool_ab/prices')['data']
        self.assertTrue(before)
        db = sqlite3.connect(self.fixture.index_path)
        with db:
            db.execute('DROP TABLE pool_event')
            db.execute('DROP TABLE pool_replay')
            # Their shape in that release.
            db.execute('CREATE TABLE pool_event(pool_id TEXT NOT NULL,slot INTEGER NOT NULL,position INTEGER NOT NULL,ix INTEGER NOT NULL,'
                       'signature TEXT NOT NULL,kind TEXT NOT NULL,amount_in TEXT,side TEXT,reserve_a TEXT NOT NULL,reserve_b TEXT NOT NULL,'
                       'total_lp_shares TEXT,PRIMARY KEY(pool_id,slot,position,ix)) WITHOUT ROWID')
            db.execute('CREATE TABLE pool_replay(pool_id TEXT PRIMARY KEY,status TEXT NOT NULL,through_slot INTEGER,through_position INTEGER,'
                       'through_ix INTEGER,waiting_signature TEXT,stopped_reason TEXT,token_a TEXT,token_b TEXT,fee_bps INTEGER,reserve_a TEXT,'
                       'reserve_b TEXT,last_event_slot INTEGER NOT NULL,pending INTEGER NOT NULL)')
            state = json.loads(db.execute("SELECT value FROM metadata WHERE key='tokens_wire_state'").fetchone()[0])
            db.execute("UPDATE metadata SET value=? WHERE key='tokens_wire_state'", (history.canonical({**state, 'version': 2}),))
        db.close()
        self.settle(6)
        self.assertIn('proof', {r[1] for r in self.query('PRAGMA table_info(pool_replay)')})
        self.assertEqual([r[3] for r in self.query('PRAGMA table_info(pool_event)') if r[1] == 'signature'], [0])
        self.assertTrue({'pool_replay_proven', 'pool_replay_sweep'} <=
                        {r[0] for r in self.query("SELECT name FROM sqlite_master WHERE type='index'")})
        self.assertEqual((self.state()['version'], self.state()['status']), (tokens.TOKENS_WIRE_VERSION, 'ready'))
        self.assertEqual(self.get('/history/pool/pool_ab/prices')['data'], before)
        # The earlier set is this release's less the five tables it adds.
        self.assertEqual(set(tokens.TOKEN_TABLES) - set(tokens.EARLIER_TOKEN_TABLES),
                         {'call_index', 'pool_gate', 'pool_obs', 'pool_anchor', 'pool_check'})


class LaunchDayRouteTests(unittest.TestCase):
    """Search order, starters, makers' launches, trades and a pool's last 24 hours over rows put directly."""
    setUp, put, answer = RouteTests.setUp, RouteTests.put, RouteTests.answer

    def registry(self, rows):
        db = self.index.db
        with history.atomic(db):
            for token_id, symbol, name, created, authority in rows:
                cursor = db.execute('INSERT INTO token_registry(token_id,generation,name,symbol,decimals,created_slot,fold_symbol,'
                                    'fold_name,odd_id,read_at_slot,mint_authority) VALUES(?,1,?,?,6,?,?,?,0,1,?)',
                                    (token_id, name, symbol, created, tokens.searchable(symbol), tokens.searchable(name), authority))
                if tokens.has_search(db):
                    tokens.fts_write(db, cursor.lastrowid, (token_id.lower(), tokens.searchable(symbol), tokens.searchable(name)))

    def launches(self, rows):
        with history.atomic(self.index.db):
            for contract, token_id, creator, owner, finalized, pool, created in rows:
                self.index.db.execute('INSERT INTO launch(contract_id,generation,token_id,creator,owner,finalized,dex_pool_id,read_at_slot,'
                                      'created_slot) VALUES(?,1,?,?,?,?,?,1,?)', (contract, token_id, creator, owner, finalized, pool, created))

    def test_equal_symbols_and_names_come_oldest_first_and_copies_made_later_never_push_the_first_out(self):
        self.put([('p10', 'PEPE', 'Frog', 10), ('p20', 'PEPE', 'Frog', 20), ('p30', 'PEPE', 'Frog', 30), ('n15', 'NPE', 'pepe', 15),
                  ('nodate', 'PEPE', 'Frog', None)] + [('copy%02d' % n, 'PEPE', 'Copy', 100 + n) for n in range(30)])
        body = self.answer('tokens_search', query={'q': 'PEPE'})
        ids = [r['token_id'] for r in body['data']]
        self.assertEqual(ids[:4], ['p10', 'n15', 'p20', 'p30'])
        self.assertEqual(len(ids), 25)
        self.assertTrue(body['more'])
        self.assertEqual((body['same_symbol_count'], body['equal_order']), (34, 'oldest'))
        # Without the copies, the token with no created slot comes after every dated one.
        with history.atomic(self.index.db):
            self.index.db.execute("DELETE FROM token_registry WHERE token_id LIKE 'copy%'")
        self.assertEqual([r['token_id'] for r in self.answer('tokens_search', query={'q': 'PEPE'})['data']],
                         ['p10', 'n15', 'p20', 'p30', 'nodate'])
        for index, column in (('token_registry_symbol', 'fold_symbol'), ('token_registry_name_newest', 'fold_name')):
            plan = ' '.join(r[3] for r in self.index.db.execute(
                f'EXPLAIN QUERY PLAN SELECT * FROM token_registry INDEXED BY {index} WHERE generation=1 AND {column}=? '
                'AND created_slot IS NOT NULL ORDER BY created_slot ASC,token_id DESC LIMIT 26', ('pepe',)))
            self.assertNotIn('TEMP B-TREE', plan)

    def test_the_count_of_tokens_with_a_symbol_stops_at_1001(self):
        self.put([('s%04d' % n, 'SAME', 'Same', n) for n in range(1200)])
        self.assertEqual(self.answer('tokens_search', query={'q': 'same'})['same_symbol_count'], 1001)
        self.assertEqual(self.answer('tokens_search', query={'q': 'zzz'})['same_symbol_count'], 0)

    def test_a_symbol_list_of_a_text_that_draws_as_nothing_is_empty_like_search(self):
        self.put([('t_blank%d' % n, value, 'Blank', 1) for n, value in enumerate(('ㅤ', 'ﾠ', '⠀⠀', 'ᅟᅠ'))]
                 + [('t_real', 'REAL', 'Real', 1)])
        for q in ('ㅤ', '$ㅤ', 'ㅤㅤㅤ', 'ᅠ ᅠ', 'ﾠ'):
            kind, ident = tokens.match('/history/tokens/symbol', {'q': [q]})
            self.assertEqual((kind, ident), ('tokens_symbol', ''), repr(q))
            body = tokens.route_answer(self.index, coverage(self.index), kind, ident, {'q': q}, None)
            self.assertEqual((body['data'], body['total'], body['next']), ([], 0, None), repr(q))
        kind, ident = tokens.match('/history/tokens/symbol', {'q': ['REAL']})
        body = tokens.route_answer(self.index, coverage(self.index), kind, ident, {'q': 'REAL'}, None)
        self.assertEqual(([r['token_id'] for r in body['data']], body['total']), (['t_real'], 1))

    def test_a_starter_is_named_only_when_the_launch_creator_is_its_owner_and_the_launch_is_the_tokens(self):
        self.registry([('t_ok', 'STA', 'Ok', 1, 'c_ok'), ('t_owner', 'STA', 'Other owner', 1, 'c_owner'),
                       ('t_wallet', 'STA', 'Wallet made', 1, wallet(8)), ('t_claimed', 'STA', 'Claimed', 1, 'c_claim'),
                       ('t_short', 'STA', 'Short creator', 1, 'c_short')])
        self.launches([('c_ok', 't_ok', wallet(8), wallet(8), 1, None, 1), ('c_owner', 't_owner', wallet(8), wallet(9), 1, None, 1),
                       ('c_claim', 't_other', wallet(8), wallet(8), 1, None, 1),
                       ('c_short', 't_short', wallet(8)[:-1], wallet(8)[:-1], 1, None, 1)])
        for kind, query in (('tokens_search', {'q': 'STA'}), ('tokens_symbol', {})):
            body = tokens.route_answer(self.index, coverage(self.index), kind, 'sta' if kind == 'tokens_symbol' else None, query, None)
            self.assertEqual({r['token_id']: r['launch_creator'] for r in body['data']},
                             {'t_ok': wallet(8), 't_owner': None, 't_wallet': None, 't_claimed': None, 't_short': None}, kind)

    def test_a_makers_tokens_carry_their_launch_only_where_the_token_names_that_launch(self):
        maker = wallet(8)
        self.registry([('t_open', 'O', 'Open', 1, 'c_open'), ('t_done', 'D', 'Done', 1, 'c_done'), ('t_pool', 'P', 'Pooled', 1, 'c_pool'),
                       ('t_claimed', 'C', 'Claimed', 1, wallet(9)), ('t_wallet', 'W', 'Wallet', 1, maker)])
        self.launches([('c_open', 't_open', maker, maker, 0, None, 1), ('c_done', 't_done', maker, maker, 1, None, 1),
                       ('c_pool', 't_pool', maker, maker, 1, 'p_pool', 1), ('c_claim', 't_claimed', maker, maker, 1, None, 1)])
        body = self.answer('tokens_maker', maker)
        launch = {r['token_id']: r['launch'] for r in body['data']}
        self.assertEqual(launch, {
            't_open': {'contract_id': 'c_open', 'finalized': False, 'dex_pool_id': None, 'read_at_slot': 1},
            't_done': {'contract_id': 'c_done', 'finalized': True, 'dex_pool_id': None, 'read_at_slot': 1},
            't_pool': {'contract_id': 'c_pool', 'finalized': True, 'dex_pool_id': 'p_pool', 'read_at_slot': 1},
            't_wallet': None})
        self.assertEqual(self.answer('token', 't_done')['data']['maker_count'], len(body['data']))
        self.assertTrue(all('last_moved_slot' not in r for r in body['data']))

    def day(self, hours):
        """Blocks 1 to len(hours) dated at those hours (in ms), the wire tables counted up to them."""
        while coverage(self.index)['tip']['slot'] < len(hours):
            self.index.block([])
        with history.atomic(self.index.db):
            for slot, hour in enumerate(hours, start=1):
                self.index.db.execute("UPDATE blocks SET data=json_set(data,'$.poh_timestamp',?) WHERE slot=?",
                                      (None if hour is None else hour * 3_600_000, slot))
            tokens.update_token_wire(self.index, budget=60)

    def pool(self, events, calls):
        with history.atomic(self.index.db):
            self.index.db.executemany('INSERT INTO pool_event VALUES(?,?,0,0,?,?,NULL,NULL,?,?,NULL)', [
                ('p1', slot, 'e%d' % slot, kind, a, b) for slot, kind, a, b in events])
            self.index.db.executemany('INSERT INTO pool_call VALUES(?,?,?,0,?,?,NULL,?)', [
                ('p1', slot, n, 'c%d_%d' % (slot, n), method, outcome) for n, (slot, method, outcome) in enumerate(calls)])

    def recent(self):
        return self.answer('pool_prices', 'p1')['recent']

    def test_the_last_24_hours_count_confirmed_swaps_and_give_the_reserves_before_them(self):
        self.day([4 * k for k in range(1, 11)])  # block k at 4k hours: the day before block 10 starts at block 4
        self.pool([(2, 'pool_created', '1000', '500'), (3, 'swap', '1100', '455'), (5, 'swap', '1200', '417')],
                  [(3, 'swap_a_to_b', 'confirmed'), (5, 'swap_a_to_b', 'confirmed'), (6, 'swap_b_to_a', 'failed'),
                   (7, 'add_liquidity', 'confirmed'), (9, 'swap_b_to_a', 'confirmed')])
        self.assertEqual(self.recent(), {'since_slot': 4, 'through_slot': 10, 'through_ms': 40 * 3_600_000, 'swaps': 2, 'unknown': 0,
                                         'open': {'slot': 3, 'reserve_a': '1100', 'reserve_b': '455'}})
        self.pool([], [(8, 'swap_a_to_b', 'unknown')])
        self.assertEqual(self.recent()['unknown'], 1)

    def test_a_pool_younger_than_the_day_has_no_reserves_from_before_it(self):
        self.day([4 * k for k in range(1, 11)])
        self.pool([(5, 'pool_created', '1000', '500')], [(6, 'swap_a_to_b', 'confirmed')])
        self.assertEqual((self.recent()['open'], self.recent()['swaps']), (None, 1))

    def test_no_last_24_hours_without_the_block_times_it_needs(self):
        self.day([4 * k for k in range(1, 10)] + [None])
        self.assertIsNone(self.recent())
        self.day([4] + [None] * 8 + [40])
        self.assertIsNone(self.recent(), 'eight blocks in a row without a time')

    def test_no_last_24_hours_when_the_block_before_the_window_is_inside_the_day(self):
        # On one read of the blocks the halving cannot land past a block inside the day (the
        # block before its find was itself probed and found older); the check guards the
        # answer if a later read ever disagrees, as here, where the block before slot 4 is
        # read back as dated inside the day.
        self.day([4 * k for k in range(1, 11)])
        self.pool([(2, 'pool_created', '1000', '500')], [(5, 'swap_a_to_b', 'confirmed')])
        self.assertEqual(self.recent()['since_slot'], 4)
        real = tokens.dated_block

        def disagreeing(db, slot, later):
            found, any_block = real(db, slot, later)
            return ((found[0], 20 * 3_600_000), any_block) if not later and found is not None else (found, any_block)
        with patch.object(tokens, 'dated_block', disagreeing):
            self.assertIsNone(self.recent())

    def test_the_day_counts_up_to_10001_swaps_by_its_own_index_within_a_small_budget(self):
        with history.atomic(self.index.db):
            self.index.db.executemany('INSERT INTO pool_call VALUES(?,1,?,0,?,?,NULL,?)', (
                ('p1', n, 'c%d' % n, 'swap_a_to_b' if n % 4 == 0 else 'add_liquidity' if n % 4 == 1 else 'swap_b_to_a',
                 'confirmed' if n % 4 != 2 else 'failed') for n in range(48_000)))
        with patch.object(tokens, 'QUERY_VM_STEPS', 400_000):
            self.assertEqual(self.recent()['swaps'], 10_001)
        plan = ' '.join(r[3] for r in self.index.db.execute(
            "EXPLAIN QUERY PLAN SELECT 1 FROM pool_call INDEXED BY pool_call_swap WHERE pool_id='p1' AND outcome='confirmed' "
            "AND method IN ('swap_a_to_b','swap_b_to_a') AND slot BETWEEN 1 AND 2"))
        self.assertIn('pool_call_swap', plan)

    def test_trades_page_25_at_a_time_and_balance_across_every_page(self):
        reserves, events = [1_000_000, 1_000_000], [(1, 'pool_created', None, None, '1000000', '1000000')]
        for n in range(1, 60):
            side = 'a' if n % 3 else 'b'
            given, taken = (0, 1) if side == 'a' else (1, 0)
            amount = 1000 + n
            out = tokens.swap_output(reserves[given], reserves[taken], amount, 30)
            reserves[given] += amount
            reserves[taken] -= out
            events.append((1, 'swap', str(amount), side, str(reserves[0]), str(reserves[1])))
        with history.atomic(self.index.db):
            self.index.db.executemany('INSERT INTO pool_event VALUES(?,?,?,0,?,?,?,?,?,?,NULL)', [
                ('p1', slot, n, 's%d' % n, kind, amount, side, a, b) for n, (slot, kind, amount, side, a, b) in enumerate(events)])
        rows, cursor, pages = [], None, 0
        while True:
            body = tokens.route_answer(self.index, coverage(self.index), 'pool_trades', 'p1', {}, cursor)
            rows += body['data']
            pages += 1
            cursor = body['next']
            if cursor is None:
                break
        self.assertEqual((pages, len(rows)), (3, 60))
        n = lambda v: int(v or 0)
        for newer, older in zip(rows, rows[1:]):
            self.assertEqual(n(older['reserve_a']) + n(newer['in_a']) - n(newer['out_a']), n(newer['reserve_a']))
            self.assertEqual(n(older['reserve_b']) + n(newer['in_b']) - n(newer['out_b']), n(newer['reserve_b']))
        self.assertEqual(rows[-1]['kind'], 'pool_created')
        self.assertTrue(all(r['signer'] is None for r in rows), 'no transaction holds these signatures')
        # A swap whose reserves do not show its amount in fails the answer.
        with history.atomic(self.index.db):
            self.index.db.execute("UPDATE pool_event SET amount_in='1' WHERE position=59")
        with self.assertRaises(ValueError):
            tokens.route_answer(self.index, coverage(self.index), 'pool_trades', 'p1', {}, None)


# ---- Launch pools proven from the node's reads --------------------------------------

SUPPLY, COLLECTED = 10**18, 321_212_100_000_000
BIG_SELL = 10**17          # its fee (30 bps) is far above FEE_EVIDENCE
SMALL_BUY = 10_000         # its fee rounds to nothing


class LaunchPoolTests(TokenService):
    """A launch that finishes at block 9 and makes the pool lp_zl1_xrs_pool, whose trades follow.

    The stand-in node answers the pool's true reserves, kept here by the archive's own rule (or
    another rule, where a test says so), and its slot; the archive sees only the chain and reads.
    """
    launch_id = 'zl1'

    def setUp(self):
        super().setUp()
        self.pool_id = 'lp_%s_xrs_pool' % self.launch_id
        self.true = None
        self.rule = tokens.swap_output
        self.seed = 400

    def tip(self):
        return self.fixture.records[-1]['slot']

    def finish_launch(self, start=(SUPPLY, COLLECTED), supply=SUPPLY, collected=COLLECTED, launch=None, kind='Launchpad',
                      outcome=True, created=None):
        """The launch's last call (at the next block) makes the pool with start as its reserves."""
        launch = launch or self.launch_id
        slot = self.tip() + 1
        self.node.contracts[launch] = {
            'contract_id': launch, 'type': kind, 'contract_type': kind, 'created_slot': 1, 'is_active': True, 'owner': wallet(40),
            'state': {'Launchpad': {'creator': wallet(40), 'token_id': 'lp_' + launch, 'finalized': True, 'total_supply': supply,
                                    'xrs_collected': collected, 'dex_pool_id': 'lp_%s_xrs_pool' % launch}}}
        self.node.token('lp_' + launch, 'ZL', 'Launch', created=1, authority=launch)
        pool = 'lp_%s_xrs_pool' % launch
        self.node.pool(pool, 'lp_' + launch, 'xrs_native', *start)
        self.node.contracts[pool].update(owner=tokens.LAUNCH_HOLDER, created_slot=slot if created is None else created)
        if launch == self.launch_id:
            self.true = list(start)
        graduation = tx(self.next_seed(), 40, call(launch, 'buy', {'amount': 1}))
        if outcome is not True:
            self.outcomes[signature_of(graduation)] = outcome
        self.grow([slot], {slot: [graduation]})
        return graduation

    def next_seed(self):
        self.seed += 1
        return self.seed

    def node_state(self):
        self.node.pools[self.pool_id].update(reserve_a=self.true[0], reserve_b=self.true[1])

    def swap(self, side, amount, outcome=True, rule=None):
        """One swap call; the node's reserves follow it by rule (the archive's own unless given)."""
        method = 'swap_a_to_b' if side == 'a' else 'swap_b_to_a'
        value = tx(self.next_seed(), 41, call(self.pool_id, method, {'amount': amount, 'min_output': 0}))
        if outcome is True:
            given, taken = (0, 1) if side == 'a' else (1, 0)
            out = (rule or self.rule)(self.true[given], self.true[taken], amount, 30)
            self.true[given] += amount
            self.true[taken] -= out
        elif outcome is not None:
            self.outcomes[signature_of(value)] = outcome
        return value

    def block(self, *txs):
        """One block holding txs, the node's state following them, and one refresh."""
        slot = self.tip() + 1
        if self.true is not None:
            self.node_state()
        self.grow([slot], {slot: list(txs)} if txs else None)
        return slot

    def quiet(self, blocks=8):
        for _ in range(blocks):
            self.block()

    def answer(self, route='prices'):
        return self.get('/history/pool/%s/%s' % (self.pool_id, route))

    def anchor(self):
        rows = self.query('SELECT status,reason,from_kind,from_slot,h_equal,fails FROM pool_anchor WHERE pool_id=?', (self.pool_id,))
        return rows[0] if rows else None

    def status(self):
        found = self.anchor()
        return found[0] if found else None

    def until(self, check, blocks=40):
        for _ in range(blocks):
            if check():
                return True
            self.block()
        return check()

    def served(self):
        return [(r['slot'], r['kind'], r['reserve_a'], r['reserve_b']) for r in self.answer()['data']]


class LaunchPoolProofTests(LaunchPoolTests):
    def test_a_first_read_equal_to_the_launch_figures_serves_the_creation_alone_until_a_large_swap_checks_it(self):
        graduation = self.finish_launch()
        created = self.tip()
        # Before the pool is proven nothing of it is drawn.
        before = self.answer()
        self.assertEqual(before['data'], [])
        self.assertTrue(before['replay'] is None or before['replay']['stopped_reason'] in ('no_deploy', 'not_proven'))
        self.assertTrue(self.until(lambda: self.status() == 'derived'))
        body, trades = self.answer(), self.answer('trades')
        self.assertEqual(body['data'][0]['kind'], 'pool_created')
        self.assertEqual(len(body['data']), 1)
        self.assertEqual((body['data'][0]['reserve_a'], body['data'][0]['reserve_b']), (str(SUPPLY), str(COLLECTED)))
        self.assertEqual(body['replay']['status'], 'waiting')
        self.assertEqual(body['replay']['waiting_for'], 'check')
        self.assertEqual(body['replay']['start']['from'], 'creation')
        self.assertEqual(body['replay']['start']['from_slot'], created)
        self.assertEqual(body['replay']['start']['launch_id'], self.launch_id)
        row = trades['data'][0]
        self.assertEqual((row['kind'], row['signature'], row['signer'], row['launch_contract'], row['slot']),
                         ('pool_created', None, None, self.launch_id, created))
        self.assertNotEqual(row['signature'], signature_of(graduation))
        # A small swap checks nothing: its trade waits.
        small = self.block(self.swap('b', SMALL_BUY))
        self.quiet(8)
        self.assertEqual(self.anchor()[0], 'derived')
        self.assertEqual([r[1] for r in self.served()], ['pool_created'])
        self.assertLess(self.answer()['complete_through_slot'], small)
        # A swap whose fee is large enough, then a read that lands on the replay: confirmed.
        big = self.block(self.swap('a', BIG_SELL))
        self.assertTrue(self.until(lambda: self.status() == 'confirmed'))
        body = self.answer()
        self.assertEqual([r[:2] for r in self.served()], [(big, 'swap'), (small, 'swap'), (created, 'pool_created')])
        self.assertEqual((body['data'][0]['reserve_a'], body['data'][0]['reserve_b']), tuple(map(str, self.true)))
        self.assertEqual(body['replay']['status'], 'running')
        self.assertIsNone(body['replay']['waiting_for'])
        self.assertEqual(body['replay']['start']['from'], 'creation')
        self.assertGreater(body['replay']['start']['checked_through_slot'], big)
        self.assertEqual(body['complete_through_slot'], self.tip())
        self.assertEqual(self.anchor()[4], 1)
        coverage = self.get('/history/coverage')['coverage']['tokens']['anchors']
        self.assertEqual((coverage['bound'], coverage['confirmed'], coverage['h1_differs']), (1, 1, 0))

    def test_launch_figures_one_unit_off_never_give_a_creation_row_and_the_history_starts_at_the_chosen_sell(self):
        # The node's pool starts one raw unit of XRS away from the launch's own figures, and the
        # first trade is a sell chosen so that both starts reach the same state after it.
        self.finish_launch(start=(SUPPLY, COLLECTED), collected=COLLECTED + 1)
        sell = self.block(self.swap('a', BIG_SELL))
        self.assertEqual(tuple(self.true), (1_100_000_000_000_000_000, 292_090_661_089_389))
        self.assertTrue(self.until(lambda: self.status() == 'confirmed'))
        body = self.answer()
        self.assertEqual([r[:2] for r in self.served()], [(sell, 'first_known')])
        self.assertEqual(body['replay']['start']['from'], 'later')
        self.assertEqual(body['replay']['start']['from_slot'], sell)
        self.assertIsNone(body['data'][0]['signature'])
        self.assertEqual(self.answer('trades')['data'], [])
        self.assertFalse(self.query("SELECT 1 FROM pool_event WHERE pool_id=? AND kind='pool_created'", (self.pool_id,)))


    def test_three_hundred_trades_before_the_first_read_serve_only_states_equal_to_the_true_replay(self):
        import random
        rng = random.Random(5)
        self.finish_launch()
        keys = []
        for _ in range(30):
            txs = []
            for _ in range(10):
                side = 'a' if rng.random() < 0.5 else 'b'
                txs.append(self.swap(side, rng.randint(1, self.true[0 if side == 'a' else 1] // 20)))
            slot = self.block(*txs)
            keys.extend((slot, n, 0) for n in range(len(txs)))
        truth, state = {}, (SUPPLY, COLLECTED)
        for value in self.replayed_calls():
            state = tokens.forward_step(state, value, 30)
            truth[(value['slot'], value['position'])] = tuple(map(str, state))
        self.assertEqual(len(truth), len(keys))
        self.assertTrue(self.until(lambda: self.status() == 'derived', 30))
        # Nothing is served until a read after a swap large enough checks the replay.
        self.assertEqual(self.answer()['data'], [])
        self.block(self.swap('a', BIG_SELL))
        self.assertTrue(self.until(lambda: self.status() == 'confirmed', 30))
        events = self.query('SELECT slot,position,kind,reserve_a,reserve_b FROM pool_event WHERE pool_id=? ORDER BY slot,position',
                            (self.pool_id,))
        served = self.answer()['data']
        self.assertGreater(len(served), 1)
        first = served[-1]
        self.assertIn(first['kind'], ('first_known', 'pool_created'))
        for row in served:
            if (row['slot'], row['position']) in truth:
                self.assertEqual((row['reserve_a'], row['reserve_b']), truth[(row['slot'], row['position'])])
        # Every call after the first row is in the history, and nothing before it is served.
        later = [k for k in truth if k > (first['slot'], first['position'])]
        self.assertEqual(sorted(later), sorted((r['slot'], r['position']) for r in served[:-1] if (r['slot'], r['position']) in truth))
        self.assertTrue(all((e[0], e[1]) >= (first['slot'], first['position']) for e in events))

    def replayed_calls(self):
        return [dict(r) for r in self.rows_of('SELECT * FROM pool_call WHERE pool_id=? ORDER BY slot,position,ix', (self.pool_id,))]

    def rows_of(self, sql, params=()):
        db = history.readonly(self.fixture.index_path)
        try:
            return [dict(r) for r in db.execute(sql, params)]
        finally:
            db.close()

    def test_a_confirmed_swap_below_the_creation_block_makes_the_pool_unprovable(self):
        early = tx(self.next_seed(), 41, call(self.pool_id, 'swap_b_to_a', {'amount': 5, 'min_output': 0}))
        self.grow([self.tip() + 1], {self.tip() + 1: [early]})
        self.finish_launch()
        self.quiet(10)
        self.assertEqual(self.anchor()[:2], ('unprovable', 'call_before_creation'))
        body = self.answer()
        self.assertEqual((body['data'], body['replay']['stopped_reason'], body['replay']['start']), ([], 'no_deploy', None))

    def test_a_launch_contract_that_is_no_launchpad_or_names_another_pool_never_binds_its_pool(self):
        self.finish_launch(launch='zl2', kind='Token')
        self.node.contracts['zl3'] = {'contract_id': 'zl3', 'type': 'Launchpad', 'contract_type': 'Launchpad', 'created_slot': 1,
                                      'is_active': True, 'owner': wallet(40), 'state': {'Launchpad': {
                                          'creator': wallet(40), 'token_id': 'lp_zl3', 'finalized': True, 'total_supply': SUPPLY,
                                          'xrs_collected': COLLECTED, 'dex_pool_id': 'lp_zl2_xrs_pool'}}}
        self.node.pool('lp_zl3_xrs_pool', 'lp_zl3', 'xrs_native', SUPPLY, COLLECTED)
        self.node.contracts['lp_zl3_xrs_pool'].update(owner=tokens.LAUNCH_HOLDER, created_slot=self.tip())
        self.block(tx(self.next_seed(), 41, call('lp_zl2_xrs_pool', 'swap_b_to_a', {'amount': 5, 'min_output': 0})),
                   tx(self.next_seed(), 41, call('lp_zl3_xrs_pool', 'swap_b_to_a', {'amount': 5, 'min_output': 0})))
        self.quiet(12)
        for pool in ('lp_zl2_xrs_pool', 'lp_zl3_xrs_pool'):
            self.assertEqual(self.query('SELECT status,reason FROM pool_anchor WHERE pool_id=?', (pool,)), [('unprovable', 'not_bound')])
            body = self.get('/history/pool/%s/prices' % pool)
            self.assertEqual((body['data'], body['replay']['stopped_reason']), ([], 'no_deploy'))
            self.assertFalse(self.query('SELECT 1 FROM pool_event WHERE pool_id=?', (pool,)))

    def test_calls_that_fail_to_launch_pool_ids_queue_no_binding_and_one_that_goes_through_does(self):
        spam = [tx(self.next_seed(), 41, call('lp_fake%d_xrs_pool' % n, 'swap_a_to_b', {'amount': 1, 'min_output': 0}))
                for n in range(5)]
        for value in spam:
            self.outcomes[signature_of(value)] = [False]
        later = tx(self.next_seed(), 41, call('lp_late_xrs_pool', 'swap_a_to_b', {'amount': 1, 'min_output': 0}))
        self.outcomes[signature_of(later)] = None
        self.block(*spam, later)
        self.settle()
        self.assertEqual(self.query("SELECT count(*) FROM pool_anchor WHERE pool_id LIKE 'lp_fake%'"), [(0,)])
        self.assertEqual(self.query("SELECT count(*) FROM pool_anchor WHERE pool_id='lp_late_xrs_pool'"), [(0,)])
        # The one whose outcome arrives later as confirmed is to be bound then.
        self.outcomes[signature_of(later)] = [True]
        self.quiet(3)
        self.assertEqual(self.query("SELECT count(*) FROM pool_anchor WHERE pool_id='lp_late_xrs_pool'"), [(1,)])

    def test_deploys_to_the_pools_or_launchs_id_that_fail_never_keep_it_from_being_proven(self):
        self.finish_launch()
        params = {'token_a': 'xrs_native', 'token_b': 'tok_b', 'amount_a': 1000, 'amount_b': 1000, 'fee_bps': 0}
        failed = [tx(self.next_seed(), 41, deploy(self.pool_id, params)), tx(self.next_seed(), 41, deploy(self.launch_id, params))]
        waiting = tx(self.next_seed(), 41, deploy(self.launch_id, params))
        for value in failed:
            self.outcomes[signature_of(value)] = [False]
        self.outcomes[signature_of(waiting)] = None
        self.block(*failed, waiting)
        self.quiet(6)
        # A deploy whose outcome is not known yet holds the binding.
        self.assertEqual(self.status(), 'binding')
        self.outcomes[signature_of(waiting)] = [False]
        self.block(self.swap('a', BIG_SELL))
        self.assertTrue(self.until(lambda: self.status() == 'confirmed'))
        self.assertTrue(self.served())

    def test_the_graduation_receipt_never_arriving_still_proves_the_pool(self):
        self.finish_launch(outcome=None)
        self.quiet(10)
        self.block(self.swap('a', BIG_SELL))
        self.assertTrue(self.until(lambda: self.status() == 'confirmed'))
        self.assertEqual(self.answer()['replay']['start']['from'], 'creation')


class LaunchPoolGateTests(LaunchPoolTests):
    def proven(self):
        self.finish_launch()
        self.quiet(8)
        self.block(self.swap('a', BIG_SELL))
        self.assertTrue(self.until(lambda: self.status() == 'confirmed'))
        return self.answer()

    def gates(self):
        return self.query('SELECT slot,kind,outcome,cleared FROM pool_gate WHERE pool_id IN (?,?) ORDER BY slot',
                          (self.pool_id, tokens.EVERY_LAUNCH_POOL))

    def test_a_confirmed_call_to_the_launch_holds_the_history_until_a_read_equal_to_the_held_state_clears_it(self):
        self.proven()
        gate = self.block(tx(self.next_seed(), 40, call(self.launch_id, 'claim', {})))
        body = self.answer()
        self.assertEqual((body['replay']['status'], body['replay']['waiting_for']), ('waiting', 'check'))
        self.assertEqual(body['complete_through_slot'], gate - 1)
        self.assertIn((gate, 'launch_call', 'confirmed', 0), self.gates())
        swap = self.block(self.swap('b', SMALL_BUY))
        self.assertNotIn(swap, [r[0] for r in self.served()])
        # The swap after the gate is a call since it: a new proof starts at the gate.
        self.assertTrue(self.until(lambda: self.status() == 'walking' or self.answer()['replay']['status'] == 'running'))

    def test_a_gate_with_no_call_after_it_is_cleared_by_an_equal_read(self):
        self.proven()
        gate = self.block(tx(self.next_seed(), 40, call(self.launch_id, 'claim', {})))
        self.assertEqual(self.answer()['replay']['waiting_for'], 'check')
        self.assertTrue(self.until(lambda: self.answer()['replay']['status'] == 'running'))
        self.assertEqual(self.anchor()[0], 'confirmed')
        self.assertIn((gate, 'launch_call', 'confirmed', 1), self.gates())
        swap = self.block(self.swap('b', SMALL_BUY))
        self.assertEqual(self.served()[0][0], swap)

    def test_a_failed_call_to_the_launch_is_no_gate(self):
        self.proven()
        failed = tx(self.next_seed(), 40, call(self.launch_id, 'claim', {}))
        self.outcomes[signature_of(failed)] = [False]
        self.block(failed)
        self.settle()
        swap = self.block(self.swap('b', SMALL_BUY))
        body = self.answer()
        self.assertEqual((body['replay']['status'], body['complete_through_slot'], self.served()[0][0]), ('running', swap, swap))

    def test_a_call_to_the_launch_whose_outcome_is_not_known_holds_the_history(self):
        self.proven()
        waiting = tx(self.next_seed(), 40, call(self.launch_id, 'claim', {}))
        self.outcomes[signature_of(waiting)] = None
        gate = self.block(waiting)
        self.assertIn((gate, 'launch_call', 'unknown', 0), self.gates())
        swap = self.block(self.swap('b', SMALL_BUY))
        body = self.answer()
        self.assertEqual((body['replay']['status'], body['replay']['waiting_for']), ('waiting', 'check'))
        self.assertNotIn(swap, [r[0] for r in self.served()])
        # Its outcome arrives (it failed): the history goes on without a read.
        self.outcomes[signature_of(waiting)] = [False]
        self.assertTrue(self.until(lambda: self.answer()['replay']['status'] == 'running', 6))
        self.assertEqual(self.served()[0][0], swap)

    def test_a_gate_whose_outcome_arrives_as_gone_through_after_a_proof_read_past_it_keeps_what_is_served(self):
        self.late_outcome_keeps_what_is_served(send('lp_' + self.launch_id, wallet(41), self.pool_id, 5), 'pool_move')

    def test_a_move_out_of_the_holder_whose_outcome_arrives_after_a_proof_read_past_it_keeps_what_is_served(self):
        self.late_outcome_keeps_what_is_served(send('xrs_native', tokens.LAUNCH_HOLDER, wallet(41), 5), 'holder_move')

    def test_a_swap_the_walk_stopped_at_whose_outcome_arrives_lets_the_proof_reach_the_creation(self):
        self.finish_launch()
        waiting = self.swap('b', SMALL_BUY)
        self.outcomes[signature_of(waiting)] = None
        stop = self.block(waiting)
        self.block(self.swap('a', BIG_SELL))
        self.assertTrue(self.until(lambda: self.anchor()[:4] == ('derived', None, 'later', stop), 20))
        self.outcomes[signature_of(waiting)] = [True]
        self.assertTrue(self.until(lambda: self.status() == 'confirmed', 10))
        self.assertEqual(self.anchor()[2], 'creation')
        self.assertEqual([r['kind'] for r in self.answer()['data']][-2:], ['swap', 'pool_created'])

    def late_outcome_keeps_what_is_served(self, instruction, gate_kind):
        before = [(r['slot'], r['kind']) for r in self.proven()['data']]
        waiting = tx(self.next_seed(), 41, instruction)
        self.outcomes[signature_of(waiting)] = None
        gate = self.block(waiting)
        self.block(self.swap('b', SMALL_BUY))
        self.block(self.swap('a', BIG_SELL))
        self.assertTrue(self.until(lambda: self.anchor()[0] == 'derived' and self.anchor()[3] == gate, 30))
        self.assertEqual([(r['slot'], r['kind']) for r in self.answer()['data']], before)
        self.outcomes[signature_of(waiting)] = [True]
        self.block()
        self.assertIn((gate, gate_kind, 'confirmed', 0), self.gates())
        body = self.answer()
        self.assertEqual(self.anchor()[:4], ('derived', None, 'later', gate))
        self.assertEqual([(r['slot'], r['kind']) for r in body['data']], before)
        self.assertNotEqual(body['replay']['stopped_reason'], 'not_proven')

    def test_a_read_that_differs_after_a_gate_starts_a_new_proof_and_the_old_stretch_stays_served_until_it_is_confirmed(self):
        before = self.proven()
        old = [r['slot'] for r in before['data']]
        gate = self.block(tx(self.next_seed(), 40, call(self.launch_id, 'claim', {})))
        # The launch's call changed the pool without a pool call: the node shows it.
        self.true[1] += 777
        self.quiet(10)
        self.assertEqual(self.anchor()[0], 'derived')
        body = self.answer()
        self.assertEqual([r['slot'] for r in body['data']], old)
        self.assertEqual((body['replay']['status'], body['replay']['waiting_for'], body['replay']['start']['from']),
                         ('waiting', 'check', 'creation'))
        big = self.block(self.swap('a', BIG_SELL))
        self.assertTrue(self.until(lambda: self.status() == 'confirmed'))
        body = self.answer()
        self.assertEqual([(r['slot'], r['kind']) for r in body['data']], [(big, 'swap'), (gate, 'first_known')])
        self.assertEqual((body['data'][0]['reserve_a'], body['data'][0]['reserve_b']), tuple(map(str, self.true)))
        self.assertEqual(body['replay']['start']['from'], 'later')
        self.assertFalse(self.query('SELECT 1 FROM pool_event WHERE pool_id=? AND slot<?', (self.pool_id, gate)))

    def test_the_events_of_a_replaced_stretch_keep_going_over_later_refreshes(self):
        with patch.object(tokens, 'OLD_EVENTS', 1):
            self.proven()
            self.block(self.swap('b', SMALL_BUY))
            gate = self.block(tx(self.next_seed(), 40, call(self.launch_id, 'claim', {})))
            self.true[1] += 777
            self.quiet(10)
            self.block(self.swap('a', BIG_SELL))
            self.assertTrue(self.until(lambda: self.status() == 'confirmed'))
            self.quiet(3)
        self.assertEqual(self.served()[-1][:2], (gate, 'first_known'))
        self.assertFalse(self.query('SELECT 1 FROM pool_event WHERE pool_id=? AND slot<?', (self.pool_id, gate)))
        self.assertFalse(self.query('SELECT 1 FROM pool_replay WHERE sweep=1'))

    def test_a_send_of_tokens_to_the_pools_id_is_a_gate(self):
        self.proven()
        gate = self.block(tx(self.next_seed(), 41, send('lp_' + self.launch_id, wallet(41), self.pool_id, 5)))
        self.assertIn((gate, 'pool_move', 'confirmed', 0), self.gates())
        self.assertEqual(self.answer()['replay']['waiting_for'], 'check')

    def test_a_program_the_archive_does_not_know_in_a_transaction_moving_the_launch_token_is_a_gate(self):
        self.proven()
        gate = self.block(tx(self.next_seed(), 41, call('mystery_program', 'run', {}),
                             send('lp_' + self.launch_id, wallet(41), wallet(42), 5)))
        self.assertIn((gate, 'program', 'confirmed', 0), self.gates())
        self.assertEqual(self.answer()['replay']['waiting_for'], 'check')
        # The same call in a transaction that moves no launch token is none.
        self.until(lambda: self.answer()['replay']['status'] == 'running')
        self.block(tx(self.next_seed(), 41, call('mystery_program', 'run', {})))
        self.assertEqual(self.answer()['replay']['status'], 'running')

    def test_a_program_deployed_at_an_id_shaped_like_a_launch_pool_is_one_the_archive_does_not_know(self):
        self.proven()
        self.block(tx(self.next_seed(), 41, deploy('lp_evil_xrs_pool', {}, kind='token_vault')))
        gate = self.block(tx(self.next_seed(), 41, call('lp_evil_xrs_pool', 'run', {}),
                             send('lp_' + self.launch_id, wallet(41), wallet(42), 5)))
        self.assertIn((gate, 'program', 'confirmed', 0), self.gates())
        self.assertEqual(self.answer()['replay']['waiting_for'], 'check')

    def test_a_swap_on_the_launch_pool_next_to_a_move_of_its_token_is_no_gate(self):
        self.proven()
        both = tx(self.next_seed(), 41, call(self.pool_id, 'swap_b_to_a', {'amount': SMALL_BUY, 'min_output': 0}),
                  send('lp_' + self.launch_id, wallet(41), wallet(42), 5))
        out = self.rule(self.true[1], self.true[0], SMALL_BUY, 30)
        self.true = [self.true[0] - out, self.true[1] + SMALL_BUY]
        slot = self.block(both)
        self.assertNotIn('program', [g[1] for g in self.gates() if g[0] == slot])
        self.assertEqual(self.answer()['replay']['status'], 'running')

    def test_a_program_once_sent_a_failed_swap_call_is_still_one_the_archive_does_not_know(self):
        self.proven()
        poke = tx(self.next_seed(), 41, call('mystery_program', 'swap_a_to_b', {'amount': 1, 'min_output': 0}))
        self.outcomes[signature_of(poke)] = [False]
        self.block(poke)
        gate = self.block(tx(self.next_seed(), 41, call('mystery_program', 'run', {}),
                             send('lp_' + self.launch_id, wallet(41), wallet(42), 5)))
        self.assertIn((gate, 'program', 'confirmed', 0), self.gates())

    def test_wxrs_moved_from_the_launchpads_holder_holds_every_launch_pool(self):
        self.proven()
        gate = self.block(tx(self.next_seed(), 41, send('xrs_native', tokens.LAUNCH_HOLDER, wallet(41), 5)))
        self.assertIn((gate, 'holder_move', 'confirmed', 0), self.gates())
        self.assertEqual(self.answer()['replay']['waiting_for'], 'check')

    def test_a_send_to_the_launchpads_holder_is_no_gate_and_the_history_from_creation_stays_served(self):
        before = self.proven()
        self.assertEqual(before['replay']['start']['from'], 'creation')
        self.block(tx(self.next_seed(), 41, send('xrs_native', wallet(41), tokens.LAUNCH_HOLDER, 1)),
                   tx(self.next_seed(), 41, send('lp_' + self.launch_id, wallet(41), tokens.LAUNCH_HOLDER, 1)))
        self.assertFalse([g for g in self.gates() if g[1] == 'holder_move'])
        small = self.block(self.swap('b', SMALL_BUY))
        big = self.block(self.swap('a', BIG_SELL))
        self.quiet(10)
        body = self.answer()
        self.assertEqual(body['replay']['status'], 'running')
        self.assertEqual(body['replay']['start']['from'], 'creation')
        kinds = [(r['slot'], r['kind']) for r in body['data']]
        self.assertEqual(kinds[:2], [(big, 'swap'), (small, 'swap')])
        self.assertEqual(kinds[-1][1], 'pool_created')


class LaunchPoolBarrierTests(LaunchPoolTests):
    """A gate or a call the walk cannot step back over, before the pool's first clean read."""

    def assert_nothing_below(self, slot):
        served = self.served()
        self.assertTrue(served)
        self.assertTrue(all(row[0] >= slot for row in served), served)
        self.assertFalse(self.query('SELECT 1 FROM pool_event WHERE pool_id=? AND slot<?', (self.pool_id, slot)))

    def test_a_state_known_only_after_a_gate_is_drawn_at_the_gate_not_at_the_creation(self):
        self.finish_launch()
        # A send of the launch token to the pool's ID just after creation changes the pool, and no
        # call of the pool lies between the creation and that gate.
        gate = self.block(tx(self.next_seed(), 41, send('lp_' + self.launch_id, wallet(41), self.pool_id, 5)))
        self.true[0] += 5
        self.quiet(10)
        self.block(self.swap('a', BIG_SELL))
        self.assertTrue(self.until(lambda: self.status() == 'confirmed'))
        self.assert_nothing_below(gate)
        body = self.answer()
        first = body['data'][-1]
        self.assertEqual((first['slot'], first['kind']), (gate, 'first_known'))
        self.assertEqual((body['data'][0]['reserve_a'], body['data'][0]['reserve_b']), tuple(map(str, self.true)))
        self.assertEqual((body['replay']['start']['from'], body['replay']['start']['from_slot']), ('later', gate))


class WalkBarrierTests(unittest.TestCase):
    """In the backward walk a gate is a barrier, and the walk says where it stopped."""

    def setUp(self):
        self.context = Synthetic()
        self.index = self.context.__enter__()
        self.addCleanup(self.context.__exit__, None, None, None)
        for _ in range(8):
            self.index.block([])

    def walk(self, gates=(), calls=()):
        """walk_back from a read at block 8 over swaps put directly: the true state is 10**15 on each
        side at block 1, a sell of 10**13 at block 2, a gate at block 4 that adds 777 raw units of
        XRS, and a sell of 10**13 at block 6."""
        pool, db = 'lp_w_xrs_pool', self.index.db
        sells = [(2, 's2'), (6, 's6')]
        state = (10**15, 10**15)
        with history.atomic(db):
            for slot, signature in sells:
                db.execute("INSERT INTO pool_call VALUES(?,?,0,0,?,'swap_a_to_b',?,'confirmed')",
                           (pool, slot, signature, json.dumps({'amount': 10**13, 'min_output': 0})))
            for slot, position, ident, outcome in gates:
                db.execute("INSERT INTO pool_gate VALUES(?,?,?,0,'g','launch_call',?,0)", (ident, slot, position, outcome))
            for slot, method in calls:
                db.execute("INSERT INTO pool_call VALUES(?,?,0,0,'c',?,NULL,'confirmed')", (pool, slot, method))
        rows = [dict(r) for r in db.execute('SELECT * FROM pool_call WHERE pool_id=? ORDER BY slot', (pool,))]
        state = tokens.forward_step(state, rows[0], 30)
        state = (state[0], state[1] + 777)
        state = tokens.forward_step(state, rows[-1], 30)
        read = {'lo_slot': 8, 'reserve_a': str(state[0]), 'reserve_b': str(state[1]), 'fee_bps': 30}
        return tokens.walk_back(db, pool, (1, -1, -1), read, 30, tokens.ANCHOR_STEPS, True)

    def test_the_walk_stops_at_the_last_gate_before_the_read_and_never_steps_over_it(self):
        for ident in ('lp_w_xrs_pool', tokens.EVERY_LAUNCH_POOL):
            with self.subTest(ident=ident):
                with history.atomic(self.index.db):
                    self.index.db.execute('DELETE FROM pool_call')
                    self.index.db.execute('DELETE FROM pool_gate')
                result = self.walk(gates=[(4, 0, ident, 'confirmed'), (3, 0, ident, 'confirmed')])
                self.assertFalse(result.get('contradiction'))
                self.assertEqual((result['reached'], result['stop_key'], [c['slot'] for c in result['calls']]),
                                 (False, (4, 0, 0), [6]))

    def test_a_failed_gate_is_no_barrier(self):
        result = self.walk(gates=[(4, 0, 'lp_w_xrs_pool', 'failed')])
        self.assertEqual((result['reached'], result['stop_key'], [c['slot'] for c in result['calls']]), (True, None, [2, 6]))

    def test_a_call_the_walk_cannot_step_back_over_is_where_it_stopped(self):
        result = self.walk(gates=[(3, 0, 'lp_w_xrs_pool', 'confirmed')], calls=[(5, 'remove_liquidity')])
        self.assertEqual((result['reached'], result['stop_key'], [c['slot'] for c in result['calls']]),
                         (False, (5, 0, 0), [6]))


class LaunchPoolInvalidationTests(LaunchPoolTests):
    def proven(self):
        return LaunchPoolGateTests.proven(self)

    def test_a_reorganisation_below_the_proving_read_unserves_the_pool_in_the_same_refresh(self):
        self.finish_launch()
        self.assertTrue(self.until(lambda: self.status() == 'derived'))
        self.assertEqual(len(self.answer()['data']), 1)
        derive_hi = self.query('SELECT derive_hi FROM pool_anchor WHERE pool_id=?', (self.pool_id,))[0][0]
        # The new blocks hold a swap inside the proving read's window: on them, that read proves nothing.
        swap = self.swap('b', SMALL_BUY)
        self.node_state()
        self.grow(range(derive_hi, self.tip() + 2), {derive_hi: [swap]}, keep=derive_hi - 1, branch=21)
        body = self.answer()
        self.assertEqual((body['data'], body['replay']['stopped_reason'], body['replay']['start']), ([], 'not_proven', None))
        self.assertEqual(self.query('SELECT status FROM pool_anchor WHERE pool_id=?', (self.pool_id,)), [('walking',)])

    def test_a_reorganisation_that_replaces_a_reads_last_block_judges_it_again_and_keeps_it(self):
        self.finish_launch()
        self.assertTrue(self.until(lambda: self.status() == 'derived'))
        read = self.query("SELECT obs_id,hi_slot,hi_hash FROM pool_obs WHERE pool_id=? AND verdict='clean' ORDER BY hi_slot DESC LIMIT 1",
                          (self.pool_id,))[0]
        self.node_state()
        self.grow(range(read[1] - 1, self.tip() + 1), keep=read[1] - 2, branch=22)
        found = self.query('SELECT verdict,hi_hash FROM pool_obs WHERE obs_id=?', (read[0],))
        self.assertEqual(len(found), 1)
        self.assertNotEqual(found[0], ('clean', read[2]))

    def test_a_wire_rebuilt_with_the_same_version_works_every_proof_out_again(self):
        self.proven()
        epoch = self.state()['epoch']
        db = sqlite3.connect(self.fixture.index_path)
        with db:
            state = json.loads(db.execute("SELECT value FROM metadata WHERE key='tokens_wire_state'").fetchone()[0])
            db.execute("UPDATE metadata SET value=? WHERE key='tokens_wire_state'",
                       (history.canonical({**state, 'through_hash': 'replaced'}),))
        db.close()
        self.block()
        self.assertEqual(self.state()['epoch'], epoch + 1)
        self.assertTrue(self.until(lambda: self.status() == 'confirmed' and len(self.answer()['data']) == 2))
        self.assertEqual(self.query('SELECT epoch FROM pool_anchor WHERE pool_id=?', (self.pool_id,)), [(epoch + 1,)])

    def test_a_fault_in_the_anchor_keeper_keeps_the_reads_and_marks_it_unavailable(self):
        self.finish_launch()
        with patch.object(tokens, 'verdicts', side_effect=RuntimeError('fault')):
            self.quiet(3)
            self.assertEqual(self.get('/history/coverage')['coverage']['tokens']['anchors']['status'], 'unavailable')
        kept_reads = self.query('SELECT count(*) FROM pool_obs WHERE pool_id=?', (self.pool_id,))[0][0]
        self.assertGreater(kept_reads, 0)
        self.quiet(1)
        self.assertEqual(self.get('/history/coverage')['coverage']['tokens']['anchors']['status'], 'ready')
        self.assertTrue(self.until(lambda: self.status() == 'derived'))


class NodeSlotTests(unittest.TestCase):
    def test_the_nodes_slot_is_read_first_even_from_a_slow_node(self):
        with Synthetic() as index:
            index.block([])
            node = FakeNode()
            node.current = lambda: 1

            def slow(path, timeout=None):
                time.sleep(0.6)
                return node(path, timeout)
            staged = tokens.read_node(index, slow)
            self.assertEqual(staged[0], {'read': 'stats', 'slot': 1, 'tip': 1})
            self.assertEqual(node.calls[0], '/v2/stats')

    def test_no_pool_read_is_kept_without_the_nodes_slot_or_with_one_behind_the_ledger(self):
        with Synthetic() as index:
            for _ in range(10):
                index.block([])
            node = FakeNode()
            node.pool('lp_x_xrs_pool', 'lp_x', 'xrs_native', 5, 5)
            with history.atomic(index.db):
                index.db.execute("INSERT INTO pool_anchor(pool_id,status) VALUES('lp_x_xrs_pool','walking')")
            for current, kept in ((None, 0), (7, 0), (8, 1)):
                node.current = lambda: current
                staged = tokens.read_node(index, node)
                with history.atomic(index.db):
                    index.db.execute('DELETE FROM pool_obs')
                    tokens.update_token_mirror(index, staged)
                self.assertEqual(index.db.execute('SELECT count(*) FROM pool_obs').fetchone()[0], kept, current)
            self.assertEqual(tuple(index.db.execute('SELECT lo_slot,node_slot FROM pool_obs').fetchone()), (6, 8))


class DivergenceTests(LaunchPoolTests):
    """pool_ab, a deployed pool, read by the node while a change no call shows is made to it."""

    def setUp(self):
        super().setUp()
        self.pool_id = 'pool_ab'
        self.true = [1_001_000, 500]
        self.view = list(self.true)
        self.patcher = patch.object(tokens, 'MATCH_SLOTS', 0)
        self.patcher.start()
        self.addCleanup(self.patcher.stop)

    def trade(self, side, amount):
        given, taken = (0, 1) if side == 'a' else (1, 0)
        out = tokens.swap_output(self.view[given], self.view[taken], amount, 30)
        self.view[given] += amount
        self.view[taken] -= out
        return self.swap(side, amount)

    def check(self):
        return self.query('SELECT disagreements,diverged FROM pool_check WHERE pool_id=?', (self.pool_id,))[0]

    def matched(self):
        found = self.query('SELECT match_hi FROM pool_check WHERE pool_id=?', (self.pool_id,))
        return found[0][0] if found else None

    def test_one_disagreeing_read_is_only_counted(self):
        self.block(self.trade('a', 5000))
        self.assertTrue(self.until(lambda: self.matched() is not None))
        self.true[0] += 999
        self.block(self.trade('a', 5000))
        self.assertTrue(self.until(lambda: self.check()[0] >= 1))
        self.assertEqual((self.check()[1], self.answer()['replay']['status']), (0, 'running'))
        first = self.matched()
        self.true = list(self.view)
        self.block(self.trade('a', 5000))
        self.assertTrue(self.until(lambda: self.matched() > first))
        self.assertEqual(self.check()[1], 0)
        body = self.answer()
        self.assertEqual(body['replay']['status'], 'running')
        self.assertEqual((body['data'][0]['reserve_a'], body['data'][0]['reserve_b']), tuple(map(str, self.view)))

    def test_two_reads_that_agree_with_each_other_and_not_the_replay_stop_it_and_a_later_match_resumes_it(self):
        self.block(self.trade('a', 5000))
        self.assertTrue(self.until(lambda: self.matched() is not None))
        matched = self.matched()
        self.true[0] += 999
        self.block(self.trade('a', 5000))
        self.assertTrue(self.until(lambda: self.check()[0] >= 1))
        self.assertEqual(self.check()[1], 0)
        self.assertEqual(self.answer()['replay']['status'], 'running')
        self.block(self.trade('a', 400_000_000))
        self.assertTrue(self.until(lambda: self.check()[1] == 1))
        body = self.answer()
        self.assertEqual((body['replay']['status'], body['replay']['stopped_reason']), ('stopped', 'node_disagrees'))
        self.assertTrue(all(r['slot'] <= matched for r in body['data']))
        # The node comes back to what the calls give: the replay goes on by itself.
        self.true = list(self.view)
        self.block(self.trade('b', 3))
        self.assertTrue(self.until(lambda: self.answer()['replay']['status'] == 'running'))
        self.assertEqual(self.check()[1], 0)
        body = self.answer()
        self.assertEqual((body['data'][0]['reserve_a'], body['data'][0]['reserve_b']), tuple(map(str, self.view)))


class ChangedArithmeticTests(LaunchPoolTests):
    def test_swaps_that_take_more_than_the_pools_fee_are_never_served_and_end_unprovable(self):
        # A creator reward taken from every swap: the node's reserves follow another rule.
        self.rule = lambda rin, rout, x, fee: tokens.swap_output(rin, rout, x, fee + 100)
        self.finish_launch()
        self.block(self.swap('a', BIG_SELL))
        for _ in range(12):
            self.block(self.swap('b', 10**13))
            for _ in range(7):
                body = self.answer()
                self.assertEqual(body['data'], [])
                self.assertTrue(body['replay'] is None or body['replay']['start'] is None)
                self.block()
            if self.anchor()[0] == 'unprovable':
                break
        self.assertEqual(self.anchor()[:2], ('unprovable', 'node_disagrees'))
        body = self.answer()
        self.assertEqual((body['data'], body['replay']['stopped_reason']), ([], 'node_disagrees'))
        self.assertEqual(self.get('/history/coverage')['coverage']['tokens']['anchors']['unprovable'], 1)


SPAM = [tx(500 + n, 16, call('lp_spam_xrs_pool', 'swap_a_to_b', {'amount': 1, 'min_output': 0})) for n in range(12)]


class PriorityReceiptTests(TokenService):
    first = {**FIRST, 7: SPAM}

    @unstarted
    def test_calls_to_a_launch_pools_id_that_is_not_bound_never_come_first(self):
        calls = []

        def fetch(signature, slot, **kwargs):
            calls.append(slot)
            return {'receipt': None, 'block': None}
        self.service.fetch_receipt = fetch
        self.fixture.start()
        self.service.refresh()
        calls.clear()
        self.service.refresh()
        # The token and pool instructions waiting on an outcome come first; the spam only in the
        # ordinary rotation of four.
        self.assertEqual(sorted(calls[:6]), [3, 3, 4, 5, 6, 8])
        self.assertLessEqual(calls.count(7), cloud.RECEIPT_ROTATION)


class AnchorBudgetTests(unittest.TestCase):
    def test_five_thousand_pools_to_bind_and_walk_take_a_bounded_step_a_refresh(self):
        with Synthetic() as index:
            for _ in range(3):
                index.block([])
            db = index.db
            with history.atomic(db):
                tokens.update_token_wire(index)
                db.executemany("INSERT INTO pool_anchor(pool_id,status,bound_slot,bound_position,bound_ix,epoch,rules_version) "
                               'VALUES(?,?,1,-1,-1,1,?)', [('lp_p%04d_xrs_pool' % n, 'binding' if n % 2 else 'walking',
                                                            tokens.ANCHOR_RULES) for n in range(5000)])
                db.executemany("INSERT INTO pool_obs(pool_id,refresh,source,lo_slot,hi_slot,node_slot,token_a,token_b,fee_bps,"
                               "reserve_a,reserve_b,verdict,hi_hash) VALUES(?,1,'list',2,3,3,'a','b',30,'5','5','clean',?)",
                               [('lp_p%04d_xrs_pool' % n, tokens.block_hash_at(db, 3)) for n in range(0, 5000, 2)])
                db.execute("UPDATE metadata SET value=json_set(value,'$.epoch',1) WHERE key='tokens_wire_state'")
                db.execute("INSERT OR REPLACE INTO metadata VALUES('tokens_mirror_state',?)", (history.canonical(
                    {'serving_generation': 1, 'generation': 1}),))
            started = time.monotonic()
            with history.atomic(db):
                tokens.update_pool_anchors(index)
            self.assertLess(time.monotonic() - started, 2 * tokens.ANCHOR_SECONDS + 0.5)
            statuses = dict(db.execute('SELECT status,count(*) FROM pool_anchor GROUP BY status').fetchall())
            self.assertLessEqual(5000 - statuses.get('binding', 0) - statuses.get('walking', 0), 2 * tokens.ANCHOR_POOLS)

    def stuck_pools_then_one_that_can_go_on(self, stuck_status):
        """Eight launch pools that cannot go on (stuck_status), added first, then a quiet pool with
        a clean read and one swap since its lower bound."""
        synthetic = Synthetic()
        index = synthetic.__enter__()
        self.addCleanup(synthetic.__exit__, None, None, None)
        for _ in range(5):
            index.block([])
        db = index.db
        with history.atomic(db):
            tokens.update_token_wire(index)
            epoch = json.loads(index.meta('tokens_wire_state'))['epoch']
            db.executemany("INSERT INTO pool_anchor(pool_id,status,bound_slot,bound_position,bound_ix,epoch,rules_version,launch_id) "
                           'VALUES(?,?,1,-1,-1,?,?,?)', [('lp_busy%d_xrs_pool' % n, stuck_status, epoch, tokens.ANCHOR_RULES, 'busy%d' % n)
                                                       for n in range(8)]
                           + [('lp_quiet_xrs_pool', 'walking', epoch, tokens.ANCHOR_RULES, 'quiet')])
            if stuck_status == 'binding':
                # Each busy pool has a deploy to its ID whose outcome is not known: binding waits for it.
                for n in range(8):
                    db.execute("INSERT INTO launch(contract_id,generation,contract_type,finalized,dex_pool_id,token_id,total_supply,"
                               "xrs_collected,read_at_slot) VALUES(?,1,'Launchpad',1,?,?,'5','5',1)", ('busy%d' % n, 'lp_busy%d_xrs_pool' % n, 'lp_busy%d' % n))
                    db.execute("INSERT INTO pool_registry(pool_id,generation,token_a,token_b,fee_bps,owner,created_slot,read_at_slot) "
                               "VALUES(?,1,?,'xrs_native',30,?,2,1)", ('lp_busy%d_xrs_pool' % n, 'lp_busy%d' % n, tokens.LAUNCH_HOLDER))
                    db.execute("INSERT INTO call_index VALUES(?,1,0,0,'d','deploy','unknown')", ('lp_busy%d_xrs_pool' % n,))
            db.execute("INSERT INTO pool_obs(pool_id,refresh,source,lo_slot,hi_slot,node_slot,token_a,token_b,fee_bps,reserve_a,reserve_b,"
                       "verdict,hi_hash) VALUES('lp_quiet_xrs_pool',1,'list',3,4,3,'lp_quiet','xrs_native',30,'1000000','1000000','clean',?)",
                       (tokens.block_hash_at(db, 4),))
            db.execute("INSERT INTO pool_call VALUES('lp_quiet_xrs_pool',2,0,0,'s2','swap_a_to_b',?,'confirmed')",
                       (json.dumps({'amount': 10**4, 'min_output': 0}),))
            db.execute("INSERT OR REPLACE INTO metadata VALUES('tokens_mirror_state',?)", (history.canonical(
                {'serving_generation': 1, 'generation': 1}),))
        return index

    def test_eight_walking_pools_with_no_clean_read_never_keep_another_pool_from_being_worked_out(self):
        index = self.stuck_pools_then_one_that_can_go_on('walking')
        for _ in range(2):
            with history.atomic(index.db):
                tokens.update_pool_anchors(index)
        self.assertEqual(index.db.execute("SELECT status,from_kind FROM pool_anchor WHERE pool_id='lp_quiet_xrs_pool'").fetchone()[:],
                         ('derived', 'later'))

    def test_eight_pools_whose_binding_waits_never_keep_another_pool_from_being_bound(self):
        index = self.stuck_pools_then_one_that_can_go_on('binding')
        db = index.db
        with history.atomic(db):
            db.execute("UPDATE pool_anchor SET status='recheck' WHERE pool_id='lp_quiet_xrs_pool'")
        for _ in range(2):
            with history.atomic(db):
                tokens.update_pool_anchors(index)
        self.assertEqual(db.execute("SELECT count(*) FROM pool_anchor WHERE status='binding'").fetchone()[0], 8)
        self.assertNotEqual(db.execute("SELECT status FROM pool_anchor WHERE pool_id='lp_quiet_xrs_pool'").fetchone()[0], 'recheck')

    def test_a_walk_takes_at_most_the_step_budget(self):
        with Synthetic() as index:
            index.block([])
            db = index.db
            calls = [{'method': 'swap_a_to_b', 'args': json.dumps({'amount': 0, 'min_output': 0}), 'outcome': 'confirmed',
                      'slot': 1, 'position': n, 'ix': 0} for n in range(30_000)]
            with history.atomic(db):
                db.executemany("INSERT INTO pool_call VALUES('p',?,?,0,?,?,?,?)", [
                    (c['slot'], c['position'], 's%d' % c['position'], c['method'], c['args'], c['outcome']) for c in calls])
            read = {'lo_slot': 2, 'reserve_a': str(10**15), 'reserve_b': str(10**15), 'fee_bps': 30}
            result = tokens.walk_back(db, 'p', (0, -1, -1), read, 30, tokens.ANCHOR_STEPS, True)
            self.assertLessEqual(result['steps'], tokens.ANCHOR_STEPS)
            self.assertFalse(result['reached'])
            self.assertIsNone(tokens.walk_back(db, 'p', (0, -1, -1), read, 30, 1000, False))

    def test_a_walk_whose_first_swap_spreads_the_states_replays_them_forward_within_the_refresh_deadline(self):
        with Synthetic() as index:
            for _ in range(2):
                index.block([])
            db = index.db
            swap = lambda method, amount, position: {'method': method, 'args': json.dumps({'amount': amount, 'min_output': 0}),
                                                     'outcome': 'confirmed', 'slot': 1, 'position': position, 'ix': 0}
            # One large swap on the thin side leaves dozens of states that could have come before it;
            # 19,000 small ones follow, each leaving one.
            calls = [swap('swap_a_to_b', 45 * 10**6, 0)] + [swap('swap_b_to_a', 10**4, n + 1) for n in range(19_000)]
            state = (10**6, 10**15)
            for value in calls:
                state = tokens.forward_step(state, value, 30)
            with history.atomic(db):
                db.executemany("INSERT INTO pool_call VALUES('p',?,?,0,?,?,?,?)", [
                    (c['slot'], c['position'], 's%d' % c['position'], c['method'], c['args'], c['outcome']) for c in calls])
            read = {'lo_slot': 2, 'reserve_a': str(state[0]), 'reserve_b': str(state[1]), 'fee_bps': 30}
            started = time.monotonic()
            result = tokens.walk_back(db, 'p', (0, -1, -1), read, 30, tokens.ANCHOR_STEPS, True)
            self.assertLess(time.monotonic() - started, tokens.ANCHOR_SECONDS + 0.5)
            self.assertTrue(result['reached'])
            self.assertEqual((len(result['members']), result['m']), (45, 1))
            self.assertLessEqual(result['steps'], tokens.ANCHOR_STEPS)
            self.assertEqual(tokens.forward(result['state'], result['calls'][1:], 30), state)
            # A deadline already gone ends a walk that is to be taken again.
            self.assertIsNone(tokens.walk_back(db, 'p', (0, -1, -1), read, 30, tokens.ANCHOR_STEPS, False, time.monotonic() - 1))

    def test_binding_a_pool_sent_300000_moves_gates_only_its_launchs_instructions_and_stays_in_the_refresh_deadline(self):
        with Synthetic() as index:
            for _ in range(3):
                index.block([])
            db = index.db
            pool, launch = 'lp_big_xrs_pool', 'big'
            with history.atomic(db):
                db.execute("INSERT INTO pool_anchor(pool_id,status) VALUES(?,'binding')", (pool,))
                db.execute("INSERT INTO launch(contract_id,generation,token_id,finalized,dex_pool_id,read_at_slot,contract_type,total_supply,"
                           "xrs_collected) VALUES(?,1,'lp_big',1,?,1,'Launchpad','100','100')", (launch, pool))
                db.execute("INSERT INTO pool_registry(pool_id,generation,token_a,token_b,read_at_slot,created_slot,owner) "
                           "VALUES(?,1,'lp_big','xrs_native',1,2,?)", (pool, tokens.LAUNCH_HOLDER))
                # Sends to the pool's ID, each gated at ingest as it came in.
                moves = [(pool, 1 + n // 1000, n % 1000, 's%d' % n) for n in range(300_000)]
                db.executemany("INSERT INTO call_index VALUES(?,?,?,0,?,'move','confirmed')", moves)
                db.executemany("INSERT INTO pool_gate VALUES(?,?,?,0,?,'pool_move','confirmed',0)", moves)
                # The launch's own instructions: before G, and at or after it.
                db.executemany("INSERT INTO call_index VALUES(?,?,?,0,?,?,?)", [
                    (launch, 1, 2000, 'early', 'call', 'confirmed'), (launch, 2, 2000, 'graduate', 'call', 'confirmed'),
                    (launch, 3, 2000, 'claim', 'call', 'confirmed'), (launch, 4, 2000, 'sent', 'move', 'confirmed'),
                    (launch, 5, 2000, 'deploy', 'deploy', 'failed')])
            anchor = db.execute('SELECT * FROM pool_anchor').fetchone()
            started = time.monotonic()
            with history.atomic(db):
                self.assertTrue(tokens.bind(db, anchor, 1, 10**6, 1))
            self.assertLess(time.monotonic() - started, tokens.ANCHOR_SECONDS)
            self.assertEqual([tuple(row) for row in db.execute("SELECT signature,kind FROM pool_gate WHERE kind!='pool_move' ORDER BY slot")],
                             [('graduate', 'launch_call'), ('claim', 'launch_call'), ('sent', 'launch_move')])

    def test_at_most_64_pool_reads_are_kept_a_refresh_and_three_waiting_a_pool(self):
        with Synthetic() as index:
            for _ in range(5):
                index.block([])
            db = index.db
            with history.atomic(db):
                db.executemany("INSERT INTO pool_anchor(pool_id,status) VALUES(?,'walking')", [('lp_q%03d_xrs_pool' % n,) for n in range(200)])
                rows = [('list', {'pool_id': 'lp_q%03d_xrs_pool' % (n % 200), 'token_a': 'lp_q', 'token_b': 'xrs_native',
                                  'reserve_a': 5, 'reserve_b': 5, 'fee_bps': 30}) for n in range(1000)]
                kept = tokens.keep_observations(db, {'slot': 5, 'tip': 5}, rows, 1, 5)
                self.assertEqual(kept, tokens.OBS_PER_REFRESH)
                for refresh in range(2, 8):
                    tokens.keep_observations(db, {'slot': 5, 'tip': 5}, rows[:1], refresh, 5)
            self.assertEqual(db.execute("SELECT count(*) FROM pool_obs WHERE pool_id='lp_q000_xrs_pool'").fetchone()[0],
                             tokens.OBS_PENDING_PER_POOL)

class GateCostTests(unittest.TestCase):
    """Gates of every launch pool (wXRS moved from the launchpad's holder) cost each pool
    only the gates ahead of it, however many came before."""

    POOL = 'lp_c_xrs_pool'

    def setUp(self):
        self.context = Synthetic()
        self.index = self.context.__enter__()
        self.addCleanup(self.context.__exit__, None, None, None)
        for _ in range(12):
            self.index.block([])
        self.db = self.index.db
        with history.atomic(self.db):
            self.db.execute("INSERT INTO pool_replay(pool_id,status,through_slot,through_position,through_ix,waiting_signature,"
                            "token_a,token_b,fee_bps,reserve_a,reserve_b,last_event_slot,pending,waiting_for,proof) VALUES(?,'waiting',"
                            "1,0,0,'g','a','b',30,'5','7',1,0,'check','confirmed')", (self.POOL,))
            # 5,000 moves from the holder in block 2, one in block 9, and one of the pool's own in block 3.
            self.db.executemany("INSERT INTO pool_gate VALUES('*',2,?,0,'g','holder_move','confirmed',0)", [(n,) for n in range(5000)])
            self.db.execute("INSERT INTO pool_gate VALUES('*',9,0,0,'h','holder_move','confirmed',0)")
            self.db.execute("INSERT INTO pool_gate VALUES(?,3,0,0,'l','launch_call','confirmed',0)", (self.POOL,))

    def steps(self, work):
        count = [0]

        def tick():
            count[0] += 1
        self.db.set_progress_handler(tick, 100)
        try:
            result = work()
        finally:
            self.db.set_progress_handler(None, 100)
        return result, count[0] * 100

    def replay(self):
        return self.db.execute('SELECT * FROM pool_replay WHERE pool_id=?', (self.POOL,)).fetchone()

    def test_clearing_keeps_one_range_and_never_copies_or_reads_the_cleared_gates_again(self):
        with history.atomic(self.db):
            tokens.clear_gates(self.db, self.POOL, self.replay(), 5)
        self.assertEqual(self.db.execute('SELECT count(*) FROM pool_gate WHERE pool_id=?', (self.POOL,)).fetchone()[0], 1)
        self.assertEqual(self.db.execute('SELECT cleared FROM pool_gate WHERE pool_id=?', (self.POOL,)).fetchone()[0], 1)
        gate, cost = self.steps(lambda: tokens.next_gate(self.db, self.POOL, (1, 0, 0)))
        self.assertEqual(tokens.key_of(gate), (9, 0, 0))
        self.assertLess(cost, 2000)
        # A pool with no range kept still sees every one of them.
        self.assertEqual(len(tokens.gates_between(self.db, 'lp_other_xrs_pool', (1, 0, 0), (5, -1, -1))), 5000)
        # The next clearing from inside the range makes one range of both.
        with history.atomic(self.db):
            self.db.execute('UPDATE pool_replay SET through_slot=4 WHERE pool_id=?', (self.POOL,))
            tokens.clear_gates(self.db, self.POOL, self.replay(), 11)
        self.assertEqual(tokens.cleared_range(self.db, self.POOL), ((1, 0, 0), 11))
        self.assertIsNone(tokens.next_gate(self.db, self.POOL, (1, 0, 0)))

    def test_a_reorganisation_ends_the_cleared_range_at_the_kept_blocks_and_a_withdrawn_proof_drops_it(self):
        with history.atomic(self.db):
            tokens.clear_gates(self.db, self.POOL, self.replay(), 11)
            tokens.reorganised(self.db, 8)
        self.assertEqual(tokens.cleared_range(self.db, self.POOL), ((1, 0, 0), 9))
        self.assertEqual(tokens.key_of(tokens.next_gate(self.db, self.POOL, (1, 0, 0))), (9, 0, 0))
        with history.atomic(self.db):
            tokens.unserve(self.db, self.POOL)
        self.assertIsNone(tokens.cleared_range(self.db, self.POOL))
        self.assertEqual(self.db.execute('SELECT cleared FROM pool_gate WHERE pool_id=?', (self.POOL,)).fetchone()[0], 0)

    def test_a_run_of_moves_from_the_holder_marks_each_running_replay_once(self):
        with history.atomic(self.db):
            self.db.executemany("INSERT INTO pool_replay(pool_id,status,last_event_slot,pending,proof) VALUES(?,'running',1,0,'confirmed')",
                                [('lp_m%04d_xrs_pool' % n,) for n in range(3000)])
            tokens.add_gate(self.db, '*', 10, 0, 0, 'm0', 'holder_move', 'confirmed')
            self.assertEqual(self.db.execute("SELECT count(*) FROM pool_replay WHERE pending=1 AND pool_id LIKE 'lp_m%'").fetchone()[0],
                             3000)
            _, cost = self.steps(lambda: tokens.add_gate(self.db, '*', 10, 1, 0, 'm1', 'holder_move', 'confirmed'))
        self.assertLess(cost, 2000)


class UnjudgedReadTests(unittest.TestCase):
    """Clean reads a replay has not reached yet (its calls wait on an outcome) are judged later."""

    def setUp(self):
        self.context = Synthetic()
        self.index = self.context.__enter__()
        self.addCleanup(self.context.__exit__, None, None, None)
        for _ in range(12):
            self.index.block([])
        db = self.index.db
        with history.atomic(db):
            tokens.update_token_wire(self.index)
            db.execute("UPDATE metadata SET value=json_set(value,'$.epoch',1) WHERE key='tokens_wire_state'")
            # pool_stuck waits on a call whose outcome never arrives; pool_ok has passed every call.
            db.execute("INSERT INTO pool_replay(pool_id,status,through_slot,through_position,through_ix,waiting_signature,token_a,"
                       "token_b,fee_bps,reserve_a,reserve_b,last_event_slot,pending,waiting_for) VALUES('pool_stuck','waiting',1,0,0,"
                       "'u','a','b',30,'5','7',2,0,'outcome')")
            db.execute("INSERT INTO pool_call VALUES('pool_stuck',2,0,0,'u','swap_a_to_b',NULL,'unknown')")
            db.execute("INSERT INTO pool_replay(pool_id,status,through_slot,through_position,through_ix,token_a,token_b,fee_bps,"
                       "reserve_a,reserve_b,last_event_slot,pending) VALUES('pool_ok','running',1,0,0,'a','b',30,'5','7',1,0)")
            db.execute("INSERT INTO pool_event VALUES('pool_ok',1,0,0,'d','pool_created',NULL,NULL,'5','7',NULL)")

    def read(self, pool, lo, verdict='clean'):
        db = self.index.db
        with history.atomic(db):
            return db.execute("INSERT INTO pool_obs(pool_id,refresh,source,lo_slot,hi_slot,node_slot,token_a,token_b,fee_bps,reserve_a,"
                              "reserve_b,verdict,hi_hash) VALUES(?,?,'list',?,?,?,'a','b',30,'5','7',?,?)",
                              (pool, lo, lo, lo + 1, lo, verdict, tokens.block_hash_at(db, lo + 1))).lastrowid

    def test_reads_a_replay_has_not_reached_never_keep_another_pools_read_from_being_judged(self):
        for lo in (3, 4, 5):
            self.read('pool_stuck', lo)
        ok = self.read('pool_ok', 6)
        with patch.object(tokens, 'CHECKS', 2):
            for _ in range(3):
                with history.atomic(self.index.db):
                    tokens.update_pool_anchors(self.index, budget=5)
        db = self.index.db
        self.assertEqual(db.execute('SELECT role FROM pool_obs WHERE obs_id=?', (ok,)).fetchone()[0], 'match')
        self.assertEqual(db.execute("SELECT count(*) FROM pool_obs WHERE pool_id='pool_stuck' AND role IS NULL").fetchone()[0], 3)

    def test_clean_reads_not_judged_yet_count_toward_the_reads_a_pool_keeps(self):
        for lo in (3, 4, 5):
            self.read('pool_stuck', lo)
        db = self.index.db
        with history.atomic(db):
            db.execute("INSERT INTO pool_check(pool_id) VALUES('pool_stuck')")
            for refresh in range(10):
                tokens.keep_observations(db, {'slot': 12, 'tip': 12}, [('list', {
                    'pool_id': 'pool_stuck', 'token_a': 'a', 'token_b': 'b', 'reserve_a': 5, 'reserve_b': 7, 'fee_bps': 30})],
                    20 + refresh, 12)
        rows = db.execute("SELECT verdict FROM pool_obs WHERE pool_id='pool_stuck' AND (verdict='pending' OR role IS NULL)").fetchall()
        self.assertEqual(len(rows), tokens.OBS_PENDING_PER_POOL)


class AnchorReadTests(unittest.TestCase):
    """How a node read of a pool is judged, over blocks and calls put directly."""

    def setUp(self):
        self.context = Synthetic()
        self.index = self.context.__enter__()
        self.addCleanup(self.context.__exit__, None, None, None)
        for _ in range(12):
            self.index.block([])

    def read(self, refresh, lo, hi, a='5', b='7'):
        with history.atomic(self.index.db):
            return self.index.db.execute("INSERT INTO pool_obs(pool_id,refresh,source,lo_slot,hi_slot,node_slot,token_a,token_b,"
                                         "fee_bps,reserve_a,reserve_b,verdict) VALUES('lp_r_xrs_pool',?,'list',?,?,?,'lp_r',"
                                         "'xrs_native',30,?,?,'pending')", (refresh, lo, hi, lo + 2, a, b)).lastrowid

    def verdicts(self):
        with history.atomic(self.index.db):
            tokens.verdicts(self.index.db, 12, 128)
        return [r[0] for r in self.index.db.execute('SELECT verdict FROM pool_obs ORDER BY obs_id')]

    def test_two_reads_of_a_pool_in_one_refresh_that_differ_are_both_void(self):
        self.read(1, 2, 6)
        self.read(1, 2, 6, b='8')
        self.read(2, 3, 7)
        self.read(2, 3, 7)
        self.assertEqual(self.verdicts(), ['void', 'void', 'clean', 'clean'])

    def test_a_read_with_a_call_of_the_pool_in_its_window_proves_nothing(self):
        with history.atomic(self.index.db):
            self.index.db.execute("INSERT INTO pool_call VALUES('lp_r_xrs_pool',5,0,0,'s','swap_a_to_b',NULL,'confirmed')")
            self.index.db.execute("INSERT INTO pool_call VALUES('lp_r_xrs_pool',9,0,0,'t','swap_a_to_b',NULL,'unknown')")
            self.index.db.execute("INSERT INTO pool_gate VALUES('*',11,0,0,'u','holder_move','confirmed',0)")
        self.read(1, 2, 6)
        self.read(2, 7, 10)
        self.read(3, 6, 8)
        self.read(4, 10, 12)
        self.assertEqual(self.verdicts(), ['busy', 'pending', 'clean', 'busy'])

    def test_a_pool_keeps_only_its_earliest_held_reads(self):
        for n in range(6):
            obs = self.read(n + 1, 2 + n, 3 + n)
            with history.atomic(self.index.db):
                self.index.db.execute("UPDATE pool_obs SET verdict='clean',role='held' WHERE obs_id=?", (obs,))
        with history.atomic(self.index.db):
            tokens.prune(self.index.db, tokens.OBS_PRUNE)
        self.assertEqual([r[0] for r in self.index.db.execute('SELECT lo_slot FROM pool_obs ORDER BY lo_slot')],
                         [2, 3, 4][:tokens.OBS_PENDING_PER_POOL])

if __name__ == '__main__':
    unittest.main()

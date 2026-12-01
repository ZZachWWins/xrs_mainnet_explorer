"""Kept daily summary: synthetic public history over two UTC days only."""
import base64
import json
import sqlite3
import struct
import unittest
from unittest.mock import patch

import cloud_archive as cloud
import history_index as history
import test_cloud_archive_independent as fixtures
import token_tables
from wire import b58, decode, encode, merkle, short, work_hash

# 2026-11-24T00:00:00Z. Slots 1-3 fall on 23 November, slots 4-8 on 24 November.
MIDNIGHT = 1_795_478_400_000
PROPOSER_A, PROPOSER_B = [1] * 32, [2] * 32


def stamp(slot):
    return MIDNIGHT + (slot - 4) * 1000


def transaction(signature, signer, variant, amount, token=None):
    vec = lambda values: [list(short(len(values))), *values]
    string = lambda value: struct.pack('<Q', len(value)) + value.encode()
    sender, recipient = b58(bytes([signer]) * 32), b58(bytes([signer + 100]) * 32)
    data = struct.pack('<I', variant) + (string(token) if variant == 1 else b'')
    data += string(sender) + string(recipient) + struct.pack('<Q', amount)
    return {'signatures': vec([list(bytes([signature]) * 64)]), 'message': {
        'header': {'num_required_signatures': 1, 'num_readonly_signed_accounts': 0,
                   'num_readonly_unsigned_accounts': 0},
        'account_keys': vec([list(bytes([signer]) * 32)]), 'recent_blockhash': [0] * 32,
        'instructions': vec([{'program_id_index': 0, 'accounts': vec([]), 'data': vec(list(data))}])}}


FIRST_CHAIN = {
    1: [transaction(21, 10, 11, 2**53 + 7)],
    3: [transaction(22, 11, 1, 9, 'xeris_usdc')],
    4: [transaction(23, 10, 11, 5), transaction(24, 12, 11, 7)],
    7: [transaction(25, 13, 11, 2**60)],
}


def dated_blocks(slots, parent=None, branch=1, txs=None, when=stamp):
    result, previous = [], [] if parent is None else parent
    for slot in slots:
        body = list((txs or {}).get(slot, []))
        wires = [base64.b64decode(encode(tx), validate=True) for tx in body]
        record = {'slot': slot, 'nonce': branch, 'poh_timestamp': when(slot),
                  'proposer': PROPOSER_A if slot % 3 != 2 else PROPOSER_B, 'previous_hash': previous,
                  'poh_hash': [branch] * 32, 'proposer_sig': list(b'XRSRV3\0\0' + bytes.fromhex('a' * 64) + b'\0'),
                  'merkle_root': list(bytes.fromhex(merkle(wires))), 'transactions': body}
        record['hash'] = list(bytes.fromhex(work_hash(record)))
        result.append(record)
        previous = record['hash']
    return result


def signature_of(tx):
    return decode(encode(tx))[0]['signature']


def unstarted(test):
    """The test prepares the stored index itself before the service first runs."""
    test.unstarted = True
    return test


class DailySummaryTests(unittest.TestCase):
    def setUp(self):
        self.fixture = fixtures.IndependentCloudArchiveTests('runTest')
        with patch.object(fixtures, 'blocks', lambda *_args, **_kwargs: dated_blocks(range(1, 9), txs=FIRST_CHAIN)):
            self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.fixture.clock = stamp(8) / 1000 + 30
        self.service = self.fixture.service
        if not getattr(getattr(self, self._testMethodName), 'unstarted', False):
            self.fixture.start()

    def daily(self):
        status, body = self.service.dispatch('/history/daily')
        self.assertEqual(status, 200, body)
        return body

    def days(self):
        return {day['day']: day for day in self.daily()['data']['days']}

    def rebuilt(self):
        """The same summary computed from nothing, on a copy of the stored rows."""
        copy = self.fixture.root / 'rebuilt.sqlite3'
        copy.unlink(missing_ok=True)
        source, target = sqlite3.connect(self.fixture.index_path), sqlite3.connect(copy)
        source.backup(target)
        source.close()
        target.close()
        index = history.Index(copy, daily=True)
        try:
            with history.atomic(index.db):
                index.db.execute("DELETE FROM metadata WHERE key='daily_state'")
                self.assertEqual(cloud.update_daily(index, budget=60)['status'], 'ready')
            coverage = json.loads(index.meta('cloud_coverage'))
            return cloud.daily_answer(index, coverage)[0]
        finally:
            index.close()

    def append(self, slots, txs=None):
        self.fixture.records.extend(dated_blocks(slots, self.fixture.records[-1]['hash'], branch=3, txs=txs))
        self.fixture.ledger.write_bytes(fixtures.serialized(self.fixture.records))
        self.fixture.clock = stamp(slots[-1]) / 1000 + 30
        self.service.refresh()

    def test_days_and_figures_for_a_synthetic_chain(self):
        body = self.daily()
        self.assertEqual(len(body['generation']), 64)
        self.assertEqual(body['coverage']['tip']['slot'], 8)
        self.assertEqual(body['coverage']['list_page_size'], 100)
        data = body['data']
        self.assertEqual(set(data), {'complete_through_slot', 'days', 'undated'})
        self.assertEqual(data['complete_through_slot'], 8)
        self.assertEqual(data['undated'], {'blocks': 0, 'transactions': 0})
        first, second = data['days']
        self.assertEqual((first['day'], second['day']), ('2026-11-23', '2026-11-24'))
        self.assertEqual((first['first_slot'], first['last_slot'], first['blocks']), (1, 3, 3))
        self.assertEqual((second['first_slot'], second['last_slot'], second['blocks']), (4, 8, 5))
        a, b = b58(bytes(PROPOSER_A)), b58(bytes(PROPOSER_B))
        self.assertEqual(first['proposers'], {a: 2, b: 1})
        self.assertEqual(second['proposers'], {a: 3, b: 2})
        self.assertEqual(first['transactions'], {'total': 2, 'confirmed': 0, 'partial': 0, 'failed': 0, 'unknown': 2})
        self.assertEqual(second['transactions']['unknown'], 3)
        self.assertEqual(first['kinds']['native_transfer'], 1)
        self.assertEqual(first['kinds']['token_transfer'], 1)
        self.assertEqual(second['kinds']['native_transfer'], 3)
        self.assertEqual(set(cloud.DAILY_KINDS), set(first['kinds']))
        # Nothing is confirmed yet, so nothing has moved; the included amounts wait apart.
        self.assertEqual(first['xrs_moved_raw'], '0')
        self.assertEqual(first['xrs_unknown_raw'], str(2**53 + 7))
        self.assertEqual(second['xrs_unknown_raw'], str(5 + 7 + 2**60))
        self.assertEqual(first['token_transfers'], {'xeris_usdc': {'total': 1, 'confirmed': 0}})
        self.assertEqual(second['token_transfers'], {})
        # Signer 10 signed on both days; it is new only on the first.
        self.assertEqual((first['active'], first['new']), (2, 2))
        self.assertEqual((second['active'], second['new']), (3, 2))
        self.assertEqual((first['finished'], second['finished']), (True, False))
        self.assertEqual(data, self.rebuilt())

    @unstarted
    def test_baseline_builds_in_steps_while_every_other_route_keeps_working(self):
        with patch.object(cloud, 'DAILY_STEP_BLOCKS', 3), patch.object(cloud, 'DAILY_CHUNK', 2):
            self.fixture.start()
            progress = []
            for _ in range(2):
                status, body = self.service.dispatch('/history/daily')
                self.assertEqual(status, 503)
                self.assertIsNone(body['data'])
                self.assertEqual(body['error']['code'], 'not_ready')
                self.assertEqual(len(body['generation']), 64)
                self.assertEqual(body['daily']['status'], 'building')
                self.assertEqual(body['daily']['tip_slot'], 8)
                progress.append(body['daily']['complete_through_slot'])
                for path in ('/health', '/history/coverage', '/history/blocks', '/history/accounts',
                             '/history/block/3', '/history/search?q=4'):
                    self.assertEqual(self.service.dispatch(path)[0], 200, path)
                self.service.refresh()
            self.assertEqual(progress, [3, 6])
            self.assertEqual(self.daily()['data']['complete_through_slot'], 8)
        self.assertEqual(self.daily()['data'], self.rebuilt())

    def test_appended_blocks_are_counted_in_the_same_refresh(self):
        self.append(range(9, 12), {10: [transaction(26, 14, 11, 3)]})
        body = self.daily()
        self.assertEqual(body['data']['complete_through_slot'], 11)
        self.assertEqual(body['coverage']['tip']['slot'], 11)
        second = self.days()['2026-11-24']
        self.assertEqual((second['last_slot'], second['blocks'], second['new']), (11, 8, 3))
        self.assertEqual(body['data'], self.rebuilt())

    def test_an_empty_calendar_day_between_blocks_is_shown_as_finished(self):
        later = lambda slot: stamp(slot) + 2 * 86_400_000
        self.fixture.records.extend(dated_blocks(range(9, 11), self.fixture.records[-1]['hash'], branch=3, when=later))
        self.fixture.ledger.write_bytes(fixtures.serialized(self.fixture.records))
        self.fixture.live_override = lambda: {'success': True, 'data': [
            {'slot': b['slot'], 'hash': bytes(b['hash']).hex(), 'poh_timestamp': b['poh_timestamp']}
            for b in reversed(self.fixture.records[-2:])]}
        self.fixture.clock = later(10) / 1000 + 30
        self.service.refresh()
        days = self.daily()['data']['days']
        self.assertEqual([day['day'] for day in days], ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26'])
        gap = days[2]
        self.assertEqual((gap['blocks'], gap['first_slot'], gap['last_slot'], gap['finished']), (0, None, None, True))
        self.assertEqual(gap['transactions']['total'], 0)
        self.assertEqual([day['finished'] for day in days], [True, True, True, False])

    def test_a_reorganisation_replaces_the_counted_blocks(self):
        before = self.days()['2026-11-24']
        self.assertEqual(before['xrs_unknown_raw'], str(12 + 2**60))
        replacement = {7: [transaction(27, 15, 11, 11), transaction(28, 16, 1, 4, 'other_token')]}
        self.fixture.records = self.fixture.records[:5] + dated_blocks(
            range(6, 10), self.fixture.records[4]['hash'], branch=5, txs=replacement)
        self.fixture.ledger.write_bytes(fixtures.serialized(self.fixture.records))
        self.fixture.clock = stamp(9) / 1000 + 30
        self.service.refresh()
        body = self.daily()
        self.assertEqual(body['coverage']['revision'], 1)
        after = {day['day']: day for day in body['data']['days']}['2026-11-24']
        self.assertEqual((after['last_slot'], after['blocks']), (9, 6))
        self.assertEqual(after['xrs_unknown_raw'], str(12 + 11))
        self.assertEqual(after['token_transfers'], {'other_token': {'total': 1, 'confirmed': 0}})
        self.assertEqual(after['transactions']['total'], 4)
        # Signer 13 only signed on the replaced branch, so it is gone; 15 and 16 are new.
        self.assertEqual((after['active'], after['new']), (4, 3))
        self.assertEqual(body['data'], self.rebuilt())

    def observed(self, signature, slot, *, deadline):
        record = next(value for value in self.fixture.records if value['slot'] == slot)
        normalized, txs = history.normalize_block(record, [encode(tx) for tx in record['transactions']], 'fixture')
        tx = next(value for value in txs if value['signature'] == signature)
        ok = signature != signature_of(FIRST_CHAIN[4][1])
        return {'receipt': {'slot': slot, 'transaction': {'signatures': tx['signatures']}, 'meta': {
                    'err': None if ok else {'InstructionError': [0, 'ExecutionFailed']},
                    'instructionOutcomes': [{'index': 0, 'ok': ok}]}},
                'block': {'success': True, 'data': {'slot': slot, 'hash': normalized['hash'],
                    'merkle_root': normalized['merkle_root'], 'transaction_count': len(txs),
                    'transactions': [{'signature': value['signature']} for value in txs]}}}

    def test_late_outcomes_correct_days_already_counted(self):
        self.service.fetch_receipt = self.observed
        self.service.refresh()
        days = self.days()
        # Four outcomes a refresh in the ordinary rotation, newest first: slots 7, 4, 4 and 3;
        # the token transfer at slot 3 is also among the first checked, ahead of them.
        second = days['2026-11-24']
        self.assertEqual(second['transactions'], {'total': 3, 'confirmed': 2, 'partial': 0, 'failed': 1, 'unknown': 0})
        self.assertEqual(second['xrs_moved_raw'], str(5 + 2**60))
        self.assertEqual(second['xrs_unknown_raw'], '0')
        first = days['2026-11-23']
        self.assertEqual(first['token_transfers'], {'xeris_usdc': {'total': 1, 'confirmed': 1}})
        self.assertEqual(first['transactions']['unknown'], 1)
        self.assertEqual(first['xrs_moved_raw'], '0')
        self.service.refresh()
        first = self.days()['2026-11-23']
        self.assertEqual(first['transactions']['confirmed'], 2)
        self.assertEqual(first['xrs_moved_raw'], str(2**53 + 7))
        self.assertEqual(first['xrs_unknown_raw'], '0')
        self.assertEqual(self.daily()['data'], self.rebuilt())

    @unstarted
    def test_a_block_without_a_time_is_counted_apart_until_its_time_arrives(self):
        db = sqlite3.connect(self.fixture.index_path)
        value = json.loads(db.execute('SELECT data FROM blocks WHERE slot=3').fetchone()[0])
        value['poh_timestamp'] = None
        db.execute('UPDATE blocks SET data=? WHERE slot=3', (history.canonical(value),))
        db.commit()
        db.close()
        # The live overlap check would compare slot 3 too; it only needs recent blocks.
        self.fixture.live_override = lambda: {'success': True, 'data': [
            {'slot': b['slot'], 'hash': bytes(b['hash']).hex(), 'poh_timestamp': b['poh_timestamp']}
            for b in reversed(self.fixture.records[3:])]}
        self.fixture.start()
        data = self.daily()['data']
        self.assertEqual(data['undated'], {'blocks': 1, 'transactions': 1})
        first = data['days'][0]
        self.assertEqual((first['blocks'], first['last_slot'], first['new']), (2, 2, 1))
        self.assertEqual(first['token_transfers'], {})
        # A later source supplies the time (as an observer import would).
        index = history.Index(self.fixture.index_path)
        record = self.fixture.records[2]
        with history.atomic(index.db):
            index._put(*history.normalize_block(record, [encode(tx) for tx in record['transactions']], 'cloud-ledger'))
        index.close()
        self.service.refresh()
        data = self.daily()['data']
        self.assertEqual(data['undated'], {'blocks': 0, 'transactions': 0})
        first = data['days'][0]
        self.assertEqual((first['blocks'], first['last_slot'], first['new']), (3, 3, 2))
        self.assertEqual(data, self.rebuilt())

    @unstarted
    def test_a_database_written_by_the_earlier_code_opens_and_builds(self):
        db = sqlite3.connect(self.fixture.index_path)
        db.executescript('DROP TABLE IF EXISTS daily;DROP TABLE IF EXISTS daily_blocks;'
                         'DROP TABLE IF EXISTS daily_signers;DROP TABLE IF EXISTS daily_dirty;'
                         'DROP TABLE IF EXISTS account_first;')
        names = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        db.close()
        self.assertEqual(names, history.TABLES)
        # Before any refresh the route answers not ready, without touching the absent tables.
        status, body = self.service.dispatch('/history/daily')
        self.assertEqual((status, body['error']['code']), (503, 'not_ready'))
        self.fixture.start()
        self.assertEqual(self.daily()['data']['complete_through_slot'], 8)
        db = sqlite3.connect(self.fixture.index_path)
        names = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        db.close()
        self.assertEqual(names, history.TABLES | history.DAILY_TABLES | history.ACCOUNT_TABLES | history.TOKEN_TABLES | history.SEARCH_TABLES)

    def test_the_table_check_still_refuses_anything_else(self):
        for extra in ('CREATE TABLE unrelated(x)', 'DROP TABLE daily_dirty', 'DROP TABLE daily'):
            with self.subTest(extra=extra):
                path = self.fixture.root / 'other.sqlite3'
                path.unlink(missing_ok=True)
                history.Index(path, daily=True).close()
                db = sqlite3.connect(path)
                db.execute(extra)
                db.commit()
                db.close()
                with self.assertRaisesRegex(ValueError, 'unrelated index database'):
                    history.Index(path)

    def test_a_failure_in_the_summary_leaves_the_service_healthy(self):
        with patch.object(cloud, 'daily_figures', side_effect=RuntimeError('summary fault')):
            self.append(range(9, 11), {9: [transaction(26, 14, 11, 3)]})
            self.assertFalse(self.service.failed)
            self.assertEqual(self.fixture.index_tip()[0], 10)
            for path in ('/health', '/history/coverage', '/history/blocks', '/history/transactions', '/history/accounts'):
                self.assertEqual(self.service.dispatch(path)[0], 200, path)
            status, body = self.service.dispatch('/history/daily')
            self.assertEqual(status, 503)
            self.assertEqual(body['daily']['status'], 'unavailable')
            self.assertEqual(self.service.checkpoint()['success'], True)
        # The next refresh rebuilds it from nothing.
        self.service.refresh()
        data = self.daily()['data']
        self.assertEqual(data['complete_through_slot'], 10)
        self.assertEqual(data, self.rebuilt())

    def test_the_summary_rolls_back_with_a_failed_refresh(self):
        with patch.object(history.Index, 'coverage', side_effect=RuntimeError('late fault')):
            with self.assertRaises(RuntimeError):
                self.append(range(9, 11))
        self.assertEqual(self.fixture.index_tip()[0], 8)
        self.fixture.clock = stamp(8) / 1000 + 30
        self.assertEqual(self.daily()['data']['complete_through_slot'], 8)
        self.fixture.clock = stamp(10) / 1000 + 30
        self.service.refresh()
        self.assertEqual(self.daily()['data']['complete_through_slot'], 10)

    def test_the_route_takes_no_identifier_or_query(self):
        for path in ('/history/daily/1', '/history/daily?cursor=abc', '/history/daily?days=7'):
            with self.subTest(path=path):
                status, body = self.service.dispatch(path)
                self.assertEqual(status, 503)
                self.assertNotIn('data', body)
        self.assertEqual(self.service.dispatch('/history/daily', 'POST')[0], 405)

    def test_a_day_keeps_its_busiest_thousand_tokens(self):
        index = history.Index(self.fixture.index_path)
        try:
            transfer = lambda token: {'decoded': {'type': 'token_transfer', 'token_id': token}}
            value = json.loads(index.db.execute('SELECT data FROM transactions WHERE slot=4 LIMIT 1').fetchone()[0])
            value['instructions'] = [transfer('t%04d' % n) for n in range(1200)] + [transfer('busy')] * 3
            with history.atomic(index.db):
                index.db.execute('UPDATE transactions SET data=? WHERE signature=?', (history.canonical(value), value['signature']))
                figures = cloud.daily_figures(index, '2026-11-24')
        finally:
            index.close()
        kept = figures['token_transfers']
        self.assertEqual(len(kept), cloud.DAILY_TOKENS)
        self.assertEqual(kept['busy'], {'total': 3, 'confirmed': 0})
        self.assertEqual(sorted(kept)[:2], ['busy', 't0000'])
        self.assertNotIn('t1199', kept)
        self.assertEqual(figures['kinds']['token_transfer'], 1)

    def test_utc_day_never_guesses(self):
        self.assertEqual(cloud.utc_day(MIDNIGHT - 1), '2026-11-23')
        self.assertEqual(cloud.utc_day(MIDNIGHT), '2026-11-24')
        self.assertEqual(cloud.utc_day(cloud.DAILY_FIRST_MS), '2026-11-23')
        for value in (None, 0, -1, '1795478400000', 1.5, True, cloud.DAILY_LAST_MS, 2**53,
                      1000, cloud.DAILY_FIRST_MS - 1):
            self.assertIsNone(cloud.utc_day(value), value)
        # Up to a day past the block before is believed; more is not.
        self.assertEqual(cloud.utc_day(MIDNIGHT, MIDNIGHT - 86_400_000), '2026-11-24')
        self.assertIsNone(cloud.utc_day(MIDNIGHT + 1, MIDNIGHT - 86_400_000))
        # A block before that has no plausible time of its own is not compared with.
        for previous in (None, 1000, 'x', cloud.DAILY_LAST_MS):
            self.assertEqual(cloud.utc_day(MIDNIGHT, previous), '2026-11-24', previous)

    def restamp(self, times):
        db = sqlite3.connect(self.fixture.index_path)
        for slot, when in times.items():
            value = json.loads(db.execute('SELECT data FROM blocks WHERE slot=?', (slot,)).fetchone()[0])
            value['poh_timestamp'] = when
            db.execute('UPDATE blocks SET data=? WHERE slot=?', (history.canonical(value), slot))
        db.commit()
        db.close()

    @unstarted
    def test_a_time_before_the_chain_or_far_ahead_is_counted_apart(self):
        # A producer clock reset to 1970, and one running four years ahead.
        self.restamp({3: 1000, 6: stamp(6) + 4 * 365 * 86_400_000})
        self.fixture.live_override = lambda: {'success': True, 'data': [
            {'slot': b['slot'], 'hash': bytes(b['hash']).hex(), 'poh_timestamp': b['poh_timestamp']}
            for b in reversed(self.fixture.records[6:])]}
        self.fixture.start()
        data = self.daily()['data']
        self.assertEqual(data['undated'], {'blocks': 2, 'transactions': 1})
        self.assertEqual([day['day'] for day in data['days']], ['2026-11-23', '2026-11-24'])
        first, second = data['days']
        self.assertEqual((first['first_slot'], first['last_slot'], first['blocks']), (1, 2, 2))
        self.assertEqual(first['token_transfers'], {})
        # Slot 4 follows the 1970 block and slot 7 the one far ahead; both keep their day.
        self.assertEqual((second['first_slot'], second['last_slot'], second['blocks']), (4, 8, 4))
        self.assertEqual([day['finished'] for day in data['days']], [True, False])
        self.assertEqual(data, self.rebuilt())

    @unstarted
    def test_a_time_filled_in_later_is_checked_against_the_block_before(self):
        far = stamp(6) + 30 * 86_400_000
        self.restamp({5: None, 6: far})
        self.fixture.live_override = lambda: {'success': True, 'data': [
            {'slot': b['slot'], 'hash': bytes(b['hash']).hex(), 'poh_timestamp': b['poh_timestamp']}
            for b in reversed(self.fixture.records[6:])]}
        self.fixture.start()
        # Slot 5 has no time, so slot 6 is only checked against the chain's first day.
        data = self.daily()['data']
        self.assertEqual(data['undated'], {'blocks': 1, 'transactions': 0})
        self.assertEqual(data['days'][-1]['first_slot'], 6)
        index = history.Index(self.fixture.index_path)
        record = self.fixture.records[4]
        with history.atomic(index.db):
            index._put(*history.normalize_block(record, [encode(tx) for tx in record['transactions']], 'cloud-ledger'))
        index.close()
        self.service.refresh()
        # Slot 5's time now arrives, and slot 6 is a month past it.
        data = self.daily()['data']
        self.assertEqual(data['undated'], {'blocks': 1, 'transactions': 0})
        self.assertEqual([day['day'] for day in data['days']], ['2026-11-23', '2026-11-24'])
        self.assertEqual(data['days'][1]['blocks'], 4)
        self.assertEqual(data, self.rebuilt())

    def test_a_block_stored_below_the_watermark_is_counted(self):
        # An offline backfill into a copied index: the summary was built without
        # slot 3, then slot 3 is stored below the watermark at the same revision.
        index = history.Index(self.fixture.index_path)
        with history.atomic(index.db):
            index.db.execute('DELETE FROM blocks WHERE slot=3')
            index.db.execute("DELETE FROM metadata WHERE key='daily_state'")
            self.assertEqual(cloud.update_daily(index, budget=60)['status'], 'ready')
        self.assertEqual(json.loads(index.meta('daily_state'))['through_slot'], 8)
        record = self.fixture.records[2]
        with history.atomic(index.db):
            self.assertTrue(index._put(*history.normalize_block(
                record, [encode(tx) for tx in record['transactions']], 'cloud-ledger')))
        index.close()
        self.service.refresh()
        data = self.daily()['data']
        first = data['days'][0]
        self.assertEqual((first['blocks'], first['last_slot']), (3, 3))
        self.assertEqual(first['token_transfers'], {'xeris_usdc': {'total': 1, 'confirmed': 0}})
        self.assertEqual(sum(day['blocks'] for day in data['days']) + data['undated']['blocks'],
                         self.daily()['coverage']['counts']['blocks'])
        self.assertEqual(data, self.rebuilt())

    def test_offline_tools_leave_a_file_without_the_summary_as_it_is(self):
        # The backup kept for going back is read with the new history_index.py.
        backup = self.fixture.root / 'before-daily.sqlite3'
        source, target = sqlite3.connect(self.fixture.index_path), sqlite3.connect(backup)
        source.backup(target)
        source.close()
        target.executescript(token_tables.GOING_BACK)
        target.executescript('DROP TABLE daily;DROP TABLE daily_blocks;DROP TABLE daily_signers;DROP TABLE daily_dirty;'
                             'DROP TABLE account_first;')
        target.close()
        index = history.Index(backup)
        self.assertFalse(index.keeps_daily)
        self.assertEqual(index.block(3)['slot'], 3)
        record = self.fixture.records[2]
        with history.atomic(index.db):
            # Writes that mark the summary elsewhere still work without its tables.
            index._put(*history.normalize_block(record, [encode(tx) for tx in record['transactions']], 'local-ledger'))
        index.coverage()
        index.close()
        db = sqlite3.connect(backup)
        names = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        db.close()
        self.assertEqual(names, history.TABLES)
        # The cloud refresh is the one caller that adds them.
        history.Index(backup, daily=True).close()
        db = sqlite3.connect(backup)
        names = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        db.close()
        self.assertEqual(names, history.TABLES | history.DAILY_TABLES | history.ACCOUNT_TABLES | history.TOKEN_TABLES | history.SEARCH_TABLES)


if __name__ == '__main__':
    unittest.main()

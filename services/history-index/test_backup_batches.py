"""Public backup export keeps canonical blocks/transactions whole and bounded."""
import base64
import json
import sqlite3
import unittest
from unittest.mock import patch

import backup_batches as backup
import history_index as h
import test_cloud_archive_independent as fixtures
from wire import b58, decode, encode


class BackupBatchTests(unittest.TestCase):
    def setUp(self):
        self.fixture = fixtures.IndependentCloudArchiveTests('runTest')
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.fixture.start()
        self.service = self.fixture.service

    def call(self, after=0, limit=1000, **kwargs):
        return backup.answer(self.service, {'after_slot': [str(after)], 'limit': [str(limit)]}, **kwargs)

    def change(self, sql, args=()):
        db = sqlite3.connect(self.fixture.index_path)
        try:
            with db:
                db.execute(sql, args)
        finally:
            db.close()

    def test_snapshot_contains_contiguous_blocks_full_wire_and_exact_membership(self):
        before = self.fixture.ledger.read_bytes()
        status, result = self.service.dispatch('/history/backup?after_slot=0&limit=10000')
        self.assertEqual(status, 200)
        self.assertEqual(result['schema_version'], 1)
        self.assertEqual(result['chain_id'], h.CHAIN)
        self.assertEqual(result['checkpoint'], {'slot': h.CHECKPOINT_SLOT, 'hash': h.CHECKPOINT_HASH})
        self.assertEqual(result['previous'], {'slot': 0, 'hash': ''})
        self.assertEqual([b['slot'] for b in result['blocks']], list(range(1, 9)))
        self.assertEqual(result['source_tip'], {'slot': 8, 'hash': result['blocks'][-1]['hash']})
        self.assertEqual((result['next_after_slot'], result['complete'], result['coverage']['stale']), (8, True, False))
        tx, _ = decode(encode(self.fixture.records[6]['transactions'][0]))
        self.assertEqual(result['transactions'][0]['wire_base64'], tx['wire_base64'])
        self.assertEqual(result['blocks'][6]['transactions'], [tx['signature']])
        self.assertEqual(result['transactions'][0]['status'], 'unknown')
        self.assertEqual(result['transactions'][0]['backup_addresses'], tx['addresses'])
        self.assertEqual(self.fixture.ledger.read_bytes(), before)

    def test_resume_overlap_and_caught_up_empty_batch(self):
        first = self.call(limit=3)
        second = self.call(after=first['next_after_slot'], limit=3)
        self.assertEqual(second['previous'], {'slot': 3, 'hash': first['blocks'][-1]['hash']})
        self.assertEqual([b['slot'] for b in second['blocks']], [4, 5, 6])
        self.assertFalse(second['complete'])
        tail = self.call(after=6)
        self.assertEqual([b['slot'] for b in tail['blocks']], [7, 8])
        self.assertEqual(len(tail['transactions']), 1)
        empty = self.call(after=8)
        self.assertEqual((empty['blocks'], empty['transactions'], empty['complete']), ([], [], True))

    def test_extra_receipt_address_memberships_are_exported(self):
        tx = self.call()['transactions'][0]
        extra = b58(bytes([50]) * 32)
        self.change('INSERT INTO addresses VALUES(?,?)', (extra, tx['signature']))
        result = self.call()['transactions'][0]
        self.assertEqual(result['addresses'], tx['addresses'])
        self.assertEqual(result['backup_addresses'], sorted(set(tx['addresses']) | {extra}))

    def test_bad_ranges_are_rejected_before_reading_the_index(self):
        for suffix in ('limit=0', 'limit=10001', 'limit=-1', 'limit=1&limit=2',
                       'after_slot=-1', 'after_slot=01', 'after_slot=1.5', 'after_slot=',
                       'after_slot=9007199254740992', 'cursor=anything'):
            with self.subTest(suffix=suffix), patch.object(self.service, 'read_index', side_effect=AssertionError('no read')):
                self.assertEqual(self.service.dispatch('/history/backup?' + suffix)[0], 400)
        self.assertEqual(self.service.dispatch('/history/backup?after_slot=9')[0], 409)
        self.assertEqual(self.service.dispatch('/history/backup', 'POST')[0], 405)

    def test_stale_failed_future_and_unverified_generations_cannot_be_exported(self):
        for clock in (2300.0, 1900.0):
            with self.subTest(clock=clock):
                self.fixture.clock = clock
                self.assertEqual(self.service.dispatch('/history/backup')[0], 503)
        self.fixture.clock = 2000.0
        self.service.failed = True
        self.assertEqual(self.service.dispatch('/history/backup')[0], 503)
        self.service.failed = False
        self.change("UPDATE metadata SET value='null' WHERE key='cloud_generation'")
        self.assertEqual(self.service.dispatch('/history/backup')[0], 503)

    def test_gap_is_not_skipped_or_reported_complete(self):
        self.change('DELETE FROM blocks WHERE slot=4')
        self.assertEqual(self.service.dispatch('/history/backup')[0], 503)
        self.assertEqual(self.service.dispatch('/history/backup?after_slot=4')[0], 503)

    def test_changed_block_parent_or_missing_transaction_is_rejected(self):
        self.change("UPDATE blocks SET parent=? WHERE slot=4", ('f' * 64,))
        self.assertEqual(self.service.dispatch('/history/backup')[0], 503)
        self.change('UPDATE blocks SET parent=? WHERE slot=4', (bytes(self.fixture.records[2]['hash']).hex(),))
        self.change('DELETE FROM transactions WHERE slot=7')
        self.assertEqual(self.service.dispatch('/history/backup')[0], 503)

    def test_wrong_transaction_wire_and_merkle_root_are_rejected(self):
        tx = self.call()['transactions'][0]
        wire = bytearray(base64.b64decode(tx['wire_base64']))
        wire[-1] ^= 1
        tx.pop('backup_addresses')
        tx['wire_base64'] = base64.b64encode(wire).decode()
        self.change('UPDATE transactions SET data=? WHERE signature=?', (h.canonical(tx), tx['signature']))
        self.assertEqual(self.service.dispatch('/history/backup')[0], 503)

    def test_transaction_body_must_match_the_sql_and_block_signature(self):
        original = self.call()['transactions'][0]
        replacement, _ = decode(encode(fixtures.transaction(17)))
        tampered = {**original, **replacement}
        tampered.pop('backup_addresses')
        self.change('UPDATE transactions SET data=? WHERE signature=?', (h.canonical(tampered), original['signature']))
        self.assertEqual(self.service.dispatch('/history/backup')[0], 503)

    def test_response_byte_bound_truncates_only_at_a_complete_block(self):
        two = self.call(limit=2)
        maximum = len(h.canonical(two).encode()) + 128
        result = self.call(limit=8, max_bytes=maximum)
        self.assertEqual([b['slot'] for b in result['blocks']], [1, 2])
        self.assertEqual((result['next_after_slot'], result['complete']), (2, False))
        self.assertLessEqual(len(h.canonical(result).encode()), maximum)
        # A block's own transaction rows can never be split from that block.
        budget = len(h.canonical(self.call(after=6, limit=1)).encode()) - 1
        with self.assertRaises(backup.BackupError):
            self.call(after=6, max_bytes=budget)

    def test_generation_transition_during_read_does_not_publish_mixed_snapshot(self):
        original = self.service.read_index
        def changing_index():
            index = original()
            original_transaction = index.transaction
            def changed(signature):
                result = original_transaction(signature)
                self.service.epoch += 1
                return result
            index.transaction = changed
            return index
        with patch.object(self.service, 'read_index', side_effect=changing_index):
            self.assertEqual(self.service.dispatch('/history/backup')[0], 503)

    def test_query_time_budget_fails_closed(self):
        with patch.object(backup, 'QUERY_SECONDS', 0):
            self.assertEqual(self.service.dispatch('/history/backup')[0], 503)


if __name__ == '__main__':
    unittest.main()

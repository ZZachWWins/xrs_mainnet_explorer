"""Bounded first-activity metadata; synthetic public history only."""
import base64
import copy
import json
import sqlite3
import unittest
from unittest.mock import patch

import cloud_archive as cloud
import history_index as history
import test_cloud_archive_independent as fixtures
import token_tables
from wire import b58


class AccountHistoryTests(unittest.TestCase):
    def setUp(self):
        self.fixture = fixtures.IndependentCloudArchiveTests('runTest')
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.fixture.start()
        self.service = self.fixture.service

    def test_earliest_proposer_and_transaction_appearances_are_not_creation_claims(self):
        before = self.fixture.ledger.read_bytes()
        status, result = self.service.dispatch('/history/accounts')
        self.assertEqual(status, 200)
        self.assertEqual(result['basis'], 'earliest_indexed_activity')
        self.assertFalse(result['truncated'])
        self.assertIsNone(result['cursor'])
        values = {row['address']: row for row in result['data']}
        self.assertEqual(values[b58(bytes([1]) * 32)]['first_seen_slot'], 1)
        self.assertEqual(values[b58(bytes([2]) * 32)]['first_seen_slot'], 7)
        self.assertEqual(values[b58(bytes([3]) * 32)]['first_seen_timestamp_ms'], 1967000)
        self.assertTrue(all(set(row) == {'address', 'first_seen_slot', 'first_seen_timestamp_ms'} for row in values.values()))
        self.assertEqual(result['coverage']['chain_id'], 'xeris-mainnet-v4')
        self.assertEqual(result['snapshot_tip']['slot'], 8)
        self.assertEqual(self.fixture.ledger.read_bytes(), before)

    def test_pagination_has_no_duplicates_and_equal_slot_addresses_sort_stably(self):
        result = self.service.historical('accounts', limit=1)
        seen, cursors = [], []
        while True:
            seen.extend(result['data'])
            self.assertEqual(result['truncated'], result['cursor'] is not None)
            if result['cursor'] is None:
                break
            self.assertNotIn(result['cursor'], cursors)
            cursors.append(result['cursor'])
            status, result = self.service.dispatch('/history/accounts?cursor=' + result['cursor'])
            self.assertEqual(status, 200)
        self.assertEqual(len(seen), 3)
        self.assertEqual(len({row['address'] for row in seen}), 3)
        self.assertEqual(seen, sorted(seen, key=lambda row: (row['first_seen_slot'], row['address'])))

    def test_append_does_not_change_prior_page_snapshot(self):
        first = self.service.historical('accounts', limit=1)
        self.fixture.records.extend(fixtures.blocks(range(9, 11), self.fixture.records[-1]['hash'], branch=7, transaction_slot=9))
        self.fixture.ledger.write_bytes(fixtures.serialized(self.fixture.records))
        self.service.refresh()
        status, remaining = self.service.dispatch('/history/accounts?cursor=' + first['cursor'])
        self.assertEqual(status, 200)
        self.assertEqual(remaining['snapshot_tip']['slot'], 8)
        self.assertEqual(remaining['coverage']['tip']['slot'], 10)
        self.assertTrue(all(row['first_seen_slot'] <= 8 for row in remaining['data']))
        current = self.service.historical('accounts')
        self.assertIn(b58(bytes([8]) * 32), {row['address'] for row in current['data']})

    def test_shallow_reorg_removes_orphan_activity_and_expires_cursor(self):
        old = self.service.historical('accounts', limit=1)
        self.fixture.records = self.fixture.records[:6] + fixtures.blocks(range(7, 9), self.fixture.records[5]['hash'], branch=5, transaction_slot=7)
        self.fixture.ledger.write_bytes(fixtures.serialized(self.fixture.records))
        self.service.refresh()
        status, body = self.service.dispatch('/history/accounts?cursor=' + old['cursor'])
        self.assertEqual(status, 410)
        self.assertEqual(body['error']['code'], 'cursor_expired')
        addresses = {row['address'] for row in self.service.historical('accounts')['data']}
        self.assertNotIn(b58(bytes([2]) * 32), addresses)
        self.assertIn(b58(bytes([6]) * 32), addresses)

    def test_account_cursor_rejects_malformed_positions_and_other_route_cursors(self):
        original = self.service.historical('accounts', limit=1)['cursor']
        value = json.loads(base64.urlsafe_b64decode(original + '=' * (-len(original) % 4)))
        for before in ([True, value['before'][1]], [0, value['before'][1]], [1, 7], [1, '1' * 32], [1, 'invalid'], [1], None):
            changed = {**value, 'before': before}
            cursor = base64.urlsafe_b64encode(json.dumps(changed).encode()).decode().rstrip('=')
            self.assertEqual(self.service.dispatch('/history/accounts?cursor=' + cursor)[0], 400)
        block_cursor = self.service.historical('blocks', limit=1)['cursor']
        self.assertEqual(self.service.dispatch('/history/accounts?cursor=' + block_cursor)[0], 400)
        self.assertEqual(self.service.dispatch('/history/blocks?cursor=' + original)[0], 400)

    def add_addresses(self, addresses):
        """Address rows stored below the watermark, as an offline import would; then a refresh."""
        index = history.Index(self.fixture.index_path)
        try:
            signature = index.db.execute('SELECT signature FROM transactions LIMIT 1').fetchone()[0]
            index.db.executemany('INSERT INTO addresses VALUES(?,?)', [(a, signature) for a in addresses])
            index.db.commit()
        finally:
            index.close()
        self.service.refresh()

    def test_system_address_excluded_and_missing_timestamp_is_null(self):
        self.add_addresses(['1' * 32])
        index = history.Index(self.fixture.index_path)
        try:
            block = index.block(7)
            block['poh_timestamp'] = None
            index.db.execute('UPDATE blocks SET data=? WHERE slot=7', (json.dumps(block),))
            index.db.commit()
        finally:
            index.close()
        values = self.service.historical('accounts')['data']
        self.assertNotIn('1' * 32, {row['address'] for row in values})
        self.assertIsNone(next(row for row in values if row['first_seen_slot'] == 7)['first_seen_timestamp_ms'])

    def test_stale_history_stays_available_and_honest_without_affecting_other_networks(self):
        self.fixture.clock += 121
        status, result = self.service.dispatch('/history/accounts')
        self.assertEqual(status, 200)
        self.assertTrue(result['coverage']['stale'])
        self.assertEqual(result['coverage']['chain_id'], 'xeris-mainnet-v4')
        self.assertEqual(self.service.dispatch('/history/accounts?network=testnet')[0], 503)
        self.assertEqual(self.service.dispatch('/history/accounts', method='POST')[0], 405)

    def test_query_work_budget_fails_closed_without_poisoning_network_gate(self):
        with patch.object(cloud, 'ACCOUNT_QUERY_SECONDS', 0):
            self.assertEqual(self.service.dispatch('/history/accounts')[0], 503)
        self.assertFalse(self.service.failed)
        self.assertTrue(self.service.checkpoint()['success'])
        self.add_addresses([b58(i.to_bytes(32, 'big')) for i in range(1, 501)])
        with patch.object(cloud, 'ACCOUNT_QUERY_VM_STEPS', 0):
            self.assertEqual(self.service.dispatch('/history/accounts')[0], 503)
        self.assertFalse(self.service.failed)

    def test_first_page_never_materializes_more_than_100_rows_and_marks_truncation(self):
        self.add_addresses([b58(i.to_bytes(32, 'big')) for i in range(1, 151)])
        status, body = self.service.dispatch('/history/accounts')
        self.assertEqual(status, 200)
        self.assertEqual(len(body['data']), 100)
        self.assertTrue(body['truncated'])
        self.assertIsInstance(body['cursor'], str)


def scanned(path):
    """Every address's first slot, worked out from nothing by the scan each request used to run."""
    db = history.readonly(path)
    try:
        return [tuple(row) for row in db.execute('''WITH appearances AS (
            SELECT a.address,t.slot FROM addresses a JOIN transactions t USING(signature)
            UNION ALL SELECT json_extract(data,'$.proposer'),slot FROM blocks
          ) SELECT address,min(slot) FROM appearances WHERE address IS NOT NULL AND address!=?
            GROUP BY address ORDER BY 2,1''', ('1' * 32,))]
    finally:
        db.close()


def unstarted(test):
    """The test prepares the stored index itself before the service first runs."""
    test.unstarted = True
    return test


class KeptFirstRecordedTests(unittest.TestCase):
    """The first-recorded rows are kept by the refresh; a request only pages through them."""

    def setUp(self):
        self.fixture = fixtures.IndependentCloudArchiveTests('runTest')
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.service = self.fixture.service
        if not getattr(getattr(self, self._testMethodName), 'unstarted', False):
            self.fixture.start()

    def kept(self):
        db = history.readonly(self.fixture.index_path)
        try:
            return [tuple(row) for row in db.execute('SELECT address,slot FROM account_first ORDER BY slot,address')]
        finally:
            db.close()

    def every_page(self):
        rows, cursor = [], None
        while True:
            status, body = self.service.dispatch('/history/accounts' + ('?cursor=' + cursor if cursor else ''))
            self.assertEqual(status, 200, body)
            rows.extend((row['address'], row['first_seen_slot']) for row in body['data'])
            cursor = body['cursor']
            if cursor is None:
                return rows

    def state(self):
        db = history.readonly(self.fixture.index_path)
        try:
            return json.loads(db.execute("SELECT value FROM metadata WHERE key='accounts_state'").fetchone()[0])
        finally:
            db.close()

    def grow(self, slots, branch=7, transaction_slot=None, keep=None):
        records = self.fixture.records if keep is None else self.fixture.records[:keep]
        self.fixture.records = records + fixtures.blocks(slots, records[-1]['hash'], branch=branch,
                                                         transaction_slot=transaction_slot)
        self.fixture.ledger.write_bytes(fixtures.serialized(self.fixture.records))
        self.service.refresh()

    def test_kept_rows_equal_the_old_scan_and_the_route_answers_from_them(self):
        self.assertEqual(self.kept(), scanned(self.fixture.index_path))
        self.assertEqual(self.every_page(), self.kept())
        self.assertEqual(self.state()['status'], 'ready')
        self.assertEqual(self.state()['through_slot'], 8)
        self.grow(range(9, 12), transaction_slot=10)
        self.assertEqual(self.kept(), scanned(self.fixture.index_path))
        self.assertIn((b58(bytes([8]) * 32), 10), self.kept())
        self.assertEqual(self.every_page(), self.kept())

    @unstarted
    def test_the_route_answers_not_ready_at_once_while_the_rows_are_built(self):
        with patch.object(cloud, 'ACCOUNTS_STEP_BLOCKS', 3), patch.object(cloud, 'ACCOUNTS_CHUNK', 2):
            self.fixture.start()
            progress = []
            for _ in range(2):
                # No query budget at all: a not-ready answer runs no account query.
                with patch.object(cloud, 'ACCOUNT_QUERY_VM_STEPS', 0), patch.object(cloud, 'ACCOUNT_QUERY_SECONDS', 0):
                    status, body = self.service.dispatch('/history/accounts')
                self.assertEqual(status, 503)
                self.assertIsNone(body['data'])
                self.assertEqual(body['error']['code'], 'not_ready')
                self.assertEqual(len(body['generation']), 64)
                self.assertEqual(body['coverage']['chain_id'], 'xeris-mainnet-v4')
                self.assertEqual(body['accounts']['status'], 'building')
                self.assertEqual(body['accounts']['tip_slot'], 8)
                progress.append(body['accounts']['complete_through_slot'])
                # A reply carrying it asks the reader to come back.
                self.assertEqual(cloud.answer(status, body)[1]['Retry-After'], str(cloud.RETRY_SECONDS))
                for path in ('/health', '/history/coverage', '/history/blocks', '/history/daily',
                             '/history/block/3', '/history/search?q=4'):
                    self.assertEqual(self.service.dispatch(path)[0], 200, path)
                self.assertTrue(self.service.checkpoint()['success'])
                self.service.refresh()
            self.assertEqual(progress, [3, 6])
        self.assertEqual(self.state()['status'], 'ready')
        self.assertEqual(self.every_page(), scanned(self.fixture.index_path))

    def test_a_later_page_costs_a_bounded_read_however_many_addresses_there_are(self):
        index = history.Index(self.fixture.index_path)
        try:
            signature = index.db.execute('SELECT signature FROM transactions LIMIT 1').fetchone()[0]
            index.db.executemany('INSERT INTO addresses VALUES(?,?)',
                                 [(b58(i.to_bytes(32, 'big')), signature) for i in range(1, 3001)])
            index.db.commit()
        finally:
            index.close()
        self.service.refresh()
        self.assertEqual(len(self.kept()), 3003)
        # The scan each request used to run needs far more than this for 3,000 addresses.
        with patch.object(cloud, 'ACCOUNT_QUERY_VM_STEPS', 50_000):
            rows = self.every_page()
        self.assertEqual(rows, scanned(self.fixture.index_path))

    def test_a_reorganisation_recounts_only_the_replaced_blocks(self):
        old = self.service.historical('accounts', limit=1)
        self.grow(range(7, 10), branch=5, transaction_slot=8, keep=6)
        self.assertEqual(self.state()['revision'], 1)
        self.assertEqual(self.state()['through_slot'], 9)
        self.assertEqual(self.kept(), scanned(self.fixture.index_path))
        addresses = dict(self.kept())
        self.assertNotIn(b58(bytes([2]) * 32), addresses)
        self.assertEqual(addresses[b58(bytes([6]) * 32)], 8)
        self.assertEqual(self.service.dispatch('/history/accounts?cursor=' + old['cursor'])[0], 410)
        self.assertEqual(self.every_page(), self.kept())

    @unstarted
    def test_a_reorganisation_while_building_starts_from_the_common_ancestor(self):
        with patch.object(cloud, 'ACCOUNTS_STEP_BLOCKS', 3), patch.object(cloud, 'ACCOUNTS_CHUNK', 1):
            self.fixture.start()
            self.assertEqual(self.state()['through_slot'], 3)
            self.grow(range(6, 9), branch=9, transaction_slot=6, keep=5)
            self.assertEqual(self.state()['through_slot'], 6)
            self.grow(range(9, 10), branch=9)
        self.assertEqual(self.state()['status'], 'ready')
        self.assertEqual(self.kept(), scanned(self.fixture.index_path))
        self.assertEqual(self.dispatch_status(), 200)

    def dispatch_status(self):
        return self.service.dispatch('/history/accounts')[0]

    def test_rows_stored_below_the_watermark_without_a_revision_change_are_noticed(self):
        index = history.Index(self.fixture.index_path)
        try:
            signature = index.db.execute('SELECT signature FROM transactions WHERE slot=7').fetchone()[0]
            # An offline import adds a participant to an old transaction.
            index.db.execute('INSERT INTO addresses VALUES(?,?)', (b58(bytes([77]) * 32), signature))
            index.db.commit()
        finally:
            index.close()
        self.service.refresh()
        self.assertIn((b58(bytes([77]) * 32), 7), self.kept())
        self.assertEqual(self.kept(), scanned(self.fixture.index_path))

    def test_a_revision_change_the_call_was_not_told_about_rebuilds_the_rows(self):
        # A same-size replacement: the counts stay as they were, so only the revision
        # can say the rows are stale. One row is left wrong to stand for an orphan.
        address = b58(bytes([3]) * 32)
        index = history.Index(self.fixture.index_path)
        try:
            revision = int(index.meta('revision') or 0) + 1
            with history.atomic(index.db):
                index.db.execute('UPDATE account_first SET slot=? WHERE address=?', (2, address))
                index.setmeta('revision', revision)
                state = cloud.update_accounts(index)
            index.db.commit()
        finally:
            index.close()
        self.assertEqual(state['revision'], revision)
        self.assertEqual(self.state()['revision'], revision)
        self.assertEqual(self.kept(), scanned(self.fixture.index_path))
        self.assertNotIn((address, 2), self.kept())

    def test_rows_marked_ready_below_the_current_tip_are_not_served(self):
        state = self.state()
        self.assertEqual((state['status'], state['through_slot']), ('ready', 8))
        index = history.Index(self.fixture.index_path)
        try:
            index.setmeta('accounts_state', history.canonical({**state, 'through_slot': 7}))
            index.db.commit()
        finally:
            index.close()
        status, body = self.service.dispatch('/history/accounts')
        self.assertEqual((status, body['error']['code']), (503, 'not_ready'))
        self.assertEqual(body['accounts']['complete_through_slot'], 7)
        self.assertEqual(body['accounts']['tip_slot'], 8)

    def test_a_failure_in_the_kept_rows_leaves_every_other_route_healthy(self):
        with patch.object(cloud, 'account_counts', side_effect=RuntimeError('accounts fault')):
            self.grow(range(9, 11), transaction_slot=9)
        self.assertFalse(self.service.failed)
        self.assertEqual(self.fixture.index_tip()[0], 10)
        status, body = self.service.dispatch('/history/accounts')
        self.assertEqual((status, body['accounts']['status']), (503, 'unavailable'))
        for path in ('/health', '/history/coverage', '/history/daily', '/history/transactions'):
            self.assertEqual(self.service.dispatch(path)[0], 200, path)
        self.assertTrue(self.service.checkpoint()['success'])
        # The next refresh rebuilds them from nothing.
        self.service.refresh()
        self.assertEqual(self.every_page(), scanned(self.fixture.index_path))

    def test_the_kept_rows_roll_back_with_a_failed_refresh(self):
        with patch.object(history.Index, 'coverage', side_effect=RuntimeError('late fault')):
            with self.assertRaises(RuntimeError):
                self.grow(range(9, 11), transaction_slot=9)
        self.assertEqual(self.state()['through_slot'], 8)
        self.assertNotIn(b58(bytes([8]) * 32), dict(self.kept()))
        self.service.refresh()
        self.assertEqual(self.state()['through_slot'], 10)
        self.assertEqual(self.kept(), scanned(self.fixture.index_path))

    def tables(self):
        db = sqlite3.connect(self.fixture.index_path)
        try:
            return {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        finally:
            db.close()

    @unstarted
    def test_a_database_written_by_the_current_code_opens_and_keeps_its_summary(self):
        # The service as deployed with the daily summary: its tables, no first-recorded table.
        self.fixture.start()
        db = sqlite3.connect(self.fixture.index_path)
        db.executescript(token_tables.GOING_BACK)
        db.execute('DROP TABLE account_first')
        db.execute('DROP INDEX addresses_signature')
        db.execute("DELETE FROM metadata WHERE key='accounts_state'")
        db.commit()
        db.close()
        self.assertEqual(self.tables(), history.TABLES | history.DAILY_TABLES)
        daily = self.service.dispatch('/history/daily')[1]['data']
        # Before the next refresh the route answers not ready, without touching the absent table.
        status, body = self.service.dispatch('/history/accounts')
        self.assertEqual((status, body['error']['code']), (503, 'not_ready'))
        self.service.refresh()
        self.assertEqual(self.tables(), history.TABLES | history.DAILY_TABLES | history.ACCOUNT_TABLES | history.TOKEN_TABLES | history.SEARCH_TABLES)
        self.assertEqual(self.every_page(), scanned(self.fixture.index_path))
        # The summary it already had is kept, not rebuilt.
        self.assertEqual(self.service.dispatch('/history/daily')[1]['data'], daily)

    @unstarted
    def test_a_database_written_before_the_daily_summary_opens_and_builds_both(self):
        self.assertEqual(self.tables(), history.TABLES)
        self.assertEqual(self.service.dispatch('/history/accounts')[0], 503)
        self.fixture.start()
        self.assertEqual(self.tables(), history.TABLES | history.DAILY_TABLES | history.ACCOUNT_TABLES | history.TOKEN_TABLES | history.SEARCH_TABLES)
        self.assertEqual(self.every_page(), scanned(self.fixture.index_path))
        self.assertEqual(self.service.dispatch('/history/daily')[0], 200)

    def test_going_back_leaves_a_file_the_earlier_code_opens(self):
        # The commands CLOUD-OPERATIONS.txt gives for going back, run on this index:
        # first from the token tables, then from the summary and first-recorded rows.
        db = sqlite3.connect(self.fixture.index_path)
        db.executescript(token_tables.GOING_BACK)
        self.assertIn(self.tables(), history.KNOWN_TABLES[:3])
        db.execute('DELETE FROM metadata WHERE key IN (?,?)', ('daily_state', 'accounts_state'))
        db.commit()
        db.executescript('DROP TABLE IF EXISTS daily; DROP TABLE IF EXISTS daily_blocks; '
                         'DROP TABLE IF EXISTS daily_signers; DROP TABLE IF EXISTS daily_dirty; '
                         'DROP TABLE IF EXISTS account_first;')
        db.close()
        self.assertEqual(self.tables(), history.TABLES)
        history.Index(self.fixture.index_path).close()
        self.assertEqual(self.tables(), history.TABLES)


if __name__ == '__main__':
    unittest.main()

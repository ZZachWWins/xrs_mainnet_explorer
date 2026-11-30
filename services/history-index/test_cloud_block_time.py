"""Transactions carry their block time at read time; synthetic public history only."""
import sqlite3
import unittest

import test_cloud_archive_independent as fixtures


class TransactionBlockTimeTests(unittest.TestCase):
    def setUp(self):
        self.fixture = fixtures.IndependentCloudArchiveTests('runTest')
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.fixture.start()
        self.service = self.fixture.service

    def block_time(self, slot):
        status, body = self.service.dispatch(f'/history/block/{slot}')
        self.assertEqual(status, 200)
        return body['data']['poh_timestamp']

    def test_every_listed_transaction_has_its_block_time(self):
        status, body = self.service.dispatch('/history/transactions')
        self.assertEqual(status, 200)
        self.assertTrue(body['data'])
        for row in body['data']:
            self.assertIs(type(row['block_time_ms']), int)
            self.assertEqual(row['block_time_ms'], self.block_time(row['slot']))

    def test_address_search_and_single_record_agree_on_time(self):
        row = self.service.dispatch('/history/transactions')[1]['data'][0]
        expected = self.block_time(row['slot'])
        status, single = self.service.dispatch('/history/transaction/' + row['signature'])
        self.assertEqual((status, single['data']['block_time_ms']), (200, expected))
        status, by_address = self.service.dispatch('/history/address/' + row['signer'])
        self.assertEqual(status, 200)
        self.assertIn((row['signature'], expected), {(tx['signature'], tx['block_time_ms']) for tx in by_address['data']})
        status, found = self.service.dispatch('/history/search?q=' + row['signature'])
        self.assertEqual((status, found['type'], found['data']['block_time_ms']), (200, 'transaction', expected))
        status, found = self.service.dispatch('/history/search?q=' + row['signer'])
        self.assertEqual((status, found['type']), (200, 'address'))
        self.assertTrue(all(tx['block_time_ms'] == self.block_time(tx['slot']) for tx in found['data']['transactions']))

    def test_time_is_a_read_annotation_and_stored_records_are_untouched(self):
        self.service.dispatch('/history/transactions')
        db = sqlite3.connect(f'file:{self.service.index_path}?mode=ro', uri=True)
        try:
            stored = [row[0] for row in db.execute('SELECT data FROM transactions')]
        finally:
            db.close()
        self.assertTrue(stored)
        self.assertTrue(all('block_time_ms' not in data for data in stored))


if __name__ == '__main__':
    unittest.main()

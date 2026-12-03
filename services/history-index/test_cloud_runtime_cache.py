"""Archive cache regressions using temporary synthetic public ledgers only."""
import copy
import json
import unittest
from unittest.mock import patch

import cloud_archive as cloud
import history_index as history
import test_cloud_archive_independent as fixture


class RuntimeCacheTests(unittest.TestCase):
    # Reuse only fixture construction/helpers, not the independent test methods.
    setUp = fixture.IndependentCloudArchiveTests.setUp
    close_service = fixture.IndependentCloudArchiveTests.close_service
    fetch = fixture.IndependentCloudArchiveTests.fetch
    start = fixture.IndependentCloudArchiveTests.start
    index_tip = fixture.IndependentCloudArchiveTests.index_tip

    def metadata(self, key):
        index = self.service.read_index()
        try:
            return index.meta(key)
        finally:
            index.close()

    def append(self, through):
        self.records.extend(fixture.blocks(range(self.records[-1]['slot'] + 1, through + 1), self.records[-1]['hash']))
        self.ledger.write_bytes(fixture.serialized(self.records))

    def rewrite_deep_prefix(self):
        records = copy.deepcopy(self.records)
        records[0]['nonce'] = 2  # Same-length change below the stable anchor.
        self.ledger.write_bytes(fixture.serialized(records))

    def test_warm_refresh_reuses_exact_work_but_hashes_the_full_source_before_commit(self):
        self.start()
        with patch.object(cloud, 'work_hash', wraps=cloud.work_hash) as work, \
                patch.object(self.service, 'hash_prefix', wraps=self.service.hash_prefix) as prefix:
            self.service.refresh()
            self.assertEqual(work.call_count, 0)
            self.assertEqual(prefix.call_count, 1)
            self.assertEqual(prefix.call_args.args[1], self.ledger.stat().st_size)
            self.append(9)
            self.service.refresh()
            self.assertEqual(work.call_count, 1, 'only the new exact record needs expensive work verification')
            self.assertEqual(prefix.call_count, 2, 'a full source hash still precedes every commit')

    def test_exact_record_cache_cannot_accept_a_changed_nonce_with_an_old_declared_hash(self):
        self.start()
        before = self.metadata('cloud_generation')
        changed = copy.deepcopy(self.records)
        changed[-1]['nonce'] = 2
        self.ledger.write_bytes(fixture.serialized(changed))
        with patch.object(cloud, 'work_hash', wraps=cloud.work_hash) as work:
            with self.assertRaisesRegex(ValueError, 'header commitment mismatch'):
                self.service.refresh()
            self.assertEqual(work.call_count, 1)
        self.assertEqual(self.metadata('cloud_generation'), before)
        self.assertTrue(self.service.failed)

    def test_cached_stable_prefix_does_not_hide_same_inode_deep_tampering(self):
        self.start()
        before = self.metadata('cloud_generation')
        self.rewrite_deep_prefix()
        with patch.object(cloud, 'work_hash', wraps=cloud.work_hash) as work:
            with self.assertRaisesRegex(ValueError, 'source prefix changed'):
                self.service.refresh()
            self.assertEqual(work.call_count, 0, 'warm suffix verification is cached, but the full source is not trusted')
        self.assertEqual(self.metadata('cloud_generation'), before)
        self.assertEqual(self.index_tip()[0], 8)
        self.assertTrue(self.service.historical('coverage')['coverage']['stale'])

    def test_last_derived_keeper_cannot_rewrite_source_after_the_publication_check(self):
        self.start()
        before_generation = self.metadata('cloud_generation')
        before_anchor = self.metadata('cloud_anchor')
        before_prefix = self.service.verified_prefix[0]
        self.append(13)
        original = self.service.keep_pool_anchors

        def tamper(index):
            original(index)
            self.rewrite_deep_prefix()

        with patch.object(self.service, 'keep_pool_anchors', side_effect=tamper):
            with self.assertRaisesRegex(ValueError, 'source prefix changed'):
                self.service.refresh()
        self.assertEqual(self.index_tip()[0], 8, 'all inserted blocks roll back')
        self.assertEqual(self.metadata('cloud_generation'), before_generation)
        self.assertEqual(self.metadata('cloud_anchor'), before_anchor)
        self.assertEqual(self.service.verified_prefix[0], before_prefix, 'an uncommitted anchor never enters the cache')
        self.ledger.write_bytes(fixture.serialized(self.records))
        self.service.refresh()
        committed = json.loads(self.metadata('cloud_anchor'))
        self.assertEqual(self.service.verified_prefix[0], self.service.prefix_key(committed))
        self.assertNotEqual(self.service.verified_prefix[0], before_prefix)
        self.assertEqual(self.index_tip()[0], 13)

    def test_atomic_source_replacement_at_the_last_keeper_fails_even_if_bytes_match(self):
        self.start()
        before = self.metadata('cloud_generation')
        self.append(9)
        original = self.service.keep_pool_anchors

        def replace(index):
            original(index)
            replacement = self.root / 'replacement.dat'
            replacement.write_bytes(fixture.serialized(self.records))
            replacement.replace(self.ledger)

        with patch.object(self.service, 'keep_pool_anchors', side_effect=replace):
            with self.assertRaisesRegex(ValueError, 'source replaced or truncated'):
                self.service.refresh()
        self.assertEqual(self.metadata('cloud_generation'), before)
        self.assertEqual(self.index_tip()[0], 8)

    def test_deterministic_work_cache_is_bounded(self):
        with patch.object(cloud, 'WORK_CACHE_RECORDS', 2):
            self.start()
            self.append(15)
            self.service.refresh()
            self.assertLessEqual(len(self.service.verified_work), 2)

    def test_sparse_chain_can_use_its_newest_completed_block_when_only_that_overlap_is_fresh(self):
        self.start()
        self.clock = 2088.0  # Block 8 is exactly 120s old, block 7 is 121s old.
        answer = self.service.checkpoint()
        self.assertEqual(answer['attestation']['anchor_slot'], 8)
        self.clock = 2089.0
        with self.assertRaises(ValueError):
            self.service.checkpoint()

    def test_newest_shared_block_must_match_even_when_an_older_anchor_is_fresh(self):
        self.start()
        live = self.fetch()
        live['data'][0]['hash'] = 'f' * 64
        self.live_override = live
        with self.assertRaisesRegex(ValueError, 'anchor mismatch'):
            self.service.checkpoint()
        self.assertTrue(self.service.failed)


if __name__ == '__main__':
    unittest.main()

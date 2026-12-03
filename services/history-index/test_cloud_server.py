"""Bounded threaded HTTP serving: many requests at once, and a hard cap."""
import http.client
import json
import socket
import threading
import time
import unittest
from unittest.mock import patch

import cloud_archive as cloud
import test_cloud_archive_independent as fixtures


class ServerTests(unittest.TestCase):
    def setUp(self):
        self.fixture = fixtures.IndependentCloudArchiveTests('runTest')
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.fixture.start()
        self.service = self.fixture.service

    def serve(self, archive, slots=cloud.MAX_REQUESTS):
        server = cloud.make_server(archive, ('127.0.0.1', 0), slots)
        thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.05}, daemon=True)
        thread.start()

        def stop():
            server.shutdown()
            server.server_close()
            thread.join(5)
        self.addCleanup(stop)
        return server.server_address[1]

    @staticmethod
    def get(port, path, timeout=10):
        connection = http.client.HTTPConnection('127.0.0.1', port, timeout=timeout)
        try:
            connection.request('GET', path)
            response = connection.getresponse()
            return response.status, dict(response.getheaders()), json.loads(response.read())
        finally:
            connection.close()

    def test_real_routes_answer_through_the_socket_with_their_headers(self):
        port = self.serve(self.service)
        status, headers, body = self.get(port, '/history/coverage')
        self.assertEqual(status, 200)
        self.assertEqual(headers['X-Xeris-Network'], 'mainnet')
        self.assertEqual(headers['X-Xeris-Chain-Id'], 'xeris-mainnet-v4')
        self.assertEqual(headers['Cache-Control'], 'no-store')
        self.assertNotIn('Retry-After', headers)
        self.assertEqual(body['data']['tip']['slot'], 8)
        status, headers, _ = self.get(port, '/history/daily/1')
        self.assertEqual((status, headers['Retry-After']), (503, str(cloud.RETRY_SECONDS)))

    def test_a_token_route_not_ready_yet_answers_503_with_retry_after_through_the_socket(self):
        port = self.serve(self.service)
        status, headers, body = self.get(port, '/history/tokens/newest')
        self.assertEqual((status, headers['Retry-After'], body['error']['code']), (503, str(cloud.RETRY_SECONDS), 'not_ready'))
        self.assertEqual(body['progress']['tip_slot'], 8)
        status, headers, body = self.get(port, '/history/token/xeris_usdc/moves')
        self.assertEqual((status, headers['X-Xeris-Chain-Id']), (200, 'xeris-mainnet-v4'))
        self.assertEqual((body['data'], body['next'], body['truncated'], body['counted_through_slot']), ([], None, False, 8))
        status, _headers, body = self.get(port, '/history/coverage')
        self.assertEqual(body['data']['tokens']['wire']['status'], 'ready')

    def test_backup_socket_reply_contains_complete_blocks_and_strict_range_errors(self):
        port = self.serve(self.service)
        status, headers, body = self.get(port, '/history/backup?after_slot=6&limit=10000')
        self.assertEqual((status, headers['X-Xeris-Chain-Id']), (200, 'xeris-mainnet-v4'))
        self.assertEqual([row['slot'] for row in body['blocks']], [7, 8])
        self.assertEqual(len(body['transactions']), 1)
        self.assertEqual(body['blocks'][0]['transactions'], [body['transactions'][0]['signature']])
        self.assertTrue(body['complete'])
        self.assertEqual(self.get(port, '/history/backup?limit=10001')[0], 400)
        self.assertEqual(self.get(port, '/history/backup?after_slot=9')[0], 409)

    def test_many_requests_are_answered_at_once_on_their_own_snapshots(self):
        # A slow request no longer holds up the others: with one thread they would
        # take 16 x 0.3 s; here eight run side by side, each on its own snapshot.
        active, most, lock = 0, 0, threading.Lock()
        original = self.service.dispatch

        def slow(target, method='GET'):
            nonlocal active, most
            with lock:
                active += 1
                most = max(most, active)
            try:
                time.sleep(0.3)
                return original(target, method)
            finally:
                with lock:
                    active -= 1
        port = self.serve(type('Slow', (), {'dispatch': staticmethod(slow)})(), slots=16)
        results, started = [], time.monotonic()
        paths = ['/history/coverage', '/history/blocks', '/history/block/3', '/history/transactions',
                 '/v2/block/slot/2', '/health', '/history/search?q=4', '/history/accounts'] * 2

        def one(path):
            results.append((path, self.get(port, path)[0]))
        threads = [threading.Thread(target=one, args=(path,)) for path in paths]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(10)
        self.assertEqual(sorted(results), sorted((path, 200) for path in paths))
        self.assertGreater(most, 4)
        self.assertLess(time.monotonic() - started, 16 * 0.3 / 2)
        # The background refresh writes while readers hold their snapshots.
        self.fixture.records.extend(fixtures.blocks(range(9, 11), self.fixture.records[-1]['hash'],
                                                    branch=7, transaction_slot=9))
        self.fixture.ledger.write_bytes(fixtures.serialized(self.fixture.records))
        writer = threading.Thread(target=self.service.refresh)
        results.clear()
        threads = [threading.Thread(target=one, args=(path,)) for path in paths]
        writer.start()
        for thread in threads:
            thread.start()
        for thread in threads + [writer]:
            thread.join(10)
        self.assertEqual(sorted(results), sorted((path, 200) for path in paths))
        self.assertEqual(self.get(port, '/history/coverage')[2]['data']['tip']['slot'], 10)

    def test_a_request_beyond_the_cap_is_refused_at_once_and_the_slots_come_back(self):
        release, entered = threading.Event(), threading.Semaphore(0)
        original = self.service.dispatch

        def held(target, method='GET'):
            if target == '/hold':
                entered.release()
                release.wait(10)
                return 200, {'held': True}
            return original(target, method)
        port = self.serve(type('Held', (), {'dispatch': staticmethod(held)})(), slots=2)
        holders = [threading.Thread(target=self.get, args=(port, '/hold')) for _ in range(2)]
        for thread in holders:
            thread.start()
        for _ in holders:
            self.assertTrue(entered.acquire(timeout=5))
        for _ in range(5):
            started = time.monotonic()
            status, headers, body = self.get(port, '/history/coverage')
            self.assertEqual((status, body), (503, {'error': 'Archive busy'}))
            self.assertEqual(headers['Retry-After'], str(cloud.RETRY_SECONDS))
            self.assertEqual(headers['X-Xeris-Network'], 'mainnet')
            self.assertEqual(headers['X-Xeris-Chain-Id'], 'xeris-mainnet-v4')
            self.assertLess(time.monotonic() - started, 1)
        release.set()
        for thread in holders:
            thread.join(5)
        # Every slot is given back, whether its request succeeded or failed.
        for path in ('/history/coverage', '/history/nothing', '/history/coverage', '/history/coverage'):
            self.assertIn(self.get(port, path)[0], (200, 404))

    def test_a_silent_connection_holds_its_slot_only_until_the_request_timeout(self):
        with patch.object(cloud, 'REQUEST_SECONDS', 0.3):
            port = self.serve(self.service, slots=1)
            silent = socket.create_connection(('127.0.0.1', port))
            self.addCleanup(silent.close)
            time.sleep(0.1)
            self.assertEqual(self.get(port, '/history/coverage')[0], 503)
            time.sleep(0.6)
            self.assertEqual(self.get(port, '/history/coverage')[0], 200)

    def test_a_trickling_connection_holds_its_slot_only_until_the_request_deadline(self):
        with patch.object(cloud, 'REQUEST_SECONDS', 0.3):
            port = self.serve(self.service, slots=1)
            trickle = socket.create_connection(('127.0.0.1', port))
            self.addCleanup(trickle.close)
            stop = threading.Event()
            self.addCleanup(stop.set)

            def send():
                # Each line comes well inside the per-read timeout, never finishing the request.
                try:
                    trickle.sendall(b'GET /history/coverage HTTP/1.1\r\n')
                    for number in range(30):
                        if stop.wait(0.1):
                            return
                        trickle.sendall(b'X-Line-%d: 1\r\n' % number)
                except OSError:
                    pass
            sender = threading.Thread(target=send, daemon=True)
            sender.start()
            self.addCleanup(sender.join, 5)
            time.sleep(0.1)
            self.assertEqual(self.get(port, '/history/coverage')[0], 503)
            # Past the deadline the slot is given back, though no read ever waited 0.3 s.
            time.sleep(0.6)
            self.assertEqual(self.get(port, '/history/coverage')[0], 200)
            # The trickling connection was closed without an answer.
            trickle.settimeout(2)
            try:
                self.assertEqual(trickle.recv(65536), b'')
            except ConnectionResetError:
                pass

    def test_an_answer_is_sent_whole_after_a_request_that_used_most_of_its_time(self):
        with patch.object(cloud, 'REQUEST_SECONDS', 0.5):
            port = self.serve(self.service, slots=1)
            connection = socket.create_connection(('127.0.0.1', port))
            self.addCleanup(connection.close)
            connection.sendall(b'GET /history/coverage HTTP/1.1\r\n')
            time.sleep(0.4)
            connection.sendall(b'Host: x\r\n\r\n')
            connection.settimeout(5)
            raw = b''
            while chunk := connection.recv(65536):
                raw += chunk
            head, _, body = raw.partition(b'\r\n\r\n')
            self.assertTrue(head.startswith(b'HTTP/1.0 200'), head)
            self.assertEqual(json.loads(body)['data']['tip']['slot'], 8)


if __name__ == '__main__':
    unittest.main()

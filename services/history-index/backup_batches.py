"""Bounded, read-only export of a freshly verified archive generation.

This serves the derived public index, never source ledger bytes or private files.
Its evidence is the archive's existing local-node canonical verification, not a
new independent consensus proof. Consumers must verify parent/checkpoint links.
"""
import json
import re
import time

import history_index as h
from wire import decode, merkle

MAX_BLOCKS = 10_000
DEFAULT_BLOCKS = 1000
MAX_BYTES = 4 * 1024 * 1024
MAX_TRANSACTIONS_PER_BLOCK = 4096
MAX_ADDRESSES_PER_TRANSACTION = 4096
QUERY_SECONDS = 2
QUERY_VM_STEPS = 5_000_000
HASH = re.compile(r'^[0-9a-f]{64}$')
ADDRESS = re.compile(r'^[1-9A-HJ-NP-Za-km-z]{32,44}$')


class BackupError(ValueError):
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status, self.code = status, code


def require(ok, message):
    if not ok:
        raise BackupError(503, 'backup_not_ready', message)


def query(params):
    if set(params) - {'after_slot', 'limit'}:
        raise BackupError(400, 'invalid_backup_query', 'Unsupported backup parameter.')
    values = {}
    for key, default in (('after_slot', '0'), ('limit', str(DEFAULT_BLOCKS))):
        value = params.get(key, [default])
        if (len(value) != 1 or type(value[0]) is not str
                or not re.fullmatch(r'(?:0|[1-9][0-9]{0,15})', value[0])):
            raise BackupError(400, 'invalid_backup_query', 'Invalid backup range.')
        values[key] = int(value[0])
    if values['after_slot'] >= 2**53 or not 1 <= values['limit'] <= MAX_BLOCKS:
        raise BackupError(400, 'invalid_backup_query', 'Backup range exceeds the supported bound.')
    return values['after_slot'], values['limit']


def answer(archive, params, *, max_age=120, max_bytes=MAX_BYTES):
    after, limit = query(params)
    with archive.state_lock:
        require(not archive.failed, 'Archive verification is not ready.')
        epoch = archive.epoch
    index = archive.read_index()
    deadline, steps = time.monotonic() + QUERY_SECONDS, 0

    def budget():
        nonlocal steps
        steps += 1000
        return int(steps > QUERY_VM_STEPS or time.monotonic() >= deadline)

    index.db.set_progress_handler(budget, 1000)
    try:
        generation = json.loads(index.meta('cloud_generation') or 'null')
        coverage = json.loads(index.meta('cloud_coverage') or 'null')
        require(index.meta('chain_id') == h.CHAIN and type(generation) is dict
                and type(generation.get('id')) is str and HASH.fullmatch(generation['id'])
                and type(generation.get('verified_at_ms')) is int and generation['verified_at_ms'] > 0
                and 0 <= archive.now() * 1000 - generation['verified_at_ms'] <= max_age * 1000,
                'Archive generation is not freshly verified.')
        first = index.db.execute('SELECT slot FROM blocks ORDER BY slot LIMIT 1').fetchone()
        last = index.db.execute('SELECT slot,hash FROM blocks ORDER BY slot DESC LIMIT 1').fetchone()
        require(first and last, 'Archive history is empty.')
        tip = {'slot': last['slot'], 'hash': last['hash']}
        require(generation.get('tip') == tip and type(coverage) is dict
                and coverage.get('chain_id') == h.CHAIN and coverage.get('tip') == tip
                and coverage.get('indexed_from') == first['slot'], 'Archive generation does not match its rows.')
        checkpoint = index.db.execute('SELECT hash FROM blocks WHERE slot=?', (h.CHECKPOINT_SLOT,)).fetchone()
        require(checkpoint and checkpoint['hash'] == h.CHECKPOINT_HASH, 'Archive checkpoint does not match.')
        if after > tip['slot']:
            raise BackupError(409, 'backup_cursor_conflict', 'Backup position is beyond the verified archive tip.')
        if after == 0:
            require(first['slot'] == 1, 'Backup cannot skip unavailable genesis history.')
            previous = {'slot': 0, 'hash': ''}
        else:
            row = index.db.execute('SELECT slot,hash FROM blocks WHERE slot=?', (after,)).fetchone()
            require(row, 'Backup position is missing from this generation.')
            previous = dict(row)
        coverage = {**coverage, 'verified_at_ms': generation['verified_at_ms'], 'stale': False}
        result = {'schema_version': 1, 'chain_id': h.CHAIN,
                  'checkpoint': {'slot': h.CHECKPOINT_SLOT, 'hash': h.CHECKPOINT_HASH},
                  'generation': generation['id'], 'indexed_from': first['slot'],
                  'source_tip': tip, 'previous': previous, 'blocks': [], 'transactions': [],
                  'next_after_slot': after, 'complete': after == tip['slot'], 'coverage': coverage}
        # Reserve space for changed decimal lengths, commas and complete's spelling.
        size = len(h.canonical(result).encode()) + 64
        require(size <= max_bytes, 'Backup metadata exceeds the response bound.')
        parent, next_slot = previous['hash'], after + 1
        rows = index.db.execute('SELECT slot,hash,parent,length(CAST(data AS BLOB)) AS bytes FROM blocks '
                                'WHERE slot>? AND slot<=? ORDER BY slot LIMIT ?', (after, tip['slot'], limit))
        for row in rows:
            require(time.monotonic() < deadline, 'Backup query exceeded its time bound.')
            require(row['slot'] == next_slot and row['parent'] == parent, 'Backup range contains a gap or parent mismatch.')
            require(type(row['bytes']) is int and row['bytes'] > 0, 'Invalid indexed block size.')
            if size + row['bytes'] + 1 > max_bytes:
                require(result['blocks'], 'One complete block exceeds the backup response bound.')
                break
            block = index.block(row['slot'])
            signatures = block.get('transactions')
            require(block.get('slot') == row['slot'] and block.get('hash') == row['hash']
                    and block.get('previous_hash') == parent and type(signatures) is list
                    and len(signatures) <= MAX_TRANSACTIONS_PER_BLOCK and len(set(signatures)) == len(signatures)
                    and block.get('transaction_count') == len(signatures), 'Invalid indexed block membership.')
            tx_rows = index.db.execute('SELECT signature,slot,position,length(CAST(data AS BLOB)) AS bytes '
                                      'FROM transactions WHERE slot=? ORDER BY position LIMIT ?',
                                      (row['slot'], MAX_TRANSACTIONS_PER_BLOCK + 1)).fetchall()
            require([tx['signature'] for tx in tx_rows] == signatures, 'Backup transaction membership is incomplete.')
            transactions, wires = [], []
            block_size = len(h.canonical(block).encode()) + 1
            oversized = size + block_size > max_bytes
            for position, tx_row in enumerate(tx_rows):
                require(time.monotonic() < deadline, 'Backup query exceeded its time bound.')
                require(type(tx_row['bytes']) is int and tx_row['bytes'] > 0, 'Invalid indexed transaction size.')
                if oversized or size + block_size + tx_row['bytes'] + 1 > max_bytes:
                    oversized = True
                    break
                tx = index.transaction(tx_row['signature'])
                require(tx.get('signature') == tx_row['signature']
                        and tx_row['position'] == position and tx.get('position') == position
                        and tx.get('slot') == row['slot'] and tx.get('block_hash') == block['hash'],
                        'Backup transaction position does not match its block.')
                decoded, wire = decode(tx.get('wire_base64'))
                require(all(tx.get(key) == value for key, value in decoded.items()), 'Backup transaction wire does not match its record.')
                addresses = [item[0] for item in index.db.execute('SELECT address FROM addresses WHERE signature=? '
                             'ORDER BY address LIMIT ?', (tx_row['signature'], MAX_ADDRESSES_PER_TRANSACTION + 1))]
                require(len(addresses) <= MAX_ADDRESSES_PER_TRANSACTION
                        and all(type(address) is str and ADDRESS.fullmatch(address) for address in addresses)
                        and set(tx['addresses']) <= set(addresses), 'Backup address membership is incomplete.')
                tx['backup_addresses'] = addresses
                block_size += len(h.canonical(tx).encode()) + 1
                if size + block_size > max_bytes:
                    oversized = True
                    break
                transactions.append(tx)
                wires.append(wire)
            if oversized:
                require(result['blocks'], 'One complete block exceeds the backup response bound.')
                break
            require(merkle(wires) == block['merkle_root'], 'Backup transaction Merkle root does not match.')
            result['blocks'].append(block)
            result['transactions'].extend(transactions)
            result['next_after_slot'] = row['slot']
            size += block_size
            parent, next_slot = block['hash'], row['slot'] + 1
        require(result['blocks'] or after == tip['slot'], 'Backup range is incomplete.')
        result['complete'] = result['next_after_slot'] == tip['slot']
        require(len(h.canonical(result).encode()) <= max_bytes, 'Backup response exceeds the byte bound.')
        require(time.monotonic() < deadline, 'Backup query exceeded its time bound.')
        with archive.state_lock:
            require(not archive.failed and archive.epoch == epoch
                    and 0 <= archive.now() * 1000 - generation['verified_at_ms'] <= max_age * 1000,
                    'Archive generation changed during backup; retry the same position.')
        return result
    finally:
        index.db.set_progress_handler(None, 0)
        index.close()

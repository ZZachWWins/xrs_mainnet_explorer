# Automatic public history backup

**Switched off (Dec 31, 2026).** The copy stands still since Dec 5, 2026, 10:06 UTC,
at block 320,986: the collector had taken the chain's newest block, and the network
replaced that one block a moment later. Its successor does not join the stored one
("Archive continuation does not join stored history"), and nothing here can go back
a block, so every run since then failed. The scheduled function `archive-record` and
the address `archive-status` described below are gone; the collector's code and the
stored objects stay. The history Function gives no answer from a copy older than a
day. Before it is switched on again:
  - take only blocks that are at least 200 behind the source's tip (the network
    replaces up to 64);
  - start in a new namespace, or go back to the last common block;
  - divide the manifest: with 15,367 transactions (Dec 31) one file of 4 MiB lasts
    only until about 17,000 to 20,000;
  - report it when the copy falls behind.

The Sydney archive remains the primary public history service. The Netlify
`archive-record` scheduled function now copies its verified public block and
transaction history into the site's `xeris-explorer-history` Blobs store every
minute. Netlify does not collect chain history without this function.

No validator code, transaction signer, wallet key or node database is changed by
this collector. The source is the fixed anonymous HTTPS endpoint
`https://explorer-api.xerisweb.com/history/backup`. The scheduler takes no caller
arguments; Netlify's scheduled-function dispatcher has no public invocation URL.
Blobs access uses only the platform-provided runtime context, with strong reads.

## Catch-up and publication

Each run resumes from `chains/xeris-mainnet-v4/incremental/current.json` and copies
at most four source batches within a 25-second work budget. Each source batch
contains at most 10,000 complete blocks and 4 MiB of JSON. A partial block is never
accepted. The complete history is accumulated across invocations, starting at
block 1, rather than limited to the node's recent transaction window.

The collector checks chain and checkpoint identity, fresh verified source
coverage, contiguous slots and parent links, every transaction's block position,
complete transaction membership, and immutable signed-wire consistency when
rechecking existing records. Source history is the archive's verified canonical
evidence; the collector is not an independent consensus verifier.

Block shards, block-hash indexes, full transaction records and address indexes
are content addressed. Transaction and address indexes use sorted pages of at
most 1,000 entries; a late receipt participant inserts into or splits only the
affected page. Existing shards are prefetched with at most eight concurrent reads.
Unchanged objects are reused. New objects and an immutable
manifest are written before a compare-and-swap update of the checkpoint. A
timeout, source error or competing collector cannot expose half of a batch.
Nothing deletes the old generations. A changed canonical parent, checkpoint or
known execution outcome stops publication for operator review.

After catching up, each run also sweeps a bounded part of older history. This
records delayed receipts and additional indexed participants without duplicating
transactions or rewinding the published tip. Confirmed outcomes do not become
unknown just because the source temporarily has weaker receipt evidence.

## Reading and verification

The existing v1 snapshot remains readable during bootstrap. The automatic reader
selects v2 only after its recorded history crosses the pinned checkpoint and is
at least as recent as v1. Cursors remain pinned to an immutable generation, so
the next page does not change underneath the reader. List pages are assembled
from stored records without rewriting every historical list whenever a block
arrives. Files are checked against their content hash on read.

`GET /.netlify/functions/archive-status` reports the committed stored tip, last
observed source tip, block and transaction counts, last successful publication
time, age, and receipt sweep position. It cannot trigger collection, choose a
store, or modify data. After deployment, verify that the scheduled function is
listed as Scheduled in Netlify and that this endpoint advances across successive
runs. An age over three minutes is reported as delayed. A source tip is the last
one observed successfully, not a guarantee that a disconnected chain has stopped.

The history API continues to label a Blob answer as a stored snapshot. Token
analytics and daily derived tables still use Sydney; the backup retains the raw
signed transactions and indexed history, not every derived table or live account
state. Those broader datasets must not be advertised as independently backed up.

## Bounds and operations

Initial catch-up can take multiple scheduled runs. Network and storage latency
determine its duration; serving current Sydney data need not wait for backup
completion. Each object is capped at 8 MiB, a manifest at 4 MiB and the supported
file/page inventory at 50,000 entries. Hitting a bound preserves the last good
checkpoint and requires index partitioning before collection resumes. These are
explicit resource limits, not permission to omit old records. Immutable
generations are retained; retention/garbage collection is intentionally absent
and storage growth should be monitored.

If the source is unavailable, scheduled runs retry from the same committed
position. Never reset the checkpoint to skip missing blocks. A fork or changed
source history requires a reviewed rebuild in a separate namespace and atomic
activation; this collector never silently overwrites conflicting history.

The scheduled handler stops waiting at its deadline, including a stalled storage
read. The storage SDK does not expose cancellation for every operation: an
already issued immutable write may finish later, and an already issued complete
checkpoint CAS may succeed. Both are safe to retry; no further publication is
started after the deadline. The platform's 30-second invocation limit remains an
additional hard bound.

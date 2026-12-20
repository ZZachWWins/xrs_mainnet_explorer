# Mainnet XRS swap volume

The Explorer reports the XRS/xUSDC pool alone. Each confirmed swap contributes its XRS leg once and its xUSDC leg once. These two amounts describe the same turnover in different units. Deposits, withdrawals, wrapping, failed instructions, coin launches and other markets are excluded. The input fee stays in the pool. Fees in XRS and xUSDC are reported separately and exclude network charges.

## Data sources and checkpoints

The committed aggregate starts at pool creation and ends at block 683106. The pool archive confirms four swaps at blocks 28171, 28288, 192723 and 192727. Both earlier swaps are also in the price seed. The public transaction archive contains no additional swap before the reserve observation at block 647493. Two earlier liquidity additions lacked execution outcomes, so replay resumes from that observed balance. No volume is assigned to either liquidity instruction.

For the following 163 swaps and two successful liquidity additions, replay in block, transaction and instruction order reproduced all 139 later recorded observations through 683106. Both reserves and total pool shares matched at every checkpoint. The initial aggregate holds only totals and recent minute buckets. Its block hash and time are in `data/volume-seed.json`.

The existing price recorder queues an observed state for a later run. It checks the archive at both boundaries after at least 64 more blocks. Each page must come from the same gap-free transaction snapshot. A swap needs a successful canonical receipt and a successful instruction result. The replay checks the signed minimum and exact final reserves, fee rate and LP supply before a conditional write advances the checkpoint. A conflict, incomplete replay or archive timeout leaves the previous totals available. No browser request can advance the checkpoint.

## Reading the figures

`GET /.netlify/functions/market-volume` returns the latest reconciled slot and block time. The day ends at the last full UTC minute at that block. Lifetime totals include the partial minute. Amounts are raw decimal strings with 9 places for XRS and 6 for xUSDC. The timestamp always travels with the totals. When no aggregate can be read the endpoint returns 503.

Run `node --test test/market-volume.test.mjs` to exercise precision, dates, cursor continuation, receipts and concurrent writes in memory.

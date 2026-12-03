# External explorer history archive

This service prepares a searchable archive outside the audited L1. It never signs,
submits transactions, restarts a node, changes node configuration, or writes to a
node ledger/receipt database. Source SQLite connections use `mode=ro`,
`query_only=ON`, and an explicit read transaction. Only the explicitly named public
source files are opened; adjacent key files must never be supplied or scanned.

The archive indexes block slot and hash, transaction signature, and participating
addresses. Every indexed transaction retains its complete signed wire, raw
instructions, and decoded fields where supported. Raw amounts are decimal strings.
An included transaction has `status: unknown` until complete, matching instruction
outcomes are available. A receipt for one instruction does not establish that all
instructions succeeded.

## What is implemented

- Durable derived SQLite database with foreign-key indexes and atomic ingestion.
- Three-node observer import with chain/checkpoint binding, stored-evidence digest,
  agreement, transaction order/Merkle, and complete receipt checks. SQLite receipt imports also validate ordered effect
  summaries against decoded wires, slot/signature, and block timestamps, preserving
  signed SQLite amounts as their original unsigned decimal values.
- Streaming historical JSONL backfill into a **new** index. It recomputes every
  block's v4 scrypt header commitment and transaction Merkle root, checks parent
  linkage and the pinned checkpoint, and matches every observer-overlap block.
- A fixed ledger byte-prefix snapshot, rehashed after ingestion. Source truncation,
  replacement, changed prefix, partial final record, or contradictory evidence
  aborts the import. Concurrent appends are left for the next observer refresh.
- Stable SQLite pagination: a cursor binds query, canonical tip, and revision.
  Appending does not skip/repeat existing rows. Replacing a branch invalidates
  previous cursors and atomically removes orphaned transaction/address indexes.
- Honest coverage: earliest retained slot, tip/hash, absent slot ranges, record
  counts, outcome coverage, observer interval, source-prefix digest, and revision.
- Immutable JSON exports with per-file SHA-256/size and a generation manifest.
- Netlify Blobs adapter, public read-only API handler, and isolated tests.

“Canonical” here means consistent with the supplied local ledger, checkpoint and
three-node observer evidence. The service does **not** independently validate
producer certificates, hybrid signatures, difficulty, or recovery/gap certificates.
A parent-linked jump in slot numbers is disclosed as a gap; no empty block is
invented. Slot 1 is the first produced block; the initial genesis state is not
represented as a fictitious slot-0 transaction.

Address coverage consists of message account keys, supported native/token embedded
addresses, and receipt participants. Unparsed instruction fields and contract state
history are not claimed to be a complete address/token/contract index. Full original
block JSON, including producer certificate fields, remains in the source ledger;
this compact searchable archive retains block metadata and complete transaction
wires, not every producer certificate byte.

## Transaction block time

Public transaction responses (`/history/transactions`, `/history/address/<address>`,
`/history/transaction/<signature>` and search results) carry `block_time_ms`: the
`poh_timestamp` of the transaction's block, or `null` if the block has none. It is added
when a response is built, so stored signed records and exports are byte-for-byte
unchanged. Explorers can show a date for every row without one block lookup per row.

## Daily summary

`GET /history/daily` (browsers: `/.netlify/functions/history/daily`) answers one small
document with a row per UTC day, from the first indexed block's day to the tip's day:

```json
{"generation": "<64 hex>", "coverage": {"...": "as every route", "tip": {"slot": 191809}},
 "data": {"complete_through_slot": 191809, "undated": {"blocks": 0, "transactions": 0},
  "days": [{"day": "2026-11-23", "first_slot": 1, "last_slot": 26954, "blocks": 26954,
    "proposers": {"<address>": 9000},
    "transactions": {"total": 3, "confirmed": 2, "partial": 0, "failed": 0, "unknown": 1},
    "kinds": {"native_transfer": 3, "token_transfer": 0, "...": 0},
    "xrs_moved_raw": "20000000000", "xrs_unknown_raw": "0",
    "token_transfers": {"xeris_usdc": {"total": 1, "confirmed": 1}},
    "active": 2, "new": 2, "finished": true}]}}
```

- Outcomes are counted as stored. `xrs_moved_raw` sums `amount_raw` of native-transfer
  instructions known to have run (confirmed transactions, and the instructions that ran in
  partial ones); `xrs_unknown_raw` holds those still waiting on an outcome. Both are decimal
  strings, summed with Python integers.
- `kinds` counts a transaction once under each instruction kind it contains, with the names
  `wire.py` gives; every known kind is present, zeros included.
- `active` is the number of distinct transaction signers that day and `new` how many of them
  signed for the first time in the indexed history. The `addresses` table is not used: it
  also holds program ids.
- A block with no usable `poh_timestamp` is counted under `undated`, never in a day. A time
  is not usable when it is missing, before 2026-11-23 (the day of block 1), or more than a
  day past the time of the stored block before it, so one producer with a wrong clock cannot
  add years of empty days. Only the first block after a halt longer than a day is affected
  that way. A day with no block at all is listed with zero figures and null slots. Only the last day has
  `finished: false`.
- Every block and transaction is counted once: the days plus `undated` add up to
  `coverage.counts`.

The summary lives in four derived tables (`daily`, `daily_blocks`, `daily_signers`,
`daily_dirty`) and the metadata key `daily_state`, and is updated by `cloud_archive.py`
inside each refresh's transaction, before coverage and generation are published. Replaced
blocks are uncounted and recounted; an outcome or block time that arrives later marks its
slot in `daily_dirty` (from `Index._receipt` and `Index._put`, so the offline import
commands are covered too) and its day is recomputed on the next refresh. On an index
without the summary, the first refreshes build it behind a watermark, 20,000 blocks per
refresh, and the route answers 503 `not_ready` (with progress in `daily`) until it reaches
the tip. Each refresh also compares the number of counted blocks with the stored blocks up
to the watermark; a block stored or removed below it without a reorganisation (an offline
backfill into a copied index) rebuilds the summary the same way. A failure in the summary code never fails a refresh: it is rolled back, marked
unavailable, and rebuilt from nothing by the next refresh.

## First recorded activity

`GET /history/accounts[?cursor=...]` pages through every address with the slot of its
earliest indexed appearance (an address row of a transaction, or a block's proposer; the
system address `111…1` is left out), 100 rows a page, ordered by that slot and then
address. The answer shape is unchanged: `basis: "earliest_indexed_activity"`, `data` rows
`{address, first_seen_slot, first_seen_timestamp_ms}`, `truncated`, `cursor`,
`snapshot_tip`, `generation` and `coverage`. It is earliest indexed activity, never wallet
creation or a balance.

The rows are no longer worked out on each request. `cloud_archive.py` keeps them in the
derived table `account_first` (one row per address) with the metadata key
`accounts_state`, inside each refresh's transaction, in the same way and with the same
step sizes as the daily summary: behind a `through_slot` watermark, at most 20,000 blocks
(and 3 seconds) per refresh. A reorganisation removes the rows first seen above the
common ancestor and recounts the replaced blocks. Each refresh compares the number of
blocks and of transaction address rows up to the watermark with the numbers it counted;
rows stored or removed below it without a reorganisation (an offline import into a copied
index) rebuild the table from nothing. A request only reads one indexed page of the table.
Until the watermark reaches the tip, the route answers 503 with `error.code: "not_ready"`,
`Retry-After`, and progress in `accounts` (`status`, `complete_through_slot`, `tip_slot`),
without reading the table. A failure in this code never fails a refresh: it is rolled back,
marked unavailable and rebuilt by the next refresh.

## Token tables

`token_tables.py` keeps the tokens' history for the site, in two parts with their own
metadata keys, so neither can clear the other.

- **Wire tables** (`tokens_wire_state`), counted from the archived transactions, whose
  instructions are decoded again from their stored bytes: `token_move` (every issue, send
  and burn, with its outcome; a `wrap_xrs` is counted as an issue of wXRS, `xrs_native`, to
  the signer and an `unwrap_xrs` as a burn of it from the signer, the same raw amount, which
  is how the node's receipt names them and how wXRS's supply moves on Mainnet), `token_activity` (running totals per token, including
  lifetime receiving wallets and `last_confirmed_slot`, the block of the newest issue, send or
  burn that went through: raised by each confirmed move, and counted again from `token_move`
  only when a confirmed move at or above it is taken back, so failed and unknown moves never
  cost a recount), `address_token` (each wallet's tokens), `pool_call`,
  `pool_event` and `pool_replay` (each pool created on the chain, replayed from its
  confirmed instructions with the constant-product rule; every `pool_event` row changes
  the reserves, so a confirmed swap or deposit of 0 is passed without a row; it waits at an instruction whose
  outcome is unknown and stops at a method whose effect is not documented). Calls are kept
  for every pool from its first one: a deployed pool's, and also any call whose method is a
  pool method (`swap_a_to_b`, `swap_b_to_a`, `add_liquidity`, `remove_liquidity`) or whose
  contract is the pool a mirrored launch names (`launch.dex_pool_id`). A pool met first by
  such a call, which is how a launch's pool appears when the launch finishes (no
  `contract_deploy`, so no starting reserves), is kept `stopped` with `stopped_reason:
  "no_deploy"`: its calls are counted (its last 24 hours of trades), nothing is replayed,
  and a reorganisation keeps it so. A deploy met after such calls starts its replay from
  the beginning, unless it failed: a failed deploy (also one whose outcome turns failed
  later) leaves the pool, and a pool met first by one, `no_deploy`. A swap-method call to a contract that is no pool adds only such a row. And
  `tokens_dirty` (slots whose outcome arrived later), `call_index` (every contract call and
  deploy, and every move whose sender or receiver is no wallet address, by target) and
  `pool_gate` (for launch pools, each instruction that could change one without calling it;
  see below). Calls to an ID of the form `lp_<launch>_xrs_pool` are kept whatever their
  method. They are built like the daily summary,
  behind a watermark, at most 20,000 blocks, 50,000 transactions and 2 seconds per refresh,
  and rebuilt from nothing after a fault, a version change or an unexpected revision (each
  rebuild starts a new wire `epoch`, so every launch pool's proof is worked out again). Only
  confirmed instructions change a wallet's tokens, receiving-wallet counts or prices. A
  reorganisation takes back each removed row from the running totals.
- **Mirror tables** (`tokens_mirror_state`), a copy of the node's own lists:
  `token_registry`, `pool_registry` (with a contract read's `owner` and `created_slot`),
  `token_pool`, `launch` (with the launch contract's `owner`, `contract_type` and
  `total_supply` as the chain records them), with `token_absent`,
  `token_unreadable` and `token_queue` beside them. Before each refresh's writer transaction
  the service reads at most 30 answers from the same host's node within 2 seconds: first
  `/v2/stats` (the node's slot, taken from the single reads' share, which leaves 11), then single
  tokens or contracts the chain has just named, the next pages of the token, pool and
  contract lists, and launches still open. A revision change never clears the mirror; a
  version change builds a new generation that is served only once it has finished a whole
  pass; launches the served generation holds are carried into the new one as its contract
  pass meets them, so none is missing at the switch, and each carried launch is also read
  again so the new generation holds it in the new form. One token is read as the site's `token()` reads it: after `just_below(id)` (the ID
  with its last character lowered by one byte, then U+10FFFF 32 times), looking past a
  first row that sorts before it with one read of 100 rows; it goes into `token_absent` only
  when a row after it shows it, or the end of the list (fewer than 100 rows and the node's
  `next_after` empty). The single-token reads never take more than their 12: a read they
  cannot afford waits for the next refresh. A token named by a confirmed instruction is
  read again when its copy is more than 1,200 blocks old; a confirmed issue or burn reads
  it again whenever its copy is older than that block, so lists show the new supply after
  the next refresh. These supply reads come last among the 12, after first reads, contract
  reads and the hourly re-reads, and a token is queued once at a time (a supply read still
  waiting when the token is named more than 1,200 blocks after its copy becomes its hourly
  re-read), so a flood of issues delays none of those and never takes the sweep's reads.
  `token_queue_order` lets each refresh take the first 12 in that order without reading
  the whole queue. The sweep takes any well-formed
  cursor of up to 256 UTF-16 units without control characters, so an ID written with other
  characters never stops it; such rows are still kept only by the odd-ID rule.
- `token_search`, an FTS5 trigram table over the folded ID, symbol and name, exists only
  where SQLite has the trigram tokenizer; elsewhere coverage says `search_mode: "prefix"`.
  `fold()` follows `token_fold.json`, the rule file the site's `src/token-fold.mjs` shares.
  The stored and searched form is `searchable()`: the characters that draw as nothing
  (Default_Ignorable_Code_Point and U+2800) are removed first, then `fold()` applies, so a
  name or symbol made only of them folds to `''` and is never found as a blank.
  The search text `q` is checked by `search_text()`, which follows `token_search.json`, the
  one rule the site shares for text that may be searched as a token name. Both files are
  read by the tests; only `token_fold.json` is needed on the host.

### Launch pools proven from the node's reads

A pool a launch makes when it finishes has no `contract_deploy`, so no instruction holds its
starting reserves. `update_pool_anchors` (after the mirror, in its own savepoint; a fault
rolls back that step only and marks `coverage.tokens.anchors.status` `unavailable`, and its
rows are never reset) works them out from the node's own reads instead. Its tables are kept
through wire rebuilds: `pool_obs` (pool states read in a refresh, with the window of blocks
they were read in), `pool_anchor` (each launch pool's proof) and `pool_check` (the last
read that matched each replayed pool, and the reads that disagreed).

- **Window.** Every pool state read in a refresh (list page or contract read) is kept for a
  pool that wants one (a launch pool being bound or proven, one waiting at a gate, and any
  replayed pool without a match in its last 400 blocks and a call since), at most 64 a
  refresh and 3 waiting a pool: a read whose window is open, or a clean one the replay has
  not reached yet, waits; the oldest clean one, or one held by an outcome not known yet, makes
  room for a new read unless a proof or check names it. Its window runs from the lower of the node's slot and the
  ledger end before the reads, less 2, to the higher of the next refresh's ledger end and the
  node's slot, plus 2. Without the node's slot, or with one behind the ledger, none is kept.
- **Clean read.** Once the wire has passed its window, a read is `clean` when no call of
  the pool and no gate of it went through in the window, `busy` when one did, and stays
  waiting while an outcome there is not known. Two reads of a pool from one refresh that
  differ are both `void`. A clean read is the pool's exact state in its window; it keeps the
  hash of the window's last block, and a read whose block was replaced is judged again.
- **Binding.** A pool `lp_<L>_xrs_pool` is proven only when the latest reads agree: `L` is a
  `Launchpad` contract, finished, naming this pool and the token `lp_<L>`; the pool's owner is
  `__launchpad_pool__`, its tokens `lp_<L>` and wXRS, made at block G; no deploy to the pool or
  `L` went through (a failed one changed nothing; one whose outcome is not known yet holds the
  binding until it is), and no call to the pool went through below G (else `unprovable`,
  `call_before_creation`). Every other launch pool stays `stopped`, `no_deploy`. A launch pool
  is put up for binding by a call to it that went through (also one whose outcome turns
  confirmed later) and by a read of it or of its finished launch; calls that failed put up
  nothing.
- **Walk back.** From the earliest clean read after the pool's start (its creation at the
  last call to `L` in block G before the pool's first call, or the gate or stop its history
  last broke at), the archive steps back over the pool's calls, keeping every state that
  leads exactly to the read (at most 64), until a call it cannot follow, a call waiting for
  its outcome, a gate, more than 64 states or 20,000 steps. When it reaches the start, the
  proven point is the first call after which every state that lands exactly on the read
  agrees; otherwise the earliest point with a single state. That state replayed forward must
  land on the read. The first row is `pool_created` (no signature) only when the start
  itself is that single state and equals the launch's own figures (total supply, XRS
  collected); otherwise `first_known` (no signature, no amounts) at the proven point. A state
  proven only after the walk's barrier (a gate, or a call it could not step back over) is
  drawn at that barrier, never at the start below it. A single start that differs from the
  launch's figures is counted (`h1_differs`).
- **Check.** Nothing worked out this way is served until a swap with a fee of at least
  1,000,000 raw units is checked: by the launch's figures being one of the states that land on
  the read (when the walk reached the creation), or by a later clean read from another
  refresh that equals the replay there with such a swap between them. Only a creation row
  with no call between it and its read is served before (the read is the creation itself).
  A later read that differs is a failed check: it becomes the next read to prove from; after
  three, the pool is `unprovable`, `node_disagrees`, until the rules or the wire epoch change.
- **Gates.** An instruction that could change a launch pool without calling it: a call to
  `L` at or after G, a move to or from the pool or `L`, a move of `lp_<L>` or wXRS out of
  `__launchpad_pool__` (wXRS holds every launch pool; a move into it changes no pool), and
  a call to a contract the archive does not know (no pool it replays, no listed pool, no
  launch or launch pool; an ID shaped like a launch pool that a deploy went through to is
  not one, and a contract only ever sent a pool method's call is not known) in a
  transaction that moves `lp_<L>`. A failed one is nothing. In the walk back a gate is a barrier. The replay
  waits at the first other one (`waiting`, `waiting_for: "check"`) until a clean read after
  it, with no call of the pool since, equals the held state; a read that differs, or calls
  since, start a new proof from the gate, and the history proven before stays served (and
  says it waits) until the new one is checked; then its events are deleted, 10,000 a refresh
  until none are left. A clearing marks the pool's own gates after the replay's position; for
  the moves of wXRS to or from the holder it keeps one cleared range on the pool's replay
  (never a copy per pool), so each pool reads only those ahead of it. A reorganisation ends
  that range at the kept blocks, and a proof worked out again drops it with the pool's own
  cleared marks. Confirmations, self-tests and gate checks take up to 64 clean reads a refresh,
  going round from a cursor, so reads a replay has not reached yet never hold up the others.
- **Self-test.** Every clean read a replay has passed is compared with it (deployed pools
  too). A disagreement is only counted. A second disagreeing read from a later refresh that
  equals the first one replayed forward, with a checking swap between, is a confirmed
  divergence: a deployed pool stops at its last match (`node_disagrees`, the events after it
  removed) and goes on by itself when a later read equals a replay from that match; a
  launch pool starts a new proof from the match.
- **Reorganisations and outcomes.** Before any replay goes on, a proof that read or started
  above a replaced block, or read past a call or gate whose outcome changed, is worked out
  again and nothing of the pool is served meanwhile; reads whose window reaches above the
  common block are judged again, and those whose window starts above it are void. A proof
  whose read block's hash changed is worked out again too.

Pool answers (`prices`, `trades`) say it in `replay`: `start` (`null` for a deployed pool, or
`{from: "creation" | "later", from_slot, checked_through_slot, launch_id}`: where the served
history starts and the block of the last read that matched it) and `waiting_for` (`null`,
`"outcome"` or `"check"`). A launch pool being proven answers `stopped`, `not_proven`, with
no events; one not provable `stopped`, `no_deploy` or `node_disagrees`. The trades route
skips the `first_known` row (it is only the row before the first trade); a launch pool's
`pool_created` row has `signature` and `signer` `null` and names the launch in
`launch_contract`. `complete_through_slot` also stops before the first gate or unserved call,
and `recent.open` reads served events only. `coverage.tokens.anchors` is `{status, bound,
derived, confirmed, unprovable, h1_differs, disagreements, diverged, lost}`. The refresh's
outcome checks put first only the unknown calls of pools that are replayed or bound.

Routes, each with the usual `generation` and `coverage` plus `data`, `next`, `truncated`
and `snapshot_tip`, and `counted_through_slot` (wire) or `swept_through_slot` and
`cycle_started_slot` (mirror):

- `cycle_started_slot` is the tip when the last whole pass over the node's token list
  began: every token made at or below it is in the mirror (a token made while the pass ran
  may sit behind it until the next one). `swept_through_slot` is the tip when that pass
  ended. Both describe the generation being served: while a version change builds a new
  generation beside it, they keep the served generation's last values and change only when
  the new one is served. An answer leaves either key out when it is not known, never `null`;
  the coverage's `tokens.mirror` part says `null`. The token record's `pools_complete` is
  likewise measured against the served generation's last whole pool pass.

| Route | `data` |
| --- | --- |
| `/history/tokens/receivers[?cursor]` | 25 tokens by lifetime receiving wallets, then by ID |
| `/history/tokens/newest[?cursor]` | 25 tokens by `created_slot`, newest first |
| `/history/tokens/maker/<address>[?cursor]` | tokens whose mint authority is the address, or whose launch the address started when the token's own mint authority is that launch contract; each row's `launch`: `null`, or `{contract_id, finalized, dex_pool_id, read_at_slot}` (the mirror's copy, read at that block); the record's `maker_count` follows the same rule |
| `/history/tokens/search?q=` | up to 25: exact ID, then folded symbol or name equal as one group, oldest first (created slot up, then ID down; no created slot last, by ID), then prefixes (newest first within each text), then trigram substrings; `more` when cut; `same_symbol_count` (tokens whose folded symbol is the text's, up to 1,001) and `equal_order: "oldest"` |
| `/history/tokens/symbol?q=[&cursor]` | 25 tokens whose folded symbol is the text's, oldest first, made at or below the answer's tip, and `total` (up to 1,001); the cursor is bound to the folded text |
| `/history/tokens/meta?ids=a,b` | `{token_id, symbol, name, decimals, read_at_slot}` for up to 25 IDs |
| `/history/token/<id>` | the registry row with `activity` (its totals and `last_confirmed_slot`, `last_confirmed_time_ms`, `last_confirmed_signature`: the newest issue, send or burn that went through, all three `null` when none is counted), `launch`, up to 20 `pools`, `pool_count`, `pools_complete`, `same_symbol_count`, `maker_count`, `created_time_ms` |
| `/history/token/<id>/moves[?cursor]` | 25 moves, newest first |
| `/history/pool/<id>/prices[?cursor]` | 500 replayed reserves, newest first, `replay`, `complete_through_slot` and, on the first page only, `recent` |
| `/history/pool/<id>/trades[?cursor]` | 25 trades, newest first: `{signature, slot, position, ix, kind, side, in_a, in_b, out_a, out_b, reserve_a, reserve_b, signer, block_time_ms}`, with `replay` and `complete_through_slot` (no `recent`) |
| `/history/address/<address>/tokens[?cursor]` | 10 tokens by first touch, newest first, and `total` (up to 1,001) |

A trades row's amounts are worked out from the event before it, whole numbers with no
rounding: a swap paid `in_<side>` (the replayed `amount_in`) and took `out_<other side>`
(which can be `"0"`), the other two `null`; liquidity added and a pool's creation put both
sides in (`out_*` `null`). The page's extra row is the last row's event before it; only a
creation has none, and a page that does not balance fails the answer. `signer` is the
transaction's signer when it is a 32-byte address, else `null`.
`complete_through_slot` is the block before the first call the replay has not passed (a
call waiting for its outcome, or calls still to replay), the tip when none; `null` without a
replay or when it stopped. `recent` is the pool's last 24 hours, measured back from the
block time of the answer's tip: `{since_slot, through_slot, through_ms, swaps, unknown,
open}`, where `since_slot` is the first dated block with a time no more than 24 hours before
(found by halving, at most 42 steps of 8 blocks, then checked against the dated block before
it), `swaps` the confirmed swap calls from it to the tip (up to 10,001, by the
`pool_call_swap` index, so a launch's pool, which is not replayed, has them too), `unknown`
1 when a call in it has no known outcome yet, and `open` the reserves `{slot, reserve_a,
reserve_b}` after the pool's last event before it, or `null`. `recent` is `null` when a block
time it needs is missing.
A search or symbol-list row's `launch_creator` is the wallet that started its launch, only
when the token's mint authority is a launch contract (an ID, not a wallet) whose launch
names the token and whose creator is a 32-byte address equal to the contract's owner;
otherwise `null`.

Search, meta and the token record always answer `next: null` and `truncated: false`. A
paged answer may be shorter than a page and still have `next`: the receiving-wallets order
looks at no more than 20,000 tokens a page once the tokens with receiving wallets run out.
Token rows carry `receivers_confirmed` only while the wire tables are ready; while they are
rebuilt, newest, maker and search rows leave the key out. Rows of the receivers, newest,
maker and search answers carry `created_time_ms`, the block time of their `created_slot`,
from one lookup of the page's slots inside the answer's own query budget: `null` for
block 0, for a block above the answer's `snapshot_tip` (a later page keeps its cursor's
tip) and for a block whose time is not known. A registry row whose ID holds other
printable ASCII (a space, `~`) says `odd_id: true`; those four answers list it, and the
cursors of the receivers, newest and maker answers can end on it, but no route path
names it. Moves rows name their wallets `from_addr` and `to_addr`.

Counts that could grow without end stop at 1,001 (meaning "more than 1,000"). A route
whose tables are not ready answers 503 `not_ready` with `progress` and reads nothing; the
stored Blobs copy answers 503 for every token route. `/history/coverage` carries
`tokens: {wire, mirror, search_mode, anchors}`; `wire.routes` is 2 from the release that added the
trades route, the symbol list, the last confirmed move, launch outcomes, starters, the
oldest-first equal group and `recent` (`TOKEN_ROUTES_VERSION`). A site reads none of those
until coverage says 2. That release also raised `TOKENS_WIRE_VERSION` to 3 and
`TOKENS_MIRROR_VERSION` to 2, so an archive with token tables from before rebuilds its wire
tables from block 1 and its mirror as a new generation; opening it adds
`token_activity.last_confirmed_slot`, `launch.owner` and the `pool_call_swap` and
`launch_pool` indexes first. Once the archive answers with `routes: 2`, a site deploy from
before that release must not be published again: it refuses the new fields and loses its
token lists and records (CLOUD-OPERATIONS.txt says the order). The daily summary keeps the 1,000 busiest tokens
of each day in `token_transfers`; every transfer is still counted in `kinds`. The refresh
checks up to 16 outcomes, token and pool instructions first. Coverage and the kept tables'
checks read running counts that SQLite triggers (`running_*`) keep in metadata, instead
of counting the whole history each refresh.

## Serving

The loopback server answers each request on its own thread with its own read-only SQLite
snapshot, at most 8 at once (`MAX_REQUESTS`). A connection beyond that is answered at once
with 503 and `Retry-After: 2`, so one slow request can no longer hold up the others or the
network-identity checkpoint. Every 503 carries `Retry-After`. Each connection has 3 seconds
in total to send its whole request (one deadline, not a timeout per read, so a client that
trickles bytes cannot keep its slot) and then 3 seconds in total to take its answer; past
either the connection is closed and its slot given back. Every route keeps its own limits.

`GET /history/backup?after_slot=0&limit=10000` supplies bounded public backup batches
from one freshly verified SQLite generation. The default is 1,000 blocks; the maximum
is 10,000 blocks and 4 MiB, with truncation only between complete blocks. Each batch
contains chain/checkpoint identity, generation, indexed start, source tip, the prior
slot/hash, ascending contiguous normalized blocks, complete transaction records,
`next_after_slot`, `complete`, and coverage. Transaction `backup_addresses` preserves
all indexed address memberships, including verified receipt participants. Consumers
must check the prior hash, pinned checkpoint and membership before advancing their
own durable pointer. This is existing local-node canonical evidence, not independent
consensus verification. No ledger, key or source-node file is opened by this route.

Queries are capped at two seconds and five million SQLite VM steps. Invalid parameters
return 400, a position beyond the verified tip returns 409, and stale/unverified history,
gaps, an oversized individual block or a concurrent generation change return 503. Retry
the same saved position after a temporary failure. An empty batch is complete only when
the requested position already equals the source tip. Overlapping tail reads are allowed
so a backup can reconcile subsequently verified transaction outcomes.

## Table check

`Index` accepts an index with exactly the original five tables, those plus the four
summary tables (as written by the service before `account_first` existed), those plus
`account_first`, those plus the nineteen token tables, or those plus `token_search` and
its five SQLite tables; anything else is still refused. Only `Index(path, daily=True)`,
which the cloud refresh uses, creates the summary, first-recorded and token tables (and an
index on `addresses(signature)` and the counting triggers), so the offline commands here
leave a file without them as it is.
The earlier code refuses an index the cloud service has opened. CLOUD-OPERATIONS.txt has
the redeploy steps, the reverse-proxy line, and the command that removes the kept tables
before going back to the earlier code.

## Local commands

Run from the workspace root. These commands write only to `work/explorer-history-index`.
Use a new output name for each backfill/export; they refuse to overwrite one.

```sh
python3 work/sites/xeris-mainnet-explorer/services/history-index/history_index.py observe \
  --source work/settlement-operator-state/observer.sqlite3 \
  --index work/explorer-history-index/observer-index.sqlite3

python3 work/sites/xeris-mainnet-explorer/services/history-index/history_index.py backfill \
  --observer-index work/explorer-history-index/observer-index.sqlite3 \
  --ledger work/mac-mainnet/treasury/ledger.dat \
  --receipts work/mac-mainnet/treasury/tx_receipts.sqlite \
  --output work/explorer-history-index/full-index.sqlite3

python3 work/sites/xeris-mainnet-explorer/services/history-index/history_index.py query \
  --index work/explorer-history-index/full-index.sqlite3 1

python3 work/sites/xeris-mainnet-explorer/services/history-index/history_index.py observe \
  --source work/settlement-operator-state/observer.sqlite3 \
  --index work/explorer-history-index/full-index.sqlite3

python3 work/sites/xeris-mainnet-explorer/services/history-index/history_index.py export \
  --index work/explorer-history-index/full-index.sqlite3 \
  --output work/explorer-history-index/export-001

node work/sites/xeris-mainnet-explorer/services/history-index/blobs.mjs verify-export \
  work/explorer-history-index/export-001 xeris-mainnet-v4
```

When the observer is behind, `tail` independently validates new records from the
already verified public ledger. It rehashes the retained prefix, rejects any changed
prefix, checks every new header/Merkle/parent, and rehashes the captured whole prefix
before committing. It performs no source writes. This fallback reads the full prefix
twice; measure disk cost before scheduling it frequently on a large archive.

```sh
python3 work/sites/xeris-mainnet-explorer/services/history-index/history_index.py tail \
  --index work/explorer-history-index/full-index.sqlite3 \
  --ledger work/mac-mainnet/treasury/ledger.dat
```

Capture a consistent receipt backup **before** extending the ledger so its tip is
included by the later ledger snapshot. SQLite backup includes committed WAL data;
copying only a live `.sqlite` file does not.

```sh
python3 work/sites/xeris-mainnet-explorer/services/history-index/history_index.py snapshot-receipts \
  --source /explicit/public/path/to/live/tx_receipts.sqlite \
  --output work/explorer-history-index/receipt-snapshots/new-snapshot.sqlite3
```

`query` accepts a slot, block hash, transaction signature, or address. Python callers
can use `Index.page('blocks'|'transactions', limit, cursor, address)` for SQLite
pagination. The static/Blobs API uses immutable 100-record pages.

The sibling receipt database supplied during this preparation was stale at slot 11,754,
with zero stored outcomes and a tip hash that does not match this canonical
ledger. It was rejected and recorded in coverage; missing outcomes remain unknown. The exact databases held open by the live processes were subsequently located
through filenames returned by `lsof`. Consistent SQLite backups from both nodes
matched canonical tips at 46,358 (recovery snapshots) and, in the final capture,
47,625 (candidate snapshots). The final candidate snapshots agreed on all 16
receipt/outcome records.
Their complete instruction outcomes and receipt summaries were matched to the
canonical signed wires before import. All 16 indexed transactions at that capture
therefore have confirmed outcomes; unsupported or missing evidence in later data
will still remain explicit. Receipt fees and full contract-internal balance changes
are not invented from these summary rows. Raw transaction and
block history can still be indexed without fabricating success. Optional backfill
receipt rejection is explicit in `coverage.receipt_snapshot_rejected`; it cannot
turn missing evidence into confirmed execution. A later strict import uses:

```sh
python3 work/sites/xeris-mainnet-explorer/services/history-index/history_index.py receipts \
  --index work/explorer-history-index/full-index.sqlite3 \
  --source /explicit/public/path/to/current/tx_receipts.sqlite
```

Use the actual public receipt database held open by the node, verified by its
canonical tip/hash. Recovery/reorg code may keep databases in named cache/candidate
directories while the sibling database is stale. Discover filenames through process
metadata; do not scan adjacent files or assume the newest candidate is canonical.

## Reorgs and safe updates

Normal `observe` refreshes fail on a canonical conflict; they never silently replace
history. `Index.replace_suffix(anchor_slot, anchor_hash, records)` is an explicit
operator API for a replacement already validated against canonical source evidence.
It requires a retained common ancestor, rolls back on bad linkage/duplicate data,
records removed block hashes, deletes orphan references, increments the revision,
and clears superseded provenance coverage. Feed replacement records through
`normalize_block`; raw ledger records must also pass `work_hash` verification.
This API is not exposed by the public HTTP handler.

For a changed historical branch, the simplest deployment workflow is to rebuild a
new derived index from the source ledger plus a consistent observer snapshot,
validate/export it, then activate the new Blobs generation. Keep the prior generation
for in-flight pagination and investigation. No source ledger is repaired or reset.
A failed backfill may leave an empty/partial **derived output**; it is not a valid
release unless the command succeeds and its full export verifies.

## Netlify Blobs deployment preparation

No credentials were inspected, no SDK was installed, no background indexer or HTTP
service was started, and no archive was uploaded by this preparation.

The adapter uses a site-wide `xeris-explorer-history` store, chain-qualified keys,
strong reads, immutable generation objects, and an ETag conditional update of
`current.json` **last**, after all data and the manifest are stored. A failed upload
leaves the previous generation active. Each read verifies the manifest-listed file
size and SHA-256 before parsing. Readers retain their selected immutable generation
across pagination, even after the active pointer advances.

Before deployment:

1. Install and lock `@netlify/blobs` in the chosen Node publishing/Function runtime.
2. Wire `createHistoryApiHandler({adapter, basePath: '/api/history'})` from
   `read-api.mjs` into a Netlify Function, using
   `createHistoryBlobAdapter({chainId: 'xeris-mainnet-v4'})` from `blobs.mjs`.
   Netlify's Function runtime supplies site/auth context. An explicit operator
   publisher may instead pass `netlify: {siteID, token, region}` from approved
   secret storage; never put these values in export JSON or client bundles.
3. Verify the complete local export, then explicitly call
   `adapter.publish(manifest, readFile, {expectedGeneration: currentOrNull})`.
   `openLocalExport` provides a reader confined to manifest-listed regular files.
   A competing publisher causes activation to fail instead of overwriting it.
4. Connect explorer history/search views to the new read API and show coverage,
   unknown status, gaps, and archive freshness. Existing explorer routes are not
   changed by this service directory.
5. Run a separate bounded refresh/export/publish job and monitor its last successful
   tip. Start with a conservative cadence. This first version republishes complete
   immutable generations; it does not yet deduplicate identical data across
   generations. Measure Blobs write/storage cost before a frequent schedule.
   Retention/garbage collection is deliberately not automatic.

Do not use a build plugin to write this site-wide store: Netlify restricts build
plugin writes to deploy-specific stores. The Function reader and explicit operator
publisher use a site-wide store. See the
[Netlify Blobs documentation](https://docs.netlify.com/build/data-and-storage/netlify-blobs/).

Public read routes: `GET /api/history/coverage`, `/blocks`, `/transactions`,
`/block/:slot-or-hash`, `/transaction/:signature`, `/address/:address`, and
`/search?q=...`. List continuation uses the returned `cursor`; it must not be mixed
between addresses/routes. There are no mutation routes.

## Tests

```sh
python3 -m unittest discover -s work/sites/xeris-mainnet-explorer/services/history-index -p 'test_*.py' -v
node --test work/sites/xeris-mainnet-explorer/services/history-index/*.test.mjs
```

From the repository root the same suites are
`python3 -B -m unittest discover -s services/history-index -p 'test_*.py'` and
`node --test services/history-index/*.test.mjs`; `npm test` covers the Function, the
stored-copy reader and the browser client, including the daily route.
`test_cloud_tokens.py` covers the token tables and routes, including a 50,000-transaction
burst, a search over 1,000,000 tokens, a token in 1,000,000 pools, the end of the
receiving-wallets order over 1,000,000 tokens and a maker with 100,000 launches (about a
minute and 400 MB of temporary disk).

Tests use temporary synthetic public data/in-memory storage, without connecting to
nodes or Netlify. They cover wire/Merkle/header integrity, receipt identity,
large-integer preservation, address pagination, append/reorg cursors, rollback,
read-only source handling, export checksums, upload atomicity, concurrent publication,
immutable generation reads, corruption, and path confinement.

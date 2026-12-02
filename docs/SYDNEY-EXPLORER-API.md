# Sydney explorer API migration

The production explorer remains hosted by Netlify at `explorer.xerisweb.com`.
Its fixed Mainnet upstream is `https://explorer-api.xerisweb.com`, whose DNS A
record points to the Sydney public API host. Testnet routing is unchanged.

The Sydney origin is an independently operated, read-only data plane. It must
serve the allowlisted node reads used by `src/proxy.mjs`, the canonical history
archive under `/history/`, the market feed under `/market/`, and the reviewed
immutable archive export under `/archive-export/`. The internal services stay
on loopback:

- native explorer API: `127.0.0.1:50008` (including GET `/balances`)
- native control API: `127.0.0.1:56001` (only GET `/contract/:id` is published)
- history archive: `127.0.0.1:56003`
- market feed: `127.0.0.1:56100`

TLS terminates at the public reverse proxy. Do not store certificate material,
private keys, environment secrets, or host credentials in this repository.
Do not expose node control, signing, submission, or arbitrary proxy routes.
The public origin should preserve `X-Xeris-Network`, `X-Xeris-Chain-Id`, and
`Retry-After` from the archive. Browser traffic normally reaches the origin
through same-origin Netlify Functions, so the archive does not need CORS.

Before publishing the matching Netlify build, verify the Sydney origin:

```sh
curl -fsS https://explorer-api.xerisweb.com/v2/stats
curl -fsS https://explorer-api.xerisweb.com/history/coverage
curl -fsS https://explorer-api.xerisweb.com/history/block/27201
curl -fsS https://explorer-api.xerisweb.com/market/status
curl -fsS https://explorer-api.xerisweb.com/market/supply
```

The history response must identify `xeris-mainnet-v4`, report `stale: false`,
and serve block 27,201 with the checkpoint hash pinned in `src/network.mjs`.
The market response must identify the same chain, use schema version 2, and be
unexpired. Publish from the connected repository's `main` branch so Netlify
builds the Functions and scheduled market recorder as well as `dist/`; a static
folder upload is not a complete explorer deployment.

This migration preserves the archive service version previously installed on NYC.
It does not deploy the repository's newer archive features or change the L1.
The original SQLite snapshot is retained for rollback: 241,297 blocks starting
at block 1, with SHA-256
`777c571642aa7fd90952cb3944ce1880bc9debf575dde08082ec27d37a3a579c`.
Sydney continues indexing from its own matching canonical ledger. The old
immutable export generation and the existing Netlify Blobs fallback are retained.

After publication, confirm both networks through Netlify:

```sh
curl -fsS https://explorer.xerisweb.com/networks/mainnet/identity/checkpoint
curl -fsS https://explorer.xerisweb.com/networks/mainnet/v2/stats
curl -fsS https://explorer.xerisweb.com/.netlify/functions/history/coverage
curl -fsS https://explorer.xerisweb.com/networks/testnet/v2/stats
```

Keep the former origin available only as a deliberate rollback during the
cutover. Do not publish multiple A records without an active health-checked
load balancer: ordinary DNS round-robin is not a failover mechanism.

## Production recovery notes · 2026-12-02

The deployed NYC archive baseline was copied without a schema upgrade. Three
bounded compatibility/performance changes were reviewed against a private copy:

- The accounts query permits 10 million SQLite VM steps, retaining its two-second wall limit.
- Up to 5,000 exact raw-record hashes cache successful work-hash checks; canonicality is never cached.
- A verified SHA-256 prefix state avoids redundant scans. Each publication still finishes with a full-prefix hash and source-identity check inside the atomic database transaction. Restarts begin cold.

The deployed `cloud_archive.py` SHA-256 is
`54e254829003fda08d3d844985dc542615a99473f071f254cd3df2e4b5df1eac`.
The original and intermediate runtime files remain backed up on Sydney. The
archive's service limits are two CPUs, a 6 GiB memory high threshold, and a 7 GiB
maximum on the 16 GiB host; the validator service was not changed.

The former NYC history URLs temporarily relay GET requests to Sydney using
verified TLS, preserving clients that still have an older explorer deployment.
New Netlify deployments call Sydney directly. The main public RPC, DEX, migration
service, and validator topology are separate from this explorer cutover.

The `/balances` read must use port 50008. The native control listener on 56001
returns 405 for that path; only the existing `/contract/:id` read uses it.

# Sydney explorer API migration

The production explorer remains hosted by Netlify at `explorer.xerisweb.com`.
Its fixed Mainnet upstream is `https://explorer-api.xerisweb.com`, whose DNS A
record points to the Sydney public API host. Testnet routing is unchanged.

The Sydney origin is an independently operated, read-only data plane. It must
serve the allowlisted node reads used by `src/proxy.mjs`, the canonical history
archive under `/history/`, the market feed under `/market/`, and the reviewed
immutable archive export under `/archive-export/`. The internal services stay
on loopback:

- native explorer API: `127.0.0.1:50008`
- native control API: `127.0.0.1:56001` (only GET `/balances` and `/contract/:id` are published)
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

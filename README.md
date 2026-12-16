# ChainReceipts: Solana DEX Flow Briefs With a Receipt for Every Number

**Hackathon:** CoinGecko "Long Tail" on Solana (Superteam Earn), track **Analytics, Data & Media**
**Attribution:** [Powered by CoinGecko API](https://www.coingecko.com/en/api)
**Live demo:** `<LIVE_URL>` *(deploy via `render.yaml` or `Dockerfile` / Hugging Face Spaces; see [`SUBMISSION.md`](SUBMISSION.md))*
**Demo video:** https://youtu.be/Njp17t88oMk *(1m 19s live walkthrough; shot list in [`SUBMISSION.md`](SUBMISSION.md))*

ChainReceipts turns live CoinGecko onchain data for Solana pools into a readable liquidity-flow brief. For every CoinGecko call it keeps a "receipt": endpoint, UTC time, item count and a SHA-256 of the response. The web page shows DEX volume shares, a pool table and a 300-trade tape for any pool, and exports a Markdown brief that lists the receipts behind its figures.

![ChainReceipts v2 flow and tape](docs/screenshot-v2.png)

![ChainReceipts Receipt Integrity & Brief Export](docs/screenshots/02-receipt-modal-brief.png)

## What works (checked on 2026-12-06)

- Overview of about 40 unique Solana pools (trending plus new), total liquidity and 24h volume, DEX volume-share bars.
- Click a pool for its latest 300 trades: buys vs sells, net flow in USD, largest 15 trades with Solscan links.
- **Receipts:** each fetch gets an id (`rcpt_...`), endpoint, UTC time, HTTP status, item count and SHA-256. The "Verify" buttons open the receipt and run an integrity re-check: the stored payload is re-hashed and compared with the digest taken at fetch time.
- **Export Verified Brief (.md):** DEX table, top pools and the list of receipts. Also `GET /api/brief/export?format=json`.

What a receipt proves, and what it does not: it shows the stored data was not changed after it was fetched, and records when and from which endpoint. It does not prove what CoinGecko sent (the server computes the hash itself, and nothing is signed or anchored on chain). Receipts live in server memory (last 100) and disappear on restart.

## How CoinGecko API is used

Server-side only; the key is read from `COINGECKO_API_KEY` and never reaches the browser. 60-second cache.

- `/onchain/networks/solana/trending_pools`
- `/onchain/networks/solana/new_pools`
- `/onchain/networks/solana/pools/{pool}/trades`

## How Solana is used

All data is Solana onchain data (pools, DEX names, trades, trader addresses, transaction hashes) from CoinGecko; trade rows link to Solscan transactions. **Not done:** no wallet connection, no signing, no transaction, no program, no direct RPC calls. It is a read-only analytics tool.

## Run it

Needs Node.js 24 (tested on 24.21). No `npm install` needed: zero dependencies.

```bash
cp .env.example .env        # put your CoinGecko key in COINGECKO_API_KEY
npm start                   # http://127.0.0.1:3103
npm test                    # 8 local/HTTP checks (+ live check when COINGECKO_API_KEY is set)
```

A key is strongly recommended: the keyless public API is heavily rate limited. Set `COINGECKO_API_KEY` and `COINGECKO_API_TIER=pro` for Analyst/Pro keys; a free Demo key also works cleanly for every endpoint here.

## Deploy (Render or Hugging Face Spaces)

- **Render (`render.yaml`):** Free Node 24 web service (`buildCommand: node --version`, `startCommand: npm start`, `healthCheckPath: /api/health`). Set secret env var `COINGECKO_API_KEY` and `COINGECKO_API_TIER=pro` (or `demo`).
- **Hugging Face Spaces (`Dockerfile`):** Node 24 Alpine container exposing `7860` (`HOST=0.0.0.0 PORT=7860`, non-root `USER node`): `docker build -t chainreceipts . && docker run -p 7860:7860 -e COINGECKO_API_KEY=... chainreceipts`.
- **Same-origin HTTPS security:** Deployed same-origin HTTPS `Host` headers plus `RENDER_EXTERNAL_URL`, `SPACE_HOST`, and optional comma-separated `ALLOWED_ORIGINS` are accepted on `/api/*`, while cross-origin and plain HTTP public origins return HTTP `403`.

Optional environment variables: `PORT`, `HOST`, `RATE_LIMIT_RPM`, `ALLOWED_ORIGINS`.

## Known limits

- The brief is a snapshot of whatever CoinGecko lists as trending or new at that moment. It describes flows; it does not predict anything.
- Trending and new pools are a biased sample, so the DEX shares describe that sample, not the whole Solana market.
- No disk persistence or wallet auth; in-memory receipts cap at 100 and response cache caps at 500. Per-IP rate limiting defaults to `RATE_LIMIT_RPM=120` via `src/rateLimit.mjs` (emitting HTTP 429 + `Retry-After`).

```mermaid
flowchart LR
  UI["Portal (public/)"] --> SRV["HTTP server (src/server.mjs)"]
  SRV --> ANA["Flow + tape analytics (src/analytics.mjs)"]
  SRV --> RCPT["Receipt client + 60s cache (src/receiptClient.mjs)"]
  RCPT --> CG["CoinGecko onchain API (Solana trending / new / trades)"]
  ANA --> UI
```

## Development & Verification

Implemented and verified locally against live CoinGecko onchain endpoints; full automated suite passing (`npm test`). See `git log` for the development history.


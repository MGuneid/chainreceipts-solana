# SUBMISSION: ChainReceipts

Track: **Analytics, Data & Media** (CoinGecko "Long Tail" on Solana, Superteam Earn)
Deadline: 15 Dec 2026 23:59 UTC (4:59 PM Calgary)

## Pitch (one paragraph)

Crypto dashboards show numbers you cannot trace. ChainReceipts builds a liquidity-flow brief from live CoinGecko onchain data for Solana and attaches a receipt to every call it made: endpoint, UTC time, and a SHA-256 of the response. You see which DEXs carry the volume among trending and new pools, drill into any pool's 300-trade tape with Solscan links, re-check a receipt's integrity, and export the brief as Markdown with its receipts listed, ready for a newsletter or post.

## Features that really work (run on 2026-12-06)

- Overview: ~40 unique Solana pools, combined liquidity and 24h volume, DEX volume-share bars, pool table.
- Pool tape: last 300 trades, buy/sell counts and USD, net flow, 15 largest trades with Solscan links.
- Receipts with integrity re-check (stored payload re-hashed vs digest at fetch time).
- Markdown brief export (preview panel in the page; also `/api/brief/export`).
- 6 tests: hashing, aggregation and brief, receipt integrity (`canonicalSha256` + `sha256Payload`) and tamper detection, offline mocked HTTP routes, bounded rate limiter (`429`), and live CoinGecko integration test (runs when `COINGECKO_API_KEY` is set).

## How to run

```
cp .env.example .env     # set COINGECKO_API_KEY (COINGECKO_API_TIER=pro for an Analyst key)
npm start                # http://127.0.0.1:3103
npm test
```

## Demo script (about 2 min 30 s)

Prep: `npm start`, open http://127.0.0.1:3103 at 1440 px wide, 100% zoom. Wait for the KPI cards and flow bars to fill.

| Time | Screen and exact clicks | Say |
|---|---|---|
| 0:00-0:15 | Page loaded. Point at the "Powered by CoinGecko API" badge. | "Most crypto dashboards show numbers you cannot trace. ChainReceipts gives every figure a receipt." |
| 0:15-0:45 | Point at the three KPI cards, then the DEX volume-share bars. | "Live Solana pools from CoinGecko's onchain API: trending plus new. This is where the volume is flowing by DEX right now. This describes the sample CoinGecko lists as trending and new, not the whole market." |
| 0:45-1:20 | Click a pool row, e.g. the second row. Point at buys, sells, net flow, then the largest trades table. Click one **Tx** link and show Solscan opening, then come back. | "Every pool gives its latest 300 trades: who is buying, who is selling, net flow, the biggest prints, each linked to the transaction on Solscan." |
| 1:20-1:55 | Click **Verify SHA-256 Receipt** on the first KPI card. Point at the first line (integrity re-check PASS), endpoint, UTC time, digest. Close. | "This is the receipt for the number above: endpoint, time, SHA-256. The server re-hashes the stored data and it matches. It proves the data was not changed after fetching and records where it came from. It is not a signature from CoinGecko." |
| 1:55-2:20 | Click **Export Verified Brief (.md)**. Scroll the preview to the receipts list. | "One click gives a Markdown brief with the DEX table, the top pools and the receipts behind them, ready for a newsletter." |
| 2:20-2:35 | Terminal: `npm test`. Show README headings "How CoinGecko API is used" and "How Solana is used". | "Read-only, no wallet, no transactions. Tests cover hashing, aggregation, rate limiting, and tamper detection. Powered by CoinGecko API. Thanks." |

## Architecture

```
Browser (public/)
   | fetch /api/*
   v
Node http server (src/server.mjs)  -- key stays server-side
   +--> analytics.mjs  (dedupe, DEX shares, trade tape, brief markdown: pure functions)
   +--> receiptClient.mjs (CoinGecko calls, 60s cache, SHA-256 receipts in memory, last 100)
           --> /onchain/networks/solana/trending_pools | new_pools | pools/{pool}/trades
```

## Known limitations (say these if asked)

- Read-only. No wallet, signing, transaction, program or direct RPC.
- Receipts are self-attested and kept in memory (last 100); they reset on restart. Not signed, not anchored on chain.
- Trending and new pools are a biased sample; the brief describes flows and gives no predictions or insight beyond the numbers.
- Code was written by an AI agent in one session (disclosed in README).

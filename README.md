# ChainReceipts — Verifiable Solana DEX Analytics & Provenance Briefs

**Track:** CoinGecko Long Tail Hackathon on Solana — **Analytics, Data & Media**  
**Attribution:** [Data by CoinGecko API](https://www.coingecko.com/en/api)

ChainReceipts turns live Solana long-tail DEX telemetry into **cryptographically verifiable research briefs**. Every metric card, DEX flow share, and 300-trade tape snapshot is backed by a deterministic **SHA-256 Data Receipt** recording the exact CoinGecko endpoint, UTC timestamp, and payload digest.

---

## Architecture

```mermaid
flowchart LR
  UI["Editorial Analytics Portal (public/)"] --> SRV["ChainReceipts HTTP Server (src/server.mjs)"]
  SRV --> ANA["DEX Flow & Trade Tape Engine (src/analytics.mjs)"]
  SRV --> RCPT["SHA-256 Receipt Client + 60s Cache (src/receiptClient.mjs)"]
  RCPT --> CG["CoinGecko Onchain API (Solana Trending / New / Trades)"]
  ANA -->|"Verify Receipt Modal + .md Brief"| UI
```

---

## CoinGecko Endpoints Used

- `GET /onchain/networks/solana/trending_pools?include=base_token,quote_token,dex`
- `GET /onchain/networks/solana/new_pools?include=base_token,quote_token,dex`
- `GET /onchain/networks/solana/pools/{pool_address}/trades` (up to 300 live trades with Solscan links)

---

## 1-Command Run & Verification

Requires **Node.js 24+** (zero external `npm install` dependencies).

```bash
cp .env.example .env
# Add COINGECKO_API_KEY in .env (demo or pro tier)
npm start
# Open http://127.0.0.1:3103
```

Run tests:

```bash
npm test
```

---

## Demo Video Script (`< 3 min`)

1. **0:00–0:20 (Hook):** Crypto research dashboards frequently show untraceable numbers. ChainReceipts attaches a verifiable SHA-256 receipt to every figure.
2. **0:20–1:30 (DEX Flow & Trade Tape):** Launch `npm start`, highlight live Solana DEX liquidity & 24h volume share bars, and click a pool to inspect 300-trade buy/sell pressure + Solscan TX links.
3. **1:30–2:20 (Verify Receipt & Export Brief):** Click **"Verify SHA-256 Receipt"** on a KPI card to inspect the exact CoinGecko endpoint, UTC timestamp, and SHA-256 payload digest, then click **"Export Verified Brief (.md)"**.
4. **2:20–2:45 (Verification):** Show `npm test` passing deterministic receipt hashing, DEX flow math, and live HTTP integration checks.

---

## AI Tooling Disclosure

Built with AI coding assistance using progressive git commits; receipt hashing, flow aggregation, and live integration verified via `node --test`.  
**Data by CoinGecko API** — https://www.coingecko.com/en/api

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { ReceiptCoinGeckoClient, hashPayload, makeReceiptId } from '../src/receiptClient.mjs';
import { aggregateDexFlows, buildVerifiedBriefMarkdown } from '../src/analytics.mjs';
import { createChainReceiptsServer } from '../src/server.mjs';
import { createRateLimiter } from '../src/rateLimit.mjs';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

test('SHA-256 receipt generation is deterministic and stores verifiable metadata', () => {
  const raw = '{"data":[{"id":"solana_pool1"}]}';
  const h1 = hashPayload(raw);
  const h2 = hashPayload(raw);
  assert.equal(h1, h2);
  assert.match(h1, /^[0-9a-f]{64}$/);
  assert.match(makeReceiptId('/onchain/test', h1), /^rcpt_[0-9a-f]{14}$/);
});

test('aggregateDexFlows deduplicates pools, computes accurate volume shares, and builds Markdown brief', () => {
  const agg = aggregateDexFlows([
    { poolAddress: 'poolA', name: 'A / SOL', dexName: 'Raydium', reserveUsd: 300_000, volume24hUsd: 600_000, priceChange24hPct: 12 },
    { poolAddress: 'poolA', name: 'A / SOL', dexName: 'Raydium', reserveUsd: 300_000, volume24hUsd: 600_000, priceChange24hPct: 12 },
    { poolAddress: 'poolB', name: 'B / USDC', dexName: 'Orca', reserveUsd: 100_000, volume24hUsd: 400_000, priceChange24hPct: -4 },
  ]);

  assert.equal(agg.uniquePoolCount, 2);
  assert.equal(agg.totalReserveUsd, 400_000);
  assert.equal(agg.totalVolume24hUsd, 1_000_000);
  assert.equal(agg.dexFlows[0].dexName, 'Raydium');
  assert.equal(agg.dexFlows[0].volumeSharePct, 60);
  assert.equal(agg.dexFlows[1].volumeSharePct, 40);

  const md = buildVerifiedBriefMarkdown({
    overview: { generatedAtUtc: '2026-12-02T23:45:00Z', ...agg },
    receipts: [{ receiptId: 'rcpt_123', endpoint: '/test', fetchedAtUtc: '2026-12-02T23:45:00Z', sha256Payload: 'a'.repeat(64) }],
  });
  assert.match(md, /Powered by CoinGecko API/);
  assert.equal(md.includes('Data by CoinGecko API'), false);
  assert.match(md, /rcpt_123/);
  assert.match(md, /Raydium/);
});

const liveClient = new ReceiptCoinGeckoClient();
const LIVE_SKIP = liveClient.apiKey ? false : 'COINGECKO_API_KEY not set (live integration test skipped)';

test('live HTTP integration serves CoinGecko overview, SHA-256 receipt lookup, trade tape, and brief export without secret leaks', { skip: LIVE_SKIP }, async () => {
  const client = liveClient;
  const server = createChainReceiptsServer({ client });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /Powered by CoinGecko API/);
    assert.equal(html.includes('Data by CoinGecko API'), false);

    const ovRes = await fetch(`${base}/api/overview`);
    assert.equal(ovRes.status, 200);
    const ovText = await ovRes.text();
    if (client.apiKey) assert.equal(ovText.includes(client.apiKey), false);
    assert.equal(ovText.includes('CG-'), false);

    const ovJson = JSON.parse(ovText);
    assert.equal(ovJson.ok, true);
    assert.ok(ovJson.uniquePoolCount > 0);
    assert.ok(ovJson.receipts.length > 0);
    assert.match(ovJson.receipts[0].sha256Payload, /^[0-9a-f]{64}$/);

    const rcptRes = await fetch(`${base}/api/receipt/${encodeURIComponent(ovJson.receipts[0].receiptId)}`);
    assert.equal(rcptRes.status, 200);
    const rcptJson = await rcptRes.json();
    assert.equal(rcptJson.ok, true);
    assert.equal(rcptJson.receipt.sha256Payload, ovJson.receipts[0].sha256Payload);

    const poolAddr = ovJson.pools[0].poolAddress;
    const tapeRes = await fetch(`${base}/api/pool/${encodeURIComponent(poolAddr)}/tape`);
    assert.equal(tapeRes.status, 200);
    const tapeJson = await tapeRes.json();
    assert.equal(tapeJson.ok, true);
    assert.ok(tapeJson.tape.tradeCount > 0);

    const briefRes = await fetch(`${base}/api/brief/export?format=markdown`);
    assert.equal(briefRes.status, 200);
    const briefMd = await briefRes.text();
    assert.match(briefMd, /SHA-256 Cryptographic Data Receipts/);
    assert.match(briefMd, /Powered by CoinGecko API/);
  } finally {
    server.close();
  }
});

test('verifyReceipt re-hashes the stored payload, exposes both hashes, and detects tampering', () => {
  const client = new ReceiptCoinGeckoClient({ apiKey: 'unit-test-key' });
  const parsed = { data: [{ id: 'solana_pool1', attributes: { name: 'A / SOL' } }] };
  const receipt = client.buildReceipt({ endpoint: '/onchain/test', httpStatus: 200, fetchedAtUtc: '2026-12-04T00:00:00Z', rawText: JSON.stringify(parsed), parsed });
  const verified = client.verifyReceipt(receipt.receiptId);
  assert.equal(verified.integrityOk, true);
  assert.match(verified.sha256Payload, /^[0-9a-f]{64}$/);
  assert.match(verified.canonicalSha256, /^[0-9a-f]{64}$/);
  receipt.rawPayload.data[0].attributes.name = 'TAMPERED';
  assert.equal(client.verifyReceipt(receipt.receiptId).integrityOk, false);
  assert.equal(client.verifyReceipt('rcpt_missing'), null);
});

test('Offline mocked HTTP integration covers /api/health, /api/overview, tape, receipt, verify, brief export, and 400/404/405', async () => {
  const poolA = 'Poo1RcptA1111111111111111111111111111111111';
  const poolB = 'Poo1RcptB2222222222222222222222222222222222';
  const mintA = 'MintRcptA1111111111111111111111111111111111';
  const mintB = 'MintRcptB2222222222222222222222222222222222';

  const makePoolPayload = (poolAddr, mintAddr, name, dexId, dexName, reserve, vol) => ({
    data: [
      {
        id: `solana_${poolAddr}`,
        attributes: {
          address: poolAddr,
          name,
          base_token_price_usd: '1.25',
          reserve_in_usd: String(reserve),
          volume_usd: { h24: String(vol) },
          price_change_percentage: { h24: '6.2' },
          transactions: { h24: { buys: 140, sells: 110 } },
        },
        relationships: {
          dex: { data: { id: dexId } },
          base_token: { data: { id: `solana_${mintAddr}` } },
          quote_token: { data: { id: 'solana_So11111111111111111111111111111111111111112' } },
        },
      },
    ],
    included: [{ id: dexId, attributes: { name: dexName } }],
  });

  const fakeFetch = async (url) => {
    const s = String(url);
    if (s.includes('trending_pools')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(makePoolPayload(poolA, mintA, 'ALPHA / SOL', 'raydium', 'Raydium', 400_000, 600_000)),
      };
    }
    if (s.includes('new_pools')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(makePoolPayload(poolB, mintB, 'BETA / SOL', 'orca', 'Orca', 200_000, 400_000)),
      };
    }
    if (s.includes(`/pools/${poolA}/trades`)) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            data: [
              {
                attributes: {
                  kind: 'buy',
                  volume_in_usd: '2500.5',
                  price_to_in_usd: '1.25',
                  tx_from_address: 'Maker11111111111111111111111111111111111111',
                  tx_hash: '5TxHash1111111111111111111111111111111111111111111111111111111',
                  block_timestamp: '2026-12-06T12:00:00Z',
                },
              },
              {
                attributes: {
                  kind: 'sell',
                  volume_in_usd: '900.0',
                  price_from_in_usd: '1.24',
                  tx_from_address: 'Maker22222222222222222222222222222222222222',
                  tx_hash: '5TxHash2222222222222222222222222222222222222222222222222222222',
                  block_timestamp: '2026-12-06T11:59:00Z',
                },
              },
            ],
          }),
      };
    }
    return { ok: false, status: 404, text: async () => 'not found' };
  };

  const client = new ReceiptCoinGeckoClient({ fetchImpl: fakeFetch, apiKey: 'unit-test-key' });
  const server = createChainReceiptsServer({ client });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const base = `http://127.0.0.1:${server.address().port}`;

    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /Powered by CoinGecko API/);
    assert.equal(html.includes('Data by CoinGecko API'), false);

    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.ok(healthRes.headers.get('x-ratelimit-limit'));
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.version, '2.0.0');
    assert.equal(health.attribution, 'Powered by CoinGecko API');

    const ovRes = await fetch(`${base}/api/overview`);
    assert.equal(ovRes.status, 200);
    const ov = await ovRes.json();
    assert.equal(ov.ok, true);
    assert.equal(ov.uniquePoolCount, 2);
    assert.equal(ov.receipts.length, 2);
    const firstRcpt = ov.receipts[0];
    assert.match(firstRcpt.sha256Payload, /^[0-9a-f]{64}$/);
    assert.match(firstRcpt.canonicalSha256, /^[0-9a-f]{64}$/);

    const rcptRes = await fetch(`${base}/api/receipt/${encodeURIComponent(firstRcpt.receiptId)}`);
    assert.equal(rcptRes.status, 200);
    const rcptJson = await rcptRes.json();
    assert.equal(rcptJson.receipt.receiptId, firstRcpt.receiptId);

    const verRes = await fetch(`${base}/api/receipt-verify/${encodeURIComponent(firstRcpt.receiptId)}`);
    assert.equal(verRes.status, 200);
    const verJson = await verRes.json();
    assert.equal(verJson.verification.integrityOk, true);
    assert.equal(verJson.verification.sha256Payload, firstRcpt.sha256Payload);
    assert.equal(verJson.verification.canonicalSha256, firstRcpt.canonicalSha256);

    const tapeRes = await fetch(`${base}/api/pool/${poolA}/tape`);
    assert.equal(tapeRes.status, 200);
    const tapeJson = await tapeRes.json();
    assert.equal(tapeJson.ok, true);
    assert.equal(tapeJson.tape.buyCount, 1);
    assert.equal(tapeJson.tape.sellCount, 1);
    assert.equal(tapeJson.tape.netFlowUsd, 1600.5);

    const mdRes = await fetch(`${base}/api/brief/export?format=markdown`);
    assert.equal(mdRes.status, 200);
    const md = await mdRes.text();
    assert.match(md, /Powered by CoinGecko API/);
    assert.match(md, new RegExp(firstRcpt.receiptId));

    const jsonBriefRes = await fetch(`${base}/api/brief/export?format=json`);
    assert.equal(jsonBriefRes.status, 200);
    assert.equal((await jsonBriefRes.json()).uniquePoolCount, 2);

    // 400 / 404 / 405 / 403 error paths
    assert.equal((await fetch(`${base}/api/pool/bad-address/tape`)).status, 400);
    assert.equal((await fetch(`${base}/api/receipt/rcpt_missing`)).status, 404);
    assert.equal((await fetch(`${base}/api/receipt-verify/rcpt_missing`)).status, 404);
    assert.equal((await fetch(`${base}/..%2fpackage.json`)).status, 404);
    assert.equal((await fetch(`${base}/api/overview`, { method: 'POST' })).status, 405);
    assert.equal((await fetch(`${base}/api/overview`, { headers: { Origin: 'https://evil.tld' } })).status, 403);
  } finally {
    server.close();
  }
});

test('Rate limiter returns 429 + Retry-After, resets with nowFn, and enforces 5000-entry Map cap', async () => {
  let fakeNow = 900_000;
  const client = new ReceiptCoinGeckoClient({ apiKey: 'unit-test-key' });
  const server = createChainReceiptsServer({ client, rateLimitRpm: 2, nowFn: () => fakeNow });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const r1 = await fetch(`${base}/api/health`);
    const r2 = await fetch(`${base}/api/health`);
    const r3 = await fetch(`${base}/api/health`);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 429);
    assert.equal(r3.headers.get('x-ratelimit-limit'), '2');
    assert.equal(r3.headers.get('x-ratelimit-remaining'), '0');
    assert.ok(Number(r3.headers.get('retry-after')) >= 1);

    fakeNow += 61_000;
    const r4 = await fetch(`${base}/api/health`);
    assert.equal(r4.status, 200);
  } finally {
    server.close();
  }

  const limiter = createRateLimiter({ rpm: 5, windowMs: 60_000, nowFn: () => fakeNow });
  for (let i = 0; i < 5200; i += 1) {
    limiter(`10.2.${Math.floor(i / 256)}.${i % 256}`);
  }
  assert.ok(limiter.size() <= 5000);
  fakeNow += 65_000;
  limiter('10.2.2.3');
  assert.equal(limiter.size(), 1);

  const appJs = fs.readFileSync(path.resolve('public/app.js'), 'utf8');
  assert.match(appJs, /&#39;/);
  assert.match(appJs, /&quot;/);
  assert.match(appJs, /if \(!d\?\.ok\)/);
});

function httpJsonRequest(port, { method = 'GET', reqPath = '/api/health', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, text, json: JSON.parse(text) });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('Server allows deployed HTTPS same-origin, SPACE_HOST, RENDER_EXTERNAL_URL, ALLOWED_ORIGINS, and rejects cross/insecure origins', async () => {
  const client = new ReceiptCoinGeckoClient({ apiKey: 'unit-test-key' });
  const server = createChainReceiptsServer({
    client,
    allowedOrigins: ['https://owner-chainreceipts.hf.space'],
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const prevSpace = process.env.SPACE_HOST;
  const prevRender = process.env.RENDER_EXTERNAL_URL;
  const prevAllowed = process.env.ALLOWED_ORIGINS;
  try {
    const port = server.address().port;

    const sameHttps = await httpJsonRequest(port, {
      method: 'GET',
      reqPath: '/api/health',
      headers: {
        Host: 'chainreceipts-solana.onrender.com',
        Origin: 'https://chainreceipts-solana.onrender.com',
      },
    });
    assert.equal(sameHttps.status, 200);

    const crossHttps = await httpJsonRequest(port, {
      method: 'GET',
      reqPath: '/api/health',
      headers: {
        Host: 'chainreceipts-solana.onrender.com',
        Origin: 'https://evil.tld',
      },
    });
    assert.equal(crossHttps.status, 403);

    const insecureSameHost = await httpJsonRequest(port, {
      method: 'GET',
      reqPath: '/api/health',
      headers: {
        Host: 'chainreceipts-solana.onrender.com',
        Origin: 'http://chainreceipts-solana.onrender.com',
      },
    });
    assert.equal(insecureSameHost.status, 403);

    const optAllowed = await httpJsonRequest(port, {
      method: 'GET',
      reqPath: '/api/health',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: 'https://owner-chainreceipts.hf.space',
      },
    });
    assert.equal(optAllowed.status, 200);

    process.env.SPACE_HOST = 'space-env-chainreceipts.hf.space';
    process.env.RENDER_EXTERNAL_URL = 'https://env-chainreceipts.onrender.com';
    process.env.ALLOWED_ORIGINS = 'https://custom.chainreceipts.example';

    for (const origin of [
      'https://space-env-chainreceipts.hf.space',
      'https://env-chainreceipts.onrender.com',
      'https://custom.chainreceipts.example',
    ]) {
      const r = await httpJsonRequest(port, {
        method: 'GET',
        reqPath: '/api/health',
        headers: { Host: `127.0.0.1:${port}`, Origin: origin },
      });
      assert.equal(r.status, 200, `Expected ${origin} to be allowed`);
    }
  } finally {
    if (prevSpace === undefined) delete process.env.SPACE_HOST;
    else process.env.SPACE_HOST = prevSpace;
    if (prevRender === undefined) delete process.env.RENDER_EXTERNAL_URL;
    else process.env.RENDER_EXTERNAL_URL = prevRender;
    if (prevAllowed === undefined) delete process.env.ALLOWED_ORIGINS;
    else process.env.ALLOWED_ORIGINS = prevAllowed;
    server.close();
  }
});

test('Trusted-proxy X-Forwarded-For applies per-IP rate limiting on rightmost client IP when SPACE_HOST is set', async () => {
  let fakeNow = 1_000_000;
  const client = new ReceiptCoinGeckoClient({ apiKey: 'unit-test-key' });
  const server = createChainReceiptsServer({ client, rateLimitRpm: 2, nowFn: () => fakeNow });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const prevSpace = process.env.SPACE_HOST;
  try {
    process.env.SPACE_HOST = 'chainreceipts.hf.space';
    const port = server.address().port;

    const ip1First = await httpJsonRequest(port, {
      reqPath: '/api/health',
      headers: { 'X-Forwarded-For': '198.51.100.1, 203.0.113.10' },
    });
    assert.equal(ip1First.status, 200);

    const ip1Second = await httpJsonRequest(port, {
      reqPath: '/api/health',
      headers: { 'X-Forwarded-For': '198.51.100.1, 203.0.113.10' },
    });
    assert.equal(ip1Second.status, 200);

    const ip2First = await httpJsonRequest(port, {
      reqPath: '/api/health',
      headers: { 'X-Forwarded-For': '198.51.100.1, 203.0.113.11' },
    });
    assert.equal(ip2First.status, 200);

    const ip1Third = await httpJsonRequest(port, {
      reqPath: '/api/health',
      headers: { 'X-Forwarded-For': '198.51.100.99, 203.0.113.10' },
    });
    assert.equal(ip1Third.status, 429);
  } finally {
    if (prevSpace === undefined) delete process.env.SPACE_HOST;
    else process.env.SPACE_HOST = prevSpace;
    server.close();
  }
});

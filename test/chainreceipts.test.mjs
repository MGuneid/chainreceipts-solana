import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { ReceiptCoinGeckoClient, hashPayload, makeReceiptId } from '../src/receiptClient.mjs';
import { aggregateDexFlows, buildVerifiedBriefMarkdown } from '../src/analytics.mjs';
import { createChainReceiptsServer } from '../src/server.mjs';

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
  assert.match(md, /Data by CoinGecko API/);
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
    assert.match(await htmlRes.text(), /Data by CoinGecko API/);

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
    assert.match(briefMd, /Data by CoinGecko API/);
  } finally {
    server.close();
  }
});

test('verifyReceipt re-hashes the stored payload and detects tampering', () => {
  const client = new ReceiptCoinGeckoClient({ apiKey: 'unit-test-key' });
  const parsed = { data: [{ id: 'solana_pool1', attributes: { name: 'A / SOL' } }] };
  const receipt = client.buildReceipt({ endpoint: '/onchain/test', httpStatus: 200, fetchedAtUtc: '2026-12-04T00:00:00Z', rawText: JSON.stringify(parsed), parsed });
  assert.equal(client.verifyReceipt(receipt.receiptId).integrityOk, true);
  receipt.rawPayload.data[0].attributes.name = 'TAMPERED';
  assert.equal(client.verifyReceipt(receipt.receiptId).integrityOk, false);
  assert.equal(client.verifyReceipt('rcpt_missing'), null);
});

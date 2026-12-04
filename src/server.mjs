import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ReceiptCoinGeckoClient } from './receiptClient.mjs';
import {
  aggregateDexFlows,
  analyzeTradeTape,
  buildVerifiedBriefMarkdown,
  extractPools,
} from './analytics.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function summarizeReceipt(r) {
  if (!r) return null;
  return {
    receiptId: r.receiptId,
    endpoint: r.endpoint,
    fetchedAtUtc: r.fetchedAtUtc,
    httpStatus: r.httpStatus,
    sha256Payload: r.sha256Payload,
    itemCount: r.itemCount,
    sampleFields: r.sampleFields,
  };
}

function serveStatic(reqPath, res) {
  const safePath = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
  const resolved = path.resolve(PUBLIC_DIR, safePath);
  if (!resolved.startsWith(PUBLIC_DIR) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    return sendJson(res, 404, { ok: false, error: 'Not found' });
  }
  const ext = path.extname(resolved).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
  fs.createReadStream(resolved).pipe(res);
}

export function createChainReceiptsServer(options = {}) {
  const client = options.client || new ReceiptCoinGeckoClient();

  async function buildOverview() {
    const [trRes, newRes] = await Promise.all([client.getTrendingPools(1), client.getNewPools(1)]);
    if (!trRes.ok && !newRes.ok) {
      return { ok: false, status: trRes.status || 502, error: trRes.error || newRes.error };
    }
    const pools = [
      ...(trRes.ok ? extractPools(trRes.data, 'trending') : []),
      ...(newRes.ok ? extractPools(newRes.data, 'new') : []),
    ];
    const agg = aggregateDexFlows(pools);
    return {
      ok: true,
      generatedAtUtc: new Date().toISOString(),
      ...agg,
      receipts: [summarizeReceipt(trRes.receipt), summarizeReceipt(newRes.receipt)].filter(Boolean),
    };
  }

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const p = url.pathname;

      if (req.method === 'GET' && p === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          service: 'ChainReceipts Solana Analytics',
          attribution: 'Data by CoinGecko API',
          tierStatus: client.statusSummary(),
          utc: new Date().toISOString(),
        });
      }

      if (req.method === 'GET' && p === '/api/overview') {
        const ov = await buildOverview();
        return sendJson(res, ov.ok ? 200 : ov.status || 502, ov);
      }

      if (req.method === 'GET' && p.startsWith('/api/pool/') && p.endsWith('/tape')) {
        const addr = decodeURIComponent(p.slice('/api/pool/'.length, -'/tape'.length)).trim();
        if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr)) {
          return sendJson(res, 400, { ok: false, error: 'Invalid Solana pool address' });
        }
        const tRes = await client.getPoolTrades(addr);
        if (!tRes.ok) {
          return sendJson(res, tRes.status || 502, { ok: false, error: tRes.error });
        }
        const tape = analyzeTradeTape(tRes.data);
        return sendJson(res, 200, {
          ok: true,
          poolAddress: addr,
          receipt: summarizeReceipt(tRes.receipt),
          tape,
        });
      }

      if (req.method === 'GET' && p.startsWith('/api/receipt-verify/')) {
        const id = decodeURIComponent(p.slice('/api/receipt-verify/'.length)).trim();
        const v = client.verifyReceipt(id);
        if (!v) {
          return sendJson(res, 404, { ok: false, error: 'Receipt not found (run /api/overview first)' });
        }
        return sendJson(res, 200, { ok: true, verification: v });
      }

      if (req.method === 'GET' && p.startsWith('/api/receipt/')) {
        const id = decodeURIComponent(p.slice('/api/receipt/'.length)).trim();
        const rec = client.getReceipt(id);
        if (!rec) {
          return sendJson(res, 404, { ok: false, error: 'Receipt not found (run /api/overview first)' });
        }
        return sendJson(res, 200, { ok: true, receipt: rec });
      }

      if (req.method === 'GET' && p === '/api/brief/export') {
        const format = (url.searchParams.get('format') || 'markdown').toLowerCase();
        const ov = await buildOverview();
        if (!ov.ok) {
          return sendJson(res, ov.status || 502, ov);
        }
        if (format === 'json') {
          return sendJson(res, 200, ov);
        }
        const md = buildVerifiedBriefMarkdown({ overview: ov, receipts: ov.receipts });
        res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(md);
        return;
      }

      if (req.method === 'GET') {
        return serveStatic(p, res);
      }
      return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err?.message || 'Internal error' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 3103);
  const server = createChainReceiptsServer();
  // Local default is loopback only. Set HOST=0.0.0.0 when running inside a container or on a host.
  const host = process.env.HOST || '127.0.0.1';
  server.listen(port, host, () => {
    console.log(`ChainReceipts listening on http://${host}:${port} (Data by CoinGecko API)`);
  });
}

import http from 'node:http';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ReceiptCoinGeckoClient } from './receiptClient.mjs';
import { createRateLimiter } from './rateLimit.mjs';
import {
  aggregateDexFlows,
  analyzeTradeTape,
  buildVerifiedBriefMarkdown,
  extractPools,
} from './analytics.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const PUBLIC_REAL = fs.realpathSync(PUBLIC_DIR);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function getClientIp(req) {
  const behindTrustedProxy = Boolean(
    String(process.env.SPACE_HOST || '').trim() ||
    String(process.env.RENDER_EXTERNAL_URL || '').trim() ||
    String(process.env.RENDER || '').trim(),
  );
  if (behindTrustedProxy) {
    const xff = req.headers?.['x-forwarded-for'];
    const rawXff = Array.isArray(xff) ? xff[xff.length - 1] : String(xff || '');
    const parts = rawXff.split(',').map((s) => s.trim()).filter(Boolean);
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      const ip = parts[i].startsWith('::ffff:') ? parts[i].slice(7) : parts[i];
      if (net.isIP(ip)) return ip;
    }
  }
  const raw = String(req.socket?.remoteAddress || '').trim();
  const normalized = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
  return net.isIP(normalized) ? normalized : 'unknown';
}

function parseHttpOrigin(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed;
  } catch {
    return null;
  }
}

function isAllowedOrigin(req, extraAllowedOrigins = []) {
  const originHeader = req?.headers?.origin;
  if (originHeader === undefined) return true;
  const val = Array.isArray(originHeader) ? originHeader[0] : String(originHeader);
  const parsed = parseHttpOrigin(val);
  if (!parsed) return false;

  if (parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
    return true;
  }

  const hostHeader = req?.headers?.host;
  if (parsed.protocol === 'https:' && typeof hostHeader === 'string' && hostHeader.trim()) {
    try {
      const reqHostUrl = new URL(`https://${hostHeader.trim()}`);
      if (
        !reqHostUrl.username &&
        !reqHostUrl.password &&
        reqHostUrl.pathname === '/' &&
        !reqHostUrl.search &&
        !reqHostUrl.hash &&
        parsed.host.toLowerCase() === reqHostUrl.host.toLowerCase()
      ) {
        return true;
      }
    } catch {
      // Ignore malformed Host header and fall through to explicit allowlists.
    }
  }

  const spaceHostRaw = String(process.env.SPACE_HOST || '').trim();
  if (spaceHostRaw && parsed.protocol === 'https:') {
    try {
      const spaceUrl = new URL(spaceHostRaw.includes('://') ? spaceHostRaw : `https://${spaceHostRaw}`);
      if (
        !spaceUrl.username &&
        !spaceUrl.password &&
        spaceUrl.pathname === '/' &&
        parsed.host.toLowerCase() === spaceUrl.host.toLowerCase()
      ) {
        return true;
      }
    } catch {
      // Ignore malformed SPACE_HOST.
    }
  }

  const candidates = [];
  if (process.env.RENDER_EXTERNAL_URL) candidates.push(process.env.RENDER_EXTERNAL_URL);
  if (process.env.ALLOWED_ORIGINS) {
    candidates.push(
      ...String(process.env.ALLOWED_ORIGINS)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    );
  }
  if (Array.isArray(extraAllowedOrigins)) {
    candidates.push(...extraAllowedOrigins);
  }
  for (const item of candidates) {
    const allowed = parseHttpOrigin(item);
    if (allowed && parsed.origin === allowed.origin) {
      return true;
    }
  }
  return false;
}

function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function summarizeReceipt(r) {
  if (!r) return null;
  return {
    receiptId: r.receiptId,
    endpoint: r.endpoint,
    fetchedAtUtc: r.fetchedAtUtc,
    httpStatus: r.httpStatus,
    sha256Payload: r.sha256Payload,
    canonicalSha256: r.canonicalSha256,
    itemCount: r.itemCount,
    sampleFields: r.sampleFields,
  };
}

function serveStatic(reqPath, res) {
  const decoded = safeDecode(reqPath);
  if (decoded === null || decoded.includes('\0')) {
    return sendJson(res, 400, { ok: false, error: 'Invalid request path' });
  }
  const safePath = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const candidate = path.resolve(PUBLIC_REAL, safePath);
  if (!candidate.startsWith(PUBLIC_REAL + path.sep)) {
    return sendJson(res, 404, { ok: false, error: 'Not found' });
  }
  let realFile;
  try {
    realFile = fs.realpathSync(candidate);
  } catch {
    return sendJson(res, 404, { ok: false, error: 'Not found' });
  }
  if (!realFile.startsWith(PUBLIC_REAL + path.sep) || fs.statSync(realFile).isDirectory()) {
    return sendJson(res, 404, { ok: false, error: 'Not found' });
  }
  const ext = path.extname(realFile).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
  fs.createReadStream(realFile).pipe(res);
}

export function createChainReceiptsServer(options = {}) {
  const client = options.client || new ReceiptCoinGeckoClient();
  const checkLimit = createRateLimiter({
    rpm: options.rateLimitRpm ?? Number(process.env.RATE_LIMIT_RPM || 120),
    nowFn: options.nowFn,
  });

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
      let url;
      try {
        url = new URL(req.url || '/', 'http://127.0.0.1');
      } catch {
        return sendJson(res, 400, { ok: false, error: 'Invalid request URL' });
      }
      const p = url.pathname;

      if (p.startsWith('/api/')) {
        if (!isAllowedOrigin(req, options.allowedOrigins)) {
          return sendJson(res, 403, { ok: false, error: 'Cross-origin request rejected' });
        }
        const ip = getClientIp(req);
        const rl = checkLimit(ip);
        const rlHeaders = {
          'X-RateLimit-Limit': String(rl.limit),
          'X-RateLimit-Remaining': String(rl.remaining === Infinity ? 'unlimited' : rl.remaining),
        };
        if (!rl.allowed) {
          return sendJson(
            res,
            429,
            { ok: false, error: 'Rate limit exceeded', retryAfterSec: rl.retryAfterSec },
            { ...rlHeaders, 'Retry-After': String(rl.retryAfterSec) },
          );
        }
        res.setHeader('X-RateLimit-Limit', rlHeaders['X-RateLimit-Limit']);
        res.setHeader('X-RateLimit-Remaining', rlHeaders['X-RateLimit-Remaining']);
      }

      if (req.method === 'GET' && p === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          service: 'ChainReceipts Solana Analytics',
          version: '2.0.0',
          attribution: 'Powered by CoinGecko API',
          tierStatus: client.statusSummary(),
          utc: new Date().toISOString(),
        });
      }

      if (req.method === 'GET' && p === '/api/overview') {
        const ov = await buildOverview();
        return sendJson(res, ov.ok ? 200 : ov.status || 502, ov);
      }

      if (req.method === 'GET' && p.startsWith('/api/pool/') && p.endsWith('/tape')) {
        const decoded = safeDecode(p.slice('/api/pool/'.length, -'/tape'.length));
        if (decoded === null) return sendJson(res, 400, { ok: false, error: 'Invalid pool address encoding' });
        const addr = decoded.trim();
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
        const decoded = safeDecode(p.slice('/api/receipt-verify/'.length));
        if (decoded === null) return sendJson(res, 400, { ok: false, error: 'Invalid receipt ID encoding' });
        const id = decoded.trim();
        const v = client.verifyReceipt(id);
        if (!v) {
          return sendJson(res, 404, { ok: false, error: 'Receipt not found (run /api/overview first)' });
        }
        return sendJson(res, 200, { ok: true, verification: v });
      }

      if (req.method === 'GET' && p.startsWith('/api/receipt/')) {
        const decoded = safeDecode(p.slice('/api/receipt/'.length));
        if (decoded === null) return sendJson(res, 400, { ok: false, error: 'Invalid receipt ID encoding' });
        const id = decoded.trim();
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
    console.log(`ChainReceipts v2 listening on http://${host}:${port} (Powered by CoinGecko API)`);
  });
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function loadLocalEnv(cwd = process.cwd()) {
  const envPath = path.join(cwd, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    let v = trimmed.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (!process.env[k]) process.env[k] = v;
  }
}

export function hashPayload(rawText) {
  return crypto.createHash('sha256').update(String(rawText)).digest('hex');
}

export function makeReceiptId(endpoint, sha256Payload) {
  return `rcpt_${crypto.createHash('sha256').update(`${endpoint}:${sha256Payload}`).digest('hex').slice(0, 14)}`;
}

export class ReceiptCoinGeckoClient {
  constructor(options = {}) {
    loadLocalEnv();
    this.tier = (options.tier || process.env.COINGECKO_API_TIER || 'demo').toLowerCase() === 'pro' ? 'pro' : 'demo';
    this.apiKey = (options.apiKey ?? process.env.COINGECKO_API_KEY ?? '').trim();
    this.baseUrl = this.tier === 'pro' ? 'https://pro-api.coingecko.com/api/v3' : 'https://api.coingecko.com/api/v3';
    this.authHeader = this.tier === 'pro' ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key';
    this.cacheTtlMs = options.cacheTtlMs ?? 60_000;
    const cap = Number(options.maxCacheEntries ?? 500);
    this.maxCacheEntries = Number.isFinite(cap) && cap >= 1 ? Math.trunc(cap) : 500;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.cache = new Map();
    this.receiptStore = new Map();
  }

  _setCache(key, entry, now = Date.now()) {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    }
    if (this.cache.size >= this.maxCacheEntries) {
      for (const k of [...this.cache.keys()]) {
        const v = this.cache.get(k);
        if (v && v.expiresAt <= now) {
          this.cache.delete(k);
        }
      }
      while (this.cache.size >= this.maxCacheEntries) {
        const oldestKey = this.cache.keys().next().value;
        if (oldestKey === undefined) break;
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(key, entry);
  }

  statusSummary() {
    return {
      tier: this.tier,
      baseUrl: this.baseUrl,
      keyConfigured: this.apiKey.length > 0,
      receiptsStored: this.receiptStore.size,
    };
  }

  saveReceipt(receipt) {
    if (this.receiptStore.size >= 100) {
      const oldestKey = this.receiptStore.keys().next().value;
      this.receiptStore.delete(oldestKey);
    }
    this.receiptStore.set(receipt.receiptId, receipt);
  }

  getReceipt(receiptId) {
    return this.receiptStore.get(receiptId) || null;
  }

  /**
   * Integrity re-check: re-hash the stored payload and compare with the digest taken at fetch time.
   * This proves the stored data was not altered after it was fetched. It does not prove what CoinGecko sent.
   */
  verifyReceipt(receiptId) {
    const r = this.receiptStore.get(receiptId);
    if (!r) return null;
    const recomputedSha256 = hashPayload(JSON.stringify(r.rawPayload));
    return {
      receiptId: r.receiptId,
      endpoint: r.endpoint,
      fetchedAtUtc: r.fetchedAtUtc,
      sha256Payload: r.sha256Payload,
      canonicalSha256: r.canonicalSha256,
      recomputedSha256,
      integrityOk: recomputedSha256 === r.canonicalSha256,
    };
  }

  buildReceipt({ endpoint, httpStatus, fetchedAtUtc, rawText, parsed }) {
    const sha256Payload = hashPayload(rawText);
    const receiptId = makeReceiptId(endpoint, sha256Payload);
    const itemCount = Array.isArray(parsed?.data) ? parsed.data.length : parsed?.data ? 1 : 0;
    const sampleFields = Array.isArray(parsed?.data) && parsed.data[0]?.attributes
      ? Object.keys(parsed.data[0].attributes).slice(0, 12)
      : parsed?.data?.attributes
        ? Object.keys(parsed.data.attributes).slice(0, 12)
        : Object.keys(parsed || {}).slice(0, 12);

    const receipt = {
      receiptId,
      endpoint,
      sourceUrl: `${this.baseUrl}${endpoint}`,
      fetchedAtUtc,
      httpStatus,
      sha256Payload,
      canonicalSha256: hashPayload(JSON.stringify(parsed)),
      itemCount,
      sampleFields,
      rawPayload: parsed,
    };
    this.saveReceipt(receipt);
    return receipt;
  }

  async fetchWithReceipt(endpoint) {
    const url = `${this.baseUrl}${endpoint}`;
    const now = Date.now();
    const cached = this.cache.get(url);
    if (cached) {
      if (cached.expiresAt > now) {
        this.cache.delete(url);
        this.cache.set(url, cached);
        return { ...cached.value, cached: true };
      }
      this.cache.delete(url);
    }

    const headers = { Accept: 'application/json', 'User-Agent': 'ChainReceipts/2.0' };
    if (this.apiKey) headers[this.authHeader] = this.apiKey;

    let lastStatus = 0;
    let lastError = '';
    for (let i = 0; i < 3; i += 1) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 15_000);
      try {
        const res = await this.fetchImpl(url, { headers, signal: ac.signal });
        clearTimeout(timer);
        lastStatus = res.status;
        const rawText = await res.text();
        if (res.status === 200) {
          const parsed = JSON.parse(rawText);
          const fetchedAtUtc = new Date().toISOString();
          const receipt = this.buildReceipt({
            endpoint,
            httpStatus: 200,
            fetchedAtUtc,
            rawText,
            parsed,
          });
          const result = { ok: true, status: 200, receipt, data: parsed, cached: false };
          this._setCache(url, { expiresAt: Date.now() + this.cacheTtlMs, value: result });
          return result;
        }
        lastError = `HTTP ${res.status}: ${rawText.slice(0, 160)}`;
        if (res.status !== 429 && res.status < 500) break;
      } catch (err) {
        clearTimeout(timer);
        lastError = err?.name === 'AbortError' ? 'Timeout (15s)' : (err?.message || 'Fetch error');
      }
      if (i < 2) await new Promise((r) => setTimeout(r, 500 * 2 ** i));
    }

    return { ok: false, status: lastStatus, error: lastError, receipt: null, data: null, cached: false };
  }

  async getSolanaDexes() {
    return this.fetchWithReceipt('/onchain/networks/solana/dexes?page=1');
  }

  async getTrendingPools(page = 1) {
    return this.fetchWithReceipt(`/onchain/networks/solana/trending_pools?include=base_token,quote_token,dex&page=${page}`);
  }

  async getNewPools(page = 1) {
    return this.fetchWithReceipt(`/onchain/networks/solana/new_pools?include=base_token,quote_token,dex&page=${page}`);
  }

  async getPoolTrades(poolAddress) {
    return this.fetchWithReceipt(`/onchain/networks/solana/pools/${encodeURIComponent(poolAddress)}/trades`);
  }

  async getTokenInfo(mint) {
    return this.fetchWithReceipt(`/onchain/networks/solana/tokens/${encodeURIComponent(mint)}/info`);
  }
}

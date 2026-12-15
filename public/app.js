const state = { overviewReceiptIds: [], tapeReceiptId: null, tapeRequestId: 0, pools: [] };
const el = (id) => document.getElementById(id);

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtUsd(n) {
  const num = Number(n || 0);
  const abs = Math.abs(num);
  const sign = num < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}K`;
  return `${sign}$${abs.toFixed(2)}`;
}

function renderFlowSvg(dexFlows) {
  const top = (dexFlows || []).slice(0, 6);
  if (!top.length) return '<p class="muted">No DEX flow data.</p>';
  const w = 640;
  const rowH = 30;
  const h = top.length * rowH + 24;

  const bars = top
    .map((d, i) => {
      const y = 14 + i * rowH;
      const barW = Math.max(4, Math.round((d.volumeSharePct / 100) * 340));
      return `
        <text x="8" y="${y + 15}" fill="#1f2937" font-size="12" font-weight="600">${esc(d.dexName)}</text>
        <rect x="170" y="${y + 2}" width="${barW}" height="18" rx="4" fill="#059669" />
        <text x="${178 + barW}" y="${y + 15}" fill="#4b5563" font-size="11">${d.volumeSharePct}% (${fmtUsd(d.volume24hUsd)})</text>
      `;
    })
    .join('');

  return `<svg viewBox="0 0 ${w} ${h}" class="svg-flow" role="img" aria-label="Solana DEX volume share">${bars}</svg>`;
}

async function openReceiptModal(receiptId) {
  if (!receiptId) return;
  el('modal-json').textContent = 'Loading cryptographic SHA-256 receipt...';
  el('receipt-modal').classList.remove('hidden');
  let d;
  try {
    const res = await fetch(`/api/receipt/${encodeURIComponent(receiptId)}`);
    d = await res.json();
  } catch (err) {
    el('modal-json').textContent = `Error: ${err?.message || 'Failed to load receipt'}`;
    return;
  }
  if (!d?.ok) {
    el('modal-json').textContent = `Error: ${d?.error || 'Receipt not found'}`;
    return;
  }
  const { rawPayload, ...meta } = d.receipt;
  let v = { ok: false };
  try {
    const vRes = await fetch(`/api/receipt-verify/${encodeURIComponent(receiptId)}`);
    v = await vRes.json();
  } catch {
    // keep unavailable state
  }
  const integrity = v?.ok
    ? `Integrity re-check: ${v.verification.integrityOk ? 'PASS' : 'FAIL'} (stored payload re-hashed to ${v.verification.recomputedSha256.slice(0, 16)}...)`
    : 'Integrity re-check unavailable';
  el('modal-json').textContent = `${integrity}

` + JSON.stringify(
    { ...meta, previewRecord: Array.isArray(rawPayload?.data) ? rawPayload.data[0] : rawPayload?.data },
    null,
    2,
  );
}

async function loadPoolTape(pool) {
  state.tapeRequestId = (state.tapeRequestId || 0) + 1;
  const reqId = state.tapeRequestId;
  state.tapeReceiptId = null;
  el('verify-tape-btn').disabled = true;
  el('tape-body').innerHTML = '';
  el('tape-summary').innerHTML = `Loading 300-trade tape for <strong>${esc(pool.name)}</strong>...`;
  let d;
  try {
    const res = await fetch(`/api/pool/${encodeURIComponent(pool.poolAddress)}/tape`);
    if (!res.ok) {
      let errMsg = `Failed to load trade tape (HTTP ${res.status})`;
      try {
        const errBody = await res.json();
        if (errBody?.error) errMsg = errBody.error;
      } catch {
        // non-json error body
      }
      d = { ok: false, error: errMsg };
    } else {
      d = await res.json();
    }
  } catch (err) {
    d = { ok: false, error: err?.message || 'Failed to load trade tape' };
  }
  if (reqId !== state.tapeRequestId) return;
  if (!d?.ok) {
    el('tape-summary').innerHTML = `<span class="neg">${esc(d?.error || 'Failed to load tape')}</span>`;
    return;
  }
  state.tapeReceiptId = d.receipt?.receiptId || null;
  el('verify-tape-btn').disabled = !state.tapeReceiptId;

  const t = d.tape;
  el('tape-summary').innerHTML = `
    <div><strong>${esc(pool.name)}</strong> (${esc(pool.dexName)}) · Receipt <code>${esc(state.tapeReceiptId)}</code></div>
    <div>Buys: <strong class="pos">${t.buyCount} (${fmtUsd(t.buyVolumeUsd)})</strong> | Sells: <strong class="neg">${t.sellCount} (${fmtUsd(t.sellVolumeUsd)})</strong> | Net Flow: <strong>${t.netFlowUsd >= 0 ? '+' : ''}${fmtUsd(t.netFlowUsd)}</strong></div>
  `;

  el('tape-body').innerHTML = (t.largestTrades || [])
    .slice(0, 15)
    .map(
      (tr) => `
      <tr>
        <td><span class="${tr.kind === 'buy' ? 'pos' : 'neg'}">${esc(tr.kind.toUpperCase())}</span></td>
        <td>${fmtUsd(tr.volumeUsd)}</td>
        <td><code>${esc(tr.maker ? `${tr.maker.slice(0, 5)}..${tr.maker.slice(-4)}` : '—')}</code></td>
        <td>${tr.solscanTxUrl ? `<a href="${esc(tr.solscanTxUrl)}" target="_blank" rel="noopener noreferrer">Tx</a>` : '—'}</td>
      </tr>`,
    )
    .join('');
}

async function loadOverview() {
  let d;
  try {
    const res = await fetch('/api/overview');
    d = await res.json();
  } catch (err) {
    d = { ok: false, error: err?.message || 'Failed to load Solana DEX overview' };
  }
  if (!d?.ok) {
    const msg = esc(d?.error || 'Failed to load Solana DEX overview');
    el('dex-flow-chart').innerHTML = `<p class="neg">${msg}</p>`;
    el('pools-body').innerHTML = `<tr><td colspan="5" class="neg">${msg}</td></tr>`;
    el('tape-summary').innerHTML = `<span class="neg">${msg}</span>`;
    el('tape-body').innerHTML = `<tr><td colspan="4" class="muted">Unavailable</td></tr>`;
    return;
  }

  el('kpi-pools').textContent = d.uniquePoolCount;
  el('kpi-liq').textContent = fmtUsd(d.totalReserveUsd);
  el('kpi-vol').textContent = fmtUsd(d.totalVolume24hUsd);
  state.overviewReceiptIds = (d.receipts || []).map((r) => r.receiptId);
  state.pools = d.pools || [];

  el('receipt-badges').innerHTML = (d.receipts || [])
    .map((r) => `<button class="receipt-chip" data-rid="${esc(r.receiptId)}" type="button">${esc(r.receiptId)} (${esc(r.sha256Payload.slice(0, 8))}…)</button>`)
    .join(' ');
  for (const b of el('receipt-badges').querySelectorAll('.receipt-chip')) {
    b.addEventListener('click', () => openReceiptModal(b.dataset.rid));
  }

  el('dex-flow-chart').innerHTML = renderFlowSvg(d.dexFlows);

  el('pools-body').innerHTML = state.pools
    .slice(0, 16)
    .map(
      (p) => `
      <tr class="clickable" data-pool="${esc(p.poolAddress)}">
        <td><strong>${esc(p.name)}</strong></td>
        <td>${esc(p.dexName)}</td>
        <td>${fmtUsd(p.reserveUsd)}</td>
        <td>${fmtUsd(p.volume24hUsd)}</td>
        <td class="${p.priceChange24hPct >= 0 ? 'pos' : 'neg'}">${p.priceChange24hPct >= 0 ? '+' : ''}${p.priceChange24hPct.toFixed(1)}%</td>
      </tr>`,
    )
    .join('');

  for (const tr of el('pools-body').querySelectorAll('.clickable')) {
    tr.addEventListener('click', () => {
      const found = state.pools.find((x) => x.poolAddress === tr.dataset.pool);
      if (found) loadPoolTape(found);
    });
  }
  if (state.pools[0]) loadPoolTape(state.pools[0]);
}

el('verify-overview-btn').addEventListener('click', () => {
  if (state.overviewReceiptIds[0]) openReceiptModal(state.overviewReceiptIds[0]);
});
el('verify-tape-btn').addEventListener('click', () => {
  if (state.tapeReceiptId) openReceiptModal(state.tapeReceiptId);
});
el('close-modal-btn').addEventListener('click', () => el('receipt-modal').classList.add('hidden'));
el('close-brief-btn').addEventListener('click', () => el('brief-preview-panel').classList.add('hidden'));
el('export-brief-btn').addEventListener('click', async () => {
  try {
    const res = await fetch('/api/brief/export?format=markdown');
    const text = await res.text();
    if (!res.ok) {
      let errMsg = `Export failed (HTTP ${res.status})`;
      try {
        errMsg = JSON.parse(text)?.error || errMsg;
      } catch {
        // non-json error body
      }
      el('brief-preview').textContent = `Error: ${errMsg}`;
    } else {
      el('brief-preview').textContent = text;
    }
  } catch (err) {
    el('brief-preview').textContent = `Error: ${err?.message || 'Failed to export brief'}`;
  }
  el('brief-preview-panel').classList.remove('hidden');
});

loadOverview();

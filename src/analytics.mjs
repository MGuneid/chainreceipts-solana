/**
 * Solana DEX liquidity-flow aggregator, 300-trade tape analyzer, and verifiable
 * Markdown/JSON research brief generator.
 */

function stripNetPrefix(id) {
  if (!id || typeof id !== 'string') return '';
  const idx = id.indexOf('_');
  return idx >= 0 ? id.slice(idx + 1) : id;
}

export function extractPools(payload, sourceTag = 'trending') {
  const incMap = new Map();
  for (const item of payload?.included || []) {
    if (item?.id) incMap.set(item.id, item.attributes || {});
  }
  return (payload?.data || []).map((p) => {
    const a = p.attributes || {};
    const rel = p.relationships || {};
    const baseId = rel.base_token?.data?.id || '';
    const quoteId = rel.quote_token?.data?.id || '';
    const dexId = rel.dex?.data?.id || '';
    const baseAttr = incMap.get(baseId) || {};
    const quoteAttr = incMap.get(quoteId) || {};
    const dexAttr = incMap.get(dexId) || {};
    return {
      sourceTag,
      poolAddress: a.address || stripNetPrefix(p.id),
      name: a.name || `${baseAttr.symbol || 'TOKEN'} / ${quoteAttr.symbol || 'SOL'}`,
      dexId: dexId || 'unknown',
      dexName: dexAttr.name || dexId || 'Unknown DEX',
      baseMint: baseAttr.address || stripNetPrefix(baseId),
      priceUsd: Number(a.base_token_price_usd || 0),
      reserveUsd: Number(a.reserve_in_usd || 0),
      volume24hUsd: Number(a.volume_usd?.h24 || 0),
      priceChange24hPct: Number(a.price_change_percentage?.h24 || 0),
      tx24hCount: Number(a.transactions?.h24?.buys || 0) + Number(a.transactions?.h24?.sells || 0),
      geckoTerminalUrl: `https://www.geckoterminal.com/solana/pools/${a.address || stripNetPrefix(p.id)}`,
    };
  });
}

export function aggregateDexFlows(pools) {
  const seen = new Set();
  const deduped = [];
  for (const p of pools) {
    if (!p.poolAddress || seen.has(p.poolAddress)) continue;
    seen.add(p.poolAddress);
    deduped.push(p);
  }

  const byDex = new Map();
  let totalReserveUsd = 0;
  let totalVolume24hUsd = 0;

  for (const p of deduped) {
    totalReserveUsd += p.reserveUsd;
    totalVolume24hUsd += p.volume24hUsd;
    const cur = byDex.get(p.dexName) || {
      dexName: p.dexName,
      poolCount: 0,
      reserveUsd: 0,
      volume24hUsd: 0,
    };
    cur.poolCount += 1;
    cur.reserveUsd += p.reserveUsd;
    cur.volume24hUsd += p.volume24hUsd;
    byDex.set(p.dexName, cur);
  }

  const dexFlows = [...byDex.values()]
    .map((d) => ({
      ...d,
      reserveUsd: Math.round(d.reserveUsd * 100) / 100,
      volume24hUsd: Math.round(d.volume24hUsd * 100) / 100,
      reserveSharePct: totalReserveUsd > 0 ? Math.round((d.reserveUsd / totalReserveUsd) * 1000) / 10 : 0,
      volumeSharePct: totalVolume24hUsd > 0 ? Math.round((d.volume24hUsd / totalVolume24hUsd) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.volume24hUsd - a.volume24hUsd);

  return {
    uniquePoolCount: deduped.length,
    totalReserveUsd: Math.round(totalReserveUsd * 100) / 100,
    totalVolume24hUsd: Math.round(totalVolume24hUsd * 100) / 100,
    dexFlows,
    pools: deduped.sort((a, b) => b.volume24hUsd - a.volume24hUsd),
  };
}

export function analyzeTradeTape(tradesPayload) {
  const rows = Array.isArray(tradesPayload?.data) ? tradesPayload.data : [];
  let buyCount = 0;
  let sellCount = 0;
  let buyVolumeUsd = 0;
  let sellVolumeUsd = 0;
  const makers = new Set();

  const parsedTrades = rows.map((item) => {
    const a = item?.attributes || {};
    const volUsd = Number(a.volume_in_usd || 0);
    const kind = a.kind === 'buy' ? 'buy' : 'sell';
    if (kind === 'buy') {
      buyCount += 1;
      buyVolumeUsd += volUsd;
    } else {
      sellCount += 1;
      sellVolumeUsd += volUsd;
    }
    if (a.tx_from_address) makers.add(a.tx_from_address);
    const txHash = a.tx_hash || '';
    return {
      blockTimeUtc: a.block_timestamp || '',
      kind,
      volumeUsd: Math.round(volUsd * 100) / 100,
      priceUsd: Number(a.price_from_in_usd || a.price_to_in_usd || 0),
      maker: a.tx_from_address || '',
      txHash,
      solscanTxUrl: txHash ? `https://solscan.io/tx/${txHash}` : '',
    };
  });

  const largestTrades = [...parsedTrades].sort((a, b) => b.volumeUsd - a.volumeUsd).slice(0, 25);

  return {
    tradeCount: parsedTrades.length,
    buyCount,
    sellCount,
    buyVolumeUsd: Math.round(buyVolumeUsd * 100) / 100,
    sellVolumeUsd: Math.round(sellVolumeUsd * 100) / 100,
    netFlowUsd: Math.round((buyVolumeUsd - sellVolumeUsd) * 100) / 100,
    uniqueMakers: makers.size,
    largestTrades,
  };
}

export function buildVerifiedBriefMarkdown({ overview, receipts = [] }) {
  const lines = [
    '# ChainReceipts — Verifiable Solana Long-Tail Liquidity Brief',
    '',
    `**Generated UTC:** ${overview.generatedAtUtc}  `,
    '**Attribution:** [Powered by CoinGecko API](https://www.coingecko.com/en/api)',
    '',
    '## Executive Summary',
    `- **Unique Pools Sampled:** ${overview.uniquePoolCount}`,
    `- **Combined Liquidity Observed:** $${Number(overview.totalReserveUsd || 0).toLocaleString()}`,
    `- **Combined 24h Volume Observed:** $${Number(overview.totalVolume24hUsd || 0).toLocaleString()}`,
    '',
    '## DEX Liquidity & Volume Flow Breakdown',
    '',
    '| DEX | Pools | Liquidity (USD) | Liq Share | 24h Volume (USD) | Vol Share |',
    '|---|---:|---:|---:|---:|---:|',
  ];

  for (const d of overview.dexFlows || []) {
    lines.push(
      `| ${d.dexName} | ${d.poolCount} | $${d.reserveUsd.toLocaleString()} | ${d.reserveSharePct}% | $${d.volume24hUsd.toLocaleString()} | ${d.volumeSharePct}% |`,
    );
  }

  lines.push('', '## Top Observed Solana Pools', '', '| Pool | DEX | Liquidity | 24h Volume | 24h Change |', '|---|---|---:|---:|---:|');
  for (const p of (overview.pools || []).slice(0, 12)) {
    lines.push(
      `| ${p.name} | ${p.dexName} | $${p.reserveUsd.toLocaleString()} | $${p.volume24hUsd.toLocaleString()} | ${p.priceChange24hPct >= 0 ? '+' : ''}${p.priceChange24hPct.toFixed(1)}% |`,
    );
  }

  lines.push('', '## SHA-256 Cryptographic Data Receipts', '');
  for (const r of receipts) {
    if (!r) continue;
    lines.push(`- \`${r.receiptId}\` — \`${r.endpoint}\` | UTC \`${r.fetchedAtUtc}\` | SHA-256 \`${r.sha256Payload}\``);
  }
  lines.push('');
  return lines.join('\n');
}

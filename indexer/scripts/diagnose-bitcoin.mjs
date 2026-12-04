// Run with Node 24, optionally with the worker's Bitcoin provider environment.
import { loadConfig } from '../src/config.ts';
import { bitcoinTipProviders, readProviderTip } from '../src/bitcoin-providers.ts';

const cfg = loadConfig();
const providers = bitcoinTipProviders(cfg);
if (cfg.network === 'mainnet' && !providers.some(p => p.url === 'https://blockstream.info/api')) {
  providers.push({ label: 'Independent Blockstream tip', url: 'https://blockstream.info/api' });
}
const report = { checkedAt: new Date().toISOString(), network: cfg.network, confirmationDepth: cfg.confirmationDepth };

function describe(error) {
  return error.cause?.code ?? error.message;
}
try {
  const response = await fetch(new URL('/api/health', process.env.EXPLORER_URL || 'https://tacitscan.io'), {
    signal: AbortSignal.timeout(8000), cache: 'no-store',
  });
  report.healthStatus = response.status;
  const health = await response.json();
  if (health.network !== cfg.network) throw new Error('explorer network mismatch');
  if (!Number.isSafeInteger(health.lastIndexedHeight) || health.lastIndexedHeight < 0) throw new Error('missing cursor');
  report.cursor = health.lastIndexedHeight;
  report.cursorUpdatedAt = health.cursorUpdatedAt;
  report.explorerChainTip = health.chainTip;
} catch (error) {
  report.healthError = describe(error);
}
report.providers = await Promise.all(providers.map(async p => {
  try {
    return { provider: p.label, height: await readProviderTip(p) };
  } catch (error) {
    return { provider: p.label, error: describe(error) };
  }
}));
const heights = report.providers.map(p => p.height).filter(Number.isSafeInteger);
if (heights.length && report.cursor !== undefined) {
  report.blocksEligibleBeyondCursor = Math.max(0, Math.max(...heights) - cfg.confirmationDepth - report.cursor);
  report.providerSpread = Math.max(...heights) - Math.min(...heights);
  if (report.blocksEligibleBeyondCursor === 0) {
    report.finding = 'Cursor covers every confirmed block eligible at the sampled tips.';
  } else {
    report.finding = 'Eligible blocks remain beyond the cursor at the sampled tips.';
    report.providersReportingNoWork = report.providers.filter(p =>
      p.height !== undefined && p.height <= report.cursor + cfg.confirmationDepth
    ).map(p => p.provider);
  }
} else {
  report.finding = 'Insufficient live data to measure cursor lag.';
  process.exitCode = 2;
}
console.log(JSON.stringify(report, null, 2));

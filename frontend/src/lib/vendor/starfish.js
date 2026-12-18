// Adapted from z0r0z/tacit a956fa4ee dapp/starfish/tracker-core.js. See starfish-LICENSE.txt.
// STARFISH tracker, pure parts: decode the chain's events into the block strip and totals, and the status words the page shows.
// No DOM, no network: dapp/starfish/tracker.js reads and draws, tests/starfish-tracker.test.mjs runs this under node.
// Names and layouts follow contracts/starfish/src/TacitBlocksV2.sol (events Landed and Published, the 18 public words, the
// deposit record of 128 bytes and the exit record of 96).

export const UNIT = 10n ** 10n;                 // one value unit, in base units (TacitBlocksV2.UNIT)
export const ASSETS = ['ETH', 'TAC', 'DAI', 'wstETH'];   // asset ids 1..4 (ETH_ASSET .. WSTETH_ASSET)
export const VIRTUAL = [10n ** 5n, 10n ** 8n, 10n ** 8n, 10n ** 5n];   // TacitBlocksV2._virtual, in units
const U64_MAX = (1n << 64n) - 1n;
const fin = (x) => { if (x == null || x === '') return null; const n = Number(x); return Number.isFinite(n) ? n : null; };   // a number, or null for anything missing or not one
const big = (x) => { try { return BigInt(x); } catch { return 0n; } };
// ---- stats text (pure, so the cases are tested): a duration, a count, a mean
export function durText(sec) {
  if (sec == null || !Number.isFinite(sec)) return '-';
  sec = Math.max(0, Math.round(sec));
  const parts = (a, b, ua, ub) => (b ? `${a}${ua} ${b}${ub}` : `${a}${ua}`);
  if (sec < 60) return sec + 's';
  if (sec < 3600) return parts(Math.floor(sec / 60), sec % 60, 'm', 's');
  if (sec < 172800) return parts(Math.floor(sec / 3600), Math.floor((sec % 3600) / 60), 'h', 'm');
  return parts(Math.floor(sec / 86400), Math.floor((sec % 86400) / 3600), 'd', 'h');
}
export const fmtCount = (n) => (Number.isFinite(Number(n)) ? Math.round(Number(n)).toLocaleString('en-US') : '-');
export const fmtMean = (x) => { const n = fin(x); return n == null ? '-' : (Math.round(n * 10) / 10).toLocaleString('en-US', { maximumFractionDigits: 1 }); };
export function fmtAmt(units) {      // value units -> a short figure: 4 decimals under 10, 2 under 1,000, none above (cut, not rounded); a positive amount is never shown as 0
  const u = big(units);
  if (u <= 0n) return '0';
  const whole = (u * UNIT) / 10n ** 18n, s = fmtUnits(u, whole >= 1000n ? 0 : whole >= 10n ? 2 : 4);
  return s === '0' ? '<0.0001' : s;
}
export function fmtUnits(units, dp = 4) {              // value units -> "1,234.5678" (a unit is 1e-8 of a token)
  const base = BigInt(units) * UNIT, whole = base / 10n ** 18n, frac = (base % 10n ** 18n).toString().padStart(18, '0').slice(0, dp).replace(/0+$/, '');
  return whole.toLocaleString('en-US') + (frac ? '.' + frac : '');
}
export function fmtCap(units) { return BigInt(units) === U64_MAX ? 'no cap' : fmtUnits(units, 0); }
export function sharePrice(pool, shares, assetIndex) {   // (pool + V) / (shares + V), what one share is worth in units of the asset
  const v = VIRTUAL[assetIndex], num_ = BigInt(pool) + v, den = BigInt(shares) + v;
  return Number((num_ * 10n ** 9n) / den) / 1e9;
}
// ---- deposit yield. Every spend's least fee and every exit fee stays in the asset's share pool, so one share is worth more after every block: the yield a depositor
// earns is how far the share's worth has risen from 1 (a pool opens at 1). Read from the pool and share counts the last landed block left (pools()): no estimate, no projection.
function fmtShare(p) { return p.toFixed(6); }
function fmtGain(g) {                              // g in percent
  if (!(g > 0)) return '0%';
  if (g < 0.0001) return '<0.0001%';
  return '+' + g.toFixed(g >= 1 ? 2 : g >= 0.01 ? 3 : 4) + '%';
}
export function yieldTiles(assets) {
  return ASSETS.map((name, i) => {
    const a = Array.isArray(assets) ? assets[i] : null;
    if (!a || a.pool == null || a.shares == null || BigInt(a.shares) <= 0n) return { key: 'yield-' + name, value: '--', label: name + ' earned so far', sub: 'starts with the first deposit', dim: true, gain: 0, price: 1 };
    const price = sharePrice(a.pool, a.shares, i), gain = (price - 1) * 100;
    return { key: 'yield-' + name, value: fmtGain(gain), label: name + ' earned so far', sub: `1 share = ${fmtShare(price)} ${name}`, dim: !(gain > 0), gain, price };
  });
}

// ---- view helpers
export function capPct(inChain, cap) {       // share of a cap held, 0..100 (no cap or no value: 0)
  if (cap == null || BigInt(cap) === U64_MAX || BigInt(cap) === 0n) return 0;
  return Math.min(100, Number((BigInt(inChain) * 10000n) / BigInt(cap)) / 100);
}

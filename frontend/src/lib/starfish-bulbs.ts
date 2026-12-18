// Only send the decorative slot, asset index and quantized radius and brightness to the browser.
type Deposit = { asset: string; amount: string; mark: string; age?: number };
export type Bulb = [number, number, number, number];
export function bulbs(deposits: Deposit[]): Bulb[] {
  const used = new Set<number>();
  const result: Bulb[] = [];
  // Approximate midpoints in 10^-8 token units, independent of USD quotes.
  const scales = [1e7, 5e10, 2e10, 1e7];
  for (const { asset, amount, mark, age = 0 } of deposits) {
    const token = Number(asset) - 1;
    const scale = scales[token];
    const n = Number(amount);
    if (!scale || !Number.isFinite(n) || n <= 0) continue;
    // Age in indexed Ethereum blocks. Fade to black over roughly twelve hours.
    const strength = Math.ceil(8 * (1 - age / 3600));
    if (strength <= 0) continue;
    let slot = parseInt(mark.slice(0, 8), 16) % 150;
    while (used.has(slot)) slot = (slot + 1) % 150;
    used.add(slot);
    const radius = Math.round(9 + 4 * Math.tanh(Math.log10(n / scale) * 0.85));
    result.push([slot, token, radius, strength]);
    if (result.length === 150) break;
  }
  return result;
}

// Tacit dapp/starfish/tracker-config.js, Ethereum mainnet.
export const deployments = {
  beta: { address: "0x000000000000001a8f86d612db457d7c0252a282", start: 26645808n },
  alpha: { address: "0x0000000000000c9e1d42cbd694a1dd3715e22d83", start: 26599069n },
} as const;

// TacitBlocksV2 uses 10^10 base units per value unit for all four assets.
export function amount(units: bigint | string) {
  const digits = units.toString().padStart(9, "0");
  const fraction = digits.slice(-8).replace(/0+$/, "");
  return digits.slice(0, -8) + (fraction ? "." + fraction : "");
}

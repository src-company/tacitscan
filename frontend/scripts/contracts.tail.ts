export const FAMILY_LABEL: Record<ContractFamily, string> = {
  core: "Pool and collateral",
  bridge: "Bitcoin link",
  token: "Tokens",
  chain: "Tacit chain",
  farm: "Farms",
  vault: "TAC vaults",
  gas: "Gas and proofs",
  forwarder: "Tip forwarders",
  airdrop: "Airdrop and points",
  evmpool: "EVM pool",
  zombi: "Zombi NFT",
  ops: "Operations",
  infra: "Shared infrastructure",
};

export const FAMILY_ORDER: ContractFamily[] = [
  "token", "core", "bridge", "chain", "farm", "vault", "gas", "forwarder",
  "airdrop", "evmpool", "zombi", "ops", "infra",
];

export const ICON_SRC: Record<IconKey, string> = {
  mark: "/brand/mark.svg",
  tac: "/brand/logo.svg",
  cbtc: "/brand/cbtc.svg",
  cusd: "/brand/cusd.svg",
  tacd: "/brand/tacd.svg",
  tace: "/brand/tace.svg",
};

const BY_ADDRESS = new Map(CONTRACTS.map((c) => [c.address.toLowerCase(), c]));

/** The registry entry for an Ethereum address, matched case-insensitively, or null. */
export function labelAddress(addr: string | null | undefined): TacitContract | null {
  if (!addr) return null;
  return BY_ADDRESS.get(addr.toLowerCase()) ?? null;
}

/** Display text for an address: the registry name, or a shortened 0x form. */
export function addressText(addr: string, head = 8, tail = 6): string {
  const c = labelAddress(addr);
  if (c) return c.name;
  return addr.length > head + tail + 2 ? `${addr.slice(0, head)}…${addr.slice(-tail)}` : addr;
}

export function iconSrc(c: TacitContract): string | null {
  return c.icon ? ICON_SRC[c.icon] : null;
}

/** Tokens whose public balance the address page reads. */
export const TOKENS: readonly TacitContract[] = CONTRACTS.filter((c) => c.kind === "token");

export const ETHERSCAN = "https://etherscan.io";
export const etherscanAddress = (a: string) => `${ETHERSCAN}/address/${a}`;
export const etherscanTx = (h: string) => `${ETHERSCAN}/tx/${h}`;

export const ZOMBI = CONTRACTS.find((c) => c.key === "ProjectZombi")!;
export const ZORGZ = CONTRACTS.find((c) => c.key === "Zorgz")!;
/** Hybrid token ids are this plus the zOrg id (ProjectZombi.HYBRID_OFFSET). */
export const ZOMBI_HYBRID_OFFSET = 1_000_000;

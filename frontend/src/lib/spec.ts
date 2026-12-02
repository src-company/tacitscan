// Which part of the Tacit SPEC describes an operation (Bitcoin operations are in §3; §5 is the Ethereum pool). Keyed by name, since a
// byte has been reused. An operation in none of the §3 tables gets §3 itself rather than a guess.
const SPEC = "https://github.com/z0r0z/tacit/blob/main/SPEC.md";
const SECTIONS: Record<string, { label: string; anchor: string; ops: string[] }> = {
  core: { label: "§3.4 Core ops", anchor: "34-core-ops", ops: ["CETCH", "CXFER", "T_CXFER_BPP", "T_CXFER_BOUND", "T_MINT", "T_BURN", "T_PETCH", "T_PMINT"] },
  trading: {
    label: "§3.5 Trading, AMM and farms", anchor: "35-trading-amm-and-farms",
    ops: ["T_AXFER", "T_AXFER_BPP", "T_PREAUTH_BID", "T_PREAUTH_BID_VAR", "T_LP_ADD", "T_LP_REMOVE", "T_SWAP_BATCH", "T_SWAP_VAR", "T_SWAP_ROUTE", "T_PROTOCOL_FEE_CLAIM",
      "T_FARM_INIT", "T_FARM_REFUND", "T_LP_BOND", "T_LP_HARVEST", "T_LP_UNBOND"],
  },
  locks: { label: "§3.6 cBTC locks", anchor: "36-cbtc-locks", ops: ["T_CBTC_LOCK", "T_CBTC_REDEEM"] },
  bridge: { label: "§3.7 Bridge and cross-chain ops", anchor: "37-bridge-and-cross-chain-ops", ops: ["T_POOL_BRIDGE_BURN", "T_CROSSOUT_MINT", "T_BTC_CALL", "T_ETH_CALL"] },
  legacy: {
    label: "§3.8 Legacy ops", anchor: "38-legacy-ops",
    ops: ["T_DEPOSIT", "T_WITHDRAW", "T_DROP", "T_DCLAIM", "T_AXFER_VAR", "T_AXFER_VAR_BPP", "T_WRAPPER_ATTEST", "T_SLOT_MINT", "T_SLOT_BURN", "T_SLOT_ROTATE", "T_SLOT_SPLIT",
      "T_SLOT_MERGE", "T_BRIDGE_DEPOSIT", "T_BRIDGE_BURN", "T_BRIDGE_ROTATE", "T_BRIDGE_EXPORT", "T_BRIDGE_IMPORT"],
  },
  shielded: { label: "§3.10 Bitcoin-native shielded pool", anchor: "310-bitcoin-native-shielded-pool-live-on-mainnet-experimental", ops: ["T_BTC_SHIELD", "T_BTC_SPEND", "T_BTC_AGG"] },
};

export function specRef(opcode: string): { label: string; url: string } {
  const s = Object.values(SECTIONS).find((x) => x.ops.includes(opcode));
  return s ? { label: s.label, url: `${SPEC}#${s.anchor}` } : { label: "§3 The Bitcoin metaprotocol", url: `${SPEC}#3-the-bitcoin-metaprotocol` };
}

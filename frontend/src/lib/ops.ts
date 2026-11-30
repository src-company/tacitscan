// One catalog of every Tacit operation the explorer can show. Pure data and helpers: no imports, so the
// node:test file can load it without a bundler. Each summary is one plain sentence about what the
// transaction does and what an onlooker can and cannot see. Where the protocol docs do not settle a detail,
// the wording stays conservative.

export type OpFamily =
  | 'bitcoin-pool'
  | 'bridge'
  | 'swaps'
  | 'farms'
  | 'collateral'
  | 'transfers'
  | 'issuance'
  | 'legacy';
export type OpStatus = 'current' | 'legacy' | 'reserved';
export type OpIconKey =
  | 'shield' | 'spend' | 'aggregate' | 'bridge-burn' | 'bridge-mint' | 'call' | 'message'
  | 'swap' | 'route' | 'batch' | 'liquidity-add' | 'liquidity-remove' | 'fee'
  | 'farm' | 'bond' | 'unbond' | 'harvest' | 'refund'
  | 'lock' | 'unlock' | 'transfer' | 'bid' | 'etch' | 'mint' | 'burn' | 'drop' | 'claim'
  | 'attest' | 'slot' | 'mixer' | 'note' | 'unknown';

export interface OpEntry {
  name: string;
  code?: number;
  title: string;
  summary: string;
  family: OpFamily;
  status: OpStatus;
  icon: OpIconKey;
  /** Brand logo (file under /brand/) shown instead of the line icon when the op is about one asset. */
  logo?: 'cbtc' | 'cusd' | 'teth' | 'tac';
  /** Names that resolve to this entry. */
  aliases?: string[];
}

export const OP_FAMILIES: { key: OpFamily; label: string; blurb: string }[] = [
  { key: 'bitcoin-pool', label: 'Bitcoin shielded pool', blurb: 'Private payments on Bitcoin itself. Notes sit in a hidden tree; observers see that something happened, not who paid whom or how much.' },
  { key: 'bridge', label: 'Bridge', blurb: 'Moving value between Bitcoin and Ethereum-side pools by proof, plus value-free messages between the two.' },
  { key: 'swaps', label: 'Swaps and liquidity', blurb: 'Trading between assets against a pool, and adding or removing the liquidity that backs it.' },
  { key: 'farms', label: 'Farms', blurb: 'Reward programs that pay for keeping liquidity-provider shares bonded.' },
  { key: 'collateral', label: 'Collateral (cBTC / cUSD)', blurb: 'Locking real bitcoin so a Bitcoin-backed token can be issued, and unlocking it again.' },
  { key: 'transfers', label: 'Transfers', blurb: 'Moving Tacit tokens between holders, alone or against a bitcoin payment.' },
  { key: 'issuance', label: 'Issuance', blurb: 'Creating a token, adding supply, or destroying it.' },
  { key: 'legacy', label: 'Legacy', blurb: 'Older or reserved operations the explorer still recognizes. Most are no longer how Tacit is used today.' },
];

const E = (e: OpEntry): OpEntry => e;

export const OP_CATALOG: OpEntry[] = [
  // ── Bitcoin shielded pool ──
  E({ name: 'T_BTC_SHIELD', code: 0x6c, title: 'Shield into pool', family: 'bitcoin-pool', status: 'current', icon: 'shield',
    summary: 'Moves ordinary Tacit notes into the Bitcoin shielded pool, so the new balance is held as hidden notes; the asset and the number of inputs are public, the amounts and owners are not.' }),
  E({ name: 'T_BTC_SPEND', code: 0x6d, title: 'Private spend', family: 'bitcoin-pool', status: 'current', icon: 'spend',
    summary: 'Spends hidden notes in the shielded pool to pay other hidden notes, to exit back into an ordinary Tacit note, or both, without showing which note funded it or how much moved.' }),
  E({ name: 'T_BTC_AGG', code: 0x6e, title: 'Aggregate pool proof', family: 'bitcoin-pool', status: 'current', icon: 'aggregate',
    summary: 'Carries one combined proof standing in for several shielded-pool spends in the same transaction; it is an unverified extension, so the explorer shows it as decoded only.' }),

  // ── Bridge ──
  E({ name: 'T_POOL_BRIDGE_BURN', code: 0x2b, title: 'Bridge burn', family: 'bridge', status: 'current', icon: 'bridge-burn',
    summary: 'Burns a Tacit note on Bitcoin so the same value can be minted privately in a chosen Ethereum-side pool once the burn is proven; the pool it targets is public, the amount is not.' }),
  E({ name: 'T_CROSSOUT_MINT', code: 0x65, title: 'Bridge mint', family: 'bridge', status: 'current', icon: 'bridge-mint',
    summary: 'Mints a fresh Tacit note on Bitcoin for value that was burned in an Ethereum-side pool, valid only once and only if the pool recorded that cross-out; the amount stays hidden.' }),
  E({ name: 'T_CXFER_BOUND', code: 0x39, title: 'Bind to bridge', family: 'bridge', status: 'current', icon: 'transfer',
    summary: 'A confidential transfer that also ties the new notes to one pool deployment, which lets a token not yet onboarded be bridged; amounts stay hidden behind commitments.' }),
  E({ name: 'T_BTC_CALL', code: 0x68, title: 'Authorize Ethereum call', family: 'bridge', status: 'current', icon: 'call',
    summary: 'A signed Bitcoin transaction that authorizes one call on Ethereum, carried out later by anyone; it moves no value and the call data is shown only as a hash.' }),
  E({ name: 'T_ETH_CALL', code: 0x69, title: 'Ethereum message received', family: 'bridge', status: 'current', icon: 'message',
    summary: 'Points Bitcoin at a message that was posted in the Ethereum-side outbox so it can be honored here; the message carries no value and authorizes no transfer.' }),
  E({ name: 'T_BRIDGE_DEPOSIT', code: 0x60, title: 'tETH bridge deposit', family: 'bridge', status: 'legacy', icon: 'bridge-mint', logo: 'teth',
    summary: 'Older ETH bridge: mints tETH on Tacit by proving a deposit in an Ethereum mixer contract without revealing which deposit it was.' }),
  E({ name: 'T_BRIDGE_BURN', code: 0x61, title: 'tETH bridge burn', family: 'bridge', status: 'legacy', icon: 'bridge-burn', logo: 'teth',
    summary: 'Older ETH bridge: burns tETH on Tacit and names the Ethereum address that may collect the ETH, so this transaction is the proof of the redemption.' }),
  E({ name: 'T_BRIDGE_ROTATE', code: 0x62, title: 'tETH transfer', family: 'bridge', status: 'legacy', icon: 'transfer', logo: 'teth',
    summary: 'Older ETH bridge: moves tETH from one Tacit wallet to another in a single signed step by retiring the old note and creating a new one.' }),
  E({ name: 'T_BRIDGE_EXPORT', code: 0x63, title: 'tETH bridge export', family: 'bridge', status: 'legacy', icon: 'bridge-burn', logo: 'teth',
    summary: 'Older ETH bridge marker named in the wallet code; its exact on-chain meaning is not documented in the protocol docs, so the explorer does not interpret it further.' }),
  E({ name: 'T_BRIDGE_IMPORT', code: 0x64, title: 'tETH bridge import', family: 'bridge', status: 'legacy', icon: 'bridge-mint', logo: 'teth',
    summary: 'Older ETH bridge marker named in the wallet code; its exact on-chain meaning is not documented in the protocol docs, so the explorer does not interpret it further.' }),
  E({ name: 'T_BRIDGE_NOTE', title: 'tETH encrypted note', family: 'bridge', status: 'legacy', icon: 'note', logo: 'teth',
    summary: 'Older ETH bridge: an encrypted memo that only the recipient\'s viewing key can read, so everyone else sees an opaque blob.' }),

  // ── Swaps and liquidity ──
  E({ name: 'T_LP_ADD', code: 0x2d, title: 'Add liquidity', family: 'swaps', status: 'current', icon: 'liquidity-add',
    summary: 'Deposits two assets into a pool and receives share tokens back, or starts a brand new pool; the pool\'s reserves are public numbers.' }),
  E({ name: 'T_LP_REMOVE', code: 0x2e, title: 'Remove liquidity', family: 'swaps', status: 'current', icon: 'liquidity-remove',
    summary: 'Burns pool share tokens to withdraw a proportional slice of both assets from the pool.' }),
  E({ name: 'T_SWAP_VAR', code: 0x32, title: 'Swap', family: 'swaps', status: 'current', icon: 'swap',
    summary: 'Trades one asset for another against a pool at the pool\'s current price, with the input amount public and the received notes kept confidential.' }),
  E({ name: 'T_SWAP_ROUTE', code: 0x33, title: 'Routed swap', family: 'swaps', status: 'current', icon: 'route',
    summary: 'Trades through two to four pools in one all-or-nothing transaction to reach an asset that has no direct pool.' }),
  E({ name: 'T_SWAP_BATCH', code: 0x2f, title: 'Batch swap', family: 'swaps', status: 'current', icon: 'batch',
    summary: 'Settles up to sixteen hidden-amount trades at one shared price, proven in one proof; if the proof fails every trade is refunded.' }),
  E({ name: 'T_PROTOCOL_FEE_CLAIM', code: 0x31, title: 'Claim protocol fees', family: 'swaps', status: 'current', icon: 'fee',
    summary: 'Mints the protocol-fee share a pool has accrued to the recipient that pool was configured with.' }),
  E({ name: 'T_PREAUTH_BID', code: 0x5b, title: 'Pre-signed bid', family: 'transfers', status: 'current', icon: 'bid',
    summary: 'A buyer who signed ahead of time offers bitcoin for an exact amount of a token, and any seller can complete the trade without the buyer being online.' }),
  E({ name: 'T_PREAUTH_BID_VAR', code: 0x5c, title: 'Pre-signed partial bid', family: 'transfers', status: 'current', icon: 'bid',
    summary: 'A pre-signed buyer offer that a seller may fill in part, with any unfilled bitcoin refunded to the buyer.' }),

  // ── Farms ──
  E({ name: 'T_FARM_INIT', code: 0x34, title: 'Start farm', family: 'farms', status: 'current', icon: 'farm',
    summary: 'A launcher funds a reward program that pays out to people who keep liquidity shares bonded.' }),
  E({ name: 'T_LP_BOND', code: 0x35, title: 'Bond shares', family: 'farms', status: 'current', icon: 'bond',
    summary: 'Locks pool share tokens into a farm so they start earning its rewards.' }),
  E({ name: 'T_LP_HARVEST', code: 0x3b, title: 'Harvest rewards', family: 'farms', status: 'current', icon: 'harvest',
    summary: 'Collects the rewards a bonded position has earned while leaving the shares bonded.' }),
  E({ name: 'T_LP_UNBOND', code: 0x36, title: 'Unbond shares', family: 'farms', status: 'current', icon: 'unbond',
    summary: 'Takes pool share tokens back out of a farm and stops them earning rewards.' }),
  E({ name: 'T_FARM_REFUND', code: 0x3e, title: 'Refund farm', family: 'farms', status: 'current', icon: 'refund',
    summary: 'The launcher reclaims the reward funds left unspent after the farm ended and its grace period passed.' }),

  // ── Collateral ──
  E({ name: 'T_CBTC_LOCK', code: 0x66, title: 'Lock BTC for cBTC', family: 'collateral', status: 'current', icon: 'lock', logo: 'cbtc',
    summary: 'Locks real bitcoin at an output the owner controls, so a matching amount of cBTC can be minted once the lock is proven; the locked sats are public.' }),
  E({ name: 'T_CBTC_REDEEM', code: 0x67, title: 'Redeem cBTC', family: 'collateral', status: 'current', icon: 'unlock', logo: 'cbtc',
    summary: 'In one transaction, unlocks a cBTC lock and burns exactly that many sats of cBTC, returning the bitcoin to its owner.' }),
  E({ name: 'T_CBTC_TAC_DEPOSIT', title: 'cBTC.tac mint', family: 'collateral', status: 'reserved', icon: 'lock', logo: 'cbtc',
    summary: 'Reserved name for a liquidity-share lien backing cBTC; the current protocol does not use it, and the explorer only records the name.' }),
  E({ name: 'T_CBTC_TAC_FORCE_CLOSE', title: 'cBTC.tac force-close', family: 'collateral', status: 'reserved', icon: 'unlock', logo: 'cbtc',
    summary: 'Reserved name for closing an under-collateralized cBTC.tac position; the current protocol does not use it, and the explorer only records the name.' }),
  E({ name: 'T_CTAC_LIEN_SPLIT', title: 'cBTC.tac lien split', family: 'collateral', status: 'reserved', icon: 'lock', logo: 'cbtc',
    summary: 'Reserved name for splitting a liened share note; the current protocol does not use it, and the explorer only records the name.' }),

  // ── Transfers ──
  E({ name: 'CXFER', code: 0x23, title: 'Confidential transfer', family: 'transfers', status: 'current', icon: 'transfer', aliases: ['T_CXFER'],
    summary: 'Sends a token to one or more recipients with the amounts hidden behind commitments, so only sender and recipients can read them.' }),
  E({ name: 'T_CXFER_BPP', code: 0x22, title: 'Confidential transfer (BP+)', family: 'transfers', status: 'current', icon: 'transfer',
    summary: 'The same hidden-amount transfer as a confidential transfer, using a smaller range proof so it costs less to publish.' }),
  E({ name: 'T_AXFER', code: 0x26, title: 'Atomic trade', family: 'transfers', status: 'current', icon: 'swap',
    summary: 'Swaps a token for a bitcoin payment in one transaction so neither side can be cheated; the bitcoin leg is public, the token amount is hidden.' }),
  E({ name: 'T_AXFER_BPP', code: 0x3c, title: 'Atomic trade (BP+)', family: 'transfers', status: 'current', icon: 'swap',
    summary: 'The same token-for-bitcoin atomic trade, using the smaller range proof.' }),
  E({ name: 'T_AXFER_VAR', code: 0x37, title: 'Atomic trade, buyer\'s amount', family: 'transfers', status: 'legacy', icon: 'swap',
    summary: 'An atomic token-for-bitcoin trade where the buyer picks how much to take; superseded by the smaller-proof variant.' }),
  E({ name: 'T_AXFER_VAR_BPP', code: 0x3d, title: 'Atomic trade, buyer\'s amount (BP+)', family: 'transfers', status: 'legacy', icon: 'swap',
    summary: 'The buyer-chosen-amount atomic trade with the smaller range proof; the explorer still decodes it but treats it as an older form.' }),

  // ── Issuance ──
  E({ name: 'CETCH', code: 0x21, title: 'Create token', family: 'issuance', status: 'current', icon: 'etch', aliases: ['T_CETCH', 'cetch'],
    summary: 'Creates a new token whose supply is hidden, and says whether the creator can mint more later.' }),
  E({ name: 'T_PETCH', code: 0x27, title: 'Fair-launch token', family: 'issuance', status: 'current', icon: 'etch', aliases: ['t_petch'],
    summary: 'Declares a token anyone can mint from in fixed-size portions during an open window.' }),
  E({ name: 'T_PMINT', code: 0x28, title: 'Public mint', family: 'issuance', status: 'current', icon: 'mint',
    summary: 'Claims one fixed-size portion of a fair-launch token; the amount is public.' }),
  E({ name: 'T_MINT', code: 0x24, title: 'Issuer mint', family: 'issuance', status: 'current', icon: 'mint',
    summary: 'The token\'s creator adds new supply to a token that allows it; the new amount stays confidential.' }),
  E({ name: 'T_BURN', code: 0x25, title: 'Burn', family: 'issuance', status: 'current', icon: 'burn',
    summary: 'Permanently destroys some of a token\'s supply, with the burned amount public.' }),

  // ── Legacy ──
  E({ name: 'T_DEPOSIT', code: 0x29, title: 'Mixer deposit', family: 'legacy', status: 'legacy', icon: 'mixer',
    summary: 'Older privacy mixer: locks a fixed-size note into a per-token pool so it can later be withdrawn without a visible link.' }),
  E({ name: 'T_WITHDRAW', code: 0x2a, title: 'Mixer withdrawal', family: 'legacy', status: 'legacy', icon: 'mixer',
    summary: 'Older privacy mixer: creates a note from a pool, with a proof that a deposit exists but not which one.' }),
  E({ name: 'T_DROP', code: 0x2b, title: 'Claim pool', family: 'legacy', status: 'legacy', icon: 'drop',
    summary: 'Older airdrop tool: sets aside existing supply that eligible people can claim; current distributions use Ethereum instead.' }),
  E({ name: 'T_DCLAIM', code: 0x2c, title: 'Claim from pool', family: 'legacy', status: 'legacy', icon: 'claim',
    summary: 'Older airdrop tool: one person claims their share from a claim pool.' }),
  E({ name: 'T_DROP_RECLAIM', title: 'Reclaim unclaimed drop', family: 'legacy', status: 'legacy', icon: 'drop',
    summary: 'Named in the wallet as recovering the unclaimed remainder of a claim pool; the protocol docs do not list it as a separate operation, so treat it as a claim-pool action.' }),
  E({ name: 'T_WRAPPER_ATTEST', code: 0x38, title: 'Wrapper attestation', family: 'legacy', status: 'legacy', icon: 'attest',
    summary: 'Older record in which an issuer signs a statement about the reserves and supply behind a wrapped asset.' }),
  E({ name: 'T_INTENT_ATTEST', code: 0x30, title: 'Intent attestation', family: 'legacy', status: 'reserved', icon: 'attest',
    summary: 'Reserved name without a validator in the protocol; the explorer only records the name.' }),
  E({ name: 'T_RANGE_ATTEST', title: 'Range attestation', family: 'legacy', status: 'reserved', icon: 'attest',
    summary: 'Named only in a code comment; there is no documented operation behind it, so the explorer does not interpret it.' }),
  E({ name: 'T_SLOT_MINT', code: 0x43, title: 'cBTC.zk slot mint', family: 'legacy', status: 'legacy', icon: 'slot', logo: 'cbtc',
    summary: 'Older self-custody scheme: locks bitcoin in a slot and mints a wrapped note for it.' }),
  E({ name: 'T_SLOT_BURN', code: 0x44, title: 'cBTC.zk slot redeem', family: 'legacy', status: 'legacy', icon: 'slot', logo: 'cbtc',
    summary: 'Older self-custody scheme: burns the wrapped note and releases the bitcoin held in the slot.' }),
  E({ name: 'T_SLOT_ROTATE', code: 0x45, title: 'cBTC.zk slot transfer', family: 'legacy', status: 'legacy', icon: 'slot', logo: 'cbtc',
    summary: 'Older self-custody scheme: hands a slot to a new owner without changing the total supply.' }),
  E({ name: 'T_SLOT_SPLIT', code: 0x46, title: 'cBTC.zk slot split', family: 'legacy', status: 'legacy', icon: 'slot', logo: 'cbtc',
    summary: 'Older self-custody scheme: splits one slot into several smaller ones in one step.' }),
  E({ name: 'T_SLOT_MERGE', code: 0x47, title: 'cBTC.zk slot merge', family: 'legacy', status: 'legacy', icon: 'slot', logo: 'cbtc',
    summary: 'Older self-custody scheme: merges several slots into one in one step.' }),
  E({ name: 'T_SLOT_NOTE', code: 0x48, title: 'Slot note', family: 'legacy', status: 'reserved', icon: 'slot',
    summary: 'Reserved in the protocol and never shipped; the explorer only records the name.' }),
  E({ name: 'T_SLOT_FRACTIONALIZE', code: 0x4d, title: 'Slot fractionalize', family: 'legacy', status: 'reserved', icon: 'slot',
    summary: 'Reserved in the protocol and not shipped on mainnet; the explorer only records the name.' }),
  E({ name: 'T_SLOT_RECONSOLIDATE', code: 0x4e, title: 'Slot reconsolidate', family: 'legacy', status: 'reserved', icon: 'slot',
    summary: 'Reserved in the protocol and not shipped on mainnet; the explorer only records the name.' }),
  E({ name: 'UNKNOWN', title: 'Unrecognized envelope', family: 'legacy', status: 'reserved', icon: 'unknown',
    summary: 'Data that looks like a Tacit envelope but is malformed or uses an operation this explorer does not know, so nothing is claimed about it.' }),
];

const BY_NAME = new Map<string, OpEntry>();
for (const e of OP_CATALOG) {
  for (const n of [e.name, ...(e.aliases ?? [])]) {
    BY_NAME.set(n, e);
    BY_NAME.set(n.toUpperCase(), e);
  }
}

/** Look up an operation by its name or alias (case-insensitive). */
export function opInfo(name: string | null | undefined): OpEntry | undefined {
  if (!name) return undefined;
  return BY_NAME.get(name) ?? BY_NAME.get(name.toUpperCase());
}

/** The one-sentence description, or empty for names the catalog does not know. */
export function opSummary(name: string | null | undefined): string {
  return opInfo(name)?.summary ?? '';
}

export function opTitle(name: string | null | undefined): string {
  return opInfo(name)?.title ?? name ?? '';
}

/** Tooltip text: "Title. Sentence." */
export function opTooltip(name: string | null | undefined): string {
  const e = opInfo(name);
  return e ? `${e.title}. ${e.summary}` : '';
}

export function opsByFamily(): { family: (typeof OP_FAMILIES)[number]; ops: OpEntry[] }[] {
  return OP_FAMILIES.map((family) => ({ family, ops: OP_CATALOG.filter((o) => o.family === family.key) }));
}

type Fields = Record<string, unknown> | null | undefined;
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * A short "what this did" story for bridge and shielded-pool transactions, built only from the decoded
 * public fields the explorer already stores. Returns null for other operations.
 */
export function opStory(name: string | null | undefined, f: Fields): { headline: string; detail: string } | null {
  const d = (f ?? {}) as Record<string, any>;
  switch (name) {
    case 'T_BTC_SHIELD': {
      const nIn = num(d.inputCount);
      const nOut = Array.isArray(d.notes) ? d.notes.length : num(d.outputCount);
      return {
        headline: 'Moved tokens into the Bitcoin shielded pool',
        detail: `${nIn ? plural(nIn, 'ordinary note was', 'ordinary notes were') : 'Ordinary notes were'} turned into ${nOut ? plural(nOut, 'hidden pool note', 'hidden pool notes') : 'hidden pool notes'}. The asset is public; the amount and who owns the new notes are not.`,
      };
    }
    case 'T_BTC_SPEND': {
      const nIn = num(d.inputCount);
      const nOut = Array.isArray(d.notes) ? d.notes.length : 0;
      const exit = d.exit && typeof d.exit === 'object';
      const want = d.want && typeof d.want === 'object';
      const parts: string[] = [];
      if (nOut) parts.push(`created ${plural(nOut, 'new hidden note', 'new hidden notes')}`);
      if (exit) parts.push(`took part of the value out as an ordinary Tacit note at output ${(d.exit as any).vout ?? '?'}`);
      let detail = `Spent ${nIn ? plural(nIn, 'hidden note', 'hidden notes') : 'hidden notes'} and ${parts.join(' and ') || 'recorded the spend'}. Which notes were spent and the amounts are not visible.`;
      if (want) detail += ` It also requires a bitcoin payment of ${(d.want as any).valueSats ?? '?'} sats at output ${(d.want as any).vout ?? '?'}.`;
      return { headline: exit ? (nOut ? 'Private spend with a partial exit' : 'Exited the shielded pool') : 'Private payment inside the shielded pool', detail };
    }
    case 'T_BTC_AGG':
      return {
        headline: 'Combined proof for several pool spends',
        detail: `One aggregate proof${num(d.count) ? ` covering ${plural(num(d.count)!, 'spend', 'spends')}` : ''} in this transaction. This is an unverified extension, so the explorer only shows what it decoded.`,
      };
    case 'T_POOL_BRIDGE_BURN':
      return {
        headline: 'Burned a note to bridge it to an Ethereum-side pool',
        detail: 'The note is destroyed on Bitcoin. Once this burn is 24 blocks deep and proven, the targeted pool mints a fresh note of the same value, once. The amount is not published.',
      };
    case 'T_CROSSOUT_MINT':
      return {
        headline: 'Minted a note on Bitcoin from an Ethereum-side cross-out',
        detail: 'A note burned in an Ethereum-side pool is re-created here. It counts only if the pool recorded that cross-out and only once; the amount is not published.',
      };
    default:
      return null;
  }
}

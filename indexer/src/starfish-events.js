// Sources: Tacit dapp/starfish/tracker-config.js and contracts/starfish/src.
// Only public accounting fields are retained. In particular, never persist a
// Published memo, a forced payload, call data, a nullifier, or an owner opening.
import { decodeEventLog, decodeFunctionData, keccak256, parseAbi, toEventSelector } from "viem";
import { asNumber, word } from "./vendor/starfish.js";

export const satellites = {
  alpha: {
    seats: "0x000000000001d9435df37952cec1fa0745303698",
    boxes: "0x000000000000405778dce503380cfc52cd3b4116",
  },
  beta: {
    seats: "0x000000000001c30175a9c8d3f72cd1b756fcd312",
    boxes: "0x0000000000004a589ba6e2eda4b4f4909bba600c",
    calls: "0x000000000001d6c63b3b5a3013ab50215c407afb",
  },
};

// Published is already available in the landing receipt and is large. Don't
// download it again in eth_getLogs.
const abi = {
  chain: parseAbi([
    "event Deposited(bytes32 indexed asset, uint256 shares, uint256 amount, bytes32 body, address refund, address indexed from)",
    "event Landed(uint256 indexed height, bytes32 state, bytes32 noteRoot, address indexed by, bytes32 words)",
    "event Skipped(uint256 indexed height, uint256 from, uint256 count)",
    "event Withdrawn(bytes32 indexed asset, address indexed to, uint256 amount)",
    "event Reclaimed(bytes32 indexed asset, address indexed to, uint256 amount)",
    "event Forced(uint256 indexed index, address indexed by, bytes payload)",
    "event ForcedPaid(uint256 indexed height, address indexed to, uint256 amount)",
    "event ForcedRefunded(uint256 indexed index, address indexed to, uint256 amount)",
    "event DropScheduled(uint8 indexed index, uint256 when)",
    "event DropCancelled(uint8 indexed index)",
    "event VerifierDropped(uint8 indexed index, address verifier)",
    "event Retired(address indexed successor)",
    "event TacSwitched(address indexed token, uint256 supply)",
    "event CapsSet(bytes32 caps, uint256 from)",
    "event Migrated(uint256 indexed height, address indexed to, bytes32 indexed asset, uint256 value)",
    "event ExodusBegun(uint256 indexed height, bytes32 noteRoot, bytes32 nfRoot)",
    "event Committed(bytes32 indexed commitment)",
    "event Bound(bytes32 indexed owner, address indexed to, uint256 committedAt)",
    "event Exited(bytes32 indexed owner, bytes32 indexed nullifier, bytes32 indexed asset, uint256 units, uint256 amount)",
  ]),
  seats: parseAbi([
    "event Joined(address indexed who, uint256 seat, uint256 epoch)",
    "event Left(address indexed who, uint256 seat, address moved, uint256 epoch, uint256 until)",
    "event Claimed(address indexed who, uint256 amount)",
    "event HouseRetired(uint256 epoch)",
    "event HouseProposed(address indexed house, address indexed next)",
    "event HouseChanged(address indexed from, address indexed to)",
    "event Endpoint(address indexed who, string url)",
  ]),
  boxes: parseAbi([
    "event Revoked(address indexed owner, bytes32 indexed digest)",
    "event BoxCompleted(address indexed box, bytes32 indexed digest, address tipTo, uint256 tip)",
    "event BoxReclaimed(address indexed box, bytes32 indexed digest, address indexed token, address to, uint256 amount)",
  ]),
  calls: parseAbi([
    "event Executed(address indexed escrow, address indexed keeper, uint256 bounty)",
    "event Refunded(address indexed escrow, address indexed token, address indexed to, uint256 amount)",
    "event Announced(address indexed escrow, (bytes32 asset,uint256 amount,uint256 bounty,(address target,uint256 value,address token,uint256 amount,bool push,bytes data)[] calls,address[] outTokens,uint256[] minOuts,address to,address refund,uint64 deadline,uint256 nonce,address canceller) intent)",
  ]),
};
const reclaim = parseAbi([
  "function reclaim(bytes32 asset,uint256 shares,uint256 amount,bytes32 body,address refund)",
]);
export const eventTopics = Object.values(abi).flatMap((events) => events.map(toEventSelector));

function depositKey(asset, shares, body, amount, refund) {
  return keccak256(asset + word(shares) + body.slice(2) + word(amount) + word(refund));
}

async function reclaimKey(request, log, args) {
  const tx = await request("eth_getTransactionByHash", [log.transactionHash]);
  if (tx?.to?.toLowerCase() !== log.address.toLowerCase()) return null;
  // A relayed reclaim does not expose a unique key. Never guess from amount or destination.
  let decoded;
  try {
    decoded = decodeFunctionData({ abi: reclaim, data: tx.input });
  } catch {
    return null;
  }
  const [asset, shares, amount, body, refund] = decoded.args;
  return asset === args.asset && amount === args.amount && refund === args.to
    ? depositKey(asset, shares, body, amount, refund)
    : null;
}

export function publicationFields(published) {
  const { lists, height, outs } = published;
  const deposits = lists.refunds.map((r, i) => {
    const d = lists.deposits.slice(i * 256, (i + 1) * 256);
    const asset = "0x" + d.slice(0, 64);
    return {
      depositKey: keccak256("0x" + d + r),
      asset,
      assetId: BigInt(asset).toString(),
      refund: "0x" + r.slice(-40),
      shares: BigInt("0x" + d.slice(64, 128)).toString(),
      amount: BigInt("0x" + d.slice(192)).toString(),
    };
  });
  const exits = outs.map((o) => ({
    asset: "0x" + word(o.asset + 1),
    assetId: String(o.asset + 1),
    amount: String(o.amount),
    to: o.to,
  }));
  return { height: String(height), deposits, exits };
}

export function eventRecord(address, log, time, eventName, args) {
  return {
    deployment: address,
    ethBlock: asNumber(BigInt(log.blockNumber)),
    blockHash: log.blockHash,
    txHash: log.transactionHash,
    logIndex: asNumber(BigInt(log.logIndex)),
    contract: log.address.toLowerCase(),
    blockTime: time,
    eventName,
    args,
  };
}

export async function publicEvent(request, deployment, log, time) {
  const contract = log.address.toLowerCase();
  const source =
    contract === deployment.address
      ? "chain"
      : Object.keys(deployment.satellites ?? {}).find((k) => deployment.satellites[k] === contract);
  if (!source) throw new Error("Unexpected Starfish emitter");
  const { eventName, args } = decodeEventLog({
    abi: abi[source],
    topics: log.topics,
    data: log.data,
    strict: true,
  });
  if (eventName === "Deposited")
    args.depositKey = depositKey(args.asset, args.shares, args.body, args.amount, args.refund);
  if (eventName === "Reclaimed") args.depositKey = await reclaimKey(request, log, args);
  if (eventName === "Announced") {
    const { asset, amount, bounty, deadline, calls } = args.intent;
    Object.assign(args, { asset, amount, bounty, deadline, callCount: calls.length });
  }
  if (args.asset) args.assetId = BigInt(args.asset).toString();
  const safe = {};
  for (const [key, value] of Object.entries(args)) {
    if (["body", "payload", "url", "intent", "nullifier", "commitment"].includes(key)) continue;
    if (key === "owner" && source === "chain") continue;
    if (value != null) safe[key] = String(value).toLowerCase();
  }
  return eventRecord(deployment.address, log, time, eventName, safe);
}

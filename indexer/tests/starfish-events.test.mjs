import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeAbiParameters, encodeFunctionData, parseAbi, parseAbiParameters, toEventSelector } from "viem";
import { publicEvent, publicationFields, satellites, eventTopics } from "../src/starfish-events.js";
import { word } from "../src/vendor/starfish.js";
import { deployments } from "../src/starfish-scan.js";

const address = "0x" + "ab".repeat(20);
const token = "0x" + word(3);
const body = "0x" + word(123456);
const shares = 2n ** 61n;
const amount = shares + 2n;
const refund = "0x" + "ef".repeat(20);
const event = (signature, topics, params, values, contract = deployments.beta.address) => ({
  address: contract,
  topics: [toEventSelector(signature), ...topics],
  data: encodeAbiParameters(parseAbiParameters(params), values),
  blockNumber: "0x100",
  transactionHash: "0x" + word(1),
  blockHash: "0x" + word(2),
  logIndex: "0x3",
});
const noop = () => assert.fail("unexpected RPC read");
const addressTopic = (a) => "0x" + word(a);
test("deposit, direct reclaim and published records share one exact key without storing the body", async () => {
  const log = event(
    "Deposited(bytes32,uint256,uint256,bytes32,address,address)",
    [token, addressTopic(address)],
    "uint256,uint256,bytes32,address",
    [shares, amount, body, refund],
  );
  const deposit = await publicEvent(noop, deployments.beta, log, 100);
  assert.equal(deposit.args.amount, String(amount));
  assert.equal(deposit.args.shares, String(shares));
  assert.equal(deposit.args.assetId, "3");
  assert.equal(deposit.args.body, undefined);
  const published = publicationFields({
    height: 4,
    lists: { deposits: word(3) + word(shares) + body.slice(2) + word(amount), refunds: [word(refund)] },
    outs: [{ asset: 2, to: address, amount }],
  });
  assert.equal(published.deposits[0].depositKey, deposit.args.depositKey);
  assert.equal(published.deposits[0].refund, refund);
  assert.equal(published.exits[0].asset, token);
  const reclaimed = event("Reclaimed(bytes32,address,uint256)", [token, addressTopic(refund)], "uint256", [
    amount,
  ]);
  const input = encodeFunctionData({
    abi: parseAbi(["function reclaim(bytes32,uint256,uint256,bytes32,address)"]),
    functionName: "reclaim",
    args: [token, shares, amount, body, refund],
  });
  const direct = async () => ({ to: deployments.beta.address, input });
  assert.equal(
    (await publicEvent(direct, deployments.beta, reclaimed, 150)).args.depositKey,
    deposit.args.depositKey,
  );
  assert.equal(
    (await publicEvent(async () => ({ to: address, input }), deployments.beta, reclaimed, 150)).args
      .depositKey,
    undefined,
  );
});

test("contract scoping and redaction for seat, box, forced and exodus events", async () => {
  assert.equal(new Set(eventTopics).size, 32);
  const joined = event(
    "Joined(address,uint256,uint256)",
    [addressTopic(address)],
    "uint256,uint256",
    [4n, 7n],
    satellites.alpha.seats,
  );
  assert.equal((await publicEvent(noop, deployments.alpha, joined, 100)).args.epoch, "7");
  await assert.rejects(publicEvent(noop, deployments.beta, joined, 100), /emitter/);
  const completed = event(
    "BoxCompleted(address,bytes32,address,uint256)",
    [addressTopic(address), body],
    "address,uint256",
    [refund, 55n],
    satellites.beta.boxes,
  );
  assert.equal((await publicEvent(noop, deployments.beta, completed, 100)).args.tip, "55");
  const forced = event("Forced(uint256,address,bytes)", [token, addressTopic(address)], "bytes", [body]);
  assert.deepEqual((await publicEvent(noop, deployments.beta, forced, 100)).args, {
    index: "3",
    by: address,
  });
  const exited = event(
    "Exited(bytes32,bytes32,bytes32,uint256,uint256)",
    [body, body, token],
    "uint256,uint256",
    [3n, amount],
  );
  assert.deepEqual((await publicEvent(noop, deployments.beta, exited, 100)).args, {
    asset: token,
    assetId: "3",
    units: "3",
    amount: String(amount),
  });
});

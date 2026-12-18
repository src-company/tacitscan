import { test } from "node:test";
import assert from "node:assert/strict";
import { starfishRpc } from "../src/starfish-rpc.ts";

test("the Starfish reader batches calls and sticks with an available fallback", async (t) => {
  const hosts = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const host = new URL(url).hostname;
    hosts.push(host);
    if (host === "offline.invalid") return new Response("unavailable", { status: 503 });
    const calls = JSON.parse(init.body);
    return Response.json(calls.map(({ id, method }) => ({ id, jsonrpc: "2.0", result: method })).reverse());
  });
  const rpc = starfishRpc("https://offline.invalid,https://online.invalid");
  assert.deepEqual(await Promise.all([rpc("eth_chainId"), rpc("eth_blockNumber")]), [
    "eth_chainId",
    "eth_blockNumber",
  ]);
  assert.equal(await rpc("eth_getLogs"), "eth_getLogs");
  assert.deepEqual(hosts, ["offline.invalid", "online.invalid", "online.invalid"]);
});

test("provider errors exclude endpoint credentials", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("unavailable", { status: 503 }));
  await assert.rejects(starfishRpc("https://offline.invalid/private-endpoint")("eth_chainId"), {
    message: "eth_chainId: no Ethereum provider returned a result",
  });
});

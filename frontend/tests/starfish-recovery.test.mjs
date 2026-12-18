import test from "node:test";
import assert from "node:assert/strict";
import { overviewReader } from "../src/lib/starfish-recovery.ts";

const offline = async () => { throw new Error("offline"); };

test("failed reads only reuse the same deployment's first page", async () => {
  const read = overviewReader();
  await read("beta", true, async () => 42);
  await read("beta", false, async () => 22);
  assert.deepEqual(await read("beta", true, offline), { data: 42, failed: true });
  assert.deepEqual(await read("alpha", true, offline), { data: null, failed: true });
  assert.deepEqual(await read("beta", false, offline), { data: null, failed: true });
  assert.deepEqual(await read("beta", true, async () => 43), { data: 43, failed: false });
  assert.equal((await read("beta", true, offline)).data, 43);
});

test("timeouts preserve data, while a confirmed empty index clears it", async () => {
  const read = overviewReader(10);
  await read("alpha", true, async () => 12);
  assert.deepEqual(await read("alpha", true, () => new Promise(() => {})), { data: 12, failed: true });
  assert.deepEqual(await read("alpha", true, async () => null), { data: null, failed: false });
  assert.equal((await read("alpha", true, offline)).data, null);
});

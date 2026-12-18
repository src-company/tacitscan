import test from "node:test";
import assert from "node:assert/strict";
import { marks, readUsd } from "../src/starfish-usd.js";
import { word } from "../src/vendor/starfish.js";
const answer = (...values) => ({ ok: true, data: "0x" + values.map(word).join("") });

test("marks derive TAC and wstETH only from a fresh ETH feed", () => {
  const time = 1700000000;
  const quotes = [
    answer(1, 1500e8, 0, time),
    answer(1, 99900000, 0, time),
    answer(50n * 10n ** 18n),
    answer(125n * 10n ** 16n),
  ];
  assert.deepEqual(marks(quotes, time).prices, { ETH: 1500, DAI: 0.999, TAC: 0.6, wstETH: 1875 });
  assert.deepEqual(marks(quotes, time + 7 * 3600).prices, { DAI: 0.999 });
  assert.equal(marks(quotes, time - 1), null);
  assert.equal(marks(quotes, time + 27 * 3600), null);
});
test("unavailable archive reads never invent historical valuations", async () => {
  assert.equal(
    await readUsd(
      async () => {
        throw new Error("unavailable");
      },
      123,
      1,
    ),
    null,
  );
});

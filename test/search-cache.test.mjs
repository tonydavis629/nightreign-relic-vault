import assert from "node:assert/strict";
import { test } from "node:test";
import { cachedSearch, searchKey } from "../public/js/search-cache.js";

test("a search is remembered by its whole input", async () => {
  let runs = 0;
  const search = async (input) => { runs++; return { combinations: [{ vessel: 0, idx6: [input.n, -1, -1, -1, -1, -1], points: 1 }], checked: 5, ms: 40 }; };
  const first = await cachedSearch({ n: 1, relics: [1, 2] }, search);
  const again = await cachedSearch({ n: 1, relics: [1, 2] }, search);
  assert.equal(runs, 1);
  assert.equal(again.cached, true);
  assert.deepEqual(again.combinations, first.combinations);
  assert.equal(again.ms, 40, "the time it took when it was searched");
  await cachedSearch({ n: 1, relics: [1, 2, 3] }, search);
  assert.equal(runs, 2, "a different input searches again");
  assert.notEqual(searchKey({ a: 1 }), searchKey({ a: 2 }));
});

test("a failed search isn't remembered", async () => {
  let runs = 0;
  const broken = async () => { runs++; return { combinations: [], checked: 0, ms: 1, workerError: "worker died" }; };
  await cachedSearch({ broken: 1 }, broken);
  await cachedSearch({ broken: 1 }, broken);
  assert.equal(runs, 2);
});

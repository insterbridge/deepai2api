import assert from "node:assert/strict";
import test from "node:test";

import { modelAccessLabel } from "../src/model-format.mjs";

test("unmetered models are labeled by their zero Theos price", () => {
  assert.equal(modelAccessLabel({ premier: false, theosPerRequest: "0" }), "Unmetered (0 Theos)");
});

test("frontier models show their typical Theos cost", () => {
  assert.equal(
    modelAccessLabel({ premier: true, theosPerRequest: "10" }),
    "Frontier (~10 Theos/req)",
  );
  assert.equal(modelAccessLabel({ premier: true }), "Frontier");
});

test("a premier flag without pricing is not called Pro", () => {
  assert.match(modelAccessLabel({ premier: true }), /^Frontier$/);
  assert.doesNotMatch(modelAccessLabel({ premier: true, theosPerRequest: "0" }), /Pro/);
});

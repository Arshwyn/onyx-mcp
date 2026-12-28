import test from "node:test";
import assert from "node:assert/strict";
import { SETTINGS_COLUMNS, buildSettingsRow } from "../user-settings.js";

test("the signed-in user id wins over a supplied one", () => {
  const result = buildSettingsRow("me", { user_id: "other", weight_unit: "kg" });
  assert.deepEqual(result, { ok: true, row: { user_id: "me", weight_unit: "kg" }, ignored: ["user_id"] });
});

test("every known column is kept and other keys are ignored", () => {
  const all = Object.fromEntries(SETTINGS_COLUMNS.map((c) => [c, null]));
  const result = buildSettingsRow("me", { ...all, id: 1, created_at: "x", constructor: 1 });
  assert.deepEqual(result.row, { user_id: "me", ...all });
  assert.deepEqual(result.ignored, ["id", "created_at", "constructor"]);
});

test("settings must be an object with at least one known column", () => {
  for (const settings of [undefined, null, "kg", 1, [], {}, { user_id: "other" }]) {
    assert.equal(buildSettingsRow("me", settings).ok, false, JSON.stringify(settings));
  }
});

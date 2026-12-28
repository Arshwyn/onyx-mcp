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

test("values that match the input schema are accepted", () => {
  const settings = {
    weight_unit: "lbs", measure_unit: "cm", distance_unit: "km", timer_increments: [30, 60, 90],
    show_timer: true, show_confetti: false, show_body_weight: true, show_measurements: false,
    progression_enabled: true, progression_step: 2.5, default_bar_weight: 45, name: "a".repeat(100),
    mechanic_rep_defaults: { compound: { sets: 3, repMin: 5, repMax: 8 }, isolation: { sets: 3, repMin: 10, repMax: 15 } },
  };
  assert.deepEqual(buildSettingsRow("me", settings).row, { user_id: "me", ...settings });
});

test("values that do not match the input schema are rejected and named", () => {
  const bad = {
    weight_unit: ["stone", 1],
    measure_unit: ["mm"],
    distance_unit: ["yd", true],
    timer_increments: ["30", [30, "60"], [null], [Infinity], Array(21).fill(30), {}],
    show_timer: ["true", 1],
    show_confetti: ["no"],
    show_body_weight: [0],
    show_measurements: [{}],
    progression_enabled: ["false"],
    progression_step: ["5", NaN, Infinity],
    default_bar_weight: ["45", true],
    name: [5, {}, "a".repeat(101)],
    mechanic_rep_defaults: ["x", [], 3, { compound: "x".repeat(4096) }],
  };
  assert.deepEqual(Object.keys(bad), SETTINGS_COLUMNS);
  for (const [key, values] of Object.entries(bad)) {
    for (const value of values) {
      const result = buildSettingsRow("me", { show_timer: true, [key]: value });
      assert.equal(result.ok, false, `${key} ${String(value).slice(0, 20)}`);
      assert.match(result.error, new RegExp(`^${key} must be `));
    }
  }
});

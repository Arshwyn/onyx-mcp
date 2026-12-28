// Row-building for user settings updates. Kept free of server and Supabase
// imports so it can be unit-tested in isolation.

// Matches the properties of the update_user_settings input schema.
export const SETTINGS_COLUMNS = [
  "weight_unit",
  "measure_unit",
  "distance_unit",
  "timer_increments",
  "show_timer",
  "show_confetti",
  "show_body_weight",
  "show_measurements",
  "progression_enabled",
  "progression_step",
  "default_bar_weight",
  "name",
  "mechanic_rep_defaults",
];

const MAX_TIMER_INCREMENTS = 20;
const MAX_NAME_LENGTH = 100;
const MAX_REP_DEFAULTS_BYTES = 4096;

const oneOf = (...values) => [(v) => values.includes(v), `one of ${values.join(", ")}`];
const bool = [(v) => typeof v === "boolean", "true or false"];
const number = [(v) => Number.isFinite(v), "a number"];

// Per column: [check, description of what is accepted]. null is not checked
// here; the database decides whether a column may be empty.
const CHECKS = {
  weight_unit: oneOf("lbs", "kg"),
  measure_unit: oneOf("in", "cm"),
  distance_unit: oneOf("mi", "km"),
  timer_increments: [
    (v) => Array.isArray(v) && v.length <= MAX_TIMER_INCREMENTS && v.every(Number.isFinite),
    `an array of at most ${MAX_TIMER_INCREMENTS} numbers`,
  ],
  show_timer: bool,
  show_confetti: bool,
  show_body_weight: bool,
  show_measurements: bool,
  progression_enabled: bool,
  progression_step: number,
  default_bar_weight: number,
  name: [(v) => typeof v === "string" && v.length <= MAX_NAME_LENGTH, `text of at most ${MAX_NAME_LENGTH} characters`],
  mechanic_rep_defaults: [
    (v) => typeof v === "object" && !Array.isArray(v) && Buffer.byteLength(JSON.stringify(v)) <= MAX_REP_DEFAULTS_BYTES,
    `an object of at most ${MAX_REP_DEFAULTS_BYTES} bytes`,
  ],
};

// Returns { ok: true, row, ignored } or { ok: false, error }. The row holds only
// known columns, and user_id is always the signed-in user.
export function buildSettingsRow(userId, settings) {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    return { ok: false, error: "settings must be an object." };
  }
  const row = {};
  const ignored = [];
  for (const [key, value] of Object.entries(settings)) {
    if (!SETTINGS_COLUMNS.includes(key)) {
      ignored.push(key);
      continue;
    }
    const [accepts, expected] = CHECKS[key];
    if (value !== null && !accepts(value)) return { ok: false, error: `${key} must be ${expected}.` };
    row[key] = value;
  }
  if (Object.keys(row).length === 0) {
    return { ok: false, error: `No recognised settings to update. Accepted fields: ${SETTINGS_COLUMNS.join(", ")}.` };
  }
  return { ok: true, row: { user_id: userId, ...row }, ignored };
}

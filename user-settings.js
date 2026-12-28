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

// Returns { ok: true, row, ignored } or { ok: false, error }. The row holds only
// known columns, and user_id is always the signed-in user.
export function buildSettingsRow(userId, settings) {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    return { ok: false, error: "settings must be an object." };
  }
  const row = {};
  const ignored = [];
  for (const [key, value] of Object.entries(settings)) {
    if (SETTINGS_COLUMNS.includes(key)) row[key] = value;
    else ignored.push(key);
  }
  if (Object.keys(row).length === 0) {
    return { ok: false, error: `No recognised settings to update. Accepted fields: ${SETTINGS_COLUMNS.join(", ")}.` };
  }
  return { ok: true, row: { user_id: userId, ...row }, ignored };
}

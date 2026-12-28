// Pure helpers for get_exercises filtering and merged custom id resolution.
// No I/O here (lookups are passed in) so everything is unit-testable with fakes.

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;

const OUTPUT_FIELDS = ["id", "name", "category", "mechanic", "library_id", "muscle_group", "equipment", "aliases", "user_id"];

const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

const isEmpty = (v) => v == null || v === "" || (Array.isArray(v) && v.length === 0);

function aliasList(e) {
  const a = e.aliases;
  if (Array.isArray(a)) return a.map(String);
  if (typeof a === "string" && a.trim()) return a.split(",");
  return [];
}

export function validateLimit(limit) {
  if (limit === undefined || limit === null) return { ok: true, limit: DEFAULT_LIMIT };
  if (!Number.isInteger(limit) || limit < 1) {
    return { ok: false, error: `limit must be a positive integer (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT})` };
  }
  return { ok: true, limit: Math.min(limit, MAX_LIMIT) };
}

// Library rows: one per library_id, first row wins.
export function dedupeByLibraryId(globalRows) {
  const seen = new Set();
  return globalRows.filter((row) => {
    if (!row.library_id) return true;
    if (seen.has(row.library_id)) return false;
    seen.add(row.library_id);
    return true;
  });
}

// Lower is better; null means no match.
function queryRank(e, q, words) {
  const name = norm(e.name);
  if (name === q) return 0;
  if (name.startsWith(q)) return 1;
  const nameWords = name.split(" ");
  if (words.every((w) => nameWords.some((nw) => nw.startsWith(w)))) return 2;
  if (words.every((w) => name.includes(w))) return 3;
  const aliases = aliasList(e).map(norm);
  const haystack = [name, ...aliases].join(" ");
  if (words.every((w) => haystack.includes(w))) return 4;
  return null;
}

export function listExercises(globalRows, customRows, args = {}) {
  const lim = validateLimit(args.limit);
  if (!lim.ok) return lim;

  const library = dedupeByLibraryId(globalRows || []);
  const custom = (customRows || [])
    .filter((e) => isEmpty(e.library_id))
    .map((e) => ({ ...e, id: String(e.id) }));
  let rows = [...library, ...custom];

  const group = norm(args.muscle_group);
  if (group) rows = rows.filter((e) => norm(e.muscle_group ?? e.category) === group);
  const equip = norm(args.equipment);
  if (equip) rows = rows.filter((e) => norm(e.equipment) === equip);

  const q = norm(args.query);
  let ranked;
  if (q) {
    const words = q.split(" ");
    ranked = rows
      .map((e) => ({ e, r: queryRank(e, q, words) }))
      .filter((x) => x.r !== null)
      .sort((a, b) => a.r - b.r || String(a.e.name).localeCompare(String(b.e.name)));
  } else {
    ranked = rows
      .map((e) => ({ e }))
      .sort((a, b) => String(a.e.name).localeCompare(String(b.e.name)));
  }

  const exercises = ranked.slice(0, lim.limit).map(({ e }) => {
    const o = {};
    for (const f of OUTPUT_FIELDS) if (!isEmpty(e[f])) o[f] = e[f];
    return o;
  });
  return { ok: true, total: ranked.length, returned: exercises.length, limit: lim.limit, exercises };
}

// customRow: the user's own custom_exercises row (or null/undefined).
// Returns the id to insert and whether it was remapped.
export function resolveExerciseId(exerciseId, customRow, globalRows) {
  const id = String(exerciseId);
  if (!customRow || isEmpty(customRow.library_id)) return { id, remapped: false };
  const pick = (globalRows || []).find((g) => g.library_id === customRow.library_id);
  if (!pick) return { id, remapped: false };
  return { id: String(pick.id), remapped: true };
}

// Decides which id to log. An id found in the exercise library is kept, the
// user's own custom id is kept or remapped if merged, and any other id is
// flagged `unknown`. Lookups resolve to a row, rows or null and throw on
// failure; failures are left to the caller so nothing is written.
export async function resolveLogExerciseId(exerciseId, { findGlobal, findCustom, findByLibraryId }) {
  const id = String(exerciseId);
  const unchanged = { id, remapped: false };
  if (await findGlobal(id)) return unchanged;
  const custom = await findCustom(id);
  if (!custom) return { ...unchanged, unknown: true };
  // The row's own id is logged, not the spelling that matched it ("007").
  const ownId = String(custom.id);
  if (isEmpty(custom.library_id)) return { id: ownId, remapped: false };
  return resolveExerciseId(ownId, custom, await findByLibraryId(custom.library_id));
}

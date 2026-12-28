// Pure helpers for get_exercises filtering and merged custom id resolution.
// No I/O here so everything is unit-testable with plain arrays.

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

// Library rows: one per library_id, preferring the legacy ex_* id (as the app does).
export function dedupeByLibraryId(globalRows) {
  const byLib = new Map();
  const out = [];
  for (const row of globalRows) {
    const lib = row.library_id;
    if (!lib) { out.push(row); continue; }
    const seen = byLib.get(lib);
    if (!seen) { byLib.set(lib, row); out.push(row); continue; }
    if (String(row.id).startsWith("ex_") && !String(seen.id).startsWith("ex_")) {
      out[out.indexOf(seen)] = row;
      byLib.set(lib, row);
    }
  }
  return out;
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

export const isLibraryId = (id) => /^(ex_|lib_)/.test(String(id));

// customRow: the user's own custom_exercises row (or null/undefined).
// Returns the id to insert and whether it was remapped.
export function resolveExerciseId(exerciseId, customRow, globalRows) {
  const id = String(exerciseId);
  if (isLibraryId(id) || !customRow || isEmpty(customRow.library_id)) return { id, remapped: false };
  const matches = (globalRows || []).filter((g) => g.library_id === customRow.library_id);
  if (matches.length === 0) return { id, remapped: false };
  const pick = matches.find((g) => String(g.id).startsWith("ex_")) || matches[0];
  return { id: String(pick.id), remapped: true };
}

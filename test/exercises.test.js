import test from "node:test";
import assert from "node:assert/strict";
import { listExercises, validateLimit, dedupeByLibraryId, resolveExerciseId, resolveLogExerciseId, DEFAULT_LIMIT, MAX_LIMIT } from "../exercises.js";

const G = [
  { id: "ex_1", name: "Bench Press", category: "Chest", mechanic: "compound", library_id: "bench-press", muscle_group: "Chest", equipment: "Barbell", aliases: ["flat bench"] },
  { id: "lib_bench-press", name: "Bench Press", category: "Chest", library_id: "bench-press", muscle_group: "Chest", equipment: "Barbell" },
  { id: "lib_incline-bench", name: "Incline Bench Press", category: "Chest", library_id: "incline-bench", muscle_group: "Chest", equipment: "Barbell" },
  { id: "lib_db-curl", name: "Dumbbell Curl", category: "Arms", library_id: "db-curl", muscle_group: "Biceps", equipment: "Dumbbell", aliases: ["bicep curl"] },
  { id: "ex_9", name: "Pull-Up", category: "Back", mechanic: "compound" },
];
const C = [
  { id: 7, name: "My Curl Variation", category: "Custom", user_id: "u1" },
  { id: 8, name: "Merged Bench", category: "Custom", user_id: "u1", library_id: "bench-press" },
];

test("no args lists everything visible, sorted, object shape", () => {
  const r = listExercises(G, C);
  assert.equal(r.total, 5);
  assert.equal(r.returned, 5);
  assert.equal(r.limit, DEFAULT_LIMIT);
  assert.deepEqual(r.exercises.map((e) => e.name), ["Bench Press", "Dumbbell Curl", "Incline Bench Press", "My Curl Variation", "Pull-Up"]);
});

test("limit validation", () => {
  assert.equal(validateLimit(undefined).limit, DEFAULT_LIMIT);
  assert.equal(validateLimit(500).limit, MAX_LIMIT);
  assert.equal(validateLimit(10).limit, 10);
  for (const bad of [0, -1, 1.5, "5", NaN]) assert.equal(validateLimit(bad).ok, false);
  assert.equal(listExercises(G, C, { limit: 0 }).ok, false);
});

test("limit truncates and total reports the full count", () => {
  const r = listExercises(G, C, { limit: 2 });
  assert.equal(r.returned, 2);
  assert.equal(r.total, 5);
  assert.equal(r.limit, 2);
});

test("dedupe keeps the first row per library_id", () => {
  const d = dedupeByLibraryId(G);
  assert.equal(d.filter((e) => e.library_id === "bench-press").length, 1);
  assert.equal(d.find((e) => e.library_id === "bench-press").id, "ex_1");
  const reversed = dedupeByLibraryId([G[1], G[0]]);
  assert.deepEqual(reversed.map((e) => e.id), ["lib_bench-press"]);
});

test("merged custom exercises are hidden, unmerged kept with string id", () => {
  const r = listExercises(G, C);
  assert.ok(!r.exercises.some((e) => e.name === "Merged Bench"));
  assert.equal(r.exercises.find((e) => e.name === "My Curl Variation").id, "7");
});

test("query is case and punctuation insensitive", () => {
  assert.equal(listExercises(G, C, { query: "PULL UP" }).exercises[0].name, "Pull-Up");
  assert.equal(listExercises(G, C, { query: "pull-up" }).total, 1);
  assert.equal(listExercises(G, C, { query: "   " }).total, 5);
});

test("query requires all words", () => {
  assert.deepEqual(listExercises(G, C, { query: "incline press" }).exercises.map((e) => e.name), ["Incline Bench Press"]);
  assert.equal(listExercises(G, C, { query: "incline squat" }).total, 0);
});

test("query ranking: exact, prefix, word prefix, substring, alias", () => {
  const rows = [
    { id: "a", name: "Zed Curl Bar" },
    { id: "b", name: "Curl" },
    { id: "c", name: "Curling Stone" },
    { id: "d", name: "Preacher Curl" },
    { id: "e", name: "Xcurlx" },
    { id: "f", name: "Hammer", aliases: ["curl"] },
  ];
  const names = listExercises(rows, [], { query: "curl" }).exercises.map((e) => e.name);
  assert.deepEqual(names, ["Curl", "Curling Stone", "Preacher Curl", "Zed Curl Bar", "Xcurlx", "Hammer"]);
});

test("aliases match, as array or comma string", () => {
  assert.equal(listExercises(G, C, { query: "flat bench" }).exercises[0].id, "ex_1");
  const r = listExercises([{ id: "x", name: "Foo", aliases: "alpha, beta" }], [], { query: "beta" });
  assert.equal(r.total, 1);
});

test("muscle_group falls back to category and is exact", () => {
  assert.deepEqual(listExercises(G, C, { muscle_group: "back" }).exercises.map((e) => e.name), ["Pull-Up"]);
  assert.deepEqual(listExercises(G, C, { muscle_group: "BICEPS" }).exercises.map((e) => e.name), ["Dumbbell Curl"]);
  assert.equal(listExercises(G, C, { muscle_group: "bic" }).total, 0);
});

test("equipment filter and combinations", () => {
  assert.equal(listExercises(G, C, { equipment: "barbell" }).total, 2);
  assert.deepEqual(listExercises(G, C, { equipment: "barbell", muscle_group: "chest", query: "incline" }).exercises.map((e) => e.name), ["Incline Bench Press"]);
  assert.equal(listExercises(G, C, { equipment: "dumbbell", muscle_group: "chest" }).total, 0);
});

test("output carries only listed fields and omits empty ones", () => {
  const r = listExercises([{ id: "ex_1", name: "A", category: "X", mechanic: null, aliases: [], secret: "no", created_at: "t" }], []);
  assert.deepEqual(r.exercises[0], { id: "ex_1", name: "A", category: "X" });
});

test("missing columns tolerated", () => {
  const r = listExercises([{ id: "ex_1", name: "A" }], [{ id: 1, name: "B" }], { query: "a", muscle_group: "x" });
  assert.equal(r.total, 0);
  assert.equal(listExercises([{ id: "ex_1", name: "A" }], [{ id: 1, name: "B" }]).total, 2);
});

const GL = [
  { id: "lib_bench-press", library_id: "bench-press" },
  { id: "ex_1", library_id: "bench-press" },
  { id: "lib_only", library_id: "only-lib" },
];

test("resolve: merged custom id maps to the first matching library row", () => {
  assert.deepEqual(resolveExerciseId("8", { id: 8, library_id: "bench-press" }, GL), { id: "lib_bench-press", remapped: true });
  assert.deepEqual(resolveExerciseId("8", { library_id: "only-lib" }, GL), { id: "lib_only", remapped: true });
});

test("resolve: unmerged, missing and unmatched stay unchanged", () => {
  assert.deepEqual(resolveExerciseId("8", { id: 8, library_id: null }, GL), { id: "8", remapped: false });
  assert.deepEqual(resolveExerciseId("8", { id: 8 }, GL), { id: "8", remapped: false });
  assert.deepEqual(resolveExerciseId("8", null, GL), { id: "8", remapped: false });
  assert.deepEqual(resolveExerciseId("8", { library_id: "gone" }, GL), { id: "8", remapped: false });
  assert.deepEqual(resolveExerciseId("8", { library_id: "bench-press" }, []), { id: "8", remapped: false });
});

function fakeLookups(custom, overrides = {}) {
  return {
    findGlobal: async (id) => GL.find((g) => g.id === id) || null,
    findCustom: async (id) => custom.find((c) => c.id === id) || null,
    findByLibraryId: async (lib) => GL.filter((g) => g.library_id === lib),
    ...overrides,
  };
}

test("log id: merged custom ids are remapped whatever their prefix", async () => {
  for (const id of ["8", "ex_custom", "lib_custom"]) {
    const lookups = fakeLookups([{ id, library_id: "only-lib" }]);
    assert.deepEqual(await resolveLogExerciseId(id, lookups), { id: "lib_only", remapped: true });
  }
});

test("log id: library ids are kept", async () => {
  const lookups = fakeLookups([{ id: "ex_1", library_id: "only-lib" }]);
  assert.deepEqual(await resolveLogExerciseId("ex_1", lookups), { id: "ex_1", remapped: false });
});

test("log id: unmerged custom ids are kept", async () => {
  const lookups = fakeLookups([{ id: "8", library_id: null }]);
  assert.deepEqual(await resolveLogExerciseId("8", lookups), { id: "8", remapped: false });
});

test("log id: ids that are neither in the library nor the user's own are flagged", async () => {
  const lookups = fakeLookups([{ id: "8", library_id: null }]);
  for (const id of ["ex_404", "lib_404", "9", undefined]) {
    assert.deepEqual(await resolveLogExerciseId(id, lookups), { id: String(id), remapped: false, unknown: true });
  }
});

test("log id: a failed lookup is passed to the caller", async () => {
  const fail = async () => { throw new Error("lookup failed"); };
  for (const name of ["findGlobal", "findCustom", "findByLibraryId"]) {
    const lookups = fakeLookups([{ id: "8", library_id: "only-lib" }], { [name]: fail });
    await assert.rejects(resolveLogExerciseId("8", lookups), /lookup failed/, name);
  }
});

test("log id: the stored form of a custom id is logged, not the typed one", async () => {
  const lookups = (library_id) => ({
    findGlobal: async () => null,
    findCustom: async () => ({ id: 7, library_id }),
    findByLibraryId: async () => [],
  });
  for (const typed of ["007", " 7"]) {
    for (const libraryId of [null, "not-in-library"]) {
      assert.deepEqual(await resolveLogExerciseId(typed, lookups(libraryId)), { id: "7", remapped: false }, typed);
    }
  }
});

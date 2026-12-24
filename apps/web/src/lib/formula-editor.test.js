import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkFormula } from "/shared/formula/check.ts";
import {
  FUNCTION_NAMES,
  FUNCTION_REFERENCE,
  OPERATOR_REFERENCE,
  applyCompletion,
  caretContext,
  checkInBrowser,
  completions,
  createPreview,
  errorRuns,
  fieldAtCaret,
  formatDefaults,
  formatFrom,
  formatInputs,
  formulaSchema,
  lineColumn,
  pathTarget,
  previewInput,
  previewRows,
  sameFormat,
  targetFormat,
} from "./formula-editor.js";

const en = JSON.parse(readFileSync(new URL("../locales/en.json", import.meta.url), "utf8"));

/** @param {Partial<import("./schema.js").Field> & { key: string, type: string }} f */
const field = (f) => /** @type {import("./schema.js").Field} */ ({ label: f.key, required: false, filterable: false, unique: false, builtin: false, description: "", ...f });

/** @type {import("./schema.js").Schema} */
const schema = {
  version: 1,
  statusLists: { shot: { label: "Shot", statuses: [{ key: "wtg" }, { key: "ip" }, { key: "fin", hidden: true }] } },
  entityTypes: [
    {
      key: "shot",
      label: "Shot",
      labelPlural: "Shots",
      projectScoped: true,
      description: "",
      core: false,
      projectDefault: true,
      searchable: true,
      displayField: "code",
      fields: [
        field({ key: "created_at", label: "Created", type: "datetime", builtin: true }),
        field({ key: "code", label: "Code", type: "text" }),
        field({ key: "cut_in", label: "Cut In", type: "number" }),
        field({ key: "cut_out", label: "Cut Out", type: "number" }),
        field({ key: "status", label: "Status", type: "status", settings: { statusList: "shot" } }),
        field({ key: "tags", label: "Tags", type: "tags" }),
        field({ key: "sequence", label: "Sequence", type: "entity", targets: ["sequence"] }),
        field({ key: "parent", label: "Parent", type: "entity", targets: ["sequence", "asset"] }),
        field({ key: "not", label: "Negative", type: "checkbox" }),
        field({ key: "frames", label: "Frames", type: "number", computed: true, formula: "local", settings: { formula: "cut_out - cut_in + 1" } }),
        field({ key: "double", label: "Double frames", type: "number", computed: true, formula: "local", settings: { formula: "frames * 2" } }),
        field({ key: "task_count", label: "Task count", type: "number", computed: true }),
      ],
    },
    {
      key: "sequence",
      label: "Sequence",
      labelPlural: "Sequences",
      projectScoped: true,
      description: "",
      core: false,
      projectDefault: true,
      searchable: true,
      displayField: "code",
      fields: [field({ key: "code", label: "Sequence code", type: "text" }), field({ key: "due", label: "Due date", type: "date" }), field({ key: "or", label: "Owner", type: "entity", targets: ["asset", "sequence"] }), field({ key: "true", label: "Truth", type: "checkbox" })],
    },
    {
      key: "asset",
      label: "Asset",
      labelPlural: "Assets",
      projectScoped: true,
      description: "",
      core: false,
      projectDefault: true,
      searchable: true,
      displayField: "code",
      fields: [field({ key: "code", label: "Asset code", type: "text" })],
    },
  ],
};

test("formulaSchema: the checker's shape, with choice keys (hidden ones too), targets and computed fields", () => {
  const s = formulaSchema(schema);
  const shot = s.shot?.fields ?? [];
  assert.deepEqual(shot.find((f) => f.key === "status"), { key: "status", type: "status", values: ["wtg", "ip", "fin"] });
  assert.deepEqual(shot.find((f) => f.key === "parent"), { key: "parent", type: "entity", targets: ["sequence", "asset"] });
  assert.deepEqual(shot.find((f) => f.key === "frames"), { key: "frames", type: "number", computed: true, formula: "local" });
  assert.equal(formulaSchema(schema), s, "computed once per schema");
});

test("checkInBrowser: the shared checker's result, with the result type and the field types it allows", () => {
  const ok = checkInBrowser(schema, "shot", null, "cut_out - cut_in");
  assert.ok(ok.ok);
  assert.equal(ok.resultType, "number");
  assert.deepEqual(ok.allowedTypes, ["number", "percent", "currency", "duration", "timecode"]);
  const text = checkInBrowser(schema, "shot", null, 'code & "-" & sequence.code');
  assert.ok(text.ok && text.resultType === "text" && text.allowedTypes.join() === "text");
  // The same errors, with the same positions, as the shared checker the server runs: no second implementation.
  for (const source of ["cut_in +", "code + 1", 'status = "done"', "nope * 2", "sequence.nope", "parent.code", "round(1, 2, 3)", "tags", '"open'])
    assert.deepEqual(checkInBrowser(schema, "shot", null, source), checkFormula(source, formulaSchema(schema), "shot"), source);
});

test("checkInBrowser: error positions point at the mistake", () => {
  const end = checkInBrowser(schema, "shot", null, "cut_in +");
  assert.ok(!end.ok);
  assert.deepEqual([end.errors[0]?.code, end.errors[0]?.at], ["formula.error.unexpectedEnd", 8]);
  const operand = checkInBrowser(schema, "shot", null, "cut_in + code");
  assert.ok(!operand.ok);
  assert.deepEqual([operand.errors[0]?.code, operand.errors[0]?.at, operand.errors[0]?.length], ["formula.error.operand", 9, 4]);
  const choice = checkInBrowser(schema, "shot", null, 'status = "done"');
  assert.ok(!choice.ok);
  assert.deepEqual([choice.errors[0]?.code, choice.errors[0]?.at, choice.errors[0]?.length], ["formula.error.unknownChoice", 9, 6]);
  // A hidden status is still a key the server takes.
  assert.ok(checkInBrowser(schema, "shot", null, 'status = "fin"').ok);
});

test("checkInBrowser: cycles and nesting through the schema's other formulas (the shared analysis)", () => {
  // Editing frames to read double, which reads frames: a cycle, named on the reference.
  const cycle = checkInBrowser(schema, "shot", "frames", "double + 1");
  assert.ok(!cycle.ok);
  assert.equal(cycle.errors[0]?.code, "formula.error.cycle");
  assert.equal(cycle.errors[0]?.at, 0);
  assert.equal(cycle.errors[0]?.length, 6);
  // A new field may read both.
  assert.ok(checkInBrowser(schema, "shot", null, "double + frames").ok);
  // A query field reads like a stored number.
  assert.ok(checkInBrowser(schema, "shot", null, "task_count * 2").ok);
});

test("errorRuns: the characters an error covers, and a mark past the end for an early end", () => {
  assert.deepEqual(errorRuns("a + b", [{ at: 4, length: 1 }]), [
    { text: "a + ", error: false },
    { text: "b", error: true },
  ]);
  assert.deepEqual(errorRuns("a +", [{ at: 3, length: 0 }]), [
    { text: "a +", error: false },
    { text: " ", error: true },
  ]);
  assert.deepEqual(errorRuns("", []), []);
});

test("lineColumn: 1-based, across lines", () => {
  assert.deepEqual(lineColumn("abc", 0), { line: 1, column: 1 });
  assert.deepEqual(lineColumn("ab\ncd", 4), { line: 2, column: 2 });
});

test("caretContext: the word under the caret and the path before it; nothing inside text or numbers", () => {
  assert.deepEqual(caretContext("cut_", 4), { from: 0, to: 4, word: "cut_", path: [], braced: false });
  assert.deepEqual(caretContext("x + sequence.co", 15), { from: 13, to: 15, word: "co", path: ["sequence"], braced: false });
  assert.deepEqual(caretContext("parent:asset.", 13), { from: 13, to: 13, word: "", path: ["parent:asset"], braced: false });
  // The whole word is replaced, also the part after the caret.
  assert.deepEqual(caretContext("cut_in", 3), { from: 0, to: 6, word: "cut_in", path: [], braced: false });
  assert.deepEqual(caretContext("{sequence.co", 12), { from: 10, to: 12, word: "co", path: ["sequence"], braced: true });
  assert.equal(caretContext('"cut', 4), null);
  assert.equal(caretContext('"a\\"b" & co', 11)?.word, "co");
  assert.equal(caretContext("12", 2), null);
  assert.equal(caretContext("1.5", 3), null);
  assert.deepEqual(caretContext("1 + ", 4), { from: 4, to: 4, word: "", path: [], braced: false });
});

test("pathTarget: follows single links, with a type on links to several", () => {
  assert.equal(pathTarget(schema, "shot", []), "shot");
  assert.equal(pathTarget(schema, "shot", ["sequence"]), "sequence");
  assert.equal(pathTarget(schema, "shot", ["parent"]), null);
  assert.equal(pathTarget(schema, "shot", ["parent:asset"]), "asset");
  assert.equal(pathTarget(schema, "shot", ["code"]), null);
  assert.equal(pathTarget(schema, "shot", ["tags"]), null);
});

test("completions: fields by key or label, ranked; functions at the start of a reference", () => {
  const at = (/** @type {string} */ s, self = /** @type {string | null} */ (null)) => completions(schema, "shot", self, /** @type {any} */ (caretContext(s, s.length)));
  // Key prefix first, then a word of the label.
  const cut = at("cut");
  assert.deepEqual(cut.map((c) => c.insert), ["cut_in", "cut_out"]);
  assert.deepEqual(cut.map((c) => c.label), ["Cut In", "Cut Out"]);
  // Typed against a label word ("frames" matches "Double frames" after the key match).
  assert.deepEqual(at("fram").map((c) => c.insert), ["frames", "double"]);
  // Functions only by name prefix, with their parentheses and the caret inside.
  const ro = at("ro").find((c) => c.kind === "function");
  assert.deepEqual(ro && { insert: ro.insert, caret: ro.caret, detail: ro.detail }, { insert: "round()", caret: 6, detail: "round(number, digits?)" });
  const today = at("tod").find((c) => c.kind === "function");
  assert.deepEqual(today && [today.insert, today.caret], ["today()", 7]);
  // After a dot: the linked type's fields, no functions.
  assert.deepEqual(at("sequence.").map((c) => c.insert), ["code", "due", "or:asset", "or:sequence", "true"]);
  assert.deepEqual(at("sequence.d").map((c) => c.label), ["Due date"]);
  // A link to several types: one choice per target.
  assert.deepEqual(at("par").map((c) => c.insert), ["parent:sequence", "parent:asset"]);
  assert.deepEqual(at("parent:asset.").map((c) => c.insert), ["code"]);
  // A key that is a keyword is written in braces, but not inside braces already.
  assert.deepEqual(at("neg").map((c) => c.insert), ["{not}"]);
  assert.deepEqual(at("{neg").map((c) => c.insert), ["not}"]);
  // Later in a path a keyword key is bare, and a hinted keyword segment gets its braces around both parts.
  const later = at("sequence.tru");
  assert.deepEqual(later.map((c) => c.insert), ["true"]);
  assert.ok(checkInBrowser(schema, "shot", null, "sequence.true").ok);
  const hinted = completions(schema, "sequence", null, /** @type {any} */ (caretContext("own", 3))).map((c) => c.insert);
  assert.deepEqual(hinted, ["{or:asset", "{or:sequence"]);
  const inside = completions(schema, "sequence", null, /** @type {any} */ (caretContext("{or:asset.co", 12))).map((c) => c.insert);
  assert.deepEqual(inside, ["code}"]);
  assert.ok(checkInBrowser(schema, "sequence", null, "{or:asset.code}").ok);
  // The field being edited is not offered: reading it is a cycle.
  assert.ok(!at("fra", "frames").some((c) => c.insert === "frames"));
  // The type's own fields before the system ones; the key is not repeated when the label reads the same.
  assert.deepEqual(at("c").filter((c) => c.kind === "field").map((c) => c.insert), ["code", "cut_in", "cut_out", "created_at", "task_count"]);
  assert.equal(at("cod")[0]?.detail, "text");
  // Nothing past a non-link.
  assert.deepEqual(at("code."), []);
});

test("applyCompletion: replaces the word; parentheses are not doubled", () => {
  const s1 = "x + cu";
  const c1 = /** @type {any} */ (caretContext(s1, 6));
  assert.deepEqual(applyCompletion(s1, c1, { kind: "field", label: "Cut In", detail: "", insert: "cut_in", caret: 6 }), { source: "x + cut_in", caret: 10 });
  const s2 = "ro";
  const c2 = /** @type {any} */ (caretContext(s2, 2));
  assert.deepEqual(applyCompletion(s2, c2, { kind: "function", label: "round", detail: "", insert: "round()", caret: 6 }), { source: "round()", caret: 6 });
  const s3 = "ro(cut_in)";
  const c3 = /** @type {any} */ (caretContext(s3, 2));
  assert.deepEqual(applyCompletion(s3, c3, { kind: "function", label: "round", detail: "", insert: "round()", caret: 6 }), { source: "round(cut_in)", caret: 6 });
  const s4 = "{ne}";
  const c4 = /** @type {any} */ (caretContext(s4, 3));
  assert.deepEqual(applyCompletion(s4, c4, { kind: "field", label: "Negative", detail: "", insert: "not}", caret: 4 }), { source: "{not}", caret: 5 });
});

test("fieldAtCaret: the field a reference names (labels for keys), not functions", () => {
  assert.equal(fieldAtCaret(schema, "shot", "cut_in + 1", 2)?.field.label, "Cut In");
  assert.equal(fieldAtCaret(schema, "shot", "sequence.due", 10)?.field.label, "Due date");
  assert.equal(fieldAtCaret(schema, "shot", "sequence.due", 3)?.field.label, "Sequence");
  assert.equal(fieldAtCaret(schema, "shot", "round(cut_in)", 2), null);
  assert.equal(fieldAtCaret(schema, "shot", "1 + 2", 1), null);
});

test("the reference documents every function of the language, and every text it names is translated", () => {
  const names = FUNCTION_REFERENCE.flatMap((g) => g.functions.map((f) => f.name));
  assert.deepEqual([...names].sort(), [...FUNCTION_NAMES].sort());
  for (const g of FUNCTION_REFERENCE) assert.equal(typeof en[`formulaRef.group.${g.group}`], "string", g.group);
  for (const n of names) assert.equal(typeof en[`formulaRef.fn.${n}`], "string", n);
  for (const op of OPERATOR_REFERENCE) assert.equal(typeof en[`formulaRef.op.${op.key}`], "string", op.key);
  for (const r of ["number", "text", "boolean", "date", "datetime"]) assert.equal(typeof en[`formulaEditor.result.${r}`], "string", r);
  // Each example checks against a schema that has the fields it names.
  const docs = formulaSchema({
    ...schema,
    entityTypes: [
      {
        ...schema.entityTypes[0],
        key: "x",
        fields: ["logged", "bid", "cut_out", "duration", "frames"]
          .map((k) => field({ key: k, type: "number" }))
          .concat([field({ key: "due_date", type: "date" }), field({ key: "start", type: "date" }), field({ key: "code", type: "text" }), field({ key: "tags", type: "tags" })])
          .concat([field({ key: "created_at", type: "datetime" }), field({ key: "updated_at", type: "datetime" })]),
      },
    ],
  });
  for (const f of FUNCTION_REFERENCE.flatMap((g) => g.functions)) {
    const r = checkFormula(f.example, docs, "x");
    assert.ok(r.ok, `${f.example}: ${r.ok ? "" : r.errors[0]?.message}`);
  }
});

/** Timers run by hand: `tick(ms)` fires what is due. */
function fakeTimers() {
  let now = 0;
  let next = 0;
  /** @type {Map<number, { at: number, fn: () => void }>} */
  const due = new Map();
  return {
    set: (/** @type {() => void} */ fn, /** @type {number} */ ms) => {
      due.set(++next, { at: now + ms, fn });
      return next;
    },
    clear: (/** @type {unknown} */ id) => void due.delete(/** @type {number} */ (id)),
    tick(/** @type {number} */ ms) {
      const end = now + ms;
      for (;;) {
        const first = [...due.entries()].filter(([, d]) => d.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!first) break;
        due.delete(first[0]);
        now = first[1].at;
        first[1].fn();
      }
      now = end;
    },
  };
}
const flush = () => new Promise((r) => setImmediate(r));

/** @param {number} id */
const answer = (id) => ({ ok: true, resultType: "number", allowedTypes: ["number"], errors: [], values: [{ id, display: `S${id}`, value: id }] });

test("preview: waits for typing to pause, asks once, and shows the answer", async () => {
  const timers = fakeTimers();
  /** @type {any[]} */
  const asked = [];
  /** @type {string[]} */
  const states = [];
  const p = createPreview({ timers, request: async (input) => (asked.push(input.formula), answer(1)), onChange: (s) => states.push(s.status + (s.showChecking ? "+" : "")) });
  p.update({ type: "shot", formula: "c" });
  timers.tick(100);
  p.update({ type: "shot", formula: "cu" });
  timers.tick(100);
  p.update({ type: "shot", formula: "cut_in" });
  timers.tick(299);
  assert.deepEqual(asked, []);
  timers.tick(1);
  await flush();
  assert.deepEqual(asked, ["cut_in"]);
  assert.equal(p.state.status, "ready");
  assert.deepEqual(p.state.result?.values, [{ id: 1, display: "S1", value: 1 }]);
  // A quick answer never showed "Checking…" (no flicker).
  assert.ok(!states.includes("checking+"));
});

test("preview: a slow answer shows Checking… with the last result kept; a late older answer is dropped", async () => {
  const timers = fakeTimers();
  /** @type {Array<(v: any) => void>} */
  const pending = [];
  const p = createPreview({ timers, request: () => new Promise((r) => pending.push(r)), onChange: () => {} });
  p.update({ type: "shot", formula: "a" });
  timers.tick(300);
  pending[0]?.(answer(1));
  await flush();
  assert.equal(p.state.status, "ready");
  p.update({ type: "shot", formula: "b" });
  timers.tick(300);
  assert.equal(p.state.status, "checking");
  assert.equal(p.state.showChecking, false);
  timers.tick(300);
  assert.equal(p.state.showChecking, true);
  assert.deepEqual(p.state.result?.values[0]?.id, 1, "the last answer stays while checking");
  // Typed again before the answer: the answer to "b" comes late and is dropped.
  p.update({ type: "shot", formula: "c" });
  timers.tick(300);
  pending[1]?.(answer(2));
  await flush();
  assert.equal(p.state.status, "checking");
  pending[2]?.(answer(3));
  await flush();
  assert.equal(p.state.status, "ready");
  assert.equal(p.state.result?.values[0]?.id, 3);
});

test("preview: a failed request says so, keeps the last result, and Retry asks again at once", async () => {
  const timers = fakeTimers();
  let fail = false;
  let calls = 0;
  const p = createPreview({
    timers,
    request: async () => {
      calls++;
      if (fail) throw new Error("offline");
      return answer(calls);
    },
    onChange: () => {},
  });
  p.update({ type: "shot", formula: "a" });
  timers.tick(300);
  await flush();
  fail = true;
  p.update({ type: "shot", formula: "b" });
  timers.tick(300);
  await flush();
  assert.equal(p.state.status, "failed");
  assert.equal(/** @type {Error} */ (p.state.error).message, "offline");
  assert.equal(p.state.result?.values[0]?.id, 1, "the last answer is kept, to be shown greyed");
  fail = false;
  p.retry();
  assert.equal(p.state.status, "checking");
  assert.equal(p.state.showChecking, true, "a pressed button answers at once");
  await flush();
  assert.equal(p.state.status, "ready");
  assert.equal(calls, 3);
});

test("preview: an empty or invalid formula asks nothing; close stops everything", async () => {
  const timers = fakeTimers();
  let calls = 0;
  /** @type {string[]} */
  const seen = [];
  const p = createPreview({ timers, request: async () => (calls++, answer(1)), onChange: (s) => seen.push(s.status) });
  p.update({ type: "shot", formula: "a" });
  p.update(null, { invalid: true });
  timers.tick(1000);
  await flush();
  assert.equal(calls, 0);
  assert.equal(p.state.status, "invalid");
  p.update(null);
  assert.equal(p.state.status, "idle");
  p.update({ type: "shot", formula: "a" });
  p.close();
  timers.tick(1000);
  await flush();
  assert.equal(calls, 0);
  assert.equal(seen[seen.length - 1], "checking", "nothing is drawn after close");
});

test("previewRows: values as the field will show them; the record's name, else its id; empty values marked", () => {
  const result = { ok: true, resultType: "number", allowedTypes: [], errors: [], values: [
    { id: 4, display: "SH010", value: 2.5 },
    { id: 5, display: null, value: null },
  ] };
  assert.deepEqual(previewRows(schema, result, { type: "number", decimals: 2 }).map((r) => [r.record, r.text, r.blank]), [
    ["SH010", (2.5).toLocaleString(undefined, { minimumFractionDigits: 2, useGrouping: false }), false],
    ["#5", "", true],
  ]);
  assert.match(previewRows(schema, result, { type: "currency", currency: "EUR", decimals: 0 })[0]?.text ?? "", /€|EUR/);
  // Settings half typed do not break the preview.
  assert.equal(previewRows(schema, result, { type: "currency", currency: "E", decimals: 200 }).length, 2);
  assert.equal(previewRows(schema, result, { type: "number", decimals: -1 })[0]?.text, "2.5");
});

test("format: inputs per type, defaults, the field's format, comparison", () => {
  assert.deepEqual(formatInputs("number").map((i) => i.key), ["decimals"]);
  assert.deepEqual(formatInputs("currency").map((i) => i.key), ["currency", "decimals"]);
  assert.deepEqual(formatInputs("timecode").map((i) => i.key), ["fps"]);
  assert.deepEqual(formatInputs("text"), []);
  assert.deepEqual(formatDefaults("currency"), { type: "currency", currency: "USD", decimals: 2 });
  assert.deepEqual(formatDefaults("timecode"), { type: "timecode", fps: 24 });
  assert.deepEqual(formatDefaults("duration"), { type: "duration" });
  assert.deepEqual(formatFrom(field({ key: "x", type: "currency", settings: { formula: "1", currency: "EUR", decimals: 0 } })), { type: "currency", currency: "EUR", decimals: 0 });
  assert.ok(sameFormat({ type: "number", decimals: 1 }, { type: "number", decimals: 1 }));
  assert.ok(!sameFormat({ type: "number", decimals: 1 }, { type: "number" }));
});

test("the preview request: the format's type, decimals only when valid, the field edited, the time zone", () => {
  assert.deepEqual(previewInput({ type: "shot", source: "cut_in", self: "frames", format: { type: "currency", currency: "EUR", decimals: 2 }, timeZone: "Europe/Moscow" }), {
    type: "shot",
    formula: "cut_in",
    field: "frames",
    fieldType: "currency",
    decimals: 2,
    timeZone: "Europe/Moscow",
  });
  assert.deepEqual(previewInput({ type: "shot", source: "1", format: { type: "number", decimals: 200 }, timeZone: "UTC" }), { type: "shot", formula: "1", fieldType: "number", timeZone: "UTC" }, "decimals still being typed are left out; no field for a rule");
  assert.equal(typeof previewInput({ type: "shot", source: "1", format: { type: "number" } }).timeZone, "string", "the browser's time zone by default");
});

test("an automation formula is previewed as its target field shows it, when the result can be one (ADR-0093, step 5)", () => {
  const money = field({ key: "cost", type: "currency", settings: { currency: "EUR", decimals: 0 } });
  assert.deepEqual(targetFormat(money, ["number", "percent", "currency", "duration", "timecode"]), { type: "currency", currency: "EUR", decimals: 0 });
  assert.deepEqual(targetFormat(field({ key: "tc", type: "timecode", settings: { fps: 25 } }), ["number", "timecode"]), { type: "timecode", fps: 25 });
  assert.deepEqual(targetFormat(field({ key: "status", type: "status" }), ["text"]), { type: "text" }, "text into a choice field shows the key written");
  assert.deepEqual(targetFormat(field({ key: "x", type: "date" }), []), { type: "text" });
});

test("the field editor and the rule editor draw formulas with the one shared input (no copy)", () => {
  const read = (/** @type {string} */ path) => readFileSync(new URL(path, import.meta.url), "utf8");
  for (const file of ["../components/admin-formula-field.js", "../components/admin-automation.js"]) {
    const source = read(file);
    assert.match(source, /from "\.\/formula-input\.js"/, `${file} uses components/formula-input.js`);
    for (const piece of ["caretContext", "applyCompletion", "errorRuns", "createPreview", "FUNCTION_REFERENCE"]) assert.ok(!source.includes(piece), `${file} does not redo ${piece}`);
  }
});

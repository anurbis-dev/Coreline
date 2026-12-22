// The Gantt's group summaries (ADR-0075) folded for every group of 5,000 grouped tasks (the grouping limit), two levels.
// Run from apps/web: node --import ./test/setup.js ../../tools/bench/web/gantt-summaries.mjs
import { barOf, ganttModelOf, summaryOf } from "../../../apps/web/src/lib/gantt.js";
import { groupRows } from "../../../apps/web/src/lib/grouping.js";
const f = (key, type) => ({ key, label: key, type, required: false, filterable: true, unique: false, builtin: false, description: "" });
const task = { key: "task", fields: [f("start", "date"), f("due", "date"), f("milestone", "checkbox"), f("seq", "text"), f("shot", "text")] };
const gm = ganttModelOf({ entityTypes: [task] }, { type: "task", start: "start", end: "due", milestone: "milestone" }, "task");
const N = 5000, recs = new Map();
for (let i = 1; i <= N; i++) { const d = new Date(Date.UTC(2027, 0, 1 + (i % 200))).toISOString().slice(0, 10); recs.set(i, { start: d, due: d, milestone: i % 10 === 0, seq: `S${i % 20}`, shot: `SH${i % 500}` }); }
const ids = [...recs.keys()];
const rows = groupRows(ids, [{ field: "seq", dir: "asc" }, { field: "shot", dir: "asc" }], (id, k) => ({ key: recs.get(id)[k], label: recs.get(id)[k] }), {});
const groups = rows.filter((r) => r.kind === "group");
const times = [];
for (let run = 0; run < 25; run++) {
  const t = performance.now();
  const bars = new Map();
  const bar = (id) => { if (!bars.has(id)) bars.set(id, barOf(recs.get(id), gm)); return bars.get(id); };
  for (const g of groups) summaryOf(g.ids.map(bar));
  times.push(performance.now() - t);
}
times.sort((a, b) => a - b);
console.log(`${groups.length} groups, ${N} tasks: p50 ${times[12].toFixed(1)} ms, p95 ${times[23].toFixed(1)} ms`);

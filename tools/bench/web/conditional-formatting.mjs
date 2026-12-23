// Conditional formatting (ADR-0089): grid draw time per frame on 100,000 tasks, with and without rules.
// Needs a running server (BASE, default http://localhost:3000) with LOCAL_SIGN_IN set, a project PROJECT (default 1) with
// 100,000 tasks, and Playwright resolvable as "playwright" (in the cloud sandbox: PW=$(npm root -g)/playwright/index.mjs).
// Run: node tools/bench/web/conditional-formatting.mjs
const { chromium } = await import(process.env.PW ?? "playwright");
const BASE = process.env.BASE ?? "http://localhost:3000";
const PROJECT = process.env.PROJECT ?? "1";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto(`${BASE}/projects/${PROJECT}/task`);
await page.waitForFunction(() => { const g = document.querySelector("ct-grid"); return g?.view?.ready && g.view.records.size > 20; }, null, { timeout: 30000 });
// Preload rows 0..6000 (fetches happen in pages around the viewport).
await page.evaluate(async () => {
  const g = document.querySelector("ct-grid"); const s = g.scrollerEl();
  for (let y = 0; y <= 6000 * 32; y += 3000) { s.scrollTop = y; await new Promise((r) => setTimeout(r, 120)); }
  for (let i = 0; i < 50 && g.view.loading.size; i++) await new Promise((r) => setTimeout(r, 100));
});
const loaded = await page.evaluate(() => document.querySelector("ct-grid").view.records.size);
const rules6 = [
  { filter: { field: "status", op: "is", value: "rtk" }, color: "red", target: "row", bold: true },
  { filter: { field: "assignees", op: "contains", value: { me: true } }, color: "blue", target: "row" },
  { filter: { field: "bid", op: "gte", value: 5 }, color: "orange", target: "bid", bold: true },
  { filter: { field: "due", op: "in_next", value: { n: 7, unit: "day" } }, color: "yellow", target: "due" },
  { filter: { field: "status", op: "in", value: ["apr", "fin"] }, color: "green", target: "status" },
  { filter: { field: "name", op: "contains", value: "7" }, color: "purple", target: "name" },
];
const rules20 = Array.from({ length: 20 }, (_, i) => ({ filter: { and: [{ field: "bid", op: "gt", value: 100 + i }, { field: "status", op: "is", value: "x" }] }, color: "gray", target: "row" }));
async function run(label, rules) {
  const r = await page.evaluate((rules) => {
    const g = document.querySelector("ct-grid"); const s = g.scrollerEl();
    g.config.highlights = rules; g.highlightCache = null;
    const times = [];
    for (let pass = 0; pass < 3; pass++)
      for (let y = 0; y < 5000 * 32; y += 640) {
        s.scrollTop = y;
        const t0 = performance.now();
        g.table.win.draw();
        void s.offsetHeight; document.body.getBoundingClientRect();
        times.push(performance.now() - t0);
      }
    times.sort((a, b) => a - b);
    const q = (p) => times[Math.floor(times.length * p)];
    return { frames: times.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), cells: document.querySelectorAll(".ct-table__row").length };
  }, rules);
  console.log(label.padEnd(24), JSON.stringify(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Math.round(v * 100) / 100]))));
}
console.log("records loaded", loaded);
for (let i = 0; i < 2; i++) { await run("no rules", []); await run("6 rules (row+cell)", rules6); await run("20 rules, none match", rules20); }
// The rules' own cost per row, on the loaded records.
console.log("marksFor, 20 rules", JSON.stringify(await page.evaluate((rules) => {
  const g = document.querySelector("ct-grid");
  g.config.highlights = rules; g.highlightCache = null;
  const recs = [...g.view.records.values()];
  const t = performance.now();
  for (let k = 0; k < 20; k++) for (const r of recs) g.marksFor(r);
  return { usPerRow: Math.round(((performance.now() - t) * 1000 * 100) / (20 * recs.length)) / 100 };
}, rules20)));
await browser.close();

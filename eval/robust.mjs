// Robustness checks against the running app: odd, broken and oversized
// files, the AI models or their runtime failing to load, model caching,
// leaving mid-analysis, and malformed requests to the server routes.
//
//   EDGE=/path/to/edge-files node robust.mjs [baseUrl=http://localhost:3100]
//
// Every upload must end in a project or a clear message, without uncaught
// errors and within the time limit. Writes eval/results/robust.json.
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const BASE = process.argv[2] ?? "http://localhost:3100";
const EDGE = process.env.EDGE;
if (!EDGE) throw new Error("Set EDGE to the folder of edge-case files");
const DIR = import.meta.dirname;
const POSTER = path.join(DIR, "fixtures-real", "poster-02.png");
const results = [];
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? "/opt/pw-browsers/chromium" });

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  — ${detail}`);
}

async function freshPage() {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(e.message.slice(0, 200)));
  page.on("console", (m) => m.type() === "error" && errs.push(m.text().slice(0, 200)));
  return { ctx, page, errs };
}

/** Uploads a file and waits for a project, or a message, whichever comes first. */
async function upload(page, file, kind = /image|video/.test(file) ? "" : "") {
  await page.goto(BASE + "/upload");
  const isVideo = /\.(webm|mp4|mov)$/i.test(file);
  const input = page.locator(`input[type=file][accept*="${isVideo ? "video" : "image"}"]`).first();
  const t = Date.now();
  await input.setInputFiles(file);
  const outcome = await Promise.race([
    page.waitForURL(/projects\/prj_/, { timeout: 300000 }).then(() => "project"),
    page
      .locator('[role="alert"], [data-sonner-toast], .text-rose-700, .text-rose-300')
      .filter({ hasText: /./ })
      .first()
      .waitFor({ timeout: 300000 })
      .then(async () => `message: ${(await page.locator('[role="alert"], [data-sonner-toast], .text-rose-700, .text-rose-300').filter({ hasText: /./ }).first().innerText()).replace(/\s+/g, " ").slice(0, 160)}`),
  ]).catch(() => "timeout");
  return { outcome, s: ((Date.now() - t) / 1000).toFixed(1) };
}

// ---------------------------------------------------------------- odd files
const expectations = {
  "tiny-1px.png": "either",
  "tiny-24px.png": "either",
  "blank-white.png": "project",
  "blank-black.jpg": "project",
  "transparent.png": "project",
  "grayscale.jpg": "project",
  "cmyk.jpg": "project",
  "poster.webp": "project",
  "paletted.gif": "project",
  "animated.gif": "project",
  "panorama-10to1.png": "project",
  "huge-9000x12000.jpg": "project",
  "logo.svg": "either",
  "corrupt.png": "message",
  "empty.png": "message",
  "text-as.jpg": "message",
  "corrupt.mp4": "message",
  "audio-only.webm": "message",
  "long-75s.webm": "message",
  "short-half-second.webm": "either",
  "oversize-210MB.mp4": "message",
};
for (const [f, want] of Object.entries(expectations)) {
  const file = path.join(EDGE, f);
  if (!fs.existsSync(file)) continue;
  const { ctx, page, errs } = await freshPage();
  const { outcome, s } = await upload(page, file);
  const kind = outcome.startsWith("project") ? "project" : outcome.startsWith("message") ? "message" : "timeout";
  const ok = kind !== "timeout" && (want === "either" || want === kind) && !errs.some((e) => /pageerror|Uncaught|TypeError|RangeError/.test(e));
  record(`file ${f}`, ok, `${outcome} in ${s}s${errs.length ? " | errors: " + errs.slice(0, 2).join(" ; ") : ""}`);
  await ctx.close();
}

// ---------------------------------------------------------------- AI failing
for (const [name, pattern] of [
  ["models unreachable", "**/models/**"],
  ["AI runtime unreachable", "**/ml/**"],
]) {
  const { ctx, page, errs } = await freshPage();
  await ctx.route(pattern, (r) => r.abort());
  const { outcome, s } = await upload(page, POSTER);
  let engines = "";
  if (outcome === "project") {
    const id = page.url().split("/projects/")[1];
    engines = await page.evaluate(async (id) => {
      const db = await new Promise((r) => { const q = indexedDB.open("tlhamosesha-projects"); q.onsuccess = () => r(q.result); });
      const p = await new Promise((r) => { const q = db.transaction("projects").objectStore("projects").get(id); q.onsuccess = () => r(q.result); });
      return p.analysis.engines.map((e) => `${e.label}:${e.status}`).join(", ") + ` | ${p.analysis.texts.length} texts, ${p.analysis.objects.length} objects`;
    }, id);
  }
  record(name, outcome === "project" && /Tesseract/.test(engines), `${outcome} in ${s}s — ${engines}`);
  await ctx.close();
}

// ---------------------------------------------------------------- model cache
{
  const { ctx, page } = await freshPage();
  const fetched = [];
  ctx.on("request", (r) => /\/models\/.*\.onnx$/.test(r.url()) && fetched.push(r.url()));
  const a = await upload(page, POSTER);
  const first = fetched.length;
  fetched.length = 0;
  const b = await upload(page, path.join(DIR, "fixtures-real", "poster-04.png"));
  record("models cached after first use", a.outcome === "project" && b.outcome === "project" && first >= 4 && fetched.length === 0, `first breakdown fetched ${first} model files (${a.s}s), second fetched ${fetched.length} (${b.s}s)`);
  await ctx.close();
}

// ---------------------------------------------------------------- leaving mid-analysis
{
  const { ctx, page, errs } = await freshPage();
  await page.goto(BASE + "/upload");
  await page.locator('input[type=file][accept*="image"]').first().setInputFiles(POSTER);
  await page.waitForTimeout(4000);
  await page.goto(BASE + "/projects");
  await page.waitForTimeout(1000);
  const again = await upload(page, path.join(DIR, "fixtures-real", "poster-05.png"));
  record("leave mid-analysis, then analyse again", again.outcome === "project" && !errs.some((e) => /TypeError|Uncaught/.test(e)), `${again.outcome} in ${again.s}s${errs.length ? " | " + errs.slice(0, 2).join(" ; ") : ""}`);
  await ctx.close();
}

// ---------------------------------------------------------------- server routes
{
  const { ctx, page } = await freshPage();
  const api = page.request;
  const cases = [
    ["GET /api/health", () => api.get(BASE + "/api/health"), (s) => s === 200],
    ["POST /api/analyze empty body", () => api.post(BASE + "/api/analyze", { data: "" }), (s) => s >= 400 && s < 500],
    ["POST /api/analyze bad JSON", () => api.post(BASE + "/api/analyze", { headers: { "content-type": "application/json" }, data: "{nope" }), (s) => s >= 400 && s < 500],
    ["POST /api/analyze wrong shape", () => api.post(BASE + "/api/analyze", { data: { image: 42 } }), (s) => s >= 400 && s < 500],
    ["POST /api/analyze 20 MB", () => api.post(BASE + "/api/analyze", { data: { image: "data:image/png;base64," + "A".repeat(20e6) } }), (s) => s >= 400 && s < 500],
    ["GET /api/projects", () => api.get(BASE + "/api/projects"), (s) => s < 500 || s === 503],
    ["POST /api/projects junk", () => api.post(BASE + "/api/projects", { data: { junk: true } }), (s) => (s >= 400 && s < 500) || s === 503 || s === 202], // 202: no database configured, nothing stored
  ];
  for (const [name, call, good] of cases) {
    try {
      const r = await call();
      const body = (await r.text()).slice(0, 140).replace(/\s+/g, " ");
      const leaks = /at \w+ \(|node_modules|\/home\/|Error: .*\n\s+at /.test(body);
      record(name, good(r.status()) && !leaks, `${r.status()} ${body}${leaks ? " (leaks a stack trace)" : ""}`);
    } catch (e) {
      record(name, false, String(e).slice(0, 160));
    }
  }
  await ctx.close();
}

await browser.close();
fs.writeFileSync(path.join(DIR, "results", "robust.json"), JSON.stringify(results, null, 2));
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);

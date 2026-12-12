// End-to-end checks of the running app in Chromium: every page, an image
// and a video breakdown, the workspace tabs and preview modes, editing with
// undo/redo, every export (file type checked by its first bytes), the
// downloads page, settings (AI switch, backup, delete, restore), search and
// theme. Console errors and uncaught page errors fail the step they occur in.
//
//   node e2e.mjs [baseUrl=http://localhost:3100]
//
// Writes eval/results/e2e.json and screenshots to eval/results/e2e/.
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const BASE = process.argv[2] ?? "http://localhost:3100";
const DIR = import.meta.dirname;
const OUT = path.join(DIR, "results", "e2e");
fs.mkdirSync(OUT, { recursive: true });
const POSTER = path.join(DIR, "fixtures-real", "poster-00.png");
const POSTER2 = path.join(DIR, "fixtures", "poster-03.png");
const VIDEO = path.join(DIR, "videos-heldout", "video-00.webm");

const results = [];
let errors = [];
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? "/opt/pw-browsers/chromium" });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
const page = await ctx.newPage();
page.setDefaultTimeout(20000);
page.on("console", (m) => {
  if (m.type() === "error" && !/favicon|Download the React DevTools/.test(m.text())) errors.push(`console: ${m.text().slice(0, 300)}`);
});
page.on("pageerror", (e) => errors.push(`pageerror: ${e.message.slice(0, 300)}`));
page.on("requestfailed", (r) => {
  const u = r.url();
  if (u.startsWith(BASE) && !/_rsc=|\.(onnx|wasm)$/.test(u) && r.failure()?.errorText !== "net::ERR_ABORTED") errors.push(`request failed: ${u} ${r.failure()?.errorText}`);
});

async function step(name, fn) {
  errors = [];
  const t = Date.now();
  let ok = true;
  let detail = "";
  try {
    detail = (await fn()) ?? "";
  } catch (e) {
    ok = false;
    detail = e instanceof Error ? e.message.split("\n")[0] : String(e);
    await page.screenshot({ path: path.join(OUT, `${name.replace(/\W+/g, "-")}.png`) }).catch(() => {});
  }
  if (errors.length) {
    ok = false;
    detail = `${detail} ${errors.slice(0, 3).join(" | ")}`.trim();
  }
  results.push({ name, ok, detail, ms: Date.now() - t });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const expect = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

/** Opens the export menu, picks an item and checks the downloaded file. */
async function exportItem(label, check) {
  await page.getByRole("button", { name: /^Export/ }).first().click();
  const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 120000 }), page.getByRole("menuitem", { name: label }).first().click()]);
  const file = path.join(OUT, dl.suggestedFilename());
  await dl.saveAs(file);
  const buf = fs.readFileSync(file);
  expect(buf.length > 100, `${label}: file is ${buf.length} bytes`);
  check(buf);
  return `${dl.suggestedFilename()} ${(buf.length / 1024).toFixed(0)} KB`;
}
const magic = (b, s) => b.subarray(0, s.length).toString("latin1") === s;
const isJson = (b) => {
  JSON.parse(b.toString("utf8"));
  return true;
};

// ---------------------------------------------------------------- pages
const ROUTES = ["/", "/home", "/upload", "/projects", "/templates", "/analytics", "/downloads", "/settings", "/privacy", "/terms", "/labs/video"];
for (const r of ROUTES)
  await step(`page ${r}`, async () => {
    const res = await page.goto(BASE + r, { waitUntil: "networkidle" });
    expect(res.status() === 200, `status ${res.status()}`);
    const h = await page.locator("h1, h2").first().textContent();
    expect(h?.trim(), "no heading");
    return h.trim().slice(0, 50);
  });
await step("page 404", async () => {
  const res = await page.goto(BASE + "/no-such-page");
  expect(res.status() === 404, `status ${res.status()}`);
  errors = errors.filter((e) => !/404/.test(e)); // the 404 response itself is logged
});
for (const r of ["/robots.txt", "/sitemap.xml", "/manifest.webmanifest", "/opengraph-image", "/apple-icon", "/api/health"])
  await step(`resource ${r}`, async () => {
    const res = await page.request.get(BASE + r);
    expect(res.status() === 200, `status ${res.status()}`);
    return `${res.headers()["content-type"]} ${(await res.body()).length} B`;
  });

// ---------------------------------------------------------------- image breakdown
let projectUrl = "";
await step("upload image and analyse", async () => {
  await page.goto(BASE + "/upload");
  await page.locator('input[type=file][accept*="image"]').first().setInputFiles(POSTER);
  await page.waitForURL(/projects\/prj_/, { timeout: 240000 });
  projectUrl = page.url();
  await page.getByRole("tab").first().waitFor();
  return projectUrl.split("/").pop();
});
await step("breakdown tabs", async () => {
  const tabs = page.getByRole("tab");
  const n = await tabs.count();
  const names = [];
  for (let i = 0; i < n; i++) {
    const t = tabs.nth(i);
    if (!(await t.isVisible())) continue;
    await t.click();
    names.push((await t.textContent()).trim());
    await page.waitForTimeout(300);
  }
  expect(names.length >= 7, `only ${names.length} tabs`);
  await page.screenshot({ path: path.join(OUT, "workspace.png") });
  return names.join(", ");
});
await step("preview modes", async () => {
  for (const m of ["Overlay", "Difference", "Split"]) {
    await page.getByRole("button", { name: m, exact: true }).first().click();
    await page.waitForTimeout(300);
  }
});
await step("reconstruct: add, undo, redo, delete", async () => {
  await page.getByRole("button", { name: "Reconstruct", exact: true }).first().click();
  await page.getByRole("button", { name: "Add text" }).first().waitFor();
  const count = () => page.locator("[data-layer-id], [data-layer]").count();
  const undo = page.getByRole("button", { name: "Undo" }).first();
  const redo = page.getByRole("button", { name: "Redo" }).first();
  const before = await count();
  await page.getByRole("button", { name: "Add text" }).first().click();
  await page.getByRole("button", { name: "Add shape" }).first().click();
  expect(await undo.isEnabled(), "undo not enabled after edits");
  await undo.click();
  expect(await redo.isEnabled(), "redo not enabled after undo");
  await redo.click();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Delete");
  await page.screenshot({ path: path.join(OUT, "reconstruct.png") });
  return `layer elements ${before} → ${await count()}`;
});
await step("rename project persists", async () => {
  const name = page.getByRole("textbox", { name: "Project name" }).first();
  await name.fill("E2E Poster");
  await name.press("Enter");
  await page.waitForTimeout(1500);
  await page.reload();
  await page.getByRole("tab").first().waitFor();
  const v = await page.getByRole("textbox", { name: "Project name" }).first().inputValue();
  expect(v === "E2E Poster", `name after reload: ${v}`);
});

// ---------------------------------------------------------------- exports
const checks = {
  PNG: (b) => expect(magic(b, "\x89PNG"), "not a PNG"),
  JPG: (b) => expect(b[0] === 0xff && b[1] === 0xd8, "not a JPEG"),
  SVG: (b) => expect(/<svg/.test(b.subarray(0, 400).toString()), "not an SVG"),
  PDF: (b) => expect(magic(b, "%PDF"), "not a PDF"),
  "PSD-style JSON": (b) => expect(isJson(b), "bad JSON"),
  "Figma JSON": (b) => expect(isJson(b), "bad JSON"),
  "Canva JSON": (b) => expect(isJson(b), "bad JSON"),
};
for (const [label, check] of Object.entries(checks)) await step(`export ${label}`, () => exportItem(new RegExp(`^${label.replace(/[()]/g, "\\$&")}`), check));
await step("export assets ZIP", () => exportItem(/ZIP|assets/i, (b) => expect(magic(b, "PK"), "not a ZIP")));
await step("downloads page lists exports", async () => {
  await page.goto(BASE + "/downloads", { waitUntil: "networkidle" });
  await page.getByRole("tab", { name: /Export history/ }).click();
  await page.waitForTimeout(300);
  const txt = await page.locator("main").innerText();
  expect(/e2e-poster/i.test(txt), "exports not listed");
});

// ---------------------------------------------------------------- search, theme
await step("command palette search", async () => {
  await page.goto(projectUrl);
  await page.getByRole("tab").first().waitFor();
  await page.keyboard.press("Control+k");
  const box = page.getByPlaceholder(/Ask the breakdown|Search projects/).first();
  await box.waitFor();
  await box.fill("headlines");
  await page.waitForTimeout(500);
  const n = await page.getByRole("option").count();
  await page.keyboard.press("Escape");
  expect(n > 0, "no search results for headlines");
  return `${n} results`;
});
await step("theme switch", async () => {
  await page.goto(BASE + "/settings");
  for (const t of ["Light", "Dark"]) {
    await page.getByRole("radio", { name: t }).first().click();
    await page.waitForTimeout(200);
    const cls = await page.locator("html").getAttribute("class");
    expect(cls?.includes(t.toLowerCase()), `html class "${cls}" after ${t}`);
  }
});

// ---------------------------------------------------------------- settings: AI off, backup, delete, restore
await step("AI switch off → classical engine", async () => {
  await page.goto(BASE + "/settings");
  const sw = page.getByRole("switch", { name: /AI cut-outs/ }).first();
  if ((await sw.getAttribute("aria-checked")) === "true") await sw.click();
  await page.goto(BASE + "/upload");
  await page.locator('input[type=file][accept*="image"]').first().setInputFiles(POSTER2);
  await page.waitForURL(/projects\/prj_/, { timeout: 240000 });
  const id = page.url().split("/projects/")[1];
  const engines = await page.evaluate(async (id) => {
    const db = await new Promise((r) => { const q = indexedDB.open("tlhamosesha-projects"); q.onsuccess = () => r(q.result); });
    const p = await new Promise((r) => { const q = db.transaction("projects").objectStore("projects").get(id); q.onsuccess = () => r(q.result); });
    return p.analysis.engines.map((e) => e.label);
  }, id);
  expect(!engines.some((e) => /AI/.test(e)), `AI engines ran: ${engines}`);
  await page.goto(BASE + "/settings");
  await page.getByRole("switch", { name: /AI cut-outs/ }).first().click();
  return engines.join(", ");
});
let backup = "";
await step("export backup", async () => {
  await page.goto(BASE + "/settings");
  const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 120000 }), page.getByRole("button", { name: /Export backup/ }).click()]);
  backup = path.join(OUT, dl.suggestedFilename());
  await dl.saveAs(backup);
  const j = JSON.parse(fs.readFileSync(backup, "utf8"));
  const n = (j.projects ?? []).length;
  expect(n >= 2, `backup has ${n} projects`);
  return `${n} projects, ${(fs.statSync(backup).size / 1e6).toFixed(1)} MB`;
});
await step("delete all data", async () => {
  await page.getByRole("button", { name: /Delete all data/ }).click();
  await page.getByRole("button", { name: /Delete everything/ }).click();
  await page.waitForTimeout(1500);
  await page.goto(BASE + "/projects", { waitUntil: "networkidle" });
  const left = await page.evaluate(async () => {
    const db = await new Promise((r) => { const q = indexedDB.open("tlhamosesha-projects"); q.onsuccess = () => r(q.result); });
    return new Promise((r) => { const q = db.transaction("projects").objectStore("projects").count(); q.onsuccess = () => r(q.result); });
  });
  expect(left === 0, `${left} projects left`);
});
await step("restore from backup", async () => {
  await page.goto(BASE + "/settings");
  await page.locator('input[type=file][accept*="json"]').setInputFiles(backup);
  await page.waitForTimeout(3000);
  await page.goto(projectUrl);
  await page.getByRole("tab").first().waitFor({ timeout: 20000 });
  const v = await page.getByRole("textbox", { name: "Project name" }).first().inputValue();
  expect(v === "E2E Poster", `restored project name: ${v}`);
});

// ---------------------------------------------------------------- video
let videoUrl = "";
await step("upload video and analyse", async () => {
  await page.goto(BASE + "/upload");
  await page.locator('input[type=file][accept*="video"]').first().setInputFiles(VIDEO);
  await page.waitForURL(/projects\/prj_/, { timeout: 400000 });
  videoUrl = page.url();
  await page.getByRole("tab").first().waitFor();
  const scenes = await page.getByRole("button", { name: /^Scene \d/ }).count();
  return `${scenes} scene buttons`;
});
await step("video play mode and timeline", async () => {
  await page.getByRole("button", { name: "Play", exact: true }).first().click();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: path.join(OUT, "video-play.png") });
  // The timeline is part of the reconstruction editor.
  await page.getByRole("button", { name: "Reconstruct", exact: true }).first().click();
  await page.locator("[aria-label='Timeline ruler']").first().waitFor();
  await page.screenshot({ path: path.join(OUT, "video-timeline.png") });
  await page.getByRole("button", { name: "Breakdown", exact: true }).first().click();
});
for (const [label, check] of [
  ["Lottie", (b) => expect(isJson(b) && "layers" in JSON.parse(b.toString()), "bad Lottie")],
  ["layers", (b) => expect(magic(b, "PK"), "not a ZIP")],
  ["SRT", (b) => expect(/-->/.test(b.toString()), "no cues")],
  ["\\.vtt", (b) => expect(magic(b, "WEBVTT"), "not VTT")],
])
  await step(`video export ${label.replace(/\\/g, "")}`, () => exportItem(new RegExp(label, "i"), check));
await step("video export WebM", async () => {
  await page.getByRole("button", { name: /^Export/ }).first().click();
  await page.getByRole("menuitem", { name: /Rebuilt video/i }).first().click();
  await page.getByRole("radio", { name: /WebM/ }).click();
  const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 300000 }), page.getByRole("button", { name: /Export WebM/ }).click()]);
  const file = path.join(OUT, dl.suggestedFilename());
  await dl.saveAs(file);
  const b = fs.readFileSync(file);
  expect(b[0] === 0x1a && b[1] === 0x45, "not a WebM");
  await page.keyboard.press("Escape");
  return `${(b.length / 1024).toFixed(0)} KB`;
});

await browser.close();
fs.writeFileSync(path.join(DIR, "results", "e2e.json"), JSON.stringify(results, null, 2));
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);

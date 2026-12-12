// Accessibility (axe-core, WCAG 2 A/AA), phone layout, keyboard focus and
// page weight checks against the running app.
//
//   node quality.mjs [baseUrl=http://localhost:3100]
//
// Writes eval/results/quality.json and phone screenshots to eval/results/quality/.
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const BASE = process.argv[2] ?? "http://localhost:3100";
const DIR = import.meta.dirname;
const OUT = path.join(DIR, "results", "quality");
fs.mkdirSync(OUT, { recursive: true });
const AXE = fs.readFileSync(path.join(DIR, "node_modules/axe-core/axe.min.js"), "utf8");
const PAGES = ["/", "/home", "/upload", "/projects", "/templates", "/analytics", "/downloads", "/settings", "/privacy", "/terms"];
const report = { axe: {}, phone: {}, keyboard: {}, weight: {} };
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? "/opt/pw-browsers/chromium" });

async function axe(page) {
  await page.addScriptTag({ content: AXE });
  return page.evaluate(async () => {
    const r = await window.axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] } });
    return r.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length, help: v.help, example: v.nodes[0]?.target?.join(" ") }));
  });
}

// ---------------------------------------------------------------- desktop: axe on every page + a project, in both themes
const desk = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const dp = await desk.newPage();
await dp.goto(BASE + "/upload");
await dp.locator('input[type=file][accept*="image"]').first().setInputFiles(path.join(DIR, "fixtures-real", "poster-07.png"));
await dp.waitForURL(/projects\/prj_/, { timeout: 300000 });
const project = new URL(dp.url()).pathname;
for (const theme of ["dark", "light"]) {
  await dp.goto(BASE + "/settings");
  await dp.getByRole("radio", { name: theme === "dark" ? "Dark" : "Light" }).first().click();
  for (const p of [...PAGES, project]) {
    await dp.goto(BASE + p, { waitUntil: "networkidle" });
    await dp.waitForTimeout(400);
    const v = await axe(dp);
    report.axe[`${theme} ${p.startsWith("/projects/") ? "/projects/[id]" : p}`] = v;
    const serious = v.filter((x) => x.impact === "serious" || x.impact === "critical");
    console.log(`axe ${theme.padEnd(5)} ${p.padEnd(24)} ${v.length} issues (${serious.length} serious/critical)${v.length ? ": " + v.map((x) => `${x.id}×${x.nodes}`).join(", ") : ""}`);
  }
}

// ---------------------------------------------------------------- keyboard: focus is always visible on the landing page
await dp.goto(BASE + "/", { waitUntil: "networkidle" });
const unseen = [];
for (let i = 0; i < 25; i++) {
  await dp.keyboard.press("Tab");
  const f = await dp.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return null;
    const cs = getComputedStyle(el);
    const ring = (cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0) || (cs.boxShadow && cs.boxShadow !== "none");
    return { tag: el.tagName, text: (el.textContent || el.getAttribute("aria-label") || "").trim().slice(0, 30), ring };
  });
  if (f && !f.ring) unseen.push(`${f.tag} "${f.text}"`);
}
report.keyboard = { stopsWithoutVisibleFocus: unseen };
console.log(`keyboard: ${unseen.length} of 25 tab stops without a visible focus ring${unseen.length ? ": " + unseen.slice(0, 6).join(", ") : ""}`);
await desk.close();

// ---------------------------------------------------------------- phone: no sideways scrolling, screenshots, upload works
const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1" });
const pp = await phone.newPage();
for (const p of PAGES) {
  await pp.goto(BASE + p, { waitUntil: "networkidle" });
  await pp.waitForTimeout(300);
  const o = await pp.evaluate(() => ({ sw: document.documentElement.scrollWidth, w: window.innerWidth }));
  report.phone[p] = o;
  await pp.screenshot({ path: path.join(OUT, `phone${p === "/" ? "-landing" : p.replace(/\//g, "-")}.png`) });
  console.log(`phone ${p.padEnd(12)} ${o.sw > o.w + 1 ? `SCROLLS SIDEWAYS (${o.sw}px content in ${o.w}px)` : "fits"}`);
}
await pp.goto(BASE + "/upload");
await pp.locator('input[type=file][accept*="image"]').first().setInputFiles(path.join(DIR, "fixtures-real", "poster-07.png"));
const phoneOk = await pp.waitForURL(/projects\/prj_/, { timeout: 300000 }).then(() => true).catch(() => false);
await pp.waitForTimeout(1500);
const o = await pp.evaluate(() => ({ sw: document.documentElement.scrollWidth, w: window.innerWidth }));
report.phone["/projects/[id]"] = { ...o, uploaded: phoneOk };
await pp.screenshot({ path: path.join(OUT, "phone-project.png"), fullPage: true });
console.log(`phone upload → project: ${phoneOk ? "ok" : "FAILED"}; project page ${o.sw > o.w + 1 ? "SCROLLS SIDEWAYS" : "fits"}`);
await phone.close();

// ---------------------------------------------------------------- page weight and timing (cold cache)
for (const p of ["/", "/upload", "/home"]) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  let bytes = 0;
  let js = 0;
  let requests = 0;
  page.on("response", async (r) => {
    requests++;
    const len = +(r.headers()["content-length"] ?? 0) || (await r.body().catch(() => Buffer.alloc(0))).length;
    bytes += len;
    if (/javascript/.test(r.headers()["content-type"] ?? "")) js += len;
  });
  await page.goto(BASE + p, { waitUntil: "networkidle" });
  const t = await page.evaluate(
    () =>
      new Promise((res) => {
        const nav = performance.getEntriesByType("navigation")[0];
        let lcp = 0;
        new PerformanceObserver((l) => l.getEntries().forEach((e) => (lcp = e.startTime))).observe({ type: "largest-contentful-paint", buffered: true });
        setTimeout(() => res({ ttfb: nav.responseStart, dcl: nav.domContentLoadedEventEnd, load: nav.loadEventEnd, lcp }), 500);
      }),
  );
  report.weight[p] = { requests, kb: Math.round(bytes / 1024), jsKb: Math.round(js / 1024), ...Object.fromEntries(Object.entries(t).map(([k, v]) => [k, Math.round(v)])) };
  console.log(`weight ${p.padEnd(8)} ${requests} requests, ${Math.round(bytes / 1024)} KB (${Math.round(js / 1024)} KB JS) · TTFB ${Math.round(t.ttfb)} ms · LCP ${Math.round(t.lcp)} ms · load ${Math.round(t.load)} ms`);
  await ctx.close();
}

await browser.close();
fs.writeFileSync(path.join(DIR, "results", "quality.json"), JSON.stringify(report, null, 2));

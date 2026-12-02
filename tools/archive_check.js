/*
 * Checks the "scan its field in the archive image" feature (web/js/arsiv.js) in a real browser.
 *
 *   node tools/archive_check.js <site-url> <out-dir> <id> [<id> ...] [--aladin-local=..] [--ort-local=..] [--force-wasm=1]
 *
 * IRSA requests go out through curl (and are cached in <out-dir>/irsa) so that tools/archive_check.py can
 * rebuild the same model input the training pipeline would make from the very same FITS files.
 * Writes <out-dir>/<id>.json (detections, field) and <out-dir>/<id>.f32 (model input, C×n×n float32) and a screenshot.
 */
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const run = (cmd, args) => new Promise((ok, no) => execFile(cmd, args, (e) => (e ? no(e) : ok())));

const argv = process.argv.slice(2);
const flags = Object.fromEntries(argv.filter((a) => a.startsWith("--")).map((a) => a.slice(2).split("=")));
const [url, out, ...ids] = argv.filter((a) => !a.startsWith("--"));
fs.mkdirSync(path.join(out, "irsa"), { recursive: true });

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "tr-TR" });
  await page.addInitScript(() => { window.LICH_ARCHIVE_DEBUG = true; });
  if (flags["force-wasm"] === "1") await page.addInitScript(() => { window.LICH_FORCE_WASM = true; });
  if (flags["aladin-local"]) await page.route(/^https:\/\/cdn\.jsdelivr\.net\/npm\/aladin-lite@[^/]+\/dist\/aladin\.js$/, (r) => r.fulfill({ path: flags["aladin-local"], contentType: "application/javascript" }));
  if (flags["ort-local"]) {
    await page.route(/https:\/\/cdn\.jsdelivr\.net\/npm\/onnxruntime-web@[^/]+\/dist\/.*/, (r) => {
      const f = path.join(flags["ort-local"], r.request().url().split("/dist/")[1].split("?")[0]);
      if (!fs.existsSync(f)) return r.fulfill({ status: 404, body: "not found" });
      r.fulfill({ path: f, contentType: f.endsWith(".wasm") ? "application/wasm" : "application/javascript", headers: { "access-control-allow-origin": "*" } });
    });
  }
  const log = [];
  await page.route(/^https:\/\/irsa\.ipac\.caltech\.edu\/applications\/finderchart\/servlet\/api\?/, async (r) => {
    const u = r.request().url();
    const f = path.join(out, "irsa", crypto.createHash("sha1").update(u).digest("hex").slice(0, 16) + ".fits");
    log.push({ url: u, file: f });   // in request order (= band order), before the download finishes
    if (!fs.existsSync(f)) await run("curl", ["-sfL", "--retry", "3", "-o", f + ".part", u]).then(() => fs.renameSync(f + ".part", f));
    r.fulfill({ path: f, contentType: "image/fits", headers: { "access-control-allow-origin": "*" } });
  });
  page.on("pageerror", (e) => console.log("pageerror:", e.message));
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.LichDeep && window.LichDeep.ready && window.lichspec, null, { timeout: 90000 });
  for (const id of ids) {
    log.length = 0;
    const t0 = Date.now();
    await page.evaluate((id) => window.lichspec.showDeep(window.LichDeep.byId(id)), id);
    await page.click("#btn-archive", { noWaitAfter: true, timeout: 120000 });
    await page.waitForFunction(() => document.querySelector("#archive-dialog").dataset.state !== "busy", null, { timeout: 600000 });
    const res = await page.evaluate(async () => {
      const st = document.querySelector("#archive-status");
      if (document.querySelector("#archive-result").hidden) return { error: st.textContent };
      return null;
    });
    if (res && res.error) { console.log(`- ${id}: ERROR ${res.error}`); continue; }
    // analyze once more without the UI to get the debug arrays (cached files, same result)
    const j = await page.evaluate(async (id) => {
      const r = await window.LichArchive.analyze(window.LichDeep.byId(id));
      const x = r.debug.x, n = r.n;
      const flat = new Float32Array(x.length * n * n);
      x.forEach((b, c) => flat.set(b, c * n * n));
      let bin = ""; const u8 = new Uint8Array(flat.buffer);
      for (let i = 0; i < u8.length; i += 32768) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 32768));
      return {
        n, scale: r.scale, fov: r.fov, center: r.debug.center, ms: r.ms, backend: r.backend, plates: r.plates,
        det: r.det.map((d) => ({ x: d.x, y: d.y, score: d.score, cls: d.cls, size: d.boyut_px, ratio: d.eksen_orani, match: d.match ? d.match.obj.id : null, same: d.sameClass })),
        cat: r.cat.map((c) => ({ id: c.obj.id, t: c.obj.t, x: c.x, y: c.y })), missed: r.missed.map((c) => c.obj.id), x64: btoa(bin),
      };
    }, id);
    fs.writeFileSync(path.join(out, `${id}.f32`), Buffer.from(j.x64, "base64"));
    delete j.x64;
    j.irsa = log.map((l) => l.file);
    fs.writeFileSync(path.join(out, `${id}.json`), JSON.stringify(j, null, 1));
    await page.screenshot({ path: path.join(out, `${id}.png`) });
    console.log(`- ${id}: ${j.n}px fov ${j.fov.toFixed(1)}′, ${j.det.length} found, ${j.det.filter((d) => d.match).length} matched, ${j.det.filter((d) => d.same).length} same type, missed ${j.missed.length} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    await page.evaluate(() => document.querySelector("#archive-dialog").close());
  }
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });

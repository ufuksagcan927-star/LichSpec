/*
 * LichPoltergeist — Poltergeist'in tarayıcı sürümü: yıldızın Gaia DR3 XP tayfından sıcaklık, yüzey çekimi,
 * metal bolluğu ve element oranları, her biri modelin kendi belirsizliğiyle (onnxruntime-web).
 *
 * Tayf nereden geliyor: ESA'nın Gaia arşivi tarayıcı isteklerine (CORS) kapalı. GAVO Data Center'ın
 * gdr3spec.spectra tablosu XP tayfı olan 220 milyon yıldızın hepsini tarayıcıya veriyor, ama 400–800 nm
 * arasında 10 nm adımla (41 nokta). Poltergeist v1 ise 336–1020 nm, 2 nm adım (343 nokta) bekliyor. Bu yüzden
 * sitede "Poltergeist lite" çalışır: v1'in tahminlerini ve belirsizliklerini 41 noktalık tayftan yeniden üretmeyi
 * öğrenmiş küçük bir ağ (Poltergeist reposu: lite/). Belirsizlik v1'in kendi belirsizliğini ve lite'ın v1'den
 * sapmasını birlikte içerir.
 *
 * Kartın "pg" alanı (Draugr reposu lm/tahmin_kartlari.py ile aynı biçim):
 *   {"teff": 5790, "teff_e": 70, "logg": 4.41, "logg_e": 0.1, "feh": -0.12, "feh_e": 0.07, "mg_fe": 0.05, "mg_fe_e": 0.06, ...}
 * Yalnızca güvenilir ve kullanılabilir 20 element yazılır; zayıflar (Rb, Ru, Eu, Ce, Sr, Mo, Zr, La, Nd, Sm) yazılmaz.
 */
(function (global) {
  "use strict";
  const { L } = global.LichI18n;
  const MODEL_URL = "models/poltergeist_lite.onnx";
  const META_URL = "models/poltergeist_lite.json";
  const GAVO_TAP = "https://dc.g-vo.org/tap/sync";

  // lm/tahmin_kartlari.py PG_ELEMENT: v1 testinde ±0,2 dex içinde en az %82 olanlar, test saçılmasıyla
  const PG_ELEMENT = {
    ni: 0.028, cr: 0.029, ti: 0.041, si: 0.043, mn: 0.046, ca: 0.052, v: 0.053, co: 0.053, sc: 0.054, mg: 0.056,
    na: 0.057, c: 0.059, cu: 0.065, k: 0.085, y: 0.086, n: 0.089, zn: 0.097, al: 0.099, ba: 0.103, o: 0.131,
  };
  // Eğitim yıldızları (GALAH DR4) bu aralıkta; dışındaki tahminler karta yazılmaz
  const TEFF_ARALIK = [3800, 7200];

  let hazir = null;
  /** Model ve ölçekleri yükle (bir kez; 2 MB). */
  function yukle() {
    if (hazir) return hazir;
    hazir = (async () => {
      const ort = await global.LichPhobetor.runtime();
      const [mr, jr] = await Promise.all([fetch(MODEL_URL), fetch(META_URL)]);
      if (!mr.ok || !jr.ok) throw new Error(L("Poltergeist modeli indirilemedi.", "The Poltergeist model could not be downloaded."));
      const meta = await jr.json();
      const session = await ort.InferenceSession.create(new Uint8Array(await mr.arrayBuffer()),
        { executionProviders: ["wasm"], graphOptimizationLevel: "all" });
      return { ort, session, meta };
    })();
    hazir.catch(() => { hazir = null; });
    return hazir;
  }

  /** GAVO TAP CSV'sinden "[1.2e-18, …]" dizilerini oku. Dönüş: Map(source_id → {flux, err}). */
  function parseGavo(text) {
    const out = new Map();
    const lines = text.split(/\r?\n/).filter((l) => l && !l.startsWith("#") && !/^\s/.test(l));
    for (const ln of lines.slice(1)) {
      const m = ln.match(/^(\d+),"?\[([^\]]*)\]"?,"?\[([^\]]*)\]"?/);
      if (!m) continue;
      const arr = (s) => s.split(",").map((x) => parseFloat(x));
      out.set(m[1], { flux: arr(m[2]), err: arr(m[3]) });
    }
    return out;
  }

  const tayfOnbellek = new Map();   // source_id → Promise<{flux, err} | null>
  /** Bir yıldızın XP tayfı (GAVO gdr3spec, 400–800 nm, 41 nokta). Tayfı yoksa null. */
  function tayf(sourceId) {
    const id = String(sourceId || "").replace(/\D/g, "");
    if (!id) return Promise.resolve(null);
    if (tayfOnbellek.has(id)) return tayfOnbellek.get(id);
    const p = (async () => {
      const q = `SELECT source_id, flux, flux_error FROM gdr3spec.spectra WHERE source_id = ${id}`;
      const url = `${GAVO_TAP}?REQUEST=doQuery&LANG=ADQL&FORMAT=csv&QUERY=${encodeURIComponent(q)}`;
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 60000);
      try {
        const r = await fetch(url, { signal: ctl.signal });
        if (!r.ok) throw new Error(`GAVO HTTP ${r.status}`);
        return parseGavo(await r.text()).get(id) || null;
      } finally { clearTimeout(t); }
    })();
    tayfOnbellek.set(id, p);
    p.catch(() => tayfOnbellek.delete(id));
    return p;
  }

  /** Eğitimdeki girdi: log(F / ortalama F) ve göreli hata, kanal başına ölçeklenmiş. */
  function girdi(flux, err, meta) {
    const n = flux.length;
    if (n !== meta.dalgaboyu_nm.length) return null;
    if (!flux.every(Number.isFinite) || !err.every(Number.isFinite)) return null;
    const ort = flux.reduce((a, b) => a + b, 0) / n;
    if (!(ort > 0)) return null;
    const x = new Float32Array(2 * n);
    for (let i = 0; i < n; i++) {
      x[i] = (Math.log(Math.max(flux[i] / ort, 1e-3)) - meta.xmu[0]) / meta.xsd[0];
      x[n + i] = (Math.min(Math.max(err[i] / Math.max(Math.abs(flux[i]), 1e-30), 0), 5) - meta.xmu[1]) / meta.xsd[1];
    }
    return x;
  }

  const r2 = (x) => Math.round(x * 100) / 100;

  /**
   * Yıldızın Poltergeist tahmini.
   * Dönüş: { durum: "tamam", pg, tum, aralikDisi } | { durum: "tayf_yok" }
   *   pg: kartın "pg" alanı (aralık dışındaysa null), tum: 33 çıktının hepsi [{ad, deger, hata}].
   */
  // Aynı yıldız için tek iş (Gaia yıldızının kartı önce yarım, sonra tam bilgiyle iki kez çizilir) ve
  // onnxruntime-web aynı oturumda aynı anda iki run() kabul etmez ("Session already started"): sıraya konur.
  const sonuc = new Map();
  let sira = Promise.resolve();
  function tahmin(sourceId) {
    const id = String(sourceId || "").replace(/\D/g, "");
    if (!sonuc.has(id)) {
      const p = tahminEt(id);
      sonuc.set(id, p);
      p.catch(() => sonuc.delete(id));
    }
    return sonuc.get(id);
  }
  async function calistir(m, feeds) {
    const is = sira.then(() => m.session.run(feeds));
    sira = is.catch(() => {});
    return is;
  }

  async function tahminEt(sourceId) {
    const [sp, m] = await Promise.all([tayf(sourceId), yukle()]);
    if (!sp) return { durum: "tayf_yok" };
    const x = girdi(sp.flux, sp.err, m.meta);
    if (!x) return { durum: "tayf_yok" };
    const n = m.meta.dalgaboyu_nm.length;
    const o = await calistir(m, { x: new m.ort.Tensor("float32", x, [1, 2, n]) });
    const mean = o.mean.data, lv = o.logvar.data, { mu, sd, targets } = m.meta;
    const tum = targets.map((ad, j) => ({ ad, deger: mean[j] * sd[j] + mu[j], hata: Math.exp(0.5 * lv[j]) * sd[j] }));
    const by = Object.fromEntries(tum.map((t) => [t.ad, t]));
    // Tayfın rengi eğitim yıldızlarınınkinin dışındaysa (ör. kırmızı cüce, sıcak mavi yıldız, tozla çok kızarmış
    // yıldız) model bilmediği bir şeye bakıyordur: tahmin gösterilir ama güvenilir sayılmaz, karta yazılmaz.
    const ort = (a, b) => sp.flux.slice(a, b).reduce((x, y) => x + y, 0) / (b - a);
    const renk = Math.log10(ort(35, 41) / ort(2, 8));
    const [r0, r1] = (m.meta.renk && m.meta.renk.aralik) || [-Infinity, Infinity];
    const aralikDisi = !(by.teff.deger >= TEFF_ARALIK[0] && by.teff.deger <= TEFF_ARALIK[1]) || !(renk >= r0 && renk <= r1);
    let pg = null;
    if (!aralikDisi) {
      pg = {
        teff: Math.round(by.teff.deger), teff_e: Math.round(by.teff.hata),
        logg: r2(by.logg.deger), logg_e: r2(by.logg.hata),
        feh: r2(by.fe_h.deger), feh_e: r2(by.fe_h.hata),
      };
      for (const el of Object.keys(PG_ELEMENT)) {
        const t = by[`${el}_fe`];
        if (t) { pg[`${el}_fe`] = r2(t.deger); pg[`${el}_fe_e`] = r2(t.hata); }
      }
    }
    return { durum: "tamam", pg, tum, aralikDisi, tayf: sp, dalgaboyu: m.meta.dalgaboyu_nm };
  }

  // ---- Draugr şablon cümleleri (lm/tahmin_kartlari.py pg_cumleler ile aynı) ----
  const SEMBOL = (k) => k[0].toUpperCase() + k.slice(1);
  function sayi(x, nd, dil) {
    const s = Number(x).toLocaleString("en-US", { minimumFractionDigits: nd, maximumFractionDigits: nd });
    return dil === "tr" ? s.replace(/,/g, "_").replace(/\./g, ",").replace(/_/g, ".") : s;
  }
  function metal(feh, dil) {
    const tr = dil === "tr";
    if (feh > 0.15) return tr ? "Güneş'ten daha metal zengin" : "richer in metals than the Sun";
    if (feh >= -0.15) return tr ? "Güneş'e benzer metal bolluğunda" : "about as rich in metals as the Sun";
    if (feh >= -0.5) return tr ? "Güneş'ten biraz metal fakir" : "slightly poorer in metals than the Sun";
    return tr ? "Güneş'e göre belirgin biçimde metal fakir" : "clearly poorer in metals than the Sun";
  }
  /** [[tr, en], …] */
  function cumleler(pg) {
    const out = [];
    const ik = (k, nd) => [sayi(pg[k], nd, "tr"), sayi(pg[k], nd, "en")];
    if (pg.teff != null) {
      const [t, e] = [ik("teff", 0), ik("teff_e", 0)];
      out.push([`Poltergeist, Gaia XP tayfından yüzey sıcaklığını ${t[0]} ± ${e[0]} K olarak tahmin ediyor.`,
        `From the Gaia XP spectrum, Poltergeist estimates its surface temperature at ${t[1]} ± ${e[1]} K.`]);
    }
    if (pg.logg != null) {
      const [g, e] = [ik("logg", 2), ik("logg_e", 2)];
      out.push([`Poltergeist'e göre yüzey çekimi log g = ${g[0]} ± ${e[0]}.`, `Poltergeist gives its surface gravity as log g = ${g[1]} ± ${e[1]}.`]);
    }
    if (pg.feh != null) {
      const [f, e] = [ik("feh", 2), ik("feh_e", 2)];
      out.push([`Poltergeist'in tahminiyle metal bolluğu [Fe/H] = ${f[0]} ± ${e[0]} → ${metal(pg.feh, "tr")}.`,
        `Poltergeist puts its metallicity at [Fe/H] = ${f[1]} ± ${e[1]} → ${metal(pg.feh, "en")}.`]);
    }
    const els = Object.keys(pg).filter((k) => k.endsWith("_fe") && k !== "feh").map((k) => k.slice(0, -3));
    if (els.length) {
      const yaz = (d) => els.map((x) => `[${SEMBOL(x)}/Fe] = ${sayi(pg[`${x}_fe`], 2, d)} ± ${sayi(pg[`${x}_fe_e`], 2, d)}`).join(", ");
      out.push([`Poltergeist'in tahmin ettiği element oranları: ${yaz("tr")}.`, `Element ratios estimated by Poltergeist: ${yaz("en")}.`]);
    }
    return out;
  }

  global.LichPoltergeist = { tahmin, tayf, yukle, cumleler, parseGavo, girdi, PG_ELEMENT, TEFF_ARALIK };
})(window);

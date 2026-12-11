/*
 * LichDraugrLM — Draugr dil modeliyle yıldız kartı sohbeti, tarayıcıda (onnxruntime-web).
 *
 * Model: Draugr v0.1 (42 milyon parametre, sıfırdan eğitildi; Draugr reposu, lm/). lm/onnx_aktar.py ile
 * önbellekli (KV cache) ONNX'e çevrildi, ağırlıklar int8. Sözlük: SentencePiece BPE (32 bin parça), burada
 * JavaScript ile yeniden yazıldı; Python'daki sentencepiece ile aynı parçaları verdiği denendi.
 *
 * Kurallar Python sürümüyle (lm/sohbet.py) aynı:
 *   - selam ya da yıldızla ilgisiz soru → model çalıştırılmaz, hazır cevap (lm/denetim.py konu_disi);
 *   - her cevap data/verify.py (kartta olmayan sayı) ve lm/denetim.py (dil, parantez, kartta olmayan konu)
 *     denetiminden geçer; geçmezse yeniden üretilir, 4 denemede de geçmezse cevap gösterilmez.
 *
 * Model yalnızca kullanıcı "indir" dediğinde iner ve tarayıcının önbelleğinde (Cache Storage) saklanır.
 * Hiçbir soru ya da kart bir sunucuya gönderilmez.
 */
(function (global) {
  "use strict";

  const MODEL_URL = "models/draugr.onnx";
  const VOCAB_URL = "models/draugr_sozluk.json";
  const CACHE = "lichspec-draugr-v2"; // model değişince sürüm artırılır, eski kopya kullanılmaz
  const BOYUT_MB = 43;
  const KART = "<|kart|>", SORU = "<|soru|>", CEVAP = "<|cevap|>", SON = "<|son|>";
  // YENI: cevap sınırı (Draugr lm/sohbet.py ile aynı, 900 parça; 20 elementli Poltergeist satırı 200'de kesiliyordu).
  // YEDEK: geçmiş kısaltılırken cevaba bırakılan en az yer (kart hiç kısaltılmaz).
  const BLOK = 1024, YENI = 900, YEDEK = 320, DENEME = 4, TOP_K = 40;
  const KATMAN = 8, BAS = 8, BAS_BOYU = 64;

  // ------------------------------------------------------------------ Python düzenli ifade yardımcıları
  // Python'un \b'si Unicode harfleri de sözcük sayar; JavaScript'inki yalnız ASCII. Aynısı:
  const W = "[\\p{L}\\p{N}_]";
  const B = `(?:(?<=${W})(?!${W})|(?<!${W})(?=${W}))`;
  const re = (src, flags = "") => new RegExp(src.replace(/\\b/g, B), flags + "u");
  const KELIME = /[\p{L}\p{Nl}\p{No}]+(?:'[a-z]+)?/gu; // Python: [^\W\d_]+(?:'[a-z]+)?
  const kelimeler = (t) => t.match(KELIME) || [];

  // ------------------------------------------------------------------ parçalayıcı (SentencePiece BPE)
  /**
   * SentencePiece BPE kodlaması (bpe_model.cc): metin "▁"lı karakterlere bölünür, sohbet işaretleri ve "\n" tek
   * parça olarak ayrılır; sonra sözlükte bulunan komşu çiftlerden puanı en yüksek olanı (eşitlikte soldaki)
   * birleştirilir. Sözlükte olmayan karakter UTF-8 baytlarına (<0xNN>) düşer. Puan = sözlükteki sıra.
   */
  class Parcalayici {
    constructor(sozluk) {
      this.parca = sozluk.parcalar;
      this.tur = sozluk.turler; // 1 normal, 2 bilinmeyen, 3 denetim, 4 kullanıcı, 6 bayt
      this.id = new Map();
      this.ozel = [];
      this.bayt = new Array(256);
      this.parca.forEach((p, i) => {
        const t = this.tur[i];
        if (t === 1) this.id.set(p, i);
        else if (t === 4) this.ozel.push([p, i]);
        else if (t === 6) this.bayt[parseInt(p.slice(3, 5), 16)] = i;
      });
      this.ozel.sort((a, b) => b[0].length - a[0].length);
      this.unk = this.tur.indexOf(2);
    }

    encode(metin) {
      const s = metin.replace(/ /g, "\u2581");
      // ilk semboller: [metin, donuk_mu (kullanıcı işareti), kimlik]
      const sem = [];
      for (let i = 0; i < s.length;) {
        const oz = this.ozel.find(([p]) => s.startsWith(p, i));
        if (oz) { sem.push({ p: oz[0], f: true, id: oz[1] }); i += oz[0].length; continue; }
        const c = String.fromCodePoint(s.codePointAt(i));
        sem.push({ p: c, f: false });
        i += c.length;
      }
      // birleştirme: her adımda en iyi çift (küçük kimlik = yüksek puan; eşitlikte soldaki)
      for (;;) {
        let en = -1, enId = Infinity;
        for (let i = 0; i + 1 < sem.length; i++) {
          if (sem[i].f || sem[i + 1].f) continue;
          const id = this.id.get(sem[i].p + sem[i + 1].p);
          if (id !== undefined && id < enId) { enId = id; en = i; }
        }
        if (en < 0) break;
        sem.splice(en, 2, { p: sem[en].p + sem[en + 1].p, f: false });
      }
      const out = [];
      for (const x of sem) {
        if (x.f) { out.push(x.id); continue; }
        const id = this.id.get(x.p);
        if (id !== undefined) { out.push(id); continue; }
        for (const b of new TextEncoder().encode(x.p)) out.push(this.bayt[b] ?? this.unk);
      }
      return out;
    }

    decode(ids) {
      const parcalar = [];
      let baytlar = [];
      const bosalt = () => {
        if (baytlar.length) parcalar.push(new TextDecoder().decode(new Uint8Array(baytlar)));
        baytlar = [];
      };
      for (const i of ids) {
        const t = this.tur[i], p = this.parca[i];
        if (t === 6) { baytlar.push(parseInt(p.slice(3, 5), 16)); continue; }
        bosalt();
        if (t === 3) continue;
        parcalar.push(t === 2 ? " \u2047 " : p);
      }
      bosalt();
      return parcalar.join("").replace(/\u2581/g, " ");
    }
  }

  // ------------------------------------------------------------------ data/verify.py
  const NUM = /[-−]?\d{1,3}(?:[.,]\d{3})+(?!\d)(?:[.,]\d+)?|[-−]?\d+(?:[.,]\d+)?/g;

  function parseNum(tok) {
    const t = tok.replace(/−/g, "-");
    if (/^-?\d{1,3}(?:\.\d{3})+(?:,\d+)?$/.test(t)) return [parseFloat(t.replace(/\./g, "").replace(",", "."))];
    if (/^-?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(t)) return [parseFloat(t.replace(/,/g, ""))];
    if (t.includes(",")) return [parseFloat(t.replace(/,/g, ".")), parseFloat(t.replace(/,/g, ""))];
    if (/^-?\d{1,3}\.\d{3}$/.test(t)) return [parseFloat(t), parseFloat(t.replace(/\./g, ""))];
    return [parseFloat(t)];
  }

  function numbers(text) {
    const out = [];
    for (const m of text.matchAll(NUM)) {
      let vals = parseNum(m[0]);
      if (vals.some((v) => !isFinite(v))) continue;
      const a = m.index, e = a + m[0].length;
      // "%46" / "46%" yalnızca oran olarak (0,46) okunur: "~%5" çıplak 5 gibi sayılmaz (Draugr #9)
      if ((text.slice(Math.max(0, a - 2), a) + text.slice(e, e + 2)).includes("%")) vals = vals.map((x) => x / 100);
      out.push([m[0], vals, a]);
    }
    return out;
  }

  function* walk(x) {
    if (x === null || x === undefined || typeof x === "boolean") return;
    if (typeof x === "number") { yield x; return; }
    if (typeof x === "string") { for (const [, vals] of numbers(x)) yield* vals; return; }
    if (Array.isArray(x)) { for (const v of x) yield* walk(v); return; }
    if (typeof x === "object") {
      for (const [k, v] of Object.entries(x)) {
        if (k.endsWith("_pct") && typeof v === "number") yield v / 100; // *_pct alanları oran olarak da
        yield* walk(v);
      }
    }
  }

  /** Metinde olup kartta olmayan sayılar (boş = geçti). data/verify.py check_numbers ile aynı. */
  function checkNumbers(text, facts) {
    const known = new Set(walk(facts));
    // Eksi işaretli değerler işaretsiz yazılabilir; ancak ondalıksız küçük bir sayı ("5 kat") mutlak kadir
    // -5,1 gibi bir değerle işaretsiz eşleşmez.
    const isaretsiz = new Set([...known].filter((v) => v < 0).map((v) => Math.abs(v)));
    const hepsi = new Set([...known, ...isaretsiz]);
    const bad = [];
    for (const [tok, cands, bas] of numbers(text)) {
      let ok = false;
      // Ad parçası olan küçük sayılar ("Gaia DR3", "M2") serbest. Tek başına duran küçük sayılar
      // ("~%5", "3 kat", "0.00") ölçüm gibi okunur, kartta olmalıdır (Draugr #8).
      const adParcasi = bas > 0 && /\p{L}/u.test(text[bas - 1]);
      const son = bas + tok.length;
      const yuzde = (text.slice(Math.max(0, bas - 2), bas) + text.slice(son, son + 2)).includes("%");
      for (const v of cands) {
        if (adParcasi && v < 10 && v === Math.trunc(v)) ok = true;
        // yazılan basamak sayısına göre yuvarlama payı: "22" → ±0,5, "0,45" → ±0,005
        const m = tok.match(/[.,](\d{1,2})$/);
        const dec = m && !/\d[.,]\d{3}$/.test(tok) ? m[1].length : 0;
        const aday = dec === 0 && Math.abs(v) < 10 ? known : hepsi;
        for (const k of aday) {
          const tol = Math.max((0.5 * 10 ** -dec) / (yuzde ? 100 : 1), Math.abs(k) * 0.006) * 1.001;
          if (Math.abs(v - k) <= tol || (v < 1 && Math.abs(v - k) <= 0.005 * 1.001)) { ok = true; break; }
        }
        if (ok) break;
      }
      if (!ok) bad.push(tok);
    }
    return bad;
  }

  // ------------------------------------------------------------------ lm/denetim.py
  // "feh" ve "<el>_fe": Poltergeist tahmini (kartta "pg" altında)
  const KIMYA = ["mh", "mh_s", "fem", "alpha", "ca", "si", "ti", "mg", "feh",
    ...["ni", "cr", "ti", "si", "mn", "ca", "v", "co", "sc", "mg", "na", "c", "cu", "k", "y", "n", "zn", "al", "ba", "o"].map((e) => `${e}_fe`)];
  const KONULAR = [
    ["takimyildiz", re("takımyıldızında|constellation [A-Z]"), ["con"]],
    ["kimya", re("\\[M/H\\]|\\[[A-Z][a-z]?/Fe\\]|metal|Kimyasal yapı|element oranları|Chemical make-up|element ratios"), KIMYA],
    ["evrim", re("FLAME|evrim modeli \\(|evolution model \\("), ["lumf", "mass", "age"]],
    ["kutle", re("Güneş kütlesi|solar mass"), ["mass", "kutle_milyar", "sfr"]],
    ["yas", re("milyar yıllık bir yaş|age of about"), ["age"]],
    ["yaricap", re("yarıçapı|radius"), ["rad", "yaricap_yaysn"]],
    ["poltergeist", re("Poltergeist"), ["pg"]],
    ["phobetor", re("Phobetor"), ["kaynak"]],
    ["hiz", re("yaklaşıyor|uzaklaşıyor|approaching us|moving away from us|km/s"), ["rv"]],
    ["es", re("RUWE|eşi olabilir|unseen companion"), ["ruwe"]],
    ["degisken", re("parlaklığında değişim|changes in this star's brightness"), ["var"]],
    ["uzaklik", re("ışık yılı|light years?\\b|parsek|parsecs?\\b"), ["dist_ly", "dist_pc"]],
  ];
  const YOKLAR = [
    [re("güvenilir bir uzaklık ölçümü yok|no reliable distance"), ["dist_ly", "dist_pc"]],
    [re("ölçülmüş bir yüzey sıcaklığı yok|no measured surface temperature"), ["teff"]],
    [re("yarıçapı için bir ölçüm yok|has no radius"), ["rad"]],
    [re("kütle değeri yok|gives no mass"), ["mass"]],
    [re("yıldızın yaşı yok|gives no age"), ["age"]],
    [re("kimyasal yapıya dair bir ölçüm yok|no measurement of its chemical"), KIMYA],
    [re("dikine hız ölçümü yok|no radial velocity"), ["rv"]],
    [re("değişen yıldız işareti yok|does not flag it as a variable"), ["var"]],
    [re("takımyıldızı yazmıyor|does not give this star's constellation"), ["con"]],
    [re("eşe işaret eden bir bulgu yok|points to an unseen companion"), []],
    [re("kartta Poltergeist tahmini yok|no Poltergeist estimate"), ["pg"]],
    [re("kart bunu söylemiyor|the card doesn't say"), []],
    [re("uzaklık tahmini yok|no distance estimate"), ["z"]],
    [re("kütle tahmini yok|no mass estimate"), ["kutle_milyar"]],
  ];
  const EN_K = new Set(("the is its it you are about as in of and this than times star light years sun's looking gives card has no does not away rich " +
    "how what what's which why who do can much many far hot big old temperature distance size brightness colour color metallicity tell me hello hi " +
    "hey good evening morning describe summarise give write recommend joke weather").split(" "));
  const TR_K = new Set(("bu bir ve yok kartta yıldız yıldızın yaklaşık uzakta katı göre ne kaç mı mi mu mü kadar nasıl hangi var yıldızı neyden çift " +
    "uzak uzaklığı sıcak sıcaklığı adı rengi boyutu anlat merhaba selam neden parlak parsek kelvin renk biçimi bunlar kesin").split(" "));
  const TR_HARF = /[çğıöşüÇĞİÖŞÜ]/g;
  const TR_OZEL = /[ğışĞİŞ]/;

  function anahtarlar(facts, out = new Set()) {
    if (facts && typeof facts === "object" && !Array.isArray(facts)) {
      for (const [k, v] of Object.entries(facts)) {
        if (v !== null && v !== undefined && v !== "") out.add(k);
        anahtarlar(v, out);
      }
    }
    return out;
  }

  function* metinler(facts) {
    if (typeof facts === "string") { yield facts; return; }
    if (facts && typeof facts === "object" && !Array.isArray(facts)) for (const v of Object.values(facts)) yield* metinler(v);
  }

  /** Metnin dili. İpucu yoksa (ör. "Hello") Python'daki gibi "tr"; site bunun yerine kendi dilini verebilir. */
  function dil(metin, esitte = "tr") {
    const kel = kelimeler(metin.toLowerCase());
    const tr = kel.filter((k) => TR_K.has(k)).length + 2 * (metin.match(TR_HARF) || []).length;
    const en = kel.filter((k) => EN_K.has(k)).length;
    return tr === en ? esitte : tr > en ? "tr" : "en";
  }

  function sorunlar(cevap, soru, facts, esitte = "tr") {
    const vr = anahtarlar(facts);
    if (!/^[A-Z][A-Za-z]{2}$/.test(String(facts.con ?? ""))) vr.delete("con");
    const s = [];
    let temiz = cevap;
    for (const m of metinler(facts)) if (m.length > 1) temiz = temiz.split(m).join(" ");
    const hedef = dil(soru, esitte);
    const kel = kelimeler(temiz.toLowerCase());
    if (hedef === "tr" && kel.filter((k) => EN_K.has(k)).length >= 3) s.push("dil: Türkçe cevapta İngilizce");
    if (hedef === "en" && (TR_OZEL.test(temiz) || kel.filter((k) => TR_K.has(k)).length >= 2)) s.push("dil: İngilizce cevapta Türkçe");
    for (const [a, b] of ["()", "[]"]) {
      if (cevap.split(a).length !== cevap.split(b).length) { s.push("parantez kapanmamış"); break; }
    }
    const var_ = (gerek) => gerek.some((k) => vr.has(k));
    for (const cumle of cevap.split(/(?<=[.!?])\s+|\n/u)) {
      if (YOKLAR.some(([p]) => p.test(cumle))) continue;
      for (const [ad, p, gerek] of KONULAR) if (p.test(cumle) && !var_(gerek)) s.push(`kartta olmayan konu: ${ad}`);
    }
    for (const [p, gerek] of YOKLAR) if (p.test(cevap) && var_(gerek)) s.push("kartta olan bir şeye 'yok' dedi");
    return s;
  }

  const SELAM = re("^\\W*(merhaba|selam|selamlar|günaydın|iyi (akşamlar|günler|geceler)|nasılsın|naber|kimsin|sen kimsin|" +
    "hello|hi|hey|good (morning|evening)|how are you|who are you)\\b", "i");
  const YILDIZ = re(
    "yıldız|kart|uzak|ışı|sıcak|derece|kelvin|parla|kadir|büyük|boyut|yarıçap|kütle|ağır|yaş|metal|kimya|neyden|oluş|" +
    "yaklaş|hız|\\beşi\\b|çift|değiş|takımyıldız|tayf|\\btürü?\\b|görebil|görün|görül|gökyüzü|çıplak göz|" +
    "^\\W*anlat\\b|, anlat|(yıldızı|cismi|bunu|kartı) anlat|özetle|bahset|\\badı\\b|adını|isim|güneş|nasıl bir|" +
    "ne biliniyor|^\\W*(bu|bu cisim) ne\\b|^\\W*ne bu\\b|içinde ne|parsek|rengi|" +
    "gezegen|patla|renk|kırmızı|mavi|teleskop|gitmek|ulaş|kara delik|galaksi|kuasar|bulutsu|küme|sarmal|cisim|" +
    "nesne|poltergeist|phobetor|çekim|log g|ölçüm|tahmin|kesin|biçim|şekl|sonunda ne|" +
    "\\bstar|\\bcard|\\bfar\\b|distance|light|\\bhot|temperature|bright|magnitude|\\bbig|size|radius|mass|\\bold\\b|" +
    "\\bage\\b|luminos|metal|made of|chemical|moving|velocity|companion|binary|variable|constellation|spectral|\\btype|" +
    "\\bsee\\b|naked eye|visible|\\bsky|describe|summar|called|named|\\bname\\b|tell me about|tell me more|tell me what|" +
    "\\bsun\\b|what kind|what is known|^\\W*what is this|what's in it|parsec|planet|explode|colou?r|telescope|" +
    "\\blife\\b|black hole|galax|quasar|nebula|cluster|spiral|object|spectrum|gravity|estimate|measured|values|" +
    "numbers|shape|look like|\\bform|get there|redshift|kırmızıya kay|travel|what will happen|become", "i");

  /** null: yıldız sorusu (model çalışır). Yoksa gösterilecek hazır cevap. */
  function konuDisi(soru, esitte = "tr") {
    const tr = dil(soru, esitte) === "tr";
    // Python'un re.I'si "I"yı "ı" ile de eşler; JavaScript'te Türkçe küçük harfe çevrilmiş hali de denenir
    if (YILDIZ.test(soru) || YILDIZ.test(soru.toLocaleLowerCase("tr"))) return null;
    if (SELAM.test(soru)) {
      return tr ? "Merhaba! Ben Draugr. Karttaki yıldızı anlatabilirim: uzaklığını, sıcaklığını, büyüklüğünü ya da nasıl bir yıldız olduğunu sorabilirsin."
        : "Hello! I'm Draugr. I can tell you about the star on this card: ask how far away, how hot or how big it is, or what kind of star it is.";
    }
    return tr ? "Ben yalnızca bu yıldızın kartı hakkında konuşabiliyorum. Örneğin \"Ne kadar uzak?\" ya da \"Bu nasıl bir yıldız?\" diye sorabilirsin."
      : "I can only talk about the star on this card. You could ask, for example, \"How far away is it?\" or \"What kind of star is it?\"";
  }

  // ------------------------------------------------------------------ kart (data/narrate_batch.js + lm/sohbet_verisi.py)
  const r = (x, n) => (x == null || !isFinite(x) ? undefined : +Number(x).toPrecision(n));
  const KEEP = ["name", "desig", "con", "hip", "gaia", "v", "bv", "g", "bprp", "plx", "eplx", "sp", "teff", "logg", "mh",
    "rad", "teff_s", "logg_s", "mh_s", "fem", "alpha", "ca", "mg", "si", "ti", "rv", "ruwe", "lumf", "mass", "age", "var"];

  /** Modelin eğitimde gördüğü olgular: yıldızın ölçülen alanları + Draugr'un türettikleri (narrate_batch.js facts). */
  function facts(s, d) {
    const f = {};
    for (const k of KEEP) if (s[k] != null && s[k] !== "") f[k] = s[k];
    if (s._spec_skip) f.spec_dropped = s._spec_skip.why;
    const dv = {
      dist_pc: r(d.dist_pc, 4), dist_ly: r(d.dist_ly, 4), dist_err_pct: r(d.dist_err_pct, 3), dist_uncertain: d.dist_uncertain || undefined,
      absmag: r(d.absmag, 4), lum_v_sun: r(d.lum_sun, 4), teff: r(d.teff, 5), teff_from_colour: d.teff_est || undefined,
      cls: d.cls || undefined, cls_from_teff: d.cls_est || undefined, lum_class: d.lum ? d.lum.code : undefined,
      lum_class_from_logg: d.lum && d.lum.logg ? true : undefined, mh: r(d.mh, 3), X: r(d.X, 3), Y: r(d.Y, 3), Z: r(d.Z, 3),
    };
    f.derived = Object.fromEntries(Object.entries(dv).filter(([, v]) => v !== undefined));
    // Poltergeist tahmini (web/js/poltergeist.js; Draugr lm/tahmin_kartlari.py ile aynı biçim), eğitimdeki gibi en sonda
    if (s.pg) f.pg = { ...s.pg };
    return f;
  }

  // Python'un round(x, n)'i: tam ortadaki değerde çifte yuvarlar (toPrecision yukarı yuvarlar)
  function pyRound(x, n) {
    let s = n >= 0 ? x.toFixed(Math.min(n, 100)) : String(Math.round(x / 10 ** -n) * 10 ** -n);
    if (n >= 0 && n <= 20) {
      const step = 10 ** -n;
      const lo = Math.floor(x / step), frac = x / step - lo;
      if (frac === 0.5 && Number.isFinite(lo) && isTie(x, n)) s = ((lo % 2 === 0 ? lo : lo + 1) * step).toFixed(n);
    }
    return parseFloat(s);
  }
  // x ondalıkta tam olarak iki n-basamaklı sayının ortası mı? (ikilik gösterimde kesin)
  function isTie(x, n) {
    const ex = exactDecimal(x);
    const [, frac = ""] = ex.split(".");
    return frac.length === n + 1 && frac.endsWith("5");
  }
  // double'ın kesin ondalık açılımı (ikilik kesir her zaman sonlu ondalıktır)
  function exactDecimal(x) {
    const neg = x < 0; x = Math.abs(x);
    let e = 0;
    while (!Number.isInteger(x) && e < 1100) { x *= 2; e++; }
    let N = BigInt(x);
    if (e === 0) return (neg ? "-" : "") + N.toString();
    N *= 5n ** BigInt(e); // x/2^e = N·5^e/10^e
    let str = N.toString().padStart(e + 1, "0");
    str = `${str.slice(0, -e)}.${str.slice(-e)}`.replace(/0+$/, "").replace(/\.$/, "");
    return (neg ? "-" : "") + str;
  }

  /** Python'un float repr'i (json.dumps böyle yazar). */
  function pyFloat(x) {
    if (!isFinite(x)) return x > 0 ? "Infinity" : x < 0 ? "-Infinity" : "NaN";
    if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
    const [mant, ex] = x.toExponential().split("e");
    const e = +ex;
    if (e < -4 || e >= 16) {
      const m = mant.includes(".") ? mant : mant + ".0";
      return `${m.replace(/\.0$/, "")}e${e < 0 ? "-" : "+"}${String(Math.abs(e)).padStart(2, "0")}`;
    }
    const s = String(x);
    return s.includes(".") || s.includes("e") ? s : s + ".0";
  }

  /** lm/sohbet_verisi.py kart_girdisi: "origin" atılır, ondalıklar 4 anlamlı basamağa iner, kısa JSON. */
  function kartGirdisi(f) {
    const yaz = (v) => {
      if (v === null || v === undefined) return "null";
      if (typeof v === "boolean") return v ? "true" : "false";
      if (typeof v === "string") return JSON.stringify(v);
      if (typeof v === "number") {
        if (Number.isInteger(v)) return String(v); // JSON'da tam sayı → Python int, olduğu gibi kalır
        const rr = pyRound(v, 3 - Math.floor(Math.log10(Math.abs(v))));
        if (Number.isInteger(rr) && Math.abs(rr) >= 1000) return String(rr);
        return pyFloat(rr);
      }
      if (Array.isArray(v)) return `[${v.map(yaz).join(",")}]`;
      return `{${Object.entries(v).filter(([k]) => k !== "origin").map(([k, x]) => `${JSON.stringify(k)}:${yaz(x)}`).join(",")}}`;
    };
    return yaz(f);
  }

  // ------------------------------------------------------------------ indirme ve önbellek
  async function getir(url, onProgress, etiket) {
    let cache = null;
    try { cache = await caches.open(CACHE); } catch (e) { cache = null; }
    if (cache) {
      const hit = await cache.match(url);
      if (hit) return new Uint8Array(await hit.arrayBuffer());
    }
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${etiket}: HTTP ${res.status}`);
    const total = +(res.headers.get("content-length") || 0);
    let buf;
    if (res.body && res.body.getReader) {
      const reader = res.body.getReader(), parts = [];
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        got += value.length;
        onProgress && onProgress(got, total);
      }
      buf = new Uint8Array(got);
      let o = 0;
      for (const p of parts) { buf.set(p, o); o += p.length; }
    } else buf = new Uint8Array(await res.arrayBuffer());
    if (cache) {
      try { await cache.put(url, new Response(buf, { headers: { "content-type": "application/octet-stream" } })); } catch (e) { /* yer yoksa önbelleksiz devam */ }
    }
    return buf;
  }

  /** Model daha önce indirilip saklandı mı? (düğme yerine doğrudan soru kutusu göstermek için) */
  async function indirildi() {
    try {
      const cache = await caches.open(CACHE);
      return !!(await cache.match(MODEL_URL)) && !!(await cache.match(VOCAB_URL));
    } catch (e) { return false; }
  }

  // ------------------------------------------------------------------ model
  let hazir = null;

  /** Modeli ve sözlüğü yükle (bir kez). onProgress(indirilen, toplam) indirme sırasında çağrılır. */
  function yukle(onProgress) {
    if (hazir) return hazir;
    hazir = (async () => {
      const ort = await global.LichPhobetor.runtime();
      const [model, sozluk] = await Promise.all([
        getir(MODEL_URL, onProgress, "Draugr modeli"),
        getir(VOCAB_URL, null, "Draugr sözlüğü"),
      ]);
      const sp = new Parcalayici(JSON.parse(new TextDecoder().decode(sozluk)));
      const session = await ort.InferenceSession.create(model, { executionProviders: ["wasm"], graphOptimizationLevel: "all" });
      return { ort, sp, session, son: sp.ozel.find(([p]) => p === SON)[1] };
    })();
    hazir.catch(() => { hazir = null; });
    return hazir;
  }

  function onek(sp, kart, gecmis, soru) {
    let ids = sp.encode(`${KART}${kart}\n`);
    for (const [q, c] of gecmis) ids = ids.concat(sp.encode(`${SORU}${q}\n${CEVAP}`), sp.encode(`${c}${SON}`), sp.encode("\n"));
    return ids.concat(sp.encode(`${SORU}${soru}\n${CEVAP}`));
  }

  function ornekle(logit, sicaklik) {
    let en = 0;
    for (let i = 1; i < logit.length; i++) if (logit[i] > logit[en]) en = i;
    if (sicaklik <= 0) return en;
    const idx = Array.from(logit.keys()).sort((a, b) => logit[b] - logit[a]).slice(0, TOP_K);
    const p = idx.map((i) => Math.exp((logit[i] - logit[en]) / sicaklik));
    let u = Math.random() * p.reduce((a, b) => a + b, 0);
    for (let k = 0; k < idx.length; k++) { u -= p[k]; if (u <= 0) return idx[k]; }
    return idx[idx.length - 1];
  }

  // session.run çözülürken olay döngüsüne dönülmüyor: her parçadan sonra sayfaya nefes aldır (tıklama, çizim)
  const nefes = () => new Promise((res) => { const c = new MessageChannel(); c.port1.onmessage = () => res(); c.port2.postMessage(0); });

  /**
   * Cevap üret. Döner: { metin, bitti } — bitti: <|son|> geldi mi. Sınıra (900 parça) ya da bağlamın sonuna
   * (1024) <|son|> gelmeden varan cevap yarımdır. Python (model.uret) bağlam dolunca kayan pencereyle sürdürür;
   * tarayıcıda bu her parça için tam geçiş demek (dakikalar) ve kart pencereden düşer, bu yüzden burada durulur.
   * Site "bu yıldızı anlat" isteğine zaten modeli değil kartın şablonunu verir; öbür cevaplar bağlama sığıyor.
   */
  async function uret(m, ids, sicaklik, iptal) {
    const { ort, session, sp, son } = m;
    let k = new ort.Tensor("float32", new Float32Array(0), [KATMAN, 1, BAS, 0, BAS_BOYU]);
    let v = k;
    let girdi = ids;
    const out = [];
    const sinir = Math.min(YENI, BLOK - ids.length);
    for (let n = 0; n < sinir; n++) {
      await nefes();
      if (iptal && iptal()) break;
      const sonuc = await session.run({
        ids: new ort.Tensor("int64", BigInt64Array.from(girdi.map(BigInt)), [1, girdi.length]),
        gecmis_k: k, gecmis_v: v,
      });
      k = sonuc.k; v = sonuc.v;
      const t = ornekle(sonuc.logit.data, sicaklik);
      if (t === son) return { metin: sp.decode(out).trim(), bitti: true };
      out.push(t);
      girdi = [t];
    }
    return { metin: sp.decode(out).trim(), bitti: false, sigmadi: sinir < YENI && out.length >= sinir };
  }

  /**
   * Bir soruyu cevapla. kart: kartGirdisi() dizesi; gecmis: [[soru, cevap], …] (bu yıldızla önceki sohbet).
   * siteDili: sorunun dili anlaşılmazsa ("Hello") cevabın dili. onDeneme(i): i. deneme başlarken.
   * Döner: { cevap, dogrulandi, deneme } (iptal edildiyse null).
   */
  async function cevapla(kart, soru, gecmis = [], { iptal, siteDili = "tr", onDeneme } = {}) {
    const hazirCevap = konuDisi(soru, siteDili);
    if (hazirCevap) return { cevap: hazirCevap, dogrulandi: true, deneme: 0 };
    const m = await yukle();
    const f = JSON.parse(kart);
    let g = gecmis.slice();
    let ids = onek(m.sp, kart, g, soru);
    // Kart hep kalır; yer açmak için önce eski sohbet turları atılır
    while (ids.length + YEDEK > BLOK && g.length) { g = g.slice(1); ids = onek(m.sp, kart, g, soru); }
    for (let i = 0; i < DENEME; i++) {
      onDeneme && onDeneme(i + 1);
      const { metin: c, bitti, sigmadi } = await uret(m, ids, i === 0 ? 0 : 0.7, iptal);
      if (iptal && iptal()) return null;
      if (sigmadi) break;   // cevap bağlama sığmadı: yeniden denemek de sığmaz, boşuna beklenmez
      // <|son|>'a ulaşmadan kesilen cevap yarımdır ("Polter…" gibi): denetimden geçse de gösterilmez
      if (bitti && c && !checkNumbers(c, f).length && !sorunlar(c, soru, f, siteDili).length) return { cevap: c, dogrulandi: true, deneme: i + 1 };
    }
    return {
      cevap: dil(soru, siteDili) === "tr" ? "Bu soruya kartla doğrulanmış bir cevap üretemedim." : "I couldn't produce an answer that the card supports.",
      dogrulandi: false, deneme: DENEME,
    };
  }

  global.LichDraugrLM = {
    yukle, indirildi, cevapla, facts, kartGirdisi, konuDisi, checkNumbers, sorunlar, dil, Parcalayici,
    MODEL_URL, BOYUT_MB, get yuklendi() { return !!hazir; },
  };
})(typeof window !== "undefined" ? window : globalThis);

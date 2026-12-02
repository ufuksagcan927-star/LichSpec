#!/usr/bin/env python3
"""
Test photos for the in-browser photo solver (tools/photo_check.js).

    python tools/make_test_photos.py <out-dir> [--real [--search]]

1. Synthetic phone-like night photos rendered from web/data/bright_stars.json: gnomonic lens with
   optional barrel distortion, Gaussian + Moffat star profiles, sky glow with a gradient, photon and read
   noise, in-camera blur, sRGB tone curve, JPEG compression, a dark foreground and trailed stars in some,
   plus a stacked camera photo in which every star brighter than about V 5 is clipped at 255.
   The true pointing is known, so the solution can be checked exactly.
2. With --real: freely licensed real night-sky photos from Wikimedia Commons (downloaded only for the
   test, never committed; licence and author are printed with each result). Only the target is known for
   these, so the check is that the solution lands near the constellation. The list includes photos the
   solver does not handle yet (foreground lights brighter than the stars, a side-by-side composite).
   With --search as well: the first few photo results of a Commons search for five constellations (the
   results change over time; used to find new test photos).

Writes <out-dir>/cases.json: [{file, kind, expect: {ra, dec, fov?, within_deg}, must_solve}].
"""
import io
import json
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

D2R = np.pi / 180
ROOT = Path(__file__).resolve().parent.parent

SYNTH = {
    # dark sky, main camera (26 mm equivalent, 4:3), Orion
    "orion_main": dict(ra=84, dec=0, roll=8, hfov=67, size=[1024, 768], fwhm=2.0, m0=11.4, sky=40, white=2500, q=85, nr=0.5, grad=0.6),
    # city sky, Big Dipper, strong gradient, dark foreground: only ~12 stars visible
    "uma_city": dict(ra=175, dec=55, roll=-20, hfov=67, size=[1024, 768], fwhm=2.4, m0=10.7, sky=400, white=6000, read=4, q=80, nr=0.7, grad=2.0, fg=0.18, skycol=[1.2, 1.0, 0.75]),
    # 3x telephoto, Taurus and the Pleiades, portrait
    "taurus_tele": dict(ra=60, dec=22, roll=95, hfov=25, size=[768, 1024], fwhm=2.2, m0=12.6, sky=60, white=3000, q=88, nr=0.4, grad=0.3),
    # ultrawide, Cygnus and the summer triangle, barrel distortion
    "cygnus_ultrawide": dict(ra=300, dec=38, roll=40, hfov=100, size=[1024, 768], fwhm=1.8, m0=10.6, sky=50, white=2500, q=82, nr=0.5, grad=0.8, k1=-0.03),
    # Cassiopeia, trailed stars (long hand-held exposure)
    "cas_trailed": dict(ra=15, dec=60, roll=170, hfov=67, size=[1024, 768], fwhm=2.0, ell=1.2, ell_pa=0.6, m0=11.7, sky=120, white=3500, q=80, nr=0.6, grad=1.0),
    # Scorpius, heavy noise reduction and JPEG, foreground
    "sco_main": dict(ra=250, dec=-30, roll=-60, hfov=67, size=[1024, 768], fwhm=2.6, m0=11.2, sky=150, white=4000, read=4, q=70, nr=1.0, grad=1.2, fg=0.1),
    # camera on a tripod, many exposures stacked: every star brighter than about V 5 is clipped at 255,
    # so the brightest stars can only be told apart by the size of their clipped core and halo
    "orion_deep_stack": dict(ra=84, dec=-1, roll=-10, hfov=40, size=[1600, 1067], fwhm=4.5, m0=14.0, sky=10, white=150, read=2, q=90, nr=0.3, grad=0.4,
                             kind="synthetic camera stack"),
}

# Light-polluted city skies with phone EXIF (focal length, time, GPS of Istanbul; the time is the moment the
# field is highest that night). Fewer and fewer stars: about 15, 8 and 5 stars brighter than the sky glow.
# The solver may give up (Phobetor finds only some of the bright stars here), but it must never place a photo in
# the wrong part of the sky; Orion at the lightest level has to be solved.
CITY = dict(hfov=67, size=[1024, 768], fwhm=2.4, sky=400, white=6000, read=4, q=80, nr=0.7, grad=2.0, fg=0.18,
            skycol=[1.2, 1.0, 0.75])
CITY_FIELDS = {"uma": (175, 55, -20, "2026-03-20"), "ori": (84, 0, 8, "2026-01-15"), "cyg": (300, 38, 40, "2026-08-10"),
               "cas": (15, 60, 170, "2026-11-30"), "leo": (160, 18, -10, "2026-04-05")}
CITY_LEVELS = {"az": 10.0, "cok": 9.4, "asiri": 8.9}
for _fn, (_ra, _dec, _roll, _date) in CITY_FIELDS.items():
    for _lv, _m0 in CITY_LEVELS.items():
        SYNTH[f"city_{_fn}_{_lv}"] = dict(CITY, ra=_ra, dec=_dec, roll=_roll, m0=_m0, kind=f"synthetic city sky ({_lv})",
                                          must_solve=(_fn, _lv) == ("ori", "az"), exif=dict(place=(41.0, 29.0, 3), date=_date))

# Freely licensed night-sky photos on Wikimedia Commons (resized by Commons to 1600 px):
# (file name, centre of the photographed constellation (ra, dec), allowed distance in degrees)
ORION = (84.05, -1.2, 30)
COMMONS = [
    ("Orion_Constellation1.jpg", *ORION),
    ("Orion_Constellation_with_40mm_lens.jpg", *ORION),
    ("Constellation_Orion_from_Grand_Canyon.jpg", *ORION),
    ("2012-02-21_21-01-50-orion-78f-12d-11o.jpg", *ORION),
    ("Orion_constellation_in_night_sky.jpg", 84.0, 0.0, 35),
    ("Constellation_Orion_over_a_house_at_night_in_Tuntorp.jpg", 84.0, 0.0, 35),
    ("Thin_clouds_and_the_Big_Dipper_over_Brastad_1.jpg", 184.0, 56.0, 35),
    ("2012-08-11_23-56-28-Cassiopeia-2c-27f-28d.jpg", 15.0, 60.0, 35),
    ("Scorpius_Constellation_in_Bali's_Sky.jpg", 255.0, -30.0, 35),
    ("Scorpius_in_the_sky_(scorpius-wf-cc-1986).jpg", 255.0, -30.0, 35),
    ("Milky_Way_Swan_-_Astrophotography.jpg", 305.0, 40.0, 40),
]
NOTES = {
    "2012-02-21_21-01-50-orion-78f-12d-11o.jpg":
        "not a single photo: the same field twice side by side, with constellation lines drawn on the right copy",
    "Constellation_Orion_over_a_house_at_night_in_Tuntorp.jpg": "house lights at the bottom are brighter than the stars",
    "Thin_clouds_and_the_Big_Dipper_over_Brastad_1.jpg": "thin clouds; street and house lights brighter than the stars",
}

# Commons search: (search text, centre of the constellation (ra, dec), allowed distance in degrees)
SEARCH = [
    ("Orion constellation night sky", 84.0, 0.0, 35),
    ("Big Dipper night sky", 184.0, 56.0, 35),
    ("Cassiopeia constellation night sky", 15.0, 60.0, 35),
    ("Scorpius constellation night sky", 255.0, -30.0, 35),
    ("Cygnus Milky Way night sky", 305.0, 40.0, 40),
]
NOT_A_PHOTO = ("chart", "map", "diagram", "drawing", "illustration", "atlas", "sketch", "painting", "stamp",
               "logo", "plate", "uranometria", "engraving", "poster", "label", "annotated", "outline", "lines")


def load_catalog():
    cat = json.loads((ROOT / "web/data/bright_stars.json").read_text(encoding="utf-8"))
    cols = cat["meta"]["cols"]
    col = lambda k: [r[cols.index(k)] for r in cat["stars"]]
    v = np.array([x if x is not None else 99 for x in col("v")], float)
    bv = np.array([x if x is not None else 0.6 for x in col("bv")], float)
    return np.array(col("ra"), float), np.array(col("dec"), float), v, bv


def render(c, out, cat, seed):
    RA, DEC, V, BV = cat
    rng = np.random.default_rng(seed)
    W, H = c["size"]
    f = (W / 2) / np.tan(c["hfov"] / 2 * D2R)
    a, d, a0, d0 = RA * D2R, DEC * D2R, c["ra"] * D2R, c["dec"] * D2R
    cosc = np.sin(d0) * np.sin(d) + np.cos(d0) * np.cos(d) * np.cos(a - a0)
    xi = np.cos(d) * np.sin(a - a0) / cosc
    eta = (np.cos(d0) * np.sin(d) - np.sin(d0) * np.cos(d) * np.cos(a - a0)) / cosc
    th = c["roll"] * D2R
    u = -xi * np.cos(th) + eta * np.sin(th)          # seen from inside: east is to the left
    v = xi * np.sin(th) + eta * np.cos(th)
    k = 1 + c.get("k1", 0.0) * (u * u + v * v)
    x, y = W / 2 - 0.5 + f * u * k, H / 2 - 0.5 - f * v * k
    idx = np.nonzero((cosc > 0.2) & (x > -10) & (x < W + 10) & (y > -10) & (y < H + 10) & (V < 8))[0]
    img = np.zeros((H, W, 3))
    sig, e, halo = c["fwhm"] / 2.355, c.get("ell", 0.0), 0.04
    for i in idx:
        F = 10 ** (-0.4 * (V[i] - c["m0"]))
        rad = int(np.ceil(max(4 * sig, 3 + 1.5 * max(0, 3 - V[i])) * 1.2 * (1 + e)))
        xa, xb = max(0, int(x[i]) - rad), min(W, int(x[i]) + rad + 1)
        ya, yb = max(0, int(y[i]) - rad), min(H, int(y[i]) + rad + 1)
        if xa >= xb or ya >= yb:
            continue
        yy, xx = np.mgrid[ya:yb, xa:xb]
        dx, dy = xx - x[i], yy - y[i]
        if e:
            pa = c.get("ell_pa", 0.3)
            p, q = dx * np.cos(pa) + dy * np.sin(pa), -dx * np.sin(pa) + dy * np.cos(pa)
            d2 = (p / (1 + e)) ** 2 + q ** 2
        else:
            d2 = dx * dx + dy * dy
        core = np.exp(-d2 / (2 * sig * sig)) / (2 * np.pi * sig * sig * (1 + e))
        hs = 3.5 * sig
        prof = (1 - halo) * core + halo * (1 + d2 / (hs * hs)) ** -2.5 * (1.5 / (np.pi * hs * hs))
        t = np.clip((BV[i] + 0.3) / 2.0, 0, 1)
        col = np.array([0.75 + 0.25 * t, 0.85 - 0.1 * t * t, 1.0 - 0.55 * t])
        img[ya:yb, xa:xb] += F * prof[..., None] * col
    yy, xx = np.mgrid[0:H, 0:W]
    g = c.get("grad", 0.0)
    glow = c["sky"] * (1 + g * (yy / H) ** 2 + 0.15 * g * (xx / W))
    img += glow[..., None] * np.array(c.get("skycol", [0.8, 0.9, 1.1]))
    if c.get("fg"):
        edge = H * (1 - c["fg"]) + 0.04 * H * np.sin(xx[0] / W * 9 + 1) + 0.02 * H * np.sin(xx[0] / W * 37)
        img[yy > edge[None, :]] = c["sky"] * 0.35 * np.array([1.0, 0.9, 0.8])
    img = rng.poisson(np.maximum(img, 0)).astype(float) + rng.normal(0, c.get("read", 3.0), img.shape)
    lin = np.clip(img / c["white"], 0, 1)
    srgb = np.where(lin <= 0.0031308, 12.92 * lin, 1.055 * np.power(lin, 1 / 2.4) - 0.055)
    pil = Image.fromarray((np.clip(srgb, 0, 1) * 255 + 0.5).astype(np.uint8))
    if c.get("nr"):
        pil = pil.filter(ImageFilter.GaussianBlur(c["nr"]))
    pil.save(out, quality=c.get("q", 85), **({"exif": make_exif(c)} if c.get("exif") else {}))


def gmst_deg(t):
    """Greenwich ortalama yıldız zamanı (derece), t: UTC datetime."""
    jd = t.timestamp() / 86400 + 2440587.5
    return (280.46061837 + 360.98564736629 * (jd - 2451545.0)) % 360


def make_exif(c):
    """Telefon fotoğrafı gibi EXIF: 35 mm karşılığı odak, çekim saati (yerel saat + UTC farkı) ve isteğe bağlı
    GPS. Saat, alanın merkezinin o gece gözlem yerinden en yüksekte olduğu an seçilir (10 dakikalık adımlarla)."""
    from datetime import datetime, timedelta, timezone
    e = c["exif"]
    W, H = c["size"]
    f = (W / 2) / np.tan(c["hfov"] / 2 * D2R)
    ex = Image.Exif()
    ex[0x010F], ex[0x0110] = "LichSpec", "synthetic phone"
    sub = ex.get_ifd(0x8769)
    sub[0xA405] = int(round(f * 43.27 / np.hypot(W, H)))
    lat, lon, tz = e["place"]
    t0 = datetime.fromisoformat(e["date"] + "T18:00:00").replace(tzinfo=timezone(timedelta(hours=tz)))
    best = None
    for k in range(0, 13 * 6):                       # 18:00 - 07:00 yerel saat
        t = t0 + timedelta(minutes=10 * k)
        ha = (gmst_deg(t.astimezone(timezone.utc)) + lon - c["ra"]) * D2R
        alt = np.arcsin(np.sin(lat * D2R) * np.sin(c["dec"] * D2R) + np.cos(lat * D2R) * np.cos(c["dec"] * D2R) * np.cos(ha))
        if best is None or alt > best[0]:
            best = (alt, t)
    t = best[1]
    sub[0x9003] = t.strftime("%Y:%m:%d %H:%M:%S")
    if e.get("offset", True):
        sub[0x9011] = f"{'+' if tz >= 0 else '-'}{abs(tz):02d}:00"
    if e.get("gps", True):
        dms = lambda v: (float(int(abs(v))), float(int(abs(v) * 60) % 60), round(abs(v) * 3600 % 60, 2))
        g = ex.get_ifd(0x8825)
        g[1], g[2], g[3], g[4] = ("N" if lat >= 0 else "S"), dms(lat), ("E" if lon >= 0 else "W"), dms(lon)
    return ex


def fetch(url, timeout=90, report=False):
    req = urllib.request.Request(url, headers={"User-Agent": "LichSpec-test/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.read()
    except urllib.error.HTTPError as e:  # say what the service answered
        if report:
            print("  ", url, "->", e.code, e.read()[:400].decode("utf-8", "replace").replace("\n", " "))
        raise


def main():
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    cases = []
    cat = load_catalog()
    for n, (name, c) in enumerate(SYNTH.items()):
        render(c, out / f"{name}.jpg", cat, seed=n + 1)
        cases.append(dict(file=f"{name}.jpg", kind=c.get("kind", "synthetic phone-like"), must_solve=c.get("must_solve", True),
                          expect=dict(ra=c["ra"], dec=c["dec"], fov=c["hfov"], within_deg=0.5)))
        print("made", name)
    if "--real" in sys.argv:
        seen = set()

        def licence(fname, meta=None):
            # licence and author as Commons states them (printed with the result)
            try:
                if meta is None:
                    q = urllib.parse.urlencode(dict(action="query", format="json", titles="File:" + fname, redirects=1,
                                                    prop="imageinfo", iiprop="extmetadata",
                                                    iiextmetadatafilter="LicenseShortName|Artist"))
                    pg = next(iter(json.loads(fetch("https://commons.wikimedia.org/w/api.php?" + q, report=True))
                                   ["query"]["pages"].values()))
                    meta = pg["imageinfo"][0]["extmetadata"]
                artist = re.sub(r"<[^>]+>", "", meta.get("Artist", {}).get("value", "")).strip()
                return f"{meta.get('LicenseShortName', {}).get('value', '?')}, {artist or 'author not stated'}"
            except Exception as e:
                print("   licence lookup failed for", fname, "->", repr(e)[:300])
                return "unknown"

        def add_commons(fname, thumb_url, kind, ra, dec, within, meta=None):
            if fname.replace(" ", "_") in seen:
                return
            seen.add(fname.replace(" ", "_"))
            try:
                data = fetch(thumb_url)
                Image.open(io.BytesIO(data)).verify()
            except Exception as e:  # missing file or service down: report, the check skips it
                print("could not fetch", fname, e)
                return
            local = "commons_" + "".join(ch if ch.isalnum() or ch in "-_." else "_" for ch in fname)
            (out / local).write_bytes(data)
            cases.append(dict(file=local, kind=kind, must_solve=False,
                              source="https://commons.wikimedia.org/wiki/File:" + fname.replace(" ", "_"),
                              note=NOTES.get(fname.replace(" ", "_"), ""), license=licence(fname, meta),
                              expect=dict(ra=ra, dec=dec, within_deg=within)))
            print("fetched", fname, len(data), "bytes")

        for fname, ra, dec, within in COMMONS:
            add_commons(fname, "https://commons.wikimedia.org/wiki/Special:FilePath/" + urllib.parse.quote(fname) + "?width=1600",
                        "real photo (Wikimedia Commons)", ra, dec, within)
        for text, ra, dec, within in (SEARCH if "--search" in sys.argv else []):
            q = urllib.parse.urlencode(dict(action="query", format="json", generator="search", gsrsearch=text,
                                            gsrnamespace=6, gsrlimit=20, prop="imageinfo",
                                            iiprop="url|size|mime|extmetadata", iiurlwidth=1600,
                                            iiextmetadatafilter="LicenseShortName|Artist"))
            try:
                pages = json.loads(fetch("https://commons.wikimedia.org/w/api.php?" + q))["query"]["pages"]
            except Exception as e:
                print("Commons search failed:", text, e)
                continue
            got = 0
            for pg in sorted(pages.values(), key=lambda p: p.get("index", 99)):
                ii = (pg.get("imageinfo") or [{}])[0]
                fname = pg["title"].split(":", 1)[1]
                if ii.get("mime") != "image/jpeg" or min(ii.get("width", 0), ii.get("height", 0)) < 900:
                    continue
                if any(w in fname.lower() for w in NOT_A_PHOTO) or not ii.get("thumburl"):
                    continue
                before = len(cases)
                add_commons(fname, ii["thumburl"], f"real photo, Commons search '{text}'", ra, dec, within,
                            ii.get("extmetadata"))
                got += len(cases) > before
                if got >= 3:
                    break
    (out / "cases.json").write_text(json.dumps(cases, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()

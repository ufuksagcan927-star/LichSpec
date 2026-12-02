"""Split web/data/bright_stars.json into what the sky needs at once and what a star card needs later.

The site opens on slow connections too: stars_core.json (position, brightness, colour, names; about a third
of the gzip size) is enough to draw and search the sky, stars_detail.json (parallax, spectral type, HD and
Gaia ids, Gaia DR3 parameters) arrives afterwards and is merged row by row. The "extra" Gaia rows are
few and stay whole in the core file. Values are copied as they are; nothing is rounded or changed.

  python tools/split_star_catalog.py [web/data/bright_stars.json]
"""
import json
import sys
from pathlib import Path

CORE = ["hip", "ra", "dec", "v", "bv", "name", "desig", "con", "tr", "alias"]


def split(src):
    src = Path(src)
    d = json.loads(src.read_text(encoding="utf-8"))
    cols = d["meta"]["cols"]
    detail = [c for c in cols if c not in CORE]
    ci = [cols.index(c) for c in CORE]
    di = [cols.index(c) for c in detail]
    meta = dict(d["meta"], cols=CORE, detail_cols=detail,
                split="positions and names here; the other columns of the same rows in stars_detail.json")
    core = {"meta": meta, "stars": [[r[i] for i in ci] for r in d["stars"]], "extra": d.get("extra", [])}
    det = {"cols": detail, "rows": [[r[i] for i in di] for r in d["stars"]]}
    out = src.parent
    for name, obj in (("stars_core.json", core), ("stars_detail.json", det)):
        (out / name).write_text(json.dumps(obj, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    return out / "stars_core.json", out / "stars_detail.json"


if __name__ == "__main__":
    for p in split(sys.argv[1] if len(sys.argv) > 1 else "web/data/bright_stars.json"):
        print(p, p.stat().st_size)

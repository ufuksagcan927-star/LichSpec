#!/usr/bin/env python3
"""Compares the archive scan of the site (web/js/arsiv.js) with the training pipeline.

    python tools/archive_check.py <out-dir of archive_check.js> <lichspec repo> <model.onnx> <id> [<id> ...]

For each field it rebuilds the model input from the same IRSA FITS files the browser used, exactly as
phobetor/data/genis_alan_dataset.py (target_wcs, reproject_interp) and phobetor/model/common.py (normalize)
do, compares it with the browser's input, runs the ONNX model on it and decodes with common.decode and the
class thresholds, and compares the detections.
"""
import json
import sys
from pathlib import Path

import numpy as np
import onnxruntime as ort
from astropy.io import fits
from astropy.wcs import WCS

out, repo, onnx_path, *ids = sys.argv[1:]
sys.path[:0] = [str(Path(repo) / "phobetor/model"), str(Path(repo) / "phobetor/data")]
from common import normalize, decode  # noqa: E402
from genis_alan_dataset import target_wcs  # noqa: E402
from reproject import reproject_interp  # noqa: E402

meta = json.load(open(onnx_path.rsplit(".", 1)[0] + ".json", encoding="utf-8"))
sess = ort.InferenceSession(onnx_path)
SURVEY = {"DSS_KIRMIZI": "poss2ukstu_red", "DSS_MAVI": "poss2ukstu_blue", "DSS_KIZILOTESI": "poss2ukstu_ir"}
worst = 0.0
for i in ids:
    j = json.load(open(Path(out) / f"{i}.json"))
    n = j["n"]
    xb = np.fromfile(Path(out) / f"{i}.f32", np.float32).reshape(-1, n, n)
    w, n2, scale = target_wcs(j["center"][0], j["center"][1], j["fov"])
    assert n2 == n, (n2, n)
    sci = []
    # the browser fetched the bands in meta order
    for f in j["irsa"][:len(meta["bands"])]:
        with fits.open(f) as h:
            arr, fp = reproject_interp((h[0].data.astype(np.float32), WCS(h[0].header)), w, shape_out=(n, n))
        sci.append(np.where(fp > 0, arr, np.nan).astype(np.float32))
    x, valid, _ = normalize(sci, None, None, {"stretch": meta["stretch"]})
    d = np.abs(x - xb)
    inner = np.zeros((n, n), bool); inner[2:-2, 2:-2] = True
    print(f"- {i}: n={n}, input |browser - python| max {d.max():.4f}, 99.9% {np.percentile(d, 99.9):.4f}, "
          f"mean {d.mean():.5f}; valid differs at {int(((xb != 0).any(0) != valid).sum())} px")
    # model on the python input, as predict_full does for one tile (replicate pad inside the net)
    m = 16
    P = int(np.ceil(n / m) * m)
    xp = np.pad(x, ((0, 0), (0, P - n), (0, P - n)), mode="edge")[None]
    heat, off, props = sess.run(["heat", "offset", "props"], {"x": xp})
    heat, off, props = heat[0, :, :n, :n], off[0, :, :n, :n], props[0, :, :n, :n]
    heat[:, ~valid] = 0
    det = decode(heat, off, props, thr=0.0)
    thr = np.array([meta["thresholds"].get(c, meta["threshold"]) for c in meta["classes"]])
    det = det[det[:, 2] >= thr[det[:, 3].astype(int) - 1]]
    det = det[np.argsort(-det[:, 2])][:80]
    bd = j["det"]
    print(f"    python {len(det)} detections, browser {len(bd)}")
    for k, dd in enumerate(det[:20]):
        near = min(bd, key=lambda b: (b["x"] - dd[0]) ** 2 + (b["y"] - dd[1]) ** 2, default=None)
        dist = np.hypot(near["x"] - dd[0], near["y"] - dd[1]) if near else np.inf
        print(f"    {k + 1}. {meta['classes'][int(dd[3]) - 1]} {dd[2]:.3f} at ({dd[0]:.1f}, {dd[1]:.1f}) | browser "
              + (f"{near['cls']} {near['score']:.3f} at {dist:.2f} px" if near else "none"))

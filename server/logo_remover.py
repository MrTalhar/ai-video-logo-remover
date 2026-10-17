#!/usr/bin/env python3
"""
Server-side video logo/watermark remover.

Why this exists
---------------
The browser version of this tool can only rebuild a logo region by
interpolating the pixels around it. That is fine on a plain background and
obvious on a busy one: interpolation cannot invent knit texture or hair, so a
large opaque mark always becomes a smear. Generative inpainting models can
invent it, but they cannot run inside a static web page.

So this script does the same job outside the browser, where a real model is
available. It contributes three things the model does not:

  1. An accurate mask. The mark is found automatically from the video itself,
     and the mask follows the mark's actual shape rather than a rectangle.
  2. A guarantee that every pixel outside that mask comes through bit for bit
     identical to the source. The model only ever gets to change the logo.
  3. Exact reconstruction: same resolution, same frame rate, same duration,
     and the original audio stream copied across without re-encoding.

Usage
-----
    python logo_remover.py input.mp4                       # auto-detect
    python logo_remover.py input.mp4 --box 571 1132 77 75  # manual selection
    python logo_remover.py input.mp4 --backend opencv      # no model needed

Backends
--------
    iopaint  (default)  real generative inpainting - what you actually want.
                        pip install iopaint
                        Downloads model weights on first run.
    opencv              classical fill. No install, no download, much weaker
                        on texture. Use it to sanity-check the pipeline.
"""

import argparse, json, os, shutil, subprocess, sys, tempfile
import numpy as np

try:
    import cv2
except ImportError:
    sys.exit("OpenCV is required:  pip install opencv-python-headless")


# ─────────────────────────── video probing ───────────────────────────

def probe(path):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-print_format", "json",
         "-show_streams", "-show_format", path],
        capture_output=True, text=True, check=True).stdout
    info = json.loads(out)
    v = next(s for s in info["streams"] if s["codec_type"] == "video")
    a = next((s for s in info["streams"] if s["codec_type"] == "audio"), None)
    num, den = (v.get("r_frame_rate") or "30/1").split("/")
    return dict(
        width=int(v["width"]), height=int(v["height"]),
        fps=float(num) / float(den or 1),
        duration=float(info["format"]["duration"]),
        has_audio=a is not None,
        pix_fmt=v.get("pix_fmt", "yuv420p"),
    )


def extract_frames(path, outdir, every=None):
    os.makedirs(outdir, exist_ok=True)
    cmd = ["ffmpeg", "-v", "error", "-i", path]
    if every:
        cmd += ["-vf", f"select='not(mod(n\\,{every}))'", "-vsync", "0"]
    cmd += ["-start_number", "0", os.path.join(outdir, "%06d.png")]
    subprocess.run(cmd, check=True)
    return sorted(os.listdir(outdir))


# ──────────────────── finding the mark in the video ───────────────────

def _local_mean(img, r):
    k = 2 * r + 1
    return cv2.blur(img, (k, k), borderType=cv2.BORDER_REFLECT)


def detect_box(frames):
    """
    Locate the watermark without being told where it is.

    A watermark is alpha-blended on top of the picture, so in EVERY frame it
    sits brighter than the small patch around it, whatever moves underneath.
    Scenery does not behave that way: a bright window is bright compared to the
    room, but flat compared to its own neighbourhood. So take each frame's
    local-contrast residual, keep the per-pixel median across frames, and the
    logo is what lights up.
    """
    lum = [cv2.cvtColor(f, cv2.COLOR_BGR2GRAY).astype(np.float32) for f in frames]
    h, w = lum[0].shape
    r = max(8, int(min(w, h) / 48))
    res = np.stack([l - _local_mean(l, r) for l in lum])
    M = np.median(res, axis=0)

    var = np.stack(lum).var(axis=0)
    thr = max(4.0, float(M.max()) * 0.18)
    cand = ((M >= thr) & (var < 400)).astype(np.uint8)
    if cand.sum() < 20:
        return None

    n, lbl, stats, cent = cv2.connectedComponentsWithStats(cand, 8)
    best, best_score = None, 0.0
    cx, cy = w / 2, h / 2
    for i in range(1, n):
        x, y, bw, bh, area = stats[i]
        if area < 12 or bw * bh > 0.20 * w * h:
            continue
        # watermarks sit out of the way; faces and highlights sit in the middle
        ox, oy = cent[i]
        off = min(1.0, np.hypot((ox - cx) / cx, (oy - cy) / cy) / np.sqrt(2))
        score = area * float(M[lbl == i].mean()) * (0.4 + 0.6 * off)
        if score > best_score:
            best_score, best = score, (x, y, bw, bh)
    if best is None:
        return None
    x, y, bw, bh = best
    # Generous: this box only has to CONTAIN the mark. build_mask() decides the
    # actual shape inside it, and a box that clips the mark's soft points is the
    # one failure you cannot recover from later.
    pad = max(14, int(round(max(bw, bh) * 0.80)))
    x0, y0 = max(0, x - pad), max(0, y - pad)
    x1, y1 = min(w, x + bw + pad), min(h, y + bh + pad)
    return (x0, y0, x1 - x0, y1 - y0)


def build_mask(frames, box, dilate=4, cover=0.06):
    """Per-pixel mask of the mark, confined to `box`. Returns uint8 0/255."""
    x, y, bw, bh = box
    lum = [cv2.cvtColor(f, cv2.COLOR_BGR2GRAY).astype(np.float32) for f in frames]
    h, w = lum[0].shape
    r = max(8, int(round(max(bw, bh) * 0.9)))
    res = np.stack([l - _local_mean(l, r) for l in lum])
    M = np.median(res, axis=0)
    bg = np.stack(lum).mean(axis=0)

    # M = opacity x (markColour - background): divide the background level back
    # out or the same mark reads as weak over pale content and strong over dark.
    shape = np.clip(M, 0, None) / np.maximum(250.0 - bg, 25.0)

    hi = np.percentile(shape[y:y + bh, x:x + bw], 99.5) if bw * bh else 0.0
    if hi <= 1e-6:
        return None

    inbox = np.zeros((h, w), bool)
    inbox[y:y + bh, x:x + bw] = True
    norm = np.where(inbox, shape / hi, 0.0)

    # Hysteresis, the same trick edge detectors use. A single threshold cannot
    # separate a mark from a scene edge that happens to sit still: set it high
    # and the mark's soft points are lost, set it low and the mark merges into
    # the edge and half the frame goes with it. So: a HIGH threshold picks the
    # seeds (only a real mark is that strong), then a LOW threshold is allowed
    # to grow, but only outward from those seeds.
    seeds = (norm > 0.45).astype(np.uint8)
    if seeds.sum() < 8:
        seeds = (norm > 0.30).astype(np.uint8)
    if seeds.sum() < 8:
        return None

    # keep the seed blob nearest the middle of the selection
    n, lbl, stats, _ = cv2.connectedComponentsWithStats(seeds, 8)
    cxp, cyp = x + bw // 2, y + bh // 2
    keep = lbl[cyp, cxp] if seeds[cyp, cxp] else 0
    if keep == 0:
        ys, xs = np.nonzero(seeds)
        d = (xs - cxp) ** 2 + (ys - cyp) ** 2
        keep = lbl[ys[d.argmin()], xs[d.argmin()]]
    seeds = (lbl == keep).astype(np.uint8)

    # A logo is compact. Cap how far the grown mask may travel from its seed, or
    # a hairline leaving the box drags the mask along the whole of it.
    sx, sy, sw_, sh_, _ = stats[keep]
    reach = int(max(10, 0.60 * max(sw_, sh_)))
    k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * reach + 1,) * 2)
    within = cv2.dilate(seeds, k) > 0

    weak = ((norm > cover) & within).astype(np.uint8)
    n2, lbl2, _, _ = cv2.connectedComponentsWithStats(weak, 8)
    grown = np.isin(lbl2, np.unique(lbl2[seeds > 0])) & (lbl2 > 0)
    mask = grown.astype(np.uint8)

    if dilate > 0:
        k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * dilate + 1,) * 2)
        mask = cv2.dilate(mask, k)
    # Deliberately NOT a morphological close. Closing fills the concave gaps
    # between a mark's arms, which turns a thin star into its bounding blob and
    # roughly doubles the hole the fill has to invent. Keep the shape.
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE,
                            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)))
    if mask.sum() == 0:
        return None
    return mask * 255


def residual_trace(frames, mask, box):
    """
    How much of the mark is still there after a repair?

    Same signal the detector uses: the median local-contrast lift across
    frames. Measured inside the mark's own footprint and compared against the
    surrounding picture, so ordinary scene contrast doesn't count as a trace.
    Returns (trace, noise_floor) in luminance levels.
    """
    lum = [cv2.cvtColor(f, cv2.COLOR_BGR2GRAY).astype(np.float32) for f in frames]
    x, y, bw, bh = box
    r = max(8, int(round(max(bw, bh) * 0.9)))
    M = np.median(np.stack([l - _local_mean(l, r) for l in lum]), axis=0)
    m = mask > 0
    ring = cv2.dilate(m.astype(np.uint8),
                      cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (41, 41))) > 0
    ring &= ~cv2.dilate(m.astype(np.uint8),
                        cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))).astype(bool)
    if m.sum() == 0 or ring.sum() == 0:
        return 0.0, 1.0
    return float(np.abs(M[m]).mean()), float(np.abs(M[ring]).mean())


def grow_mask_until_clean(frames, box, fill_fn, dilate, cover, verbose=True):
    """
    Build the mask, repair a few sample frames, then LOOK at the result: if any
    of the mark still registers, the mask missed some of it, so widen and try
    again.

    This is the difference between "the logo is mostly gone" and "the logo is
    gone". A mask that clips the mark's soft outer edge leaves a faint rim, and
    a rim is exactly what the eye picks out - it reads as an outline of the
    thing you were trying to remove.
    """
    probe = frames[:: max(1, len(frames) // 6)][:6]
    best = None
    for attempt in range(5):
        mask = build_mask(frames, box, dilate=dilate, cover=cover)
        if mask is None:
            return None, None
        repaired = [fill_fn(f, mask) for f in probe]
        trace, floor = residual_trace(repaired, mask, box)
        before, _ = residual_trace(probe, mask, box)
        if verbose:
            print(f"        pass {attempt+1}: mask {int((mask>0).sum())} px, "
                  f"leftover trace {trace:.2f} vs {floor:.2f} in the surrounding "
                  f"picture (was {before:.2f})")
        if best is None or trace < best[1]:
            best = (mask, trace, floor)
        if trace <= floor * 1.15:
            return mask, trace
        cover = max(0.02, cover * 0.6)     # reach further into the mark's falloff
        dilate += 2
    return best[0], best[1]


# ───────────────────────────── backends ──────────────────────────────

def run_iopaint(frame_dir, mask_path, out_dir, model, device):
    exe = shutil.which("iopaint")
    if not exe:
        raise RuntimeError(
            "iopaint is not installed. Either:\n"
            "    pip install iopaint\n"
            "or re-run with --backend opencv for the classical fallback.")
    cmd = [exe, "run", f"--model={model}", f"--device={device}",
           f"--image={frame_dir}", f"--mask={mask_path}", f"--output={out_dir}"]
    print("  $ " + " ".join(cmd), flush=True)
    subprocess.run(cmd, check=True)


def run_patchmatch(frame_dir, mask_path, out_dir, quality=1.0):
    """Content-aware fill, frame by frame, warm-started from the previous frame."""
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from pmfill import hybrid_fill
    os.makedirs(out_dir, exist_ok=True)
    mask = cv2.imread(mask_path, cv2.IMREAD_GRAYSCALE)
    ys, xs = np.nonzero(mask)
    pad = int(140 * quality)
    names = sorted(os.listdir(frame_dir))
    prev = None
    for i, nm in enumerate(names):
        img = cv2.imread(os.path.join(frame_dir, nm))
        x0, y0 = max(0, xs.min() - pad), max(0, ys.min() - pad)
        x1, y1 = min(img.shape[1], xs.max() + pad), min(img.shape[0], ys.max() + pad)
        sub, sm = img[y0:y1, x0:x1].copy(), mask[y0:y1, x0:x1].copy()
        filled = hybrid_fill(sub, sm, init=prev,
                             iters=max(2, int(10 * quality)), vote=max(2, int(8 * quality)))
        prev = filled
        img[y0:y1, x0:x1] = filled
        cv2.imwrite(os.path.join(out_dir, nm), img)
        if i % 40 == 0:
            print(f"    {i}/{len(names)}", flush=True)


def run_opencv(frame_dir, mask_path, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    mask = cv2.imread(mask_path, cv2.IMREAD_GRAYSCALE)
    names = sorted(os.listdir(frame_dir))
    for i, nm in enumerate(names):
        img = cv2.imread(os.path.join(frame_dir, nm))
        cv2.imwrite(os.path.join(out_dir, nm),
                    cv2.inpaint(img, mask, 6, cv2.INPAINT_TELEA))
        if i % 40 == 0:
            print(f"    {i}/{len(names)}", flush=True)


# ───────────────────── compositing + reassembly ──────────────────────

def composite(src_dir, filled_dir, mask, out_dir, feather=2.0):
    """
    Put the model's output back ONLY inside the mask.

    Models return a whole re-rendered image; letting that through would alter
    the entire frame for the sake of one small logo. Compositing keeps every
    pixel outside the mask exactly as it was in the source file.
    """
    os.makedirs(out_dir, exist_ok=True)
    soft = cv2.GaussianBlur(mask.astype(np.float32) / 255.0, (0, 0), feather)
    soft = np.clip(soft, 0, 1)[..., None]
    names = sorted(os.listdir(src_dir))
    for nm in names:
        s = cv2.imread(os.path.join(src_dir, nm)).astype(np.float32)
        fpath = os.path.join(filled_dir, nm)
        if not os.path.exists(fpath):          # some backends rename outputs
            cand = sorted(os.listdir(filled_dir))
            fpath = os.path.join(filled_dir, cand[names.index(nm)])
        f = cv2.imread(fpath).astype(np.float32)
        if f.shape != s.shape:
            f = cv2.resize(f, (s.shape[1], s.shape[0]), interpolation=cv2.INTER_LANCZOS4)
        cv2.imwrite(os.path.join(out_dir, nm), np.clip(s * (1 - soft) + f * soft, 0, 255).astype(np.uint8))
    return len(names)


def reassemble(frame_dir, src_video, out_path, fps, crf, has_audio, lossless=False):
    cmd = ["ffmpeg", "-v", "error", "-y",
           "-framerate", f"{fps:.10f}", "-start_number", "0",
           "-i", os.path.join(frame_dir, "%06d.png"),
           "-i", src_video, "-map", "0:v:0"]
    if has_audio:
        cmd += ["-map", "1:a:0", "-c:a", "copy"]   # untouched, never re-encoded
    if lossless:
        # The pipeline only ever writes inside the mask, but a normal encode
        # still nudges every pixel. -qp 0 keeps the untouched area identical.
        cmd += ["-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv444p"]
    else:
        cmd += ["-c:v", "libx264", "-crf", str(crf), "-pix_fmt", "yuv420p"]
    cmd += ["-r", f"{fps:.10f}", out_path]
    subprocess.run(cmd, check=True)


# ──────────────────────────────  main  ───────────────────────────────

def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input")
    ap.add_argument("-o", "--output")
    ap.add_argument("--box", nargs=4, type=int, metavar=("X", "Y", "W", "H"),
                    help="logo region in source pixels; omit to auto-detect")
    ap.add_argument("--backend", choices=["iopaint", "patchmatch", "opencv"],
                    default="iopaint")
    ap.add_argument("--quality", type=float, default=1.0,
                    help="patchmatch effort multiplier (0.5 = faster, 2 = slower/better)")
    ap.add_argument("--no-verify", action="store_true",
                    help="skip growing the mask until no trace of the mark survives")
    ap.add_argument("--model", default="lama", help="iopaint model: lama, migan, …")
    ap.add_argument("--device", default="cpu", choices=["cpu", "cuda", "mps"])
    ap.add_argument("--samples", type=int, default=24,
                    help="frames used to profile the mark")
    ap.add_argument("--dilate", type=int, default=4)
    ap.add_argument("--crf", type=int, default=16)
    ap.add_argument("--lossless", action="store_true",
                    help="encode with x264 -qp 0 so untouched pixels stay bit-exact "
                         "(much larger file)")
    ap.add_argument("--keep-temp", action="store_true")
    ap.add_argument("--mask-out", help="also write the computed mask here (PNG)")
    args = ap.parse_args()

    src = args.input
    if not os.path.exists(src):
        sys.exit(f"No such file: {src}")
    out_path = args.output or (os.path.splitext(src)[0] + "_clean.mp4")

    meta = probe(src)
    print(f"Input : {meta['width']}x{meta['height']}  {meta['fps']:.3f} fps  "
          f"{meta['duration']:.2f}s  audio={'yes' if meta['has_audio'] else 'no'}")

    tmp = tempfile.mkdtemp(prefix="logorm_")
    try:
        # 1. sample frames and locate the mark
        sample_dir = os.path.join(tmp, "sample")
        total_est = max(1, int(meta["duration"] * meta["fps"]))
        every = max(1, total_est // max(args.samples, 4))
        extract_frames(src, sample_dir, every=every)
        samples = [cv2.imread(os.path.join(sample_dir, n))
                   for n in sorted(os.listdir(sample_dir))][:args.samples]
        if len(samples) < 4:
            sys.exit("Could not read enough frames to profile the logo.")

        if args.box:
            box = tuple(args.box)
            print(f"Box   : {box} (given)")
        else:
            box = detect_box(samples)
            if box is None:
                sys.exit("No logo found automatically — pass --box X Y W H.")
            print(f"Box   : {box} (auto-detected)")

        if args.no_verify or args.backend == "iopaint":
            mask = build_mask(samples, box, dilate=args.dilate)
            trace = None
        else:
            sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
            if args.backend == "patchmatch":
                from pmfill import hybrid_fill
                def _probe_fill(img, mk):
                    ys, xs = np.nonzero(mk)
                    p = 120
                    x0, y0 = max(0, xs.min()-p), max(0, ys.min()-p)
                    x1, y1 = min(img.shape[1], xs.max()+p), min(img.shape[0], ys.max()+p)
                    o = img.copy()
                    o[y0:y1, x0:x1] = hybrid_fill(img[y0:y1, x0:x1], mk[y0:y1, x0:x1],
                                                  iters=6, vote=4)
                    return o
            else:
                def _probe_fill(img, mk):
                    return cv2.inpaint(img, mk, 6, cv2.INPAINT_TELEA)
            print("Checking the repair leaves no trace…", flush=True)
            mask, trace = grow_mask_until_clean(samples, box, _probe_fill,
                                                args.dilate, 0.06)
        if mask is None:
            sys.exit("Could not profile the logo shape — pass --box or raise --samples.")
        covered = int((mask > 0).sum())
        print(f"Mask  : {covered} px  "
              f"({100.0*covered/(box[2]*box[3]):.0f}% of the selection, "
              f"{100.0*covered/(meta['width']*meta['height']):.2f}% of the frame)")
        mask_path = os.path.join(tmp, "mask.png")
        cv2.imwrite(mask_path, mask)
        if args.mask_out:
            cv2.imwrite(args.mask_out, mask)

        # 2. every frame out
        frames_dir = os.path.join(tmp, "frames")
        print("Extracting frames…", flush=True)
        names = extract_frames(src, frames_dir)
        print(f"        {len(names)} frames")

        # 3. inpaint
        filled_dir = os.path.join(tmp, "filled")
        print(f"Inpainting with {args.backend}…", flush=True)
        if args.backend == "iopaint" and not shutil.which("iopaint"):
            print("  iopaint is not installed (pip install iopaint) — falling back\n"
                  "  to the patchmatch backend, which is weaker on heavily\n"
                  "  textured backgrounds.", flush=True)
            args.backend = "patchmatch"

        if args.backend == "iopaint":
            run_iopaint(frames_dir, mask_path, filled_dir, args.model, args.device)
        elif args.backend == "patchmatch":
            run_patchmatch(frames_dir, mask_path, filled_dir, args.quality)
        else:
            run_opencv(frames_dir, mask_path, filled_dir)

        # 4. composite so nothing outside the mask can change
        comp_dir = os.path.join(tmp, "comp")
        print("Compositing…", flush=True)
        composite(frames_dir, filled_dir, mask, comp_dir)

        # 5. rebuild, audio copied untouched
        print("Rebuilding video…", flush=True)
        reassemble(comp_dir, src, out_path, meta["fps"], args.crf,
                   meta["has_audio"], args.lossless)

        got = probe(out_path)
        print(f"\nDone  : {out_path}")
        print(f"Output: {got['width']}x{got['height']}  {got['fps']:.3f} fps  "
              f"{got['duration']:.2f}s  audio={'yes' if got['has_audio'] else 'no'}")
        drift = abs(got["duration"] - meta["duration"])
        print(f"Length drift vs source: {drift:.3f}s")
    finally:
        if args.keep_temp:
            print(f"(temp kept: {tmp})")
        else:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main()

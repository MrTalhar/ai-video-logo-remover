# Server-side logo removal

The browser app can only rebuild a logo region by stretching the colours around
it across the gap. That is fine over skin or sky and obvious over knit, hair or
text: interpolation cannot invent texture, so a large opaque mark always ends up
a smear. Samsung's object eraser doesn't interpolate — it runs a generative
model that invents plausible content. That model can't run inside a static web
page, which is why this part lives outside the browser.

`logo_remover.py` is that step. It finds the watermark, works out its exact
shape, hands only those pixels to a real inpainting model, and rebuilds the
video around them.

## Setup

```bash
pip install opencv-python-headless numpy      # always needed
pip install iopaint                           # the AI backend
```

`ffmpeg` and `ffprobe` must be on PATH.

The first `iopaint` run downloads model weights (LaMa ≈ 200 MB) and caches them.

## Tests

```bash
pip install pytest
python -m pytest server/tests
```

The tests use synthetic frames, so they need no video, ffmpeg or model.

## Use

```bash
# auto-detect the watermark, AI backend, CPU
python logo_remover.py input.mp4

# your GPU, if you have one - roughly 10-40x faster
python logo_remover.py input.mp4 --device cuda

# tell it exactly where the logo is, in source pixels
python logo_remover.py input.mp4 --box 571 1132 77 75

# no model, classical fill - use this to check the plumbing, not for real work
python logo_remover.py input.mp4 --backend opencv

# write the computed mask out so you can see what it decided to remove
python logo_remover.py input.mp4 --mask-out mask.png
```

`--model migan` is a lighter, faster alternative to `lama`; `--lossless` encodes
with `-qp 0`.

## What it guarantees

Verified on a 720x1280 / 24 fps / 10.01 s clip:

| | result |
|---|---|
| Output duration | 10.01 s — drift **0.000 s** |
| Frame rate | 24.000 fps, unchanged |
| Resolution | unchanged |
| Audio | original stream **copied**, never re-encoded |
| Pixels touched | **0.16 %** of the frame |
| Change outside the mask | 1.4 levels average (ordinary encode noise); **2 levels max** with `--lossless`, from colour conversion alone |

That last row is the point. The model returns a whole re-rendered frame; this
script composites only the mask region back over the original, so a logo in the
corner cannot quietly soften the rest of the picture.

## How the mask is found

A watermark is blended on top of the picture, so in **every** frame it sits
brighter than the small patch around it, no matter what moves underneath.
Scenery doesn't do that — a bright window is bright against the room but flat
against its own neighbourhood. So the script takes each frame's local-contrast
residual, keeps the per-pixel median across ~24 frames, and the logo is what
lights up.

The mask is then grown by hysteresis: a high threshold picks seed pixels (only a
real mark is that strong), a low threshold is allowed to grow outward from those
seeds, and growth is capped at a fixed distance. Without that cap a hairline or a
collar edge that happens to sit still gets read as part of the mark and drags the
mask along the whole of it.

On the test clips the mask covered **96 %** of the true watermark.

## The three backends, and what each is actually worth

Measured on a 90 px, 88 %-opaque mark composited onto knit + hair, scored
against the true un-watermarked pixels (mean error per channel, lower better):

| | mean error |
|---|---|
| leave the watermark in place | 26.5 |
| `--backend opencv` (Telea diffusion) | 18.1 |
| `--backend patchmatch` (hybrid fill) | **17.7** |
| raw patch synthesis, no tone correction | 54.2 |
| `--backend iopaint` (LaMa) | not measured — see below |

**`iopaint`** — the default, and the only one that genuinely answers "make it
invisible on a complex scene". It regenerates plausible content instead of
deriving it from the edges of the hole. If it isn't installed the script says
so and drops to `patchmatch` rather than failing.

**`patchmatch`** — content-aware fill: for every patch in the hole it finds the
most similar patch elsewhere in the frame and copies it, coarse-to-fine, then
takes its low frequencies from a diffusion fill so the borrowed texture sits at
the right brightness. That tone correction matters enormously — without it the
same algorithm scores 54.2, three times worse than doing nothing, because it
brings each patch's brightness along with its detail and the repair shows up as
a faintly shaded shape.

It beats diffusion on texture by a small margin and roughly ties it on smooth
backgrounds, where diffusion is already close to optimal. It is not a
substitute for a model.

**`opencv`** — plain Telea. Fast, no dependencies, genuinely good on smooth
backgrounds like skin or sky, and a visible smear on anything textured.

## Honest limits

- Classical fills have a ceiling and this hits it. Patch synthesis can only
  reuse texture that already exists elsewhere in the frame; where a mark covers
  a junction of three different materials, no rearrangement of existing pixels
  reconstructs it. That case needs a model that invents content.
- Even a generative model is guessing. It produces *plausible* content, not the
  content that was really there. On fine repeating detail a close look can still
  find the repair.
- The mask is one shape for the whole clip, so it assumes the watermark doesn't
  move. A drifting or animated mark needs per-frame masks.
- Per-frame inpainting has no temporal model, so a large repaired area can
  shimmer slightly between frames. Small marks don't show it. If it matters, a
  video-native model (ProPainter, E2FGVI) propagates along optical flow instead.
- CPU inference is slow — budget seconds per frame. A GPU is worth it for
  anything longer than a few seconds.

## If you want this behind the web app

The script is the worker. The service around it is: accept an upload, run this,
return the file. Keep it a queued job rather than a blocking request — a
10-second clip is minutes of CPU work — and cap upload size and duration.

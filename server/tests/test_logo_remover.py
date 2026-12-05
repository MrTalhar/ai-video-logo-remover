import os

import cv2
import numpy as np
import pytest

from logo_remover import build_mask, composite, detect_box, residual_trace

H, W = 180, 320
LOGO = (270, 140, 24, 18)  # x, y, w, h — bottom-right corner, out of the way


def _background(rng):
    noise = rng.normal(0, 40, (H, W)).astype(np.float32)
    noise = cv2.GaussianBlur(noise, (0, 0), 6)
    gray = np.clip(100 + noise, 0, 255)
    return np.repeat(gray[..., None], 3, axis=2)


def _frames(n=12, logo=True, seed=0):
    rng = np.random.default_rng(seed)
    x, y, w, h = LOGO
    out = []
    for _ in range(n):
        f = _background(rng)
        if logo:
            f[y:y + h, x:x + w] = 0.5 * f[y:y + h, x:x + w] + 0.5 * 255
        out.append(f.astype(np.uint8))
    return out


def _logo_mask():
    x, y, w, h = LOGO
    m = np.zeros((H, W), bool)
    m[y:y + h, x:x + w] = True
    return m


def _contains(box, inner):
    bx, by, bw, bh = box
    x, y, w, h = inner
    return bx <= x and by <= y and bx + bw >= x + w and by + bh >= y + h


def test_detect_box_finds_static_watermark():
    box = detect_box(_frames())
    assert box is not None
    assert _contains(box, LOGO)
    bx, by, bw, bh = box
    assert bw * bh < 0.2 * W * H


def test_detect_box_returns_none_without_watermark():
    assert detect_box(_frames(logo=False)) is None


def test_build_mask_covers_logo_and_stays_in_its_neighbourhood():
    frames = _frames()
    box = detect_box(frames)
    mask = build_mask(frames, box)
    assert mask is not None
    assert mask.dtype == np.uint8 and set(np.unique(mask)) <= {0, 255}

    on = mask > 0
    logo = _logo_mask()
    assert on[logo].mean() > 0.95

    near = cv2.dilate(logo.astype(np.uint8), np.ones((21, 21), np.uint8)) > 0
    assert not on[~near].any()


def test_residual_trace_drops_once_mark_is_gone():
    frames = _frames()
    box = detect_box(frames)
    mask = build_mask(frames, box)

    trace, floor = residual_trace(frames, mask, box)
    assert trace > 3 * floor

    clean = _frames(logo=False)
    trace_clean, floor_clean = residual_trace(clean, mask, box)
    assert trace_clean <= floor_clean * 1.15


def test_residual_trace_empty_mask_is_safe():
    frames = _frames(n=3)
    empty = np.zeros((H, W), np.uint8)
    assert residual_trace(frames, empty, LOGO) == (0.0, 1.0)


def _write(dirpath, frames, names):
    os.makedirs(dirpath, exist_ok=True)
    for nm, f in zip(names, frames):
        cv2.imwrite(os.path.join(dirpath, nm), f)


@pytest.mark.parametrize("filled_names", [
    ["000000.png", "000001.png", "000002.png"],
    ["000000_out.png", "000001_out.png", "000002_out.png"],  # backend renamed outputs
])
def test_composite_only_changes_pixels_near_mask(tmp_path, filled_names):
    src_names = ["000000.png", "000001.png", "000002.png"]
    src = _frames(n=3)
    filled = [np.full_like(f, 7) for f in src]
    _write(tmp_path / "src", src, src_names)
    _write(tmp_path / "filled", filled, filled_names)

    mask = _logo_mask().astype(np.uint8) * 255
    feather = 2.0
    n = composite(str(tmp_path / "src"), str(tmp_path / "filled"), mask,
                  str(tmp_path / "out"), feather=feather)
    assert n == 3

    # Gaussian support for sigma=2 is a 17px kernel: nothing past 8px from the
    # mask edge may change.
    reach = int(np.ceil(4 * feather)) + 1
    k = np.ones((2 * reach + 1, 2 * reach + 1), np.uint8)
    halo = cv2.dilate(mask, k) > 0
    core = cv2.erode(mask, k) > 0

    for nm, s in zip(src_names, src):
        out = cv2.imread(str(tmp_path / "out" / nm))
        assert out.shape == s.shape
        assert np.array_equal(out[~halo], s[~halo])
        assert np.all(out[core] == 7)


def test_composite_resizes_mismatched_fill(tmp_path):
    src = _frames(n=1)
    _write(tmp_path / "src", src, ["000000.png"])
    _write(tmp_path / "filled", [np.full((H // 2, W // 2, 3), 7, np.uint8)], ["000000.png"])

    mask = _logo_mask().astype(np.uint8) * 255
    composite(str(tmp_path / "src"), str(tmp_path / "filled"), mask, str(tmp_path / "out"))
    out = cv2.imread(str(tmp_path / "out" / "000000.png"))
    assert out.shape == src[0].shape

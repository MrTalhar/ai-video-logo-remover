"""Multi-scale content-aware fill driven by the PatchMatch C core."""
import ctypes, os
import numpy as np, cv2

_HERE = os.path.dirname(os.path.abspath(__file__))
_SO = os.path.join(_HERE, "libpatchmatch.so")


def _ensure_built():
    """Compile the C core on first use. Needs gcc/clang on PATH."""
    src = os.path.join(_HERE, "patchmatch.c")
    if os.path.exists(_SO) and os.path.getmtime(_SO) >= os.path.getmtime(src):
        return
    import shutil, subprocess
    cc = shutil.which("gcc") or shutil.which("cc") or shutil.which("clang")
    if not cc:
        raise RuntimeError(
            "The patchmatch backend needs a C compiler to build patchmatch.c.\n"
            "  Linux/macOS: install gcc or clang (xcode-select --install)\n"
            "  Windows:     install MSYS2/MinGW, or just use --backend iopaint\n"
            "Alternatively run with --backend opencv (much weaker on texture).")
    subprocess.run([cc, "-O3", "-ffast-math", "-shared", "-fPIC",
                    "-o", _SO, src, "-lm"], check=True)


_ensure_built()
_lib = ctypes.CDLL(_SO)
_lib.pm_inpaint.argtypes = [
    np.ctypeslib.ndpointer(dtype=np.float32, flags="C_CONTIGUOUS"),
    np.ctypeslib.ndpointer(dtype=np.uint8, flags="C_CONTIGUOUS"),
    np.ctypeslib.ndpointer(dtype=np.uint8, flags="C_CONTIGUOUS"),
    ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_uint,
    ctypes.c_double]
_lib.pm_inpaint.restype = None


def _one_scale(img, hole, patch, iters, vote, seed, locality):
    h, w = hole.shape
    im = np.ascontiguousarray(img.astype(np.float32))
    hl = np.ascontiguousarray((hole > 0).astype(np.uint8))
    valid = np.ascontiguousarray((hole == 0).astype(np.uint8))
    _lib.pm_inpaint(im, hl, valid, w, h, patch, iters, vote, seed, locality)
    return im


def hybrid_fill(img_bgr, mask, tone_sigma=9.0, **kw):
    """
    Texture from patch synthesis, tone from diffusion.

    Neither half works alone. Diffusion (Telea) gets the brightness exactly
    right - it is literally solving for a smooth surface that meets the hole's
    edge - but it has no detail, so on anything textured it reads as a blurred
    patch. Patch synthesis has real detail, but it copies whole patches from
    elsewhere and brings their brightness with them, which is why a raw
    PatchMatch repair shows up as a faintly darker or lighter shape even when
    the texture is convincing.

    So take the high frequencies from the patch fill and the low frequencies
    from the diffusion fill. The result has the grain of real content sitting
    at exactly the brightness of its surroundings, which is the combination
    that stops the eye finding it.
    """
    m = (mask > 0).astype(np.uint8)
    tone = cv2.inpaint(np.clip(img_bgr, 0, 255).astype(np.uint8), m, 6,
                       cv2.INPAINT_TELEA).astype(np.float32)
    tex = content_aware_fill(img_bgr, mask, **kw).astype(np.float32)
    lo_t = cv2.GaussianBlur(tex, (0, 0), tone_sigma)
    lo_n = cv2.GaussianBlur(tone, (0, 0), tone_sigma)
    merged = np.clip(tex - lo_t + lo_n, 0, 255)
    soft = cv2.GaussianBlur(m.astype(np.float32), (0, 0), 2.0)[..., None]
    return np.clip(img_bgr.astype(np.float32) * (1 - soft) + merged * soft, 0, 255).astype(np.uint8)


def content_aware_fill(img_bgr, mask, patch=7, levels=6, iters=10, vote=8, seed=1234,
                       locality=0.0, init=None):
    """
    img_bgr : HxWx3 uint8/float
    mask    : HxW, non-zero where the pixels must be replaced
    Coarse-to-fine: the smallest scale decides the large-scale structure (where
    the sweater ends and the hair begins), each finer scale then refines it with
    real detail. Running only at full resolution gets the structure wrong; only
    at low resolution gets it blurry.
    """
    img = img_bgr.astype(np.float32)
    m = (mask > 0).astype(np.uint8)

    pyr_i, pyr_m = [img], [m]
    for _ in range(levels - 1):
        if min(pyr_i[-1].shape[:2]) < 32:
            break
        pyr_i.append(cv2.pyrDown(pyr_i[-1]))
        pyr_m.append((cv2.pyrDown(pyr_m[-1].astype(np.float32)) > 0.25).astype(np.uint8))

    out = None
    for lv in range(len(pyr_i) - 1, -1, -1):
        im, mk = pyr_i[lv].copy(), pyr_m[lv]
        if mk.sum() == 0:
            out = im
            continue
        if out is None:
            if init is not None:
                # Warm start from the PREVIOUS frame's repair. The watermark is
                # static and the scene moves slowly between frames, so last
                # frame's answer is a good guess for this one - and starting
                # from it keeps consecutive repairs consistent, which is what
                # stops a filled area shimmering when the video plays.
                warm = cv2.resize(init.astype(np.float32), (im.shape[1], im.shape[0]),
                                  interpolation=cv2.INTER_LINEAR)
                im[mk > 0] = warm[mk > 0]
            else:
                im = cv2.inpaint(np.clip(im, 0, 255).astype(np.uint8), mk, 5,
                                 cv2.INPAINT_TELEA).astype(np.float32)
        else:
            up = cv2.resize(out, (im.shape[1], im.shape[0]), interpolation=cv2.INTER_LINEAR)
            im[mk > 0] = up[mk > 0]
        # scale the locality cost with the level so it means the same thing
        out = _one_scale(im, mk, patch, iters, vote, seed + lv, locality * (4 ** lv))
    return np.clip(out, 0, 255).astype(np.uint8)

/*
 * Content-aware fill by PatchMatch (Barnes et al. 2009) with patch voting
 * (Wexler et al.). This is the family of algorithm behind Photoshop's
 * content-aware fill.
 *
 * The point of it, versus the diffusion fills (Telea / Navier-Stokes) that
 * every "inpaint" function ships by default: diffusion averages the colours at
 * the edge of the hole inward, so it can only ever produce a smooth gradient.
 * Over skin that passes. Over knit, hair or any repeating structure it reads
 * instantly as a blurred patch, because real texture does not fade.
 *
 * PatchMatch does not invent colour. For every patch inside the hole it hunts
 * for the most similar patch ELSEWHERE in the picture and copies it. The weave
 * of a sweater gets rebuilt out of actual weave borrowed from a few pixels
 * away, so the repair carries the same grain and contrast as its surroundings.
 *
 * Built as a shared library and driven from Python via ctypes.
 */
#include <stdlib.h>
#include <string.h>
#include <math.h>

typedef unsigned char u8;

static unsigned int rng_state = 12345u;
static inline unsigned int xrand(void) {
    rng_state ^= rng_state << 13; rng_state ^= rng_state >> 17; rng_state ^= rng_state << 5;
    return rng_state;
}

/* Sum of squared differences between the patch at (ax,ay) in the target and
   (bx,by) in the source, skipping any source pixel that is itself unknown. */
static double g_locality = 0.0;   /* cost per unit squared offset distance */

static double patch_dist(const float *img, const u8 *hole, int W, int H, int P,
                         int ax, int ay, int bx, int by, double cutoff) {
    int r = P / 2;
    double sum = 0.0; int n = 0;
    for (int dy = -r; dy <= r; dy++) {
        int ay2 = ay + dy, by2 = by + dy;
        if (ay2 < 0 || ay2 >= H || by2 < 0 || by2 >= H) continue;
        for (int dx = -r; dx <= r; dx++) {
            int ax2 = ax + dx, bx2 = bx + dx;
            if (ax2 < 0 || ax2 >= W || bx2 < 0 || bx2 >= W) continue;
            if (hole[by2 * W + bx2]) continue;          /* never learn from the hole */
            const float *pa = img + ((size_t)(ay2 * W + ax2)) * 3;
            const float *pb = img + ((size_t)(by2 * W + bx2)) * 3;
            double d0 = pa[0]-pb[0], d1 = pa[1]-pb[1], d2 = pa[2]-pb[2];
            sum += d0*d0 + d1*d1 + d2*d2; n += 3;
        }
        if (n > 0 && sum / n > cutoff) return sum / n;   /* early out */
    }
    if (n == 0) return 1e30;
    /* Prefer a source close to the hole. Without this the search happily takes
       a perfect-looking patch from the far side of the frame, which is how a
       repair ends up with sweater where hair should be: the patch matches the
       few known pixels at the hole's rim while belonging to entirely different
       content. A mild distance cost keeps the fill locally plausible. */
    double ox = (double)(bx - ax), oy = (double)(by - ay);
    return sum / n + g_locality * (ox*ox + oy*oy);
}

/*
 * img   : W*H*3 float RGB, hole pixels pre-seeded with a rough guess
 * hole  : W*H uint8, 1 = to be filled
 * valid : W*H uint8, 1 = allowed as a SOURCE (outside the hole, inside frame)
 * P     : patch size (odd), iters: PatchMatch sweeps, vote_iters: EM rounds
 */
void pm_inpaint(float *img, const u8 *hole, const u8 *valid,
                int W, int H, int P, int iters, int vote_iters, unsigned int seed,
                double locality)
{
    g_locality = locality;
    rng_state = seed ? seed : 1u;
    int r = P / 2;
    size_t N = (size_t)W * H;

    int *nnx = (int*)malloc(N * sizeof(int));
    int *nny = (int*)malloc(N * sizeof(int));
    double *nnd = (double*)malloc(N * sizeof(double));
    float *acc = (float*)malloc(N * 3 * sizeof(float));
    float *wgt = (float*)malloc(N * sizeof(float));
    if (!nnx || !nny || !nnd || !acc || !wgt) return;

    /* collect legal source centres once */
    int *srcx = (int*)malloc(N * sizeof(int));
    int *srcy = (int*)malloc(N * sizeof(int));
    int nsrc = 0;
    for (int y = r; y < H - r; y++)
        for (int x = r; x < W - r; x++) {
            int ok = 1;
            for (int dy = -r; dy <= r && ok; dy++)
                for (int dx = -r; dx <= r; dx++)
                    if (!valid[(y+dy) * W + (x+dx)]) { ok = 0; break; }
            if (ok) { srcx[nsrc] = x; srcy[nsrc] = y; nsrc++; }
        }
    if (nsrc == 0) { free(nnx);free(nny);free(nnd);free(acc);free(wgt);free(srcx);free(srcy); return; }

    /* random init for every hole pixel */
    for (size_t i = 0; i < N; i++) {
        if (!hole[i]) { nnx[i] = -1; continue; }
        int k = xrand() % nsrc;
        nnx[i] = srcx[k]; nny[i] = srcy[k];
        nnd[i] = 1e30;
    }

    for (int em = 0; em < vote_iters; em++) {
        /* ---- E step: PatchMatch, find each hole patch its best twin ---- */
        for (size_t i = 0; i < N; i++)
            if (hole[i]) nnd[i] = patch_dist(img, hole, W, H, P,
                                             (int)(i % W), (int)(i / W), nnx[i], nny[i], 1e30);

        for (int it = 0; it < iters; it++) {
            int rev = it & 1;
            for (int yy = 0; yy < H; yy++) {
                int y = rev ? H - 1 - yy : yy;
                for (int xx = 0; xx < W; xx++) {
                    int x = rev ? W - 1 - xx : xx;
                    size_t i = (size_t)y * W + x;
                    if (!hole[i]) continue;

                    /* propagate: a good offset for my neighbour is probably
                       good for me, shifted by one. This is what makes
                       PatchMatch fast - coherent regions agree. */
                    int step = rev ? 1 : -1;
                    if (x + step >= 0 && x + step < W) {
                        size_t j = i + step;
                        if (hole[j]) {
                            int cx = nnx[j] - step, cy = nny[j];
                            if (cx >= r && cx < W - r && cy >= r && cy < H - r) {
                                double d = patch_dist(img, hole, W, H, P, x, y, cx, cy, nnd[i]);
                                if (d < nnd[i]) { nnd[i] = d; nnx[i] = cx; nny[i] = cy; }
                            }
                        }
                    }
                    if (y + step >= 0 && y + step < H) {
                        size_t j = i + (size_t)step * W;
                        if (hole[j]) {
                            int cx = nnx[j], cy = nny[j] - step;
                            if (cx >= r && cx < W - r && cy >= r && cy < H - r) {
                                double d = patch_dist(img, hole, W, H, P, x, y, cx, cy, nnd[i]);
                                if (d < nnd[i]) { nnd[i] = d; nnx[i] = cx; nny[i] = cy; }
                            }
                        }
                    }
                    /* random search, shrinking radius */
                    int rad = (W > H ? W : H);
                    while (rad > 1) {
                        int cx = nnx[i] + (int)(xrand() % (2*rad+1)) - rad;
                        int cy = nny[i] + (int)(xrand() % (2*rad+1)) - rad;
                        if (cx >= r && cx < W - r && cy >= r && cy < H - r && !hole[cy*W+cx]) {
                            double d = patch_dist(img, hole, W, H, P, x, y, cx, cy, nnd[i]);
                            if (d < nnd[i]) { nnd[i] = d; nnx[i] = cx; nny[i] = cy; }
                        }
                        rad /= 2;
                    }
                }
            }
        }

        /* ---- M step: every patch votes for the pixels it covers ---- */
        memset(acc, 0, N * 3 * sizeof(float));
        memset(wgt, 0, N * sizeof(float));
        for (int y = 0; y < H; y++)
            for (int x = 0; x < W; x++) {
                size_t i = (size_t)y * W + x;
                if (!hole[i]) continue;
                double w = 1.0 / (1.0 + nnd[i] * 0.02);
                int bx = nnx[i], by = nny[i];
                for (int dy = -r; dy <= r; dy++) {
                    int ty = y + dy, sy = by + dy;
                    if (ty < 0 || ty >= H || sy < 0 || sy >= H) continue;
                    for (int dx = -r; dx <= r; dx++) {
                        int tx = x + dx, sx = bx + dx;
                        if (tx < 0 || tx >= W || sx < 0 || sx >= W) continue;
                        if (!hole[(size_t)ty * W + tx]) continue;   /* only rewrite the hole */
                        const float *ps = img + ((size_t)(sy * W + sx)) * 3;
                        float *pa = acc + ((size_t)(ty * W + tx)) * 3;
                        pa[0] += (float)(ps[0]*w); pa[1] += (float)(ps[1]*w); pa[2] += (float)(ps[2]*w);
                        wgt[(size_t)ty * W + tx] += (float)w;
                    }
                }
            }
        for (size_t i = 0; i < N; i++) {
            if (!hole[i] || wgt[i] <= 0) continue;
            img[i*3+0] = acc[i*3+0] / wgt[i];
            img[i*3+1] = acc[i*3+1] / wgt[i];
            img[i*3+2] = acc[i*3+2] / wgt[i];
        }
    }

    free(nnx); free(nny); free(nnd); free(acc); free(wgt); free(srcx); free(srcy);
}

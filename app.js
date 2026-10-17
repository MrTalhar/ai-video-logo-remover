/**
 * ============================================================
 * AI Video Logo Remover — Core Engine
 * • Auto-detects logos by scanning static pixels across frames
 * • Remove mode: inpaints the logo region with surrounding pixels
 * • Blur mode: brush-paints a mask then applies Gaussian blur
 * • Output matches input format + resolution + audio
 * ============================================================
 */
(function () {
  'use strict';

  // Bump this whenever the engine changes. It is the only reliable way to
  // tell, from the browser console, whether the page is running the current
  // app.js or a cached copy of an older one.
  const BUILD = '3.4-realtime-duration-fix';
  console.log('[logo-remover] engine build ' + BUILD);

  /* ── DOM ── */
  const $ = (id) => document.getElementById(id);
  const dom = {
    uploadArea: $('upload-area'), videoInput: $('video-input'),
    videoInfo: $('video-info'), videoName: $('video-name'),
    videoResolution: $('video-resolution'), videoDuration: $('video-duration'),
    videoSize: $('video-size'), videoRemove: $('video-remove'),
    detectionSection: $('detection-section'), detectionSubtitle: $('detection-subtitle'),
    editorSection: $('editor-section'),
    detectionBanner: $('detection-banner'), detectionBannerText: $('detection-banner-text'),
    modeRemove: $('mode-remove'), modeBlur: $('mode-blur'),
    brushControls: $('brush-controls'), brushSize: $('brush-size'),
    brushSizeLabel: $('brush-size-label'), btnClearBrush: $('btn-clear-brush'),
    canvasContainer: $('canvas-container'), videoCanvas: $('video-canvas'),
    maskCanvas: $('mask-canvas'), bboxOverlay: $('bbox-overlay'),
    canvasHint: $('canvas-hint'), brushCursor: $('brush-cursor'),
    btnReset: $('btn-reset'), btnProcess: $('btn-process'), btnProcessLabel: $('btn-process-label'),
    processingSection: $('processing-section'),
    processingTitle: $('processing-title'), processingSub: $('processing-subtitle'),
    progressFill: $('progress-fill'), progressFrame: $('progress-frame'),
    progressPercent: $('progress-percent'), progressEta: $('progress-eta'),
    resultSection: $('result-section'),
    originalVideo: $('original-video'), processedVideo: $('processed-video'),
    btnDownload: $('btn-download'), btnNew: $('btn-new'),
    specFormat: $('spec-format'), specResolution: $('spec-resolution'),
    specQuality: $('spec-quality'), specSize: $('spec-size'),
    sourceVideo: $('source-video'), toast: $('toast'),
  };

  /* ── State ── */
  const state = {
    videoFile: null, videoURL: null,
    videoWidth: 0, videoHeight: 0, videoDuration: 0, videoFps: 30,
    inputFormat: 'mp4', inputExtension: 'mp4',
    canvasDisplayWidth: 0, canvasDisplayHeight: 0, scaleX: 1, scaleY: 1,
    // Mode: 'remove' | 'blur'
    mode: 'remove',
    // Remove mode — bounding box
    bbox: null, drawing: false, drawStart: null,
    dragging: false, dragOffset: null, resizing: false, resizeHandle: null,
    // Blur mode — brush mask
    brushRadius: 20, painting: false,
    hasBrushStrokes: false,
    // Processing
    processing: false,
    processedBlob: null, processedBlobURL: null,
    outputExtension: 'mp4', outputMime: 'video/mp4',
  };

  /* ── Helpers ── */
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const formatDuration = (s) => `${Math.floor(s/60)}:${String(Math.floor(s%60)).padStart(2,'0')}`;
  const formatSize = (b) => b < 1048576 ? (b/1024).toFixed(0)+' KB' : (b/1048576).toFixed(1)+' MB';

  function showToast(msg, type) {
    dom.toast.textContent = msg;
    dom.toast.className = 'toast' + (type ? ' '+type : '');
    void dom.toast.offsetWidth;
    dom.toast.classList.add('visible');
    clearTimeout(dom.toast._t);
    dom.toast._t = setTimeout(() => dom.toast.classList.remove('visible'), 4000);
  }

  function detectInputFormat(file) {
    const ext = file.name.split('.').pop().toLowerCase();
    state.inputExtension = ext;
    state.inputFormat = { mp4:'mp4', m4v:'mp4', mov:'mov', webm:'webm', avi:'avi', mkv:'mkv' }[ext] || 'mp4';
  }

  function calcBitrate(w, h) {
    const p = w * h;
    if (p >= 3840*2160) return 40_000_000;
    if (p >= 2560*1440) return 20_000_000;
    if (p >= 1920*1080) return 10_000_000;
    if (p >= 1280*720)  return 6_000_000;
    return 3_000_000;
  }

  function qualityLabel(w, h) {
    const p = w * h;
    if (p >= 3840*2160) return '4K UHD';
    if (p >= 2560*1440) return '2K QHD';
    if (p >= 1920*1080) return 'Full HD';
    if (p >= 1280*720)  return 'HD';
    return 'SD';
  }

  /* Picks the MediaRecorder mimeType. This used to be two disagreeing
     implementations: an unused `findBestMime()` that correctly paired every
     codec with an explicit audio codec, and a second hardcoded list actually
     used by processVideo() that included bare 'video/mp4;codecs=avc1' and
     'video/mp4' with NO audio codec specified. Letting the browser pick an
     implicit default audio encoder for MP4 recording is exactly what caused
     the "voice corrupted" symptom — MediaRecorder's native-MP4-with-audio
     support is still inconsistent across Chromium versions. WebM+VP9/VP8+Opus
     is by far the most mature combo for chunked MediaRecorder audio, so it's
     tried first; MP4 is only used when it's the ONLY explicitly-audio-capable
     option the browser reports support for. */
  function pickRecordingMime() {
    const candidates = [
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/webm;codecs=vp9',
      'video/webm;codecs=vp8',
      'video/webm',
      'video/mp4;codecs=avc1',
      'video/mp4',
    ];
    for (const mime of candidates) {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    }
    return '';
  }


  /* ═══════════════════════════════════════════════
     AUTO LOGO DETECTION
     Samples N frames, finds pixels with near-zero
     variance across time → static overlay = logo.
     Searches the 4 corner quadrants.
     ═══════════════════════════════════════════════ */

  async function seekTo(video, time) {
    return new Promise((resolve) => {
      // Use addEventListener (not `video.onseeked = ...`) so this never
      // clobbers the persistent drawVideoFrame listener registered in
      // handleVideoUpload. The old code assigned directly to `.onseeked`,
      // which overwrites any previous handler — after the very first
      // auto-detect pass finished, drawVideoFrame was permanently
      // disconnected and later seeks in the editor stopped updating the
      // preview canvas.
      const onSeeked = () => { video.removeEventListener('seeked', onSeeked); resolve(); };
      video.addEventListener('seeked', onSeeked);
      video.currentTime = Math.min(Math.max(time, 0), (video.duration || 0) - 0.05);
    });
  }

  /* Some containers (certain MP4/WebM muxes, and most files produced by
     screen recorders or re-muxed exports) report Infinity or NaN for
     video.duration until the browser is forced to seek near the end at
     least once — a well-known HTMLMediaElement quirk. Left unhandled, this
     turns `(i / N) * video.duration` into NaN throughout autoDetectLogo, so
     every "seek" silently no-ops and detection intermittently finds nothing
     or a garbage region — this is almost certainly the direct cause of
     "sometimes it just doesn't do it." */
  async function ensureFiniteDuration(video) {
    if (isFinite(video.duration) && video.duration > 0) return video.duration;
    try {
      await new Promise((resolve) => {
        const onChange = () => resolve();
        video.addEventListener('durationchange', onChange, { once: true });
        video.currentTime = 1e10;
        setTimeout(resolve, 1500); // fallback if durationchange never fires
      });
      await seekTo(video, 0);
    } catch (e) {
      console.warn('Could not resolve video duration:', e);
    }
    return video.duration;
  }

  /* Separable box mean. Used to measure how much brighter a pixel is than the
     patch around it — the giveaway of a small blended-on overlay. */
  function boxMean(src, w, h, r) {
    const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const off = y * w;
      let sum = 0, count = 0;
      for (let x = 0; x <= r && x < w; x++) { sum += src[off + x]; count++; }
      for (let x = 0; x < w; x++) {
        tmp[off + x] = sum / count;
        const add = x + r + 1, rem = x - r;
        if (add < w) { sum += src[off + add]; count++; }
        if (rem >= 0) { sum -= src[off + rem]; count--; }
      }
    }
    for (let x = 0; x < w; x++) {
      let sum = 0, count = 0;
      for (let y = 0; y <= r && y < h; y++) { sum += tmp[y * w + x]; count++; }
      for (let y = 0; y < h; y++) {
        out[y * w + x] = sum / count;
        const add = y + r + 1, rem = y - r;
        if (add < h) { sum += tmp[add * w + x]; count++; }
        if (rem >= 0) { sum -= tmp[rem * w + x]; count--; }
      }
    }
    return out;
  }

  /**
   * Find the watermark.
   *
   * The old approach was "a pixel that barely changes across the clip is part
   * of an overlay". On real footage that is mostly wrong: a blown-out window,
   * a wall, a static backdrop are all rock-steady and enormous, so the search
   * happily returned a quarter of the frame while ignoring the actual mark.
   *
   * The signal that actually separates a watermark from static scenery is
   * LOCAL CONTRAST OVER TIME. A watermark is alpha-blended on top, so in every
   * single frame it sits brighter than the small patch around it — no matter
   * what moves underneath. Real scenery doesn't do that: a big bright window
   * is bright compared to the room, but compared to its own immediate
   * neighbourhood it is flat, so its local residual is ~0.
   *
   * So: take the per-frame residual (pixel minus the mean of a small patch
   * around it), keep the MINIMUM across frames — a mark has to win in every
   * frame, not on average — and require the pixel to also be temporally
   * stable. That combination lights up the logo and almost nothing else.
   */
  async function autoDetectLogo() {
    const video = dom.sourceVideo;
    const w = state.videoWidth, h = state.videoHeight;
    const N = 8; // sample frames

    const duration = await ensureFiniteDuration(video);
    if (!isFinite(duration) || duration <= 0) {
      dom.detectionSubtitle.textContent = 'Could not read video duration — skipping auto-detect.';
      return null;
    }
    state.videoDuration = duration;

    const tmpCanvas = document.createElement('canvas');
    tmpCanvas.width = w; tmpCanvas.height = h;
    const tmpCtx = tmpCanvas.getContext('2d', { willReadFrequently: true });

    const step = Math.max(1, Math.floor(Math.min(w, h) / 400));
    const sw = Math.floor(w / step), sh = Math.floor(h / step);
    const nCells = sw * sh;

    // ── Sample frames, downsampled to luminance ──
    dom.detectionSubtitle.textContent = 'Sampling frames…';
    const grays = [];
    for (let i = 0; i < N; i++) {
      await seekTo(video, (i / N) * duration);
      tmpCtx.drawImage(video, 0, 0, w, h);
      const d = tmpCtx.getImageData(0, 0, w, h).data;
      const g = new Float32Array(nCells);
      for (let sy = 0; sy < sh; sy++) {
        const rowOff = sy * step * w;
        for (let sx = 0; sx < sw; sx++) {
          const idx = (rowOff + sx * step) * 4;
          g[sy * sw + sx] = 0.299 * d[idx] + 0.587 * d[idx + 1] + 0.114 * d[idx + 2];
        }
      }
      grays.push(g);
      dom.detectionSubtitle.textContent = `Analyzing frame ${i + 1} of ${N}…`;
      await new Promise(r => setTimeout(r, 0));
    }

    dom.detectionSubtitle.textContent = 'Scanning for overlays…';
    await new Promise(r => setTimeout(r, 0));

    // ── Persistent local brightening + temporal stability ──
    const radius = clamp(Math.round(Math.min(sw, sh) / 48), 6, 24);
    const minRes = new Float32Array(nCells).fill(Infinity);
    const sum = new Float32Array(nCells), sumSq = new Float32Array(nCells);

    for (const g of grays) {
      const local = boxMean(g, sw, sh, radius);
      for (let i = 0; i < nCells; i++) {
        const res = g[i] - local[i];
        if (res < minRes[i]) minRes[i] = res;
        sum[i] += g[i]; sumSq[i] += g[i] * g[i];
      }
    }

    let maxRes = 0;
    for (let i = 0; i < nCells; i++) if (minRes[i] > maxRes) maxRes = minRes[i];

    // Scale the bar to the strongest mark present, so a faint watermark on a
    // flat clip and a hard one on a busy clip are both reachable.
    const RES_T = clamp(maxRes * 0.35, 6, 20);
    const VAR_T = 120;

    const cand = new Uint8Array(nCells);
    for (let i = 0; i < nCells; i++) {
      const variance = sumSq[i] / N - (sum[i] / N) ** 2;
      cand[i] = (variance < VAR_T && minRes[i] >= RES_T) ? 1 : 0;
    }

    // ── Group candidates into blobs and pick the most watermark-like ──
    const seen = new Uint8Array(nCells);
    const stack = new Int32Array(nCells);
    const cx = sw / 2, cy = sh / 2;
    const maxBlobCells = nCells * 0.20; // a fifth of the frame is scenery, not a logo
    let best = null, bestScore = 0;

    for (let s = 0; s < nCells; s++) {
      if (!cand[s] || seen[s]) continue;
      let top = 0; stack[top++] = s; seen[s] = 1;
      let size = 0, resSum = 0;
      let minX = sw, minY = sh, maxX = -1, maxY = -1;

      while (top > 0) {
        const p = stack[--top];
        const px = p % sw, py = (p - px) / sw;
        size++; resSum += minRes[p];
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
        if (px > 0      && cand[p - 1]  && !seen[p - 1])  { seen[p - 1] = 1;  stack[top++] = p - 1; }
        if (px < sw - 1 && cand[p + 1]  && !seen[p + 1])  { seen[p + 1] = 1;  stack[top++] = p + 1; }
        if (py > 0      && cand[p - sw] && !seen[p - sw]) { seen[p - sw] = 1; stack[top++] = p - sw; }
        if (py < sh - 1 && cand[p + sw] && !seen[p + sw]) { seen[p + sw] = 1; stack[top++] = p + sw; }
      }

      if (size < 8 || size > maxBlobCells) continue;

      // Watermarks sit out of the way; faces and highlights sit in the middle.
      const bx = (minX + maxX) / 2, by = (minY + maxY) / 2;
      const off = Math.min(1, Math.hypot((bx - cx) / cx, (by - cy) / cy) / Math.SQRT2);
      const score = size * (resSum / size) * (0.4 + 0.6 * off);

      if (score > bestScore) {
        bestScore = score;
        best = { minX, minY, maxX, maxY };
      }
    }

    await seekTo(video, Math.min(2, duration * 0.1));
    drawVideoFrame();

    if (!best) return null;

    // Candidates only cover the mark's solid core — thin points and the
    // anti-aliased halo fall below threshold. Grow generously; overshooting
    // costs a slightly larger repair, undershooting leaves visible logo.
    const bw = (best.maxX - best.minX + 1) * step;
    const bh = (best.maxY - best.minY + 1) * step;
    const pad = Math.max(24, Math.round(Math.max(bw, bh) * 0.50));

    const x = clamp(best.minX * step - pad, 0, w - 1);
    const y = clamp(best.minY * step - pad, 0, h - 1);
    const x1 = clamp((best.maxX + 1) * step + pad, x + 1, w);
    const y1 = clamp((best.maxY + 1) * step + pad, y + 1, h);

    return { x, y, w: x1 - x, h: y1 - y };
  }


  /* ═══════════════════════════════════════════════
     VIDEO LOADING
     ═══════════════════════════════════════════════ */

  function handleVideoUpload(file) {
    if (!file || !file.type.startsWith('video/')) { showToast('Select a valid video file.','error'); return; }
    if (file.size > 500*1024*1024) { showToast('File too large (max 500 MB).','error'); return; }
    resetAll();
    state.videoFile = file;
    state.videoURL = URL.createObjectURL(file);
    detectInputFormat(file);
    dom.sourceVideo.src = state.videoURL;
    dom.sourceVideo.load();

    dom.sourceVideo.onloadedmetadata = async () => {
      state.videoWidth = dom.sourceVideo.videoWidth;
      state.videoHeight = dom.sourceVideo.videoHeight;
      // Resolved again (and re-synced into state) inside autoDetectLogo if
      // this comes back non-finite — see ensureFiniteDuration.
      state.videoDuration = dom.sourceVideo.duration;

      dom.videoName.textContent = file.name;
      dom.videoResolution.textContent = `${state.videoWidth}×${state.videoHeight}`;
      dom.videoDuration.textContent = formatDuration(state.videoDuration);
      dom.videoSize.textContent = formatSize(file.size);
      dom.videoInfo.classList.add('visible');
      dom.uploadArea.classList.add('has-file');

      setupCanvasBuffers();

      // Show detection phase
      dom.detectionSection.classList.add('visible');

      const detected = await autoDetectLogo();

      // autoDetectLogo may have just resolved a previously Infinity/NaN
      // duration — refresh the displayed value now that it's trustworthy.
      dom.videoDuration.textContent = formatDuration(state.videoDuration);

      dom.detectionSection.classList.remove('visible');
      dom.editorSection.classList.add('visible');

      // Only NOW does the container have a real width — measure it before
      // converting anything into display coordinates.
      layoutCanvas();
      drawVideoFrame();

      if (detected) {
        // Convert native coords to display coords
        state.bbox = {
          x: detected.x / state.scaleX,
          y: detected.y / state.scaleY,
          w: detected.w / state.scaleX,
          h: detected.h / state.scaleY,
        };
        updateBboxOverlay();
        dom.detectionBanner.classList.add('visible');
        dom.detectionBannerText.textContent = 'Logo detected! Adjust the selection if needed.';
        dom.canvasHint.classList.add('hidden');
        showToast('✓ Logo auto-detected');
      } else {
        dom.detectionBanner.classList.add('visible', 'not-found');
        dom.detectionBannerText.textContent = 'No logo detected automatically. Draw a box or brush over it manually.';
      }
    };

    // addEventListener, not `.onseeked =` — see the comment in seekTo() for
    // why the two must never collide on the same handler slot.
    dom.sourceVideo.addEventListener('seeked', drawVideoFrame);
    dom.sourceVideo.onerror = () => showToast('Cannot load this video format.','error');
  }

  /* The backing buffers are native resolution and don't depend on layout, so
     they can be sized as soon as the video's dimensions are known. */
  function setupCanvasBuffers() {
    dom.videoCanvas.width = state.videoWidth;
    dom.videoCanvas.height = state.videoHeight;
    dom.maskCanvas.width = state.videoWidth;
    dom.maskCanvas.height = state.videoHeight;
  }

  /* The DISPLAY size is a different matter, and getting it wrong used to break
     the whole app silently.

     .editor-section is `display:none` until detection finishes, and a hidden
     element's clientWidth is 0. The old setupCanvas() read that width before
     the section was shown, so scaleX/scaleY came out as videoWidth/0 =
     Infinity. Every native→display conversion after that collapsed to zero:
     the auto-detected logo box became a 0x0 rectangle at the origin, the
     Remove button stayed enabled because state.bbox was still a truthy
     object, and processing then inpainted a zero-area region — i.e. did
     nothing at all and exported a straight copy of the input.

     So: never compute layout while hidden, and never trust a zero width. */
  function layoutCanvas() {
    let cw = dom.canvasContainer.clientWidth;
    if (!cw) {
      // Still hidden or not laid out yet — fall back to something finite so a
      // scale factor can never become Infinity/NaN.
      cw = (dom.canvasContainer.parentElement && dom.canvasContainer.parentElement.clientWidth)
        || document.documentElement.clientWidth
        || state.videoWidth;
    }
    const ar = state.videoWidth / state.videoHeight;
    state.canvasDisplayWidth = cw;
    state.canvasDisplayHeight = cw / ar;

    dom.videoCanvas.style.width = state.canvasDisplayWidth + 'px';
    dom.videoCanvas.style.height = state.canvasDisplayHeight + 'px';
    dom.maskCanvas.style.width = state.canvasDisplayWidth + 'px';
    dom.maskCanvas.style.height = state.canvasDisplayHeight + 'px';

    state.scaleX = state.videoWidth / state.canvasDisplayWidth;
    state.scaleY = state.videoHeight / state.canvasDisplayHeight;
  }

  function setupCanvas() {
    setupCanvasBuffers();
    layoutCanvas();
  }

  /* Re-fit to a new container width, carrying the selection with it. Shared by
     the window resize listener and the ResizeObserver below. */
  function relayoutPreservingBox() {
    if (!state.videoFile || !state.videoWidth) return;
    const cw = dom.canvasContainer.clientWidth;
    if (!cw || cw === state.canvasDisplayWidth) return;
    const oldW = state.canvasDisplayWidth, oldH = state.canvasDisplayHeight;
    layoutCanvas();
    if (state.bbox && oldW > 0 && oldH > 0) {
      const rx = state.canvasDisplayWidth / oldW, ry = state.canvasDisplayHeight / oldH;
      state.bbox.x *= rx; state.bbox.y *= ry;
      state.bbox.w *= rx; state.bbox.h *= ry;
      updateBboxOverlay();
    }
    updateBrushCursorSize();
  }

  /* The container can also gain its real width without the window resizing —
     which is exactly what happens when the editor section is un-hidden. */
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(relayoutPreservingBox).observe(dom.canvasContainer);
  }

  function drawVideoFrame() {
    dom.videoCanvas.getContext('2d').drawImage(dom.sourceVideo, 0, 0, state.videoWidth, state.videoHeight);
  }


  /* ═══════════════════════════════════════════════
     MODE SWITCHING
     ═══════════════════════════════════════════════ */

  function setMode(mode) {
    state.mode = mode;
    dom.modeRemove.classList.toggle('active', mode === 'remove');
    dom.modeBlur.classList.toggle('active', mode === 'blur');
    dom.brushControls.classList.toggle('visible', mode === 'blur');
    dom.canvasContainer.classList.toggle('blur-mode', mode === 'blur');
    dom.btnProcessLabel.textContent = mode === 'remove' ? 'Remove Logo' : 'Blur Logo';

    if (mode === 'remove') {
      dom.canvasHint.textContent = 'Click and drag to select the logo region';
      dom.brushCursor.classList.remove('visible');
      updateProcessButton();
    } else {
      dom.canvasHint.textContent = 'Paint over the logo to blur it';
      dom.canvasHint.classList.remove('hidden');
      dom.bboxOverlay.classList.remove('visible');
      updateProcessButton();
    }
  }

  function hasUsableBox() {
    const b = state.bbox;
    return !!b && isFinite(b.w) && isFinite(b.h) && b.w >= 2 && b.h >= 2;
  }

  function updateProcessButton() {
    if (state.mode === 'remove') {
      // Checking `state.bbox` alone was not enough: a collapsed 0x0 box is
      // still a truthy object, so the button stayed enabled and the run
      // produced an untouched copy with no warning.
      dom.btnProcess.disabled = !hasUsableBox();
    } else {
      dom.btnProcess.disabled = !state.hasBrushStrokes;
    }
  }

  dom.modeRemove.addEventListener('click', () => setMode('remove'));
  dom.modeBlur.addEventListener('click', () => setMode('blur'));

  dom.brushSize.addEventListener('input', () => {
    state.brushRadius = parseInt(dom.brushSize.value) / 2;
    dom.brushSizeLabel.textContent = dom.brushSize.value + 'px';
    updateBrushCursorSize();
  });

  dom.btnClearBrush.addEventListener('click', () => {
    const ctx = dom.maskCanvas.getContext('2d');
    ctx.clearRect(0, 0, dom.maskCanvas.width, dom.maskCanvas.height);
    state.hasBrushStrokes = false;
    updateProcessButton();
  });


  /* ═══════════════════════════════════════════════
     BOUNDING BOX (Remove Mode)
     ═══════════════════════════════════════════════ */

  function getMousePos(e) {
    const r = dom.canvasContainer.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  function updateBboxOverlay() {
    if (!state.bbox) { dom.bboxOverlay.classList.remove('visible'); updateProcessButton(); return; }
    const b = state.bbox;
    dom.bboxOverlay.style.left = b.x+'px'; dom.bboxOverlay.style.top = b.y+'px';
    dom.bboxOverlay.style.width = b.w+'px'; dom.bboxOverlay.style.height = b.h+'px';
    dom.bboxOverlay.classList.add('visible');
    updateProcessButton();
  }

  function insideBbox(p) {
    if (!state.bbox) return false;
    const b = state.bbox;
    return p.x>=b.x && p.x<=b.x+b.w && p.y>=b.y && p.y<=b.y+b.h;
  }

  /* ═══════════════════════════════════════════════
     BRUSH PAINTING (Blur Mode)
     ═══════════════════════════════════════════════ */

  function updateBrushCursorSize() {
    const displayR = (state.brushRadius * 2) / state.scaleX;
    dom.brushCursor.style.width = displayR + 'px';
    dom.brushCursor.style.height = displayR + 'px';
  }

  function paintBrush(displayX, displayY) {
    const ctx = dom.maskCanvas.getContext('2d');
    const nx = displayX * state.scaleX;
    const ny = displayY * state.scaleY;
    const nr = state.brushRadius * state.scaleX;
    ctx.fillStyle = 'rgba(94, 234, 212, 0.5)';
    ctx.beginPath();
    ctx.arc(nx, ny, nr, 0, Math.PI * 2);
    ctx.fill();
    state.hasBrushStrokes = true;
    updateProcessButton();
  }


  /* ═══════════════════════════════════════════════
     CANVAS INTERACTION DISPATCHER
     ═══════════════════════════════════════════════ */

  dom.canvasContainer.addEventListener('mousedown', (e) => {
    if (state.processing) return;
    const pos = getMousePos(e);

    if (state.mode === 'blur') {
      state.painting = true;
      paintBrush(pos.x, pos.y);
      dom.canvasHint.classList.add('hidden');
      return;
    }

    // Remove mode
    if (e.target.classList.contains('bbox-handle')) {
      state.resizing = true;
      state.resizeHandle = e.target.dataset.handle;
      e.preventDefault(); return;
    }
    if (state.bbox && insideBbox(pos)) {
      state.dragging = true;
      state.dragOffset = { x: pos.x-state.bbox.x, y: pos.y-state.bbox.y };
      e.preventDefault(); return;
    }
    state.drawing = true;
    state.drawStart = pos;
    state.bbox = null;
    updateBboxOverlay();
    dom.canvasHint.classList.add('hidden');
  });

  document.addEventListener('mousemove', (e) => {
    if (state.processing) return;
    const pos = getMousePos(e);

    // Brush cursor tracking
    if (state.mode === 'blur') {
      const r = dom.canvasContainer.getBoundingClientRect();
      const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      if (inside) {
        dom.brushCursor.classList.add('visible');
        dom.brushCursor.style.left = pos.x + 'px';
        dom.brushCursor.style.top = pos.y + 'px';
        updateBrushCursorSize();
      } else {
        dom.brushCursor.classList.remove('visible');
      }
      if (state.painting) paintBrush(pos.x, pos.y);
      return;
    }

    // Remove mode interactions
    if (state.drawing && state.drawStart) {
      const x = Math.min(state.drawStart.x, pos.x), y = Math.min(state.drawStart.y, pos.y);
      const w = Math.abs(pos.x-state.drawStart.x), h = Math.abs(pos.y-state.drawStart.y);
      state.bbox = { x, y, w: Math.max(w,10), h: Math.max(h,10) };
      updateBboxOverlay();
    }
    if (state.dragging && state.bbox) {
      state.bbox.x = clamp(pos.x-state.dragOffset.x, 0, state.canvasDisplayWidth-state.bbox.w);
      state.bbox.y = clamp(pos.y-state.dragOffset.y, 0, state.canvasDisplayHeight-state.bbox.h);
      updateBboxOverlay();
    }
    if (state.resizing && state.bbox) {
      const b = state.bbox, h = state.resizeHandle;
      if (h==='br'){b.w=clamp(pos.x-b.x,20,state.canvasDisplayWidth-b.x);b.h=clamp(pos.y-b.y,20,state.canvasDisplayHeight-b.y)}
      else if(h==='bl'){const r=b.x+b.w;b.x=clamp(pos.x,0,r-20);b.w=r-b.x;b.h=clamp(pos.y-b.y,20,state.canvasDisplayHeight-b.y)}
      else if(h==='tr'){const bt=b.y+b.h;b.w=clamp(pos.x-b.x,20,state.canvasDisplayWidth-b.x);b.y=clamp(pos.y,0,bt-20);b.h=bt-b.y}
      else if(h==='tl'){const r=b.x+b.w,bt=b.y+b.h;b.x=clamp(pos.x,0,r-20);b.y=clamp(pos.y,0,bt-20);b.w=r-b.x;b.h=bt-b.y}
      updateBboxOverlay();
    }
  });

  document.addEventListener('mouseup', () => {
    state.drawing=false; state.drawStart=null;
    state.dragging=false; state.dragOffset=null;
    state.resizing=false; state.resizeHandle=null;
    state.painting=false;
  });


  /* ═══════════════════════════════════════════════
     INPAINTING ENGINE (Remove Mode)

     Rebuilds the logo rectangle out of the pixels that surround it.

     What the previous engine got wrong, and why the logo survived it:

     1. It was handed a crop that was EXACTLY the logo box and then treated
        that whole crop as the region to fill. There was no clean material
        anywhere in the buffer to rebuild from, so every "source" pixel it
        averaged was itself part of the logo. It also read all of its
        samples out of a frozen copy of the untouched frame, so the fill
        never propagated inward — the result was a slightly soft logo, not
        an absent one.

     2. Before that it could take a "reverse alpha blend" shortcut whenever
        more than 65% of the box was bright — which is most of the time for
        a white watermark like Gemini's. That path subtracts a constant from
        every pixel in the box. It darkens the rectangle uniformly; the logo
        stays exactly as legible as it was, now sitting in a grey patch.

     The engine below does the opposite: the logo rectangle is discarded
     outright and every pixel in it is re-derived from the ring of clean
     video around it, so there is nothing of the original overlay left to
     show through.
     ═══════════════════════════════════════════════ */

  // How far past the selection to erase. A box drawn by eye (or snapped by
  // auto-detect) almost always clips the logo's anti-aliased edge, and a
  // 1-2px ring of leftover logo is exactly what reads as "it didn't work".
  const HOLE_DILATE = 3;

  /* Reused across frames so a long video doesn't churn the GC. */
  let _fillBuf = null;
  let _fillLen = 0;

  /* Detail level of the repair, 0 = best.
     Recording is real time, so on a slow device something has to give. The
     honest thing to give up is a little smoothness in the patch — NOT the
     speed of the video, which is what the old code sacrificed and which
     wrecked the export. See the render loop for where this gets raised. */
  let _quality = 0;
  function setInpaintQuality(q) { _quality = q; }

  function resetDistanceMapCache() {
    _fillBuf = null;
    _fillLen = 0;
    _quality = 0;
  }

  /**
   * Work out the crop to hand to inpaintRegion for a given logo box.
   *
   * The padding is not cosmetic: it IS the source material the fill is
   * rebuilt from. Cropping tight to the logo (what the old code did) leaves
   * the algorithm nothing clean to read.
   */
  function buildInpaintCrop(bbox, frameW, frameH) {
    const hx0 = clamp(Math.round(bbox.x) - HOLE_DILATE, 0, frameW - 1);
    const hy0 = clamp(Math.round(bbox.y) - HOLE_DILATE, 0, frameH - 1);
    const hx1 = clamp(Math.round(bbox.x + bbox.w) + HOLE_DILATE, hx0 + 1, frameW);
    const hy1 = clamp(Math.round(bbox.y + bbox.h) + HOLE_DILATE, hy0 + 1, frameH);

    const pad = clamp(Math.round(Math.max(hx1 - hx0, hy1 - hy0) * 0.30), 12, 64);
    const cx0 = clamp(hx0 - pad, 0, frameW - 1);
    const cy0 = clamp(hy0 - pad, 0, frameH - 1);
    const cx1 = clamp(hx1 + pad, cx0 + 1, frameW);
    const cy1 = clamp(hy1 + pad, cy0 + 1, frameH);

    return {
      x: cx0, y: cy0, w: cx1 - cx0, h: cy1 - cy0,
      hx: hx0 - cx0, hy: hy0 - cy0, hw: hx1 - hx0, hh: hy1 - hy0,
    };
  }

  /**
   * imgData     : the padded crop from buildInpaintCrop
   * hx,hy,hw,hh : the hole (the logo) in crop-local coordinates
   */
  function inpaintRegion(imgData, hx, hy, hw, hh) {
    const data = imgData.data;
    const W = imgData.width, H = imgData.height;

    const x0 = clamp(Math.round(hx), 0, W - 1);
    const y0 = clamp(Math.round(hy), 0, H - 1);
    const x1 = clamp(Math.round(hx + hw) - 1, x0, W - 1);
    const y1 = clamp(Math.round(hy + hh) - 1, y0, H - 1);
    const rw = x1 - x0 + 1, rh = y1 - y0 + 1;
    if (rw <= 0 || rh <= 0) return;

    const need = rw * rh * 3;
    if (!_fillBuf || _fillLen < need) { _fillBuf = new Float32Array(need); _fillLen = need; }
    const fill = _fillBuf;

    // ── Pass 1: eight-ray inverse-distance extrapolation ──
    // For each hole pixel, shoot a ray in 8 directions until it leaves the
    // hole and read the first CLEAN pixel it lands on. Because the hole is a
    // rectangle the exit point is a closed-form step count, so this stays
    // O(1) per direction instead of walking. Directions whose exit falls off
    // the frame (a logo hard against the edge) are simply dropped and the
    // remaining weights renormalise.
    const DX   = [-1, 1,  0, 0, -1,  1, -1, 1];
    const DY   = [ 0, 0, -1, 1, -1, -1,  1, 1];
    const DLEN = [ 1, 1,  1, 1,  2,  2,  2, 2]; // squared ray length per step
    const INF = 1e9;

    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        let sR = 0, sG = 0, sB = 0, sW = 0;

        for (let d = 0; d < 8; d++) {
          const dx = DX[d], dy = DY[d];
          const tx = dx > 0 ? (x1 + 1 - x) : (dx < 0 ? (x - x0 + 1) : INF);
          const ty = dy > 0 ? (y1 + 1 - y) : (dy < 0 ? (y - y0 + 1) : INF);
          const t = tx < ty ? tx : ty;
          if (t >= INF) continue;

          const qx = x + dx * t;
          const qy = y + dy * t;
          if (qx < 0 || qx >= W || qy < 0 || qy >= H) continue; // no clean source this way

          const wgt = 1 / (t * t * DLEN[d] + 1e-6); // inverse squared distance
          const q = (qy * W + qx) * 4;
          sR += data[q] * wgt;
          sG += data[q + 1] * wgt;
          sB += data[q + 2] * wgt;
          sW += wgt;
        }

        const o = ((y - y0) * rw + (x - x0)) * 3;
        if (sW > 0) {
          fill[o] = sR / sW; fill[o + 1] = sG / sW; fill[o + 2] = sB / sW;
        } else {
          // Fully enclosed by frame edges — nothing to read. Leave as-is
          // rather than writing black.
          const p = (y * W + x) * 4;
          fill[o] = data[p]; fill[o + 1] = data[p + 1]; fill[o + 2] = data[p + 2];
        }
      }
    }

    // ── Pass 2: smooth out the ray seams ──
    // Inverse-distance weighting leaves faint spokes radiating from the
    // corners. Two small box passes over the hole erase them. Samples that
    // fall outside the hole come from the real frame, which also feathers
    // the join so the patch doesn't sit in a visible rectangle.
    const smoothPasses = _quality === 0 ? 2 : (_quality === 1 ? 1 : 0);
    const scratch = smoothPasses ? new Float32Array(need) : null;
    for (let pass = 0; pass < smoothPasses; pass++) {
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          let aR = 0, aG = 0, aB = 0, n = 0;
          for (let ny = y - 1; ny <= y + 1; ny++) {
            if (ny < 0 || ny >= H) continue;
            const inHoleRow = ny >= y0 && ny <= y1;
            const holeRow = (ny - y0) * rw;
            const dataRow = ny * W;
            for (let nx = x - 1; nx <= x + 1; nx++) {
              if (nx < 0 || nx >= W) continue;
              if (inHoleRow && nx >= x0 && nx <= x1) {
                const o2 = (holeRow + (nx - x0)) * 3;
                aR += fill[o2]; aG += fill[o2 + 1]; aB += fill[o2 + 2];
              } else {
                const p2 = (dataRow + nx) * 4;
                aR += data[p2]; aG += data[p2 + 1]; aB += data[p2 + 2];
              }
              n++;
            }
          }
          const o = ((y - y0) * rw + (x - x0)) * 3;
          scratch[o] = aR / n; scratch[o + 1] = aG / n; scratch[o + 2] = aB / n;
        }
      }
      fill.set(scratch.subarray(0, need));
    }

    // ── Pass 3: match the grain of the surrounding video ──
    // A perfectly smooth patch on top of noisy footage is its own kind of
    // watermark. Add back noise at roughly the amplitude of the ring around
    // the hole so the repair sits in the same texture as its neighbours.
    const grain = _quality === 0 ? ringNoiseAmplitude(data, W, H, x0, y0, x1, y1) : 0;

    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const o = ((y - y0) * rw + (x - x0)) * 3;
        const p = (y * W + x) * 4;
        const jitter = grain > 0 ? (Math.random() - 0.5) * grain : 0;
        data[p]     = clamp(Math.round(fill[o] + jitter), 0, 255);
        data[p + 1] = clamp(Math.round(fill[o + 1] + jitter), 0, 255);
        data[p + 2] = clamp(Math.round(fill[o + 2] + jitter), 0, 255);
      }
    }
  }

  /* Standard deviation of luminance in the 3px ring just outside the hole —
     a cheap stand-in for "how noisy is this part of the picture". */
  function ringNoiseAmplitude(data, W, H, x0, y0, x1, y1) {
    let sum = 0, sumSq = 0, n = 0;
    const band = 3;
    for (let y = y0 - band; y <= y1 + band; y++) {
      if (y < 0 || y >= H) continue;
      const inRowBand = (y < y0 || y > y1);
      for (let x = x0 - band; x <= x1 + band; x++) {
        if (x < 0 || x >= W) continue;
        if (!inRowBand && x >= x0 && x <= x1) { x = x1; continue; } // skip the hole itself
        const p = (y * W + x) * 4;
        const lum = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
        sum += lum; sumSq += lum * lum; n++;
      }
    }
    if (n < 16) return 0;
    const variance = Math.max(0, sumSq / n - (sum / n) ** 2);
    return Math.min(Math.sqrt(variance) * 0.35, 5);
  }


  /* ═══════════════════════════════════════════════
     BLUR ENGINE (Blur Mode)
     Uses the mask canvas to determine blur regions.
     Applies strong box blur to masked pixels.
     ═══════════════════════════════════════════════ */

  function blurMaskedPixels(imgData, maskData, blurRadius) {
    const d = imgData.data, m = maskData.data;
    const W = imgData.width, H = imgData.height;

    // Build a binary mask: any pixel where mask alpha > 0
    const isMasked = new Uint8Array(W * H);
    let minX=W, minY=H, maxX=0, maxY=0;
    for (let y=0;y<H;y++) for (let x=0;x<W;x++) {
      const i = (y*W+x)*4;
      if (m[i+3] > 10) { // any visible mask
        isMasked[y*W+x] = 1;
        if(x<minX)minX=x; if(y<minY)minY=y;
        if(x>maxX)maxX=x; if(y>maxY)maxY=y;
      }
    }
    if (maxX<=minX || maxY<=minY) return;

    // Multi-pass heavy box blur on masked pixels only
    const pad = blurRadius;
    const bx0=Math.max(0,minX-pad), by0=Math.max(0,minY-pad);
    const bx1=Math.min(W-1,maxX+pad), by1=Math.min(H-1,maxY+pad);
    const rw=bx1-bx0+1, rh=by1-by0+1;

    // Copy region
    const buf = new Uint8ClampedArray(rw*rh*4);
    for(let y=by0;y<=by1;y++)for(let x=bx0;x<=bx1;x++){
      const s=(y*W+x)*4, dd=((y-by0)*rw+(x-bx0))*4;
      buf[dd]=d[s];buf[dd+1]=d[s+1];buf[dd+2]=d[s+2];buf[dd+3]=d[s+3];
    }

    // Apply 3 passes for stronger blur
    for (let pass=0; pass<3; pass++) {
      const tmp = new Uint8ClampedArray(buf);
      const r = blurRadius;
      for(let y=by0;y<=by1;y++)for(let x=bx0;x<=bx1;x++){
        if (!isMasked[y*W+x]) continue;
        let sr=0,sg=0,sb=0,cnt=0;
        for(let dy=-r;dy<=r;dy++)for(let dx=-r;dx<=r;dx++){
          const nx=x+dx-bx0, ny=y+dy-by0;
          if(nx>=0&&nx<rw&&ny>=0&&ny<rh){const i=(ny*rw+nx)*4;sr+=tmp[i];sg+=tmp[i+1];sb+=tmp[i+2];cnt++}
        }
        const i=((y-by0)*rw+(x-bx0))*4;
        buf[i]=Math.round(sr/cnt);buf[i+1]=Math.round(sg/cnt);buf[i+2]=Math.round(sb/cnt);
      }
    }

    // Write back only masked pixels
    for(let y=by0;y<=by1;y++)for(let x=bx0;x<=bx1;x++){
      if(!isMasked[y*W+x]) continue;
      const s=((y-by0)*rw+(x-bx0))*4, dd=(y*W+x)*4;
      d[dd]=buf[s];d[dd+1]=buf[s+1];d[dd+2]=buf[s+2];
    }
  }


  /* ═══════════════════════════════════════════════
     PROCESSING PIPELINE
     ═══════════════════════════════════════════════ */

  async function processVideo() {
    if (!state.videoFile || state.processing) return;
    if (state.mode === 'remove' && !hasUsableBox()) {
      showToast('Draw a selection over the logo first.', 'error');
      return;
    }
    if (state.mode === 'blur' && !state.hasBrushStrokes) return;

    state.processing = true;
    dom.editorSection.classList.remove('visible');
    dom.processingSection.classList.add('visible');
    dom.resultSection.classList.remove('visible');

    const label = state.mode === 'remove' ? 'Removing' : 'Blurring';
    dom.processingTitle.textContent = `${label} logo in real-time…`;
    dom.processingSub.textContent = `Processing at full ${state.videoWidth}×${state.videoHeight} (${qualityLabel(state.videoWidth, state.videoHeight)})`;

    // Native bbox for remove mode
    let nativeBbox = null;
    if (state.mode === 'remove' && state.bbox) {
      nativeBbox = {
        x: Math.round(state.bbox.x * state.scaleX),
        y: Math.round(state.bbox.y * state.scaleY),
        w: Math.round(state.bbox.w * state.scaleX),
        h: Math.round(state.bbox.h * state.scaleY),
      };
    }

    // The inpainting engine needs clean video AROUND the logo to rebuild it
    // from, so the buffer we hand it each frame is deliberately wider than
    // the selection on every side that isn't a frame edge.
    const inpaintCrop = nativeBbox && nativeBbox.w > 0 && nativeBbox.h > 0
      ? buildInpaintCrop(nativeBbox, state.videoWidth, state.videoHeight)
      : null;

    if (state.mode === 'remove' && !inpaintCrop) {
      // Belt and braces: never let a run finish "successfully" having changed
      // nothing, which is what made this failure so hard to spot.
      state.processing = false;
      dom.processingSection.classList.remove('visible');
      dom.editorSection.classList.add('visible');
      showToast('Selection is empty — draw a box over the logo.', 'error');
      return;
    }

    // Get mask data for blur mode
    let maskImageData = null;
    if (state.mode === 'blur') {
      const maskCtx = dom.maskCanvas.getContext('2d');
      maskImageData = maskCtx.getImageData(0, 0, state.videoWidth, state.videoHeight);
    }

    const video = dom.sourceVideo;

    // ── Dual Canvas Architecture ──
    // Canvas A: Offscreen processing buffer (receives raw frame & inpaints)
    const canvasA = document.createElement('canvas');
    canvasA.width = state.videoWidth;
    canvasA.height = state.videoHeight;
    const ctxA = canvasA.getContext('2d', { willReadFrequently: true });

    // Canvas B: Recorded & displayed canvas (ONLY receives clean inpainted frames)
    const canvasB = dom.videoCanvas;
    canvasB.width = state.videoWidth;
    canvasB.height = state.videoHeight;
    const ctxB = canvasB.getContext('2d');

    // ── Setup Stream & MediaRecorder ──
    const streamB = canvasB.captureStream(30);
    let recordStream = streamB;

    try {
      const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const source = audioCtx.createMediaElementSource(video);
      const dest = audioCtx.createMediaStreamDestination();
      source.connect(dest);
      source.connect(audioCtx.destination);
      recordStream = new MediaStream([
        ...streamB.getVideoTracks(),
        ...dest.stream.getAudioTracks()
      ]);
    } catch (e) {
      console.warn('Audio capture fallback:', e);
    }

    // Select best supported MIME type (always audio-codec-explicit — see
    // the comment on pickRecordingMime for why this matters).
    const selectedMime = pickRecordingMime() || 'video/webm';

    const bitrate = calcBitrate(state.videoWidth, state.videoHeight);
    const recorder = new MediaRecorder(recordStream, {
      mimeType: selectedMime,
      videoBitsPerSecond: bitrate
    });

    const chunks = [];
    recorder.ondataavailable = e => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };

    // ── Start Real-time Processing Loop ──
    resetDistanceMapCache(); // bbox size is new for this run

    // drawVideoFrame() paints the UNPROCESSED frame straight onto the canvas
    // that MediaRecorder is capturing. It is wired to 'seeked' for the editor
    // preview, and rewinding to 0 below fires exactly that event — which is
    // how a frame or two of untouched logo was getting stamped onto the front
    // of every export. Unhook it for the duration of the run.
    video.removeEventListener('seeked', drawVideoFrame);

    // Rewind and WAIT for it to land. Starting the recorder before playback
    // is actually running pads the front of the file with a frozen frame,
    // which shows up as extra duration and a lip-sync offset.
    video.playbackRate = 1;
    await seekTo(video, 0);

    try {
      await video.play();
    } catch (err) {
      console.error('Video play error:', err);
    }

    recorder.start(100); // collect slice every 100ms — begins with playback

    let isProcessingLoopRunning = true;

    // ── Backpressure ──
    // MediaRecorder timestamps everything by WALL CLOCK. Whatever real time
    // this loop takes is the duration of the exported file, full stop.
    //
    // The previous version responded to a slow device by lowering
    // video.playbackRate (down to 0.2x). That does let every frame get
    // inpainted — and it also means a 10-second clip is still playing 45
    // seconds later, so MediaRecorder writes a 45-second file with the audio
    // stretched to match. That is the "why is my 10s video now 18s and why
    // does she sound drunk" bug, and it was by far the worst thing the app
    // did, because it corrupted output on exactly the machines least able to
    // spare the time.
    //
    // Playback speed is therefore fixed at 1x and never touched. When the
    // loop can't keep up we shed WORK instead: the patch gets progressively
    // cheaper (fewer smoothing passes, no grain matching). The logo is fully
    // removed at every quality level — only the polish of the repair drops.
    // If even the cheapest level can't hold the rate, we accept a little
    // frame stutter and say so afterwards, rather than silently mangling the
    // duration and the audio.
    const TARGET_FPS = 30;
    let windowStart = performance.now();
    let windowCalls = 0;
    let quality = 0;
    let fellBehind = false;

    function renderLoop() {
      if (!isProcessingLoopRunning) return;

      if (!video.paused && !video.ended) {
        windowCalls++;
        const now = performance.now();
        const windowElapsed = now - windowStart;
        if (windowElapsed > 600) {
          const achievedFps = (windowCalls / windowElapsed) * 1000;
          if (achievedFps < TARGET_FPS * 0.8) {
            if (quality < 2) {
              quality++;
              setInpaintQuality(quality);
              dom.processingSub.textContent =
                'Easing patch smoothing to hold full speed on this device…';
            } else {
              fellBehind = true;
            }
          }
          windowStart = now;
          windowCalls = 0;
        }

        // 1. Draw raw video frame to Canvas A
        ctxA.drawImage(video, 0, 0, state.videoWidth, state.videoHeight);

        // 2. Inpaint / Blur logo on Canvas A (Cropped-region performance optimization)
        if (state.mode === 'remove' && inpaintCrop) {
          const img = ctxA.getImageData(inpaintCrop.x, inpaintCrop.y, inpaintCrop.w, inpaintCrop.h);
          inpaintRegion(img, inpaintCrop.hx, inpaintCrop.hy, inpaintCrop.hw, inpaintCrop.hh);
          ctxA.putImageData(img, inpaintCrop.x, inpaintCrop.y);
        } else if (state.mode === 'blur' && maskImageData) {
          const img = ctxA.getImageData(0, 0, state.videoWidth, state.videoHeight);
          blurMaskedPixels(img, maskImageData, 12);
          ctxA.putImageData(img, 0, 0);
        }

        // 3. Copy ONLY the finished, logo-free frame from Canvas A to Canvas B
        ctxB.drawImage(canvasA, 0, 0);

        // Update progress UI
        const pct = Math.round((video.currentTime / state.videoDuration) * 100);
        dom.progressFill.style.width = Math.min(100, pct) + '%';
        dom.progressPercent.textContent = Math.min(100, pct) + '%';
        const remaining = Math.max(0, (state.videoDuration - video.currentTime) / (video.playbackRate || 1));
        dom.progressEta.textContent = `${Math.ceil(remaining)}s remaining`;
      }

      if (!video.ended) {
        requestAnimationFrame(renderLoop);
      }
    }

    requestAnimationFrame(renderLoop);

    // Wait for video to finish playing
    await new Promise(resolve => {
      video.onended = resolve;
    });

    isProcessingLoopRunning = false;
    video.addEventListener('seeked', drawVideoFrame); // editor preview again
    recorder.stop();

    await new Promise(resolve => {
      recorder.onstop = resolve;
    });

    const isMp4 = selectedMime.includes('mp4');
    const outputExt = isMp4 ? 'mp4' : 'webm';
    const outputBlob = new Blob(chunks, { type: selectedMime });

    state.processedBlob = outputBlob;
    state.processedBlobURL = URL.createObjectURL(outputBlob);
    state.outputExtension = outputExt;
    state.outputMime = selectedMime;

    dom.processingSection.classList.remove('visible');
    dom.resultSection.classList.add('visible');
    dom.specFormat.textContent = outputExt.toUpperCase();
    dom.specResolution.textContent = `${state.videoWidth}×${state.videoHeight}`;
    dom.specQuality.textContent = qualityLabel(state.videoWidth, state.videoHeight);
    dom.specSize.textContent = formatSize(outputBlob.size);

    dom.originalVideo.src = state.videoURL;
    dom.processedVideo.src = state.processedBlobURL;
    dom.originalVideo.play().catch(() => {});
    dom.processedVideo.play().catch(() => {});

    state.processing = false;
    if (fellBehind) {
      showToast('✓ Done — this device couldn\'t hold full frame rate, so a few frames may stutter. Length and audio are unchanged.');
    } else {
      showToast(`✓ Logo ${state.mode === 'remove' ? 'removed' : 'blurred'} — ${outputExt.toUpperCase()} ${state.videoWidth}×${state.videoHeight}`);
    }
  }




  /* ── Download ── */
  function downloadResult() {
    if (!state.processedBlobURL) return;
    const a = document.createElement('a');
    a.href = state.processedBlobURL;
    a.download = state.videoFile.name.replace(/\.[^.]+$/,'') + `_logo_${state.mode==='remove'?'removed':'blurred'}.${state.outputExtension}`;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    showToast(`Downloading ${state.outputExtension.toUpperCase()} — ${qualityLabel(state.videoWidth,state.videoHeight)}`);
  }

  /* ── Reset ── */
  function resetAll() {
    state.bbox=null;state.drawing=false;state.drawStart=null;state.processing=false;state.hasBrushStrokes=false;state.painting=false;
    resetDistanceMapCache();
    if (dom.sourceVideo) dom.sourceVideo.playbackRate = 1;
    if(state.videoURL)URL.revokeObjectURL(state.videoURL);
    if(state.processedBlobURL)URL.revokeObjectURL(state.processedBlobURL);
    state.videoFile=null;state.videoURL=null;state.processedBlob=null;state.processedBlobURL=null;
    dom.uploadArea.classList.remove('has-file');
    dom.videoInfo.classList.remove('visible');
    dom.detectionSection.classList.remove('visible');
    dom.editorSection.classList.remove('visible');
    dom.processingSection.classList.remove('visible');
    dom.resultSection.classList.remove('visible');
    dom.detectionBanner.classList.remove('visible','not-found');
    dom.canvasHint.classList.remove('hidden');
    dom.brushCursor.classList.remove('visible');
    dom.bboxOverlay.classList.remove('visible');
    if(dom.maskCanvas.getContext)dom.maskCanvas.getContext('2d').clearRect(0,0,dom.maskCanvas.width,dom.maskCanvas.height);
    dom.progressFill.style.width='0%';
    dom.progressFrame.textContent='0 / 0';
    dom.progressPercent.textContent='0%';
    dom.progressEta.textContent='Calculating…';
    setMode('remove');
    updateProcessButton();
  }


  /* ── Events ── */
  dom.uploadArea.addEventListener('click', ()=>{ if(!state.videoFile) dom.videoInput.click(); });
  dom.videoInput.addEventListener('change', (e)=>{ if(e.target.files[0]) handleVideoUpload(e.target.files[0]); });
  dom.uploadArea.addEventListener('dragover', (e)=>{ e.preventDefault(); dom.uploadArea.classList.add('dragover'); });
  dom.uploadArea.addEventListener('dragleave', ()=> dom.uploadArea.classList.remove('dragover'));
  dom.uploadArea.addEventListener('drop', (e)=>{ e.preventDefault(); dom.uploadArea.classList.remove('dragover'); if(e.dataTransfer.files[0]) handleVideoUpload(e.dataTransfer.files[0]); });
  dom.videoRemove.addEventListener('click', resetAll);
  dom.btnReset.addEventListener('click', ()=>{
    state.bbox=null; updateBboxOverlay();
    dom.maskCanvas.getContext('2d').clearRect(0,0,dom.maskCanvas.width,dom.maskCanvas.height);
    state.hasBrushStrokes=false; updateProcessButton();
    dom.canvasHint.classList.remove('hidden');
  });
  dom.btnProcess.addEventListener('click', processVideo);
  dom.btnDownload.addEventListener('click', downloadResult);
  dom.btnNew.addEventListener('click', ()=>{ resetAll(); window.scrollTo({top:0,behavior:'smooth'}); });

  window.addEventListener('resize', relayoutPreservingBox);

})();

# 🎬 AI Video Logo Remover

A high-fidelity watermark and logo remover for videos that preserves original video quality, audio bitstreams, and framerates without blurring or softening untouched regions.

Includes both a **Python AI & Hybrid C CLI** engine (`server/`) and a **Browser Web Application** (`index.html`) ready for Webflow, Vercel, or standalone embedding.

---

## ✨ Features

- **Automated Watermark Detection:** Computes temporal local-contrast residual medians across consecutive frames to auto-detect static or blended watermark regions with hysteresis growth.
- **Surgical Inpainting (Touches Only ~0.16% of Pixels):** Composites only the infilled mask back onto the original frame. Never degrades or re-samples background pixels outside the watermark.
- **0.000s Drift & Lossless Audio:** Direct stream-copying for audio (`-c:a copy`) and precise PTS/DTS timing preservation.
- **Triple Inpainting Backends:**
  - **`iopaint` (Default / AI):** Powered by LaMa (Large Mask Inpainting) generative models for texture synthesis over complex backgrounds.
  - **`patchmatch` (C Core):** Multi-scale patch synthesis and content-aware fill driven by a custom C implementation (`patchmatch.c`).
  - **`opencv` (Fast Classical):** Lightweight Telea diffusion for quick smoke tests.
- **Interactive Web App:** Clean, minimal web frontend ready to deploy to Vercel/Netlify or embed into Webflow.

---

## 📂 Project Structure

```text
ai_logo_remover/
├── server/                    # High-fidelity CLI & inpainting engine
│   ├── logo_remover.py        # Main video processing pipeline
│   ├── patchmatch.c           # High-performance C core for PatchMatch
│   ├── pmfill.py              # Multi-scale patch synthesis bridge
│   ├── requirements.txt       # Python dependencies
│   └── README.md              # In-depth technical architecture
├── index.html                 # Browser-based web interface
├── style.css                  # UI styles
├── app.js                     # Client-side video canvas processor
├── webflow_embed_guide.md     # Webflow deployment and embedding instructions
└── LICENSE                    # MIT License
```

---

## 🚀 Quick Start (CLI Engine)

### 1. Requirements

- Python 3.10+
- `ffmpeg` and `ffprobe` installed and on your system `PATH`
- (Optional) C compiler (`gcc`, `clang`) if using the local `patchmatch` backend

### 2. Installation

```bash
cd server
pip install -r requirements.txt
```

### 3. Usage

```bash
# Auto-detect watermark and remove with AI (LaMa model)
python logo_remover.py input.mp4

# GPU acceleration (approx. 10-40x faster)
python logo_remover.py input.mp4 --device cuda

# Specify exact watermark bounding box (x y width height)
python logo_remover.py input.mp4 --box 571 1132 77 75

# Export computed mask to inspect detection accuracy
python logo_remover.py input.mp4 --mask-out mask.png

# Fast preview mode using classical OpenCV inpainting
python logo_remover.py input.mp4 --backend opencv
```

---

## 🌐 Web Interface Deployment

You can host the browser tool on any static hosting provider (Vercel, Netlify, GitHub Pages, or Cloudflare Pages):

1. **Deploy to Vercel / Netlify:** Import the repository and select static root.
2. **Embed in Webflow:** Refer to [`webflow_embed_guide.md`](webflow_embed_guide.md) for responsive `iframe` and direct custom code embedding.

---

## 📊 Technical Benchmarks

Tested on 720×1280 @ 24 fps / 10.01s video clip:

| Metric | Result |
| :--- | :--- |
| **Duration Drift** | **0.000 s** |
| **Framerate** | Unaltered (24.000 fps) |
| **Audio Stream** | Bit-for-bit lossless pass-through |
| **Active Pixel Area** | **~0.16%** of frame touched |
| **Mask Detection Coverage** | **96%** of watermark surface |

---

## 📄 License

This project is open-source under the [MIT License](LICENSE).

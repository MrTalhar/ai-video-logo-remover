# 🌐 Webflow Embed Guide — AI Video Logo Remover

## Option A: Host on Vercel/Netlify (Recommended)

This approach hosts the tool on a free platform and embeds it into your Webflow page via an `<iframe>`.

### Step 1: Deploy to Vercel (Free)

1. Create a **GitHub repository** with these files:
   ```
   ai_logo_remover/
   ├── index.html
   ├── style.css
   └── app.js
   ```

2. Go to [vercel.com](https://vercel.com), sign in with GitHub.

3. Click **"Add New → Project"**, select your repository.

4. Vercel auto-detects it as a static site — click **Deploy**.

5. You'll get a URL like: `https://ai-logo-remover.vercel.app`

### Step 2: Embed in Webflow

1. Open your Webflow project at [webflow.com](https://webflow.com).

2. Add a new **page** (e.g., `/tools/logo-remover`) or navigate to an existing page.

3. Drag an **Embed** element (from Add Elements → Components → Embed).

4. Paste this code:

```html
<div style="width:100%;max-width:1200px;margin:0 auto;">
  <iframe
    src="https://YOUR-VERCEL-URL.vercel.app"
    style="width:100%;height:100vh;border:none;border-radius:14px;"
    loading="lazy"
    allow="autoplay; fullscreen"
    title="AI Video Logo Remover"
  ></iframe>
</div>
```

5. Replace `YOUR-VERCEL-URL` with your actual Vercel deployment URL.

6. **Publish** the Webflow site.

---

## Option B: Direct Webflow Custom Code (No External Hosting)

If you prefer everything inline on Webflow without external hosting:

### Step 1: Page Settings → Custom Code

1. Open the page in Webflow Designer.

2. Go to **Page Settings** (gear icon) → **Custom Code** → **Before `</body>` tag**.

3. Paste the entire contents of `index.html`, `style.css` (inside a `<style>` tag), and `app.js` (inside a `<script>` tag).

Example structure:
```html
<style>
  /* Paste the contents of style.css here */
</style>

<div id="logo-remover-root">
  <!-- Paste the <main> content from index.html here (without <html>, <head>, <body> wrappers) -->
</div>

<script>
  // Paste the contents of app.js here
</script>
```

> **Note:** Webflow's custom code blocks have a character limit on the free plan. The Vercel/iframe approach (Option A) is recommended if you hit this limit.

---

## Option C: Netlify (Alternative to Vercel)

1. Go to [netlify.com](https://netlify.com) and sign in.

2. Drag and drop the `ai_logo_remover` folder onto the Netlify deploy area.

3. Get your free URL (e.g., `https://logo-remover-talha.netlify.app`).

4. Embed via iframe in Webflow (same as Option A, Step 2).

---

## Tips

- **Custom Domain**: Both Vercel and Netlify support adding your own subdomain (e.g., `tools.bytalhar.com`). Configure a CNAME record in your DNS.
- **CORS**: Since the tool runs entirely client-side with no external API calls, there are zero CORS issues.
- **Performance**: The tool loads instantly since it's just 3 static files (HTML + CSS + JS).
- **Mobile**: The tool is fully responsive and works on mobile browsers.

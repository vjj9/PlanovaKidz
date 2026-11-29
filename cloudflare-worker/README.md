# Planova Kidz — Free Cloudflare Calendar Feed Worker ($0/month)

Deploy this lightweight Cloudflare Worker to get a permanent, always-on `webcal://` URL for **Apple Calendar** and **Google Calendar**. Parents subscribe **once**, and schedule updates appear automatically in the background with Lock Screen start-time alerts.

No credit card is required on Cloudflare's free tier (100,000 requests/day included).

---

## 3-Step Free Setup (~2 minutes)

### 1. Install Wrangler & Log In to Cloudflare
From your local repo root:
```bash
cd cloudflare-worker
npm install
npx wrangler login
```
*(This opens your browser to sign into or create a free Cloudflare account.)*

### 2. Create the Free KV Storage Namespace
```bash
npm run create-kv
```
Copy the `id` printed in the terminal (e.g. `a1b2c3d4e5f6...`) and paste it into `cloudflare-worker/wrangler.toml`:
```toml
[[kv_namespaces]]
binding = "CALENDARS"
id = "PASTE_YOUR_KV_ID_HERE"
```

### 3. Deploy!
```bash
npm run deploy
```
Cloudflare will print your permanent live URL, for example:
```text
https://planova-kidz-calendar.<your-subdomain>.workers.dev
```

---

## Connect Your iOS / Web App to the Worker

You have two options (both work):

1. **Bake it into your app builds (recommended for iOS / Codemagic):**
   Set the environment variable in `.env` (and in Codemagic Environment Variables):
   ```env
   VITE_CALENDAR_WORKER_URL=https://planova-kidz-calendar.<your-subdomain>.workers.dev
   ```
   Then rebuild the app — every install automatically connects to your live feed with zero setup!

2. **Or paste it directly inside the app:**
   Open **Me → Parent Live Calendar Sync → Connect Cloudflare Worker URL**, paste your `https://...workers.dev` URL, and tap **Connect & Sync**.

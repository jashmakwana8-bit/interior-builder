# Interior Builder — Deploy Guide (Vercel + Supabase)

Full software, normal link. Only 2 users sign in — Darshit / Neel
with name + PIN (no account creation, no demo account, no owner
login), separate workspaces, unlimited interiors, plan upload +
reading, editor / Walk, detailing, reference for everything,
Render page, export.

**No API key is needed anywhere.** Plan reading and render photos
both go through the bridge queue (step 5): the user uploads a plan
or presses Render, the job waits in a protected queue, the photo /
plan reading is made outside the website and posted back, and the
result appears in the same screen. It takes a few minutes.

Total time: about 15 minutes. Do the steps in order.

---

## Step 1 — Supabase database (free)

1. Open supabase.com → sign in → **New project**.
   Name: `interior-builder`. Set a database password (save it somewhere safe). Region: Mumbai / Singapore.
2. Wait 1–2 minutes till the project is ready.
3. Left menu → **SQL Editor** → **New query**.
4. Open `supabase-schema.sql` from this zip, copy the full text, paste, press **Run**.
   You should see "Success".
5. Left menu → **Project Settings → API**. Keep this page open, you need 2 values in Step 2:
   - **Project URL** → this is `SUPABASE_URL`
   - **service_role key** (under Project API keys) → this is `SUPABASE_SERVICE_KEY`
   - ⚠️ service_role key is secret. Only paste it in Vercel env (Step 2). Never in chat, never in the website.

## Step 2 — Deploy on Vercel

1. Open vercel.com → sign in → **Add New → Project**.
2. Upload this zip's folder (drag-drop deploy) or push the folder to GitHub and import it.
   Framework preset: **Other**. Do not change build settings — `vercel.json` in the zip already sets them.
3. Before pressing Deploy, open **Environment Variables** and add ALL of these
   (names exactly like this, values yours). These 5 are the only ones:

   | Name | Value |
   |---|---|
   | `SUPABASE_URL` | Project URL from Step 1 |
   | `SUPABASE_SERVICE_KEY` | service_role key from Step 1 |
   | `BRIDGE_SECRET` | make up a long random secret, 40+ characters (letters+numbers). This is the queue password — Step 5 |
   | `DARSHIT_PIN` | Darshit's 4-digit PIN (same one you gave him) |
   | `NEEL_PIN` | Neel's 4-digit PIN (same one you gave him) |

4. Press **Deploy**. Wait till it shows the site link, like `interior-builder-xxxx.vercel.app`.

## Step 3 — Check the link

1. Open `https://YOUR-LINK.vercel.app/api/health`
   Every value should say `true` and `"database": "supabase"`.
   If `"database": "memory"` — Supabase env vars are missing/wrong; fix in
   Vercel → Settings → Environment Variables, then **Redeploy**.
2. Open the main link. Only 2 sign-ins exist:
   - Darshit: name **Darshit** + his PIN
   - Neel: name **Neel** + his PIN
   There is no create-account / demo option and no owner login.
3. Make one test room, close the tab, sign in again — the room must still be there.
   That proves the database is saving.

## Step 4 — Test plan + render

1. Sign in as Darshit (test like a pilot). Upload a 2D plan (PNG/JPG/WEBP/PDF/DXF) → **Read plan**.
   The plan goes to the queue; reading takes a few minutes (Step 5 must be
   connected for the result to come back). Check the overlay, generate the 3D floor.
   Manual room / trace works immediately, queue or no queue.
2. Open **Render**, set camera, add references, press **Render**.
   Status will show the photo is being made. It comes back only after Step 5 is connected.
   (Cap: 30 renders per user per day. A job nobody picks up in 2 hours expires — press Retry / Re-read.)

## Step 5 — Connect the bridge (IMPORTANT)

Plan readings and render photos are made outside the website and
posted back through a protected bridge API. For that, the
person/service doing the reading/rendering needs:

1. Your site link (`https://YOUR-LINK.vercel.app`)
2. The `BRIDGE_SECRET` value you set in Step 2

Send the link in chat. Send the secret **only** through the secure
vault card when asked — never as a normal chat message.

Bridge API (for reference):
- Render: `GET /api/bridge/jobs`, `GET /api/bridge/jobs/<id>` (snapshot + labelled references + prompt + measurements),
  `POST /api/bridge/jobs/<id>/claim`, `POST .../result` (finished photo + mistake checklist), `POST .../fail`
- Plan reading: `GET /api/bridge/plan-jobs`, `GET /api/bridge/plan-jobs/<id>` (plan image + extraction instructions),
  `POST /api/bridge/plan-jobs/<id>/claim`, `POST .../result` (structured extraction object), `POST .../fail`

All bridge calls need header `Authorization: Bearer <BRIDGE_SECRET>`.
Wrong secret = rejected. A finished photo / plan appears only in
that user's own screen.

## Step 6 — Give the link to Darshit / Neel

Send them only the site link + their own name/PIN. Nothing else.
They open it in any browser — no account on any other platform needed.

---

## Good to know

- **Changing a PIN:** Vercel → Settings → Environment Variables → edit
  `DARSHIT_PIN` / `NEEL_PIN` → Redeploy. Old sessions expire in 12 hours.
- **Updating the software:** upload the new zip / push new code → Vercel redeploys.
  Database and projects stay safe in Supabase.
- **Big imported models:** very large GLB/OBJ files (over ~3 MB) may not save
  on this hosting — the editor will say so plainly. Normal furniture models are fine.
- **Queue wait:** plan reading and renders take a few minutes because they
  are picked up from the queue, not instant. The screen says so plainly;
  the user can leave and come back — the result is saved. Nothing picked
  up within 2 hours expires with a plain Retry / Re-read message.
- **Never share:** `SUPABASE_SERVICE_KEY`, `BRIDGE_SECRET`.
  They live only in Vercel env. If one leaks, change it there and redeploy.

## Local run (optional, for testing)

```
npm install
npm run build
```
Then serve `dist/` + `api/index.js` with any Node host, with the same
env vars set. Without Supabase env vars the app runs on in-memory
storage (data resets on restart) — only for a first look.

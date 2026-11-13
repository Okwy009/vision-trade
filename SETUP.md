# Setup guide: Vision Trade + Neodrive

You'll run two projects side by side:

| Project | What it is | Local address | Live host |
|---|---|---|---|
| **Neodrive** | Your main site (static HTML) | http://localhost:8000 | Vercel |
| **Vision Trade** | The trading app (Node server) | http://localhost:3000 | Render |

Both use one **Supabase** project for login.

---

## Part 1: Run both locally in VS Code

### 1. Check Node
In a VS Code terminal (**Terminal → New Terminal**):
```bash
node -v
```
It must print **v22.5.0 or higher**. If not, install the current LTS from https://nodejs.org and restart VS Code.

### 2. Open both projects in one window
1. Unzip `vision-trade.zip` next to your `Neodrive` folder.
2. In VS Code, go to **File → Open Folder…** and pick `Neodrive`. Then **File → Add Folder to Workspace…** and pick `vision-trade`.
3. Save the workspace (**File → Save Workspace As…**) so both open together next time.

### 3. Apply the Neodrive changes
In a terminal inside the **Neodrive** folder:
```bash
git checkout -b vision-trade-integration
git am ../neodrive-vision-trade.patch      # adjust the path to where you saved the patch
```
If `git am` complains, copy the files from `neodrive-changes.zip` over your Neodrive folder instead.

### 4. Start Vision Trade
In a terminal inside **vision-trade**:
```bash
npm install
cp .env.example .env        # Windows PowerShell: copy .env.example .env
npm start
```
Open http://localhost:3000 and sign in as `admin@vision.local` / `admin12345`.

### 5. Start Neodrive
Open a **second** terminal (click **+** in the terminal panel) inside **Neodrive**:
```bash
npx serve -l 8000 .
# or: python -m http.server 8000
```
Open http://localhost:8000. With no Supabase keys yet, the account page runs in demo mode.

---

## Part 2: Create the Supabase project (about 5 minutes)

1. Go to https://supabase.com, sign up, and click **New project**. Choose a region close to your users (e.g. *West EU (London)* for Nigeria) and save the database password somewhere safe.
2. Go to **Project Settings → API** and copy:
   - the **Project URL** (`https://xxxx.supabase.co`)
   - the **anon public** key. Never use the `service_role` key in either project.
3. Go to **Authentication → URL Configuration**:
   - **Site URL**: your Neodrive address (for now `http://localhost:8000`, later your Vercel URL).
   - **Redirect URLs**: add `http://localhost:8000/account.html` and later `https://<your-vercel-site>/account.html`.
4. Go to **Authentication → Providers → Email**. Leave **Confirm email** on (recommended). For quick local testing you can turn it off temporarily.

### Plug the keys in
**Neodrive**: edit `assets/config.js`:
```js
supabaseUrl: 'https://xxxx.supabase.co',
supabaseAnonKey: 'eyJ...',
```
**Vision Trade**: edit `.env`:
```
SUPABASE_URL=https://xxxx.supabase.co
SUPABASE_ANON_KEY=eyJ...
MAIN_SITE_URL=http://localhost:8000
```
Then restart Vision Trade (**Ctrl+C**, then `npm start`).

### Test the flow
1. Go to http://localhost:8000 and click **Trade** in the menu.
2. Create an account, confirming your email if that's on.
3. You land in Vision Trade, signed in, on the Wallet page.
4. Back on Neodrive, the account page shows your name and an **Open Vision Trade** button.

---

## Part 3: Go live

### Vision Trade on Render
1. Push `vision-trade` to a **new GitHub repo** (in VS Code: **Source Control → Publish to GitHub**). Keep it private.
2. In Render, go to **New → Blueprint** and pick that repo. `render.yaml` sets everything up, including a persistent disk for the database. This needs the *Starter* plan; free instances lose data on restart.
3. When prompted, fill in:
   - `ADMIN_EMAIL`, `ADMIN_PASSWORD`: use a strong password.
   - `SUPABASE_URL`, `SUPABASE_ANON_KEY`
   - `MAIN_SITE_URL`: your Vercel address, e.g. `https://neodrive.vercel.app`
4. After deploy, note the URL (e.g. `https://vision-trade.onrender.com`). Optionally add a custom domain like `trade.yourdomain.com` under **Settings → Custom Domains**.

Railway works too: create a project from the repo, add a volume mounted at `/data`, and set the same variables plus `DB_PATH=/data/vision.db`.

### Neodrive on Vercel
1. In `assets/config.js`, replace `https://trade.example.com` with your Render URL.
2. Commit and push the `vision-trade-integration` branch, open a pull request, and merge it into `main`. Vercel redeploys automatically.
3. In Supabase, update **Site URL** to the Vercel address and add `https://<your-vercel-site>/account.html` to **Redirect URLs**.

### Final check
- [ ] Clicking Trade on the live Neodrive opens the live Vision Trade, signed in
- [ ] Create account → confirmation email → link lands on Neodrive and continues to Trade
- [ ] Forgot password email works
- [ ] Admin login works with the new password; the default `admin12345` is gone

---

## How the shared login works

1. A visitor signs in on Neodrive. Supabase gives the browser a short-lived **access token**.
2. Clicking **Trade** sends them to `https://<trade>/sso.html#access_token=…`. The part after `#` is never sent to any server or written to logs, and the page removes it from the address bar immediately.
3. Vision Trade's server asks Supabase who the token belongs to (`/auth/v1/user`). It only proceeds if Supabase says the token is valid.
4. Vision Trade finds or creates the matching trading account and gives the browser its own session cookie. It only links to an existing trading account with the same email if Supabase has **verified** that email.

Signing out of Neodrive doesn't sign the user out of Vision Trade (it has its own session, up to 12 hours). Each site has its own Sign out button.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `node: bad option: --disable-warning` | Node is older than 22. Upgrade. |
| Port 3000 or 8000 already in use | Set `PORT=3001` in `.env` (and `tradeUrl` in Neodrive's config), or serve Neodrive on another port. |
| Neodrive account page still says *Demo mode* | `assets/config.js` keys are empty, or the browser cached the old file. Hard-refresh (Ctrl+Shift+R). |
| "Your login has expired" on the trading app | The Supabase URL/anon key in Vision Trade's `.env` doesn't match Neodrive's. |
| Confirmation email link goes to the wrong place | Fix Site URL and Redirect URLs in Supabase → Authentication → URL Configuration. |
| Supabase emails are slow or rate-limited | The built-in mailer is for testing. Add your own SMTP (e.g. Resend or SendGrid) under Authentication → Emails. |

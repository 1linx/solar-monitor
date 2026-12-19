# Deployment

Two pieces, two machines:

```
 inverter ──LAN── NAS (Portainer)                      Scaleway (PM2)
 dongle :8000     solar-collector ──HTTPS POST──▶  solar-monitor website ◀── your phone (PWA)
                  local SQLite buffer               /api/ingest  → web.db
```

- The **collector** holds the only connection to the dongle, stores every reading locally, and pushes to
  the site. If Scaleway or the home internet is down it keeps collecting, then catches up.
- The NAS only makes **outbound** connections. No port forwarding at home.
- The **site** never talks to the inverter. It only shows what the collector sends.

Order: set up Scaleway first (so the collector has somewhere to push), then the NAS.

---

## 1. Website on Scaleway (PM2)

Same shape as the other apps on the box.

### Get the code

```sh
ssh scaleway
git clone <repo url> ~/solar-monitor
cd ~/solar-monitor
npm ci          # may compile better-sqlite3: needs make + g++ (already on the box for other apps)
```

### Configure

The database lives **outside** the repo, so deploys can never touch it:

```sh
mkdir -p /home/apps/solar-monitor-data   # same place as the other apps' data
# if /home/apps isn't yours: sudo mkdir -p … && sudo chown $USER /home/apps/solar-monitor-data
```

Generate the secrets **on the server** (so they never leave it):

```sh
npm run -s secret          # → INGEST_TOKEN   (also goes in the NAS stack)
npm run -s secret          # → SESSION_SECRET
npm run -s hash-password   # prompts for your login password → APP_PASSWORD_HASH
npm run -s totp-setup      # registers your authenticator app → TOTP_SECRET (see below)
```

#### Registering the authenticator app (2FA)

`npm run -s totp-setup` prints a QR code in the terminal (widen the window if it wraps).

1. In the authenticator app, add an account by scanning the QR code. It appears as **Solar Monitor**.
   If scanning doesn't work, choose "enter a setup key" and type the key it prints (time-based, 6 digits).
2. Type the 6-digit code the app now shows back into the terminal. The script checks it.
3. Only after a correct code does it print `TOTP_SECRET=…`. Put that line in `.env`.

If you run it again, the new secret replaces the old one once you put it in `.env`. Delete the old
"Solar Monitor" entry from the app.

**Lost your phone?** SSH to the server, run `npm run -s totp-setup` with the new phone, replace
`TOTP_SECRET` in `.env`, then `pm2 restart solar-monitor --update-env`. Changing `TOTP_SECRET` or
`APP_PASSWORD_HASH` signs out every device, including the lost one.

Create `~/solar-monitor/.env`:

```sh
WEB_DB_PATH=/home/apps/solar-monitor-data/web.db
PORT=3040                                   # free port for PM2 (check `pm2 list` / `ss -ltnp`)
ORIGIN=https://solar.example.com            # exact public URL, or login is rejected as cross-site
ADDRESS_HEADER=X-Forwarded-For              # real client IP for login throttling (behind the proxy)
XFF_DEPTH=1
INGEST_TOKEN=<secret 1>
SESSION_SECRET=<secret 2>
APP_PASSWORD_HASH=scrypt:32768:8:1:...      # contains no "$", safe to paste as-is
TOTP_SECRET=<from totp-setup>
SESSION_DAYS=30                             # how long a device stays signed in
PV1_ARRAY=B                                 # see NOTES.md: PV2 is most likely the 12-panel array
PV2_ARRAY=A
OCTOPUS_API_KEY=<optional>                  # Octopus dashboard → Developer settings; powers the Octopus page
VAPID_PUBLIC_KEY=<optional>                 # npm run -s vapid-keys: push notifications for new Octoplus events
VAPID_PRIVATE_KEY=<optional>
```

Generate the notification keys once (`npm run -s vapid-keys` prints both lines). Changing them later
means turning notifications on again on each phone. Notifications are signed with `ORIGIN` as the
contact address, so it must be the real `https://` address.

### Build and run

```sh
npm run build
pm2 start ecosystem.config.cjs     # name: solar-monitor, fork mode, reads .env via --env-file
pm2 save
curl -I localhost:3040             # 303 → /login means it's up
curl localhost:3040/healthz        # ok
```

Migrations run automatically on startup. The PM2 log should also show the retention in force:
`maintenance: raw 30 d, 5-min 730 d, hourly ∞ d, daily ∞`. To change it, add `RETAIN_RAW_DAYS`,
`RETAIN_5MIN_DAYS` or `RETAIN_HOURLY_DAYS` to `.env` (see `.env.example`) and restart.

### Reverse proxy (HTTPS)

**Caddy:**

```
solar.example.com {
	reverse_proxy localhost:3040
}
```

**nginx:** the live page uses Server-Sent Events. The app sends `X-Accel-Buffering: no`, but long
timeouts are still needed:

```nginx
location / {
    proxy_pass http://127.0.0.1:3040;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_http_version 1.1;
    proxy_buffering off;
    proxy_read_timeout 1h;
}
```

HTTPS is required: the PWA install and the `secure` session cookie both depend on it.

### Updates

```sh
cd ~/solar-monitor
git pull --ff-only && npm ci && npm run build && pm2 restart solar-monitor --update-env
curl -I localhost:3040
```

Always run `npm ci`: it's quick when nothing changed, and the build fails with
"failed to resolve import" if a release added a package and it was skipped. If the build fails,
the chain stops before the restart, so the site keeps running the previous version.

### Backups

```sh
sudo tee /etc/cron.daily/backup-solar-monitor <<'EOF'
#!/bin/sh
mkdir -p /var/backups/solar-monitor
sqlite3 /home/apps/solar-monitor-data/web.db ".backup /var/backups/solar-monitor/web-$(date +%F).db"
find /var/backups/solar-monitor -name 'web-*.db' -mtime +30 -delete
EOF
sudo chmod +x /etc/cron.daily/backup-solar-monitor
```

The NAS also keeps the last 30 days of raw readings, so a lost server loses only older history.

---

## 2. Collector on the NAS (Portainer)

### The image

GitHub Actions builds the collector image for both Intel/AMD and ARM on every push to `main` that
touches the collector (`.github/workflows/collector-image.yml`), and publishes it as
`ghcr.io/1linx/solar-monitor-collector:latest`. You can also run it by hand: repo → **Actions →
Collector image → Run workflow**.

The first time it runs, GitHub creates the package as **private**. Either:

- **Make it public** (simplest; the image holds only the code that is already public, and no
  secrets): GitHub → your profile → **Packages → solar-monitor-collector → Package settings →
  Change visibility → Public**. Or,
- keep it private and add a registry in Portainer (**Registries → Add registry → Custom**,
  URL `ghcr.io`, your GitHub username, and a classic personal access token with only
  `read:packages`).

### Create the stack

Portainer → **Stacks → Add stack** → name it `solar` → **Web editor** → paste
`deploy/nas/docker-compose.yml`, then under **Environment variables** set:

| Variable | Value |
|---|---|
| `LUX_HOST` | the dongle's LAN IP |
| `LUX_DATALOG` | 10-char dongle serial |
| `LUX_INVERTER_SERIAL` | 10-char inverter serial |
| `INGEST_URL` | `https://solar.example.com/api/ingest` (leave blank until the site is live) |
| `INGEST_TOKEN` | same value as the server's `INGEST_TOKEN` (blank until then) |

These live only in Portainer, not in the repo (it's public).
Give the dongle a **DHCP reservation** on the router so its IP never moves.

**Only one collector at a time.** The dongle copes badly with several local clients, so stop any
collector running on a laptop before deploying this one.

Deploy, then open the container's **Logs**. You should see:

```
INFO  lux: connected
WARN  push: INGEST_URL not set, readings are stored locally only      (until the site is live)
INFO  push: sending readings to https://solar.example.com              (once it is)
```

A `push: failed … HTTP 401` means the tokens don't match. `lux: dongle has closed the connection
immediately` means the dongle is refusing local clients (see NOTES.md).

Readings live in the `collector-data` volume. Nothing that hasn't been sent to the website is ever
pruned, so you can start collecting before the website exists and it back-fills when connected.
Stopping the stack sends SIGTERM, and the collector closes the dongle socket and SQLite cleanly.

### Turning on grid-charge control

The **Grid charging** card on the Live page is read-only until the collector allows it. Stack →
**Editor** → add `ENABLE_WRITES` = `true` → **Update the stack**. The log then shows
`control: ENABLE_WRITES=true, grid-charge commands from the website will be carried out`.

For the first one, start a short charge (30 min) and check in the LuxCloud app that AC charge is on
with a window covering now; then stop it and check the window has gone and AC charge is back as it
was. To switch control off again, set it to `false` (or remove it) and update the stack.

### Connecting it to the website later

Stack → **Editor** → fill in `INGEST_URL` and `INGEST_TOKEN` → **Update the stack**. The container
restarts and sends everything it has stored, oldest first.

### Updating the collector

Push to `main`, wait for the **Collector image** action to finish, then stack → **Update the stack**
with **Re-pull image and redeploy** switched on. The buffer survives in the volume; it reconnects and
carries on.

### Without GitHub Actions (fallback)

Build on your Mac with Docker Desktop (`linux/amd64` for Intel/AMD, `linux/arm64` for ARM), then
Portainer → **Images → Import**, and set `COLLECTOR_IMAGE=solar-collector:latest` in the stack:

```sh
docker buildx build --platform linux/amd64 -t solar-collector:latest --load .
docker save solar-collector:latest | gzip > solar-collector.tar.gz
```

---

## 3. Install on your phone

Open `https://solar.example.com`, sign in with your password and the current code from the
authenticator app, then:

- **iPhone (Safari):** Share → **Add to Home Screen**.
- **Android (Chrome):** ⋮ menu → **Install app**.

It opens full screen with its own icon. It stays signed in for `SESSION_DAYS` (30 by default), then
asks for the password and a code again. Offline, it shows the last page it loaded, with the badge saying
how old the data is. **Sign out** also deletes that offline copy from the device.

On iPhone the installed app has its own cookie storage, separate from Safari, so sign in once inside the
installed app.

**Notifications:** in the installed app, open **Octopus** and tap **Turn on** under Octoplus events, then
**Allow**. **Send a test** checks it end to end. On iPhone this only works from the Home Screen app
(iOS 16.4+), not from a Safari tab. To stop them, tap **Turn off**, or turn them off for the app in the
phone's Settings → Notifications.

---

## Security summary

- **Login:** password (scrypt-hashed) **plus** a 6-digit authenticator code, checked together, with a
  single generic error. Each code works once. Throttled per IP and globally.
- **Sessions:** signed, `HttpOnly`, `SameSite=Strict`, `__Host-` prefixed on HTTPS. Bound to the password
  hash and TOTP secret, so rotating either signs out everywhere.
- **Fails closed:** if any auth secret is missing, the site serves no data at all.
- **Headers:** strict Content-Security-Policy (scripts from this origin only, nonce-locked), HSTS,
  `X-Frame-Options: DENY`, no-store on every logged-in page.
- **Ingest:** a 256-bit bearer token, compared in constant time; strict per-field validation; batch size cap.
- **Notifications:** sign-up needs a session and a same-origin request; the server only ever sends to
  Apple, Google, Mozilla and Microsoft push services, and messages are encrypted to each device.
- **Home network:** no inbound ports. The NAS only makes outgoing HTTPS requests.

---

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Badge says "Stale … hasn't contacted this site" | NAS/container down, or home internet down. Check Portainer logs |
| Badge says "Stale … can't reach the inverter" | Dongle offline / IP changed / dongle refusing connections |
| "Catching up · N readings queued" | Normal after an outage; drains in batches of 200 |
| Login rejected with 403 | `ORIGIN` doesn't match the URL in the browser |
| Live numbers don't update but a reload works | Proxy buffering SSE: see the nginx block above |
| 503 "Login is not configured" | `APP_PASSWORD_HASH`, `SESSION_SECRET` (32+ chars) or `TOTP_SECRET` missing/invalid in `.env` |
| "Wrong password or code" with the right code | Phone or server clock is off: set both to automatic time (`timedatectl` on the server) |
| "Too many attempts" | 5 failures from your IP in 15 min, or 20 from anywhere in an hour. Wait, or `pm2 restart` to reset |

# Solar Monitor

A self-hosted monitor for a **LuxPower hybrid inverter**. It talks to the inverter's WiFi dongle
directly over the home network instead of going through LuxCloud. It stores every reading and shows
it in an installable web app with live power flow.

Built for a Lux 3600 (3.6 kW hybrid) with 6.4 kWh of battery and two PV arrays. The protocol code
should work for other LuxPower/EG4 models that use the same dongle.

> **Status:** monitoring works, and the battery can be charged from the grid on demand. Control is
> off unless the collector has `ENABLE_WRITES=true`. See [Grid charging](#grid-charging).

## Features

- **Live power flow:** solar → home / battery / grid, updated every 10 s via Server-Sent Events.
- **Today at a glance:** generation, home use, import/export, battery in/out and self-sufficiency,
  from the inverter's own energy counters.
- **Day view:** where power came from (solar, battery, grid) and went (home, battery, export) through
  any day, with the battery level underneath. Days stay available at 5-minute detail for two years.
- **History:** totals for any period (an Octoplus event, a preset like yesterday or last month, or
  any start and end time): home use split by source (solar, battery, grid), where the solar went,
  battery in and out, the smart meter's figures and cost, and a comparison with your usual use.
- **Array comparison:** the two arrays' output per installed kWp through any day, daily yield over the
  last 30 days, and a check on which PV input each array is wired to.
- **Octopus:** your tariff, account balance and what electricity cost (bought, standing charge, earned
  from export) by day and month, from the smart meter; a meter-vs-inverter check; and Octoplus free
  electricity sessions, added to the charge schedule automatically as soon as they're announced.
- **Push notifications:** your phone hears when a new Octoplus event appears and what was scheduled.
- **Battery detail:** state of charge, cell voltages and temperatures, cycle count, health.
- **Honest status:** the app says whether data is live, catching up after an outage, or stale, and why
  (collector offline, or inverter unreachable).
- **Installable PWA:** add it to your phone's home screen; it opens full screen and shows the last
  reading when offline.
- **Survives outages:** the collector buffers locally and backfills when the connection returns.
- **Locked down:** password plus authenticator-app (TOTP) 2FA, a strict CSP, and nothing exposed on
  the home network. See the security summary in [DEPLOY.md](DEPLOY.md#security-summary).

## How it works

```
  Inverter + WiFi dongle            NAS (Docker / Portainer)                Server (PM2)
 ┌───────────────────────┐  LAN   ┌──────────────────────────┐   HTTPS   ┌─────────────────────────┐
 │ TCP :8000             │◀──────▶│ collector                │──────────▶│ SvelteKit website       │◀── phone / browser
 │ Lux framing (A1 1A)   │  poll  │  · one persistent socket │   push    │  · /api/ingest (token)  │    (password login)
 │ over Modbus registers │  10 s  │  · local SQLite buffer   │  batches  │  · SQLite               │
 └───────────────────────┘        └──────────────────────────┘           └─────────────────────────┘
```

- **`collector/`** owns the only connection to the dongle (it copes badly with more than one client).
  It reads input registers 0–119 every 10 s, decodes and scales them, writes them to a local SQLite
  database, and pushes new rows to the website. All its connections are outbound, so nothing at home
  needs to be exposed to the internet.
- **`src/`** is the website: a SvelteKit app (`adapter-node`) that receives readings at `/api/ingest`
  (bearer token), stores them, and serves the dashboard behind a single-user password login.

The dongle protocol is not plain Modbus TCP: it is LuxPower's own framing wrapped around Modbus-style
register reads. It was ported from the reference implementations listed under [Credits](#credits), and
every register is documented with its scaling and source in **[NOTES.md](NOTES.md)**.

## Requirements

- A LuxPower (or EG4) inverter whose WiFi dongle accepts local connections on TCP port 8000.
  Some dongle firmware blocks this. `npm run read-once` will tell you quickly.
- Node.js 20+ (developed on 24).
- For deployment: somewhere on the home LAN to run the collector (Docker), and a server to host the
  website. See **[DEPLOY.md](DEPLOY.md)**.

## Quick start (local)

```sh
git clone https://github.com/1linx/solar-monitor.git
cd solar-monitor
npm ci
cp .env.example .env
```

Fill in `.env`. For a first test you only need the inverter settings:

```sh
LUX_HOST=192.168.1.x         # the dongle's IP on your network
LUX_DATALOG=XXXXXXXXXX       # dongle serial (label or LuxCloud)
```

Check the dongle answers before running anything else:

```sh
npm run read-once            # one read of registers 0–39; prints decoded values and your inverter serial
```

Then run the website and collector together:

```sh
npm run -s secret            # → INGEST_TOKEN, and again for SESSION_SECRET
npm run -s hash-password     # → APP_PASSWORD_HASH (prompts for a password)
npm run -s totp-setup        # → TOTP_SECRET (scan the QR code with your authenticator app)
# put those in .env, with INGEST_URL=http://localhost:5180/api/ingest and WEB_DB_PATH=./data/web.db

npm run dev                  # website: http://localhost:5180
npm run collector            # in a second terminal
```

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Website dev server on port 5180 |
| `npm run collector` | Start the collector (reads `.env`) |
| `npm run read-once` | One-shot diagnostic read of input registers 0–39 |
| `npm run probe -- 0 40 80` | Dump raw register blocks |
| `npm run build` / `npm start` | Production build / run it |
| `npm test` | Unit tests (packet codec, CRC, register decoding, TOTP, auth, ingest validation) |
| `npm run typecheck` | svelte-check + tsc |
| `npm run -s secret` | Generate a random token |
| `npm run -s hash-password` | Generate `APP_PASSWORD_HASH` |
| `npm run -s totp-setup` | Register an authenticator app → `TOTP_SECRET` |
| `npm run -s vapid-keys` | Generate the push notification keys → `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` |

Stop the collector before running `read-once` or `probe`, so only one client talks to the dongle.

## Project layout

```
collector/            NAS process
  lux/packet.ts       frame encode/decode, CRC, stream reassembly
  lux/registers.ts    register decoding and scaling
  lux/client.ts       persistent connection, reconnect/backoff, request matching
  pusher.ts           batched HTTPS push with local buffering
  schema.ts           reading columns shared with the website
src/                  SvelteKit website (routes, auth, service worker)
migrations/           plain SQL migrations, applied at startup
deploy/nas/           Portainer stack for the collector
tests/                Vitest suites, including golden frames from the reference repos
Dockerfile            collector image
ecosystem.config.cjs  PM2 config for the website
```

## Configuration

All settings are environment variables, documented in **[.env.example](.env.example)**. Real values
(serials, IPs, tokens, password hash) belong only in your local `.env`, in Portainer's stack
environment, or in the server's `.env`. Never commit them.

### Grid charging

The Live page has a **Grid charging** card: pick a duration (30 min to 4 h) and a target (80–100%),
confirm, and the battery charges from the grid. Stop it any time, and it stops by itself when the
time is up or the battery reaches the target.

How it travels: the button queues a command on the website; the collector collects it with its next
push (within ~10 s), carries it out and reports back. Nothing connects into the home network.

Safety:

- **Off by default.** The collector only acts on commands with `ENABLE_WRITES=true` in its own
  environment (the Portainer stack). A compromised website can't switch that on.
- **Two commands only**, start and stop charging. The collector translates them into writes to an
  allow-list of registers (21 bit 7, 67, 68–73) and refuses anything else.
- **Leaves your own schedule alone.** It uses a free AC charge window, and on stop puts the AC charge
  switch and the SOC limit back as they were.
- **A fixed end time on the inverter**, so a charge ends even if the NAS or the internet drops.
- **Commands expire after 2 minutes**, so a press during an outage never fires later.
- **Every action is logged** (`control_log`), including automatic stops, and shown on the page.

### Schedule

The **Schedule** tab plans charges around Octopus events. Pick the kind, the date and start time,
and how long it lasts:

| Kind | Charge window | Why |
|---|---|---|
| **Free electricity** | 1 minute after it starts → 1 minute before it ends | Fill the battery for free; it's then held full, so the house runs on free power for the rest of it |
| **Low-use hour** | 2½ hours before it starts → 1 minute before | Battery full when it begins (and held full until then) |

The website keeps the list; the collector gets a copy with every push, saves it, and carries the
charges out itself, so they still happen if the internet is down at the time. It writes the inverter
window 5 minutes before the charge and clears it when the charge ends (inverter windows repeat
daily and have no date, so they can't be set days ahead). Removing an event mid-charge stops it within
seconds. Charges can't cross midnight; the page says when that shortens one.

Register details are in [NOTES.md](NOTES.md#holding-registers-used-for-grid-charge-control-collectorcontrolts).

### Arrays

The Arrays page divides each PV input's output by its array's capacity (W/kWp and kWh/kWp), so the
12-panel and 4-panel arrays compare like-for-like. Panel counts, orientation and tilt live in
`src/lib/server/config.ts`; which input each array is on comes from `PV1_ARRAY` / `PV2_ARRAY`.

The page also checks that mapping. Arrays at the same tilt in the same place should land within about
2× of each other per kWp, so if the inverter's lifetime totals only make sense with PV1 and PV2 swapped,
it says so and gives the settings to change. It also shows when in the day each input's output is
centred: the earlier one faces further east.

### History

The History page gives raw numbers, not charts, for any period: pick an Octoplus event you took part
in, a preset (today, yesterday, last 7 days, this or last month, this year), or any start and end
time. The address keeps the period, so a bookmark reopens it.

Totals come from integrating the power readings over the period, from the finest data still kept
(10-second readings for 30 days, then 5-minute averages, then hourly). Gaps aren't filled in: if
readings are missing, the page says how much of the period they cover. The inverter's own counters
only count in 0.1 kWh steps and reset at midnight, so they can't give an hour's figures. For whole
days they're shown alongside as a cross-check.

Home use is split by source moment by moment: solar first, then battery, then grid. The same goes
for where the solar went and what charged the battery. Periods on the hour or half hour also show
the smart meter's import and export with their cost, once Octopus has sent them (usually a day or
two later). For periods of up to a day, a "compared with usual" table averages the same times on
the previous 10 weekdays (or weekend days). That's a rough guide to how a Saving Session went;
Octopus uses its own baseline.

### Octopus

Set `OCTOPUS_API_KEY` (Octopus dashboard → Developer settings) and the website syncs every 30 minutes:
smart-meter half-hours for import and export, the prices of every tariff you've had in that time,
your balance and Octoplus status, and events from your flexibility campaigns (free electricity
sessions). Costs are worked out at the rate in force for each half-hour, VAT included. Your account
number, MPANs and meter serials are looked up from the key and kept only in the database.

Happy Hours, Power Ups and Saving Sessions come from Octopus's app backend
(`api.backend.octopus.energy`, undocumented; ported from the BottlecapDave Home Assistant integration).
Every response is checked field by field, and if reading any source that feeds the schedule fails for
two hours, the page shows a warning and a notification says so (and again when it recovers).

**Saving Sessions** (use less power, usually announced on the day) are checked every 10 minutes and joined
automatically for your region. The battery charges in the 2½ hours before (straight away at short
notice), and a reminder to use less arrives 15 minutes before each one.

Every event you're signed up or booked for is added to the Schedule automatically the first time a
sync sees it: free electricity sessions, Happy Hours and Power Ups charge during the hour, Saving Sessions
charge in the hours before. A booking cancelled or moved in the Octopus app comes off or moves in the
schedule too. Each event is handled once, so removing one from the Schedule is respected. If one can't
be added (it overlaps another, say), the Octopus page says why and offers a button to add it by hand.

**Weekend Happy Hours:** the Octopus page lists open slots with an estimate of the free energy each is
worth (the house's usual use that hour, plus what the battery can take from its usual level, less
solar), and suggests the best ones your tokens cover. When a new weekend's slots appear you get a
notification with the suggestions. Happy Hours are never booked automatically: tick the slots you want
(suggestions start ticked) and confirm, or book in the Octopus app. Bookings can be cancelled from the
page too.

Smart-meter data reaches Octopus a day or so late, so the Octopus page always trails the Today page.

### Notifications

With `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` set (`npm run -s vapid-keys`), the **Settings** page has
a **Turn on** button for notifications on each device, and lists the devices signed up. Notifications
cover new Octoplus events (what was scheduled, or why it couldn't be), bookings cancelled or moved in
the Octopus app, new Happy Hour slots with suggestions, and losing touch with Octopus.
Messages go through Apple's, Google's or Mozilla's push service, encrypted so only your device can
read them; the server only sends to those services. On iPhone this needs iOS 16.4 or later, and the
app must be added to the Home Screen first.

### Data retention

The website keeps four levels of detail, so the database stays small while years of history survive:

| Table | Detail | Kept | Size |
|---|---|---|---|
| `readings` | every ~10 s reading | 30 days (`RETAIN_RAW_DAYS`) | ~60 MB |
| `readings_5min` | 5-minute avg / min / max | 2 years (`RETAIN_5MIN_DAYS`) | ~20 MB |
| `readings_1h` | hourly avg / min / max | forever (`RETAIN_HOURLY_DAYS=0`) | ~1 MB/year |
| `readings_daily` | per day (Europe/London): the inverter's own kWh counters, SOC range, peaks | forever | ~150 KB/year |

Summaries are rebuilt every 5 minutes from new raw readings, including late ones the collector
back-fills after an outage. Old data is deleted hourly, but never while the collector is catching up
or before it has been summarised. SQLite reuses the freed space, so the file levels off rather than
shrinking.

## Roadmap

- [x] Local protocol client, collector, SQLite storage
- [x] Live page, push to remote site, installable PWA
- [x] Password + authenticator-app 2FA
- [x] Rollups and retention on the server (raw 30 d → 5-min 2 y → hourly and daily forever)
- [x] Arrays: both arrays per kWp, daily yield, PV1/PV2 wiring check
- [x] Today: power in and out through the day, battery level, the day's totals
- [x] History: totals for any period or Octoplus event, by source, with meter figures
- [x] Grid charge on demand behind `ENABLE_WRITES`: allow-listed registers, a confirmation step and
      a permanent log, queued on the server and picked up by the collector (no inbound connections)
- [x] Scheduled charges for Octopus free-electricity and low-use hours, run by the collector
- [x] Octopus: meter data and costs, tariffs, balance, free electricity sessions → one-tap scheduling
- [x] Add Octopus events to the schedule automatically, with push notifications
- [ ] Tariff awareness (e.g. Octopus Agile) for cheap-rate charging

## Credits

The dongle protocol and register map were ported from, and cross-checked against:

- [celsworth/lxp-bridge](https://github.com/celsworth/lxp-bridge) and its wiki: MIT, © Chris Elsworth
- [jaredmauch/eg4-bridge](https://github.com/jaredmauch/eg4-bridge), a maintained fork: MIT, © Chris Elsworth
- [ant0nkr/luxpower-ha-integration](https://github.com/ant0nkr/luxpower-ha-integration): MIT, © ant0nkr

See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). This project is not affiliated with LuxPower.

# Roam

Community-powered turn-by-turn navigation, Waze-style. Web app first (installable PWA), native later.

**What works now**

- OpenStreetMap vector map, day/night styles modelled on how Waze builds its map skins (`src/map/wazeSkin.ts`)
- Address/place search with autocomplete and recents
- Long-press (or right-click) the map to drive anywhere
- Routing with alternatives, tap to pick
- Turn-by-turn: maneuver banner, "then" preview, ETA, speedometer
- Voice prompts (far / mid / now, distance scaled by speed)
- Off-route detection with automatic rerouting
- Follow camera (tilted, heading-up, zooms out at speed), screen kept on
- Live hazard reports: police, crash, hazard, traffic jam, road closed, speed camera
  - Realtime: other drivers' reports show up instantly
  - "Police ahead" voice alert + "Still there?" card when a report sits on your route
  - Votes extend or kill reports; everything auto-expires
- Accounts + points + leaderboard (anonymous by default, link an email to keep points)
- Live traffic overlay (TomTom)
- Anonymous GPS speed samples stored while driving, to build your own traffic data later
- **Drive simulator** (Settings → Simulate driving) so you can test nav at your desk
- Demo mode: runs with no backend, reports live in your browser

## Run it

```bash
npm install
```

```bash
npm run dev
```

Open the URL it prints. To test on your phone (same Wi-Fi), open the `Network:` URL. **GPS needs HTTPS on phones**,
so for real phone testing use a tunnel (e.g. `npx cloudflared tunnel --url http://localhost:5173`) or deploy (see below).

## Go live with Supabase (reports, accounts, points)

1. Create a free project at supabase.com.
2. **SQL Editor** → paste all of `supabase/migrations/0001_init.sql` → Run.
3. **Authentication → Sign In / Providers** → enable **Anonymous sign-ins** (and Email, on by default).
4. **Authentication → URL Configuration** → add your site URL (e.g. `http://localhost:5173` and your deployed URL).
5. **Project Settings → API** → copy the Project URL and the `anon` public key.
6. Make your env file:

```bash
cp .env.example .env.local
```

Fill in `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`, then restart `npm run dev`.

Points: +1 per report, +3 when someone confirms your report, +1 per vote. Points can only be changed by the
database functions; clients can't edit them (RLS + column grants). Reports are rate-limited to 1 per 20 s per user.
Two "not there" votes (outnumbering thumbs-up) kill a report.

## Live traffic

Get a free key at developer.tomtom.com, put it in `.env.local` as `VITE_TOMTOM_KEY`, then toggle **Live traffic** in Settings.

## Deploy

Any static host works (Vercel, Netlify, Cloudflare Pages). Build command `npm run build`, output folder `dist`,
and set the same `VITE_*` env vars in the host's dashboard.

```bash
npm run build
```

## Detailed 3D towns (LiDAR models)

Everywhere else gets generic OSM boxes. A town listed in `public/models/index.json` gets a full model instead:
every building with its real LiDAR height and a fitted roof (flat, gable, cross-gable or hip). It is drawn by
three.js in a clean Google-Maps-style look (matte massing, soft shading). All 23 towns of Fairfield County, CT ship in
the repo, one model per town. Models load once you zoom in near a town and are freed when you pan far away.

To build another town (US only for now, because it uses USGS 3DEP LiDAR), first find the LiDAR project name
that covers it. It is the folder name in the `usgs-lidar-public` S3 bucket, for example `CT_Statewide_B1_2016`.

```bash
python3 -m venv .venv-geo
```

```bash
.venv-geo/bin/pip install -r tools/town-model/requirements.txt
```

```bash
.venv-geo/bin/python tools/town-model/model_town.py --town Fairfield --region US-CT --lidar CT_Statewide_B1_2016 --out public/models
```

`--lidar` takes several projects separated by commas (statewide surveys come in blocks; tiles are read from every
block that overlaps the town). `--buffer-km 0` builds the town alone, so neighbouring towns never overlap. To rebuild
the whole county, two towns at a time (about an hour; each run peaks around 5 GB of RAM):

```bash
PATH=$PWD/.venv-geo/bin:$PATH tools/town-model/fairfield_county.sh
```

### Drive & QC mode

Open `/drive.html` (or Settings → *Test-drive the 3D town models*). Drive with WASD, Shift to boost. The car snaps
to the road you are driving along (steer to pull off, **K** toggles it).
**F** opens navigation: search an address or `#building`, and you get a route with a turn-by-turn banner, ETA,
optional voice prompts and automatic rerouting. **P** turns on autopilot, which drives the route for you (brake to
take over). With the local GeoJSON basemap (artifact build) routing runs on the device over the road graph;
otherwise it asks OSRM.
Press **N** to jump to a random building in town and rate it: **G** good, **1** roof wrong, **2** height wrong,
**3** footprint wrong, **4** other, **M** a building is missing here. Random spot checks give an honest error rate
with a 95% confidence interval; **X** exports every rating as JSON (with coordinates) to feed back into the pipeline.

It downloads about 2.5 GB of laser points for a town this size and takes about 10 minutes on a decent connection.
Stages cache in `--work` (default `.town-work/`), so reruns are fast.

## Before real-world use

The defaults are free **public demo servers**. They are fine for you and a few friends, not for an actual user base:

| Service | Default | Production move |
|---|---|---|
| Map tiles | OpenFreeMap | Fine to keep, or self-host Protomaps (one file on S3/R2) |
| Routing | router.project-osrm.org (demo, no SLA, no traffic) | Self-host OSRM or **Valhalla** (Valhalla supports live traffic weights) on a VPS with your region's OSM extract |
| Search | photon.komoot.io | Self-host Photon, or use a paid geocoder |
| Traffic | TomTom free tier | Aggregate your own `speed_samples` once you have drivers |

## Roadmap to native / car

- **Android + iOS**: wrap this same code with Capacitor, add a background-geolocation plugin (browsers can't track GPS with the screen off, especially iOS).
- **Windows**: install the PWA from Edge/Chrome now, or wrap with Tauri later.
- **Android Auto**: native Car App Library "navigation" template. Needs Google Play review as a nav app.
- **CarPlay**: native CarPlay navigation template. **Requires Apple to grant the CarPlay navigation entitlement**; apply early.
- Neither car platform allows web views, so those screens are native. Routing, reports and the backend are shared.

## Code map

```
src/
  App.tsx                 state machine (browse → preview → nav), nav loop, reroute, simulator
  map/MapController.ts    MapLibre: route layers, markers, traffic, follow camera
  lib/routing.ts          OSRM client
  lib/navigation.ts       progress along route + voice prompt timing
  lib/geo.ts              snapping, distances, bearings
  lib/backend.ts          Supabase backend + local demo backend
  lib/geocode.ts          Photon search / reverse geocoding
  map/townModels.ts       three.js renderer for LiDAR town models (tools/town-model builds them)
  components/             search bar, nav banner/footer, sheets, report cards
supabase/migrations/      database schema, RLS, points logic
```

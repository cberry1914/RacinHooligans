# GRIDLINE — Tampa 33610 Kart Racer

A browser kart-racing demo built on the real streets of east Tampa's **33610** ZIP code. Roads, building footprints, land use and elevation come from real map data, so every built-in or custom track follows roads that actually exist inside the demo zone.

## Run it

```bash
npm install
npm run dev
```

Open `http://localhost:3000`.

Production build:

```bash
npm run build
npm run preview
```

## Optional: Google Maps

The demo works fully without a Google Maps key. It uses a bundled 33610 basemap in Track Lab and hides the in-race Street View button.

To turn on the Google Maps basemap and Street View:

1. Create a key in Google Cloud with **Maps JavaScript API**, **Street View** and **Street View Static API** enabled (billing must be active).
2. Copy `.env.example` to `.env` and set `VITE_GOOGLE_MAPS_API_KEY`.
3. Restart `npm run dev`.

HTTP referrer restrictions on the key should allow your dev or preview origin. If the key fails to load, the app falls back to the bundled map and shows the reason under **Settings → About 33610**.

In Track Lab, each pin gets one Street View picture on the map, taken from the pin and looking along the route. The **Compare** button on a pin opens the interactive Street View panorama at that pin. Street View Static pictures cost about $7 per 1,000 requests, with 10,000 free per month (Google pricing, Dec 2026). One 20-pin track uses 20 requests, and the browser loads each pin picture only once. Interactive panoramas are billed as Dynamic Street View, about $14 per 1,000 loads, with 5,000 free per month.

## Optional: Google Places for building names and uses

The built-in circuits can take building names and uses from Google Places data. The browser never calls the Places API: it reads the cache file `public/data/google-places-33610.json`. The bundled cache starts empty, so the demo works on OpenStreetMap data only.

To fill or refresh the cache:

1. In Google Cloud, enable **Places API (New)** for a key. You can reuse the key from `VITE_GOOGLE_MAPS_API_KEY` or set a separate `GOOGLE_MAPS_API_KEY` in `.env` or `.env.local` (see `.env.example`).
2. Run `npm run places`. The script searches along the three built-in circuits, about every 380 m, with up to 20 places per call. `npm run places -- --dry-run` shows the exact call count and cost estimate without calling Google.
3. The script writes `public/data/google-places-33610.json`. Restart the dev server or rebuild.

Cost: Nearby Search (New) with these fields is the Places API "Nearby Search Pro" SKU, about $32 per 1,000 calls, with 5,000 free calls per month (Google pricing, Dec 2026). One full run is under 30 calls, so it stays inside the free monthly tier.

What the app does with the cache: for each place, the nearest open OpenStreetMap building within 34 m gets the Google name. If that footprint is a generic `building=yes`, it also takes the use-based look and height (for example a casino, hotel, mall, school or shop). If no footprint is near the place, the app adds a simple block beside the nearest road, but only when the spot is clear of roads and other buildings. The key never goes into the cache file.

## Controls (defaults, all remappable in Settings)

| Action | Input |
| --- | --- |
| Throttle | `W` |
| Brake / reverse | `S` |
| Steer | `A` / `D` |
| Power slide | hold `Left Shift` + steer; release for a mini-turbo |
| Hop | `Space` |
| Reset to road | `R` |
| Reset camera | `C` |
| Look around / zoom | drag / scroll wheel on the race view |
| Pause | `Esc` or `P` |

Settings has separate tabs for **Controls**, **Audio** and **About 33610**. Music and SFX have their own volume sliders.

## How to play

- **Drive** starts at the home screen. Pick a racer, then pick a saved track. Track creation lives only in **Track Lab**, never inside a race.
- **Racers** have different speed, acceleration, handling, weight and off-road stats. Each drives a simple black stick-figure driver.
- **Tracks** shows built-in circuits plus your saved custom tracks. Rate a track from 1 to 5 stars and save it as a favorite. Best laps and race records are kept in this browser.
- **Track Lab** lets you click roads inside the green 33610 zone to drop 3 to 20 pins. Each new pin must sit within 500 m of the pin before it, measured along the road, so the track stays tight. Pin 1 is the start/finish; visit every pin in order to complete a lap. Pins are checkpoints, not walls, so you can cut through parking lots and side roads. Find a shortcut that beats the standard pace and you earn a mini-boost at the pin. With a Google key, each pin shows a Street View picture on the map, and **Compare** opens Street View at that pin.

## Real data vs. game systems

- **Roads, names, lane counts, road width, building footprints, land use, lakes, canals, traffic signals:** OpenStreetMap (© OpenStreetMap contributors, ODbL). Road width follows the mapped lane count: 3.6 m lanes on arterials, 3.0–3.4 m lanes on local streets, plus a curb or shoulder allowance. A mapped `width` tag wins over the lane estimate. Only real mapped roads and buildings are built: there are no generated fill-in buildings or extra roads. Buildings come from OpenStreetMap footprints and places on Google Maps; lakes, Bellows Lake, the Tampa Bypass Canal and the Florida State Fairgrounds come from OpenStreetMap.
- **Interstates:** I-4 is drawn as a raised concrete deck above the regular streets, with edge barriers, a support pillar row and concrete side faces. Ramps climb from ground streets up to the deck. A route on I-4 stays walled in: the only way on or off is a mapped ramp.
- **Building names and uses near the built-in circuits:** cached Google Places data (`public/data/google-places-33610.json`), when the cache is filled with `npm run places` (see above).
- **Real street objects:** mapped trees (oak-like and palm), street lamps, speed humps and parked cars in real parking lots. Trees, lamp posts and parked cars are solid: you can hit them. Speed humps give a small hop and cost a little speed.
- **Terrain elevation:** Copernicus DEM samples via Open-Meteo. The renderer applies a 3× visual scale so slopes read at kart speed.
- **Inferred:** building heights without map tags, facade styles, pothole positions, pavement discoloration and construction zones. These are seeded per road so they are the same every run.
- **Arcade systems:** drift charge and mini-turbo tiers, AI racers, checkpoint radius, shortcut bonus, rubber-banding and surface grip/speed multipliers.

Bundled map data lives in `public/data/tampa33610.json` and covers roughly `-82.410..-82.354` longitude and `27.977..28.006` latitude. To rebuild it from live sources (needs network access):

```bash
npm run data
```

The script caches its OSM XML, elevation responses and Overpass street-object responses under `scripts/.cache/`. Street objects come from the Overpass API; if the download fails, the script keeps the street objects from the last build. The script also reads OSM multipolygon relations (for example hotel buildings) and linear canals, and keeps large named landmarks such as the Florida State Fairgrounds. Google Street View is not used at build time: the live Street View compare panel and pin pictures load in Track Lab and need a Google Maps key (see above).

## Project layout

- `src/main.ts`, `src/styles.css` — app shell, home, racers, tracks, settings, modals.
- `src/editor.ts` — Track Lab screen and its canvas / Google Maps basemap.
- `src/game/race.ts` — race loop, physics, AI, HUD and results.
- `src/game/world.ts`, `textures.ts`, `kart.ts`, `minimap.ts`, `audio.ts` — 3D world, generated textures, kart model, minimap and synthesised Web Audio.
- `src/map/` — projection helpers, road graph and Google Maps loader.
- `src/data/tracks.ts`, `src/state.ts` — racers, built-in track definitions and local persistence.
- `public/` — bundled map data, racer avatars, hero artwork and favicon.

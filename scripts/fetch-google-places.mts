// Fetches Google Places data for the built-in 33610 circuits and writes the cache the app reads:
// public/data/google-places-33610.json
//
// Usage:
//   npm run places             Calls the Google Places API (New) Nearby Search along the circuits.
//   npm run places -- --dry-run   Shows the search points, call count and cost estimate. No API calls.
//
// Key: set GOOGLE_MAPS_API_KEY (or reuse VITE_GOOGLE_MAPS_API_KEY) in the environment, .env or .env.local.
// Enable "Places API (New)" for that key in Google Cloud. The key stays on this machine; the app
// only reads the written JSON file and never calls Google from the browser for places.
//
// Cost: Nearby Search (New) with place fields is the Places API "Nearby Search Pro" SKU,
// about $32 per 1,000 calls, with 5,000 free calls per month (Google pricing, Dec 2026).

import fs from 'node:fs';
import path from 'node:path';
import { RoadGraph } from '../src/map/graph.ts';
import { BUILTIN_TRACK_DEFS, buildBuiltinTracks } from '../src/data/tracks.ts';
import type { LL, MapData } from '../src/types.ts';

const ROOT = process.cwd();
const DATA = path.join(ROOT, 'public', 'data', 'tampa33610.json');
const OUT = path.join(ROOT, 'public', 'data', 'google-places-33610.json');

// Search circles along the built-in circuits. Each call returns at most 20 places.
const SPACING_METERS = 380;
const RADIUS_METERS = 280;
const MAX_RESULTS = 20;

// Places API (New) Table A types that match real buildings on a street (max 50 types per call).
const INCLUDED_TYPES = [
  'casino', 'hotel', 'resort_hotel', 'motel', 'lodging', 'event_venue', 'convention_center',
  'banquet_hall', 'community_center', 'arena', 'stadium', 'museum', 'fast_food_restaurant', 'movie_theater',
  'library', 'performing_arts_theater', 'school', 'primary_school', 'secondary_school', 'university',
  'church', 'hindu_temple', 'mosque', 'synagogue', 'hospital', 'medical_center', 'medical_clinic',
  'fitness_center', 'shopping_mall', 'department_store', 'supermarket', 'store', 'convenience_store',
  'restaurant', 'bar', 'cafe', 'bakery', 'night_club', 'bank', 'pharmacy', 'gas_station', 'car_dealer',
  'car_repair', 'car_wash', 'corporate_office', 'local_government_office', 'courthouse', 'post_office',
  'police', 'fire_station',
];

const FIELD_MASK = [
  'places.id', 'places.displayName', 'places.location', 'places.types', 'places.primaryType',
  'places.formattedAddress',
].join(',');

const NEARBY_PRO_USD_PER_1000 = 32;
const FREE_CALLS_PER_MONTH = 5000;

interface SearchPoint { lat: number; lng: number; track: string; }

interface RawPlace {
  id?: string;
  displayName?: { text?: string };
  location?: { latitude?: number; longitude?: number };
  types?: string[];
  primaryType?: string;
  formattedAddress?: string;
}

interface CachedPlace {
  id: string; name: string; lat: number; lng: number; types: string[]; primaryType?: string; address?: string;
}

const round = (n: number, d = 6) => { const f = 10 ** d; return Math.round(n * f) / f; };

function readDotEnv(name: string): string {
  for (const file of ['.env.local', '.env']) {
    const p = path.join(ROOT, file);
    if (!fs.existsSync(p)) continue;
    for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m || m[1] !== name) continue;
      return m[2].replace(/^['"]|['"]$/g, '').trim();
    }
  }
  return '';
}

function readKey(): string {
  return (process.env.GOOGLE_MAPS_API_KEY || '').trim()
    || (process.env.VITE_GOOGLE_MAPS_API_KEY || '').trim()
    || readDotEnv('GOOGLE_MAPS_API_KEY')
    || readDotEnv('VITE_GOOGLE_MAPS_API_KEY');
}

function buildSearchPoints(tracks: ReturnType<typeof buildBuiltinTracks>): SearchPoint[] {
  const points: SearchPoint[] = [];
  for (const track of tracks) {
    for (const leg of track.legs) {
      if (leg.points.length < 2) continue;
      let next = 0, walked = 0;
      for (let i = 1; i < leg.points.length; i++) {
        const a = leg.points[i - 1], b = leg.points[i];
        const seg = Math.hypot((b.lng - a.lng) * 98279.78, (b.lat - a.lat) * 111319.49);
        if (seg < 1e-6) continue;
        while (next <= walked + seg) {
          const t = (next - walked) / seg;
          addPoint(points, { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t, track: track.id });
          next += SPACING_METERS;
        }
        walked += seg;
      }
    }
  }
  return points;
}

function addPoint(points: SearchPoint[], p: SearchPoint): void {
  const minGap = SPACING_METERS * 0.5;
  for (const q of points) {
    const d = Math.hypot((q.lng - p.lng) * 98279.78, (q.lat - p.lat) * 111319.49);
    if (d < minGap) return;
  }
  points.push({ lat: round(p.lat, 5), lng: round(p.lng, 5), track: p.track });
}

async function searchNearby(key: string, p: SearchPoint): Promise<RawPlace[]> {
  const res = await fetch('https://places.googleapis.com/v1/places:searchNearby', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': key,
      'X-Goog-FieldMask': FIELD_MASK,
    },
    body: JSON.stringify({
      includedTypes: INCLUDED_TYPES,
      maxResultCount: MAX_RESULTS,
      rankPreference: 'POPULARITY',
      languageCode: 'en',
      regionCode: 'US',
      locationRestriction: {
        circle: { center: { latitude: p.lat, longitude: p.lng }, radius: RADIUS_METERS },
      },
    }),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 500);
    try {
      const err = JSON.parse(text) as { error?: { message?: string; status?: string } };
      if (err.error) detail = `${err.error.status || res.status}: ${err.error.message || ''}`;
    } catch { /* keep raw text */ }
    throw new Error(`Places API error ${res.status} for (${p.lat}, ${p.lng}) — ${detail}`);
  }
  const json = JSON.parse(text) as { places?: RawPlace[] };
  return Array.isArray(json.places) ? json.places : [];
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run');
  const data = JSON.parse(fs.readFileSync(DATA, 'utf8')) as MapData;
  const graph = new RoadGraph(data);
  const tracks = buildBuiltinTracks(graph);
  const points = buildSearchPoints(tracks);
  const maxCalls = points.length;
  const maxCost = (maxCalls * NEARBY_PRO_USD_PER_1000) / 1000;

  console.log(`Built-in circuits: ${tracks.map((t) => `${t.name} (${Math.round(t.length)} m)`).join(', ')}`);
  console.log(`Search points: ${maxCalls} (radius ${RADIUS_METERS} m, spacing ${SPACING_METERS} m, max ${MAX_RESULTS} places each)`);
  console.log(`Worst-case calls: ${maxCalls} ≈ $${maxCost.toFixed(2)} at $${NEARBY_PRO_USD_PER_1000}/1,000 calls. Free tier: ${FREE_CALLS_PER_MONTH.toLocaleString('en-US')} calls/month.`);
  if (maxCalls > FREE_CALLS_PER_MONTH) throw new Error('Too many calls for the free tier. Increase SPACING_METERS.');

  if (dryRun) {
    const byTrack: Record<string, number> = {};
    for (const p of points) byTrack[p.track] = (byTrack[p.track] || 0) + 1;
    console.log('Dry run only. No API calls made. Points per track:', byTrack);
    return;
  }

  const key = readKey();
  if (!key) {
    console.error('No Google API key found. Set GOOGLE_MAPS_API_KEY (Places API (New) enabled) in .env or .env.local, then run npm run places again.');
    process.exit(1);
  }

  const places = new Map<string, CachedPlace>();
  let calls = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    let raw: RawPlace[];
    try {
      raw = await searchNearby(key, p);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      console.error('Stopped before writing the cache, so the old cache is unchanged.');
      process.exit(1);
    }
    calls++;
    for (const r of raw) {
      const lat = r.location?.latitude, lng = r.location?.longitude;
      const name = (r.displayName?.text || '').trim();
      if (!r.id || !name || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      if (places.has(r.id)) continue;
      const place: CachedPlace = {
        id: r.id, name, lat: round(lat as number), lng: round(lng as number),
        types: Array.isArray(r.types) ? r.types.slice(0, 12) : [],
      };
      if (r.primaryType) place.primaryType = r.primaryType;
      if (r.formattedAddress) place.address = r.formattedAddress;
      places.set(r.id, place);
    }
    console.log(`[${i + 1}/${points.length}] ${p.track} (${p.lat}, ${p.lng}): ${raw.length} places, ${places.size} unique`);
    await new Promise((resolve) => setTimeout(resolve, 120));
  }

  const list = [...places.values()].sort((a, b) => a.name.localeCompare(b.name));
  const out = {
    meta: {
      source: 'Google Places API (New) — Nearby Search',
      generated: new Date().toISOString().slice(0, 10),
      searchCount: calls,
      radiusMeters: RADIUS_METERS,
      spacingMeters: SPACING_METERS,
      tracks: BUILTIN_TRACK_DEFS.map((t) => t.id),
      includedTypes: INCLUDED_TYPES,
    },
    places: list,
  };
  fs.writeFileSync(OUT, JSON.stringify(out));
  console.log(`Wrote ${path.relative(ROOT, OUT)} with ${list.length} places from ${calls} calls (list price ≈ $${((calls * NEARBY_PRO_USD_PER_1000) / 1000).toFixed(2)}, free under ${FREE_CALLS_PER_MONTH.toLocaleString('en-US')} calls/month).`);
}

main().catch((err) => { console.error(err); process.exit(1); });

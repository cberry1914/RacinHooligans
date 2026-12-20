/* Cached Google Places data for the built-in 33610 circuits.
   The browser never calls the Places API. It reads public/data/google-places-33610.json,
   which scripts/fetch-google-places.mts fills with "npm run places".
   Places that Google lists on a street near a built-in circuit give that building its name
   and use. If no OpenStreetMap footprint is near a place, a simple block is added when the
   spot is clear of roads and other buildings. Without the cache the app uses OSM only. */

import type { BuildingTuple, LngLat, MapData } from '../types';
import {
  nearestOnSegment, pointInPolygon, polygonArea, polygonCentroid, project, projectLngLat, unproject, type Vec2,
} from './geo';

export interface GooglePlace {
  id: string;
  name: string;
  lat: number;
  lng: number;
  types: string[];
  primaryType?: string;
  address?: string;
}

export interface GooglePlacesCache {
  meta?: {
    source?: string;
    generated?: string;
    searchCount?: number;
    radiusMeters?: number;
    tracks?: string[];
  };
  places: GooglePlace[];
}

export interface PlacesMergeStats {
  places: number;
  matched: number;
  added: number;
}

export async function loadGooglePlacesCache(): Promise<GooglePlacesCache | null> {
  try {
    const res = await fetch('/data/google-places-33610.json', { cache: 'no-cache' });
    if (!res.ok) return null;
    if (!(res.headers.get('content-type') || '').toLowerCase().includes('json')) return null;
    const json = (await res.json()) as GooglePlacesCache;
    if (!json || !Array.isArray(json.places)) return null;
    json.places = json.places.filter((p) => p && typeof p.name === 'string' && p.name.trim().length > 0
      && Number.isFinite(p.lat) && Number.isFinite(p.lng) && Array.isArray(p.types));
    return json;
  } catch {
    return null;
  }
}

interface PlaceRule {
  kind: string; style: 'brick' | 'concrete' | 'glass' | 'stucco' | 'industrial' | 'garage';
  height: number; width: number; depth: number; types: string[];
}

/** Rules in priority order: big landmarks claim a shared building before small shops. */
const RULES: PlaceRule[] = [
  { kind: 'casino', style: 'glass', height: 30, width: 34, depth: 24, types: ['casino'] },
  { kind: 'hotel', style: 'glass', height: 24, width: 28, depth: 18, types: ['resort_hotel', 'hotel', 'motel', 'lodging'] },
  { kind: 'venue', style: 'concrete', height: 15, width: 30, depth: 22, types: ['convention_center', 'event_venue', 'banquet_hall', 'arena', 'stadium', 'community_center'] },
  { kind: 'mall', style: 'glass', height: 11, width: 28, depth: 20, types: ['shopping_mall', 'department_store', 'supermarket'] },
  { kind: 'hospital', style: 'concrete', height: 15, width: 24, depth: 17, types: ['hospital', 'medical_center'] },
  { kind: 'civic', style: 'concrete', height: 11, width: 22, depth: 16, types: ['museum', 'art_gallery', 'library', 'movie_theater', 'performing_arts_theater'] },
  { kind: 'worship', style: 'concrete', height: 11, width: 18, depth: 13, types: ['church', 'hindu_temple', 'mosque', 'synagogue'] },
  { kind: 'school', style: 'brick', height: 10, width: 24, depth: 14, types: ['school', 'primary_school', 'secondary_school', 'university'] },
  { kind: 'office', style: 'concrete', height: 11, width: 20, depth: 15, types: ['corporate_office', 'local_government_office', 'courthouse', 'city_hall', 'post_office', 'police', 'fire_station', 'bank'] },
  { kind: 'industrial', style: 'industrial', height: 8, width: 22, depth: 15, types: ['fitness_center', 'gym', 'storage'] },
  { kind: 'store', style: 'brick', height: 6.5, width: 16, depth: 12, types: ['store', 'convenience_store', 'pharmacy', 'gas_station', 'car_dealer', 'car_repair', 'car_wash'] },
  { kind: 'food', style: 'brick', height: 6, width: 13, depth: 10, types: ['restaurant', 'bar', 'cafe', 'bakery', 'night_club', 'medical_clinic'] },
];

function classifyPlace(place: GooglePlace): PlaceRule | null {
  const primary = place.primaryType || '';
  if (primary) {
    for (const rule of RULES) if (rule.types.includes(primary)) return rule;
  }
  const labels = place.types.filter((t) => typeof t === 'string');
  for (const rule of RULES) for (const t of rule.types) if (labels.includes(t)) return rule;
  return null;
}

/** Same widening the 3D world applies to road widths. */
function raceRoadWidth(w: number): number {
  const extra = w < 9 ? 1.6 : w < 12 ? 1.0 : 0;
  return Math.min(20, w + extra);
}

interface RoadSeg2 { ax: number; az: number; bx: number; bz: number; hw: number; }

interface Footprint {
  idx: number; cx: number; cz: number; r: number; poly?: Vec2[];
}

/** Distance from a point to a building footprint. Zero when the point is inside it. */
function footprintDistance(poly: Vec2[], x: number, z: number): number {
  if (pointInPolygon(x, z, poly)) return 0;
  let best = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const d2 = nearestOnSegment(x, z, a.x, a.z, b.x, b.z).d2;
    if (d2 < best) best = d2;
  }
  return Math.sqrt(best);
}

/** Meta from the cache, for the Settings screen. */
export interface PlacesStatus {
  active: boolean;
  loaded: number;
  matched: number;
  added: number;
  generated: string;
  searchCount: number;
}

export function applyGooglePlaces(data: MapData, places: GooglePlace[]): PlacesMergeStats {
  const stats: PlacesMergeStats = { places: 0, matched: 0, added: 0 };
  if (!places.length || !Array.isArray(data.buildings)) return stats;
  const bbox = data.meta.bbox;

  stats.places = places.length;

  // OSM building lookup: footprint polygon, centroid and bounding radius in local metres.
  const records: Footprint[] = [];
  for (let idx = 0; idx < data.buildings.length; idx++) {
    const bld = data.buildings[idx];
    const pts = bld[5].map((p) => projectLngLat(p));
    if (pts.length < 3 || polygonArea(pts) < 4) continue;
    const c = polygonCentroid(pts);
    let r = 0;
    for (const p of pts) r = Math.max(r, Math.hypot(p.x - c.x, p.z - c.z));
    records.push({ idx, cx: c.x, cz: c.z, r, poly: pts });
  }

  // Road segments with their half width, for placing new blocks off the driving surface.
  const segs: RoadSeg2[] = [];
  for (const road of data.roads) {
    const pts = road[10];
    if (!pts || pts.length < 2) continue;
    const hw = raceRoadWidth(road[3]) / 2;
    let prev = projectLngLat(pts[0]);
    for (let i = 1; i < pts.length; i++) {
      const cur = projectLngLat(pts[i]);
      segs.push({ ax: prev.x, az: prev.z, bx: cur.x, bz: cur.z, hw });
      prev = cur;
    }
  }

  const ordered: { place: GooglePlace; rule: PlaceRule }[] = [];
  for (const place of places) {
    const rule = classifyPlace(place);
    if (!rule) continue;
    if (place.lat < bbox.south || place.lat > bbox.north || place.lng < bbox.west || place.lng > bbox.east) continue;
    ordered.push({ place, rule });
  }
  ordered.sort((a, b) => RULES.indexOf(a.rule) - RULES.indexOf(b.rule));

  const recByIdx = new Map<number, Footprint>();
  for (const rec of records) recByIdx.set(rec.idx, rec);

  const usedBuildings = new Set<number>();
  const usedPlaces = new Set<string>();
  const placed: Footprint[] = [];
  const ids = new Set(data.buildings.map((b) => b[0]));
  let nextId = 900000;
  while (ids.has(nextId)) nextId++;

  for (const { place, rule } of ordered) {
    if (usedPlaces.has(place.id)) continue;
    usedPlaces.add(place.id);
    const pos = project(place.lat, place.lng);
    const name = place.name.trim().slice(0, 48);

    // 1) Nearest unclaimed OSM building (point inside it, or within 12 m of its wall) gets the Google name and use.
    let best = -1, bestD = 12;
    for (const rec of records) {
      if (usedBuildings.has(rec.idx) || !rec.poly) continue;
      if (Math.hypot(rec.cx - pos.x, rec.cz - pos.z) > rec.r + 13) continue;
      const d = footprintDistance(rec.poly, pos.x, pos.z);
      if (d < bestD) { bestD = d; best = rec.idx; }
    }
    if (best >= 0) {
      usedBuildings.add(best);
      const bld = data.buildings[best];
      const rec = recByIdx.get(best);
      const generic = !bld[2] || bld[2] === 'yes';
      if (!bld[1]) bld[1] = name;
      if (generic) {
        bld[3] = rule.style;
        if (bld[4] < rule.height) bld[4] = rule.height;
      }
      // A big place in Google Maps gets a big building here too. When the OSM outline is
      // a small generic box for a casino, hotel, mall or hall, grow it toward the rule size
      // if the larger footprint stays clear of roads and other buildings.
      if (rec && rec.poly && generic && (rule.width >= 18 || rule.height >= 11)) {
        const curArea = polygonArea(rec.poly);
        const targetArea = rule.width * rule.depth * 0.72;
        if (curArea > 1 && curArea < targetArea * 0.78) {
          const k = Math.min(1.6, Math.sqrt(targetArea / curArea));
          const grown = rec.poly.map((p) => ({ x: rec.cx + (p.x - rec.cx) * k, z: rec.cz + (p.z - rec.cz) * k }));
          let clear = true;
          let grownR = 0;
          for (const p of grown) grownR = Math.max(grownR, Math.hypot(p.x - rec.cx, p.z - rec.cz));
          for (const other of records) {
            if (other.idx === best || !other.poly) continue;
            if (Math.hypot(other.cx - rec.cx, other.cz - rec.cz) > grownR + other.r + 4) continue;
            if (polyClose(grown, other.poly, 0.8)) { clear = false; break; }
          }
          if (clear) {
            const grownLL: LngLat[] = grown.map((p) => {
              const ll = unproject(p.x, p.z);
              return [Math.round(ll.lng * 1e6) / 1e6, Math.round(ll.lat * 1e6) / 1e6] as LngLat;
            });
            if (clearOfRoads(segs, rec.cx, rec.cz, grownLL)) {
              bld[5] = grownLL;
              rec.poly = grown;
              let r = 0;
              for (const p of grown) r = Math.max(r, Math.hypot(p.x - rec.cx, p.z - rec.cz));
              rec.r = r;
            }
          }
        }
      }
      stats.matched++;
      continue;
    }

    // 2) No footprint there: add a block beside the nearest road if the spot is clear.
    const dir = nearestRoadDir(segs, pos.x, pos.z);
    let pts: LngLat[] | null = null;
    let r = 0;
    for (const shrink of [1, 0.8, 0.62]) {
      const w = rule.width * shrink, d = rule.depth * shrink;
      const candidate = rectFootprint(pos.x, pos.z, w, d, dir);
      const halfDiag = Math.hypot(w, d) / 2;
      const corners = candidate.map((p) => projectLngLat(p));
      if (clearOfRoads(segs, pos.x, pos.z, candidate)
        && clearOfBuildings(records, placed, pos.x, pos.z, halfDiag, corners)) {
        pts = candidate;
        r = halfDiag;
        break;
      }
    }
    if (!pts) continue;
    const tuple: BuildingTuple = [nextId++, name, rule.kind, rule.style, rule.height, pts];
    data.buildings.push(tuple);
    placed.push({ idx: data.buildings.length - 1, cx: pos.x, cz: pos.z, r });
    stats.added++;
  }

  return stats;
}

function polyClose(a: Vec2[], b: Vec2[], gap: number): boolean {
  const g2 = gap * gap;
  for (const p of a) if (pointInPolygon(p.x, p.z, b)) return true;
  for (const p of b) if (pointInPolygon(p.x, p.z, a)) return true;
  for (let i = 0; i < a.length; i++) {
    const a1 = a[i], a2 = a[(i + 1) % a.length];
    for (let j = 0; j < b.length; j++) {
      const b1 = b[j], b2 = b[(j + 1) % b.length];
      const d2 = Math.min(
        nearestOnSegment(a1.x, a1.z, b1.x, b1.z, b2.x, b2.z).d2,
        nearestOnSegment(a2.x, a2.z, b1.x, b1.z, b2.x, b2.z).d2,
        nearestOnSegment(b1.x, b1.z, a1.x, a1.z, a2.x, a2.z).d2,
        nearestOnSegment(b2.x, b2.z, a1.x, a1.z, a2.x, a2.z).d2,
      );
      if (d2 < g2) return true;
    }
  }
  return false;
}

function nearestRoadDir(segs: RoadSeg2[], x: number, z: number): Vec2 {
  let bestD = Infinity;
  let dir: Vec2 = { x: 1, z: 0 };
  for (const s of segs) {
    const q = nearestOnSegment(x, z, s.ax, s.az, s.bx, s.bz);
    if (q.d2 < bestD) {
      const len = Math.hypot(s.bx - s.ax, s.bz - s.az);
      if (len > 0.5) {
        bestD = q.d2;
        dir = { x: (s.bx - s.ax) / len, z: (s.bz - s.az) / len };
      }
    }
  }
  return dir;
}

function rectFootprint(cx: number, cz: number, width: number, depth: number, dir: Vec2): LngLat[] {
  const ux = dir.x, uz = dir.z, vx = -uz, vz = ux;
  const hw = width / 2, hd = depth / 2;
  const corners: [number, number][] = [[-hw, -hd], [hw, -hd], [hw, hd], [-hw, hd]];
  return corners.map(([a, b]) => {
    const ll = unproject(cx + ux * a + vx * b, cz + uz * a + vz * b);
    return [Math.round(ll.lng * 1e6) / 1e6, Math.round(ll.lat * 1e6) / 1e6];
  });
}

function clearOfRoads(segs: RoadSeg2[], cx: number, cz: number, pts: LngLat[]): boolean {
  const corners = pts.map((p) => projectLngLat(p));
  // The block must sit fully off every driving surface, with 1 m to spare.
  for (const p of [{ x: cx, z: cz }, ...corners]) {
    let minClear = Infinity;
    for (const s of segs) {
      const dx = s.bx - s.ax, dz = s.bz - s.az;
      // Quick reject with the segment bounding circle.
      const mx = (s.ax + s.bx) / 2, mz = (s.az + s.bz) / 2;
      const rad = Math.hypot(dx, dz) / 2 + s.hw + 4;
      const ddx = p.x - mx, ddz = p.z - mz;
      if (ddx * ddx + ddz * ddz > rad * rad) continue;
      const clear = Math.sqrt(nearestOnSegment(p.x, p.z, s.ax, s.az, s.bx, s.bz).d2) - s.hw;
      if (clear < minClear) minClear = clear;
      if (minClear < 1) return false;
    }
  }
  return true;
}

function clearOfBuildings(
  records: Footprint[], placed: Footprint[], x: number, z: number, rNew: number, corners: Vec2[],
): boolean {
  const points: { x: number; z: number; gap: number }[] = [
    { x, z, gap: rNew + 2.5 },
    ...corners.map((c) => ({ x: c.x, z: c.z, gap: 2 })),
  ];
  for (const p of points) {
    for (const rec of records) {
      if (!rec.poly) continue;
      if (Math.hypot(rec.cx - p.x, rec.cz - p.z) > rec.r + p.gap + 8) continue;
      if (footprintDistance(rec.poly, p.x, p.z) < p.gap) return false;
    }
    for (const rec of placed) {
      if (Math.hypot(rec.cx - p.x, rec.cz - p.z) < rec.r + p.gap) return false;
    }
  }
  return true;
}

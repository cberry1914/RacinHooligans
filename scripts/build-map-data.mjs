// Builds the compact Tampa 33610 demo map from OpenStreetMap and open elevation data.
// Usage: npm run data
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { XMLParser } from 'fast-xml-parser';

const ROOT = process.cwd();
const CACHE_XML = path.join(ROOT, 'scripts', '.cache', 'osm-33610.xml');
const OUT = path.join(ROOT, 'public', 'data', 'tampa33610.json');
const BBOX = { west: -82.410, south: 27.977, east: -82.354, north: 28.006 };

function round(n, d = 6) { const f = 10 ** d; return Math.round(n * f) / f; }
const LAT_M = 111320;
const LON_M = 111320 * Math.cos((27.9915 * Math.PI) / 180);

async function ensureXml() {
  fs.mkdirSync(path.dirname(CACHE_XML), { recursive: true });
  if (fs.existsSync(CACHE_XML) && fs.statSync(CACHE_XML).size > 1_000_000) return;
  console.log('Downloading OSM extract for the 33610 demo zone...');
  const url = `https://api.openstreetmap.org/api/0.6/map?bbox=${BBOX.west},${BBOX.south},${BBOX.east},${BBOX.north}`;
  const res = await fetch(url, { headers: { 'User-Agent': 'GridlineKartDemo/1.0 (offline demo build)' } });
  if (!res.ok) throw new Error(`OSM download failed: ${res.status}`);
  fs.writeFileSync(CACHE_XML, await res.text());
}

let oldData = null;
try { oldData = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch { /* first build */ }

async function fetchElevation(rows, cols) {
  const cache = path.join(ROOT, 'scripts', '.cache', 'elevation-15x19.json');
  if (fs.existsSync(cache)) {
    const cached = JSON.parse(fs.readFileSync(cache, 'utf8'));
    if (cached.rows === rows && cached.cols === cols) return cached;
  }
  if (oldData?.elevation && oldData.elevation.rows === rows && oldData.elevation.cols === cols) {
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    fs.writeFileSync(cache, JSON.stringify(oldData.elevation));
    return oldData.elevation;
  }
  const lats = [], lons = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      lats.push(BBOX.south + (BBOX.north - BBOX.south) * (r / (rows - 1)));
      lons.push(BBOX.west + (BBOX.east - BBOX.west) * (c / (cols - 1)));
    }
  }
  const values = [];
  for (let i = 0; i < lats.length; i += 60) {
    const la = lats.slice(i, i + 60).map((v) => v.toFixed(5)).join(',');
    const lo = lons.slice(i, i + 60).map((v) => v.toFixed(5)).join(',');
    const raw = execFileSync('curl', ['-sS', '-m', '40', '--retry', '2', `https://api.open-meteo.com/v1/elevation?latitude=${la}&longitude=${lo}`], { encoding: 'utf8' });
    const j = JSON.parse(raw);
    if (!Array.isArray(j.elevation) || j.elevation.length !== Math.min(60, lats.length - i)) throw new Error('Bad elevation response');
    values.push(...j.elevation.map((v) => round(v, 1)));
  }
  const result = { rows, cols, values };
  fs.writeFileSync(cache, JSON.stringify(result));
  return result;
}

function metersArea(pts) {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], q = pts[(i + 1) % pts.length];
    a += (p[0] * LON_M) * (q[1] * LAT_M) - (q[0] * LON_M) * (p[1] * LAT_M);
  }
  return Math.abs(a) / 2;
}

function polylineLength(pts) {
  let d = 0;
  for (let i = 1; i < pts.length; i++) d += Math.hypot((pts[i][0] - pts[i - 1][0]) * LON_M, (pts[i][1] - pts[i - 1][1]) * LAT_M);
  return d;
}

function cleanClosed(pts) {
  if (!pts.length) return pts;
  const first = pts[0], last = pts[pts.length - 1];
  if (pts.length > 1 && first[0] === last[0] && first[1] === last[1]) pts = pts.slice(0, -1);
  // Remove collinear and near-duplicate vertices.
  const out = [];
  for (const p of pts) {
    const q = out[out.length - 1];
    if (!q || Math.abs(p[0] - q[0]) > 1e-6 || Math.abs(p[1] - q[1]) > 1e-6) out.push(p);
  }
  for (let i = out.length - 1; i >= 0 && out.length > 3; i--) {
    const a = out[(i - 1 + out.length) % out.length], b = out[i], c = out[(i + 1) % out.length];
    const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (Math.abs(cross) < 2e-10) out.splice(i, 1);
  }
  return out;
}

function hashId(id) {
  let h = 2166136261 ^ Number(id || 0);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (h >>> 0) % 100000;
}

const DRIVABLE = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential', 'service', 'living_street', 'road', 'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link', 'track']);
const DIRT = new Set(['dirt', 'earth', 'ground', 'mud', 'unpaved', 'compacted', 'sand', 'clay']);
const GRASS = new Set(['grass', 'grassland', 'turf']);

// Road width from the lane count, the way a map user reads it.
// US lane widths: 3.6 m (12 ft) on arterials, about 3.2 m on neighborhood streets.
// Add a shoulder / curb allowance that shrinks on small streets.
// A 'width' tag, when mapped, wins over the lane estimate.
const ROAD_WIDTH_SPEC = {
  motorway: { lane: 3.6, edge: 1.4, lanes: 2 }, trunk: { lane: 3.6, edge: 1.4, lanes: 2 },
  primary: { lane: 3.6, edge: 1.0, lanes: 2 }, secondary: { lane: 3.6, edge: 1.0, lanes: 2 },
  tertiary: { lane: 3.4, edge: 0.8, lanes: 2 }, unclassified: { lane: 3.4, edge: 0.8, lanes: 2 },
  residential: { lane: 3.2, edge: 0.6, lanes: 2 }, living_street: { lane: 3.2, edge: 0.6, lanes: 2 },
  road: { lane: 3.3, edge: 0.8, lanes: 2 }, service: { lane: 3.2, edge: 0.8, lanes: 2 },
  track: { lane: 3.2, edge: 0.6, lanes: 1 },
  motorway_link: { lane: 3.6, edge: 1.0, lanes: 1 }, trunk_link: { lane: 3.6, edge: 1.0, lanes: 1 },
  primary_link: { lane: 3.5, edge: 1.0, lanes: 1 }, secondary_link: { lane: 3.4, edge: 1.0, lanes: 1 },
  tertiary_link: { lane: 3.4, edge: 0.8, lanes: 1 },
};

// Narrowest width a driver sees for each class, even when OSM maps only one lane.
// Keeps parking aisles and side streets wide enough for a kart to pass.
const ROAD_MIN_WIDTH = {
  motorway: 12, trunk: 12, primary: 8.2, secondary: 7.6, tertiary: 7.6, unclassified: 7.6,
  residential: 7.0, living_street: 6.6, road: 7.0, service: 6.6, track: 5.2,
  motorway_link: 6.6, trunk_link: 6.6, primary_link: 6.6, secondary_link: 6.2, tertiary_link: 6.0,
};

function roadWidth(t, cls) {
  const spec = ROAD_WIDTH_SPEC[cls] || ROAD_WIDTH_SPEC.road;
  const rawWidth = parseFloat(String(t.width || '').replace(',', '.'));
  const widthTag = stripUnits(t.width);
  if (Number.isFinite(widthTag) && widthTag >= 2.5 && widthTag <= 30) return { width: round(widthTag, 1), lanes: laneCount(t, spec) };
  void rawWidth;
  const lanes = laneCount(t, spec);
  let w = lanes * spec.lane + spec.edge;
  // A parking lane on a residential street adds real width.
  if (t.parking && /lane|parallel/.test(String(t.parking)) && spec.edge < 0.9) w += 1.2;
  w = Math.max(ROAD_MIN_WIDTH[cls] || 6.4, Math.min(20, w));
  return { width: round(w, 1), lanes };
}

function stripUnits(v) {
  const s = String(v || '').trim().toLowerCase();
  if (!s) return NaN;
  const m = s.match(/^([0-9]+(?:[.,][0-9]+)?)\s*(ft|feet|')?$/);
  if (!m) return NaN;
  const n = parseFloat(m[1].replace(',', '.'));
  return m[2] ? n * 0.3048 : n;
}

function laneCount(t, spec) {
  const lanesTag = String(t.lanes || '').split(';')[0];
  let lanes = Number(lanesTag);
  if (!Number.isFinite(lanes) || lanes < 1) lanes = spec.lanes;
  lanes = Math.max(1, Math.min(8, Math.round(lanes)));
  // A two-way street with one mapped lane still carries two lanes of traffic.
  if (lanes === 1 && String(t.oneway || '') !== 'yes' && spec.lanes >= 2) lanes = 2;
  return lanes;
}

// Real street objects: trees, street lamps and traffic calming (speed humps).
// Pulled from OpenStreetMap through the Overpass API and cached in scripts/.cache.
async function fetchProps() {
  const cache = path.join(ROOT, 'scripts', '.cache', 'props-overpass.json');
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  if (fs.existsSync(cache) && fs.statSync(cache).size > 5000) return JSON.parse(fs.readFileSync(cache, 'utf8'));
  const bbox = `${BBOX.south},${BBOX.west},${BBOX.north},${BBOX.east}`;
  const query = `[out:json][timeout:120];
(
  nwr["natural"="tree"](${bbox});
  nwr["natural"="palm"](${bbox});
  nwr["highway"="street_lamp"](${bbox});
  nwr["traffic_calming"](${bbox});
);
out center tags;`;
  const endpoints = [
    'https://overpass-api.de/api/interpreter',
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  ];
  for (const url of endpoints) {
    try {
      console.log(`Fetching street objects from Overpass (${new URL(url).host})...`);
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'User-Agent': 'GridlineKartDemo/1.0 (offline demo build)', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `data=${encodeURIComponent(query)}`,
        signal: AbortSignal.timeout(130000),
      });
      if (!res.ok) continue;
      const json = await res.json();
      if (!Array.isArray(json.elements)) continue;
      fs.writeFileSync(cache, JSON.stringify(json));
      return json;
    } catch (err) {
      console.warn('Overpass failed:', err instanceof Error ? err.message : String(err));
    }
  }
  console.warn('No street objects downloaded. The map will keep its generated trees and lamps.');
  return { elements: [] };
}

const PALM_RE = /palm|washingtonia|sabal|phoenix|syagrus|butia|roystonea|cocos|arecaceae/i;
function herbSeed(n) {
  let h = 2166136261 ^ Number(n || 0);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (h >>> 0) % 1000;
}

function collectProps(elements) {
  // [kind, lng, lat, aux]  kind: 0 oak-like tree, 1 palm, 2 street lamp, 3 speed hump
  const props = [];
  for (const el of elements) {
    const t = el.tags || {};
    const lat = el.lat ?? el.center?.lat, lng = el.lon ?? el.center?.lon;
    if (lat == null || lng == null) continue;
    if (t.natural === 'tree' || t.natural === 'palm') {
      const name = `${t.species || ''} ${t.genus || ''} ${t.taxonomy || ''} ${t.leaf_type || ''}`;
      let palm = t.natural === 'palm' || PALM_RE.test(name);
      if (!palm && !t.species && !t.genus) palm = herbSeed(el.id) < 150;
      else if (!palm && /palm|fan|feather/i.test(`${t.leaf_type || ''} ${t.species || ''}`)) palm = true;
      props.push([palm ? 1 : 0, round(lng), round(lat), Math.min(9, Math.max(2, Math.round(Number(t.height) || 0)))]);
    } else if (t.highway === 'street_lamp') {
      props.push([2, round(lng), round(lat), 0]);
    } else if (t.traffic_calming) {
      const kind = String(t.traffic_calming);
      if (kind === 'bump' || kind === 'hump' || kind === 'table' || kind === 'yes') {
        props.push([3, round(lng), round(lat), 0]);
      }
    }
  }
  return props;
}

function chooseSurface(t, cls) {
  const s = String(t.surface || '').toLowerCase();
  if (cls === 'track') {
    if (s.includes('asphalt') || s.includes('paved') || s.includes('concrete')) return 'dirt';
    return 'dirt';
  }
  if (GRASS.has(s) || t.highway === 'track' && s === 'grass') return 'grass';
  if (DIRT.has(s)) return cls === 'service' ? 'dirt' : 'gravel';
  if (s.includes('concrete') || s.includes('paving_stones')) return 'concrete';
  return 'asphalt';
}

function buildingHeight(t, type) {
  const raw = t.height;
  if (raw) {
    let h = parseFloat(String(raw).replace(',', '.'));
    if (String(raw).includes("'")) h = parseFloat(raw) * 0.3048;
    if (Number.isFinite(h) && h > 2 && h < 180) return round(h, 1);
  }
  const lv = parseFloat(String(t['building:levels'] || '').replace(',', '.'));
  if (Number.isFinite(lv) && lv > 0) return round(Math.min(160, lv * 3.25 + 1.3), 1);
  const all = `${t.building || ''} ${t.amenity || ''} ${t.shop || ''} ${t.tourism || ''} ${t.office || ''}`.toLowerCase();
  if (/casino|hotel|resort/.test(all)) return 32;
  if (/parking/.test(all) || String(t.building).includes('garage')) return 17;
  if (/apartments|dormitory|condo/.test(all)) return 14;
  if (/retail|commercial|office|supermarket|mall|department/.test(all)) return 8.5;
  if (/school|college|university|church|cathedral|mosque|synagogue|worship/.test(all)) return 11.5;
  if (/hospital|stadium|arena/.test(all)) return 19;
  if (/industrial|warehouse|manufacture|factory|hangar/.test(all)) return 9.5;
  if (/house|detached|bungalow|villa|farmhouse/.test(all)) return 5.6;
  if (/garage|garages|shed|hut|carport/.test(all)) return 3.4;
  return 7.2;
}

function buildingStyle(t, height, type) {
  const all = `${t.building || ''} ${t.amenity || ''} ${t.shop || ''} ${t.tourism || ''} ${t.office || ''}`.toLowerCase();
  if (/parking|garage/.test(all)) return 'garage';
  if (/casino|hotel|office|commercial|retail|supermarket|mall/.test(all) && height > 15) return 'glass';
  if (/industrial|warehouse|manufactured|factory/.test(all)) return 'industrial';
  if (/house|residential|apartments|dwelling|garage|roof/.test(all) || type === 'house') return 'stucco';
  if (height > 13 || /casino|hotel|school|church|worship|stadium|arena/.test(all)) return 'concrete';
  return 'brick';
}

// Specific building type used to pick a matching 3D asset (church, home, gas station, ...).
const GAS_NAME = /^(shell|chevron|exxon|bp|citgo|sunoco|marathon|mobil|circle k|racetrac|wawa|7-eleven|speedway|loves|pilot|quiktrip)\b/i;
const CHURCH_NAME = /church|cathedral|chapel|mosque|synagogue|temple|worship|parish|ministr/i;
const SCHOOL_NAME = /school|academy|college|university|elementary|middle school|high school/i;
const DEALER_NAME = /dealership|dealer|auto sales|motors\b|autoplex|auto mall|autonation|carmax|car max|carvana|automotive group/i;
const PLAZA_NAME = /plaza|shopping|mall|marketplace|walmart|publix|target\b|home depot|kroger|costco|sam's club|supermarket|department store/i;
const HOTEL_NAME = /hotel|inn\b|motel|suites|resort|casino|lodge/i;
// Franchise fast-food and quick-service restaurant names.
const FASTFOOD_NAME = /^(mcdonald'?s?|burger king|wendy'?s|taco bell|kfc|kentucky fried chicken|popeyes|subway|chick-?fil-?a|dunkin'?|starbucks|domino'?s|pizza hut|arby'?s|sonic\b|dairy queen|dq\b|papa john'?s|jimmy john'?s|firehouse subs|zaxby'?s|wingstop|checkers|rally'?s|hardee'?s|carl'?s jr|bojangles|culver'?s|five guys|whataburger|jack in the box|steak '?n'? shake|little caesars|jersey mike'?s|chipotle|qdoba|moe'?s southwest|church'?s chicken|pollo tropical|tijuana flats|pdq\b|smoothie king|jamba|baskin|dutch bros|scooter'?s|tropical smoothie|wingstreet|marco'?s pizza|hungry howie'?s|mos\b|moe'?s|fresh kitchen|bolay|waffle house)\b/i;
const APT_NAME = /apartments?|condos?|condominiums?|townhomes?|townhouses?|residences?|senior living|assisted living/i;

function buildingKind(t, type, height, style, area) {
  const name = String(t.name || '');
  const b = type.toLowerCase();
  const tags = [t.building, t.amenity, t.shop, t.office, t.tourism, t.leisure, t.healthcare, t.man_made, t.landuse]
    .filter(Boolean).map((v) => String(v).toLowerCase()).join(' ');
  if (t.amenity === 'fuel' || t.shop === 'fuel' || GAS_NAME.test(name)) return 'gas';
  if (t.amenity === 'place_of_worship' || t.religion || /church|cathedral|chapel|mosque|synagogue|temple/.test(b) || CHURCH_NAME.test(name)) return 'church';
  if (t.amenity === 'school' || t.amenity === 'college' || t.amenity === 'university' || t.amenity === 'kindergarten' || /school|college|university/.test(b) || SCHOOL_NAME.test(name)) return 'school';
  if (t.shop === 'car' || /car_dealership|car sales|showroom/.test(tags) || DEALER_NAME.test(name)) return 'dealership';
  if (t.tourism === 'hotel' || t.tourism === 'motel' || b === 'hotel' || /hotel|motel|resort|casino/.test(tags) || HOTEL_NAME.test(name)) return 'hotel';
  if (t.shop === 'mall' || t.shop === 'department_store' || t.shop === 'supermarket' || /retail|supermarket|mall/.test(b) || PLAZA_NAME.test(name)) return 'plaza';
  if (t.amenity === 'fast_food' || (t.amenity === 'restaurant' && FASTFOOD_NAME.test(name)) || FASTFOOD_NAME.test(name)) return 'fastfood';
  if (t.shop || /^(restaurant|fast_food|cafe|bar|bank|pharmacy|car_wash)$/.test(String(t.amenity || '')) || /convenience|variety_store|dollar|medical_supply/.test(tags)) return 'store';
  if (t.office || b === 'office' || b === 'commercial' || b === 'company' || (height >= 14 && !/house|detached|apartments|residential|dormitory/.test(b))) return 'office';
  if (/apartments|residential|dormitory/.test(b) || t.amenity === 'social_facility' || APT_NAME.test(name)) return 'apartment';
  if (/industrial|warehouse|manufacture|factory|hangar|barn/.test(b) || t.landuse === 'industrial') return 'industrial';
  if (/^(parking|garages?)$/.test(b) || t.amenity === 'parking') return 'garage';
  if (/house|detached|bungalow|villa|farmhouse|semidetached|terrace|mobile_home|cabin|hut|shed/.test(b)) return 'home';
  if (t.amenity === 'fire_station' || t.amenity === 'library' || t.amenity === 'events_venue' || t.amenity === 'community_centre' || t.healthcare || t.leisure || t.amenity === 'casino') return 'civic';
  if (area < 260 && height <= 12) return 'home';
  if (height >= 12 || area > 900) return 'office';
  return 'generic';
}

// Joins open OSM way pieces into closed rings (for multipolygon buildings and areas).
function joinRings(wayIds, wayById, nodes) {
  const segs = [];
  for (const id of wayIds) {
    const w = wayById.get(String(id));
    if (!w) continue;
    const pts = (w.nd || []).map((nd) => nodes.get(nd.ref)).filter(Boolean).map((p) => [p[0], p[1]]);
    if (pts.length >= 2) segs.push(pts);
  }
  const same = (a, b) => Math.abs(a[0] - b[0]) < 1e-7 && Math.abs(a[1] - b[1]) < 1e-7;
  const rings = [];
  while (segs.length) {
    let cur = segs.shift();
    let guard = 0;
    while (cur.length && guard++ < 5000) {
      const b = cur[cur.length - 1];
      if (same(cur[0], b) && cur.length >= 4) { rings.push(cur); break; }
      let found = -1, rev = false;
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i], s0 = s[0], s1 = s[s.length - 1];
        if (same(s0, b)) { found = i; break; }
        if (same(s1, b)) { found = i; rev = true; break; }
      }
      if (found < 0) break;
      let s = segs.splice(found, 1)[0];
      if (rev) s = s.slice().reverse();
      cur = cur.concat(s.slice(1));
    }
  }
  return rings;
}

// Clips a long canal or river line to the demo zone rectangle.
function clipLineToBox(pts, pad = 0.002) {
  const w = BBOX.west - pad, e = BBOX.east + pad, s = BBOX.south - pad, n = BBOX.north + pad;
  const out = [];
  for (let i = 0; i < pts.length - 1; i++) {
    let [x0, y0] = pts[i], [x1, y1] = pts[i + 1];
    let t0 = 0, t1 = 1;
    const dx = x1 - x0, dy = y1 - y0;
    const clip = (p, q) => {
      if (p === 0) return q >= 0;
      const r = q / p;
      if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; }
      else { if (r < t0) return false; if (r < t1) t1 = r; }
      return true;
    };
    const ok = clip(-dx, x0 - w) && clip(dx, e - x0) && clip(-dy, y0 - s) && clip(dy, n - y0);
    if (!ok) continue;
    const a = [round(x0 + dx * t0), round(y0 + dy * t0)];
    const b = [round(x0 + dx * t1), round(y0 + dy * t1)];
    if (out.length && out[out.length - 1][0] === a[0] && out[out.length - 1][1] === a[1]) out.push(b);
    else out.push(a, b);
  }
  return out;
}

function areaKind(t) {
  const all = `${t.landuse || ''} ${t.leisure || ''} ${t.amenity || ''} ${t.natural || ''} ${t.water || ''} ${t.name || ''}`.toLowerCase();
  if (t.amenity === 'parking' || t.parking) return 'parking';
  if (t.natural === 'water' || t.water || t.waterway === 'riverbank' || t.landuse === 'reservoir' || t.landuse === 'basin') return 'water';
  if (/fairground/.test(all)) return 'event';
  if (/cemetery|grave_yard/.test(all)) return 'cemetery';
  // Woodland: these areas are filled with trees only, no buildings or parking lots.
  if (t.natural === 'wood' || t.natural === 'scrub' || t.landuse === 'forest') return 'wood';
  if (/pitch|stadium|playground|recreation_ground/.test(all)) return 'recreation';
  if (/park|garden|grass|meadow|village_green|golf_course|farmland|orchard/.test(all)) return 'park';
  if (/industrial|railway/.test(all)) return 'industrial';
  if (/commercial|retail|casino/.test(all)) return 'commercial';
  if (/residential/.test(all)) return 'residential';
  return null;
}

async function main() {
  await ensureXml();
  console.log('Parsing OSM XML...');
  const parser = new XMLParser({
    ignoreAttributes: false, attributeNamePrefix: '',
    isArray: (name) => ['node', 'way', 'relation', 'nd', 'member', 'tag'].includes(name),
  });
  const osm = parser.parse(fs.readFileSync(CACHE_XML, 'utf8')).osm;
  const getTags = (arr) => { const o = {}; for (const t of arr || []) o[t.k] = t.v; return o; };

  const nodes = new Map();
  for (const n of osm.node || []) {
    nodes.set(n.id, [round(+n.lon), round(+n.lat)]);
  }

  const roads = [], buildings = [], areas = [], signals = [], waterways = [];
  let skippedSmall = 0;
  const wayById = new Map();
  for (const w of osm.way || []) wayById.set(String(w.id), w);

  for (const n of osm.node || []) {
    const t = getTags(n.tag);
    if (t.highway === 'traffic_signals') {
      const ll = nodes.get(n.id);
      if (ll) signals.push(ll);
    }
  }

  for (const w of osm.way || []) {
    const t = getTags(w.tag);
    const rawPts = (w.nd || []).map((nd) => nodes.get(nd.ref)).filter(Boolean);
    if (rawPts.length < 2) continue;

    if (t.highway && DRIVABLE.has(t.highway) && t.area !== 'yes') {
      // Skip tiny parking aisles and driveways, but keep through-service roads.
      const len = polylineLength(rawPts);
      const pts = rawPts.map((p) => [round(p[0]), round(p[1])]);
      if (len < 7) continue;
      const cls = t.highway;
      const { width, lanes } = roadWidth(t, cls);
      const surface = chooseSurface(t, cls);
      roads.push([
        Number(w.id), t.name || (t.ref ? `US ${t.ref.replace(/^US /, '')}` : ''), cls, width,
        lanes, surface, /^motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|road|track/.test(cls) ? 1 : 0,
        t.bridge && t.bridge !== 'no' ? 1 : 0, Math.max(-2, Math.min(3, Number(t.layer) || 0)),
        hashId(w.id), pts,
      ]);
      continue;
    }

    // Linear waterways: canals and named rivers. Tampa Bypass Canal runs along the east side.
    if (t.waterway && ['canal', 'river', 'stream'].includes(t.waterway) && t.tunnel !== 'yes') {
      if (t.waterway !== 'canal' && !t.name) continue;
      const line = clipLineToBox(rawPts.map((p) => [p[0], p[1]]));
      if (line.length >= 2) {
        const width = t.waterway === 'canal' ? 26 : t.waterway === 'river' ? 22 : 6;
        waterways.push([t.name || '', width, line]);
      }
      continue;
    }

    // Closed polygons for areas and buildings.
    const closed = rawPts.length >= 4 && rawPts[0][0] === rawPts[rawPts.length - 1][0] && rawPts[0][1] === rawPts[rawPts.length - 1][1];
    if (!closed) continue;

    if (t.building || t['building:part']) {
      const pts = cleanClosed(rawPts.map((p) => [round(p[0]), round(p[1])]));
      if (pts.length < 3) continue;
      const area = metersArea(pts);
      if (area < 18) { skippedSmall++; continue; }
      if (area > 120000) continue;
      const type = String(t.building || t['building:part'] || 'yes');
      const height = buildingHeight(t, type);
      const kind = buildingKind(t, type, height, buildingStyle(t, height, type), area);
      const style = kind === 'home' ? 'house' : kind === 'church' ? 'church' : kind === 'gas' ? 'stucco' : buildingStyle(t, height, type);
      buildings.push([Number(w.id), t.name || '', type, style, height, pts, kind]);
    }

    const kind = areaKind(t);
    if (kind) {
      const pts = cleanClosed(rawPts.map((p) => [round(p[0]), round(p[1])]));
      if (pts.length < 3) continue;
      const area = metersArea(pts);
      const minArea = kind === 'parking' ? 90 : kind === 'residential' ? 2500 : 180;
      // Named landmarks (for example the Florida State Fairgrounds) may be larger than a city block.
      const maxArea = t.name ? 3000000 : 900000;
      if (area < minArea || area > maxArea) continue;
      areas.push([Number(w.id), t.name || '', kind, pts]);
    }
  }

  // OSM relations: multipolygon buildings and land areas (for example hotel blocks).
  for (const r of osm.relation || []) {
    const t = getTags(r.tag);
    if (t.type !== 'multipolygon' && t.type !== 'building') continue;
    if (!t.building && !t['building:part'] && !areaKind(t)) continue;
    const outer = (r.member || []).filter((m) => m.type === 'way' && (m.role === 'outer' || m.role === '' || !m.role)).map((m) => m.ref);
    if (!outer.length) continue;
    for (const ring of joinRings(outer, wayById, nodes)) {
      const pts = cleanClosed(ring.map((p) => [round(p[0]), round(p[1])]));
      if (pts.length < 3) continue;
      const area = metersArea(pts);
      if (area < 18) continue;
      if (t.building || t['building:part']) {
        if (area > 120000) continue;
        const type = String(t.building || t['building:part'] || 'yes');
        const height = buildingHeight(t, type);
        const kind = buildingKind(t, type, height, buildingStyle(t, height, type), area);
        const style = kind === 'home' ? 'house' : kind === 'church' ? 'church' : kind === 'gas' ? 'stucco' : buildingStyle(t, height, type);
        buildings.push([Number(r.id), t.name || '', type, style, height, pts, kind]);
      } else {
        const kind = areaKind(t);
        if (!kind) continue;
        const minArea = kind === 'parking' ? 90 : kind === 'residential' ? 2500 : 180;
        const maxArea = t.name ? 3000000 : 900000;
        if (area < minArea || area > maxArea) continue;
        areas.push([Number(r.id), t.name || '', kind, pts]);
      }
    }
  }

  // Keep the biggest residential patches, parking lots and event grounds; avoid thousands of tiny lawns.
  const areaCount = {};
  const filteredAreas = areas.filter((a) => {
    const k = a[2];
    areaCount[k] = (areaCount[k] || 0) + 1;
    return k !== 'residential' || areaCount[k] <= 140;
  });

  console.log('Downloading real elevation grid...');
  const elevation = await fetchElevation(15, 19);
  let props = Array.isArray(oldData?.props) && oldData.props.length ? oldData.props : [];
  if (!props.length) {
    let overpass = { elements: [] };
    try { overpass = await fetchProps(); } catch { /* keep the cached props below */ }
    props = collectProps(overpass.elements || []);
  } else {
    console.log('Keeping the existing street props from the last build.');
  }

  const data = {
    meta: {
      area: '33610', city: 'Tampa, FL', title: 'East Tampa · 33610 Demo Zone',
      generated: new Date().toISOString().slice(0, 10),
      bbox: BBOX,
      origin: { lat: 27.9915, lon: -82.382 },
      elevationNote: 'Copernicus DEM via Open-Meteo, metres above sea level. The race engine applies a 3x visual scale.',
      sources: [
        '© OpenStreetMap contributors (ODbL)', 'Elevation: Copernicus DEM via Open-Meteo',
        'Traffic signals, trees, street lamps and traffic calming: OpenStreetMap via Overpass API',
        'Lakes, canals, parks, cemeteries and landmark areas: OpenStreetMap',
      ],
      widthNote: 'Road width comes from mapped lane counts (3.6 m arterial lanes, 3.0-3.4 m local lanes) plus a curb/shoulder allowance.',
    },
    elevation,
    roads, buildings, areas: filteredAreas, signals, props, waterways,
  };

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(data));
  const size = fs.statSync(OUT).size;
  const classes = {};
  for (const r of roads) classes[r[2]] = (classes[r[2]] || 0) + 1;
  const styles = {};
  for (const b of buildings) styles[b[3]] = (styles[b[3]] || 0) + 1;
  const bKinds = Object.create(null);
  for (const b of buildings) bKinds[b[6]] = (bKinds[b[6]] || 0) + 1;
  const kinds = {};
  for (const a of filteredAreas) kinds[a[2]] = (kinds[a[2]] || 0) + 1;
  console.log(`Wrote ${path.relative(ROOT, OUT)} (${(size / 1024 / 1024).toFixed(2)} MB)`);
  const propKinds = { oak: 0, palm: 0, lamp: 0, hump: 0 };
  for (const p of props) propKinds[['oak', 'palm', 'lamp', 'hump'][p[0]]]++;
  console.log({ nodes: nodes.size, roads: roads.length, classes, buildings: buildings.length, styles, buildingKinds: bKinds, areas: filteredAreas.length, areaKinds: kinds, signals: signals.length, props: propKinds, waterways: waterways.length, skippedSmall });
}

main().catch((err) => { console.error(err); process.exit(1); });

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

async function fetchElevation(rows, cols) {
  const cache = path.join(ROOT, 'scripts', '.cache', 'elevation-15x19.json');
  if (fs.existsSync(cache)) {
    const cached = JSON.parse(fs.readFileSync(cache, 'utf8'));
    if (cached.rows === rows && cached.cols === cols) return cached;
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

function roadWidth(t, cls) {
  const lanesTag = String(t.lanes || '').split(';')[0];
  let lanes = Number(lanesTag);
  if (!Number.isFinite(lanes) || lanes < 1) lanes = 0;
  if (lanes > 8) lanes = 8;
  if (lanes > 0) {
    const w = cls === 'service' ? Math.max(3.8, lanes * 3.0 + 0.5) : Math.max(4, lanes * 3.2 + 0.8);
    return round(Math.min(w, 18), 1);
  }
  const base = {
    motorway: 11.5, trunk: 10.5, primary: 9.2, secondary: 8.6, tertiary: 7.6, unclassified: 6.2,
    residential: 6.2, service: 4.4, living_street: 5, road: 6, motorway_link: 6.5, trunk_link: 6.5,
    primary_link: 6, secondary_link: 5.6, tertiary_link: 5.4, track: 4.6,
  }[cls] || 6;
  return base;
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

function areaKind(t) {
  const all = `${t.landuse || ''} ${t.leisure || ''} ${t.amenity || ''} ${t.natural || ''} ${t.water || ''} ${t.name || ''}`.toLowerCase();
  if (t.amenity === 'parking' || t.parking) return 'parking';
  if (t.natural === 'water' || t.water || t.waterway === 'riverbank' || t.landuse === 'reservoir' || t.landuse === 'basin') return 'water';
  if (/fairground/.test(all)) return 'event';
  if (/cemetery|grave_yard/.test(all)) return 'cemetery';
  if (/pitch|stadium|playground|recreation_ground/.test(all)) return 'recreation';
  if (/park|garden|grass|meadow|village_green|golf_course/.test(all)) return 'park';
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

  const roads = [], buildings = [], areas = [], signals = [];
  let skippedSmall = 0;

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
      const width = roadWidth(t, cls);
      const surface = chooseSurface(t, cls);
      roads.push([
        Number(w.id), t.name || (t.ref ? `US ${t.ref.replace(/^US /, '')}` : ''), cls, width,
        Number(t.lanes) || 0, surface, /^motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|road|track/.test(cls) ? 1 : 0,
        t.bridge && t.bridge !== 'no' ? 1 : 0, Math.max(-2, Math.min(3, Number(t.layer) || 0)),
        hashId(w.id), pts,
      ]);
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
      const style = buildingStyle(t, height, type);
      buildings.push([Number(w.id), t.name || '', type, style, height, pts]);
    }

    const kind = areaKind(t);
    if (kind) {
      const pts = cleanClosed(rawPts.map((p) => [round(p[0]), round(p[1])]));
      if (pts.length < 3) continue;
      const area = metersArea(pts);
      const minArea = kind === 'parking' ? 90 : kind === 'residential' ? 2500 : 180;
      if (area < minArea || area > 900000) continue;
      areas.push([Number(w.id), t.name || '', kind, pts]);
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

  const data = {
    meta: {
      area: '33610', city: 'Tampa, FL', title: 'East Tampa · 33610 Demo Zone',
      generated: new Date().toISOString().slice(0, 10),
      bbox: BBOX,
      origin: { lat: 27.9915, lon: -82.382 },
      elevationNote: 'Copernicus DEM via Open-Meteo, metres above sea level. The race engine applies a 3x visual scale.',
      sources: ['© OpenStreetMap contributors (ODbL)', 'Elevation: Copernicus DEM via Open-Meteo', 'Traffic signals: OpenStreetMap'],
    },
    elevation,
    roads, buildings, areas: filteredAreas, signals,
  };

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(data));
  const size = fs.statSync(OUT).size;
  const classes = {};
  for (const r of roads) classes[r[2]] = (classes[r[2]] || 0) + 1;
  const styles = {};
  for (const b of buildings) styles[b[3]] = (styles[b[3]] || 0) + 1;
  const kinds = {};
  for (const a of filteredAreas) kinds[a[2]] = (kinds[a[2]] || 0) + 1;
  console.log(`Wrote ${path.relative(ROOT, OUT)} (${(size / 1024 / 1024).toFixed(2)} MB)`);
  console.log({ nodes: nodes.size, roads: roads.length, classes, buildings: buildings.length, styles, areas: filteredAreas.length, kinds, signals: signals.length, skippedSmall });
}

main().catch((err) => { console.error(err); process.exit(1); });

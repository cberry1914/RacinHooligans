import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { AreaTuple, BuildingTuple, LL, MapData, RoadTuple, SurfaceKind, Track } from '../types';
import {
  ORIGIN, clamp, nearestOnSegment, pointInPolygon, project, projectLngLat, polygonArea, polygonCentroid,
  seededRandom, unproject, type Vec2,
} from '../map/geo';
import {
  asphaltTexture, blobShadowTexture, chevronTexture, cloudTexture, concreteRoadTexture, dirtTexture, facadeTexture, grassTexture,
  gravelTexture, makeTextTexture, numberTexture, parkingTexture, roofTexture, sidewalkTexture, waterTexture,
  type FacadeStyle,
} from './textures';

export interface SurfaceQuery {
  surface: SurfaceKind | 'parking';
  label: string;
  roadClass: string;
  roadName: string;
  roadIndex: number;
  grip: number;
  speedMul: number;
  drag: number;
  discolor: number;
  potholeRate: number;
  construction: boolean;
  onRoad: boolean;
  onPavement: boolean;
}

export interface Pothole {
  x: number; z: number; r: number; roadIndex: number;
}

export interface BuildingHit {
  hit: boolean; nx: number; nz: number; depth: number; name: string;
}

interface SolidProp { x: number; z: number; r: number; name: string; base: number; top: number; }
interface SpeedHump { x: number; z: number; tx: number; tz: number; hw: number; }

interface RoadCondition { discolor: number; construction: boolean; potholeRate: number; }

interface RoadSeg {
  ax: number; az: number; bx: number; bz: number; hw: number; roadIndex: number; major: boolean;
  /** Height of this road above the ground in metres. Zero for normal streets. */
  off: number;
}

/** One deck segment of a raised interstate or ramp, for deck height lookups. */
interface ElevSeg {
  ax: number; az: number; bx: number; bz: number; offA: number; offB: number; hw: number;
}

/** Wall line along a route leg that uses an interstate or ramp. Karts must stay between the walls. */
interface BarrierSeg {
  ax: number; az: number; bx: number; bz: number; nx: number; nz: number; hw: number;
  /** Height of the barrier above the ground in metres. Zero for ground-level walls. */
  off: number;
}

interface BuildingBox {
  poly: Vec2[]; minX: number; maxX: number; minZ: number; maxZ: number;
  baseY: number; height: number; name: string;
}

interface PinVisual {
  group: THREE.Group; beam: THREE.Mesh; beamMat: THREE.MeshBasicMaterial; ring: THREE.Mesh;
  ringMat: THREE.MeshBasicMaterial; sprite: THREE.Sprite; spriteMat: THREE.SpriteMaterial; baseY: number;
}

type P3 = [number, number, number];

class GeoBuilder {
  pos: number[] = [];
  norm: number[] = [];
  uv: number[] = [];
  idx: number[] = [];
  count = 0;

  vertex(x: number, y: number, z: number, nx: number, ny: number, nz: number, u: number, v: number): number {
    this.pos.push(x, y, z); this.norm.push(nx, ny, nz); this.uv.push(u, v);
    return this.count++;
  }

  /** Quad with vertices in perimeter order and per-vertex UVs. */
  quad(a: P3, b: P3, c: P3, d: P3, uvs: [number, number][], normal?: P3) {
    let n: P3;
    if (normal) n = normal;
    else {
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
      const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const l = Math.hypot(nx, ny, nz) || 1;
      n = [nx / l, ny / l, nz / l];
    }
    const i0 = this.vertex(a[0], a[1], a[2], ...n, uvs[0][0], uvs[0][1]);
    const i1 = this.vertex(b[0], b[1], b[2], ...n, uvs[1][0], uvs[1][1]);
    const i2 = this.vertex(c[0], c[1], c[2], ...n, uvs[2][0], uvs[2][1]);
    const i3 = this.vertex(d[0], d[1], d[2], ...n, uvs[3][0], uvs[3][1]);
    this.idx.push(i0, i1, i2, i0, i2, i3);
  }

  tri(a: P3, b: P3, c: P3, uvs: [number, number][], normal?: P3) {
    let n: P3;
    if (normal) n = normal;
    else {
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
      const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const l = Math.hypot(nx, ny, nz) || 1;
      n = [nx / l, ny / l, nz / l];
    }
    const i0 = this.vertex(a[0], a[1], a[2], ...n, uvs[0][0], uvs[0][1]);
    const i1 = this.vertex(b[0], b[1], b[2], ...n, uvs[1][0], uvs[1][1]);
    const i2 = this.vertex(c[0], c[1], c[2], ...n, uvs[2][0], uvs[2][1]);
    this.idx.push(i0, i1, i2);
  }

  get empty() { return this.count === 0; }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.norm, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setIndex(this.idx);
    g.computeBoundingSphere();
    return g;
  }
}

const TAU = Math.PI * 2.14;
/** Height of an interstate deck above the ground, in metres. */
const DECK_HEIGHT = 6.5;
/** Length over which a ramp climbs from the ground to the interstate deck. */
const RAMP_TAPER = 95;
/** Largest step up a kart can take onto a ramp in one move, in metres. */
const CLIMB_STEP = 0.75;

// Terrain mesh grid. The kart, roads and props use the same triangle heights as this mesh.
const TERRAIN_SEG_X = 200;
const TERRAIN_SEG_Z = 118;

/** Wider race roads: narrow streets get extra width so small karts can turn and pass. */
function raceRoadWidth(w: number): number {
  const extra = w < 9 ? 1.6 : w < 12 ? 1.0 : 0;
  return Math.min(20, w + extra);
}

/** Adds points along long straight segments so the road follows the terrain instead of floating over it. */
function densify(pts: Vec2[], maxLen: number): Vec2[] {
  if (pts.length < 2) return pts;
  const out: Vec2[] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const len = Math.hypot(b.x - a.x, b.z - a.z);
    const steps = Math.max(1, Math.ceil(len / maxLen));
    for (let k = 1; k <= steps; k++) out.push({ x: a.x + (b.x - a.x) * (k / steps), z: a.z + (b.z - a.z) * (k / steps) });
  }
  return out;
}

/** Squared distance from a point to a polygon (zero inside it). */
function pointPolyDist2(poly: Vec2[], x: number, z: number): number {
  if (pointInPolygon(x, z, poly)) return 0;
  let best = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const d2 = nearestOnSegment(x, z, a.x, a.z, b.x, b.z).d2;
    if (d2 < best) best = d2;
  }
  return best;
}

/** Squared distance between two segments (zero when they cross). */
function segSegDist2(ax: number, az: number, bx: number, bz: number, cx: number, cz: number, dx: number, dz: number): number {
  const cross = (px: number, pz: number, qx: number, qz: number, rx: number, rz: number) => (qx - px) * (rz - pz) - (qz - pz) * (rx - px);
  const o1 = cross(ax, az, bx, bz, cx, cz), o2 = cross(ax, az, bx, bz, dx, dz);
  const o3 = cross(cx, cz, dx, dz, ax, az), o4 = cross(cx, cz, dx, dz, bx, bz);
  if ((o1 > 0) !== (o2 > 0) && (o3 > 0) !== (o4 > 0)) return 0;
  return Math.min(
    nearestOnSegment(ax, az, cx, cz, dx, dz).d2, nearestOnSegment(bx, bz, cx, cz, dx, dz).d2,
    nearestOnSegment(cx, cz, ax, az, bx, bz).d2, nearestOnSegment(dx, dz, ax, az, bx, bz).d2,
  );
}

/** Replaces sharp corners with short curves so the painted course line flows through turns. */
function roundPolyline(pts: Vec2[], radius: number): Vec2[] {
  if (pts.length < 3) return pts;
  const out: Vec2[] = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1], b = pts[i], c = pts[i + 1];
    const ax = a.x - b.x, az = a.z - b.z, cx = c.x - b.x, cz = c.z - b.z;
    const la = Math.hypot(ax, az), lc = Math.hypot(cx, cz);
    if (la < 1e-4 || lc < 1e-4) continue;
    const dot = (ax * cx + az * cz) / (la * lc);
    if (dot < -0.985) { out.push(b); continue; }
    const d = Math.min(radius, la * 0.45, lc * 0.45);
    const p0x = b.x + (ax / la) * d, p0z = b.z + (az / la) * d;
    const p2x = b.x + (cx / lc) * d, p2z = b.z + (cz / lc) * d;
    const steps = 4;
    for (let k = 0; k <= steps; k++) {
      const t = k / steps, mt = 1 - t;
      out.push({ x: mt * mt * p0x + 2 * mt * t * b.x + t * t * p2x, z: mt * mt * p0z + 2 * mt * t * b.z + t * t * p2z });
    }
  }
  out.push(pts[pts.length - 1]);
  return out;
}

interface TypedBuilding {
  pts: Vec2[]; c: Vec2; base: number; height: number; kind: string; obb: OBB; area: number;
}

interface OBB { cx: number; cz: number; ax: number; az: number; len: number; wid: number; }

/** Smallest rectangle around a footprint: centre, long-axis unit vector and side lengths. */
function orientedOBB(pts: Vec2[]): OBB {
  let best: OBB = { cx: 0, cz: 0, ax: 1, az: 0, len: 1, wid: 1 };
  let bestArea = Infinity;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const p = pts[i], q = pts[(i + 1) % n];
    const ang = Math.atan2(q.z - p.z, q.x - p.x);
    const ux = Math.cos(ang), uz = Math.sin(ang), vx = -uz, vz = ux;
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const r of pts) {
      const u = r.x * ux + r.z * uz, v = r.x * vx + r.z * vz;
      if (u < minU) minU = u; if (u > maxU) maxU = u;
      if (v < minV) minV = v; if (v > maxV) maxV = v;
    }
    const lu = maxU - minU, lv = maxV - minV;
    const area = lu * lv;
    if (area >= bestArea) continue;
    bestArea = area;
    const cu = (minU + maxU) / 2, cv = (minV + maxV) / 2;
    const cx = cu * ux + cv * vx, cz = cu * uz + cv * vz;
    if (lu >= lv) best = { cx, cz, ax: ux, az: uz, len: lu, wid: lv };
    else best = { cx, cz, ax: vx, az: vz, len: lv, wid: lu };
  }
  return best;
}

/** Adds a yaw-rotated box to a geometry builder. */
function addBox(b: GeoBuilder, cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, yaw = 0) {
  const exx = Math.cos(yaw), exz = Math.sin(yaw), ezx = -Math.sin(yaw), ezz = Math.cos(yaw);
  const hx = sx / 2, hy = sy / 2, hz = sz / 2;
  const P = (a: number, c: number, y: number): P3 => [cx + exx * a + ezx * c, cy + y, cz + exz * a + ezz * c];
  const q = (a: P3, b2: P3, c2: P3, d: P3, nx: number, ny: number, nz: number) =>
    b.quad(a, b2, c2, d, [[0, 0], [1, 0], [1, 1], [0, 1]], [nx, ny, nz]);
  q(P(-hx, hz, -hy), P(hx, hz, -hy), P(hx, hz, hy), P(-hx, hz, hy), ezx, 0, ezz);
  q(P(hx, -hz, -hy), P(-hx, -hz, -hy), P(-hx, -hz, hy), P(hx, -hz, hy), -ezx, 0, -ezz);
  q(P(hx, hz, -hy), P(hx, -hz, -hy), P(hx, -hz, hy), P(hx, hz, hy), exx, 0, exz);
  q(P(-hx, -hz, -hy), P(-hx, hz, -hy), P(-hx, hz, hy), P(-hx, -hz, hy), -exx, 0, -exz);
  q(P(-hx, -hz, hy), P(hx, -hz, hy), P(hx, hz, hy), P(-hx, hz, hy), 0, 1, 0);
  q(P(-hx, hz, -hy), P(hx, hz, -hy), P(hx, -hz, -hy), P(-hx, -hz, -hy), 0, -1, 0);
}

/** Pitched gable roof over a footprint's bounding rectangle. */
function addGableRoof(pitched: GeoBuilder, gable: GeoBuilder, obb: OBB, baseY: number, wallH: number, rise: number) {
  const { cx, cz, ax, az, len, wid } = obb;
  const px = -az, pz = ax;
  const ov = 0.35, L = len / 2 + ov, W = wid / 2 + ov;
  const P = (a: number, c: number, y: number): P3 => [cx + ax * a + px * c, y, cz + az * a + pz * c];
  const ry = baseY + wallH, top = ry + rise;
  const A = P(L, W, ry), B = P(-L, W, ry), C = P(-L, -W, ry), D = P(L, -W, ry), R1 = P(L, 0, top), R2 = P(-L, 0, top);
  const s = Math.hypot(rise, W) || 1;
  const n1: P3 = [px * rise / s, W / s, pz * rise / s];
  const n2: P3 = [-px * rise / s, W / s, -pz * rise / s];
  const uv = (p: P3): [number, number] => [(p[0] + p[2]) / 3, Math.hypot(p[0] - (cx + ax * L), p[2] - (cz + az * L)) / 3];
  pitched.quad(A, B, R2, R1, [uv(A), uv(B), uv(R2), uv(R1)], n1);
  pitched.quad(C, D, R1, R2, [uv(C), uv(D), uv(R1), uv(R2)], n2);
  gable.tri(A, D, R1, [uv(A), uv(D), uv(R1)], [ax, 0, az]);
  gable.tri(C, B, R2, [uv(C), uv(B), uv(R2)], [-ax, 0, -az]);
}

const FASTFOOD_RE = /^(mcdonald'?s?|burger king|wendy'?s|taco bell|kfc|kentucky fried chicken|popeyes|subway|chick-?fil-?a|dunkin'?|starbucks|domino'?s|pizza hut|arby'?s|sonic\b|dairy queen|dq\b|papa john'?s|jimmy john'?s|firehouse subs|zaxby'?s|wingstop|checkers|hardee'?s|bojangles|culver'?s|five guys|whataburger|jack in the box|steak '?n'? shake|little caesars|jersey mike'?s|chipotle|qdoba|church'?s chicken|waffle house)\b/i;

/** Fallback classifier for older map data with no kind field. */
function inferBuildingKind(name: string, type: string, height: number, area: number): string {
  const n = name.toLowerCase(), t = type.toLowerCase();
  if (/^(shell|chevron|exxon|bp|citgo|sunoco|marathon|mobil|circle k|racetrac|wawa|7-eleven)\b/.test(n)) return 'gas';
  if (/church|cathedral|chapel|mosque|synagogue|temple/.test(n + ' ' + t)) return 'church';
  if (/school|academy|college|university/.test(n + ' ' + t)) return 'school';
  if (/dealership|dealer|auto sales|motors\b/.test(n)) return 'dealership';
  if (/hotel|inn\b|motel|suites|resort|casino/.test(n)) return 'hotel';
  if (/plaza|shopping|mall|walmart|publix|supermarket/.test(n + ' ' + t)) return 'plaza';
  if (FASTFOOD_RE.test(name) || /fast_food/.test(t)) return 'fastfood';
  if (/retail|commercial|office/.test(t) || height >= 14) return 'office';
  if (/apartments|residential|dormitory/.test(t)) return 'apartment';
  if (/industrial|warehouse|manufacture|factory|hangar|barn/.test(t)) return 'industrial';
  if (/parking|garage/.test(t)) return 'garage';
  if (/house|detached|bungalow|villa|farmhouse/.test(t) || (area < 260 && height <= 12)) return 'home';
  return 'generic';
}

const SURFACE_BASE: Record<string, { label: string; grip: number; speedMul: number; drag: number }> = {
  asphalt: { label: 'Pavement', grip: 1.0, speedMul: 1.0, drag: 0 },
  concrete: { label: 'Concrete', grip: 0.97, speedMul: 0.99, drag: 0.01 },
  dirt: { label: 'Dirt road', grip: 0.8, speedMul: 0.82, drag: 0.1 },
  gravel: { label: 'Gravel road', grip: 0.72, speedMul: 0.76, drag: 0.16 },
  grass: { label: 'Grass', grip: 0.56, speedMul: 0.6, drag: 0.3 },
};
const PARKING_BASE = { label: 'Parking lot', grip: 0.95, speedMul: 0.95, drag: 0.015 };

const CLASS_LABEL: Record<string, string> = {
  motorway: 'Interstate', motorway_link: 'Interstate ramp', trunk: 'Highway', trunk_link: 'Highway ramp',
  primary: 'Avenue', primary_link: 'Avenue ramp', secondary: 'Road', secondary_link: 'Road ramp',
  tertiary: 'Connector', tertiary_link: 'Connector ramp', residential: 'Neighborhood street',
  service: 'Service lane', unclassified: 'Local road', living_street: 'Living street', road: 'Road', track: 'Track',
};

function roadCondition(road: RoadTuple): RoadCondition {
  const rand = seededRandom(road[9] * 31 + 7);
  const r1 = rand(), r2 = rand(), r3 = rand();
  const major = road[6] === 1;
  const cls = road[2];
  let discolor = clamp((r1 - 0.32) * 1.45 + (road[5] === 'asphalt' ? 0 : 0.18), 0, 1);
  let construction = cls !== 'service' && cls !== 'motorway' && r2 > 0.87;
  if (construction) discolor = Math.max(discolor, 0.8);
  let potholeRate = r3 < (major ? 0.6 : 0.22) ? 0.35 + rand() * 1.35 : (major ? 0.14 : 0.05);
  if (road[5] === 'dirt' || road[5] === 'gravel') { potholeRate = Math.max(potholeRate, 0.55); discolor = Math.max(discolor, 0.5); }
  if (cls === 'service') { potholeRate *= 0.55; discolor *= 0.65; construction = false; }
  return { discolor, construction, potholeRate };
}

export class RaceWorld {
  scene = new THREE.Scene();
  data: MapData;
  track: Track;
  heightAt: (x: number, z: number) => number;
  pinWorld: Vec2[] = [];
  pinVisuals: PinVisual[] = [];
  sun: THREE.DirectionalLight;
  sky: THREE.Mesh;
  hotspots: THREE.Sprite[] = [];
  startGate: THREE.Group | null = null;
  /** Number of generated fill-in buildings. Always 0 now: only mapped buildings are built. */
  infillBuildings = 0;
  sceneryNear = 700;

  private roadConditions: RoadCondition[] = [];
  private segGrid = new Map<string, RoadSeg[]>();
  private segCell = 32;
  private roadSegsByIndex = new Map<number, RoadSeg[]>();
  private corridor = new Uint8Array(1);
  private parkingPolys: { poly: Vec2[]; minX: number; maxX: number; minZ: number; maxZ: number }[] = [];
  private buildingGrid = new Map<string, BuildingBox[]>();
  private buildingCell = 56;
  private typedBuildings: TypedBuilding[] = [];
  private potholes: Pothole[] = [];
  private potholeGrid = new Map<string, Pothole[]>();
  private potholeCell = 24;
  // Real street objects mapped in OpenStreetMap: trees, lamps, speed humps and parked cars.
  private realTrees: { x: number; z: number; palm: boolean }[] = [];
  private realLamps: { x: number; z: number }[] = [];
  private humps: SpeedHump[] = [];
  private humpGrid = new Map<string, SpeedHump[]>();
  private humpCell = 16;
  private solidGrid = new Map<string, SolidProp[]>();
  private solidCell = 16;
  private solidCount = 0;
  private barriers: BarrierSeg[] = [];
  private barrierGrid = new Map<string, BarrierSeg[]>();
  private barrierCell = 16;
  /** Raised road plan: offsets per dense point for each interstate and ramp. */
  private roadElev = new Map<number, { dense: Vec2[]; offs: number[]; hw: number }>();
  private elevGrid = new Map<string, ElevSeg[]>();
  private elevCell = 32;
  private carCount = 0;
  private routeSamples: Vec2[] = [];
  private routeMats: THREE.MeshBasicMaterial[] = [];
  private routeMeshes: THREE.Mesh[] = [];
  private minElev: number;
  private elevScale = 3;
  private tmpMat = new THREE.Matrix4();
  private tmpQuat = new THREE.Quaternion();
  private envTime = 0;
  private worldCenter: Vec2;
  private terrainHalfW: number;
  private terrainHalfD: number;

  constructor(data: MapData, track: Track) {
    this.data = data;
    this.track = track;
    const ev = data.elevation.values;
    this.minElev = Math.min(...ev);
    this.heightAt = (x, z) => this.sampleHeight(x, z);

    const b = data.meta.bbox;
    const ax = project(b.north, b.west).x, bx = project(b.north, b.east).x;
    const xw = Math.min(ax, bx), xe = Math.max(ax, bx);
    const az = project(b.south, ORIGIN.lon).z, bz = project(b.north, ORIGIN.lon).z;
    const zs = Math.min(az, bz), zn = Math.max(az, bz);
    this.worldCenter = { x: (xw + xe) / 2, z: (zs + zn) / 2 };
    this.terrainHalfW = (xe - xw) / 2;
    this.terrainHalfD = (zn - zs) / 2;

    for (let i = 0; i < data.roads.length; i++) this.roadConditions.push(roadCondition(data.roads[i]));
    for (const pin of track.pins) this.pinWorld.push(project(pin.lat, pin.lng));
    this.sampleRoute();
    this.buildElevPlan();

    this.scene.background = new THREE.Color(0x9bbbd4);
    this.scene.fog = new THREE.FogExp2(0xcfdde4, 0.00042);
    this.sky = this.buildSky();
    this.scene.add(this.sky);
    this.addLights();
    this.sun = this.scene.children.find((c) => c instanceof THREE.DirectionalLight) as THREE.DirectionalLight;

    this.buildTerrain();
    this.addClouds();
    this.buildAreas();
    this.buildRoads();
    this.buildBuildings();
    this.buildGeneratedParking();
    this.collectStreetProps();
    this.buildPotholesAndPatches();
    this.buildSpeedHumps();
    this.buildTrees();
    this.buildParkedCars();
    this.buildStreetlights();
    this.buildTrafficSignals();
    this.buildPins();
    this.buildRouteLine();
    this.buildBarriers();
    this.buildFinishGate();
  }

  // ---------------------------------------------------------------- elevation
  /** Bilinear elevation sample from the data grid, in metres. */
  private sampleRawHeight(x: number, z: number): number {
    const b = this.data.meta.bbox;
    const ll = unproject(x, z);
    const e = this.data.elevation;
    const u = clamp((ll.lng - b.west) / (b.east - b.west), 0, 1) * (e.cols - 1);
    const v = clamp((ll.lat - b.south) / (b.north - b.south), 0, 1) * (e.rows - 1);
    const c0 = Math.floor(u), r0 = Math.floor(v);
    const c1 = Math.min(e.cols - 1, c0 + 1), r1 = Math.min(e.rows - 1, r0 + 1);
    const fu = u - c0, fv = v - r0;
    const a = e.values[r0 * e.cols + c0], b1 = e.values[r0 * e.cols + c1];
    const c = e.values[r1 * e.cols + c0], d = e.values[r1 * e.cols + c1];
    const raw = (a * (1 - fu) + b1 * fu) * (1 - fv) + (c * (1 - fu) + d * fu) * fv;
    return (raw - this.minElev) * this.elevScale;
  }

  /**
   * Height of the rendered terrain surface. It follows the terrain mesh triangles exactly,
   * so roads at a small lift stay above the grass everywhere.
   */
  private sampleHeight(x: number, z: number): number {
    const x0 = this.worldCenter.x - this.terrainHalfW, z0 = this.worldCenter.z - this.terrainHalfD;
    const gx = clamp((x - x0) / (this.terrainHalfW * 2), 0, 1) * TERRAIN_SEG_X;
    const gz = clamp((z - z0) / (this.terrainHalfD * 2), 0, 1) * TERRAIN_SEG_Z;
    const i0 = Math.min(TERRAIN_SEG_X - 1, Math.floor(gx)), j0 = Math.min(TERRAIN_SEG_Z - 1, Math.floor(gz));
    const fx = gx - i0, fz = gz - j0;
    const xa = x0 + (this.terrainHalfW * 2) * (i0 / TERRAIN_SEG_X), xb = x0 + (this.terrainHalfW * 2) * ((i0 + 1) / TERRAIN_SEG_X);
    const za = z0 + (this.terrainHalfD * 2) * (j0 / TERRAIN_SEG_Z), zb = z0 + (this.terrainHalfD * 2) * ((j0 + 1) / TERRAIN_SEG_Z);
    const ha = this.sampleRawHeight(xa, za), hb = this.sampleRawHeight(xb, za);
    const hc = this.sampleRawHeight(xa, zb), hd = this.sampleRawHeight(xb, zb);
    // The mesh quad splits on the b-c diagonal (a=(0,0), b=(1,0), c=(0,1), d=(1,1)).
    if (fx + fz <= 1) return ha + (hb - ha) * fx + (hc - ha) * fz;
    return hd + (hc - hd) * (1 - fx) + (hb - hd) * (1 - fz);
  }

  private roadWidth(ri: number): number {
    return raceRoadWidth(this.data.roads[ri][3]);
  }

  private sampleRoute() {
    this.routeSamples.length = 0;
    for (const leg of this.track.legs) {
      let acc = 0;
      let prev = project(leg.points[0].lat, leg.points[0].lng);
      this.routeSamples.push(prev);
      for (let i = 1; i < leg.points.length; i++) {
        const p = project(leg.points[i].lat, leg.points[i].lng);
        const d = Math.hypot(p.x - prev.x, p.z - prev.z);
        if (d > 1e-4) {
          acc += d;
          if (acc >= 55) { this.routeSamples.push(p); acc = 0; }
        }
        prev = p;
      }
    }
  }

  private nearRoute(x: number, z: number, radius: number): boolean {
    const r2 = radius * radius;
    for (let i = 0; i < this.routeSamples.length; i++) {
      const s = this.routeSamples[i];
      const dx = s.x - x, dz = s.z - z;
      if (dx * dx + dz * dz <= r2) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- raised interstates
  /**
   * Plans the deck height of every interstate mainline and ramp before the world is drawn.
   * Mainlines sit at full deck height. Ramps are joined into chains: a chain climbs from 0 at the
   * ground street end to the deck height over RAMP_TAPER metres, so every ramp meets the road.
   */
  private buildElevPlan() {
    const isMainCls = (cls: string) => cls === 'motorway' || cls === 'trunk';
    const isRampCls = (cls: string) => cls === 'motorway_link' || cls === 'trunk_link';
    const mainLines: Vec2[][] = [];
    const groundLines: Vec2[][] = [];
    const ramps: { ri: number; dense: Vec2[]; cum: number[] }[] = [];
    for (let ri = 0; ri < this.data.roads.length; ri++) {
      const road = this.data.roads[ri];
      const cls = road[2];
      const pts = road[10].map((p) => projectLngLat(p));
      if (pts.length < 2) continue;
      if (isMainCls(cls)) { mainLines.push(pts); continue; }
      if (!isRampCls(cls)) { groundLines.push(pts); continue; }
      const dense = densify(pts, 3);
      const cum: number[] = [0];
      for (let i = 1; i < dense.length; i++) cum.push(cum[i - 1] + Math.hypot(dense[i].x - dense[i - 1].x, dense[i].z - dense[i - 1].z));
      ramps.push({ ri, dense, cum });
    }
    const distTo = (x: number, z: number, lines: Vec2[][]): number => {
      let best2 = Infinity;
      for (const line of lines) {
        for (let i = 1; i < line.length; i++) {
          const q = nearestOnSegment(x, z, line[i - 1].x, line[i - 1].z, line[i].x, line[i].z);
          if (q.d2 < best2) best2 = q.d2;
        }
      }
      return Math.sqrt(best2);
    };

    // Split every ramp where another elevated way ends on its middle (OSM ramps merge into the
    // side of another ramp). Both pieces then share one height at that point, so there is no cliff.
    interface RampPiece { wi: number; s0: number; s1: number; a: Vec2; b: Vec2; len: number; na: number; nb: number; }
    const pieces: RampPiece[] = [];
    const rampEnds: Vec2[][] = [];
    for (const w of ramps) rampEnds.push([w.dense[0], w.dense[w.dense.length - 1]]);
    for (let ri = 0; ri < this.data.roads.length; ri++) {
      if (!isMainCls(this.data.roads[ri][2])) continue;
      const pts = this.data.roads[ri][10].map((p) => projectLngLat(p));
      if (pts.length >= 2) rampEnds.push([pts[0], pts[pts.length - 1]]);
    }
    for (let wi = 0; wi < ramps.length; wi++) {
      const w = ramps[wi];
      const total = w.cum[w.cum.length - 1] || 0;
      const cuts = new Set<number>([0, total]);
      const own = [w.dense[0], w.dense[w.dense.length - 1]];
      for (const pair of rampEnds) {
        for (const e of pair) {
          let nearOwn = false;
          for (const o of own) if (Math.hypot(e.x - o.x, e.z - o.z) < 2) nearOwn = true;
          if (nearOwn) continue;
          let bestD2 = 8 * 8, bestS = -1;
          for (let i = 1; i < w.dense.length; i++) {
            const a = w.dense[i - 1], b = w.dense[i];
            const q = nearestOnSegment(e.x, e.z, a.x, a.z, b.x, b.z);
            if (q.d2 < bestD2) { bestD2 = q.d2; bestS = w.cum[i - 1] + (w.cum[i] - w.cum[i - 1]) * q.t; }
          }
          if (bestS > 2.5 && bestS < total - 2.5) cuts.add(bestS);
        }
      }
      const sorted = [...cuts].sort((a, b) => a - b);
      const ptAt = (s: number): Vec2 => {
        let i = 1;
        while (i < w.dense.length - 1 && w.cum[i] < s) i++;
        const t = clamp((s - w.cum[i - 1]) / Math.max(1e-6, w.cum[i] - w.cum[i - 1]), 0, 1);
        const a = w.dense[i - 1], b = w.dense[i];
        return { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t };
      };
      for (let k = 1; k < sorted.length; k++) {
        const s0 = sorted[k - 1], s1 = sorted[k];
        pieces.push({ wi, s0, s1, a: ptAt(s0), b: ptAt(s1), len: s1 - s0, na: -1, nb: -1 });
      }
    }
    // Join piece ends that touch (OSM splits ramps into short ways).
    const nEnd = pieces.length * 2;
    const parent = Array.from({ length: nEnd }, (_, i) => i);
    const find = (i: number): number => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
    const unite = (a: number, b: number) => { a = find(a); b = find(b); if (a !== b) parent[a] = b; };
    const endPt = (e: number): Vec2 => { const w = pieces[e >> 1]; return e & 1 ? w.b : w.a; };
    for (let i = 0; i < nEnd; i++) {
      const a = endPt(i);
      for (let j = i + 1; j < nEnd; j++) {
        const b = endPt(j);
        if (Math.hypot(a.x - b.x, a.z - b.z) <= 20) unite(i, j);
      }
    }
    for (let pi = 0; pi < pieces.length; pi++) {
      pieces[pi].na = find(pi * 2); pieces[pi].nb = find(pi * 2 + 1);
    }
    const clusterDeck = new Set<number>();
    const clusterGround = new Set<number>();
    for (let e = 0; e < nEnd; e++) {
      const root = find(e), p = endPt(e);
      if (distTo(p.x, p.z, mainLines) <= 12) clusterDeck.add(root);
      if (distTo(p.x, p.z, groundLines) <= 14) clusterGround.add(root);
    }

    // Shortest ramp distance from the ground street to each piece end.
    const distNode = new Map<number, number>();
    for (const root of clusterGround) if (!clusterDeck.has(root)) distNode.set(root, 0);
    let changed = true;
    while (changed) {
      changed = false;
      for (const pc of pieces) {
        const a = pc.na, b = pc.nb;
        const da = distNode.get(a), db = distNode.get(b);
        if (da != null && !clusterDeck.has(b) && (db == null || da + pc.len < db)) { distNode.set(b, da + pc.len); changed = true; }
        if (db != null && !clusterDeck.has(a) && (da == null || db + pc.len < da)) { distNode.set(a, db + pc.len); changed = true; }
      }
    }
    // Ramp pieces with no ground link stay at deck height when they link to the interstate.
    const deckReach = new Set<number>(clusterDeck);
    changed = true;
    while (changed) {
      changed = false;
      for (const pc of pieces) {
        const a = pc.na, b = pc.nb;
        if (deckReach.has(a) && !deckReach.has(b) && distNode.get(b) == null) { deckReach.add(b); changed = true; }
        if (deckReach.has(b) && !deckReach.has(a) && distNode.get(a) == null) { deckReach.add(a); changed = true; }
      }
    }
    const fracOf = (root: number): number => {
      if (clusterDeck.has(root)) return 1;
      const d = distNode.get(root);
      if (d == null) return deckReach.has(root) ? 1 : 0;
      return clamp(d / RAMP_TAPER, 0, 1);
    };

    // One height profile per ramp way, following its split pieces.
    for (let wi = 0; wi < ramps.length; wi++) {
      const w = ramps[wi];
      const own = pieces.filter((pc) => pc.wi === wi).sort((a, b) => a.s0 - b.s0);
      const offs = w.dense.map((_, i) => 0);
      for (let i = 0; i < w.dense.length; i++) {
        const s = w.cum[i];
        let pc = own[0];
        for (const q of own) if (s >= q.s0 - 1e-6) pc = q;
        if (!pc) continue;
        const t = clamp((s - pc.s0) / Math.max(1e-6, pc.len), 0, 1);
        const f0 = fracOf(pc.na), f1 = fracOf(pc.nb);
        offs[i] = DECK_HEIGHT * (f0 + (f1 - f0) * t);
      }
      const hw = raceRoadWidth(this.data.roads[w.ri][3]) / 2;
      this.roadElev.set(w.ri, { dense: w.dense, offs, hw });
    }
    for (let ri = 0; ri < this.data.roads.length; ri++) {
      const road = this.data.roads[ri];
      if (!isMainCls(road[2])) continue;
      const pts = road[10].map((p) => projectLngLat(p));
      if (pts.length < 2) continue;
      const dense = densify(pts, 3);
      const hw = raceRoadWidth(road[3]) / 2;
      this.roadElev.set(ri, { dense, offs: dense.map(() => DECK_HEIGHT), hw });
    }
  }

  /**
   * Nearest raised deck under (or beside) a point, if any. With a kart height y, a deck at the
   * kart's own layer wins over a deck that crosses above or below it.
   */
  private deckInfo(x: number, z: number, y?: number): { off: number; hw: number } | null {
    const cx = Math.floor(x / this.elevCell), cz = Math.floor(z / this.elevCell);
    const seen = new Set<ElevSeg>();
    const gy = y == null ? 0 : this.heightAt(x, z);
    let best: { off: number; hw: number } | null = null;
    let bestScore = Infinity;
    for (let ix = cx - 1; ix <= cx + 1; ix++) for (let iz = cz - 1; iz <= cz + 1; iz++) {
      const arr = this.elevGrid.get(`${ix},${iz}`);
      if (!arr) continue;
      for (const s of arr) {
        if (seen.has(s)) continue;
        seen.add(s);
        const dx = s.bx - s.ax, dz = s.bz - s.az;
        const l2 = dx * dx + dz * dz;
        let t = l2 > 1e-9 ? ((x - s.ax) * dx + (z - s.az) * dz) / l2 : 0;
        t = clamp(t, 0, 1);
        const d = Math.hypot(x - (s.ax + dx * t), z - (s.az + dz * t));
        if (d > s.hw) continue;
        const off = s.offA + (s.offB - s.offA) * t;
        const score = y == null ? d : Math.abs(y - (gy + off)) * 1000 + d;
        if (score < bestScore) {
          bestScore = score;
          best = { off, hw: s.hw };
        }
      }
    }
    return best;
  }

  /** Height of a raised road deck at this point, or 0 when the point is at ground level. */
  elevOffsetAt(x: number, z: number): number {
    const info = this.deckInfo(x, z);
    return info && info.off > 0.04 ? info.off : 0;
  }

  /**
   * Height a kart should ride at. The kart keeps the layer it is already on: a kart on a
   * ground street passes under an interstate, and a kart on the deck stays on the deck.
   * A kart at ground level climbs onto a ramp when the ramp surface is close to its height.
   */
  driveHeight(x: number, z: number, y?: number): number {
    const ground = this.heightAt(x, z);
    const info = this.deckInfo(x, z, y);
    if (!info || info.off < 0.05) return ground;
    const deck = ground + info.off;
    if (y == null) return deck;
    const toDeck = Math.abs(y - deck);
    const toGround = Math.abs(y - ground);
    if (toDeck <= toGround) return deck;
    if (toDeck <= CLIMB_STEP) return deck;
    return ground;
  }

  /** Nearest road segment on the point's own road layer, using distance relative to road half width. */
  private nearestSegNorm(x: number, z: number): RoadSeg | null {
    let best: RoadSeg | null = null, bestNorm = Infinity;
    for (const seg of this.segsNear(x, z)) {
      const q = nearestOnSegment(x, z, seg.ax, seg.az, seg.bx, seg.bz);
      const lim = seg.hw + 0.35;
      if (q.d2 > lim * lim) continue;
      const norm = Math.sqrt(q.d2) / lim;
      if (norm < bestNorm) { bestNorm = norm; best = seg; }
    }
    return best;
  }

  /** Deck offset for a pin or gate that sits on its own road (zero on normal streets). */
  private pointRoadOffset(x: number, z: number): number {
    const seg = this.nearestSegNorm(x, z);
    if (!seg || seg.off < 0.05 || !this.isLimitedAccess(this.data.roads[seg.roadIndex][2])) return 0;
    return this.elevOffsetAt(x, z);
  }

  /** True when most of a route leg follows an interstate or ramp. */
  private legIsElevated(dense: Vec2[]): boolean {
    if (dense.length < 2) return false;
    const step = Math.max(1, Math.floor(dense.length / 24));
    let hits = 0, count = 0;
    for (let i = 0; i < dense.length; i += step) {
      const p = dense[i];
      const seg = this.nearestSegNorm(p.x, p.z);
      count++;
      if (seg && seg.off > 0.2 && this.isLimitedAccess(this.data.roads[seg.roadIndex][2])) hits++;
    }
    return count > 0 && hits * 2 >= count;
  }

  // ---------------------------------------------------------------- lights / sky
  private addLights() {
    const hemi = new THREE.HemisphereLight(0xd4e6ff, 0x6f7456, 1.05);
    this.scene.add(hemi);
    const sun = new THREE.DirectionalLight(0xfff1d8, 2.6);
    sun.position.set(90, 160, 70);
    sun.castShadow = true;
    sun.shadow.mapSize.set(1024, 1024);
    sun.shadow.camera.near = 20;
    sun.shadow.camera.far = 320;
    sun.shadow.camera.left = -55; sun.shadow.camera.right = 55;
    sun.shadow.camera.top = 55; sun.shadow.camera.bottom = -55;
    sun.shadow.bias = -0.0005;
    sun.shadow.normalBias = 0.04;
    this.scene.add(sun);
    this.scene.add(sun.target);
  }

  private buildSky(): THREE.Mesh {
    const geo = new THREE.SphereGeometry(6500, 32, 18);
    const mat = new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false, fog: false,
      uniforms: {
        topColor: { value: new THREE.Color(0x3d7fc2) },
        midColor: { value: new THREE.Color(0x9fc9e4) },
        horizonColor: { value: new THREE.Color(0xe8ece5) },
        sunDir: { value: new THREE.Vector3(0.42, 0.72, 0.34).normalize() },
      },
      vertexShader: `varying vec3 vDir; void main(){ vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
      fragmentShader: `
        uniform vec3 topColor; uniform vec3 midColor; uniform vec3 horizonColor; uniform vec3 sunDir;
        varying vec3 vDir;
        void main(){
          vec3 d = normalize(vDir);
          float h = clamp(d.y, -0.1, 1.0);
          vec3 col = mix(horizonColor, midColor, smoothstep(0.0, 0.22, h));
          col = mix(col, topColor, smoothstep(0.2, 0.85, h));
          float s = max(dot(d, sunDir), 0.0);
          col += vec3(1.0, 0.82, 0.58) * (pow(s, 220.0) * 0.9 + pow(s, 10.0) * 0.16);
          gl_FragColor = vec4(col, 1.0);
        }`,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.renderOrder = -20;
    mesh.frustumCulled = false;
    return mesh;
  }

  private addClouds() {
    const tex = cloudTexture();
    const rng = seededRandom(4242);
    for (let i = 0; i < 16; i++) {
      const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, opacity: 0.42 + rng() * 0.26, depthWrite: false, fog: false });
      const s = new THREE.Sprite(mat);
      s.position.set((rng() - 0.5) * 4200, 260 + rng() * 240, (rng() - 0.5) * 3400);
      const sc = 220 + rng() * 300;
      s.scale.set(sc, sc * 0.42, 1);
      s.renderOrder = -15;
      this.scene.add(s);
    }
  }

  followCamera(camPos: THREE.Vector3) {
    this.sky.position.copy(camPos);
  }

  updateSun(focus: Vec2) {
    const sy = this.heightAt(focus.x, focus.z);
    this.sun.position.set(focus.x + 85, sy + 150, focus.z + 65);
    this.sun.target.position.set(focus.x, sy, focus.z);
    this.sun.target.updateMatrixWorld();
  }

  // ---------------------------------------------------------------- terrain
  private buildTerrain() {
    const segX = TERRAIN_SEG_X, segZ = TERRAIN_SEG_Z;
    const x0 = this.worldCenter.x - this.terrainHalfW, x1 = this.worldCenter.x + this.terrainHalfW;
    const z0 = this.worldCenter.z - this.terrainHalfD, z1 = this.worldCenter.z + this.terrainHalfD;
    const pos: number[] = [], uv: number[] = [], idx: number[] = [];
    for (let j = 0; j <= segZ; j++) {
      for (let i = 0; i <= segX; i++) {
        const x = x0 + (x1 - x0) * (i / segX), z = z0 + (z1 - z0) * (j / segZ);
        pos.push(x, this.heightAt(x, z), z);
        uv.push((i / segX) * 26, (j / segZ) * 16);
      }
    }
    for (let j = 0; j < segZ; j++) {
      for (let i = 0; i < segX; i++) {
        const a = j * (segX + 1) + i, b = a + 1, c = a + segX + 1, d = c + 1;
        // Up-facing winding.
        idx.push(a, c, b, b, c, d);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    const tex = grassTexture();
    const mat = new THREE.MeshStandardMaterial({ map: tex, color: 0xd7ddc2, roughness: 1, metalness: 0 });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    this.scene.add(mesh);
    // Skirt so the horizon never shows under the terrain.
    const skirtMat = new THREE.MeshBasicMaterial({ color: 0x75805c });
    const skirt = new THREE.Mesh(new THREE.CylinderGeometry(0.01, 0.01, 1), skirtMat);
    skirt.visible = false; this.scene.add(skirt);
  }

  // ---------------------------------------------------------------- areas
  private buildAreas() {
    const builders: Record<string, GeoBuilder> = {
      parking: new GeoBuilder(), water: new GeoBuilder(), green: new GeoBuilder(), wood: new GeoBuilder(),
      development: new GeoBuilder(), residential: new GeoBuilder(),
    };
    for (const area of this.data.areas) {
      const kind = area[2];
      const pts = area[3].map((p) => projectLngLat(p));
      const centroid = polygonCentroid(pts);
      if (area[1] === '') { /* unnamed areas still count */ }
      if (kind === 'parking') {
        this.parkingPolys.push({
          poly: pts, minX: Math.min(...pts.map((p) => p.x)), maxX: Math.max(...pts.map((p) => p.x)),
          minZ: Math.min(...pts.map((p) => p.z)), maxZ: Math.max(...pts.map((p) => p.z)),
        });
      }
      if (!this.nearRoute(centroid.x, centroid.z, this.sceneryNear + 80)) continue;
      let bKey = 'green', lift = 0.035, uvScale = 15;
      if (kind === 'parking') { bKey = 'parking'; lift = 0.075; uvScale = 12; }
      else if (kind === 'water') { bKey = 'water'; lift = 0.045; uvScale = 14; }
      else if (kind === 'park' || kind === 'recreation' || kind === 'event' || kind === 'cemetery') { bKey = 'green'; }
      else if (kind === 'wood') { bKey = 'wood'; lift = 0.04; uvScale = 15; }
      else if (kind === 'commercial' || kind === 'industrial') { bKey = 'development'; lift = 0.038; uvScale = 11; }
      else if (kind === 'residential') { bKey = 'residential'; lift = 0.022; uvScale = 16; }
      const contour = pts.map((p) => new THREE.Vector2(p.x, p.z));
      let faces: number[][];
      try { faces = THREE.ShapeUtils.triangulateShape(contour, []); } catch { faces = []; }
      const builder = builders[bKey];
      for (const f of faces) {
        const a = pts[f[0]], b = pts[f[1]], c = pts[f[2]];
        if (!a || !b || !c) continue;
        const A: P3 = [a.x, this.heightAt(a.x, a.z) + lift, a.z];
        const B: P3 = [b.x, this.heightAt(b.x, b.z) + lift, b.z];
        const C: P3 = [c.x, this.heightAt(c.x, c.z) + lift, c.z];
        // Ensure upward-facing triangles.
        const ny = (B[2] - A[2]) * (C[0] - A[0]) - (B[0] - A[0]) * (C[2] - A[2]);
        const tri = ny >= 0 ? [A, B, C] : [A, C, B];
        builder.tri(tri[0], tri[1], tri[2], [
          [tri[0][0] / uvScale, tri[0][2] / uvScale], [tri[1][0] / uvScale, tri[1][2] / uvScale], [tri[2][0] / uvScale, tri[2][2] / uvScale],
        ], [0, 1, 0]);
      }
    }
    // Real canals and rivers from OpenStreetMap (for example the Tampa Bypass Canal).
    for (const w of this.data.waterways || []) {
      const pts = w[2].map((p) => project(p[0], p[1]));
      if (pts.length < 2) continue;
      const dense = densify(pts, 4);
      const frames = this.ribbonFrames(dense);
      const half = Math.max(2.5, w[1] / 2);
      this.addStrip(builders.water, frames, dense, half, -half, 0.042, 14);
    }
    const add = (builder: GeoBuilder, mat: THREE.Material, shadows = false) => {
      if (builder.empty) return;
      const mesh = new THREE.Mesh(builder.build(), mat);
      mesh.receiveShadow = true; mesh.castShadow = shadows;
      mesh.renderOrder = 1;
      this.scene.add(mesh);
    };
    add(builders.parking, new THREE.MeshStandardMaterial({ map: parkingTexture(), roughness: 0.96, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
    add(builders.water, new THREE.MeshStandardMaterial({ map: waterTexture(), roughness: 0.18, metalness: 0.25, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
    add(builders.green, new THREE.MeshStandardMaterial({ map: grassTexture(), color: 0xa9bd7f, roughness: 1, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }));
    add(builders.wood, new THREE.MeshStandardMaterial({ map: grassTexture(), color: 0x7f9a63, roughness: 1, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }));
    add(builders.residential, new THREE.MeshStandardMaterial({ map: grassTexture(), color: 0xc6d2a5, roughness: 1, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }));
    // Open commercial and industrial land stays grass where no building or parking lot covers it.
    add(builders.development, new THREE.MeshStandardMaterial({ map: grassTexture(), color: 0xb6c28c, roughness: 1, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }));
  }

  // ---------------------------------------------------------------- roads
  private ribbonFrames(pts: Vec2[]) {
    const n = pts.length;
    const frames: { tx: number; tz: number; nx: number; nz: number; mit: number }[] = [];
    for (let i = 0; i < n; i++) {
      const prev = pts[Math.max(0, i - 1)], cur = pts[i], next = pts[Math.min(n - 1, i + 1)];
      let ax = cur.x - prev.x, az = cur.z - prev.z, bx = next.x - cur.x, bz = next.z - cur.z;
      const al = Math.hypot(ax, az), bl = Math.hypot(bx, bz);
      if (al > 1e-7) { ax /= al; az /= al; } else { ax = bx; az = bz; }
      if (bl > 1e-7) { bx /= bl; bz /= bl; } else { bx = ax; bz = az; }
      let tx = ax + bx, tz = az + bz;
      const tl = Math.hypot(tx, tz);
      if (tl < 1e-6) { tx = ax; tz = az; } else { tx /= tl; tz /= tl; }
      const nx = -tz, nz = tx;
      const pnx = -az, pnz = ax;
      const dot = clamp(nx * pnx + nz * pnz, 0.55, 1);
      frames.push({ tx, tz, nx, nz, mit: 1 / dot });
    }
    return frames;
  }

  private addStrip(b: GeoBuilder, frames: ReturnType<RaceWorld['ribbonFrames']>, pts: Vec2[], offLeft: number, offRight: number, lift: number, vScale: number, filter?: (i: number) => boolean, yOffs?: number[]) {
    if (pts.length < 2) return;
    // Split wide strips across their width too, so the surface follows the terrain under the whole road.
    const cols = Math.max(1, Math.ceil(Math.abs(offLeft - offRight) / 4));
    const grid: P3[][] = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i], f = frames[i];
      const yo = yOffs ? yOffs[i] || 0 : 0;
      const row: P3[] = [];
      for (let c = 0; c <= cols; c++) {
        const off = offLeft + (offRight - offLeft) * (c / cols);
        const x = p.x + f.nx * off * f.mit, z = p.z + f.nz * off * f.mit;
        row.push([x, this.heightAt(x, z) + lift + yo, z]);
      }
      grid.push(row);
    }
    let dist = 0;
    for (let i = 1; i < pts.length; i++) {
      const segLen = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
      if (filter && !filter(i - 1)) { dist += segLen; continue; }
      const v0 = dist / vScale, v1 = (dist + segLen) / vScale;
      for (let c = 0; c < cols; c++) {
        const u0 = c / cols, u1 = (c + 1) / cols;
        b.quad(grid[i - 1][c], grid[i][c], grid[i][c + 1], grid[i - 1][c + 1],
          [[u0, v0], [u0, v1], [u1, v1], [u1, v0]], [0, 1, 0]);
      }
      dist += segLen;
    }
  }

  /** Dashed white lane divider along a road at a lateral offset from the centreline. */
  private addDashedLine(b: GeoBuilder, frames: ReturnType<RaceWorld['ribbonFrames']>, pts: Vec2[], offset: number, lift: number, width: number, dash: number, gap: number, yOffs?: number[]) {
    const period = dash + gap;
    const hw2 = width / 2;
    let dist = 0;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], c = pts[i];
      const segLen = Math.hypot(c.x - a.x, c.z - a.z);
      if (segLen < 1e-4) { continue; }
      const f0 = frames[i - 1], f1 = frames[i];
      let s = dist;
      const end = dist + segLen;
      while (s < end) {
        const phase = s % period;
        if (phase >= dash) { s += period - phase; continue; }
        const s1 = Math.min(end, s + (dash - phase));
        const build = (t: number) => {
          const px = a.x + (c.x - a.x) * t, pz = a.z + (c.z - a.z) * t;
          let nx = f0.nx + (f1.nx - f0.nx) * t, nz = f0.nz + (f1.nz - f0.nz) * t;
          const nl = Math.hypot(nx, nz) || 1;
          nx /= nl; nz /= nl;
          const mit = f0.mit + (f1.mit - f0.mit) * t;
          const cx = px + nx * offset * mit, cz = pz + nz * offset * mit;
          const lx = cx + nx * hw2, lz = cz + nz * hw2, rx = cx - nx * hw2, rz = cz - nz * hw2;
          const y0 = yOffs ? yOffs[i - 1] || 0 : 0, y1 = yOffs ? yOffs[i] || 0 : 0;
          const yo = y0 + (y1 - y0) * t;
          return { lx, lz, ly: this.heightAt(lx, lz) + lift + yo, rx, rz, ry: this.heightAt(rx, rz) + lift + yo };
        };
        const A = build((s - dist) / segLen), B = build((s1 - dist) / segLen);
        b.quad([A.lx, A.ly, A.lz], [B.lx, B.ly, B.lz], [B.rx, B.ry, B.rz], [A.rx, A.ry, A.rz],
          [[0, 0], [0, 1], [1, 1], [1, 0]], [0, 1, 0]);
        s = s1 + 1e-4;
      }
      dist = end;
    }
  }

  private buildRoads() {
    const roadBuilders: Record<string, GeoBuilder> = {
      asphalt: new GeoBuilder(), concrete: new GeoBuilder(), dirt: new GeoBuilder(), gravel: new GeoBuilder(), grass: new GeoBuilder(),
    };
    const sidewalkB = new GeoBuilder();
    const yellowB = new GeoBuilder(), whiteB = new GeoBuilder();
    const deckB = new GeoBuilder();
    const deckBarriers: { x: number; y: number; z: number; yaw: number; len: number }[] = [];
    const deckPillars: { x: number; y: number; z: number; h: number }[] = [];
    const corridorRadius = this.sceneryNear + 130;
    this.corridor = new Uint8Array(this.data.roads.length);

    for (let ri = 0; ri < this.data.roads.length; ri++) {
      const road = this.data.roads[ri];
      const pts = road[10].map((p) => projectLngLat(p));
      // Corridor filter: check at least one point (or midpoint) near the route.
      let near = false;
      const step = Math.max(1, Math.floor(pts.length / 8));
      for (let i = 0; i < pts.length; i += step) if (this.nearRoute(pts[i].x, pts[i].z, corridorRadius)) { near = true; break; }
      if (!near && pts.length < 8) {
        let len = 0;
        const mid = pts[Math.floor(pts.length / 2)];
        for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
        if (len > corridorRadius * 2.3) near = true;
      }
      if (!near) continue;
      this.corridor[ri] = 1;
      // Long OSM segments are split so the road bends with the terrain and never floats over the ground.
      const densePts = densify(pts, 3);
      const surface = road[5];
      const frames = this.ribbonFrames(densePts);
      pts.length = 0; pts.push(...densePts);
      const hw = this.roadWidth(ri) / 2;
      const elev = this.roadElev.get(ri);
      const yOffs = elev ? elev.offs : undefined;
      const deckHw = elev ? hw + 0.8 : hw;
      const vScale = surface === 'concrete' ? 12 : surface === 'dirt' || surface === 'gravel' ? 8 : 14;
      this.addStrip(roadBuilders[surface] || roadBuilders.asphalt, frames, pts, deckHw, -deckHw, 0.1, vScale, undefined, yOffs);

      // Road surface segments for surface detection.
      const segs: RoadSeg[] = [];
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i];
        if (Math.hypot(b.x - a.x, b.z - a.z) < 0.05) continue;
        const off = yOffs ? ((yOffs[i - 1] || 0) + (yOffs[i] || 0)) / 2 : 0;
        const seg: RoadSeg = { ax: a.x, az: a.z, bx: b.x, bz: b.z, hw, roadIndex: ri, major: road[6] === 1, off };
        segs.push(seg);
        const minX = Math.floor((Math.min(a.x, b.x) - hw - 2) / this.segCell), maxX = Math.floor((Math.max(a.x, b.x) + hw + 2) / this.segCell);
        const minZ = Math.floor((Math.min(a.z, b.z) - hw - 2) / this.segCell), maxZ = Math.floor((Math.max(a.z, b.z) + hw + 2) / this.segCell);
        for (let cx = minX; cx <= maxX; cx++) for (let cz = minZ; cz <= maxZ; cz++) {
          const key = `${cx},${cz}`;
          let arr = this.segGrid.get(key);
          if (!arr) { arr = []; this.segGrid.set(key, arr); }
          arr.push(seg);
        }
      }
      this.roadSegsByIndex.set(ri, segs);

      // Sidewalks for streets, arterials and collectors.
      if (road[6] === 1 && hw >= 2.9 && road[2] !== 'motorway' && road[2] !== 'motorway_link') {
        this.addStrip(sidewalkB, frames, pts, hw + 0.22, hw + 1.55, 0.11, 5);
        this.addStrip(sidewalkB, frames, pts, -(hw + 0.22), -(hw + 1.55), 0.11, 5);
      }
      // Center and edge markings.
      if (road[6] === 1 && hw >= 3.1 && surface === 'asphalt') {
        const isLink = road[2].endsWith('_link');
        this.addStrip(yellowB, frames, pts, isLink ? 0.09 : 0.12, isLink ? -0.09 : -0.12, 0.118, 10, undefined, yOffs);
        if (this.roadWidth(ri) >= 9.4) {
          this.addStrip(whiteB, frames, pts, hw - 0.3, hw - 0.42, 0.118, 10, undefined, yOffs);
          this.addStrip(whiteB, frames, pts, -(hw - 0.3), -(hw - 0.42), 0.118, 10, undefined, yOffs);
        }
        // Mapped lane count: draw dashed lane dividers so multi-lane roads read as multi-lane.
        const lanes = Math.max(1, Math.round(road[4] || 1));
        if (lanes >= 3) {
          const laneW = (hw * 2) / lanes;
          for (let li = 1; li < lanes; li++) {
            const off = (li - lanes / 2) * laneW;
            if (Math.abs(off) < 0.45) continue; // two-way centre line stays yellow
            this.addDashedLine(whiteB, frames, pts, off, 0.118, 0.14, 3.0, 6.0, yOffs);
          }
        }
      }

      // Raised interstate and ramp deck: concrete sides, underside, edge barriers and pillars.
      if (elev && yOffs) {
        const n = pts.length;
        for (let i = 1; i < n; i++) {
          const o0 = yOffs[i - 1] || 0, o1 = yOffs[i] || 0;
          if (Math.max(o0, o1) < 0.04) continue;
          const segLen = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
          if (segLen < 0.05) continue;
          const edge = (k: number, side: number) => {
            const p = pts[k], f = frames[k], off = yOffs[k] || 0;
            const x = p.x + f.nx * deckHw * side * f.mit, z = p.z + f.nz * deckHw * side * f.mit;
            return { x, y: this.heightAt(x, z) + off + 0.1, z };
          };
          const L0 = edge(i - 1, -1), L1 = edge(i, -1), R0 = edge(i - 1, 1), R1 = edge(i, 1);
          const thick = 0.85;
          // Underside of the deck.
          deckB.quad([L0.x, L0.y - thick, L0.z], [L1.x, L1.y - thick, L1.z], [R1.x, R1.y - thick, R1.z], [R0.x, R0.y - thick, R0.z],
            [[0, 0], [0, 1], [1, 1], [1, 0]], [0, -1, 0]);
          // Side faces.
          deckB.quad([L0.x, L0.y, L0.z], [L1.x, L1.y, L1.z], [L1.x, L1.y - thick, L1.z], [L0.x, L0.y - thick, L0.z],
            [[0, 0], [0, 1], [0.2, 1], [0.2, 0]]);
          deckB.quad([R0.x, R0.y, R0.z], [R1.x, R1.y, R1.z], [R1.x, R1.y - thick, R1.z], [R0.x, R0.y - thick, R0.z],
            [[0, 0], [0, 1], [0.2, 1], [0.2, 0]]);
          // Concrete edge barriers on both sides of the deck.
          const a = pts[i - 1], b = pts[i];
          const tx = (b.x - a.x) / segLen, tz = (b.z - a.z) / segLen;
          const nx = -tz, nz = tx;
          const mx = (a.x + b.x) / 2, mz = (a.z + b.z) / 2;
          const offMid = (o0 + o1) / 2;
          const yaw = Math.atan2(tx, tz);
          for (const side of [-1, 1]) {
            const px = mx + nx * (hw + 0.45) * side, pz = mz + nz * (hw + 0.45) * side;
            deckBarriers.push({ x: px, y: this.heightAt(px, pz) + offMid + 0.11, z: pz, yaw, len: segLen + 0.06 });
          }
          // Register this deck segment so karts and barriers can find its height.
          if (Math.max(o0, o1) >= 0.05) {
            const es: ElevSeg = { ax: a.x, az: a.z, bx: b.x, bz: b.z, offA: o0, offB: o1, hw: hw + 0.5 };
            const minX = Math.floor((Math.min(a.x, b.x) - hw - 1.5) / this.elevCell), maxX = Math.floor((Math.max(a.x, b.x) + hw + 1.5) / this.elevCell);
            const minZ = Math.floor((Math.min(a.z, b.z) - hw - 1.5) / this.elevCell), maxZ = Math.floor((Math.max(a.z, b.z) + hw + 1.5) / this.elevCell);
            for (let gx = minX; gx <= maxX; gx++) for (let gz = minZ; gz <= maxZ; gz++) {
              const key = `${gx},${gz}`;
              let arr = this.elevGrid.get(key);
              if (!arr) { arr = []; this.elevGrid.set(key, arr); }
              arr.push(es);
            }
          }
        }
        // Support pillars every 28 m under the deck.
        let walked = 0, nextPillar = 16;
        for (let i = 1; i < n; i++) {
          const a = pts[i - 1], b = pts[i];
          const segLen = Math.hypot(b.x - a.x, b.z - a.z);
          if (segLen < 0.05) continue;
          while (nextPillar <= walked + segLen) {
            const t = (nextPillar - walked) / segLen;
            const x = a.x + (b.x - a.x) * t, z = a.z + (b.z - a.z) * t;
            const off = (yOffs[i - 1] || 0) + ((yOffs[i] || 0) - (yOffs[i - 1] || 0)) * t;
            if (off > 1.4) {
              const gy = this.heightAt(x, z);
              const h = off - 0.85;
              deckPillars.push({ x, y: gy, z, h });
              this.registerSolid(x, z, 0.9, 'Bridge pillar', gy, gy + h);
            }
            nextPillar += 28;
          }
          walked += segLen;
        }
      }
    }

    // Crosswalks at signalised intersections (added before the white-marking mesh is built).
    for (const sig of this.data.signals) {
      const p = project(sig[1], sig[0]);
      if (!this.nearRoute(p.x, p.z, 260)) continue;
      let bestSeg: RoadSeg | null = null, bestD = 15 * 15;
      for (const seg of this.segsNear(p.x, p.z)) {
        if (!seg.major || seg.hw < 3.1) continue;
        const q = nearestOnSegment(p.x, p.z, seg.ax, seg.az, seg.bx, seg.bz);
        if (q.d2 < bestD) { bestD = q.d2; bestSeg = seg; }
      }
      if (bestSeg) this.addCrosswalk(whiteB, bestSeg, p);
    }

    const add = (b: GeoBuilder, mat: THREE.Material) => {
      if (b.empty) return null;
      const mesh = new THREE.Mesh(b.build(), mat);
      mesh.receiveShadow = true;
      this.scene.add(mesh);
      return mesh;
    };
    add(roadBuilders.asphalt, new THREE.MeshStandardMaterial({ map: asphaltTexture(), roughness: 0.94, metalness: 0.02, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
    add(roadBuilders.concrete, new THREE.MeshStandardMaterial({ map: concreteRoadTexture(), roughness: 0.92, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
    add(roadBuilders.dirt, new THREE.MeshStandardMaterial({ map: dirtTexture(), roughness: 1, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
    add(roadBuilders.gravel, new THREE.MeshStandardMaterial({ map: gravelTexture(), roughness: 1, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
    add(roadBuilders.grass, new THREE.MeshStandardMaterial({ map: grassTexture(), color: 0x9a9b72, roughness: 1, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
    add(sidewalkB, new THREE.MeshStandardMaterial({ map: sidewalkTexture(), roughness: 0.96, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3 }));
    add(yellowB, new THREE.MeshBasicMaterial({ color: 0xe2b643, polygonOffset: true, polygonOffsetFactor: -5, polygonOffsetUnits: -5 }));
    add(whiteB, new THREE.MeshBasicMaterial({ color: 0xe9e7dc, polygonOffset: true, polygonOffsetFactor: -5, polygonOffsetUnits: -5 }));

    if (!deckB.empty) {
      const deckMat = new THREE.MeshStandardMaterial({ color: 0xb6b2a4, roughness: 0.93, side: THREE.DoubleSide });
      const deck = new THREE.Mesh(deckB.build(), deckMat);
      deck.receiveShadow = true; deck.castShadow = true;
      this.scene.add(deck);
    }
    if (deckBarriers.length) {
      const geo = new THREE.BoxGeometry(1, 1, 1); geo.translate(0, 0.5, 0);
      const mat = new THREE.MeshStandardMaterial({ color: 0xc4c0b2, roughness: 0.9 });
      const mesh = new THREE.InstancedMesh(geo, mat, deckBarriers.length);
      const dummy = new THREE.Object3D();
      deckBarriers.forEach((b, i) => {
        dummy.position.set(b.x, b.y, b.z); dummy.rotation.set(0, b.yaw, 0); dummy.scale.set(0.38, 0.95, b.len); dummy.updateMatrix();
        mesh.setMatrixAt(i, dummy.matrix);
      });
      mesh.castShadow = true; mesh.receiveShadow = true;
      this.scene.add(mesh);
    }
    if (deckPillars.length) {
      const geo = new THREE.BoxGeometry(1, 1, 1);
      const mat = new THREE.MeshStandardMaterial({ color: 0xa9a699, roughness: 0.95 });
      const mesh = new THREE.InstancedMesh(geo, mat, deckPillars.length);
      const dummy = new THREE.Object3D();
      deckPillars.forEach((p, i) => {
        dummy.position.set(p.x, p.y + p.h / 2, p.z); dummy.rotation.set(0, 0, 0); dummy.scale.set(1.15, p.h, 1.15); dummy.updateMatrix();
        mesh.setMatrixAt(i, dummy.matrix);
      });
      mesh.castShadow = true; mesh.receiveShadow = true;
      this.scene.add(mesh);
    }
  }

  private addCrosswalk(b: GeoBuilder, seg: RoadSeg, p: Vec2) {
    const dx = seg.bx - seg.ax, dz = seg.bz - seg.az, l = Math.hypot(dx, dz) || 1;
    const tx = dx / l, tz = dz / l;
    const nx = -tz, nz = tx;
    const q = nearestOnSegment(p.x, p.z, seg.ax, seg.az, seg.bx, seg.bz);
    const cx = q.x, cz = q.z;
    const count = Math.max(3, Math.floor((seg.hw * 2 - 0.8) / 0.95));
    for (let i = 0; i < count; i++) {
      const off = -seg.hw + 0.9 + i * 0.95;
      const bx = cx + nx * off, bz = cz + nz * off;
      const corners: P3[] = [];
      for (const [a, c] of [[-1.25, -0.24], [1.25, -0.24], [1.25, 0.24], [-1.25, 0.24]]) {
        const x = bx + tx * a + nx * c, z = bz + tz * a + nz * c;
        corners.push([x, this.heightAt(x, z) + 0.124, z]);
      }
      // Winding check for an upward face.
      const A = corners[0], B = corners[1], C = corners[2];
      const ny = (B[2] - A[2]) * (C[0] - A[0]) - (B[0] - A[0]) * (C[2] - A[2]);
      const ordered = ny >= 0 ? corners : [corners[0], corners[3], corners[2], corners[1]];
      b.quad(ordered[0], ordered[1], ordered[2], ordered[3], [[0, 0], [1, 0], [1, 1], [0, 1]], [0, 1, 0]);
    }
  }

  // ---------------------------------------------------------------- buildings
  private buildBuildings() {
    const wallB: Record<string, GeoBuilder> = {};
    const roofB: Record<string, GeoBuilder> = {};
    const styles: FacadeStyle[] = ['brick', 'concrete', 'glass', 'stucco', 'industrial', 'garage', 'house', 'church'];
    for (const s of styles) { wallB[s] = new GeoBuilder(); roofB[s] = new GeoBuilder(); }
    const facadeNamed: { name: string; pts: Vec2[]; base: number; height: number; kind: string }[] = [];
    // Types and names that mark a home or apartment block, not a public place.
    const RESIDENTIAL_TYPE = /house|detached|bungalow|villa|farmhouse|apartments?|residential|dormitory|semidetached|terrace|mobile_home/i;
    const RESIDENTIAL_NAME = /\b(apartments?|apts?|residences?|condos?|condominiums?|townhomes?|townhouses?|villas?|duplex(es)?|mobile home|assisted living|senior living|nursing home)\b/i;
    const corridorRadius = this.sceneryNear + 130;

    // Footprints of every building in the map, for keeping new fill-in buildings clear of them.
    const fpCell = 48;
    interface FootprintRec { poly: Vec2[]; minX: number; maxX: number; minZ: number; maxZ: number; }
    const fpGrid = new Map<string, FootprintRec[]>();
    const addFootprint = (poly: Vec2[]) => {
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const p of poly) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z); }
      const rec: FootprintRec = { poly, minX, maxX, minZ, maxZ };
      for (let gx = Math.floor((minX - 3) / fpCell); gx <= Math.floor((maxX + 3) / fpCell); gx++) {
        for (let gz = Math.floor((minZ - 3) / fpCell); gz <= Math.floor((maxZ + 3) / fpCell); gz++) {
          const key = `${gx},${gz}`;
          let arr = fpGrid.get(key);
          if (!arr) { arr = []; fpGrid.set(key, arr); }
          arr.push(rec);
        }
      }
    };
    for (const bld of this.data.buildings) addFootprint(bld[5].map((p) => projectLngLat(p)));
    // Woodland areas: no buildings stand inside a mapped wood.
    const woodPolys: Vec2[][] = [];
    for (const area of this.data.areas) {
      if (area[2] !== 'wood') continue;
      const poly = area[3].map((p) => projectLngLat(p));
      if (poly.length >= 3) woodPolys.push(poly);
    }
    const inWood = (x: number, z: number): boolean => {
      for (const poly of woodPolys) if (pointInPolygon(x, z, poly)) return true;
      return false;
    };

    /** Adds one building to the merged walls, roof and collision grid. */
    const emit = (pts: Vec2[], name: string, rawStyle: FacadeStyle, height: number, residential = false) => {
      const style: FacadeStyle = wallB[rawStyle] ? rawStyle : 'concrete';
      const c = polygonCentroid(pts);
      const area = polygonArea(pts);
      const wb = wallB[style], rb = roofB[style];
      const base = this.heightAt(c.x, c.z);
      const roofY = base + height;
      const uvH = (height + 2.6) / 9.2;

      // Walls.
      let cum = 0;
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i], b = pts[(i + 1) % pts.length];
        const len = Math.hypot(b.x - a.x, b.z - a.z);
        if (len < 0.25) continue;
        const ay = this.heightAt(a.x, a.z) - 2.6, by = this.heightAt(b.x, b.z) - 2.6;
        const topA = Math.max(roofY, ay + 1), topB = Math.max(roofY, by + 1);
        const u0 = cum / 9.2, u1 = (cum + len) / 9.2;
        wb.quad([a.x, ay, a.z], [b.x, by, b.z], [b.x, topB, b.z], [a.x, topA, a.z],
          [[u0, 0], [u1, 0], [u1, uvH], [u0, uvH]]);
        cum += len;
      }
      // Roof.
      const contour = pts.map((p) => new THREE.Vector2(p.x, p.z));
      let faces: number[][] = [];
      try { faces = THREE.ShapeUtils.triangulateShape(contour, []); } catch { faces = []; }
      for (const f of faces) {
        const a = pts[f[0]], b = pts[f[1]], d = pts[f[2]];
        if (!a || !b || !d) continue;
        const A: P3 = [a.x, roofY, a.z], B: P3 = [b.x, roofY, b.z], C: P3 = [d.x, roofY, d.z];
        const ny = (B[2] - A[2]) * (C[0] - A[0]) - (B[0] - A[0]) * (C[2] - A[2]);
        const tri = ny >= 0 ? [A, B, C] : [A, C, B];
        rb.tri(tri[0], tri[1], tri[2], [
          [tri[0][0] / 8, tri[0][2] / 8], [tri[1][0] / 8, tri[1][2] / 8], [tri[2][0] / 8, tri[2][2] / 8],
        ], [0, 1, 0]);
      }
      this.addBuildingCollision(pts, base, height, name);
      if (name && !residential && name.length <= 44 && area >= 40 && height >= 4.2) facadeNamed.push({ name, pts, base, height, kind: '' });
    };

    // Typed assets: each kind gets its own shape details (roof, steeple, canopy, awnings, rooftop units).
    const pitchedB = new GeoBuilder();
    const detailB = new Map<string, GeoBuilder>();
    const dB = (key: string): GeoBuilder => { let b = detailB.get(key); if (!b) { b = new GeoBuilder(); detailB.set(key, b); } return b; };
    const typedList: TypedBuilding[] = [];

    const wallsOf = (pts: Vec2[], style: FacadeStyle, wallH: number, base: number): number => {
      const wb = wallB[style];
      const roofY = base + wallH;
      const uvH = (wallH + 2.6) / 9.2;
      let cum = 0;
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i], b = pts[(i + 1) % pts.length];
        const len = Math.hypot(b.x - a.x, b.z - a.z);
        if (len < 0.25) continue;
        const ay = this.heightAt(a.x, a.z) - 2.6, by = this.heightAt(b.x, b.z) - 2.6;
        const topA = Math.max(roofY, ay + 1), topB = Math.max(roofY, by + 1);
        const u0 = cum / 9.2, u1 = (cum + len) / 9.2;
        wb.quad([a.x, ay, a.z], [b.x, by, b.z], [b.x, topB, b.z], [a.x, topA, a.z],
          [[u0, 0], [u1, 0], [u1, uvH], [u0, uvH]]);
        cum += len;
      }
      return roofY;
    };
    const flatRoofOf = (pts: Vec2[], style: FacadeStyle, roofY: number) => {
      const rb = roofB[style];
      const contour = pts.map((p) => new THREE.Vector2(p.x, p.z));
      let faces: number[][] = [];
      try { faces = THREE.ShapeUtils.triangulateShape(contour, []); } catch { faces = []; }
      for (const f of faces) {
        const a = pts[f[0]], b = pts[f[1]], d = pts[f[2]];
        if (!a || !b || !d) continue;
        const A: P3 = [a.x, roofY, a.z], B: P3 = [b.x, roofY, b.z], C: P3 = [d.x, roofY, d.z];
        const ny = (B[2] - A[2]) * (C[0] - A[0]) - (B[0] - A[0]) * (C[2] - A[2]);
        const tri = ny >= 0 ? [A, B, C] : [A, C, B];
        rb.tri(tri[0], tri[1], tri[2], [
          [tri[0][0] / 8, tri[0][2] / 8], [tri[1][0] / 8, tri[1][2] / 8], [tri[2][0] / 8, tri[2][2] / 8],
        ], [0, 1, 0]);
      }
    };

    const emitBuilding = (pts: Vec2[], name: string, styleIn: FacadeStyle, rawH: number, kind: string, residential: boolean, seed: number) => {
      const c = polygonCentroid(pts);
      const area = polygonArea(pts);
      const base = this.heightAt(c.x, c.z);
      const obb = orientedOBB(pts);
      const yaw = Math.atan2(obb.az, obb.ax);
      const ax = obb.ax, az = obb.az, px = -az, pz = ax;
      const at = (a: number, cc: number): Vec2 => ({ x: obb.cx + ax * a + px * cc, z: obb.cz + az * a + pz * cc });
      const baseStyle: FacadeStyle = wallB[styleIn] ? styleIn : 'concrete';
      let wallH = clamp(rawH, 2.9, 62);
      let style: FacadeStyle = baseStyle;
      let totalH = wallH;
      const rng = seededRandom((seed * 2654435761 + 13) >>> 0);

      if (kind === 'home') {
        const twoStory = rawH >= 7.4 || area > 230;
        wallH = twoStory ? 6.0 : 3.0;
        style = seed % 6 === 0 ? 'brick' : seed % 11 === 0 ? 'stucco' : 'house';
        wallsOf(pts, style, wallH, base);
        const rise = clamp(obb.wid * 0.3, 1.0, twoStory ? 2.8 : 2.3);
        addGableRoof(pitchedB, wallB[style], obb, base, wallH, rise);
        if (seed % 3 === 0) {
          const ch = at(obb.len * 0.24, obb.wid * 0.16);
          addBox(dB('brick'), ch.x, base + wallH + rise * 0.55 + 0.5, ch.z, 0.8, 1.9, 0.8, yaw);
        }
        totalH = wallH + rise;
      } else if (kind === 'church') {
        wallH = clamp(rawH, 6.2, 12.5);
        style = 'church';
        wallsOf(pts, style, wallH, base);
        const rise = clamp(obb.wid * 0.32, 1.6, 4.4);
        addGableRoof(pitchedB, wallB[style], obb, base, wallH, rise);
        // Front bell tower with a spire and a cross.
        const tw = clamp(Math.min(obb.len * 0.3, obb.wid * 0.55), 2.8, 5.2);
        const towerC = at(obb.len / 2 - tw / 2, 0);
        const towerH = wallH + 5.6;
        addBox(dB('trim'), towerC.x, base + towerH / 2, towerC.z, tw, towerH, tw, yaw);
        const spireH = tw * 1.25;
        const sp = (a: number, cc: number): P3 => {
          const q = at(obb.len / 2 - tw / 2 + a, cc);
          return [q.x, base + towerH, q.z];
        };
        const apex: P3 = [towerC.x, base + towerH + spireH, towerC.z];
        const s0 = sp(-tw / 2, -tw / 2), s1 = sp(tw / 2, -tw / 2), s2 = sp(tw / 2, tw / 2), s3 = sp(-tw / 2, tw / 2);
        const sides4: [P3, P3, number, number][] = [[s0, s1, -ax, -az], [s1, s2, px, pz], [s2, s3, ax, az], [s3, s0, -px, -pz]];
        for (const [p0, p1, nx, nz] of sides4) {
          pitchedB.tri(p0, p1, apex, [[0, 0], [1, 0], [0.5, 1]], [nx, 0.5, nz]);
        }
        const crossY = base + towerH + spireH;
        addBox(dB('trim'), towerC.x, crossY + 0.55, towerC.z, 0.16, 1.6, 0.16, yaw);
        addBox(dB('trim'), towerC.x, crossY + 0.85, towerC.z, 0.85, 0.15, 0.15, yaw);
        totalH = towerH + spireH + 1.3;
      } else if (kind === 'school') {
        wallH = clamp(rawH, 4.2, 9.5);
        style = baseStyle === 'concrete' || baseStyle === 'brick' ? baseStyle : 'brick';
        const roofY = wallsOf(pts, style, wallH, base);
        flatRoofOf(pts, style, roofY);
        const rimH = 0.55;
        addBox(dB('trim'), obb.cx + px * (obb.wid / 2), roofY + rimH / 2, obb.cz + pz * (obb.wid / 2), obb.len, rimH, 0.3, yaw);
        addBox(dB('trim'), obb.cx - px * (obb.wid / 2), roofY + rimH / 2, obb.cz - pz * (obb.wid / 2), obb.len, rimH, 0.3, yaw);
        addBox(dB('trim'), obb.cx + ax * (obb.len / 2), roofY + rimH / 2, obb.cz + az * (obb.len / 2), 0.3, rimH, obb.wid, yaw);
        addBox(dB('trim'), obb.cx - ax * (obb.len / 2), roofY + rimH / 2, obb.cz - az * (obb.len / 2), 0.3, rimH, obb.wid, yaw);
        // Entrance canopy with two posts, and a flagpole on the front lawn.
        const canW = clamp(obb.len * 0.34, 4.5, 9);
        const canC = obb.wid / 2 + 1.7;
        const canP = at(0, canC);
        addBox(dB('trim'), canP.x, base + 3.35, canP.z, canW, 0.35, 3.4, yaw);
        for (const s of [-1, 1]) {
          const cp = at(s * (canW / 2 - 0.4), canC + 1.2);
          addBox(dB('trim'), cp.x, base + 1.65, cp.z, 0.32, 3.3, 0.32, yaw);
        }
        const fp = at(obb.len / 2 + 2.4, obb.wid / 2 + 2.4);
        addBox(dB('metal'), fp.x, base + 4.6, fp.z, 0.14, 9.2, 0.14, yaw);
        addBox(dB('red'), fp.x + ax * 0.75, base + 8.7, fp.z + az * 0.75, 1.5, 0.95, 0.08, yaw);
        totalH = wallH + rimH;
      } else if (kind === 'gas') {
        wallH = clamp(rawH, 3.6, 5.4);
        style = baseStyle === 'brick' ? 'brick' : 'stucco';
        const roofY = wallsOf(pts, style, wallH, base);
        flatRoofOf(pts, style, roofY);
        addBox(dB('red'), obb.cx, roofY + 0.28, obb.cz, obb.len + 0.25, 0.5, obb.wid + 0.25, yaw);
        // Fuel canopy over two pump islands in front of the shop.
        const canC = obb.wid / 2 + 5.8;
        const canL = clamp(obb.len * 0.65, 8, 13), canW = 6.8, canY = base + 4.5;
        const cp = at(0, canC);
        addBox(dB('white'), cp.x, canY, cp.z, canL, 0.55, canW, yaw);
        addBox(dB('red'), cp.x + px * (canW / 2), canY - 0.05, cp.z + pz * (canW / 2), canL + 0.1, 0.62, 0.2, yaw);
        addBox(dB('red'), cp.x - px * (canW / 2), canY - 0.05, cp.z - pz * (canW / 2), canL + 0.1, 0.62, 0.2, yaw);
        addBox(dB('yellow'), cp.x + px * (canW / 2 - 0.4), canY - 0.05, cp.z + pz * (canW / 2 - 0.4), canL + 0.1, 0.3, 0.15, yaw);
        for (const a of [-canL / 2 + 0.7, canL / 2 - 0.7]) {
          for (const cc of [-canW / 2 + 0.7, canW / 2 - 0.7]) {
            const col = at(a, canC + cc);
            addBox(dB('metal'), col.x, base + 2.2, col.z, 0.28, 4.4, 0.28, yaw);
          }
        }
        for (const a of [-canL * 0.22, canL * 0.22]) {
          const isl = at(a, canC);
          addBox(dB('trim'), isl.x, base + 0.14, isl.z, 3.0, 0.28, 1.1, yaw);
          addBox(dB('red'), isl.x, base + 0.95, isl.z, 0.75, 1.35, 0.55, yaw);
          addBox(dB('dark'), isl.x, base + 1.5, isl.z, 0.85, 0.25, 0.65, yaw);
        }
        const pyl = at(obb.len / 2 + 1.2, obb.wid / 2 + 2.0);
        addBox(dB('metal'), pyl.x, base + 2.8, pyl.z, 0.24, 5.6, 0.24, yaw);
        addBox(dB('red'), pyl.x, base + 5.1, pyl.z, 1.8, 1.3, 0.34, yaw);
        totalH = Math.max(wallH, 5.9);
      } else if (kind === 'dealership') {
        wallH = clamp(rawH, 5.0, 8.0);
        style = 'glass';
        const roofY = wallsOf(pts, style, wallH, base);
        flatRoofOf(pts, style, roofY);
        const rimH = 0.6;
        addBox(dB('trim'), obb.cx + px * (obb.wid / 2), roofY + rimH / 2, obb.cz + pz * (obb.wid / 2), obb.len + 0.3, rimH, 0.34, yaw);
        addBox(dB('trim'), obb.cx - px * (obb.wid / 2), roofY + rimH / 2, obb.cz - pz * (obb.wid / 2), obb.len + 0.3, rimH, 0.34, yaw);
        // Blue showroom sign band and three flagpoles at the front.
        addBox(dB('blue'), obb.cx + px * (obb.wid / 2 + 0.2), roofY - 0.55, obb.cz + pz * (obb.wid / 2 + 0.2), Math.min(obb.len * 0.7, 16), 1.2, 0.28, yaw);
        for (let i = -1; i <= 1; i++) {
          const fp = at(i * 3.0, obb.wid / 2 + 3.0);
          addBox(dB('metal'), fp.x, base + 3.4, fp.z, 0.12, 6.8, 0.12, yaw);
          addBox(dB(i === 0 ? 'red' : i < 0 ? 'blue' : 'yellow'), fp.x + ax * 0.65, base + 6.3, fp.z + az * 0.65, 1.3, 0.85, 0.06, yaw);
        }
        totalH = wallH + rimH;
      } else if (kind === 'plaza') {
        wallH = clamp(rawH, 4.4, 8.2);
        style = baseStyle === 'glass' ? 'concrete' : baseStyle;
        const roofY = wallsOf(pts, style, wallH, base);
        flatRoofOf(pts, style, roofY);
        const rimH = 0.6;
        addBox(dB('trim'), obb.cx + px * (obb.wid / 2), roofY + rimH / 2, obb.cz + pz * (obb.wid / 2), obb.len + 0.3, rimH, 0.34, yaw);
        addBox(dB('trim'), obb.cx - px * (obb.wid / 2), roofY + rimH / 2, obb.cz - pz * (obb.wid / 2), obb.len + 0.3, rimH, 0.34, yaw);
        addBox(dB('trim'), obb.cx + ax * (obb.len / 2), roofY + rimH / 2, obb.cz + az * (obb.len / 2), 0.34, rimH, obb.wid + 0.3, yaw);
        addBox(dB('trim'), obb.cx - ax * (obb.len / 2), roofY + rimH / 2, obb.cz - az * (obb.len / 2), 0.34, rimH, obb.wid + 0.3, yaw);
        // Colored storefront awnings along the long front side and a pylon sign.
        const colors = ['red', 'blue', 'yellow'];
        let ai = 0;
        const seg = 6.4;
        for (let a = -obb.len / 2 + seg * 0.55; a + seg * 0.45 < obb.len / 2; a += seg) {
          const ap = at(a, obb.wid / 2 + 0.62);
          addBox(dB(colors[ai++ % colors.length]), ap.x, base + 3.35, ap.z, Math.min(seg - 1.0, 5.4), 0.24, 1.15, yaw);
        }
        const pyl = at(obb.len / 2 + 1.4, obb.wid / 2 + 3.0);
        addBox(dB('dark'), pyl.x, base + 4.1, pyl.z, 0.5, 8.2, 2.0, yaw);
        addBox(dB('red'), pyl.x + px * 0.1, base + 7.4, pyl.z + pz * 0.1, 1.9, 1.2, 0.2, yaw);
        addBox(dB('yellow'), pyl.x + px * 0.1, base + 6.0, pyl.z + pz * 0.1, 1.7, 0.9, 0.2, yaw);
        totalH = wallH + rimH;
      } else if (kind === 'fastfood') {
        wallH = clamp(rawH, 3.8, 5.4);
        style = baseStyle === 'brick' || baseStyle === 'stucco' ? baseStyle : 'brick';
        const roofY = wallsOf(pts, style, wallH, base);
        flatRoofOf(pts, style, roofY);
        const rimH = 0.75;
        // Brand-colored fascia band around the roofline and a yellow logo stripe.
        addBox(dB('red'), obb.cx, roofY + rimH / 2, obb.cz, obb.len + 0.35, rimH, obb.wid + 0.35, yaw);
        addBox(dB('yellow'), obb.cx, roofY - 0.18, obb.cz, obb.len + 0.5, 0.24, obb.wid + 0.5, yaw);
        // Drive-thru canopy on the front side with two posts and a menu board.
        const canW = clamp(obb.len * 0.42, 4.0, 7.5);
        const canC = obb.wid / 2 + 2.0;
        const cp = at(obb.len * 0.16, canC);
        addBox(dB('white'), cp.x, base + 3.3, cp.z, canW, 0.32, 3.2, yaw);
        addBox(dB('red'), cp.x, base + 3.12, cp.z, canW + 0.1, 0.36, 3.32, yaw);
        for (const s of [-1, 1]) {
          const post = at(obb.len * 0.16 + s * (canW / 2 - 0.35), canC + 1.3);
          addBox(dB('metal'), post.x, base + 1.65, post.z, 0.26, 3.3, 0.26, yaw);
        }
        const menu = at(-obb.len * 0.28, canC + 0.2);
        addBox(dB('dark'), menu.x, base + 1.25, menu.z, 1.9, 1.5, 0.24, yaw);
        // Tall roadside sign pylon near the front corner.
        const pyl = at(obb.len / 2 + 1.4, obb.wid / 2 + 3.2);
        for (const s of [-1, 1]) {
          const pp = at(obb.len / 2 + 1.4 + s * 0.9, obb.wid / 2 + 3.2);
          addBox(dB('metal'), pp.x, base + 4.2, pp.z, 0.3, 8.4, 0.3, yaw);
        }
        addBox(dB('red'), pyl.x, base + 7.6, pyl.z, 2.8, 2.8, 0.42, yaw);
        addBox(dB('yellow'), pyl.x, base + 5.7, pyl.z, 2.4, 1.0, 0.42, yaw);
        totalH = wallH + rimH;
      } else if (kind === 'store') {
        wallH = clamp(rawH, 3.8, 6.8);
        style = baseStyle === 'glass' ? 'concrete' : baseStyle;
        const roofY = wallsOf(pts, style, wallH, base);
        flatRoofOf(pts, style, roofY);
        addBox(dB('trim'), obb.cx + px * (obb.wid / 2), roofY + 0.3, obb.cz + pz * (obb.wid / 2), obb.len + 0.2, 0.6, 0.3, yaw);
        const ap = at(0, obb.wid / 2 + 0.6);
        addBox(dB(seed % 2 ? 'red' : 'blue'), ap.x, base + 3.2, ap.z, Math.min(obb.len * 0.7, 8), 0.24, 1.1, yaw);
        totalH = wallH + 0.6;
      } else if (kind === 'office' || kind === 'hotel' || kind === 'apartment') {
        wallH = clamp(rawH, kind === 'office' ? 9 : 8, 62);
        style = kind === 'office'
          ? (wallH >= 13 ? 'glass' : (baseStyle === 'glass' || baseStyle === 'concrete' ? baseStyle : 'concrete'))
          : (baseStyle === 'glass' ? 'concrete' : baseStyle);
        const roofY = wallsOf(pts, style, wallH, base);
        flatRoofOf(pts, style, roofY);
        const rimH = 0.7;
        addBox(dB('trim'), obb.cx + px * (obb.wid / 2), roofY + rimH / 2, obb.cz + pz * (obb.wid / 2), obb.len + 0.3, rimH, 0.36, yaw);
        addBox(dB('trim'), obb.cx - px * (obb.wid / 2), roofY + rimH / 2, obb.cz - pz * (obb.wid / 2), obb.len + 0.3, rimH, 0.36, yaw);
        addBox(dB('trim'), obb.cx + ax * (obb.len / 2), roofY + rimH / 2, obb.cz + az * (obb.len / 2), 0.36, rimH, obb.wid, yaw);
        addBox(dB('trim'), obb.cx - ax * (obb.len / 2), roofY + rimH / 2, obb.cz - az * (obb.len / 2), 0.36, rimH, obb.wid, yaw);
        // Rooftop air handlers and, on tall towers, an antenna.
        const units = clamp(Math.round(area / 320), 1, 4);
        for (let i = 0; i < units; i++) {
          const ua = (i - (units - 1) / 2) * Math.min(5, obb.len * 0.3);
          const uc = (rng() - 0.5) * Math.max(0, obb.wid - 4);
          const up = at(ua, uc);
          addBox(dB('metal'), up.x, roofY + 0.75, up.z, 2.4, 1.5, 1.8, yaw);
        }
        if (wallH >= 26) {
          addBox(dB('metal'), obb.cx + ax * obb.len * 0.2, roofY + 3.2, obb.cz + az * obb.len * 0.2, 0.14, 5.4, 0.14, yaw);
        }
        totalH = wallH + rimH;
      } else {
        // Industrial, garage, civic and generic blocks keep the classic flat roof.
        const roofY = wallsOf(pts, style, wallH, base);
        const styleRoof = roofB[style] ? roofY : wallH;
        flatRoofOf(pts, style, styleRoof);
        totalH = wallH;
      }

      this.addBuildingCollision(pts, base, totalH, name);
      if (name && !residential && name.length <= 44 && area >= 40 && totalH >= 4.2) facadeNamed.push({ name, pts, base, height: wallH, kind });
      if (kind !== 'home' && kind !== 'generic' && kind !== 'industrial' && kind !== 'garage') {
        typedList.push({ pts, c, base, height: totalH, kind, obb, area });
      }
    };

    // Route segments, so a mapped roof or building that sits on the race line can be left out.
    const routeSegs: { ax: number; az: number; bx: number; bz: number }[] = [];
    for (const leg of this.track.legs) {
      let prev = project(leg.points[0].lat, leg.points[0].lng);
      for (let i = 1; i < leg.points.length; i++) {
        const cur = project(leg.points[i].lat, leg.points[i].lng);
        routeSegs.push({ ax: prev.x, az: prev.z, bx: cur.x, bz: cur.z });
        prev = cur;
      }
    }
    const onRoute = (poly: Vec2[]): boolean => {
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i], b = poly[(i + 1) % poly.length];
        for (const s of routeSegs) {
          if (Math.max(a.x, b.x) + 1.3 < Math.min(s.ax, s.bx) || Math.min(a.x, b.x) - 1.3 > Math.max(s.ax, s.bx)) continue;
          if (Math.max(a.z, b.z) + 1.3 < Math.min(s.az, s.bz) || Math.min(a.z, b.z) - 1.3 > Math.max(s.az, s.bz)) continue;
          if (segSegDist2(a.x, a.z, b.x, b.z, s.ax, s.az, s.bx, s.bz) < 1.3 * 1.3) return true;
        }
      }
      return false;
    };

    // 1) Every mapped OpenStreetMap building near the track corridor.
    for (const bld of this.data.buildings) {
      const pts = bld[5].map((p) => projectLngLat(p));
      const area = polygonArea(pts);
      if (area < 14) continue;
      const c = polygonCentroid(pts);
      if (!this.nearRoute(c.x, c.z, corridorRadius)) continue;
      if (inWood(c.x, c.z)) continue;
      // A mapped roof or hall right on the race line would block the karts; leave it out.
      if (onRoute(pts)) continue;
      const rawH = bld[4];
      const type = (bld[2] || '').toLowerCase();
      const styleIn = bld[3] as FacadeStyle;
      const kind = bld[6] || inferBuildingKind(bld[1] || '', type, rawH, area);
      const residential = kind === 'home' || kind === 'apartment' || RESIDENTIAL_TYPE.test(type) || RESIDENTIAL_NAME.test(bld[1] || '');
      emitBuilding(pts, bld[1] || '', styleIn, rawH, kind, residential, bld[0]);
    }

    // 2) Fill gaps along the streets near the route where the map has no building.
    // Homes go on quiet streets; shops and bigger blocks go on wider streets or inside commercial land.
    interface AreaPoly { poly: Vec2[]; minX: number; maxX: number; minZ: number; maxZ: number; }
    const rectOf = (poly: Vec2[]): AreaPoly => {
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const p of poly) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z); }
      return { poly, minX, maxX, minZ, maxZ };
    };
    const blockedAreas: AreaPoly[] = [];
    const residentialAreas: AreaPoly[] = [];
    const commercialAreas: AreaPoly[] = [];
    const industrialAreas: AreaPoly[] = [];
    for (const area of this.data.areas) {
      const poly = area[3].map((p) => projectLngLat(p));
      if (['park', 'wood', 'recreation', 'event', 'cemetery', 'water'].includes(area[2])) blockedAreas.push(rectOf(poly));
      else if (area[2] === 'residential') residentialAreas.push(rectOf(poly));
      else if (area[2] === 'commercial') commercialAreas.push(rectOf(poly));
      else if (area[2] === 'industrial') industrialAreas.push(rectOf(poly));
    }
    const inArea = (list: AreaPoly[], x: number, z: number): boolean => {
      for (const a of list) {
        if (x < a.minX || x > a.maxX || z < a.minZ || z > a.maxZ) continue;
        if (pointInPolygon(x, z, a.poly)) return true;
      }
      return false;
    };
    const inParking = (x: number, z: number): boolean => {
      for (const pk of this.parkingPolys) {
        if (x < pk.minX || x > pk.maxX || z < pk.minZ || z > pk.maxZ) continue;
        if (pointInPolygon(x, z, pk.poly)) return true;
      }
      return false;
    };
    const clearOfRoadsAt = (x: number, z: number, pad: number): boolean => {
      for (const s of this.segsNear(x, z)) {
        const q = nearestOnSegment(x, z, s.ax, s.az, s.bx, s.bz);
        if (Math.sqrt(q.d2) - s.hw < pad) return false;
      }
      return true;
    };
    const clearOfBuildingsAt = (poly: Vec2[], minX: number, maxX: number, minZ: number, maxZ: number): boolean => {
      const pad = 2.0;
      const seen = new Set<FootprintRec>();
      for (let gx = Math.floor((minX - pad) / fpCell); gx <= Math.floor((maxX + pad) / fpCell); gx++) {
        for (let gz = Math.floor((minZ - pad) / fpCell); gz <= Math.floor((maxZ + pad) / fpCell); gz++) {
          const arr = fpGrid.get(`${gx},${gz}`);
          if (!arr) continue;
          for (const rec of arr) {
            if (seen.has(rec)) continue;
            seen.add(rec);
            if (rec.maxX + pad < minX || rec.minX - pad > maxX || rec.maxZ + pad < minZ || rec.minZ - pad > maxZ) continue;
            let close = false;
            for (let i = 0; i < poly.length && !close; i++) {
              const a = poly[i], b = poly[(i + 1) % poly.length];
              if (pointPolyDist2(rec.poly, a.x, a.z) < pad * pad || pointPolyDist2(poly, rec.poly[0].x, rec.poly[0].z) < pad * pad) close = true;
            }
            if (close) return false;
            for (let i = 0; i < poly.length && !close; i++) {
              const a = poly[i], b = poly[(i + 1) % poly.length];
              for (let j = 0; j < rec.poly.length; j++) {
                const c = rec.poly[j], d = rec.poly[(j + 1) % rec.poly.length];
                if (segSegDist2(a.x, a.z, b.x, b.z, c.x, c.z, d.x, d.z) < pad * pad) { close = true; break; }
              }
            }
            if (close) return false;
          }
        }
      }
      return true;
    };

    // No generated buildings. Only real OpenStreetMap footprints and Google Places blocks are built.
    const INFILL_RANGE = 420;
    const INFILL_CLASSES = new Set(['residential', 'living_street', 'unclassified', 'road', 'service', 'tertiary', 'secondary', 'primary']);
    const MAX_INFILL = 0;
    const marginX = this.terrainHalfW - 30, marginZ = this.terrainHalfD - 30;
    let infillCount = 0;

    for (let ri = 0; ri < this.data.roads.length && infillCount < MAX_INFILL; ri++) {
      if (!this.corridor[ri]) continue;
      const road = this.data.roads[ri];
      const cls = road[2];
      if (!INFILL_CLASSES.has(cls)) continue;
      const surface = road[5];
      if (surface === 'dirt' || surface === 'gravel' || surface === 'grass') continue;
      const raw = road[10].map((p) => projectLngLat(p));
      if (!raw.some((p) => this.nearRoute(p.x, p.z, INFILL_RANGE))) continue;
      const rng = seededRandom((road[9] * 2654435761 + 97) >>> 0);
      const hw = this.roadWidth(ri) / 2;

      for (const side of [-1, 1]) {
        let nextAt = 3 + rng() * 10;
        let walked = 0;
        for (let i = 1; i < raw.length && infillCount < MAX_INFILL; i++) {
          const a = raw[i - 1], b = raw[i];
          const len = Math.hypot(b.x - a.x, b.z - a.z);
          if (len < 0.05) continue;
          const tx = (b.x - a.x) / len, tz = (b.z - a.z) / len;
          const nx = -tz, nz = tx;
          const segStart = walked;
          while (nextAt <= segStart + len - 0.5 && infillCount < MAX_INFILL) {
            const t = (nextAt - segStart) / len;
            const px = a.x + (b.x - a.x) * t, pz = a.z + (b.z - a.z) * t;
            // Pick a lot that fits the street and the land around it.
            const inRes = inArea(residentialAreas, px, pz);
            const inInd = inArea(industrialAreas, px, pz);
            const inCom = inArea(commercialAreas, px, pz);
            let kind: 'house' | 'shop' | 'block' | 'warehouse';
            if (cls === 'residential' || cls === 'living_street') kind = rng() < 0.94 ? 'house' : 'shop';
            else if (inInd) kind = rng() < 0.7 ? 'warehouse' : 'block';
            else if (inCom) kind = rng() < 0.5 ? 'block' : 'shop';
            else if (inRes) kind = rng() < 0.85 ? 'house' : 'shop';
            else if (cls === 'secondary' || cls === 'primary') kind = rng() < 0.62 ? 'block' : 'shop';
            else kind = rng() < 0.6 ? 'house' : 'shop';

            let w: number, d: number, h: number, style: FacadeStyle, setback: number;
            if (kind === 'house') {
              w = 9 + rng() * 4.2; d = 7.8 + rng() * 3.2; h = 4.1 + rng() * 2.3;
              style = rng() < 0.22 ? 'brick' : 'stucco'; setback = 6.0 + rng() * 3.2;
            } else if (kind === 'shop') {
              w = 11 + rng() * 6.5; d = 9 + rng() * 4; h = 5.2 + rng() * 3.2;
              style = (['brick', 'stucco', 'concrete'] as FacadeStyle[])[Math.floor(rng() * 3)]; setback = 4.6 + rng() * 2.6;
            } else if (kind === 'warehouse') {
              w = 18 + rng() * 10; d = 13 + rng() * 6; h = 7 + rng() * 4;
              style = 'industrial'; setback = 6 + rng() * 4;
            } else {
              w = 16 + rng() * 11; d = 12 + rng() * 6; h = 7 + rng() * 7;
              if (rng() < 0.14) { h = 15 + rng() * 9; style = 'glass'; } else style = rng() < 0.5 ? 'concrete' : 'brick';
              setback = 5 + rng() * 4;
            }
            const spacing = w + (kind === 'house' ? 5 + rng() * 5 : 7 + rng() * 9);
            nextAt += spacing;

            // Depth runs away from the road; width runs along it.
            const vx = nx * side, vz = nz * side;
            const front = hw + setback;
            const hw2 = w / 2;
            const corner = (along: number, away: number): Vec2 => ({ x: px + tx * along + vx * away, z: pz + tz * along + vz * away });
            const poly: Vec2[] = [
              corner(-hw2, front), corner(hw2, front), corner(hw2, front + d), corner(-hw2, front + d),
            ];
            let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
            for (const p of poly) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z); }
            const cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2;
            if (Math.abs(cx - this.worldCenter.x) > marginX || Math.abs(cz - this.worldCenter.z) > marginZ) continue;
            if (!this.nearRoute(cx, cz, INFILL_RANGE)) continue;
            // Clear of the route paint.
            if (this.routeDist(cx, cz) < hw + 5.5) continue;
            // Clear of water, parks, fairgrounds, cemeteries and parking lots.
            if (inParking(cx, cz) || inArea(blockedAreas, cx, cz)) continue;
            let blockedSpot = false;
            for (const p of poly) if (inParking(p.x, p.z) || inArea(blockedAreas, p.x, p.z)) { blockedSpot = true; break; }
            if (blockedSpot) continue;
            // Clear of every road surface with a small pavement gap.
            const midPts: Vec2[] = [
              { x: cx, z: cz }, ...poly,
              { x: (poly[0].x + poly[1].x) / 2, z: (poly[0].z + poly[1].z) / 2 },
              { x: (poly[1].x + poly[2].x) / 2, z: (poly[1].z + poly[2].z) / 2 },
              { x: (poly[2].x + poly[3].x) / 2, z: (poly[2].z + poly[3].z) / 2 },
              { x: (poly[3].x + poly[0].x) / 2, z: (poly[3].z + poly[0].z) / 2 },
            ];
            let roadClear = true;
            for (const p of midPts) if (!clearOfRoadsAt(p.x, p.z, 0.8)) { roadClear = false; break; }
            if (!roadClear) continue;
            if (!clearOfBuildingsAt(poly, minX, maxX, minZ, maxZ)) continue;

            emit(poly, '', style, h);
            addFootprint(poly);
            infillCount++;
          }
          walked += len;
        }
      }
    }

    this.infillBuildings = infillCount;

    const roofMatBase = (tint: number) => new THREE.MeshStandardMaterial({ map: roofTexture(), color: tint, roughness: 0.95, side: THREE.DoubleSide });
    const roofTints: Record<string, number> = { brick: 0xb7a79e, concrete: 0xb9bab6, glass: 0x9aa5a9, stucco: 0xc9bca5, industrial: 0xa5a9a8, garage: 0xa8a7a3, house: 0xa68d78, church: 0x9c8a76 };
    for (const s of styles) {
      if (!wallB[s].empty) {
        const mat = new THREE.MeshStandardMaterial({
          map: facadeTexture(s), roughness: s === 'glass' ? 0.24 : 0.86, metalness: s === 'glass' ? 0.32 : 0.02,
          side: THREE.DoubleSide,
        });
        const mesh = new THREE.Mesh(wallB[s].build(), mat);
        mesh.castShadow = true; mesh.receiveShadow = true;
        this.scene.add(mesh);
      }
      if (!roofB[s].empty) {
        const mesh = new THREE.Mesh(roofB[s].build(), roofMatBase(roofTints[s]));
        mesh.castShadow = true; mesh.receiveShadow = true;
        this.scene.add(mesh);
      }
    }

    // Pitched roofs (shingles) and the small typed details (awnings, canopies, towers, roof units).
    if (!pitchedB.empty) {
      const mesh = new THREE.Mesh(pitchedB.build(), new THREE.MeshStandardMaterial({ map: roofTexture(), color: 0x9c7f68, roughness: 0.95, side: THREE.DoubleSide }));
      mesh.castShadow = true; mesh.receiveShadow = true;
      this.scene.add(mesh);
    }
    const detailColors: Record<string, number> = {
      trim: 0xd8d2c2, dark: 0x2b3032, metal: 0x8e9498, white: 0xece9df,
      red: 0xb33026, blue: 0x2a5b93, yellow: 0xe0b437, brick: 0x8a5a48,
    };
    for (const [key, b] of detailB) {
      if (b.empty) continue;
      const mesh = new THREE.Mesh(b.build(), new THREE.MeshStandardMaterial({
        color: detailColors[key] ?? 0xbbbbbb, roughness: 0.85, metalness: key === 'metal' ? 0.5 : 0.05, side: THREE.DoubleSide,
      }));
      mesh.castShadow = true; mesh.receiveShadow = true;
      this.scene.add(mesh);
    }
    this.typedBuildings = typedList;

    // Big floating name labels above every named non-residential building near the route, so the
    // place name stays readable from far away. The same name is also painted large on its walls.
    const labelTex = new Map<string, THREE.CanvasTexture>();
    const facadeEntries = facadeNamed
      .map((b) => ({ ...b, c: polygonCentroid(b.pts), area: polygonArea(b.pts) }))
      .sort((a, b) => b.area - a.area);
    for (const n of facadeEntries) {
      if (this.hotspots.length >= 170) break;
      let tex = labelTex.get(n.name);
      if (!tex) {
        tex = makeTextTexture(n.name.toUpperCase(), { width: 1024, height: 128, background: 'rgba(17,27,21,0.92)', color: '#f2f1e4', border: 'rgba(210,170,86,0.85)' });
        labelTex.set(n.name, tex);
      }
      const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false });
      const sp = new THREE.Sprite(mat);
      const w = clamp(n.name.length * 0.95 + 5, 12, 40);
      sp.scale.set(w, w * 0.125, 1);
      sp.position.set(n.c.x, n.base + n.height + 3.6, n.c.z);
      this.scene.add(sp);
      this.hotspots.push(sp);
    }

    // Facade name signs on every side of named non-residential buildings, so players
    // can read the real place name from the road and check where it sits.
    const signGeo = new THREE.PlaneGeometry(1, 1);
    const signTex = new Map<string, THREE.CanvasTexture>();
    const signMats = new Map<string, THREE.MeshBasicMaterial>();
    let signCount = 0;
    for (const b of facadeEntries) {
      if (signCount >= 420) break;
      let mat = signMats.get(b.name);
      if (!mat) {
        let tex = signTex.get(b.name);
        if (!tex) {
          tex = makeTextTexture(b.name.toUpperCase(), { width: 1024, height: 160, background: 'rgba(17,27,21,0.94)', color: '#f5f1e2', border: 'rgba(210,170,86,0.9)' });
          signTex.set(b.name, tex);
        }
        mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, side: THREE.DoubleSide, depthWrite: false });
        signMats.set(b.name, mat);
      }
      // Footprint winding decides which way is out.
      let area2 = 0;
      for (let i = 0; i < b.pts.length; i++) {
        const a = b.pts[i], c = b.pts[(i + 1) % b.pts.length];
        area2 += a.x * c.z - c.x * a.z;
      }
      const orient = area2 >= 0 ? 1 : -1;
      for (let i = 0; i < b.pts.length && signCount < 420; i++) {
        const a = b.pts[i], c = b.pts[(i + 1) % b.pts.length];
        const len = Math.hypot(c.x - a.x, c.z - a.z);
        if (len < 3.5) continue;
        const nx = orient * (c.z - a.z) / len, nz = -orient * (c.x - a.x) / len;
        // Large 6.4:1 text signs high on the wall, so they read from far down the street.
        const w = Math.min(clamp(len * 0.95, 9, 30), len + 2.5, b.height * 0.55 * 6.4);
        if (w < 5) continue;
        const h = w / 6.4;
        const mx = (a.x + c.x) / 2 + nx * 0.22, mz = (a.z + c.z) / 2 + nz * 0.22;
        const minMy = h / 2 + 0.45, maxMy = b.height - h / 2 - 0.2;
        const my = b.base + (maxMy > minMy ? clamp(b.height * 0.72, minMy, maxMy) : b.height / 2);
        const sign = new THREE.Mesh(signGeo, mat);
        sign.scale.set(w, h, 1);
        sign.position.set(mx, my, mz);
        sign.lookAt(mx + nx, my, mz + nz);
        this.scene.add(sign);
        signCount++;
      }
    }
  }

  /** Painted parking lots beside typed buildings (shops, schools, churches, showrooms, stations)
   *  where the map has room. They use the same lot surface and stall texture as mapped lots. */
  private buildGeneratedParking() {
    if (!this.typedBuildings.length) return;
    const b = new GeoBuilder();
    const depthFor: Record<string, number> = {
      plaza: 19, dealership: 20, school: 18, store: 13, office: 15, hotel: 14, apartment: 12, church: 13, gas: 11, civic: 12, fastfood: 12,
    };
    const maxLots = 150;
    // Woodland, parks, water and other mapped open land never get a new parking lot.
    const blocked: Vec2[][] = [];
    for (const area of this.data.areas) {
      if (['park', 'wood', 'recreation', 'event', 'cemetery', 'water'].includes(area[2])) {
        blocked.push(area[3].map((p) => projectLngLat(p)));
      }
    }
    const inBlocked = (x: number, z: number): boolean => {
      for (const poly of blocked) if (pointInPolygon(x, z, poly)) return true;
      return false;
    };
    let count = 0;
    const marginX = this.terrainHalfW - 22, marginZ = this.terrainHalfD - 22;
    const inside = (p: Vec2) => Math.abs(p.x - this.worldCenter.x) <= marginX && Math.abs(p.z - this.worldCenter.z) <= marginZ;
    const inExistingParking = (x: number, z: number): boolean => {
      for (const pk of this.parkingPolys) {
        if (x < pk.minX || x > pk.maxX || z < pk.minZ || z > pk.maxZ) continue;
        if (pointInPolygon(x, z, pk.poly)) return true;
      }
      return false;
    };
    const roadClear = (x: number, z: number, pad: number): boolean => {
      for (const s of this.segsNear(x, z)) {
        const q = nearestOnSegment(x, z, s.ax, s.az, s.bx, s.bz);
        if (Math.sqrt(q.d2) - s.hw < pad) return false;
      }
      return true;
    };
    const lotOk = (poly: Vec2[]): boolean => {
      const samples: Vec2[] = [...poly];
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i], c = poly[(i + 1) % poly.length];
        samples.push({ x: (a.x + c.x) / 2, z: (a.z + c.z) / 2 });
      }
      samples.push(polygonCentroid(poly));
      for (const p of samples) {
        if (!inside(p)) return false;
        if (inBlocked(p.x, p.z)) return false;
        if (inExistingParking(p.x, p.z)) return false;
        if (!roadClear(p.x, p.z, 1.6)) return false;
        if (this.routeDist(p.x, p.z) < 4.2) return false;
        const gy = this.heightAt(p.x, p.z);
        if (this.resolveBuildings(p.x, p.z, gy + 1.2, 1.4).hit) return false;
        if (this.resolveProps(p.x, p.z, 1.0).hit) return false;
      }
      return true;
    };
    const roadGap = (x: number, z: number): number => {
      let best = 400;
      for (const s of this.segsNear(x, z)) {
        const q = nearestOnSegment(x, z, s.ax, s.az, s.bx, s.bz);
        const g = Math.sqrt(q.d2) - s.hw;
        if (g < best) best = g;
      }
      return best;
    };
    const sorted = [...this.typedBuildings].sort((a, c) => c.area - a.area);
    for (const tb of sorted) {
      if (count >= maxLots) break;
      const depth = depthFor[tb.kind];
      if (!depth || tb.area < 110 || tb.obb.len < 7) continue;
      if (!this.nearRoute(tb.c.x, tb.c.z, 500)) continue;
      const obb = tb.obb;
      const px = -obb.az, pz = obb.ax;
      const sides = [
        { nx: px, nz: pz, half: obb.wid / 2, span: obb.len },
        { nx: -px, nz: -pz, half: obb.wid / 2, span: obb.len },
        { nx: obb.ax, nz: obb.az, half: obb.len / 2, span: obb.wid },
        { nx: -obb.ax, nz: -obb.az, half: obb.len / 2, span: obb.wid },
      ];
      let best: { poly: Vec2[]; score: number } | null = null;
      for (const s of sides) {
        const tx = -s.nz, tz = s.nx;
        const lotW = clamp(s.span * 0.92, 10, 44);
        const distC = s.half + 2.2 + depth / 2;
        const cx = tb.c.x + s.nx * distC, cz = tb.c.z + s.nz * distC;
        if (!inside({ x: cx, z: cz })) continue;
        const X = (a: number, c: number): Vec2 => ({ x: cx + tx * a + s.nx * c, z: cz + tz * a + s.nz * c });
        const poly = [X(-lotW / 2, -depth / 2), X(lotW / 2, -depth / 2), X(lotW / 2, depth / 2), X(-lotW / 2, depth / 2)];
        if (!lotOk(poly)) continue;
        const score = roadGap(cx, cz);
        if (!best || score < best.score) best = { poly, score };
      }
      if (!best) continue;
      const poly = best.poly;
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const p of poly) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z); }
      this.parkingPolys.push({ poly, minX, maxX, minZ, maxZ });
      const P = (p: Vec2): P3 => [p.x, this.heightAt(p.x, p.z) + 0.07, p.z];
      const A = P(poly[0]), B = P(poly[1]), C = P(poly[2]), D = P(poly[3]);
      const ny = (B[2] - A[2]) * (C[0] - A[0]) - (B[0] - A[0]) * (C[2] - A[2]);
      const quad = ny >= 0 ? [A, B, C, D] : [A, D, C, B];
      const uvOf = (p: P3): [number, number] => [p[0] / 12, p[2] / 12];
      b.quad(quad[0], quad[1], quad[2], quad[3], [uvOf(quad[0]), uvOf(quad[1]), uvOf(quad[2]), uvOf(quad[3])], [0, 1, 0]);
      count++;
    }
    if (b.empty) return;
    const mesh = new THREE.Mesh(b.build(), new THREE.MeshStandardMaterial({
      map: parkingTexture(), roughness: 0.96, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    }));
    mesh.receiveShadow = true; mesh.renderOrder = 1;
    this.scene.add(mesh);
  }

  /** Registers a building footprint for collision. The real outline is used, so L-shaped
   *  buildings do not block the road that runs along their open side. */
  private addBuildingCollision(pts: Vec2[], baseY: number, height: number, name: string) {
    if (pts.length < 3) return;
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const p of pts) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z); }
    const box: BuildingBox = { poly: pts, minX, maxX, minZ, maxZ, baseY, height, name };
    const pad = 2.5;
    const gx0 = Math.floor((minX - pad) / this.buildingCell), gx1 = Math.floor((maxX + pad) / this.buildingCell);
    const gz0 = Math.floor((minZ - pad) / this.buildingCell), gz1 = Math.floor((maxZ + pad) / this.buildingCell);
    for (let gx = gx0; gx <= gx1; gx++) for (let gz = gz0; gz <= gz1; gz++) {
      const key = `${gx},${gz}`;
      let arr = this.buildingGrid.get(key);
      if (!arr) { arr = []; this.buildingGrid.set(key, arr); }
      arr.push(box);
    }
  }

  resolveBuildings(x: number, z: number, y: number, radius: number): BuildingHit {
    const gx = Math.floor(x / this.buildingCell), gz = Math.floor(z / this.buildingCell);
    let best: BuildingHit = { hit: false, nx: 0, nz: 0, depth: 0, name: '' };
    for (let ix = gx - 1; ix <= gx + 1; ix++) for (let iz = gz - 1; iz <= gz + 1; iz++) {
      const arr = this.buildingGrid.get(`${ix},${iz}`);
      if (!arr) continue;
      for (const b of arr) {
        if (y > b.baseY + b.height + 0.1) continue;
        if (x < b.minX - radius || x > b.maxX + radius || z < b.minZ - radius || z > b.maxZ + radius) continue;
        const poly = b.poly;
        let bestD2 = Infinity, qx = 0, qz = 0;
        for (let i = 0; i < poly.length; i++) {
          const a = poly[i], c = poly[(i + 1) % poly.length];
          const q = nearestOnSegment(x, z, a.x, a.z, c.x, c.z);
          if (q.d2 < bestD2) { bestD2 = q.d2; qx = q.x; qz = q.z; }
        }
        const dist = Math.sqrt(bestD2);
        const inside = pointInPolygon(x, z, poly);
        let nx: number, nz: number, depth: number;
        if (inside) {
          // Centre is inside the footprint: push out through the nearest wall.
          if (dist < 1e-6) continue;
          nx = (qx - x) / dist; nz = (qz - z) / dist;
          depth = dist + radius;
        } else {
          if (dist >= radius || dist < 1e-6) continue;
          nx = (x - qx) / dist; nz = (z - qz) / dist;
          depth = radius - dist;
        }
        if (depth > best.depth) best = { hit: true, nx, nz, depth, name: b.name };
      }
    }
    return best;
  }

  // ---------------------------------------------------------------- real street objects
  /** Reads the OpenStreetMap street objects (trees, lamps, speed humps) that sit near this track. */
  private collectStreetProps() {
    const list = this.data.props || [];
    const marginX = this.terrainHalfW - 18, marginZ = this.terrainHalfD - 18;
    for (const p of list) {
      const ll = project(p[2], p[1]);
      if (Math.abs(ll.x - this.worldCenter.x) > marginX || Math.abs(ll.z - this.worldCenter.z) > marginZ) continue;
      if (!this.nearRoute(ll.x, ll.z, this.sceneryNear - 15)) continue;
      if (p[0] === 0 || p[0] === 1) {
        this.realTrees.push({ x: ll.x, z: ll.z, palm: p[0] === 1 });
      } else if (p[0] === 2) {
        this.realLamps.push({ x: ll.x, z: ll.z });
      } else if (p[0] === 3) {
        // Snap the speed hump onto the nearest road centreline and keep its direction.
        let best: RoadSeg | null = null, bestD = 7 * 7, bestQ = { x: ll.x, z: ll.z, d2: 0 };
        for (const seg of this.segsNear(ll.x, ll.z)) {
          const q = nearestOnSegment(ll.x, ll.z, seg.ax, seg.az, seg.bx, seg.bz);
          if (q.d2 < bestD) { bestD = q.d2; best = seg; bestQ = q; }
        }
        if (!best) continue;
        const dx = best.bx - best.ax, dz = best.bz - best.az, l = Math.hypot(dx, dz) || 1;
        const hump: SpeedHump = { x: bestQ.x, z: bestQ.z, tx: dx / l, tz: dz / l, hw: best.hw };
        this.humps.push(hump);
        this.humpGridAdd(hump);
      }
    }
  }

  private humpGridAdd(h: SpeedHump) {
    const pad = h.hw + 2;
    const minX = Math.floor((h.x - pad) / this.humpCell), maxX = Math.floor((h.x + pad) / this.humpCell);
    const minZ = Math.floor((h.z - pad) / this.humpCell), maxZ = Math.floor((h.z + pad) / this.humpCell);
    for (let gx = minX; gx <= maxX; gx++) for (let gz = minZ; gz <= maxZ; gz++) {
      const key = `${gx},${gz}`;
      let arr = this.humpGrid.get(key);
      if (!arr) { arr = []; this.humpGrid.set(key, arr); }
      arr.push(h);
    }
  }

  /** True when the point sits on a mapped speed hump. */
  bumpAt(x: number, z: number): boolean {
    const arr = this.humpGrid.get(`${Math.floor(x / this.humpCell)},${Math.floor(z / this.humpCell)}`);
    if (!arr) return false;
    for (const h of arr) {
      const dx = x - h.x, dz = z - h.z;
      const along = dx * h.tx + dz * h.tz;
      const lateral = Math.abs(dx * -h.tz + dz * h.tx);
      if (Math.abs(along) < 1.15 && lateral < h.hw - 0.25) return true;
    }
    return false;
  }

  private registerSolid(x: number, z: number, r: number, name: string, base = 0, top = Infinity) {
    const s: SolidProp = { x, z, r, name, base, top };
    this.solidCount++;
    const minX = Math.floor((x - r) / this.solidCell), maxX = Math.floor((x + r) / this.solidCell);
    const minZ = Math.floor((z - r) / this.solidCell), maxZ = Math.floor((z + r) / this.solidCell);
    for (let gx = minX; gx <= maxX; gx++) for (let gz = minZ; gz <= maxZ; gz++) {
      const key = `${gx},${gz}`;
      let arr = this.solidGrid.get(key);
      if (!arr) { arr = []; this.solidGrid.set(key, arr); }
      arr.push(s);
    }
  }

  /** Round solid things a kart can hit: tree trunks, lamp poles and parked cars. */
  resolveProps(x: number, z: number, radius: number, y?: number): BuildingHit {
    const cx = Math.floor(x / this.solidCell), cz = Math.floor(z / this.solidCell);
    let best: BuildingHit = { hit: false, nx: 0, nz: 0, depth: 0, name: '' };
    for (let ix = cx - 1; ix <= cx + 1; ix++) for (let iz = cz - 1; iz <= cz + 1; iz++) {
      const arr = this.solidGrid.get(`${ix},${iz}`);
      if (!arr) continue;
      for (const s of arr) {
        // A kart on the raised deck passes above ground objects and bridge pillars.
        if (y != null && (y > s.top + 0.1 || y < s.base - 1.2)) continue;
        const dx = x - s.x, dz = z - s.z, d = Math.hypot(dx, dz), min = s.r + radius;
        if (d >= min) continue;
        const depth = min - d;
        if (depth > best.depth) {
          const nx = d > 1e-4 ? dx / d : 1, nz = d > 1e-4 ? dz / d : 0;
          best = { hit: true, nx, nz, depth, name: s.name };
        }
      }
    }
    return best;
  }

  /** Distance from a point to the marked route, in metres. */
  private routeDist(x: number, z: number): number {
    let best = Infinity;
    for (const leg of this.track.legs) {
      let prev = project(leg.points[0].lat, leg.points[0].lng);
      for (let i = 1; i < leg.points.length; i++) {
        const cur = project(leg.points[i].lat, leg.points[i].lng);
        const q = nearestOnSegment(x, z, prev.x, prev.z, cur.x, cur.z);
        if (q.d2 < best) best = q.d2;
        prev = cur;
      }
    }
    return Math.sqrt(best);
  }

  private buildSpeedHumps() {
    const list = this.humps.filter((h) => this.nearRoute(h.x, h.z, 300));
    if (!list.length) return;
    const geo = new THREE.BoxGeometry(1, 1, 1);
    const mat = new THREE.MeshStandardMaterial({ color: 0xd8b23c, roughness: 0.8 });
    const mesh = new THREE.InstancedMesh(geo, mat, list.length);
    const dummy = new THREE.Object3D();
    list.forEach((h, i) => {
      const yaw = Math.atan2(h.tx, h.tz);
      dummy.position.set(h.x, this.heightAt(h.x, h.z) + 0.1, h.z);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(h.hw * 2 - 0.5, 0.14, 0.95);
      dummy.updateMatrix(); mesh.setMatrixAt(i, dummy.matrix);
    });
    mesh.castShadow = false; mesh.receiveShadow = true;
    this.scene.add(mesh);
  }

  // ---------------------------------------------------------------- damage decals / potholes / cones
  private buildPotholesAndPatches() {
    const darkPatch = new GeoBuilder(), wornPatch = new GeoBuilder(), orangePatch = new GeoBuilder();
    const cones: { x: number; y: number; z: number }[] = [];
    const rngGlobal = seededRandom(9931);

    for (let ri = 0; ri < this.data.roads.length; ri++) {
      if (!this.corridor[ri]) continue;
      // Raised interstates stay smooth: no ground-level patches, potholes or cones on the deck.
      if (this.roadElev.has(ri)) continue;
      const road = this.data.roads[ri];
      const cond = this.roadConditions[ri];
      const segs = this.roadSegsByIndex.get(ri);
      if (!segs || !segs.length) continue;
      // Cumulative points across the full way.
      const pts = road[10].map((p) => projectLngLat(p));
      const frames = this.ribbonFrames(pts);
      const hw = this.roadWidth(ri) / 2;
      const cum: number[] = [0];
      for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z));
      const total = cum[cum.length - 1];
      if (total < 6) continue;
      const rng = seededRandom(road[9] * 131 + 17);
      const frameAt = (s: number) => {
        let i = 1;
        while (i < cum.length - 1 && cum[i] < s) i++;
        const t = clamp((s - cum[i - 1]) / Math.max(0.001, cum[i] - cum[i - 1]), 0, 1);
        const a = pts[i - 1], b = pts[i], f = frames[i];
        return { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t, tx: f.tx, tz: f.tz, nx: f.nx, nz: f.nz };
      };
      const addDecal = (builder: GeoBuilder, s: number, off: number, len: number, wid: number) => {
        const f = frameAt(s);
        const cl = clamp(off, -hw + wid / 2 + 0.1, hw - wid / 2 - 0.1);
        const cx = f.x + f.nx * cl, cz = f.z + f.nz * cl;
        const corners: P3[] = [[-len / 2, -wid / 2], [len / 2, -wid / 2], [len / 2, wid / 2], [-len / 2, wid / 2]].map(([a, b]) => {
          const x = cx + f.tx * a + f.nx * b, z = cz + f.tz * a + f.nz * b;
          return [x, this.heightAt(x, z) + 0.126, z] as P3;
        });
        const A = corners[0], B = corners[1], C = corners[2];
        const ny = (B[2] - A[2]) * (C[0] - A[0]) - (B[0] - A[0]) * (C[2] - A[2]);
        const q = ny >= 0 ? corners : [corners[0], corners[3], corners[2], corners[1]];
        builder.quad(q[0], q[1], q[2], q[3], [[0, 0], [len / 4, 0], [len / 4, wid / 4], [0, wid / 4]], [0, 1, 0]);
      };

      // Discoloured asphalt patches.
      if (cond.discolor > 0.27 && road[5] === 'asphalt') {
        const n = Math.max(1, Math.floor((total / 46) * (0.5 + cond.discolor * 1.3)));
        for (let k = 0; k < n; k++) {
          const s = 4 + rng() * Math.max(1, total - 8);
          const off = (rng() * 2 - 1) * hw * 0.55;
          const len = 2.5 + rng() * 5.5, wid = Math.min(this.roadWidth(ri) * 0.72, 1.4 + rng() * 2.8);
          const pick = rng();
          const builder = cond.construction && pick < 0.45 ? orangePatch : pick < 0.62 ? wornPatch : darkPatch;
          addDecal(builder, s, off, len, wid);
        }
      }
      // Potholes.
      if (cond.potholeRate > 0.08) {
        const spacing = 100 / Math.max(0.12, cond.potholeRate);
        let s = spacing * (0.35 + rng() * 0.5);
        while (s < total - 3) {
          const f = frameAt(s);
          const lateral = (rng() * 2 - 1) * Math.max(0.2, hw - 0.9);
          const x = f.x + f.nx * lateral, z = f.z + f.nz * lateral;
          const r = 0.34 + rng() * 0.32;
          this.potholes.push({ x, z, r, roadIndex: ri });
          const key = `${Math.floor(x / this.potholeCell)},${Math.floor(z / this.potholeCell)}`;
          let arr = this.potholeGrid.get(key);
          if (!arr) { arr = []; this.potholeGrid.set(key, arr); }
          arr.push(this.potholes[this.potholes.length - 1]);
          s += spacing * (0.65 + rng() * 0.85);
        }
      }
      // Construction cones.
      if (cond.construction && road[6] === 1) {
        const n = Math.min(14, Math.max(4, Math.floor(total / 15)));
        for (let k = 0; k < n; k++) {
          const s = 5 + (k / Math.max(1, n - 1)) * (total - 10);
          const f = frameAt(s);
          const side = k % 2 === 0 ? 1 : -1;
          const lateral = side * Math.min(hw - 0.55, hw * 0.6 + 0.2);
          // Leave driving line mostly clear; cones sit near the road edge.
          const x = f.x + f.nx * lateral, z = f.z + f.nz * lateral;
          cones.push({ x, y: this.heightAt(x, z) + 0.1, z });
        }
      }
    }

    const addDecalMesh = (b: GeoBuilder, color: number, opacity: number) => {
      if (b.empty) return;
      const mat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -6, polygonOffsetUnits: -6 });
      const mesh = new THREE.Mesh(b.build(), mat);
      mesh.renderOrder = 2;
      this.scene.add(mesh);
    };
    addDecalMesh(darkPatch, 0x111315, 0.44);
    addDecalMesh(wornPatch, 0xa39a86, 0.24);
    addDecalMesh(orangePatch, 0xd57b2e, 0.32);

    // Pothole visuals: dark hole + broken rim.
    if (this.potholes.length) {
      const holeGeo = new THREE.CircleGeometry(1, 10); holeGeo.rotateX(-Math.PI / 2);
      const rimGeo = new THREE.RingGeometry(0.82, 1.24, 12); rimGeo.rotateX(-Math.PI / 2);
      const holeMat = new THREE.MeshStandardMaterial({ color: 0x111314, roughness: 1, polygonOffset: true, polygonOffsetFactor: -8, polygonOffsetUnits: -8 });
      const rimMat = new THREE.MeshStandardMaterial({ color: 0x55524a, roughness: 1, polygonOffset: true, polygonOffsetFactor: -7, polygonOffsetUnits: -7 });
      const holes = new THREE.InstancedMesh(holeGeo, holeMat, this.potholes.length);
      const rims = new THREE.InstancedMesh(rimGeo, rimMat, this.potholes.length);
      const rand = seededRandom(551);
      const dummy = new THREE.Object3D();
      this.potholes.forEach((p, i) => {
        const y = this.heightAt(p.x, p.z) + 0.129;
        dummy.position.set(p.x, y, p.z); dummy.rotation.set(0, rand() * TAU, 0); dummy.scale.set(p.r, 1, p.r * (0.72 + rand() * 0.25));
        dummy.updateMatrix(); holes.setMatrixAt(i, dummy.matrix);
        dummy.scale.set(p.r, 1, p.r * 0.82); dummy.updateMatrix(); rims.setMatrixAt(i, dummy.matrix);
      });
      holes.receiveShadow = false; rims.receiveShadow = false;
      this.scene.add(holes, rims);
    }

    // Cone instances.
    if (cones.length) {
      const coneGeo = new THREE.ConeGeometry(0.24, 0.68, 10); coneGeo.translate(0, 0.34, 0);
      const bandGeo = new THREE.CylinderGeometry(0.15, 0.185, 0.13, 10); bandGeo.translate(0, 0.36, 0);
      const baseGeo = new THREE.BoxGeometry(0.48, 0.05, 0.48); baseGeo.translate(0, 0.025, 0);
      const coneMat = new THREE.MeshStandardMaterial({ color: 0xec6a1c, roughness: 0.7 });
      const bandMat = new THREE.MeshStandardMaterial({ color: 0xf2eee2, roughness: 0.6 });
      const body = new THREE.InstancedMesh(coneGeo, coneMat, cones.length);
      const bands = new THREE.InstancedMesh(bandGeo, bandMat, cones.length);
      const bases = new THREE.InstancedMesh(baseGeo, coneMat, cones.length);
      const dummy = new THREE.Object3D();
      cones.forEach((c, i) => {
        dummy.position.set(c.x, c.y, c.z); dummy.rotation.set(0, 0, 0); dummy.scale.setScalar(1); dummy.updateMatrix();
        body.setMatrixAt(i, dummy.matrix); bands.setMatrixAt(i, dummy.matrix); bases.setMatrixAt(i, dummy.matrix);
      });
      body.castShadow = true;
      this.scene.add(body, bands, bases);
    }
    void rngGlobal;
  }

  // ---------------------------------------------------------------- trees
  private buildTrees() {
    const oaks: { x: number; y: number; z: number; h: number; r: number; shade: number }[] = [];
    const palms: { x: number; y: number; z: number; h: number; rot: number }[] = [];
    const rng = seededRandom(20261);
    const occupied = (x: number, z: number, minDist: number) => {
      for (const t of oaks) if ((t.x - x) ** 2 + (t.z - z) ** 2 < minDist * minDist) return true;
      for (const t of palms) if ((t.x - x) ** 2 + (t.z - z) ** 2 < minDist * minDist) return true;
      return false;
    };
    const tryAdd = (x: number, z: number, forcePalm = false, real = false) => {
      if (oaks.length + palms.length >= 1500) return;
      if (Math.abs(x - this.worldCenter.x) > this.terrainHalfW - 25 || Math.abs(z - this.worldCenter.z) > this.terrainHalfD - 25) return;
      if (!this.nearRoute(x, z, this.sceneryNear - 20)) return;
      if (occupied(x, z, real ? 3.6 : 5.5)) return;
      const sq = this.surfaceAt(x, z);
      if (real) {
        // Real trees may sit in sidewalk cut-outs or parking islands, but never on the drive lane or the racing line.
        if (sq.onRoad) return;
        if (this.routeDist(x, z) < 5.5) return;
      } else if (sq.surface !== 'grass') return;
      const hit = this.resolveBuildings(x, z, this.heightAt(x, z) + 1.5, real ? 2.2 : 2.6);
      if (hit.hit) return;
      if (this.resolveProps(x, z, 1.8).hit) return;
      const y = this.heightAt(x, z);
      const isPalm = forcePalm || rng() < 0.2;
      if (isPalm) {
        const ph = 5.2 + rng() * 3.4;
        palms.push({ x, y, z, h: ph, rot: rng() * TAU });
        this.registerSolid(x, z, 0.36, 'Palm tree', y, y + ph);
      } else {
        const oh = 2.1 + rng() * 1.8, or = 2.1 + rng() * 1.9;
        oaks.push({ x, y, z, h: oh, r: or, shade: rng() });
        this.registerSolid(x, z, 0.5, 'Tree', y, y + oh + or * 1.5);
      }
    };

    // Real trees mapped on OpenStreetMap come first so the street layout matches the ground truth.
    for (const t of this.realTrees) tryAdd(t.x, t.z, t.palm, true);

    // Roadside trees: fill gaps along the standard route.
    for (const leg of this.track.legs) {
      let prev = project(leg.points[0].lat, leg.points[0].lng);
      let acc = 0;
      for (let i = 1; i < leg.points.length; i++) {
        const p = project(leg.points[i].lat, leg.points[i].lng);
        const d = Math.hypot(p.x - prev.x, p.z - prev.z);
        if (d < 1e-4) continue;
        const tx = (p.x - prev.x) / d, tz = (p.z - prev.z) / d;
        const nx = -tz, nz = tx;
        let s = Math.max(2, 13 - acc);
        while (s < d) {
          const bx = prev.x + tx * s, bz = prev.z + tz * s;
          for (const side of [-1, 1]) {
            if (rng() < 0.42) {
              const off = 7.5 + rng() * 10;
              tryAdd(bx + nx * off * side + (rng() - 0.5) * 3, bz + nz * off * side + (rng() - 0.5) * 3, false);
            }
          }
          s += 13 + rng() * 7;
        }
        acc = (d - (s - 13)) % 13;
        prev = p;
      }
    }
    // Woodland from OpenStreetMap: fill each wood area completely with trees.
    for (const area of this.data.areas) {
      if (area[2] !== 'wood') continue;
      const poly = area[3].map((p) => projectLngLat(p));
      const c = polygonCentroid(poly);
      if (!this.nearRoute(c.x, c.z, this.sceneryNear + 60)) continue;
      const ar = polygonArea(poly);
      const tries = Math.min(320, Math.max(12, Math.floor(ar / 55)));
      const xs = poly.map((p) => p.x), zs = poly.map((p) => p.z);
      const minX = Math.min(...xs), maxX = Math.max(...xs), minZ = Math.min(...zs), maxZ = Math.max(...zs);
      for (let k = 0; k < tries; k++) {
        const x = minX + rng() * (maxX - minX), z = minZ + rng() * (maxZ - minZ);
        if (pointInPolygon(x, z, poly)) tryAdd(x, z, false);
      }
    }
    // Park and event-ground trees.
    for (const area of this.data.areas) {
      const kind = area[2];
      if (!['park', 'recreation', 'event', 'cemetery'].includes(kind)) continue;
      const poly = area[3].map((p) => projectLngLat(p));
      const c = polygonCentroid(poly);
      if (!this.nearRoute(c.x, c.z, this.sceneryNear)) continue;
      const ar = polygonArea(poly);
      const tries = Math.min(26, Math.floor(ar / 700));
      const xs = poly.map((p) => p.x), zs = poly.map((p) => p.z);
      const minX = Math.min(...xs), maxX = Math.max(...xs), minZ = Math.min(...zs), maxZ = Math.max(...zs);
      for (let k = 0; k < tries; k++) {
        const x = minX + rng() * (maxX - minX), z = minZ + rng() * (maxZ - minZ);
        if (pointInPolygon(x, z, poly)) tryAdd(x, z, kind === 'event' && rng() < 0.35);
      }
    }

    const addOakInstances = () => {
      if (!oaks.length) return;
      const trunkGeo = new THREE.CylinderGeometry(0.26, 0.42, 1, 7); trunkGeo.translate(0, 0.5, 0);
      const trunkMat = new THREE.MeshStandardMaterial({ color: 0x6b513b, roughness: 1 });
      const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, oaks.length);
      const canopyGeo = new THREE.IcosahedronGeometry(1, 1);
      const canopyMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95, flatShading: true });
      const c1 = new THREE.InstancedMesh(canopyGeo, canopyMat, oaks.length);
      const c2 = new THREE.InstancedMesh(canopyGeo, canopyMat, oaks.length);
      const dummy = new THREE.Object3D();
      const col = new THREE.Color();
      oaks.forEach((t, i) => {
        dummy.position.set(t.x, t.y, t.z); dummy.rotation.set(0, t.shade * 6, 0); dummy.scale.set(0.85 + t.shade * 0.4, t.h, 0.85 + t.shade * 0.4);
        dummy.updateMatrix(); trunks.setMatrixAt(i, dummy.matrix);
        dummy.position.set(t.x, t.y + t.h + t.r * 0.55, t.z); dummy.rotation.set(t.shade, t.shade * 5, 0.1);
        dummy.scale.set(t.r, t.r * 0.86, t.r); dummy.updateMatrix(); c1.setMatrixAt(i, dummy.matrix);
        dummy.position.set(t.x + 1.1 - t.shade * 0.8, t.y + t.h + t.r * 1.08, t.z - 0.6 + t.shade * 0.5);
        dummy.scale.set(t.r * 0.72, t.r * 0.66, t.r * 0.72); dummy.updateMatrix(); c2.setMatrixAt(i, dummy.matrix);
        col.setHSL(0.25 + t.shade * 0.055, 0.34 + t.shade * 0.12, 0.29 + t.shade * 0.1);
        c1.setColorAt(i, col); col.setHSL(0.24 + t.shade * 0.06, 0.36, 0.34 + t.shade * 0.08); c2.setColorAt(i, col);
      });
      trunks.castShadow = true; trunks.receiveShadow = true; c1.castShadow = true; c2.castShadow = true;
      this.scene.add(trunks, c1, c2);
    };
    const addPalmInstances = () => {
      if (!palms.length) return;
      const trunkGeo = new THREE.CylinderGeometry(0.13, 0.22, 1, 6); trunkGeo.translate(0, 0.5, 0);
      const trunkMat = new THREE.MeshStandardMaterial({ color: 0x8a775c, roughness: 1 });
      const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, palms.length);
      // Palm crown built from drooping fronds.
      const leafGeos: THREE.BufferGeometry[] = [];
      for (let k = 0; k < 8; k++) {
        const leaf = new THREE.ConeGeometry(0.34, 2.9, 4, 1, false);
        leaf.translate(0, 1.45, 0);
        leaf.rotateZ(-Math.PI / 2 + 0.35);
        leaf.rotateY((k / 8) * Math.PI * 2);
        leaf.translate(0, 0.15, 0);
        leafGeos.push(leaf);
      }
      const crownGeo = mergeGeometries(leafGeos) || leafGeos[0];
      const crownMat = new THREE.MeshStandardMaterial({ color: 0x47702f, roughness: 0.9, flatShading: true });
      const crowns = new THREE.InstancedMesh(crownGeo, crownMat, palms.length);
      const dummy = new THREE.Object3D();
      const col = new THREE.Color();
      palms.forEach((p, i) => {
        dummy.position.set(p.x, p.y, p.z); dummy.rotation.set(0, p.rot, 0.06); dummy.scale.set(1, p.h, 1);
        dummy.updateMatrix(); trunks.setMatrixAt(i, dummy.matrix);
        dummy.position.set(p.x + Math.sin(0.06) * p.h * 0.3, p.y + p.h - 0.1, p.z); dummy.rotation.set(0, p.rot, 0.04);
        const s = 0.95 + (p.h - 5.2) * 0.12; dummy.scale.set(s, s, s);
        dummy.updateMatrix(); crowns.setMatrixAt(i, dummy.matrix);
        col.setHSL(0.26, 0.36, 0.28 + (p.h % 1) * 0.08); crowns.setColorAt(i, col);
      });
      trunks.castShadow = true; crowns.castShadow = true;
      this.scene.add(trunks, crowns);
    };
    addOakInstances();
    addPalmInstances();
  }

  // ---------------------------------------------------------------- parked cars
  /** Parked cars in lots near the route. They match the real lots and act as hazards. */
  private buildParkedCars() {
    const rng = seededRandom(77123);
    const cars: { x: number; y: number; z: number; rot: number; color: number }[] = [];
    const palette = [0xb8bcc0, 0x2c3238, 0xd8d5ce, 0x7d1f1f, 0x274a7a, 0x5c6a5e, 0x1c1c1c, 0xc9a23a, 0x8a8f96];
    for (const pk of this.parkingPolys) {
      const c = polygonCentroid(pk.poly);
      if (!this.nearRoute(c.x, c.z, 190)) continue;
      const w = pk.maxX - pk.minX, d = pk.maxZ - pk.minZ;
      if (w < 8 || d < 8) continue;
      const alongX = w >= d;
      const stepA = 5.6, stepB = 6.4;
      const a0 = (alongX ? pk.minX : pk.minZ) + stepA * 0.5, a1 = alongX ? pk.maxX : pk.maxZ;
      const b0 = (alongX ? pk.minZ : pk.minX) + stepB * 0.5, b1 = alongX ? pk.maxZ : pk.maxX;
      for (let a = a0; a < a1 && cars.length < 110; a += stepA) {
        for (let b = b0; b < b1 && cars.length < 110; b += stepB) {
          if (rng() > 0.34) continue;
          const x = alongX ? a : b, z = alongX ? b : a;
          if (!pointInPolygon(x, z, pk.poly)) continue;
          const sq = this.surfaceAt(x, z);
          if (sq.onRoad) continue;
          if (this.routeDist(x, z) < 6.5) continue;
          if (this.resolveBuildings(x, z, this.heightAt(x, z) + 1, 2.0).hit) continue;
          if (this.resolveProps(x, z, 2.2).hit) continue;
          const rot = (alongX ? 0 : Math.PI / 2) + (rng() < 0.5 ? 0 : Math.PI) + (rng() - 0.5) * 0.08;
          cars.push({ x, y: this.heightAt(x, z), z, rot, color: palette[Math.floor(rng() * palette.length)] });
          this.registerSolid(x, z, 1.55, 'Parked car', this.heightAt(x, z), this.heightAt(x, z) + 1.8);
        }
      }
    }
    this.carCount = cars.length;
    if (!cars.length) return;
    const bodyGeo = new THREE.BoxGeometry(4.1, 0.72, 1.78); bodyGeo.translate(0, 0.68, 0);
    const cabinGeo = new THREE.BoxGeometry(2.1, 0.62, 1.6); cabinGeo.translate(-0.15, 1.3, 0);
    const baseGeo = new THREE.BoxGeometry(4.16, 0.26, 1.82); baseGeo.translate(0, 0.24, 0);
    const bodyMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.45, metalness: 0.35 });
    const cabinMat = new THREE.MeshStandardMaterial({ color: 0x1f2830, roughness: 0.2, metalness: 0.5 });
    const baseMat = new THREE.MeshStandardMaterial({ color: 0x1a1c1e, roughness: 0.9 });
    const bodies = new THREE.InstancedMesh(bodyGeo, bodyMat, cars.length);
    const cabins = new THREE.InstancedMesh(cabinGeo, cabinMat, cars.length);
    const bases = new THREE.InstancedMesh(baseGeo, baseMat, cars.length);
    const dummy = new THREE.Object3D();
    const col = new THREE.Color();
    cars.forEach((c, i) => {
      dummy.position.set(c.x, c.y, c.z); dummy.rotation.set(0, c.rot, 0); dummy.scale.setScalar(1); dummy.updateMatrix();
      bodies.setMatrixAt(i, dummy.matrix); cabins.setMatrixAt(i, dummy.matrix); bases.setMatrixAt(i, dummy.matrix);
      col.setHex(c.color); bodies.setColorAt(i, col);
    });
    bodies.castShadow = true; cabins.castShadow = true; bodies.receiveShadow = true;
    this.scene.add(bodies, cabins, bases);
  }

  // ---------------------------------------------------------------- streetlights
  private buildStreetlights() {
    const lights: { x: number; y: number; z: number; inX: number; inZ: number }[] = [];
    // Real lamp posts mapped on OpenStreetMap come first.
    for (const rl of this.realLamps) {
      let bestSeg: RoadSeg | null = null, bestD = 10 * 10, bestQ = { x: rl.x, z: rl.z, d2: 0 };
      for (const seg of this.segsNear(rl.x, rl.z)) {
        if (!seg.major || seg.hw < 2.6) continue;
        const q = nearestOnSegment(rl.x, rl.z, seg.ax, seg.az, seg.bx, seg.bz);
        if (q.d2 < bestD) { bestD = q.d2; bestSeg = seg; bestQ = q; }
      }
      if (!bestSeg) continue;
      if (!this.nearRoute(rl.x, rl.z, 280)) continue;
      // Lamps mapped along a raised interstate would stand on the ground and poke through the deck. Leave them out.
      if (this.roadElev.has(bestSeg.roadIndex)) continue;
      const dx = bestQ.x - rl.x, dz = bestQ.z - rl.z, d = Math.hypot(dx, dz) || 1;
      const ly = this.heightAt(rl.x, rl.z);
      lights.push({ x: rl.x, y: ly, z: rl.z, inX: dx / d, inZ: dz / d });
      this.registerSolid(rl.x, rl.z, 0.28, 'Street lamp', ly, ly + 7.6);
    }
    const nearExisting = (x: number, z: number, minDist: number) => {
      for (const l of lights) if ((l.x - x) ** 2 + (l.z - z) ** 2 < minDist * minDist) return true;
      return false;
    };
    for (let ri = 0; ri < this.data.roads.length; ri++) {
      if (!this.corridor[ri]) continue;
      const road = this.data.roads[ri];
      if (!road[6] || road[2] === 'motorway' || road[2] === 'motorway_link' || this.roadWidth(ri) < 6.0) continue;
      const pts = road[10].map((p) => projectLngLat(p));
      const frames = this.ribbonFrames(pts);
      const hw = this.roadWidth(ri) / 2;
      let cum = 0, next = 20;
      for (let i = 1; i < pts.length && lights.length < 320; i++) {
        const a = pts[i - 1], b = pts[i], len = Math.hypot(b.x - a.x, b.z - a.z);
        if (len < 1e-5) continue;
        while (next <= cum + len) {
          const t = (next - cum) / len;
          const x = a.x + (b.x - a.x) * t, z = a.z + (b.z - a.z) * t;
          if (this.nearRoute(x, z, 230)) {
            const f = frames[i];
            const side = (Math.floor(next / 42) % 2 === 0) ? 1 : -1;
            const px = x + f.nx * (hw + 1.3) * side, pz = z + f.nz * (hw + 1.3) * side;
            if (!nearExisting(px, pz, 26) && !this.resolveProps(px, pz, 0.5).hit) {
              const ly = this.heightAt(px, pz);
              lights.push({ x: px, y: ly, z: pz, inX: -f.nx * side, inZ: -f.nz * side });
              this.registerSolid(px, pz, 0.28, 'Street lamp', ly, ly + 7.6);
            }
            next += 46 + (road[9] % 9);
          } else next += 55;
        }
        cum += len;
      }
    }
    if (!lights.length) return;
    const n = lights.length;
    const dummy = new THREE.Object3D();
    const poleGeo = new THREE.CylinderGeometry(0.075, 0.12, 7.4, 6); poleGeo.translate(0, 3.7, 0);
    const armGeo = new THREE.BoxGeometry(2.4, 0.08, 0.1);
    const lampGeo = new THREE.BoxGeometry(0.62, 0.12, 0.3);
    const metal = new THREE.MeshStandardMaterial({ color: 0x4f5558, roughness: 0.55, metalness: 0.7 });
    const lampMat = new THREE.MeshStandardMaterial({ color: 0xe8e4cf, emissive: 0xfff0c0, emissiveIntensity: 0.35, roughness: 0.4 });
    const poles = new THREE.InstancedMesh(poleGeo, metal, n);
    const arms = new THREE.InstancedMesh(armGeo, metal, n);
    const lamps = new THREE.InstancedMesh(lampGeo, lampMat, n);
    lights.forEach((l, i) => {
      dummy.position.set(l.x, l.y, l.z); dummy.rotation.set(0, 0, 0); dummy.scale.setScalar(1); dummy.updateMatrix();
      poles.setMatrixAt(i, dummy.matrix);
      const yaw = Math.atan2(-l.inZ, l.inX); // local +X -> inward vector
      dummy.position.set(l.x + l.inX * 1.15, l.y + 7.36, l.z + l.inZ * 1.15); dummy.rotation.set(0, yaw, 0); dummy.updateMatrix();
      arms.setMatrixAt(i, dummy.matrix);
      dummy.position.set(l.x + l.inX * 2.15, l.y + 7.27, l.z + l.inZ * 2.15); dummy.rotation.set(0, yaw, 0); dummy.updateMatrix();
      lamps.setMatrixAt(i, dummy.matrix);
    });
    poles.castShadow = true;
    this.scene.add(poles, arms, lamps);
  }

  // ---------------------------------------------------------------- traffic lights
  private buildTrafficSignals() {
    const metal = new THREE.MeshStandardMaterial({ color: 0x343a3b, roughness: 0.55, metalness: 0.65 });
    const yellowMetal = new THREE.MeshStandardMaterial({ color: 0xc89d2d, roughness: 0.55, metalness: 0.35 });
    const housingMat = new THREE.MeshStandardMaterial({ color: 0x1d2221, roughness: 0.6, metalness: 0.3 });
    const redMat = new THREE.MeshStandardMaterial({ color: 0x5c1717, emissive: 0x3d0808, emissiveIntensity: 0.6, roughness: 0.3 });
    const amberMat = new THREE.MeshStandardMaterial({ color: 0x6a5718, emissive: 0x3b2e05, emissiveIntensity: 0.4, roughness: 0.3 });
    const greenMat = new THREE.MeshStandardMaterial({ color: 0x30e37a, emissive: 0x1ad46a, emissiveIntensity: 2.2, roughness: 0.3 });
    const poleGeo = new THREE.CylinderGeometry(0.1, 0.15, 5.6, 8); poleGeo.translate(0, 2.8, 0);
    const armGeo = new THREE.BoxGeometry(4.7, 0.11, 0.13); armGeo.translate(-2.35, 0, 0);
    const boxGeo = new THREE.BoxGeometry(0.44, 1.18, 0.34);
    const lightGeo = new THREE.SphereGeometry(0.1, 10, 8);
    const plateGeo = new THREE.BoxGeometry(0.6, 1.34, 0.05);
    const baseGeo = new THREE.CylinderGeometry(0.28, 0.34, 0.25, 8); baseGeo.translate(0, 0.12, 0);
    let count = 0;
    const signCache = new Map<string, THREE.Texture>();

    for (const sig of this.data.signals) {
      const p = project(sig[1], sig[0]);
      if (!this.nearRoute(p.x, p.z, 260)) continue;
      let bestSeg: RoadSeg | null = null, bestD = 20 * 20;
      for (const seg of this.segsNear(p.x, p.z)) {
        if (!seg.major) continue;
        const q = nearestOnSegment(p.x, p.z, seg.ax, seg.az, seg.bx, seg.bz);
        if (q.d2 < bestD) { bestD = q.d2; bestSeg = seg; }
      }
      if (!bestSeg) continue;
      count++;
      if (count > 16) break;
      const dx = bestSeg.bx - bestSeg.ax, dz = bestSeg.bz - bestSeg.az, l = Math.hypot(dx, dz) || 1;
      const tx = dx / l, tz = dz / l;
      const yaw = Math.atan2(tx, tz);
      const hw = bestSeg.hw;
      const localX = hw + 1.05;
      const q = nearestOnSegment(p.x, p.z, bestSeg.ax, bestSeg.az, bestSeg.bx, bestSeg.bz);
      // local X in world = right of tangent = (tz, -tx)?? For rotationY yaw, local +X -> (cos yaw, 0, -sin yaw) = (tz, 0, -tx).
      const rx = tz, rz = -tx;
      const gx = q.x + rx * localX, gz = q.z + rz * localX;
      const gy = this.heightAt(gx, gz);
      const group = new THREE.Group();
      group.position.set(gx, gy, gz);
      group.rotation.y = yaw;
      const pole = new THREE.Mesh(poleGeo, metal); pole.castShadow = true; group.add(pole);
      group.add(new THREE.Mesh(baseGeo, metal));
      const arm = new THREE.Mesh(armGeo, metal); arm.position.set(0.05, 5.35, 0); group.add(arm);
      const hx = 4.35; // toward the road from the pole at local x=0
      const plate = new THREE.Mesh(plateGeo, yellowMetal); plate.position.set(-hx, 5.08, 0.0); group.add(plate);
      const box = new THREE.Mesh(boxGeo, housingMat); box.position.set(-hx, 5.08, 0.19); group.add(box);
      const mkLight = (mat: THREE.Material, y: number) => { const m = new THREE.Mesh(lightGeo, mat); m.position.set(-hx, y, 0.375); group.add(m); };
      mkLight(redMat, 5.44); mkLight(amberMat, 5.08); mkLight(greenMat, 4.72);
      // Second signal head down the arm.
      const plate2 = new THREE.Mesh(plateGeo, yellowMetal); plate2.position.set(-2.7, 5.05, 0.0); group.add(plate2);
      const box2 = new THREE.Mesh(boxGeo, housingMat); box2.position.set(-2.7, 5.05, 0.19); group.add(box2);
      const mkLight2 = (mat: THREE.Material, y: number) => { const m = new THREE.Mesh(lightGeo, mat); m.position.set(-2.7, y, 0.375); group.add(m); };
      mkLight2(redMat, 5.41); mkLight2(amberMat, 5.05); mkLight2(greenMat, 4.69);

      // Street-name blade on the mast.
      const road = this.data.roads[bestSeg.roadIndex];
      const label = road[1] || CLASS_LABEL[road[2]] || 'Road';
      let tex = signCache.get(label);
      if (!tex) {
        tex = makeTextTexture(label.replace(/^(East|North|South|West) /, ''), { width: 512, height: 96, background: '#1f6b45', color: '#f5f4ea', border: '#e7e9dd' });
        signCache.set(label, tex);
      }
      const sign = new THREE.Mesh(new THREE.PlaneGeometry(2.3, 0.44), new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide }));
      sign.position.set(0.6, 6.2, 0.05); group.add(sign);

      this.scene.add(group);
    }
  }

  // ---------------------------------------------------------------- pins / gates
  private buildPins() {
    for (let i = 0; i < this.pinWorld.length; i++) {
      const p = this.pinWorld[i];
      const y = this.heightAt(p.x, p.z) + this.pointRoadOffset(p.x, p.z);
      const group = new THREE.Group();
      group.position.set(p.x, 0, p.z);
      const beamMat = new THREE.MeshBasicMaterial({ color: 0x4dff8b, transparent: true, opacity: 0.16, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide });
      const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 1.25, 22, 14, 1, true), beamMat);
      beam.position.y = y + 11.2; group.add(beam);
      const ringMat = new THREE.MeshBasicMaterial({ color: 0x54f28a, transparent: true, opacity: 0.85, depthWrite: false, side: THREE.DoubleSide });
      const ring = new THREE.Mesh(new THREE.TorusGeometry(3.3, 0.2, 8, 40), ringMat);
      ring.rotation.x = Math.PI / 2; ring.position.y = y + 0.32; group.add(ring);
      const spriteMat = new THREE.SpriteMaterial({ map: numberTexture(i + 1), transparent: true, depthWrite: false });
      const sprite = new THREE.Sprite(spriteMat);
      sprite.position.y = y + 7.4; sprite.scale.set(3.1, 3.1, 1); group.add(sprite);
      this.scene.add(group);
      this.pinVisuals.push({ group, beam, beamMat, ring, ringMat, sprite, spriteMat, baseY: y });
    }
  }

  /** Painted course line with flowing chevrons: shows the road the driver must take. */
  private buildRouteLine() {
    const legs = this.track.legs;
    if (!legs.length) return;
    const tex = chevronTexture();
    const halfW = 0.55;
    for (const leg of legs) {
      const raw = leg.points.map((p) => project(p.lat, p.lng));
      const dense: Vec2[] = [];
      for (let i = 0; i < raw.length; i++) {
        if (i === 0) { dense.push(raw[0]); continue; }
        const a = raw[i - 1], b = raw[i];
        const len = Math.hypot(b.x - a.x, b.z - a.z);
        if (len < 1e-4) continue;
        const steps = Math.max(1, Math.ceil(len / 2.5));
        for (let k = 1; k <= steps; k++) dense.push({ x: a.x + (b.x - a.x) * (k / steps), z: a.z + (b.z - a.z) * (k / steps) });
      }
      const elevated = this.legIsElevated(dense);
      const pts = roundPolyline(dense, 4.2);
      if (pts.length < 2) continue;
      const b = new GeoBuilder();
      const lift = 0.16, vScale = 5.5;
      let dist = 0;
      let Lx = 0, Lz = 0, Ly = 0, Rx = 0, Rz = 0, Ry = 0;
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        const prev = pts[Math.max(0, i - 1)], next = pts[Math.min(pts.length - 1, i + 1)];
        let tx = next.x - prev.x, tz = next.z - prev.z;
        const tl = Math.hypot(tx, tz) || 1;
        tx /= tl; tz /= tl;
        const nx = -tz, nz = tx;
        const lx = p.x + nx * halfW, lz = p.z + nz * halfW;
        const rx = p.x - nx * halfW, rz = p.z - nz * halfW;
        const yo = elevated ? this.elevOffsetAt(p.x, p.z) : 0;
        const ly = this.heightAt(lx, lz) + lift + yo, ry = this.heightAt(rx, rz) + lift + yo;
        if (i > 0) {
          const segLen = Math.hypot(p.x - pts[i - 1].x, p.z - pts[i - 1].z);
          const v0 = dist / vScale, v1 = (dist + segLen) / vScale;
          b.quad([Lx, Ly, Lz], [lx, ly, lz], [rx, ry, rz], [Rx, Ry, Rz], [[0, v0], [0, v1], [1, v1], [1, v0]], [0, 1, 0]);
          dist += segLen;
        }
        Lx = lx; Lz = lz; Ly = ly; Rx = rx; Rz = rz; Ry = ry;
      }
      if (b.empty) continue;
      const mat = new THREE.MeshBasicMaterial({
        map: tex, color: 0xffd24a, transparent: true, opacity: 0.4, depthWrite: false,
        side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -9, polygonOffsetUnits: -9,
      });
      const mesh = new THREE.Mesh(b.build(), mat);
      mesh.renderOrder = 6;
      mesh.frustumCulled = false;
      this.scene.add(mesh);
      this.routeMats.push(mat);
      this.routeMeshes.push(mesh);
    }
  }

  private buildFinishGate() {
    if (this.pinWorld.length < 2 || this.track.legs[0].points.length < 2) return;
    const p0 = this.pinWorld[0];
    const a = project(this.track.legs[0].points[0].lat, this.track.legs[0].points[0].lng);
    const legPts = this.track.legs[0].points;
    // Use the first leg segment that is at least 2 m long for a stable tangent.
    let tx = 0, tz = 0;
    let prev = a;
    for (let i = 1; i < legPts.length; i++) {
      const q = project(legPts[i].lat, legPts[i].lng);
      const l = Math.hypot(q.x - prev.x, q.z - prev.z);
      if (l > 2) { tx = (q.x - prev.x) / l; tz = (q.z - prev.z) / l; break; }
      prev = q;
    }
    if (tx === 0 && tz === 0) return;
    const nx = -tz, nz = tx;
    const y = this.heightAt(p0.x, p0.z) + this.pointRoadOffset(p0.x, p0.z);
    const group = new THREE.Group();
    group.position.set(p0.x, 0, p0.z);
    const halfW = 5.0;
    const pillarMat = new THREE.MeshStandardMaterial({ color: 0x1e2822, roughness: 0.45, metalness: 0.55 });
    const pillarGeo = new THREE.CylinderGeometry(0.17, 0.22, 5.7, 10);
    const footMat = new THREE.MeshStandardMaterial({ color: 0xd8a435, roughness: 0.6 });
    const footGeo = new THREE.CylinderGeometry(0.5, 0.65, 0.35, 12);
    const gateOff = this.pointRoadOffset(p0.x, p0.z);
    for (const side of [-1, 1]) {
      const px = p0.x + nx * halfW * side, pz = p0.z + nz * halfW * side;
      const by = this.heightAt(px, pz) + gateOff;
      const pillar = new THREE.Mesh(pillarGeo, pillarMat);
      pillar.position.set(nx * halfW * side, by + 2.85, nz * halfW * side);
      pillar.castShadow = true;
      group.add(pillar);
      const foot = new THREE.Mesh(footGeo, footMat);
      foot.position.set(nx * halfW * side, by + 0.17, nz * halfW * side);
      group.add(foot);
    }
    // A plane's local +X is the width axis. Rotate geometry so the width lies along the road normal.
    const bannerGeo = new THREE.PlaneGeometry(halfW * 2, 1.75);
    bannerGeo.rotateY(Math.atan2(-nz, nx));
    const bannerTex = makeTextTexture(this.track.name.toUpperCase(), {
      width: 1024, height: 180, checker: true, sub: 'GRIDLINE · 33610 · START / FINISH', color: '#f8f5e8',
    });
    const banner = new THREE.Mesh(bannerGeo, new THREE.MeshBasicMaterial({ map: bannerTex, side: THREE.DoubleSide }));
    banner.position.set(0, y + 5.15, 0);
    group.add(banner);
    // Checkered start line painted across the road under the gate.
    const checkerTex = makeTextTexture('', { width: 512, height: 96, checker: true });
    const lineGeo = new THREE.PlaneGeometry(9.6, 1.7);
    lineGeo.rotateX(-Math.PI / 2);
    lineGeo.rotateY(Math.atan2(-nz, nx));
    const line = new THREE.Mesh(lineGeo, new THREE.MeshBasicMaterial({ map: checkerTex, polygonOffset: true, polygonOffsetFactor: -9, polygonOffsetUnits: -9 }));
    line.position.set(0, y + 0.145, 0);
    group.add(line);
    this.scene.add(group);
    this.startGate = group;
  }

  // ---------------------------------------------------------------- interstate barriers
  private isLimitedAccess(cls: string): boolean {
    return cls === 'motorway' || cls === 'motorway_link' || cls === 'trunk' || cls === 'trunk_link';
  }

  /** Barriers along route sections that use the interstate or a ramp: karts cannot leave that road. */
  private buildBarriers() {
    const posts: { x: number; y: number; z: number; yaw: number; len: number }[] = [];
    for (const leg of this.track.legs) {
      const raw = leg.points.map((p) => project(p.lat, p.lng));
      if (raw.length < 2) continue;
      const pts = densify(raw, 4);
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i];
        const len = Math.hypot(b.x - a.x, b.z - a.z);
        if (len < 0.2) continue;
        const mid = { x: (a.x + b.x) / 2, z: (a.z + b.z) / 2 };
        const tx = (b.x - a.x) / len, tz = (b.z - a.z) / len;
        let best: RoadSeg | null = null, bestD = 2.2 * 2.2;
        for (const seg of this.segsNear(mid.x, mid.z)) {
          if (!this.isLimitedAccess(this.data.roads[seg.roadIndex][2])) continue;
          const q = nearestOnSegment(mid.x, mid.z, seg.ax, seg.az, seg.bx, seg.bz);
          if (q.d2 >= bestD) continue;
          // The route must run along the highway or ramp, not just pass beside it.
          const sx = seg.bx - seg.ax, sz = seg.bz - seg.az, sl = Math.hypot(sx, sz) || 1;
          if (Math.abs((tx * sx + tz * sz) / sl) < 0.85) continue;
          bestD = q.d2; best = seg;
        }
        if (!best || best.hw < 1.5) continue;
        const nx = -tz, nz = tx;
        // Wall line sits just off the road edge so a kart on the road centerline never touches it.
        const wallHw = best.hw + 0.3;
        // Raised sections already have a concrete barrier on the deck edge.
        const deckOff = this.elevOffsetAt(mid.x, mid.z);
        const seg: BarrierSeg = { ax: a.x, az: a.z, bx: b.x, bz: b.z, nx, nz, hw: wallHw, off: deckOff };
        this.barriers.push(seg);
        const pad = wallHw + 1;
        const minX = Math.floor((Math.min(a.x, b.x) - pad) / this.barrierCell), maxX = Math.floor((Math.max(a.x, b.x) + pad) / this.barrierCell);
        const minZ = Math.floor((Math.min(a.z, b.z) - pad) / this.barrierCell), maxZ = Math.floor((Math.max(a.z, b.z) + pad) / this.barrierCell);
        for (let gx = minX; gx <= maxX; gx++) for (let gz = minZ; gz <= maxZ; gz++) {
          const key = `${gx},${gz}`;
          let arr = this.barrierGrid.get(key);
          if (!arr) { arr = []; this.barrierGrid.set(key, arr); }
          arr.push(seg);
        }
        if (deckOff < 0.22) {
          for (const side of [-1, 1]) {
            const ex = mid.x + nx * wallHw * side, ez = mid.z + nz * wallHw * side;
            posts.push({ x: ex, y: this.heightAt(ex, ez), z: ez, yaw: Math.atan2(tx, tz), len: len + 0.1 });
          }
        }
      }
    }
    if (!posts.length) return;
    const bodyGeo = new THREE.BoxGeometry(1, 1, 1); bodyGeo.translate(0, 0.5, 0);
    const capGeo = new THREE.BoxGeometry(1, 1, 1); capGeo.translate(0, 0.5, 0);
    const bodyMat = new THREE.MeshStandardMaterial({ color: 0xb9b5a8, roughness: 0.92 });
    const capMat = new THREE.MeshStandardMaterial({ color: 0xe0a92e, roughness: 0.7 });
    const bodies = new THREE.InstancedMesh(bodyGeo, bodyMat, posts.length);
    const caps = new THREE.InstancedMesh(capGeo, capMat, posts.length);
    const dummy = new THREE.Object3D();
    posts.forEach((p, i) => {
      dummy.position.set(p.x, p.y - 0.05, p.z); dummy.rotation.set(0, p.yaw, 0); dummy.scale.set(0.42, 0.86, p.len); dummy.updateMatrix();
      bodies.setMatrixAt(i, dummy.matrix);
      dummy.position.set(p.x, p.y + 0.81, p.z); dummy.scale.set(0.3, 0.12, p.len); dummy.updateMatrix();
      caps.setMatrixAt(i, dummy.matrix);
    });
    bodies.castShadow = true; bodies.receiveShadow = true;
    this.scene.add(bodies, caps);
  }

  /** Pushes a kart back inside the barrier walls on interstate and ramp sections. */
  resolveBarriers(x: number, z: number, radius: number, y?: number): BuildingHit {
    const gx = Math.floor(x / this.barrierCell), gz = Math.floor(z / this.barrierCell);
    const gy = y == null ? 0 : this.heightAt(x, z);
    let best: BuildingHit = { hit: false, nx: 0, nz: 0, depth: 0, name: '' };
    for (let ix = gx - 1; ix <= gx + 1; ix++) for (let iz = gz - 1; iz <= gz + 1; iz++) {
      const arr = this.barrierGrid.get(`${ix},${iz}`);
      if (!arr) continue;
      for (const s of arr) {
        // A deck wall does not stop a kart on the street below, and a ground wall does not stop a kart on the deck.
        if (y != null) {
          if (s.off > 0.6 && y < gy + s.off * 0.55) continue;
          if (s.off < 0.6 && y > gy + 1.5) continue;
        }
        const dx = s.bx - s.ax, dz = s.bz - s.az;
        const l2 = dx * dx + dz * dz;
        if (l2 < 1e-6) continue;
        const t = ((x - s.ax) * dx + (z - s.az) * dz) / l2;
        if (t < -0.05 || t > 1.05) continue;
        const u = clamp(t, 0, 1);
        const qx = s.ax + dx * u, qz = s.az + dz * u;
        const lat = (x - qx) * s.nx + (z - qz) * s.nz;
        const limit = s.hw - 0.2 - radius;
        // Only karts beside the wall are pushed. A kart far outside the wall line is left alone.
        if (limit < 0.2 || Math.abs(lat) <= limit || Math.abs(lat) > s.hw + 0.5) continue;
        const depth = Math.abs(lat) - limit;
        if (depth > best.depth) {
          const inward = lat > 0 ? -1 : 1;
          best = { hit: true, nx: s.nx * inward, nz: s.nz * inward, depth, name: 'Interstate barrier' };
        }
      }
    }
    return best;
  }

  setTargetPin(nextPin: number, lap: number, totalLaps: number) {
    const n = this.pinVisuals.length;
    for (let i = 0; i < n; i++) {
      const v = this.pinVisuals[i];
      const isTarget = i === nextPin;
      if (isTarget) {
        v.beamMat.color.setHex(0x4dff8b); v.beamMat.opacity = 0.24;
        v.ringMat.color.setHex(0x62ff9a); v.ringMat.opacity = 0.95;
        v.spriteMat.opacity = 1;
      } else {
        v.beamMat.color.setHex(0xa9c7b2); v.beamMat.opacity = 0.045;
        v.ringMat.color.setHex(0xa9c7b2); v.ringMat.opacity = 0.16;
        v.spriteMat.opacity = 0.5;
      }
      v.group.visible = true;
    }
    // Bright chevrons on the leg to the next pin, dim chevrons on legs still to come.
    // A leg whose pin has been touched this lap loses its chevrons so it cannot point back at the old pin.
    const nl = this.routeMats.length;
    const activeLeg = nl ? (nextPin - 1 + nl) % nl : -1;
    for (let i = 0; i < nl; i++) {
      const m = this.routeMats[i], mesh = this.routeMeshes[i];
      if (i === activeLeg) {
        m.color.setHex(0xffc93c); m.opacity = 0.95;
        if (mesh) mesh.visible = true;
      } else if (activeLeg >= 0 && i < activeLeg) {
        m.opacity = 0;
        if (mesh) mesh.visible = false;
      } else {
        m.color.setHex(0xffe2a0); m.opacity = 0.3;
        if (mesh) mesh.visible = true;
      }
    }
    void lap; void totalLaps;
  }

  animatePins(elapsed: number, nextPin: number) {
    const routeTex = this.routeMats[0]?.map;
    if (routeTex) routeTex.offset.y = -((elapsed * 1.7) % 1);
    const v = this.pinVisuals[nextPin];
    if (v) {
      const pulse = 0.5 + 0.5 * Math.sin(elapsed * 4.2);
      v.beamMat.opacity = 0.17 + pulse * 0.14;
      v.ring.rotation.z = elapsed * 0.35;
      v.sprite.position.y = v.baseY + 7.4 + Math.sin(elapsed * 2.3) * 0.35;
      v.ring.scale.setScalar(1 + pulse * 0.05);
    }
  }

  // ---------------------------------------------------------------- queries
  private segsNear(x: number, z: number): RoadSeg[] {
    const cx = Math.floor(x / this.segCell), cz = Math.floor(z / this.segCell);
    const seen = new Set<RoadSeg>();
    const out: RoadSeg[] = [];
    for (let ix = cx - 1; ix <= cx + 1; ix++) for (let iz = cz - 1; iz <= cz + 1; iz++) {
      const arr = this.segGrid.get(`${ix},${iz}`);
      if (!arr) continue;
      for (const s of arr) if (!seen.has(s)) { seen.add(s); out.push(s); }
    }
    return out;
  }

  surfaceAt(x: number, z: number, y?: number): SurfaceQuery {
    let best: RoadSeg | null = null, bestD = Infinity;
    const gy = y == null ? 0 : this.heightAt(x, z);
    for (const seg of this.segsNear(x, z)) {
      // A kart at ground level under a raised interstate stays on the street below it.
      if (y != null && seg.off > 0.6 && y < gy + seg.off * 0.55) continue;
      const q = nearestOnSegment(x, z, seg.ax, seg.az, seg.bx, seg.bz);
      const limit = seg.hw + 0.35;
      if (q.d2 <= limit * limit) {
        const norm = Math.sqrt(q.d2) / limit;
        if (norm < bestD) { bestD = norm; best = seg; }
      }
    }
    if (best) {
      const road = this.data.roads[best.roadIndex];
      const cond = this.roadConditions[best.roadIndex];
      const base = SURFACE_BASE[road[5]] || SURFACE_BASE.asphalt;
      let grip = base.grip, speedMul = base.speedMul, drag = base.drag;
      if (cond.discolor > 0.6 && road[5] === 'asphalt') { grip *= 0.9; speedMul *= 0.975; drag += 0.015; }
      if (cond.construction) { grip *= 0.92; speedMul *= 0.965; drag += 0.015; }
      const isTrack = road[2] === 'service' || road[2] === 'track';
      const label = road[2] === 'service' ? 'Pavement · Service lane' : base.label;
      return {
        surface: road[5], label, roadClass: road[2], roadName: road[1] || CLASS_LABEL[road[2]] || 'Road',
        roadIndex: best.roadIndex, grip, speedMul, drag, discolor: cond.discolor, potholeRate: cond.potholeRate,
        construction: cond.construction, onRoad: true, onPavement: road[5] === 'asphalt' || road[5] === 'concrete',
      };
    }
    for (const pk of this.parkingPolys) {
      if (x >= pk.minX && x <= pk.maxX && z >= pk.minZ && z <= pk.maxZ && pointInPolygon(x, z, pk.poly)) {
        return {
          surface: 'parking', label: PARKING_BASE.label, roadClass: 'parking', roadName: 'Parking lot', roadIndex: -1,
          grip: PARKING_BASE.grip, speedMul: PARKING_BASE.speedMul, drag: PARKING_BASE.drag,
          discolor: 0.25, potholeRate: 0.1, construction: false, onRoad: false, onPavement: true,
        };
      }
    }
    const g = SURFACE_BASE.grass;
    return {
      surface: 'grass', label: g.label, roadClass: 'grass', roadName: 'Off-road', roadIndex: -1,
      grip: g.grip, speedMul: g.speedMul, drag: g.drag, discolor: 0, potholeRate: 0, construction: false, onRoad: false, onPavement: false,
    };
  }

  potholeAt(x: number, z: number): Pothole | null {
    const cx = Math.floor(x / this.potholeCell), cz = Math.floor(z / this.potholeCell);
    for (let ix = cx - 1; ix <= cx + 1; ix++) for (let iz = cz - 1; iz <= cz + 1; iz++) {
      const arr = this.potholeGrid.get(`${ix},${iz}`);
      if (!arr) continue;
      for (const p of arr) if ((p.x - x) ** 2 + (p.z - z) ** 2 <= (p.r * 0.95) ** 2) return p;
    }
    return null;
  }

  /** Nearest point on the standard route, used to place the green minimap trail and reset the kart. */
  nearestOnLeg(legIndex: number, x: number, z: number): { x: number; z: number; index: number; dist: number } {
    const pts = this.track.legs[Math.max(0, Math.min(this.track.legs.length - 1, legIndex))].points;
    let best = { x: 0, z: 0, index: 0, dist: Infinity };
    let prev = project(pts[0].lat, pts[0].lng);
    for (let i = 1; i < pts.length; i++) {
      const cur = project(pts[i].lat, pts[i].lng);
      const q = nearestOnSegment(x, z, prev.x, prev.z, cur.x, cur.z);
      if (q.d2 < best.dist) best = { x: q.x, z: q.z, index: i, dist: q.d2 };
      prev = cur;
    }
    best.dist = Math.sqrt(best.dist);
    return best;
  }

  getRoadName(ri: number): string {
    if (ri < 0) return 'Parking lot';
    const r = this.data.roads[ri];
    return r[1] || CLASS_LABEL[r[2]] || 'Road';
  }

  get roadCount(): number { return this.data.roads.length; }
  get potholeCount(): number { return this.potholes.length; }
  get solidPropCount(): number { return this.solidCount; }
  get parkedCarCount(): number { return this.carCount; }
  get humpCount(): number { return this.humps.length; }
  get realTreeCount(): number { return this.realTrees.length; }
  get realLampCount(): number { return this.realLamps.length; }
  get corridorFlags(): Uint8Array { return this.corridor; }

  setPinVisible(i: number, visible: boolean) {
    if (this.pinVisuals[i]) this.pinVisuals[i].group.visible = visible;
  }
}

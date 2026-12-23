import type { LL, LngLat } from '../types';

export const ORIGIN = { lat: 27.9915, lon: -82.382 };
export const LAT_M = 111320;
export const LON_M = 111320 * Math.cos((ORIGIN.lat * Math.PI) / 180);

export interface Vec2 { x: number; z: number; }

/** Local metres. x grows to the west, z = north. In the 3D view facing north, east is on the right,
 *  so real tracks run the same compass direction in the editor, the minimap and on the road. */
export function project(lat: number, lng: number): Vec2 {
  return { x: (ORIGIN.lon - lng) * LON_M, z: (lat - ORIGIN.lat) * LAT_M };
}

export function unproject(x: number, z: number): LL {
  return { lat: ORIGIN.lat + z / LAT_M, lng: ORIGIN.lon - x / LON_M };
}

export function projectLL(p: LL | LngLat): Vec2 {
  const lat = Array.isArray(p) ? p[1] : p.lat;
  const lng = Array.isArray(p) ? p[0] : p.lng;
  return project(lat, lng);
}

/** Input arrays are [lng, lat]. */
export function projectLngLat(p: LngLat): Vec2 {
  return { x: (ORIGIN.lon - p[0]) * LON_M, z: (p[1] - ORIGIN.lat) * LAT_M };
}

export function lngLatToLL(p: LngLat): LL { return { lat: p[1], lng: p[0] }; }
export function llToLngLat(p: LL): LngLat { return [p.lng, p.lat]; }

export function dist(a: LL, b: LL): number {
  return Math.hypot((a.lng - b.lng) * LON_M, (a.lat - b.lat) * LAT_M);
}

export function distLngLat(a: LngLat, b: LngLat): number {
  return Math.hypot((b[0] - a[0]) * LON_M, (b[1] - a[1]) * LAT_M);
}

export function polylineDistance(points: LL[]): number {
  let d = 0;
  for (let i = 1; i < points.length; i++) d += dist(points[i - 1], points[i]);
  return d;
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function lerp(a: number, b: number, t: number): number { return a + (b - a) * t; }
export function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Shortest signed angle from a to b, in radians. */
export function angleDelta(a: number, b: number): number {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

export function angleLerp(a: number, b: number, t: number): number {
  return a + angleDelta(a, b) * clamp(t, 0, 1);
}

export function formatTime(seconds: number | undefined | null, showMs = true): string {
  if (seconds == null || !Number.isFinite(seconds)) return '--:--';
  const totalMs = Math.max(0, Math.round(seconds * 1000));
  const m = Math.floor(totalMs / 60000);
  const s = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  if (showMs) return `${m}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function ordinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

export function formatDistance(m: number): string {
  if (m >= 1000) return `${(m / 1000).toFixed(2)} km`;
  return `${Math.round(m)} m`;
}

/** Nearest point on a 2D segment, with parametric t and distance. */
export function nearestOnSegment(px: number, pz: number, ax: number, az: number, bx: number, bz: number) {
  const dx = bx - ax, dz = bz - az;
  const l2 = dx * dx + dz * dz;
  let t = l2 > 1e-9 ? ((px - ax) * dx + (pz - az) * dz) / l2 : 0;
  t = clamp(t, 0, 1);
  const x = ax + dx * t, z = az + dz * t;
  return { x, z, t, d2: (px - x) * (px - x) + (pz - z) * (pz - z) };
}

export function pointInPolygon(px: number, pz: number, poly: Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, zi = poly[i].z, xj = poly[j].x, zj = poly[j].z;
    if ((zi > pz) !== (zj > pz) && px < ((xj - xi) * (pz - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

export function polygonArea(poly: Vec2[]): number {
  let a = 0;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i], q = poly[(i + 1) % poly.length];
    a += p.x * q.z - q.x * p.z;
  }
  return Math.abs(a) / 2;
}

export function polygonCentroid(poly: Vec2[]): Vec2 {
  let x = 0, z = 0;
  for (const p of poly) { x += p.x; z += p.z; }
  return { x: x / poly.length, z: z / poly.length };
}

export function seededRandom(seed: number): () => number {
  let s = (seed >>> 0) || 1;
  return () => {
    s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

export function hashString(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

export function uid(prefix = 't'): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

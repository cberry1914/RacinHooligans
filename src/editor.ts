import type { AreaTuple, LL, MapData, Pin, RoadTuple, RouteLeg, Track } from './types';
import { RoadGraph } from './map/graph';
import {
  ORIGIN, clamp, dist, formatDistance, formatTime, project, projectLngLat, polygonArea, polygonCentroid, unproject,
  type Vec2,
} from './map/geo';
import { GOOGLE_MAP_STYLE, googleMapsAuthFailed, googleMapsKey, onGoogleAuthFailure } from './map/google';
import { analyzeReality } from './map/reality';
import { audio } from './game/audio';

export interface EditorCallbacks {
  googleReady: boolean;
  googleReason: string;
  onSave(track: Track): void;
  onCancel(): void;
}

interface MapBackend {
  init(onPick: (lat: number, lng: number) => void): void;
  update(pins: Pin[], legs: RouteLeg[], photos?: (PinPhoto | null)[]): void;
  zoomBy(factor: number): void;
  fit(): void;
  destroy(): void;
}

interface BBox2 { x0: number; x1: number; z0: number; z1: number; }

/** Longest allowed road distance between two pins placed one after the other. */
const MAX_PIN_GAP = 500;
/** Size of the Street View picture that sits on each pin in the map (640x640 is the API maximum). */
const SV_PHOTO_W = 320;
const SV_PHOTO_H = 200;

interface PinPhoto {
  url: string;
  state: 'loading' | 'ready' | 'error';
}

interface SvPhoto {
  img: HTMLImageElement;
  state: 'loading' | 'ready' | 'error';
  subs: Set<() => void>;
}

/** One Street View picture per URL. The browser loads each pin picture once per session. */
const svPhotoCache = new Map<string, SvPhoto>();

function getSvPhoto(url: string): SvPhoto {
  const hit = svPhotoCache.get(url);
  if (hit) return hit;
  const img = new Image();
  const entry: SvPhoto = { img, state: 'loading', subs: new Set() };
  const done = (state: 'ready' | 'error') => {
    entry.state = state;
    const subs = [...entry.subs];
    entry.subs.clear();
    subs.forEach((cb) => { try { cb(); } catch { /* ignore */ } });
  };
  img.onload = () => done('ready');
  img.onerror = () => done('error');
  svPhotoCache.set(url, entry);
  img.src = url;
  return entry;
}

/** Compass bearing in degrees (0 = north) from one point to another. */
function bearingDeg(from: LL, to: LL): number {
  const p1 = (from.lat * Math.PI) / 180, p2 = (to.lat * Math.PI) / 180;
  const dl = ((to.lng - from.lng) * Math.PI) / 180;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/** Heading of travel along a leg, taken about 18 m past its first point. */
function legHeading(leg: RouteLeg | undefined): number | null {
  if (!leg || leg.points.length < 2) return null;
  const a = leg.points[0];
  let acc = 0;
  let target = leg.points[leg.points.length - 1];
  for (let k = 1; k < leg.points.length; k++) {
    acc += dist(leg.points[k - 1], leg.points[k]);
    if (acc >= 18 || k === leg.points.length - 1) { target = leg.points[k]; break; }
  }
  if (Math.abs(target.lat - a.lat) + Math.abs(target.lng - a.lng) < 1e-7) return null;
  return bearingDeg(a, target);
}

/** Google Street View Static API picture URL for a pin, looking along the route. */
function streetViewPhotoUrl(pin: LL, heading: number): string | null {
  const key = googleMapsKey();
  if (!key) return null;
  const params = new URLSearchParams({
    size: `${SV_PHOTO_W}x${SV_PHOTO_H}`,
    location: `${pin.lat.toFixed(6)},${pin.lng.toFixed(6)}`,
    heading: String(Math.round(heading)),
    pitch: '0',
    fov: '75',
    source: 'outdoor',
    return_error_code: 'true',
    key,
  });
  return `https://maps.googleapis.com/maps/api/streetview?${params.toString()}`;
}

const AREA_FILL: Record<string, string> = {
  water: '#153b4d', parking: '#232e2c', event: '#193829', park: '#173223', recreation: '#193728', wood: '#12251a',
  cemetery: '#172c21', commercial: '#242d2a', industrial: '#222b28', residential: '#12211a',
};

function inBBox(x: number, z: number, b: BBox2, m = 0): boolean {
  return x >= b.x0 - m && x <= b.x1 + m && z >= b.z0 - m && z <= b.z1 + m;
}

function bboxOf(pts: Vec2[]): BBox2 {
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const p of pts) { if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x; if (p.z < z0) z0 = p.z; if (p.z > z1) z1 = p.z; }
  return { x0, x1, z0, z1 };
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

/* ------------------------------------------------------------------ offline canvas map */

class CanvasMapBackend implements MapBackend {
  private container: HTMLElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private data: MapData;
  private graph: RoadGraph;
  private cbs: EditorCallbacks;
  private onPick: (lat: number, lng: number) => void = () => {};
  private w = 800; private h = 600; private dpr = 1;
  private view = { cx: 0, cz: 0, scale: 0.2 };
  private target: { cx: number; cz: number; scale: number } | null = null;
  private animStart = 0;
  private animFrom = { cx: 0, cz: 0, scale: 0.2 };
  private raf = 0;
  private ro: ResizeObserver | null = null;
  private pins: Pin[] = [];
  private legs: RouteLeg[][] = [];
  private legWorld: Vec2[][] = [];
  private pinWorld: Vec2[] = [];
  private photos: (PinPhoto | null)[] = [];
  private zone: BBox2;
  private zoneW: number;
  private zoneH: number;

  private areas: { poly: Vec2[]; bbox: BBox2; kind: string }[] = [];
  private waterways: { pts: Vec2[]; width: number; name: string }[] = [];
  private buildings: { poly: Vec2[]; bbox: BBox2; area: number }[] = [];
  private roads: { cls: string; pts: Vec2[]; bbox: BBox2; width: number; name: string; label: { x: number; z: number; angle: number } | null; major: boolean; service: boolean }[] = [];
  private landmarks: { x: number; z: number; text: string; rank: number }[] = [];

  private down = false;
  private dragging = false;
  private downX = 0; private downY = 0; private lastX = 0; private lastY = 0; private downId = -1;
  private hoverX = 0; private hoverY = 0; private hoverActive = false;
  private hoverSnap: Pin | null = null;
  private hoverStatus = 'none';

  constructor(container: HTMLElement, data: MapData, graph: RoadGraph, cbs: EditorCallbacks) {
    this.container = container; this.data = data; this.graph = graph; this.cbs = cbs;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'editor-canvas';
    this.container.appendChild(this.canvas);
    this.ctx = this.canvas.getContext('2d')!;

    // Zone rectangle.
    const b = data.meta.bbox;
    const nw = project(b.north, b.west), se = project(b.south, b.east);
    this.zone = { x0: Math.min(nw.x, se.x), x1: Math.max(nw.x, se.x), z0: Math.min(se.z, nw.z), z1: Math.max(se.z, nw.z) };
    this.zoneW = this.zone.x1 - this.zone.x0; this.zoneH = this.zone.z1 - this.zone.z0;

    // Static geometry caches.
    for (const a of data.areas) {
      const kind = a[2];
      if (a[3].length < 3) continue;
      const poly = a[3].map((p) => projectLngLat(p));
      this.areas.push({ poly, bbox: bboxOf(poly), kind });
    }
    for (const w of data.waterways || []) {
      if (w[2].length < 2) continue;
      this.waterways.push({ pts: w[2].map((p) => projectLngLat(p)), width: w[1], name: w[0] });
    }
    for (const bl of data.buildings) {
      const poly = bl[5].map((p) => projectLngLat(p));
      const bb = bboxOf(poly);
      const area = (bb.x1 - bb.x0) * (bb.z1 - bb.z0);
      this.buildings.push({ poly, bbox: bb, area });
    }
    for (const r of data.roads) {
      const pts = r[10].map((p) => projectLngLat(p));
      if (pts.length < 2) continue;
      const bb = bboxOf(pts);
      const major = /^(motorway|trunk|primary|secondary|tertiary)/.test(r[2]);
      const service = r[2] === 'service';
      let length = 0;
      for (let i = 1; i < pts.length; i++) length += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
      let label: { x: number; z: number; angle: number } | null = null;
      if (r[1] && length > 90) {
        // Midpoint by length.
        let acc = 0, half = length / 2, mx = pts[0].x, mz = pts[0].z, ang = 0;
        for (let i = 1; i < pts.length; i++) {
          const d = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
          if (acc + d >= half) {
            const t = (half - acc) / Math.max(0.01, d);
            mx = pts[i - 1].x + (pts[i].x - pts[i - 1].x) * t;
            mz = pts[i - 1].z + (pts[i].z - pts[i - 1].z) * t;
            ang = Math.atan2(-(pts[i].z - pts[i - 1].z), -(pts[i].x - pts[i - 1].x));
            if (ang > Math.PI / 2) ang -= Math.PI; else if (ang < -Math.PI / 2) ang += Math.PI;
            break;
          }
          acc += d;
        }
        label = { x: mx, z: mz, angle: ang };
      }
      this.roads.push({ cls: r[2], pts, bbox: bb, width: r[3], name: r[1], label, major, service });
    }
    // Landmark labels from named areas and significant named buildings.
    const lms: { x: number; z: number; text: string; rank: number }[] = [];
    const seen = new Set<string>();
    for (const a of data.areas) {
      if (!a[1]) continue;
      const key = a[1].toLowerCase(); if (seen.has(key)) continue; seen.add(key);
      const poly = a[3].map((p) => projectLngLat(p));
      const c = polygonCentroid(poly);
      lms.push({ x: c.x, z: c.z, text: a[1].toUpperCase(), rank: a[2] === 'event' ? 100000 + polygonArea(poly) : polygonArea(poly) });
    }
    const blds = data.buildings.filter((bl) => bl[1] && bl[1].length > 5).sort((a, b) => b[4] - a[4]).slice(0, 26);
    for (const bl of blds) {
      const poly = bl[5].map((p) => projectLngLat(p));
      const c = polygonCentroid(poly);
      lms.push({ x: c.x, z: c.z, text: bl[1].toUpperCase().replace(' - TAMPA', ''), rank: bl[4] * polygonArea(poly) });
    }
    lms.sort((a, b) => b.rank - a.rank);
    this.landmarks = lms.slice(0, 16);

    this.bind();
    this.resize();
    this.fitZone(false);
    this.ro = new ResizeObserver(() => { this.resize(); this.schedule(); });
    this.ro.observe(this.container);
  }

  init(onPick: (lat: number, lng: number) => void): void { this.onPick = onPick; }

  update(pins: Pin[], legs: RouteLeg[], photos: (PinPhoto | null)[] = []): void {
    this.pins = pins.map((p) => ({ ...p }));
    this.pinWorld = pins.map((p) => project(p.lat, p.lng));
    this.photos = photos;
    this.legs = [];
    this.legWorld = [];
    for (let i = 0; i < pins.length; i++) {
      const leg = legs[i];
      if (!leg) continue;
      this.legWorld[i] = leg.points.map((p) => project(p.lat, p.lng));
    }
    this.legs.length = pins.length;
    this.schedule();
  }

  zoomBy(factor: number): void {
    const s = clamp(this.view.scale * factor, 0.2, 7);
    this.animateTo(this.view.cx, this.view.cz, s);
  }

  fit(): void {
    if (!this.pins.length) { this.fitZone(true); return; }
    if (this.pins.length === 1) {
      const p = this.pinWorld[0];
      this.animateTo(p.x, p.z, 0.95); return;
    }
    let bb: BBox2 | null = null;
    for (const leg of this.legWorld) {
      if (!leg || !leg.length) continue;
      const b = bboxOf(leg);
      bb = bb ? { x0: Math.min(bb.x0, b.x0), x1: Math.max(bb.x1, b.x1), z0: Math.min(bb.z0, b.z0), z1: Math.max(bb.z1, b.z1) } : b;
    }
    if (!bb) {
      bb = bboxOf(this.pinWorld);
    }
    const pad = 130;
    const w = bb.x1 - bb.x0 + pad * 2, h = bb.z1 - bb.z0 + pad * 2;
    const scale = clamp(Math.min(this.w / w, this.h / h), 0.22, 6);
    this.animateTo((bb.x0 + bb.x1) / 2, (bb.z0 + bb.z1) / 2, scale);
  }

  destroy(): void {
    cancelAnimationFrame(this.raf);
    this.ro?.disconnect();
    this.unbind();
    this.container.innerHTML = '';
  }

  // ----- view helpers
  private fitZone(animate: boolean) {
    const pad = 70;
    const scale = Math.min(this.w / (this.zoneW + pad * 2), this.h / (this.zoneH + pad * 2));
    const cx = (this.zone.x0 + this.zone.x1) / 2, cz = (this.zone.z0 + this.zone.z1) / 2;
    if (animate) this.animateTo(cx, cz, scale); else { this.view = { cx, cz, scale }; this.target = null; this.schedule(); }
  }

  private animateTo(cx: number, cz: number, scale: number) {
    this.animFrom = { ...this.view };
    this.target = { cx, cz, scale };
    this.animStart = performance.now();
    this.schedule();
  }

  private tick = (now: number) => {
    this.raf = 0;
    if (this.target) {
      const t = clamp((now - this.animStart) / 360, 0, 1);
      const e = 1 - Math.pow(1 - t, 3);
      this.view.cx = this.animFrom.cx + (this.target.cx - this.animFrom.cx) * e;
      this.view.cz = this.animFrom.cz + (this.target.cz - this.animFrom.cz) * e;
      this.view.scale = this.animFrom.scale * Math.pow(this.target.scale / this.animFrom.scale, e);
      this.clampView();
      if (t >= 1) this.target = null;
    }
    this.draw();
    if (this.target) this.raf = requestAnimationFrame(this.tick);
  };

  private schedule() {
    if (!this.raf) this.raf = requestAnimationFrame(this.tick);
  }

  private clampView() {
    const marginX = 500, marginZ = 400;
    this.view.cx = clamp(this.view.cx, this.zone.x0 - marginX, this.zone.x1 + marginX);
    this.view.cz = clamp(this.view.cz, this.zone.z0 - marginZ, this.zone.z1 + marginZ);
    this.view.scale = clamp(this.view.scale, 0.2, 7);
  }

  // World x grows to the west, so the map flips x to keep east on the right (north up).
  private sx(x: number) { return -(x - this.view.cx) * this.view.scale + this.w / 2; }
  private sy(z: number) { return -(z - this.view.cz) * this.view.scale + this.h / 2; }
  private screenToWorld(px: number, py: number): Vec2 {
    return { x: this.view.cx - (px - this.w / 2) / this.view.scale, z: this.view.cz - (py - this.h / 2) / this.view.scale };
  }

  private resize() {
    const rect = this.container.getBoundingClientRect();
    this.w = Math.max(320, Math.round(rect.width)); this.h = Math.max(260, Math.round(rect.height));
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.width = Math.round(this.w * this.dpr); this.canvas.height = Math.round(this.h * this.dpr);
    this.schedule();
  }

  // ----- events
  private onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    this.target = null;
    this.down = true; this.dragging = false; this.downId = e.pointerId;
    this.downX = this.lastX = e.clientX; this.downY = this.lastY = e.clientY;
    try { this.canvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  };
  private onPointerMove = (e: PointerEvent) => {
    const rect = this.canvas.getBoundingClientRect();
    this.hoverX = e.clientX - rect.left; this.hoverY = e.clientY - rect.top; this.hoverActive = true;
    if (this.down) {
      const dx = e.clientX - this.lastX, dy = e.clientY - this.lastY;
      if (!this.dragging && Math.hypot(e.clientX - this.downX, e.clientY - this.downY) > 4) this.dragging = true;
      if (this.dragging) {
        this.view.cx -= dx / this.view.scale; this.view.cz += dy / this.view.scale;
        this.clampView(); this.canvas.style.cursor = 'grabbing';
      }
      this.lastX = e.clientX; this.lastY = e.clientY;
      this.hoverSnap = null;
    } else {
      this.updateHoverSnap();
    }
    this.schedule();
  };
  private onPointerUp = (e: PointerEvent) => {
    if (!this.down || e.pointerId !== this.downId) return;
    this.down = false;
    try { this.canvas.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    this.canvas.style.cursor = 'crosshair';
    if (!this.dragging) {
      const rect = this.canvas.getBoundingClientRect();
      const wx = rect.left + (e.clientX - rect.left), wy = rect.top + (e.clientY - rect.top);
      void wx; void wy;
      const world = this.screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
      const ll = unproject(world.x, world.z);
      this.onPick(ll.lat, ll.lng);
    }
    this.dragging = false;
  };
  private onPointerLeave = () => { this.hoverActive = false; this.hoverSnap = null; this.schedule(); };
  private onWheel = (e: WheelEvent) => {
    e.preventDefault();
    this.target = null;
    const rect = this.canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left, my = e.clientY - rect.top;
    const before = this.screenToWorld(mx, my);
    const factor = Math.exp(-e.deltaY * 0.00125);
    this.view.scale = clamp(this.view.scale * factor, 0.2, 7);
    // Keep the world point under the cursor fixed.
    this.view.cx = before.x + (mx - this.w / 2) / this.view.scale;
    this.view.cz = before.z + (my - this.h / 2) / this.view.scale;
    this.clampView();
    if (this.hoverActive) this.updateHoverSnap();
    this.schedule();
  };

  private updateHoverSnap() {
    if (!this.hoverActive) return;
    const world = this.screenToWorld(this.hoverX, this.hoverY);
    const ll = unproject(world.x, world.z);
    if (!this.graph.inZone(ll.lat, ll.lng)) { this.hoverSnap = null; this.hoverStatus = 'outside'; return; }
    const snap = this.graph.snap(ll.lat, ll.lng, 90);
    if (!snap) { this.hoverSnap = null; this.hoverStatus = 'far'; return; }
    this.hoverSnap = snap.pin; this.hoverStatus = 'ok';
  }

  private bind() {
    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    this.canvas.addEventListener('pointermove', this.onPointerMove);
    this.canvas.addEventListener('pointerup', this.onPointerUp);
    this.canvas.addEventListener('pointercancel', this.onPointerUp);
    this.canvas.addEventListener('pointerleave', this.onPointerLeave);
    this.canvas.addEventListener('wheel', this.onWheel, { passive: false });
  }
  private unbind() {
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    this.canvas.removeEventListener('pointermove', this.onPointerMove);
    this.canvas.removeEventListener('pointerup', this.onPointerUp);
    this.canvas.removeEventListener('pointercancel', this.onPointerUp);
    this.canvas.removeEventListener('pointerleave', this.onPointerLeave);
    this.canvas.removeEventListener('wheel', this.onWheel);
  }

  // ----- rendering
  private draw() {
    const ctx = this.ctx, w = this.w, h = this.h, scale = this.view.scale;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = '#0b1410'; ctx.fillRect(0, 0, w, h);
    // Subtle map grid every 300 m.
    const gx0 = Math.floor((this.view.cx - w / 2 / scale) / 300) * 300, gx1 = this.view.cx + w / 2 / scale;
    const gz0 = Math.floor((this.view.cz - h / 2 / scale) / 300) * 300, gz1 = this.view.cz + h / 2 / scale;
    ctx.lineWidth = 1; ctx.strokeStyle = 'rgba(160,190,170,0.05)';
    ctx.beginPath();
    for (let x = gx0; x <= gx1; x += 300) { const sx = Math.round(this.sx(x)) + 0.5; ctx.moveTo(sx, 0); ctx.lineTo(sx, h); }
    for (let z = gz0; z <= gz1; z += 300) { const sy = Math.round(this.sy(z)) + 0.5; ctx.moveTo(0, sy); ctx.lineTo(w, sy); }
    ctx.stroke();
    const xMin = this.view.cx - w / 2 / scale - 20, xMax = this.view.cx + w / 2 / scale + 20;
    const zMin = this.view.cz - h / 2 / scale - 20, zMax = this.view.cz + h / 2 / scale + 20;

    const fillPoly = (poly: Vec2[]) => {
      ctx.beginPath();
      for (let i = 0; i < poly.length; i++) {
        const p = poly[i];
        if (i === 0) ctx.moveTo(this.sx(p.x), this.sy(p.z)); else ctx.lineTo(this.sx(p.x), this.sy(p.z));
      }
      ctx.closePath();
    };
    const pathOf = (pts: Vec2[]) => {
      ctx.beginPath();
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        if (i === 0) ctx.moveTo(this.sx(p.x), this.sy(p.z)); else ctx.lineTo(this.sx(p.x), this.sy(p.z));
      }
    };

    // Land use areas.
    for (const a of this.areas) {
      const b = a.bbox;
      if (b.x1 < xMin || b.x0 > xMax || b.z1 < zMin || b.z0 > zMax) continue;
      const color = AREA_FILL[a.kind]; if (!color) continue;
      ctx.fillStyle = color; fillPoly(a.poly); ctx.fill();
    }
    // Real canals and rivers.
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    for (const w of this.waterways) {
      pathOf(w.pts);
      ctx.strokeStyle = AREA_FILL.water;
      ctx.lineWidth = Math.max(2, w.width * scale);
      ctx.stroke();
    }
    // Buildings.
    ctx.fillStyle = '#27342e'; ctx.strokeStyle = 'rgba(210,228,217,0.09)'; ctx.lineWidth = 0.7;
    ctx.beginPath();
    for (const b of this.buildings) {
      const bb = b.bbox;
      if (bb.x1 < xMin || bb.x0 > xMax || bb.z1 < zMin || bb.z0 > zMax) continue;
      const p = b.poly;
      ctx.moveTo(this.sx(p[0].x), this.sy(p[0].z));
      for (let i = 1; i < p.length; i++) ctx.lineTo(this.sx(p[i].x), this.sy(p[i].z));
      ctx.closePath();
    }
    ctx.fill();
    if (scale > 0.75) ctx.stroke();

    // Roads: minor first, arterials last.
    const drawRoad = (r: (typeof this.roads)[number]) => {
      pathOf(r.pts);
      let casing: string, fill: string, weight: number;
      const realW = clamp(r.width * scale, r.major ? 1.5 : 1.0, 28);
      if (r.cls.startsWith('motorway') || r.cls.startsWith('trunk')) { fill = '#c7aa6e'; casing = '#241f15'; weight = Math.max(2.3, realW); }
      else if (r.cls.startsWith('primary')) { fill = '#bdc8bc'; casing = '#1a201b'; weight = Math.max(1.9, realW); }
      else if (r.cls.startsWith('secondary') || r.cls.startsWith('tertiary')) { fill = '#9aa99f'; casing = '#151e18'; weight = Math.max(1.5, realW); }
      else if (r.cls === 'residential' || r.cls === 'unclassified' || r.cls === 'living_street' || r.cls === 'road') { fill = '#6e8077'; casing = '#101a14'; weight = Math.max(1.05, realW); }
      else { fill = '#44574e'; casing = '#0d1611'; weight = Math.max(0.8, realW * 0.8); }
      ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      ctx.strokeStyle = casing; ctx.lineWidth = weight + Math.max(1.1, weight * 0.24); ctx.stroke();
      ctx.strokeStyle = fill; ctx.lineWidth = weight; ctx.stroke();
    };
    for (const r of this.roads) {
      if (r.service && scale < 0.45) continue;
      if (r.major) continue;
      const b = r.bbox; if (b.x1 < xMin || b.x0 > xMax || b.z1 < zMin || b.z0 > zMax) continue;
      drawRoad(r);
    }
    for (const r of this.roads) {
      if (!r.major) continue;
      const b = r.bbox; if (b.x1 < xMin || b.x0 > xMax || b.z1 < zMin || b.z0 > zMax) continue;
      drawRoad(r);
    }

    // Road name labels (one per road name per area, so shared street names do not stack up).
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    const labelSpots = new Map<string, { x: number; y: number }[]>();
    for (const r of this.roads) {
      if (!r.label || !r.name) continue;
      const minScale = r.major ? 0.24 : r.cls === 'residential' || r.cls === 'unclassified' || r.cls === 'tertiary' ? 0.62 : 99;
      if (scale < minScale) continue;
      const l = r.label;
      const px = this.sx(l.x), py = this.sy(l.z);
      if (px < -100 || px > w + 100 || py < -40 || py > h + 40) continue;
      const name = r.name.replace(/^(East|West|North|South) /, (m) => m[0]);
      const placeKey = `${r.major ? 'M' : 'm'}:${name}`;
      const spots = labelSpots.get(placeKey) || [];
      if (spots.length >= (r.major ? 3 : 1)) continue;
      if (spots.some((s) => Math.hypot(s.x - px, s.y - py) < (r.major ? 210 : 120))) continue;
      spots.push({ x: px, y: py }); labelSpots.set(placeKey, spots);
      ctx.save(); ctx.translate(px, py); ctx.rotate(l.angle);
      ctx.font = `${r.major ? 700 : 600} ${r.major ? 11 : 9.5}px Inter, Arial, sans-serif`;
      ctx.strokeStyle = 'rgba(8,14,11,0.9)'; ctx.lineWidth = 3.2; ctx.strokeText(name, 0, 0);
      ctx.fillStyle = r.major ? 'rgba(233,240,232,0.9)' : 'rgba(202,216,205,0.74)'; ctx.fillText(name, 0, 0);
      ctx.restore();
    }

    // Landmark labels.
    if (scale > 0.42) {
      ctx.font = '700 10px Inter, Arial, sans-serif';
      for (const lm of this.landmarks) {
        const px = this.sx(lm.x), py = this.sy(lm.z);
        if (px < 10 || px > w - 10 || py < 10 || py > h - 10) continue;
        if (lm.text.length > 26 && scale < 0.8) continue;
        ctx.strokeStyle = 'rgba(8,14,11,0.88)'; ctx.lineWidth = 3; ctx.strokeText(lm.text, px, py);
        ctx.fillStyle = 'rgba(205,224,211,0.72)'; ctx.fillText(lm.text, px, py);
      }
    }

    // 33610 boundary.
    const zx0 = this.sx(this.zone.x0), zx1 = this.sx(this.zone.x1), zy0 = this.sy(this.zone.z1), zy1 = this.sy(this.zone.z0);
    ctx.save();
    ctx.fillStyle = 'rgba(77,242,138,0.035)'; ctx.fillRect(zx0, zy0, zx1 - zx0, zy1 - zy0);
    ctx.setLineDash([8, 6]); ctx.lineWidth = 1.6; ctx.strokeStyle = 'rgba(77,242,138,0.72)';
    ctx.shadowColor = 'rgba(77,242,138,0.55)'; ctx.shadowBlur = 8;
    ctx.strokeRect(zx0, zy0, zx1 - zx0, zy1 - zy0);
    ctx.restore();
    ctx.font = '800 10px Inter, Arial, sans-serif'; ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(126,245,174,0.8)';
    if (zy0 > 18) ctx.fillText('33610 DEMO ZONE', Math.max(8, zx0 + 6), Math.max(16, zy0 - 8));

    // Standard route legs.
    const line = (pts: Vec2[], color: string, width: number, glow: number, dash: number[] = []) => {
      if (!pts.length) return;
      ctx.save();
      ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      pathOf(pts);
      ctx.strokeStyle = 'rgba(7,12,9,0.85)'; ctx.lineWidth = width + 3.4; ctx.setLineDash(dash); ctx.stroke();
      pathOf(pts);
      ctx.setLineDash(dash); ctx.strokeStyle = color; ctx.lineWidth = width;
      ctx.shadowColor = color; ctx.shadowBlur = glow; ctx.stroke();
      ctx.restore();
    };
    const n = this.legWorld.length;
    for (let i = 0; i < n; i++) {
      const pts = this.legWorld[i];
      if (!pts || pts.length < 2) continue;
      const closing = i === n - 1 && n > 2;
      line(pts, closing ? '#43dccf' : '#f2c14e', closing ? 2.6 : 3.2, 8, closing ? [8, 7] : []);
    }
    // Direction chevrons on legs.
    for (let i = 0; i < n; i++) {
      const pts = this.legWorld[i];
      if (!pts || pts.length < 2) continue;
      const closing = i === n - 1 && n > 2;
      const col = closing ? '#43dccf' : '#f2c14e';
      let remaining = i === 0 ? 30 : 18;
      for (let k = 1; k < pts.length && remaining > 0; k++) {
        const a = pts[k - 1], b = pts[k];
        const d = Math.hypot(b.x - a.x, b.z - a.z);
        if (d >= remaining) {
          const t = remaining / d;
          const mx = a.x + (b.x - a.x) * t, mz = a.z + (b.z - a.z) * t;
          const ang = Math.atan2(-(b.z - a.z), -(b.x - a.x));
          if (this.sx(mx) > 20 && this.sx(mx) < w - 20 && this.sy(mz) > 20 && this.sy(mz) < h - 20) {
            ctx.save(); ctx.translate(this.sx(mx), this.sy(mz)); ctx.rotate(ang);
            ctx.fillStyle = col; ctx.strokeStyle = 'rgba(9,15,11,0.85)'; ctx.lineWidth = 1.5;
            ctx.beginPath(); ctx.moveTo(7, 0); ctx.lineTo(-5, -5); ctx.lineTo(-2, 0); ctx.lineTo(-5, 5); ctx.closePath(); ctx.fill(); ctx.stroke();
            ctx.restore();
          }
          remaining = 0;
        } else remaining -= d;
      }
    }

    // Street View pictures on each pin, drawn on top of the route.
    if (scale >= 0.26) {
      for (let i = 0; i < this.photos.length; i++) {
        const photo = this.photos[i];
        const p = this.pinWorld[i];
        if (!photo || !p) continue;
        const px = this.sx(p.x), py = this.sy(p.z);
        const bw = 68, bh = 43, bx = px - bw / 2, by = py - 22 - bh;
        if (bx > w + 10 || bx + bw < -10 || by > h + 10 || by + bh + 8 < -10) continue;
        const sv = getSvPhoto(photo.url);
        ctx.save();
        ctx.shadowColor = 'rgba(0,0,0,0.5)'; ctx.shadowBlur = 8; ctx.shadowOffsetY = 2;
        ctx.fillStyle = '#101c17';
        ctx.beginPath(); ctx.roundRect(bx, by, bw, bh, 6); ctx.fill();
        ctx.shadowColor = 'transparent'; ctx.shadowBlur = 0; ctx.shadowOffsetY = 0;
        if (sv.state === 'ready' && sv.img.naturalWidth > 0) {
          ctx.save();
          ctx.beginPath(); ctx.roundRect(bx + 1.5, by + 1.5, bw - 3, bh - 3, 5); ctx.clip();
          const ia = sv.img.naturalWidth / Math.max(1, sv.img.naturalHeight), ba = (bw - 3) / (bh - 3);
          let dw = bw - 3, dh = bh - 3;
          if (ia > ba) dw = dh * ia; else dh = dw / ia;
          ctx.drawImage(sv.img, bx + 1.5 + (bw - 3 - dw) / 2, by + 1.5 + (bh - 3 - dh) / 2, dw, dh);
          ctx.restore();
        } else {
          ctx.fillStyle = 'rgba(200,220,210,0.55)'; ctx.font = '700 8px Inter, Arial, sans-serif';
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.fillText(sv.state === 'error' ? 'NO PHOTO' : 'STREET VIEW…', px, by + bh / 2);
        }
        ctx.beginPath(); ctx.roundRect(bx + 0.8, by + 0.8, bw - 1.6, bh - 1.6, 5.4);
        ctx.lineWidth = 1.6; ctx.strokeStyle = i === 0 ? 'rgba(77,242,138,0.9)' : 'rgba(242,193,78,0.9)'; ctx.stroke();
        // Pointer down to the pin.
        ctx.beginPath(); ctx.moveTo(px - 5, by + bh - 0.5); ctx.lineTo(px + 5, by + bh - 0.5); ctx.lineTo(px, by + bh + 5.5); ctx.closePath();
        ctx.fillStyle = i === 0 ? 'rgba(77,242,138,0.9)' : 'rgba(242,193,78,0.9)'; ctx.fill();
        ctx.restore();
      }
    }

    // Pins.
    for (let i = 0; i < this.pinWorld.length; i++) {
      const p = this.pinWorld[i], px = this.sx(p.x), py = this.sy(p.z);
      if (px < -20 || px > w + 20 || py < -20 || py > h + 20) continue;
      const start = i === 0;
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,0.55)'; ctx.shadowBlur = 8; ctx.shadowOffsetY = 2;
      ctx.beginPath(); ctx.arc(px, py, 12, 0, Math.PI * 2);
      ctx.fillStyle = start ? '#4df28a' : '#f2c14e'; ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.lineWidth = 2.4; ctx.strokeStyle = '#f6f3e7'; ctx.stroke();
      ctx.fillStyle = start ? '#082114' : '#1b160a';
      ctx.font = '800 12px Inter, Arial, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(start ? 'S' : String(i + 1), px, py + 0.5);
      ctx.restore();
    }

    // Snap preview ghost under the cursor.
    if (this.hoverActive && !this.down) {
      if (this.hoverSnap) {
        const g = project(this.hoverSnap.lat, this.hoverSnap.lng);
        const px = this.sx(g.x), py = this.sy(g.z);
        ctx.save();
        ctx.beginPath(); ctx.arc(px, py, 10, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(77,242,138,0.16)'; ctx.fill();
        ctx.setLineDash([3, 3]); ctx.lineWidth = 1.8; ctx.strokeStyle = '#8af7b6'; ctx.stroke();
        ctx.setLineDash([]); ctx.beginPath(); ctx.moveTo(px - 4, py); ctx.lineTo(px + 4, py); ctx.moveTo(px, py - 4); ctx.lineTo(px, py + 4); ctx.stroke();
        ctx.restore();
      } else if (this.hoverStatus === 'outside') {
        ctx.save(); ctx.globalAlpha = 0.7; ctx.fillStyle = '#e66a58'; ctx.font = '700 11px Inter, Arial, sans-serif'; ctx.textAlign = 'center';
        ctx.fillText('Outside 33610', this.hoverX, this.hoverY - 16); ctx.restore();
      } else if (this.hoverStatus === 'far') {
        ctx.save(); ctx.globalAlpha = 0.7; ctx.fillStyle = '#e2b35d'; ctx.font = '700 11px Inter, Arial, sans-serif'; ctx.textAlign = 'center';
        ctx.fillText('Move closer to a road', this.hoverX, this.hoverY - 16); ctx.restore();
      }
    }

    // Attribution.
    ctx.font = '500 10px Inter, Arial, sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    const attr = 'Map data © OpenStreetMap contributors · 33610';
    const tw = ctx.measureText(attr).width;
    ctx.fillStyle = 'rgba(8,14,11,0.72)'; ctx.fillRect(10, h - 25, tw + 16, 18);
    ctx.fillStyle = 'rgba(212,225,215,0.72)'; ctx.fillText(attr, 18, h - 12);
  }
}

/* ------------------------------------------------------------------ Google Maps backend */

class GoogleMapBackend implements MapBackend {
  private container: HTMLElement;
  private data: MapData;
  private map: any;
  private clickListener: any;
  private markers: any[] = [];
  private polylines: any[] = [];
  private zoneShape: any;
  private pins: Pin[] = [];
  private legs: RouteLeg[] = [];

  constructor(container: HTMLElement, data: MapData) { this.container = container; this.data = data; }

  init(onPick: (lat: number, lng: number) => void): void {
    const g = (window as unknown as { google: any }).google;
    const b = this.data.meta.bbox;
    const bounds = new g.maps.LatLngBounds({ north: b.north, south: b.south, east: b.east, west: b.west });
    this.map = new g.maps.Map(this.container, {
      center: { lat: (b.north + b.south) / 2, lng: (b.east + b.west) / 2 },
      zoom: 14, styles: GOOGLE_MAP_STYLE, disableDefaultUI: true, clickableIcons: false,
      gestureHandling: 'greedy', minZoom: 12, maxZoom: 20, restriction: { latLngBounds: bounds, strictBounds: false },
      backgroundColor: '#0b1410',
    });
    this.zoneShape = new g.maps.Polygon({
      paths: [
        { lat: b.north, lng: b.west }, { lat: b.north, lng: b.east }, { lat: b.south, lng: b.east },
        { lat: b.south, lng: b.west }, { lat: b.north, lng: b.west },
      ],
      strokeColor: '#4df28a', strokeOpacity: 0.8, strokeWeight: 2, fillColor: '#4df28a', fillOpacity: 0.035,
      map: this.map, clickable: false, zIndex: 1,
    });
    this.clickListener = this.map.addListener('click', (e: any) => {
      if (!e.latLng) return;
      onPick(e.latLng.lat(), e.latLng.lng());
    });
    this.map.fitBounds(bounds, 28);
  }

  update(pins: Pin[], legs: RouteLeg[], photos: (PinPhoto | null)[] = []): void {
    this.pins = pins; this.legs = legs;
    if (!this.map) return;
    const g = (window as unknown as { google: any }).google;
    for (const p of this.polylines) p.setMap(null);
    for (const m of this.markers) m.setMap(null);
    this.polylines = []; this.markers = [];
    const n = pins.length;
    for (let i = 0; i < n; i++) {
      const leg = legs[i];
      if (!leg || leg.points.length < 2) continue;
      const closing = i === n - 1 && n > 2;
      const line = new g.maps.Polyline({
        path: leg.points.map((p) => ({ lat: p.lat, lng: p.lng })), map: this.map,
        strokeColor: closing ? '#43dccf' : '#f2c14e', strokeOpacity: 0.95, strokeWeight: closing ? 4 : 5, zIndex: 3,
        icons: closing ? [{ icon: { path: 'M 0,-1 0,1', strokeOpacity: 1, scale: 3, strokeColor: '#43dccf' }, offset: '0', repeat: '18px' }] : undefined,
      });
      this.polylines.push(line);
    }
    // Street View picture on each pin, floating just above the pin marker.
    photos.forEach((photo, i) => {
      const pin = pins[i];
      if (!photo || photo.state !== 'ready' || !pin) return;
      const marker = new g.maps.Marker({
        position: { lat: pin.lat, lng: pin.lng }, map: this.map, zIndex: 5, clickable: false,
        icon: { url: photo.url, scaledSize: new g.maps.Size(68, 43), anchor: new g.maps.Point(34, 65) },
        title: `Street View at pin ${i === 0 ? 'S' : i + 1}`,
      });
      this.markers.push(marker);
    });
    pins.forEach((pin, i) => {
      const start = i === 0;
      const marker = new g.maps.Marker({
        position: { lat: pin.lat, lng: pin.lng }, map: this.map, zIndex: 10 + i,
        label: { text: start ? 'S' : String(i + 1), color: start ? '#082114' : '#1b160a', fontSize: '12px', fontWeight: '800' },
        icon: { path: g.maps.SymbolPath.CIRCLE, scale: 13, fillColor: start ? '#4df28a' : '#f2c14e', fillOpacity: 1, strokeColor: '#f6f3e7', strokeWeight: 2.5 },
        title: start ? 'Start / finish' : `Pin ${i + 1}${pin.road ? ' · ' + pin.road : ''}`,
      });
      this.markers.push(marker);
    });
    this.zoneShape?.setMap(null);
    const b = this.data.meta.bbox;
    this.zoneShape = new g.maps.Polygon({
      paths: [{ lat: b.north, lng: b.west }, { lat: b.north, lng: b.east }, { lat: b.south, lng: b.east }, { lat: b.south, lng: b.west }, { lat: b.north, lng: b.west }],
      strokeColor: '#4df28a', strokeOpacity: 0.8, strokeWeight: 2, fillColor: '#4df28a', fillOpacity: 0.03, map: this.map, clickable: false, zIndex: 1,
    });
  }

  zoomBy(factor: number): void {
    if (!this.map) return;
    this.map.setZoom(clamp((this.map.getZoom() || 14) + (factor > 1 ? 1 : -1), 12, 20));
  }

  fit(): void {
    if (!this.map) return;
    const g = (window as unknown as { google: any }).google;
    if (!this.pins.length) {
      const b = this.data.meta.bbox;
      this.map.fitBounds(new g.maps.LatLngBounds({ north: b.north, south: b.south, east: b.east, west: b.west }), 28);
      return;
    }
    const bounds = new g.maps.LatLngBounds();
    this.pins.forEach((p) => bounds.extend({ lat: p.lat, lng: p.lng }));
    this.legs.forEach((leg) => leg?.points.forEach((p) => bounds.extend({ lat: p.lat, lng: p.lng })));
    this.map.fitBounds(bounds, 70);
  }

  destroy(): void {
    if (this.clickListener) { (window as unknown as { google: any }).google.maps.event.removeListener(this.clickListener); }
    for (const p of this.polylines) p.setMap(null);
    for (const m of this.markers) m.setMap(null);
    this.zoneShape?.setMap(null);
    this.polylines = []; this.markers = []; this.map = null;
    this.container.innerHTML = '';
  }
}

/* ------------------------------------------------------------------ editor screen */

export class TrackEditorScreen {
  private container: HTMLElement;
  private data: MapData;
  private graph: RoadGraph;
  private editing: Track | null;
  private cbs: EditorCallbacks;
  private root: HTMLElement | null = null;
  private backend!: MapBackend;
  private pins: Pin[] = [];
  private legs: RouteLeg[] = [];
  private length = 0;
  private laps = 2;
  private name = '';
  private msgTimer = 0;
  private destroyed = false;
  private svToken = 0;
  private googleOk = false;
  private googleWatch: { timer: number; observer: MutationObserver | null; unsub: () => void } | null = null;
  private compareIndex: number | null = null;
  private photos: (PinPhoto | null)[] = [];
  private photoSubs = new Set<string>();

  constructor(container: HTMLElement, data: MapData, graph: RoadGraph, editing: Track | null, cbs: EditorCallbacks) {
    this.container = container; this.data = data; this.graph = graph; this.editing = editing; this.cbs = cbs;
  }

  mount(): void {
    const existing = this.editing;
    this.name = existing?.name || '';
    this.laps = existing?.laps || 2;
    this.pins = existing ? existing.pins.map((p) => ({ ...p })) : [];
    if (this.pins.length >= 2) {
      const built = this.graph.buildLegs(this.pins);
      this.legs = built?.legs || []; this.length = built?.length || 0;
    }
    this.googleOk = this.cbs.googleReady && !googleMapsAuthFailed();
    const google = this.googleOk;
    this.container.innerHTML = `
      <div class="editor-layout">
        <section class="editor-map-panel">
          <div class="editor-map" id="ed-map"></div>
          <div class="editor-map-head">
            <span class="map-source-pill ${google ? 'gm' : ''}" title="${esc(google ? 'Google Maps JavaScript API basemap' : this.cbs.googleReason + ' Using the built-in 33610 street map instead.')}">${google ? 'GOOGLE MAPS' : '33610 STREET MAP'}</span>
            <span class="map-hint">${google ? 'Click a road to drop a pin · Drag to pan · Scroll to zoom' : 'Click a road to drop a pin · Drag to pan · Scroll to zoom'}</span>
          </div>
          <div class="editor-zoom" role="group" aria-label="Map zoom">
            <button type="button" data-map-action="in" title="Zoom in">+</button>
            <button type="button" data-map-action="out" title="Zoom out">−</button>
            <button type="button" data-map-action="fit" title="Fit route or zone">Fit</button>
          </div>
          <div class="editor-legend">
            <span><i class="lg-dot start"></i>Start / finish</span><span><i class="lg-dot"></i>Pin order</span>
            <span><i class="lg-line gold"></i>Standard route</span><span><i class="lg-line cyan"></i>Return to start</span>
          </div>
          ${google ? '' : `<div class="editor-note">Add <code>VITE_GOOGLE_MAPS_API_KEY</code> to use Google Maps as the editor basemap. The built-in 33610 map works offline.</div>`}
        </section>
        <aside class="editor-panel">
          <div class="editor-panel-head">
            <p class="eyebrow">TRACK LAB · 33610</p>
            <h2>${existing ? 'Edit route' : 'Draw a circuit'}</h2>
            <p>Drop 3 to 20 pins on real roads. Each new pin must sit within <b>${MAX_PIN_GAP} m</b> of the pin before it, measured along the road. Pin <b>S</b> is the start and finish. Reach every pin in order to complete a lap. Pins are checkpoints, not walls — cut through a parking lot to find a faster line. Pins show a Street View picture on the map; press <b>Compare</b> on a pin to look around that spot.</p>
          </div>
          <label class="field-label" for="ed-name">TRACK NAME</label>
          <input id="ed-name" class="text-input" maxlength="32" autocomplete="off" spellcheck="false" placeholder="e.g. Orient Avenue Shuffle" value="${esc(this.name)}" />
          <div class="editor-stats">
            <div><span>PINS</span><b id="ed-pin-count">0 / 20</b></div>
            <div><span>LAP LENGTH</span><b id="ed-length">—</b></div>
            <div><span>EST. LAP</span><b id="ed-est">—</b></div>
          </div>
          <div class="editor-osm" id="ed-osm"></div>
          <div class="editor-sv">
            <span class="field-label">STREET VIEW · COMPARE WITH THE REAL STREET</span>
            <div class="editor-sv-what" id="ed-sv-what"></div>
            <div class="editor-sv-pano" id="ed-sv"><div class="sv-loading small">Drop a pin to load Street View for that spot.</div></div>
            <p class="editor-sv-note" id="ed-sv-note"></p>
          </div>
          <div class="laps-row">
            <span class="field-label">RACE LAPS</span>
            <div class="seg-control" id="ed-laps">
              ${[1, 2, 3].map((n) => `<button type="button" data-laps="${n}" class="${n === this.laps ? 'on' : ''}">${n}</button>`).join('')}
            </div>
          </div>
          <div class="pin-list-head">
            <span class="field-label">PINS ON THE ROUTE</span>
            <button type="button" class="link-btn" id="ed-undo">Undo last</button>
          </div>
          <div class="pin-list" id="ed-pins"></div>
          <div class="editor-msg" id="ed-msg" role="status" aria-live="polite"></div>
          <div class="editor-actions">
            <button type="button" class="btn ghost" id="ed-cancel">Cancel</button>
            <button type="button" class="btn" id="ed-clear">Clear</button>
            <button type="button" class="btn primary" id="ed-save" disabled>Save track</button>
          </div>
          <p class="editor-foot">Tracks are saved to this browser. Only saved tracks appear in the race list.</p>
        </aside>
      </div>`;
    this.root = this.container.querySelector('.editor-layout') as HTMLElement;
    const mapEl = this.q('#ed-map');
    try {
      if (google) this.backend = new GoogleMapBackend(mapEl, this.data);
      else this.backend = new CanvasMapBackend(mapEl, this.data, this.graph, this.cbs);
    } catch (err) {
      // If the Google backend cannot initialise, fall back to the built-in map.
      mapEl.innerHTML = '';
      this.backend = new CanvasMapBackend(mapEl, this.data, this.graph, this.cbs);
      const pill = this.q('.map-source-pill'); if (pill) pill.textContent = '33610 STREET MAP';
      console.warn('Google map failed, using built-in map:', err);
    }
    this.backend.init((lat, lng) => this.addPin(lat, lng));
    this.syncPhotos();
    if (this.pins.length >= 2) this.backend.fit();
    if (google) this.watchGoogleFailure(mapEl);

    this.q('#ed-name').addEventListener('input', (e) => {
      this.name = (e.target as HTMLInputElement).value;
      this.refresh();
    });
    this.q('#ed-name').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); this.trySave(); }
      e.stopPropagation();
    });
    this.q('#ed-laps').addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-laps]');
      if (!btn) return;
      this.laps = Number(btn.dataset.laps) || 2;
      audio.sfx('click');
      this.refresh();
    });
    this.q('#ed-undo').addEventListener('click', () => { this.removePin(this.pins.length - 1); });
    this.q('#ed-clear').addEventListener('click', () => {
      if (!this.pins.length) return;
      this.pins = []; this.legs = []; this.length = 0; this.compareIndex = null;
      audio.sfx('click');
      this.syncPhotos();
      this.backend.fit();
      this.refresh();
      this.updateStreetView();
      this.setMsg('Route cleared. Click a road to start again.', 'info');
    });
    this.q('#ed-cancel').addEventListener('click', () => { audio.sfx('click'); this.cbs.onCancel(); });
    this.q('#ed-save').addEventListener('click', () => this.trySave());
    this.root.querySelectorAll<HTMLButtonElement>('[data-map-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        audio.sfx('click');
        const a = btn.dataset.mapAction;
        if (a === 'in') this.backend.zoomBy(1.45);
        else if (a === 'out') this.backend.zoomBy(1 / 1.45);
        else this.backend.fit();
      });
    });
    this.refresh();
    this.updateStreetView();
  }

  destroy(): void {
    this.destroyed = true;
    if (this.msgTimer) window.clearTimeout(this.msgTimer);
    this.stopGoogleWatch();
    this.backend?.destroy();
    this.container.innerHTML = '';
  }

  /** Watches for a Google Maps key error and switches to the built-in map if it happens. */
  private watchGoogleFailure(el: HTMLElement) {
    const fail = (note: string) => {
      if (!this.googleOk || this.destroyed) return;
      this.googleOk = false;
      this.stopGoogleWatch();
      this.useFallbackMap(el, note);
    };
    const unsub = onGoogleAuthFailure(() => fail(
      'Google Maps refused the API key for this site. Check that billing, the Maps JavaScript API and the allowed sites are set for the key. The built-in 33610 map is used instead.',
    ));
    const check = () => {
      const txt = el.textContent || '';
      if (el.querySelector('.gm-err-container') || /didn'?t load Google Maps correctly|Oops!?\s*Something went wrong|Something went wrong\.\s*This page/i.test(txt)) {
        fail('Google Maps did not display on this page. Check billing, the Maps JavaScript API and the allowed sites for the key. The built-in 33610 map is used instead.');
      }
    };
    const observer = new MutationObserver(check);
    observer.observe(el, { childList: true, subtree: true, characterData: true });
    const timer = window.setInterval(check, 350);
    this.googleWatch = { timer, observer, unsub };
    window.setTimeout(check, 900);
  }

  private stopGoogleWatch() {
    if (!this.googleWatch) return;
    window.clearInterval(this.googleWatch.timer);
    this.googleWatch.observer?.disconnect();
    this.googleWatch.unsub();
    this.googleWatch = null;
  }

  /** Replaces a failed Google basemap with the built-in 33610 street map. */
  private useFallbackMap(el: HTMLElement, note: string) {
    try { this.backend?.destroy(); } catch { /* ignore */ }
    el.innerHTML = '';
    this.backend = new CanvasMapBackend(el, this.data, this.graph, this.cbs);
    this.backend.init((lat, lng) => this.addPin(lat, lng));
    this.syncPhotos();
    if (this.pins.length >= 2) this.backend.fit();
    const pill = this.root?.querySelector('.map-source-pill');
    if (pill) {
      pill.textContent = '33610 STREET MAP';
      pill.classList.remove('gm');
      pill.setAttribute('title', note);
    }
    const panel = this.root?.querySelector('.editor-map-panel');
    if (panel) {
      let noteEl = panel.querySelector('.editor-note') as HTMLElement | null;
      if (!noteEl) { noteEl = document.createElement('div'); noteEl.className = 'editor-note'; panel.appendChild(noteEl); }
      noteEl.textContent = note;
    }
    this.updateStreetView();
  }

  /** Compare the current route with the real 33610 street map. */
  private refreshReality() {
    const el = this.root?.querySelector('#ed-osm') as HTMLElement | null;
    if (!el) return;
    const n = this.pins.length;
    const named = this.pins.filter((p) => p.road).length;
    if (n < 2 || !this.legs.length) {
      el.className = 'editor-osm' + (n > 0 && named === n ? ' ok' : '');
      el.innerHTML = `<div class="real-head"><b>REAL-LIFE MATCH</b></div><p class="real-empty">${n
        ? `${named} of ${n} pins sit on a mapped OpenStreetMap road. Add pins until the loop closes to compare the route with the real 33610 map.`
        : 'Drop pins on real 33610 roads. Your route is compared with the real street map here.'}</p>`;
      return;
    }
    const rep = analyzeReality(this.data, this.pins, this.legs);
    const pct = Math.round(rep.onRoadPct);
    const clean = rep.onRoadPct >= 97 && rep.buildingsCrossed === 0 && rep.waterCrossed === 0 && named === n;
    const warn = !clean && rep.onRoadPct >= 85;
    el.className = 'editor-osm ' + (clean ? 'ok' : warn ? 'warn' : 'bad');
    let summary: string;
    if (clean) summary = 'This route follows the real 33610 street map. The race builds those same streets, buildings and slopes.';
    else {
      const bits: string[] = [];
      if (rep.onRoadPct < 97) bits.push(`${formatDistance(rep.offRoadMeters)} of the route leaves the real streets.`);
      if (rep.buildingsCrossed > 0) bits.push(`${rep.buildingsCrossed} real building${rep.buildingsCrossed > 1 ? 's sit' : ' sits'} on the route. The race removes those buildings so you can pass.`);
      if (rep.waterCrossed > 0) bits.push(`The route crosses ${rep.waterCrossed} real water area${rep.waterCrossed > 1 ? 's' : ''}.`);
      if (named < n) bits.push(`${n - named} pin${n - named > 1 ? 's are' : ' is'} off the mapped streets.`);
      summary = bits.join(' ');
    }
    const unnamed = rep.streets.find((s) => s.name === 'Unnamed street')?.meters || 0;
    const namedList = rep.streets.filter((s) => s.name !== 'Unnamed street');
    const top = namedList.slice(0, 6);
    const more = namedList.length - top.length;
    let streetText = top.length
      ? top.map((s) => `${esc(s.name)} <i>${formatDistance(s.meters)}</i>`).join(' · ') + (more > 0 ? ` · +${more} more` : '')
      : 'OpenStreetMap has no street names for this route.';
    if (unnamed > 0) streetText += ` · unnamed streets <i>${formatDistance(unnamed)}</i>`;
    el.innerHTML = `
      <div class="real-head"><b>REAL-LIFE MATCH</b><span class="real-score">${pct}%</span></div>
      <div class="real-bar"><i style="width:${Math.max(2, Math.min(100, rep.onRoadPct))}%"></i></div>
      <p class="real-sum">${summary}</p>
      <div class="real-facts">
        <span><em>On real streets</em><b>${pct}%</b></span>
        <span><em>Pins on mapped roads</em><b>${named} / ${n}</b></span>
        <span><em>Real buildings crossed</em><b class="${rep.buildingsCrossed ? 'bad' : ''}">${rep.buildingsCrossed}</b></span>
        <span><em>Water crossed</em><b class="${rep.waterCrossed ? 'bad' : ''}">${rep.waterCrossed}</b></span>
        <span><em>Route vs straight line</em><b>${rep.detour.toFixed(2)}×</b></span>
        <span><em>Route length</em><b>${formatDistance(rep.length)}</b></span>
      </div>
      <p class="real-streets"><span>STREETS</span> ${streetText}</p>`;
  }

  /** Street View compare panel: shows the pin picked with Compare, or the newest pin. */
  private updateStreetView() {
    const el = this.root?.querySelector('#ed-sv') as HTMLElement | null;
    const what = this.root?.querySelector('#ed-sv-what') as HTMLElement | null;
    if (!el) return;
    const token = ++this.svToken;
    const idx = this.compareIndex != null && this.pins[this.compareIndex] ? this.compareIndex : this.pins.length - 1;
    const pin = idx >= 0 ? this.pins[idx] : undefined;
    if (what) what.textContent = pin ? `Pin ${idx === 0 ? 'S' : idx + 1} · ${pin.road || 'Snapped road'} · ${pin.lat.toFixed(5)}, ${pin.lng.toFixed(5)}` : '';
    this.updatePhotoNote();
    if (!this.cbs.googleReady) {
      el.innerHTML = '<div class="sv-loading small"><b>Street View needs a key.</b><span>Add <code>VITE_GOOGLE_MAPS_API_KEY</code> to .env to compare each pin with Street View.</span></div>';
      return;
    }
    if (!this.googleOk) {
      el.innerHTML = '<div class="sv-loading small"><b>Street View is off.</b><span>Google Maps refused the API key for this site. Street View needs the same key.</span></div>';
      return;
    }
    if (!pin) {
      el.innerHTML = '<div class="sv-loading small">Drop a pin, then press Compare on a pin to look around that spot.</div>';
      return;
    }
    el.innerHTML = '<div class="sv-loading small">Finding the nearest Street View panorama…</div>';
    void this.loadStreetView(pin, idx, el, token);
  }

  /** Note under the compare panel: how many pin pictures are on the map, or why some failed. */
  private updatePhotoNote() {
    const note = this.root?.querySelector('#ed-sv-note') as HTMLElement | null;
    if (!note) return;
    if (!this.cbs.googleReady || !this.googleOk) { note.textContent = ''; note.className = 'editor-sv-note'; return; }
    const total = this.photos.filter((p) => p).length;
    const ready = this.photos.filter((p) => p?.state === 'ready').length;
    const failed = this.photos.filter((p) => p?.state === 'error').length;
    if (failed > 0) {
      note.className = 'editor-sv-note bad';
      note.textContent = `${failed} of ${total} Street View picture${total > 1 ? 's' : ''} did not load. The pin may have no Street View coverage, or the Street View Static API is not enabled for your key.`;
    } else {
      note.className = 'editor-sv-note';
      note.textContent = total ? `Street View pictures on the map: ${ready} of ${total} loaded. Each pin loads one picture once.` : '';
    }
  }

  /** Loads one Street View picture per pin and sends it to the map as a photo overlay on the track. */
  private syncPhotos(): void {
    const n = this.pins.length;
    const next: (PinPhoto | null)[] = new Array(n).fill(null);
    if (this.googleOk) {
      for (let i = 0; i < n; i++) {
        const url = streetViewPhotoUrl(this.pins[i], legHeading(this.legs[i]) ?? 0);
        if (!url) continue;
        const sv = getSvPhoto(url);
        next[i] = { url, state: sv.state };
        if (!this.photoSubs.has(url)) {
          this.photoSubs.add(url);
          sv.subs.add(() => this.onPhotoSettled());
        }
      }
    }
    this.photos = next;
    this.backend?.update(this.pins, this.legs, this.photos);
    this.updatePhotoNote();
  }

  private onPhotoSettled(): void {
    if (this.destroyed) return;
    this.syncPhotos();
  }

  private comparePin(index: number) {
    if (index < 0 || index >= this.pins.length) return;
    this.compareIndex = index;
    audio.sfx('click');
    this.refresh();
    this.updateStreetView();
    const sv = this.root?.querySelector('.editor-sv') as HTMLElement | null;
    sv?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  private async loadStreetView(pin: Pin, idx: number, el: HTMLElement, token: number) {
    const w = window as unknown as { google?: { maps: { importLibrary: (n: string) => Promise<any> } } };
    if (!w.google?.maps) return;
    try {
      const lib = await w.google.maps.importLibrary('streetView');
      if (token !== this.svToken || this.destroyed) return;
      const heading = legHeading(this.legs[idx]) ?? 0;
      const service = new lib.StreetViewService();
      service.getPanorama({ location: { lat: pin.lat, lng: pin.lng }, radius: 90, source: lib.StreetViewSource?.OUTDOOR ?? undefined }, (result: any, status: string) => {
        if (token !== this.svToken || this.destroyed) return;
        if (status !== 'OK' || !result || !result.location) {
          el.innerHTML = '<div class="sv-loading small"><b>No Street View here.</b><span>This pin is on a road without Street View coverage.</span></div>';
          return;
        }
        el.innerHTML = '';
        new lib.StreetViewPanorama(el, {
          position: result.location.latLng, pov: { heading, pitch: 0 }, zoom: 1, visible: true,
          addressControl: false, fullscreenControl: false, motionTracking: false, linksControl: true, panControl: true, enableCloseButton: false,
        });
      });
    } catch {
      if (token === this.svToken && !this.destroyed) el.innerHTML = '<div class="sv-loading small">Street View could not be loaded.</div>';
    }
  }

  private q<T extends HTMLElement = HTMLElement>(sel: string): T {
    return this.root!.querySelector(sel) as T;
  }

  private addPin(lat: number, lng: number) {
    if (this.pins.length >= 20) { this.setMsg('Pin limit reached. A track can have at most 20 pins.', 'error'); return; }
    if (!this.graph.inZone(lat, lng)) { this.setMsg('Pins must sit inside the green 33610 demo zone.', 'error'); return; }
    const snap = this.graph.snap(lat, lng, 90);
    if (!snap) { this.setMsg('No road close enough. Click closer to a street so the pin can snap to it.', 'error'); return; }
    const p = snap.pin;
    for (let i = 0; i < this.pins.length; i++) {
      const q = this.pins[i];
      if (Math.hypot((p.lng - q.lng) * 98280, (p.lat - q.lat) * 111320) < 24) {
        this.setMsg(`Too close to pin ${i === 0 ? 'S' : i + 1}. Leave at least 24 m between pins.`, 'error'); return;
      }
    }
    // Each new pin must follow the pin before it within 500 m of real road.
    if (this.pins.length >= 1) {
      const prevIdx = this.pins.length - 1;
      const leg = this.graph.routeLeg(this.pins[prevIdx], p);
      if (!leg) { this.setMsg('No drivable route connects this pin to the pin before it. Try another road.', 'error'); return; }
      if (leg.distance > MAX_PIN_GAP + 0.5) {
        this.setMsg(`Pins can be at most ${MAX_PIN_GAP} m apart. This spot is ${formatDistance(leg.distance)} along the road from pin ${prevIdx === 0 ? 'S' : prevIdx + 1}. Click closer to that pin.`, 'error');
        return;
      }
    }
    const tentative = [...this.pins, p];
    if (tentative.length === 2) {
      const built = this.graph.buildLegs(tentative);
      if (!built) { this.setMsg('No drivable route connects those pins. Try another road.', 'error'); return; }
      this.pins = tentative; this.legs = built.legs; this.length = built.length;
    } else if (tentative.length > 2) {
      const built = this.graph.buildLegs(tentative);
      if (!built) { this.setMsg('That pin breaks the route. Choose a road that connects back to the start.', 'error'); return; }
      this.pins = tentative; this.legs = built.legs; this.length = built.length;
    } else {
      this.pins = tentative; this.legs = [];
    }
    this.compareIndex = this.pins.length - 1;
    audio.sfx('select');
    this.syncPhotos();
    this.refresh();
    this.updateStreetView();
    const label = this.pins.length === 1 ? 'Start pin placed' : `Pin ${this.pins.length} placed on ${p.road || 'the road'}`;
    if (this.pins.length === 1) this.setMsg(`${label}. Each new pin must be within ${MAX_PIN_GAP} m of the pin before it.`, 'info');
    else if (this.pins.length === 2) this.setMsg(`${label}. Add one more pin (3 minimum), within ${MAX_PIN_GAP} m of pin 2.`, 'info');
    else if (!this.name.trim()) this.setMsg(`${label}. Name the track and save when ready.`, 'info');
    else this.setMsg(`${label}.`, 'info');
  }

  private removePin(index: number) {
    if (index < 0 || index >= this.pins.length) return;
    this.pins.splice(index, 1);
    if (this.compareIndex != null) {
      if (this.compareIndex === index) this.compareIndex = null;
      else if (this.compareIndex > index) this.compareIndex--;
    }
    if (this.pins.length >= 2) {
      const built = this.graph.buildLegs(this.pins);
      this.legs = built?.legs || []; this.length = built?.length || 0;
    } else { this.legs = []; this.length = 0; }
    audio.sfx('click');
    this.syncPhotos();
    this.refresh();
    this.updateStreetView();
    this.setMsg(index === 0 && this.pins.length > 0 ? 'Start pin removed. The next pin is now the start.' : 'Pin removed.', 'info');
  }

  private validName(): boolean { return this.name.trim().length >= 3; }

  private trySave() {
    const name = this.name.trim();
    if (name.length < 3) { this.setMsg('Give the track a name with at least 3 characters.', 'error'); this.q<HTMLInputElement>('#ed-name').focus(); return; }
    if (this.pins.length < 3) { this.setMsg('A lap needs at least 3 pins so there is a real route to follow.', 'error'); return; }
    if (this.pins.length > 20) { this.setMsg('A track can have at most 20 pins.', 'error'); return; }
    const built = this.graph.buildLegs(this.pins);
    if (!built) { this.setMsg('No drivable route connects all pins. Remove the pin that breaks the loop.', 'error'); return; }
    let track: Track;
    try {
      track = this.graph.makeTrack({
        id: this.editing?.id || `track_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        name, pins: this.pins, laps: this.laps, badge: 'CUSTOM', tagline: 'Your custom 33610 circuit. Find the shortcut.',
        creator: 'You', builtin: false, custom: true, createdAt: this.editing?.createdAt || Date.now(),
      });
    } catch (err) {
      this.setMsg(err instanceof Error ? err.message : 'Could not save that route.', 'error'); return;
    }
    audio.sfx('lap');
    this.cbs.onSave(track);
  }

  private setMsg(text: string, kind: 'info' | 'error' | 'ok') {
    const el = this.q('#ed-msg');
    el.textContent = text; el.className = `editor-msg ${kind}`;
    if (this.msgTimer) window.clearTimeout(this.msgTimer);
    if (kind !== 'error') {
      this.msgTimer = window.setTimeout(() => { if (!this.destroyed && el.textContent === text) { el.textContent = ''; el.className = 'editor-msg'; } }, 3200);
    }
  }

  private refresh() {
    if (!this.root) return;
    const n = this.pins.length;
    this.q('#ed-pin-count').textContent = `${n} / 20`;
    this.q('#ed-length').textContent = n >= 2 && this.length > 0 ? formatDistance(this.length) : '—';
    if (n >= 3 && this.length > 0) {
      const estLap = this.length / 19 + n * 0.5;
      this.q('#ed-est').textContent = `~${formatTime(estLap, false)}`;
    } else this.q('#ed-est').textContent = '—';
    this.root.querySelectorAll<HTMLButtonElement>('#ed-laps button').forEach((b) => b.classList.toggle('on', Number(b.dataset.laps) === this.laps));
    const list = this.q('#ed-pins');
    if (!n) {
      list.innerHTML = `<div class="pin-empty"><span>◎</span><p>No pins yet. Click any road inside the green zone to place the start.</p></div>`;
    } else {
      list.innerHTML = this.pins.map((p, i) => {
        const active = this.compareIndex === i;
        return `
        <div class="pin-row${active ? ' on' : ''}">
          <span class="pin-badge ${i === 0 ? 'start' : ''}">${i === 0 ? 'S' : i + 1}</span>
          <div class="pin-text"><b>${i === 0 ? 'Start / finish' : `Pin ${i + 1}`}</b><span>${esc(p.road || 'Snapped road')} · ${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}</span></div>
          <button type="button" class="pin-compare${active ? ' on' : ''}" data-compare="${i}" aria-pressed="${active}" title="Compare this pin with Street View">Compare</button>
          <button type="button" class="pin-remove" data-remove="${i}" aria-label="Remove pin ${i === 0 ? 'start' : i + 1}" title="Remove pin">×</button>
        </div>`;
      }).join('');
      list.querySelectorAll<HTMLButtonElement>('[data-remove]').forEach((btn) => btn.addEventListener('click', () => this.removePin(Number(btn.dataset.remove))));
      list.querySelectorAll<HTMLButtonElement>('[data-compare]').forEach((btn) => btn.addEventListener('click', () => this.comparePin(Number(btn.dataset.compare))));
    }
    this.refreshReality();
    const save = this.q<HTMLButtonElement>('#ed-save');
    save.disabled = !(this.validName() && n >= 3 && n <= 20);
    this.q<HTMLButtonElement>('#ed-undo').disabled = n === 0;
    this.q<HTMLButtonElement>('#ed-clear').disabled = n === 0;
    save.textContent = this.editing ? 'Save changes' : 'Save track';
    // Keep the list scrolled to the newest pin, unless an older pin is selected with Compare.
    if (n && (this.compareIndex == null || this.compareIndex === n - 1)) list.scrollTop = list.scrollHeight;
  }
}

void ORIGIN;

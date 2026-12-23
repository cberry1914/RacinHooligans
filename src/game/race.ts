import * as THREE from 'three';
import type { MapData, RacerDef, Settings, Track } from '../types';
import type { RoadGraph } from '../map/graph';
import { RaceWorld, type SurfaceQuery } from './world';
import { createKartModel, KART_WHEEL_R, type KartModel } from './kart';
import { RaceMinimap, colorHex, type MinimapRacer } from './minimap';
import { RACERS, racerById } from '../data/tracks';
import { audio } from './audio';
import {
  angleDelta, clamp, formatTime, hashString, ordinal, project, seededRandom, unproject, type Vec2,
} from '../map/geo';
import { keyLabel } from '../state';

export interface RaceResultRow {
  position: number; name: string; avatar: string; color: string; isPlayer: boolean;
  time: number | null; isFinished: boolean; racerId: string;
}

export interface RaceResult {
  trackId: string; racerId: string; position: number; totalTime: number; bestLap: number | null;
  lapTimes: number[]; shortcuts: number; topSpeed: number; rows: RaceResultRow[];
}

export interface RaceCallbacks {
  onExit(): void;
  onFinish(result: RaceResult): void;
  onRate?(rating: number): void;
  onToggleFavorite?(): boolean;
  isFavorite?(): boolean;
  getRating?(): number;
  /** Opens the Street View panel. Call resume() when the panel closes. */
  onOpenStreetView?(lat: number, lng: number, resume: () => void): void;
}

interface WorldLeg { pts: Vec2[]; cum: number[]; length: number; }

type RaceState = 'loading' | 'countdown' | 'racing' | 'finished';

interface Racer {
  def: RacerDef; id: string; name: string; avatar: string; color: string; isAI: boolean;
  x: number; z: number; y: number; vx: number; vz: number; vy: number; vF: number; heading: number; speed: number;
  model: KartModel;
  // player physics
  steerInput: number; steerVisual: number; wheelSpin: number; grounded: boolean;
  drifting: boolean; driftDir: number; driftCharge: number; driftTier: number;
  boostTimer: number; boostPower: number; potholeCooldown: number; hopCooldown: number; bumpCooldown: number;
  shake: number; offRouteTime: number; legStartTime: number; topSpeed: number; shortcuts: number;
  // race state
  finished: boolean; finishTime: number | null; lap: number; lapTimes: number[]; lapStart: number;
  nextPin: number; pinsHit: number; legIndex: number; legDist: number; progress: number; rank: number;
  lastSurface: SurfaceQuery | null; lastLap: number | null;
  // AI
  aiLane: number; aiSkill: number; aiBase: number;
}

const THROTTLE_KEYS = ['accelerate', 'brake', 'left', 'right', 'hop', 'drift', 'reset', 'camera'] as const;

function buildWorldLegs(track: Track): WorldLeg[] {
  return track.legs.map((leg) => {
    const pts = leg.points.map((p) => project(p.lat, p.lng));
    const cum: number[] = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z));
    return { pts, cum, length: cum[cum.length - 1] || 0 };
  });
}

function sampleLeg(leg: WorldLeg, s: number): { x: number; z: number; tx: number; tz: number } {
  const pts = leg.pts, cum = leg.cum;
  if (pts.length === 1) return { x: pts[0].x, z: pts[0].z, tx: 0, tz: 1 };
  const sc = clamp(s, 0, leg.length);
  let lo = 0, hi = cum.length - 2;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (cum[mid] <= sc) lo = mid; else hi = mid - 1; }
  const a = pts[lo], b = pts[lo + 1];
  const segLen = Math.max(1e-5, cum[lo + 1] - cum[lo]);
  const t = clamp((sc - cum[lo]) / segLen, 0, 1);
  return { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t, tx: (b.x - a.x) / segLen, tz: (b.z - a.z) / segLen };
}

class SparkSystem {
  points: THREE.Points;
  private n = 140;
  private pos: Float32Array;
  private col: Float32Array;
  private parts: { life: number; max: number; vx: number; vy: number; vz: number; r: number; g: number; b: number }[] = [];
  private cursor = 0;

  constructor(scene: THREE.Scene) {
    this.pos = new Float32Array(this.n * 3);
    this.col = new Float32Array(this.n * 3);
    for (let i = 0; i < this.n; i++) {
      this.pos[i * 3 + 1] = -9999;
      this.parts.push({ life: 0, max: 1, vx: 0, vy: 0, vz: 0, r: 0, g: 0, b: 0 });
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('color', new THREE.BufferAttribute(this.col, 3).setUsage(THREE.DynamicDrawUsage));
    const mat = new THREE.PointsMaterial({ size: 0.26, vertexColors: true, transparent: true, opacity: 0.95, depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: true });
    this.points = new THREE.Points(geo, mat);
    this.points.frustumCulled = false;
    this.points.renderOrder = 5;
    scene.add(this.points);
  }

  spawn(x: number, y: number, z: number, vx: number, vy: number, vz: number, life: number, color: [number, number, number]) {
    const i = this.cursor; this.cursor = (this.cursor + 1) % this.n;
    this.pos[i * 3] = x; this.pos[i * 3 + 1] = y; this.pos[i * 3 + 2] = z;
    const p = this.parts[i];
    p.life = life; p.max = life; p.vx = vx; p.vy = vy; p.vz = vz; p.r = color[0]; p.g = color[1]; p.b = color[2];
  }

  update(dt: number) {
    for (let i = 0; i < this.n; i++) {
      const p = this.parts[i];
      if (p.life <= 0) { this.col[i * 3] = 0; this.col[i * 3 + 1] = 0; this.col[i * 3 + 2] = 0; continue; }
      p.life -= dt;
      if (p.life <= 0) { this.pos[i * 3 + 1] = -9999; this.col[i * 3] = 0; this.col[i * 3 + 1] = 0; this.col[i * 3 + 2] = 0; continue; }
      this.pos[i * 3] += p.vx * dt; this.pos[i * 3 + 1] += p.vy * dt; this.pos[i * 3 + 2] += p.vz * dt;
      p.vy -= 7.5 * dt; p.vx *= 0.985; p.vz *= 0.985;
      const f = Math.max(0, p.life / p.max);
      this.col[i * 3] = p.r * f; this.col[i * 3 + 1] = p.g * f; this.col[i * 3 + 2] = p.b * f;
    }
    const geo = this.points.geometry;
    (geo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    (geo.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true;
  }

  clear() {
    for (let i = 0; i < this.n; i++) { this.parts[i].life = 0; this.pos[i * 3 + 1] = -9999; this.col[i * 3] = 0; this.col[i * 3 + 1] = 0; this.col[i * 3 + 2] = 0; }
    (this.points.geometry.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    (this.points.geometry.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true;
  }
}

const GUIDE_AXIS_X = new THREE.Vector3(1, 0, 0);
const GUIDE_AXIS_Z = new THREE.Vector3(0, 0, 1);
const DRIFT_TIERS = [0.85, 1.8, 2.8];
const DRIFT_COLORS: [number, number, number][] = [[0.75, 0.82, 0.9], [0.3, 0.72, 1.0], [1.0, 0.55, 0.14], [0.86, 0.4, 1.0]];
const SURFACE_DOT: Record<string, string> = {
  asphalt: '#7c8388', concrete: '#b9b4a8', parking: '#7c8388', dirt: '#9b7a53', gravel: '#b6a98e', grass: '#6b9a4c',
};

export class RaceSession {
  private container: HTMLElement;
  private data: MapData;
  private graph: RoadGraph;
  private track: Track;
  private playerDef: RacerDef;
  private settings: Settings;
  private callbacks: RaceCallbacks;

  private root!: HTMLElement;
  private world!: RaceWorld;
  private scene!: THREE.Scene;
  private camera!: THREE.PerspectiveCamera;
  private renderer!: THREE.WebGLRenderer;
  private worldLegs: WorldLeg[] = [];
  private pinWorld: Vec2[] = [];
  private racers: Racer[] = [];
  private player!: Racer;
  private minimap!: RaceMinimap;
  private sparks!: SparkSystem;

  // 3D guide arrow overlay (separate scene, rendered on top of the race view).
  private guideScene!: THREE.Scene;
  private guideCam!: THREE.PerspectiveCamera;
  private guideArrow!: THREE.Object3D;
  private guideDir = new THREE.Vector3();
  private guideQ1 = new THREE.Quaternion();
  private guideQ2 = new THREE.Quaternion();
  private viewW = 1280;
  private viewH = 720;

  private state: RaceState = 'loading';
  private paused = false;
  private resultsShown = false;
  private resultSaved = false;
  private countdown = 3;
  private lastCount = 4;
  private elapsed = 0;
  private goFlash = 0;
  private finishDelay = 0;
  private envTime = 0;
  private targetPin = 1;
  private finalOrder: Racer[] | null = null;

  private pressed = new Set<string>();
  private raf = 0;
  private lastFrame = 0;
  private resizeObs: ResizeObserver | null = null;
  private externalOverlayOpen = false;

  private orbit = { yaw: 0, pitch: 0.33, dist: 5.6 };
  private camPos = new THREE.Vector3();
  private camLook = new THREE.Vector3();
  private camSnap = true;
  private dragging = false;
  private dragX = 0;
  private dragY = 0;

  private toastTimer = 0;
  private toastDuration = 1.4;

  private els: Record<string, HTMLElement> = {};

  constructor(container: HTMLElement, data: MapData, graph: RoadGraph, track: Track, playerDef: RacerDef, settings: Settings, callbacks: RaceCallbacks) {
    this.container = container; this.data = data; this.graph = graph; this.track = track;
    this.playerDef = playerDef; this.settings = settings; this.callbacks = callbacks;
  }

  async start(): Promise<void> {
    this.renderTemplate();
    // Let the loading card paint before the heavy world build. Fall back to a timer when rAF is throttled.
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      requestAnimationFrame(() => setTimeout(done, 30));
      setTimeout(done, 140);
    });
    try {
      this.world = new RaceWorld(this.data, this.track);
    } catch (err) {
      this.showFatal(`Could not build the 33610 world. ${err instanceof Error ? err.message : ''}`);
      return;
    }
    try {
      this.scene = this.world.scene;
      this.worldLegs = buildWorldLegs(this.track);
      this.pinWorld = this.track.pins.map((p) => project(p.lat, p.lng));
      this.setupRenderer();
      this.sparks = new SparkSystem(this.scene);
      this.createRacers();
      this.bindUi();
      this.bindKeys();
      this.els['r-loading'].classList.add('hidden');
      this.els['r-hud'].classList.remove('hidden');
      this.minimap = new RaceMinimap(this.els['r-minimap'] as HTMLCanvasElement, this.data, this.track);
      this.buildControlStrip();
      this.resetRace();
      this.lastFrame = performance.now();
      this.raf = requestAnimationFrame(this.loop);
    } catch (err) {
      this.showFatal(`Could not start the renderer. ${err instanceof Error ? err.message : ''}`);
    }
  }

  dispose(): void {
    cancelAnimationFrame(this.raf);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onBlur);
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.resizeObs?.disconnect();
    audio.setEngine(false, 0, 0); audio.setSkid(0);
    if (this.renderer) {
      this.scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.geometry) mesh.geometry.dispose();
        const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
        for (const m of mats) {
          const mm = m as THREE.MeshStandardMaterial;
          mm.map?.dispose();
          if (mm.emissiveMap) mm.emissiveMap.dispose();
          m.dispose();
        }
      });
      if (this.guideScene) {
        this.guideScene.traverse((obj) => {
          const mesh = obj as THREE.Mesh;
          if (mesh.geometry) mesh.geometry.dispose();
          const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
          for (const m of mats) m.dispose();
        });
      }
      this.renderer.dispose();
      this.renderer.forceContextLoss();
    }
    this.container.innerHTML = '';
  }

  // ---------------------------------------------------------------- markup
  private renderTemplate() {
    this.container.innerHTML = `
      <div class="race-root">
        <canvas class="race-canvas" aria-label="Kart racing view"></canvas>
        <div class="race-shade"></div>
        <div class="race-loading" id="r-loading">
          <div class="loader-orbit"><span></span><i></i></div>
          <p class="eyebrow">TAMPA · 33610</p>
          <h2>Building the streets around you</h2>
          <p id="r-loading-text">Laying real roads, buildings, parking lots and elevation…</p>
        </div>
        <div class="race-hud hidden" id="r-hud">
          <div class="hud-tl">
            <div class="hud-card pos-card"><span class="hud-label">POSITION</span><div class="hud-big"><span id="r-pos">1st</span><small>/ 5</small></div></div>
            <div class="hud-card lap-card"><span class="hud-label">LAP</span><div class="hud-big"><span id="r-lap">1</span><small>/ 2</small></div></div>
            <div class="hud-card time-card"><span class="hud-label">TIME</span><div class="hud-time" id="r-time">0:00.000</div><div class="hud-sub" id="r-bestlap">BEST LAP --:--.---</div></div>
          </div>
          <div class="hud-tc">
            <div class="guide">
              <div class="guide-arrow-space" aria-hidden="true"></div>
              <div class="guide-chip"><span class="green-dot"></span><span id="r-next-label">NEXT PIN 2</span><span class="minimap-sep">·</span><span id="r-dist-label">0 m</span></div>
            </div>
          </div>
          <div class="hud-tr">
            <div class="race-title-chip"><span class="race-title-name" id="r-track-name"></span><span class="race-title-sub">TAMPA · 33610</span></div>
            <div class="hud-buttons">
              <button class="chip-btn" id="r-btn-pause" type="button">Pause</button>
              <button class="chip-btn hidden" id="r-btn-sv" type="button">Street View</button>
            </div>
          </div>
          <div class="hud-bl">
            <div class="speedo-card">
              <div class="speedo-main"><span id="r-speed">0</span><small>km/h</small></div>
              <div class="surface-line"><span id="r-surface-dot" class="surface-dot"></span><span id="r-surface">Pavement</span><span id="r-road-name" class="road-name"></span></div>
              <div class="surface-effect" id="r-effect"></div>
            </div>
            <div class="drift-card">
              <div class="drift-head"><span id="r-drift-label">POWER SLIDE</span><span id="r-drift-state">HOLD SHIFT + STEER</span></div>
              <div class="drift-meter"><div class="drift-fill" id="r-drift-fill"></div><div class="drift-ticks"><i></i><i></i><i></i></div></div>
            </div>
          </div>
          <div class="hud-bc">
            <div class="toast" id="r-toast"></div>
            <div class="control-strip" id="r-controls"></div>
          </div>
          <div class="hud-br">
            <div class="minimap-wrap">
              <canvas id="r-minimap" class="minimap-canvas" width="248" height="248"></canvas>
              <div class="minimap-label"><span class="green-dot"></span><span id="r-next-label-b">NEXT PIN 2</span></div>
            </div>
            <div class="view-hint">Drag to look around · Scroll to zoom · <b id="r-camkey">C</b> resets camera</div>
          </div>
          <div class="countdown hidden" id="r-countdown">3</div>
          <div class="boost-banner" id="r-boostbanner">BOOST</div>
        </div>
        <div class="overlay pause-overlay hidden" id="r-pause">
          <div class="overlay-card pause-card">
            <p class="eyebrow">RACE PAUSED</p>
            <h2>Take a breath.</h2>
            <div class="pause-actions">
              <button class="btn primary" id="r-resume" type="button">Resume race</button>
              <button class="btn" id="r-restart" type="button">Restart race</button>
              <button class="btn ghost" id="r-quit" type="button">Quit to tracks</button>
            </div>
            <div class="pause-controls" id="r-pause-controls"></div>
          </div>
        </div>
        <div class="overlay results-overlay hidden" id="r-results"></div>
      </div>`;
    this.root = this.container.querySelector('.race-root') as HTMLElement;
    for (const id of [
      'r-loading', 'r-loading-text', 'r-hud', 'r-pos', 'r-lap', 'r-time', 'r-bestlap', 'r-minimap', 'r-next-label', 'r-dist-label',
      'r-track-name', 'r-btn-pause', 'r-btn-sv', 'r-speed', 'r-surface-dot', 'r-surface', 'r-road-name', 'r-effect',
      'r-drift-label', 'r-drift-state', 'r-drift-fill', 'r-toast', 'r-controls', 'r-camkey', 'r-countdown', 'r-boostbanner',
      'r-pause', 'r-resume', 'r-restart', 'r-quit', 'r-pause-controls', 'r-results',
    ]) this.els[id] = this.root.querySelector(`#${id}`) as HTMLElement;
    this.els['r-track-name'].textContent = this.track.name;
  }

  private showFatal(message: string) {
    const loading = this.root?.querySelector('#r-loading') as HTMLElement | null;
    if (loading) {
      loading.classList.remove('hidden');
      loading.innerHTML = `<div class="fatal"><p class="eyebrow">RACE COULD NOT START</p><h2>Something went wrong.</h2><p>${message}</p><button class="btn primary" id="r-fatal-exit" type="button">Back to tracks</button></div>`;
      loading.querySelector('#r-fatal-exit')?.addEventListener('click', () => this.callbacks.onExit());
    }
  }

  private setupRenderer() {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.6));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    const canvas = this.renderer.domElement;
    canvas.classList.add('race-canvas');
    // Replace the placeholder canvas in the DOM with the renderer canvas.
    const old = this.root.querySelector('canvas.race-canvas');
    if (old) old.replaceWith(canvas);
    this.camera = new THREE.PerspectiveCamera(62, 16 / 9, 0.15, 9000);
    this.setupGuideArrow();
    this.resize();
    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(this.root);
    this.bindPointer(canvas);
  }

  private resize() {
    if (!this.renderer) return;
    const w = Math.max(320, this.root.clientWidth || window.innerWidth);
    const h = Math.max(240, this.root.clientHeight || window.innerHeight);
    this.viewW = w; this.viewH = h;
    this.renderer.setSize(w, h, false);
    if (this.camera) { this.camera.aspect = w / h; this.camera.updateProjectionMatrix(); }
    if (this.guideCam) { this.guideCam.aspect = w / h; this.guideCam.updateProjectionMatrix(); }
  }

  // ---------------------------------------------------------------- 3D guide arrow
  private setupGuideArrow() {
    this.guideScene = new THREE.Scene();
    this.guideCam = new THREE.PerspectiveCamera(30, 16 / 9, 0.1, 20);
    this.guideCam.position.set(0, 0, 5);
    this.guideCam.lookAt(0, 0, 0);

    // Extruded arrow that points along +Y, with real thickness so it reads on all three axes.
    const shape = new THREE.Shape();
    shape.moveTo(0, 0.5);
    shape.lineTo(0.4, 0.06);
    shape.lineTo(0.17, 0.06);
    shape.lineTo(0.17, -0.5);
    shape.lineTo(-0.17, -0.5);
    shape.lineTo(-0.17, 0.06);
    shape.lineTo(-0.4, 0.06);
    shape.closePath();
    const geo = new THREE.ExtrudeGeometry(shape, { depth: 0.16, bevelEnabled: true, bevelThickness: 0.045, bevelSize: 0.04, bevelSegments: 3, curveSegments: 2 });
    geo.translate(0, 0, -0.08);
    const faceMat = new THREE.MeshStandardMaterial({ color: 0xffc81e, emissive: 0x8a5a00, emissiveIntensity: 0.55, metalness: 0.25, roughness: 0.32 });
    const sideMat = new THREE.MeshStandardMaterial({ color: 0xb97400, emissive: 0x4a2a00, emissiveIntensity: 0.5, metalness: 0.3, roughness: 0.45 });
    const mesh = new THREE.Mesh(geo, [faceMat, sideMat]);
    mesh.frustumCulled = false;
    this.guideArrow = mesh;
    this.guideScene.add(mesh);

    const key = new THREE.DirectionalLight(0xffffff, 2.4);
    key.position.set(2.5, 3, 4);
    this.guideScene.add(key);
    const rim = new THREE.DirectionalLight(0xffd27a, 1.1);
    rim.position.set(-3, -2, 2);
    this.guideScene.add(rim);
    this.guideScene.add(new THREE.AmbientLight(0xfff1c4, 0.85));
  }

  private renderFrame() {
    this.renderer.autoClear = true;
    this.renderer.render(this.scene, this.camera);
    if (this.guideScene && this.guideArrow && this.guideArrow.visible) {
      this.renderer.autoClear = false;
      this.renderer.clearDepth();
      this.renderer.render(this.guideScene, this.guideCam);
      this.renderer.autoClear = true;
    }
  }

  /** Aim the floating arrow at the next pin in camera space: roll (left/right), tilt (ahead/behind) and elevation. */
  private updateGuideArrow(pin: Vec2, time: number) {
    const arrow = this.guideArrow;
    if (!arrow) return;
    const r = this.player;
    const pinY = this.world.driveHeight(pin.x, pin.z, r.y) + 1.2;
    this.guideDir.set(pin.x - r.x, pinY - (r.y + 0.8), pin.z - r.z);
    // Camera-local axes: x = right, y = up, z = toward the viewer.
    this.guideQ1.copy(this.camera.quaternion).invert();
    this.guideDir.applyQuaternion(this.guideQ1);
    if (this.guideDir.lengthSq() < 1e-6) return;
    this.guideDir.normalize();
    const horiz = Math.hypot(this.guideDir.x, this.guideDir.y);
    const roll = -Math.atan2(this.guideDir.x, this.guideDir.y);
    const tilt = -clamp(Math.atan2(-this.guideDir.z, horiz), -1.2, 1.2);
    this.guideQ1.setFromAxisAngle(GUIDE_AXIS_X, tilt);
    this.guideQ2.setFromAxisAngle(GUIDE_AXIS_Z, roll);
    arrow.quaternion.copy(this.guideQ2).multiply(this.guideQ1);

    // Keep the arrow at a fixed spot and fixed pixel size at top centre.
    const w = this.viewW, h = this.viewH;
    let px = 92, centre = 58;
    if (w <= 880) { px = 68; centre = 44; }
    if (w <= 640) { px = 56; centre = 35; }
    if (h < 700 && w > 880) { px = 74; centre = 46; }
    const halfH = Math.tan(THREE.MathUtils.degToRad(this.guideCam.fov / 2)) * 5;
    const unitsPerPx = (2 * halfH) / Math.max(1, h);
    const bob = Math.sin(time * 4.4) * 3.2;
    arrow.scale.setScalar(px * unitsPerPx);
    arrow.position.set(0, halfH - (centre + bob) * unitsPerPx, 0);
    arrow.visible = true;
  }

  private hexOf(n: number): string { return '#' + n.toString(16).padStart(6, '0'); }

  private createRacers() {
    const others = RACERS.filter((r) => r.id !== this.playerDef.id);
    // Rotate the AI roster by track so each circuit has a slightly different grid.
    const shift = hashString(this.track.id) % Math.max(1, others.length);
    const rotated = [...others.slice(shift), ...others.slice(0, shift)].slice(0, 4);
    const make = (def: RacerDef, isAI: boolean): Racer => {
      const model = createKartModel({ color: def.kartColor, accent: def.accentColor, number: def.number, isPlayer: !isAI });
      this.scene.add(model.group);
      return {
        def, id: def.id, name: def.name, avatar: def.avatar, color: colorHex(def.kartColor), isAI, x: 0, z: 0, y: 0, vx: 0, vz: 0, vy: 0, vF: 0, heading: 0, speed: 0,
        model, steerInput: 0, steerVisual: 0, wheelSpin: 0, grounded: true,
        drifting: false, driftDir: 0, driftCharge: 0, driftTier: 0,
        boostTimer: 0, boostPower: 0, potholeCooldown: 0, hopCooldown: 0, bumpCooldown: 0,
        shake: 0, offRouteTime: 0, legStartTime: 0, topSpeed: 0, shortcuts: 0,
        finished: false, finishTime: null, lap: 0, lapTimes: [], lapStart: 0,
        nextPin: 1, pinsHit: 1, legIndex: 0, legDist: 0, progress: 0, rank: 1, lastSurface: null, lastLap: null,
        aiLane: 0, aiSkill: 1, aiBase: 27,
      };
    };
    this.racers = [];
    rotated.forEach((def, i) => {
      const r = make(def, true);
      const rng = seededRandom(hashString(this.track.id + def.id) + 11);
      r.aiSkill = 0.94 + rng() * 0.055;
      r.aiBase = 16.6 + def.stats.speed * 0.6 + def.stats.handling * 0.12;
      r.aiLane = [0.55, -0.55, 0.3, -0.3][i % 4];
      this.racers.push(r);
    });
    this.player = make(this.playerDef, false);
    this.racers.push(this.player);
  }

  // ---------------------------------------------------------------- lifecycle
  private resetRace() {
    this.paused = false;
    this.resultsShown = false; this.resultSaved = false; this.finalOrder = null;
    this.state = 'countdown'; this.countdown = 3.0; this.lastCount = 4; this.elapsed = 0; this.goFlash = 0; this.finishDelay = 0;
    this.targetPin = 1; this.envTime = 0;
    this.els['r-pause'].classList.add('hidden');
    this.els['r-results'].classList.add('hidden');
    this.els['r-results'].innerHTML = '';
    this.els['r-countdown'].classList.remove('hidden');
    this.els['r-countdown'].classList.remove('go');
    this.els['r-toast'].classList.remove('show');
    this.toastTimer = 0;
    this.sparks.clear();
    this.pressed.clear();
    this.racers.forEach((r, slot) => {
      const along = 2.0 + slot * 3.0;
      const lateral = [0, 0.8, -0.8, 0.8, -0.8][slot] || 0;
      const leg = this.worldLegs[0];
      const s = sampleLeg(leg, along);
      const nx = -s.tz, nz = s.tx;
      r.x = s.x + nx * lateral; r.z = s.z + nz * lateral; r.y = this.world.driveHeight(r.x, r.z) + 0.1;
      r.heading = Math.atan2(s.tx, s.tz);
      r.vx = 0; r.vz = 0; r.vy = 0; r.vF = 0; r.speed = 0; r.grounded = true;
      r.steerInput = 0; r.steerVisual = 0; r.drifting = false; r.driftDir = 0; r.driftCharge = 0; r.driftTier = 0;
      r.boostTimer = 0; r.boostPower = 0; r.potholeCooldown = 0; r.hopCooldown = 0; r.bumpCooldown = 0; r.shake = 0;
      r.offRouteTime = 0; r.legStartTime = 0; r.topSpeed = 0; r.shortcuts = 0;
      r.finished = false; r.finishTime = null; r.lap = 0; r.lapTimes = []; r.lapStart = 0; r.lastLap = null;
      r.nextPin = 1; r.pinsHit = 1; r.legIndex = 0; r.legDist = along; r.progress = along / Math.max(1, leg.length); r.rank = slot + 1;
      r.lastSurface = null;
      r.model.group.position.set(r.x, r.y, r.z); r.model.group.rotation.set(0, r.heading, 0);
      r.model.setLean(0, 0); r.model.setSteer(0); r.model.setBoost(false); r.model.setSpin(0);
      r.model.shadow.visible = true;
    });
    // The player starts on the back row (slot 4). AI fill slots 0..3, so there is a pack to chase.
    const playerIdx = this.racers.length - 1;
    this.player.legDist = 2.0 + playerIdx * 3.0;
    this.targetPin = 1;
    this.world.setTargetPin(1, 0, this.track.laps);
    for (const v of this.world.pinVisuals) v.group.visible = true;
    this.resetCamera(true);
    this.els['r-countdown'].textContent = '3';
    this.els['r-countdown'].style.opacity = '1';
    this.updateRanks();
    this.updateHud();
  }

  private resetCamera(snap = false) {
    this.orbit.yaw = 0; this.orbit.pitch = 0.33; this.orbit.dist = 5.6;
    if (snap) this.camSnap = true;
  }

  // ---------------------------------------------------------------- input
  private isBoundCode(code: string): boolean {
    return THROTTLE_KEYS.some((a) => this.settings.controls[a] === code);
  }

  private onKeyDown = (e: KeyboardEvent) => {
    if (!this.root || this.state === 'loading' || this.externalOverlayOpen) return;
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (e.code === 'Escape' || e.code === 'KeyP') {
      if (this.state === 'racing' || this.state === 'countdown') {
        if (this.resultsShown) return;
        e.preventDefault();
        this.togglePause();
      }
      return;
    }
    if (this.isBoundCode(e.code)) e.preventDefault();
    if (this.paused || this.state !== 'racing') return;
    this.pressed.add(e.code);
    if (e.repeat) return;
    const c = this.settings.controls;
    if (e.code === c.hop) this.tryHop();
    else if (e.code === c.reset) this.resetToRoad();
    else if (e.code === c.camera) this.resetCamera(false);
  };

  private onKeyUp = (e: KeyboardEvent) => {
    this.pressed.delete(e.code);
  };

  private onBlur = () => { this.pressed.clear(); };

  private onVisibility = () => {
    if (document.hidden && this.state === 'racing' && !this.paused) this.togglePause();
  };

  private bindKeys() {
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  private bindUi() {
    this.els['r-btn-pause'].addEventListener('click', () => this.togglePause());
    this.els['r-resume'].addEventListener('click', () => this.togglePause(false));
    this.els['r-restart'].addEventListener('click', () => { audio.sfx('click'); this.resetRace(); });
    this.els['r-quit'].addEventListener('click', () => { audio.sfx('click'); this.callbacks.onExit(); });
    if (this.callbacks.onOpenStreetView) {
      this.els['r-btn-sv'].classList.remove('hidden');
      this.els['r-btn-sv'].addEventListener('click', () => {
        if (this.paused || this.state !== 'racing') return;
        this.pressed.clear();
        this.externalOverlayOpen = true;
        this.togglePause(true);
        const ll = unproject(this.player.x, this.player.z);
        this.callbacks.onOpenStreetView?.(ll.lat, ll.lng, () => {
          this.externalOverlayOpen = false;
          if (this.paused) this.togglePause(false);
        });
      });
    }
    // Pause while a Street View panel is open via the browser back key / Escape is handled by the overlay itself.
    this.els['r-boostbanner'].style.opacity = '0';
  }

  private buildControlStrip() {
    const c = this.settings.controls;
    this.els['r-controls'].innerHTML = `
      <span><b>${keyLabel(c.accelerate)}</b> Throttle</span><span><b>${keyLabel(c.brake)}</b> Brake / reverse</span>
      <span><b>${keyLabel(c.left)} ${keyLabel(c.right)}</b> Steer</span><span><b>${keyLabel(c.hop)}</b> Hop</span>
      <span><b>${keyLabel(c.drift)}</b> Power slide</span><span><b>${keyLabel(c.reset)}</b> Reset</span>`;
    this.els['r-camkey'].textContent = keyLabel(c.camera);
    this.els['r-pause-controls'].innerHTML = THROTTLE_KEYS.map((a) => {
      const labels: Record<string, string> = { accelerate: 'Throttle', brake: 'Brake / reverse', left: 'Steer left', right: 'Steer right', hop: 'Hop', drift: 'Power slide', reset: 'Reset to road', camera: 'Reset camera' };
      return `<div><span>${labels[a]}</span><kbd>${keyLabel(c[a])}</kbd></div>`;
    }).join('') + '<p>Hold a slide with steering to charge it. Release for a mini-turbo. Potholes hurt more at speed; hop over them.</p>';
  }

  private togglePause(force?: boolean) {
    if (this.state !== 'racing' && this.state !== 'countdown') return;
    const next = force ?? !this.paused;
    if (next === this.paused) return;
    this.paused = next;
    this.pressed.clear();
    this.els['r-pause'].classList.toggle('hidden', !this.paused);
    if (this.paused) {
      audio.setEngine(false, 0, 0); audio.setSkid(0);
    }
  }

  private bindPointer(canvas: HTMLCanvasElement) {
    canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      this.dragging = true; this.dragX = e.clientX; this.dragY = e.clientY;
      canvas.setPointerCapture(e.pointerId);
      canvas.classList.add('grabbing');
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!this.dragging) return;
      const dx = e.clientX - this.dragX, dy = e.clientY - this.dragY;
      this.dragX = e.clientX; this.dragY = e.clientY;
      this.orbit.yaw -= dx * 0.0052;
      this.orbit.pitch = clamp(this.orbit.pitch + dy * 0.004, 0.045, 1.25);
    });
    const release = (e: PointerEvent) => {
      if (!this.dragging) return;
      this.dragging = false;
      try { canvas.releasePointerCapture(e.pointerId); } catch { /* already released */ }
      canvas.classList.remove('grabbing');
    };
    canvas.addEventListener('pointerup', release);
    canvas.addEventListener('pointercancel', release);
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.orbit.dist = clamp(this.orbit.dist + e.deltaY * 0.012, 3.8, 28);
    }, { passive: false });
    canvas.addEventListener('dblclick', () => this.resetCamera(false));
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  // ---------------------------------------------------------------- update loop
  private loop = (now: number) => {
    this.raf = requestAnimationFrame(this.loop);
    const dt = Math.min(0.05, Math.max(0, (now - this.lastFrame) / 1000));
    this.lastFrame = now;
    if (this.paused) {
      this.renderFrame();
      return;
    }
    this.envTime += dt;
    if (this.toastTimer > 0) {
      this.toastTimer -= dt;
      if (this.toastTimer <= 0) this.els['r-toast'].classList.remove('show');
    }
    if (this.goFlash > 0) {
      this.goFlash -= dt;
      if (this.goFlash <= 0) this.els['r-countdown'].classList.add('hidden');
    }
    if (this.state === 'countdown') {
      this.updateCountdown(dt);
      this.updateCamera(dt);
    } else if (this.state === 'racing') {
      this.elapsed += dt;
      this.updatePlayer(dt);
      this.updateAIs(dt);
      this.updateRanks();
      this.updateParticles(dt);
      this.updateCamera(dt);
      this.updateAudio(true);
    } else if (this.state === 'finished') {
      this.updatePlayerFinished(dt);
      this.updateAIsFinished(dt);
      this.updateParticles(dt);
      this.updateCamera(dt);
      this.updateAudio(false);
      this.finishDelay -= dt;
      if (this.finishDelay <= 0 && !this.resultsShown) this.showResults();
    }
    this.world.animatePins(this.envTime, this.targetPin);
    this.world.followCamera(this.camera.position);
    this.world.updateSun(this.player);
    this.updateHud();
    this.renderFrame();
  };

  private updateCountdown(dt: number) {
    this.countdown -= dt;
    const n = Math.max(1, Math.ceil(this.countdown));
    if (n !== this.lastCount) {
      this.lastCount = n;
      if (this.countdown > 0) {
        this.els['r-countdown'].textContent = String(n);
        this.els['r-countdown'].classList.remove('hidden');
        this.els['r-countdown'].classList.remove('go');
        this.els['r-countdown'].style.opacity = '1';
        this.els['r-countdown'].animate([{ transform: 'scale(1.45)', opacity: 0.25 }, { transform: 'scale(1)', opacity: 1 }], { duration: 280, easing: 'ease-out' });
        audio.sfx('count');
      }
    }
    if (this.countdown <= 0) {
      this.state = 'racing';
      this.elapsed = 0;
      this.goFlash = 0.85;
      this.els['r-countdown'].textContent = 'GO!';
      this.els['r-countdown'].classList.add('go');
      this.els['r-countdown'].classList.remove('hidden');
      this.els['r-countdown'].animate([{ transform: 'scale(1.55)', opacity: 0.2 }, { transform: 'scale(1)', opacity: 1 }], { duration: 300, easing: 'ease-out' });
      audio.sfx('go');
      this.showToast('ALL PINS IN ORDER · MIND THE POTHOLES', 1.9);
    }
    // Idle engine during the countdown.
    audio.setEngine(true, 0, 0); audio.setSkid(0);
    for (const r of this.racers) { r.y = this.world.driveHeight(r.x, r.z, r.y) + 0.1; r.model.group.position.set(r.x, r.y, r.z); }
  }

  private updateAudio(racing: boolean) {
    const p = this.player;
    const cap = this.playerMaxSpeed(p);
    audio.setEngine(racing, clamp(Math.abs(p.vF) / cap, 0, 1.2), p.grounded ? (this.keyDown('accelerate') ? 1 : 0) : 0);
    let skid = 0;
    if (racing && p.grounded) {
      if (p.drifting) skid = 0.55 + Math.min(0.45, Math.abs(p.steerInput) * 0.3);
      else if (p.lastSurface && !p.lastSurface.onPavement && Math.abs(p.vF) > 5) skid = 0.14;
    }
    audio.setSkid(skid);
  }

  private updateParticles(dt: number) {
    this.sparks.update(dt);
  }

  // ---------------------------------------------------------------- player physics
  private keyDown(action: (typeof THROTTLE_KEYS)[number]): boolean {
    return this.pressed.has(this.settings.controls[action]);
  }

  /** Top speed in m/s. 23 to 27 m/s is about 83 to 97 km/h, a real racing-kart top speed. */
  private playerMaxSpeed(r: Racer): number {
    return 22 + r.def.stats.speed * 0.95;
  }

  private effectiveSurface(r: Racer, sq: SurfaceQuery) {
    const off = (r.def.stats.offroad - 3) * 0.035;
    const rough = sq.surface === 'grass' || sq.surface === 'dirt' || sq.surface === 'gravel';
    const speedMul = rough ? clamp(sq.speedMul + off * 1.9, 0.45, 1.05) : sq.speedMul;
    const gripMul = rough ? clamp(sq.grip + off * 1.3, 0.42, 1.0) : sq.grip;
    return { speedMul, gripMul };
  }

  private tryHop() {
    const p = this.player;
    if (this.state !== 'racing' || p.finished || !p.grounded || p.hopCooldown > 0) return;
    p.vy = 3.6; p.grounded = false; p.hopCooldown = 0.25;
    audio.sfx('hop');
    for (let i = 0; i < 5; i++) this.sparks.spawn(p.x + (Math.random() - 0.5) * 1.2, p.y + 0.15, p.z + (Math.random() - 0.5) * 1.2, (Math.random() - 0.5) * 2, 0.8 + Math.random(), (Math.random() - 0.5) * 2, 0.35, [0.7, 0.68, 0.6]);
  }

  private resetToRoad() {
    const p = this.player;
    if (this.state !== 'racing' || p.finished) return;
    const leg = this.worldLegs[p.legIndex];
    const near = this.world.nearestOnLeg(p.legIndex, p.x, p.z);
    const s = sampleLeg(leg, leg.cum[Math.max(0, near.index - 1)]);
    p.x = s.x; p.z = s.z; p.y = this.world.driveHeight(s.x, s.z) + 0.1;
    p.heading = Math.atan2(s.tx, s.tz);
    p.vx = 0; p.vz = 0; p.vF = 0; p.vy = 0; p.grounded = true; p.steerInput = 0; p.steerVisual = 0;
    p.drifting = false; p.driftCharge = 0; p.driftTier = 0; p.boostTimer = 0; p.boostPower = 0; p.bumpCooldown = 0;
    this.showToast('RESET TO STANDARD ROUTE', 1.2);
  }

  private updatePlayer(dt: number) {
    this.stepPlayer(this.player, dt, true);
    if (this.state !== 'racing') return;
    this.checkPlayerCheckpoint();
    this.updatePlayerProgress();
  }

  private stepPlayer(r: Racer, dt: number, allowInput: boolean) {
    const c = this.settings.controls;
    const playing = allowInput && this.state === 'racing' && !r.finished;
    const throttle = playing && this.pressed.has(c.accelerate) ? 1 : 0;
    const brake = playing && this.pressed.has(c.brake) ? 1 : 0;
    const rawSteer = playing ? (this.pressed.has(c.right) ? 1 : 0) - (this.pressed.has(c.left) ? 1 : 0) : 0;
    const driftHeld = playing && this.pressed.has(c.drift);
    const stats = r.def.stats;

    r.steerInput += (rawSteer - r.steerInput) * Math.min(1, dt * 12);
    r.potholeCooldown = Math.max(0, r.potholeCooldown - dt);
    r.hopCooldown = Math.max(0, r.hopCooldown - dt);
    r.bumpCooldown = Math.max(0, r.bumpCooldown - dt);
    r.shake = Math.max(0, r.shake - dt * 2.6);
    r.boostTimer = Math.max(0, r.boostTimer - dt);
    if (r.boostTimer <= 0) r.boostPower = 0;

    let fx = Math.sin(r.heading), fz = Math.cos(r.heading);
    let rx = Math.cos(r.heading), rz = -Math.sin(r.heading);
    let vF = r.vx * fx + r.vz * fz;
    let vL = r.vx * rx + r.vz * rz;

    // Drift start condition: holding slide + steering at speed while grounded.
    if (playing && !r.drifting && driftHeld && r.grounded && Math.abs(vF) > 5.5 && Math.abs(rawSteer) > 0.2) {
      r.drifting = true; r.driftDir = Math.sign(rawSteer); r.driftCharge = 0; r.driftTier = 0;
      audio.sfx('driftTier');
    }
    if (r.drifting && (!driftHeld || Math.abs(vF) < 4)) {
      this.releaseDrift(r);
    }

    const sq = this.world.surfaceAt(r.x, r.z, r.y);
    r.lastSurface = sq;
    const eff = this.effectiveSurface(r, sq);
    const boosting = r.boostTimer > 0;
    const baseCap = this.playerMaxSpeed(r);
    const speedCap = baseCap * eff.speedMul + (boosting ? r.boostPower : 0);
    const accel = (6.8 + stats.acceleration * 1.05) * (boosting ? 1.55 : 1) * Math.min(1, eff.speedMul + 0.15);

    // Longitudinal forces.
    if (throttle > 0) {
      if (vF < -0.4) vF += 14 * dt;
      else {
        const t = clamp(vF / speedCap, 0, 1);
        vF += accel * (1 - 0.76 * t * t) * dt;
      }
    } else if (brake > 0) {
      if (vF > 0.6) vF -= 16 * dt;
      else {
        vF -= accel * 0.55 * dt;
        if (vF < -6.5) vF = -6.5;
      }
    } else {
      const coast = 1.3 + Math.abs(vF) * 0.18 + sq.drag * 16;
      vF -= Math.sign(vF) * Math.min(Math.abs(vF), coast * dt);
    }
    if (boosting && vF >= -0.4) vF += accel * 0.85 * dt;
    if (vF > speedCap) vF -= (vF - speedCap) * Math.min(1, 2.6 * dt);
    if (vF < -6.5) vF = -6.5;

    // Steering + drift. Karts turn tight like real go karts, even at speed, so right-angle street corners are easy.
    const speedFrac = clamp(Math.abs(vF) / baseCap, 0, 1.15);
    const turnRate = (2.95 + stats.handling * 0.2) * (r.drifting ? 1.28 : 1);
    const steerAuthority = clamp(Math.abs(vF) / 3, 0, 1) * (1 - 0.08 * Math.min(1, speedFrac));
    let yawRate = 0;
    if (r.drifting && r.grounded) {
      const into = r.steerInput * r.driftDir;
      const mult = 1.08 + 0.34 * clamp(into, -1, 1);
      // Positive steer input means right. In this world, a right turn lowers heading.
      yawRate = -r.driftDir * turnRate * mult * steerAuthority;
      r.heading += yawRate * dt;
    } else if (r.grounded) {
      yawRate = -r.steerInput * turnRate * steerAuthority * Math.sign(vF || 1);
      r.heading += yawRate * dt;
    } else {
      // A little air steering for control while hopping.
      yawRate = -r.steerInput * turnRate * 0.42 * dt;
      r.heading += yawRate;
    }

    // Lateral grip; a slide keeps more sideways speed so the kart visibly drifts.
    let grip = 10.8 + stats.handling * 0.7;
    grip *= eff.gripMul;
    if (r.drifting) grip *= 0.33;
    if (!r.grounded) grip *= 0.2;
    vL *= Math.exp(-grip * dt);

    // Rebuild world velocity in the new heading frame.
    fx = Math.sin(r.heading); fz = Math.cos(r.heading);
    rx = Math.cos(r.heading); rz = -Math.sin(r.heading);
    r.vx = fx * vF + rx * vL; r.vz = fz * vF + rz * vL;
    r.x += r.vx * dt; r.z += r.vz * dt;
    r.vF = vF;

    // Vertical motion: follow terrain unless hopping.
    const groundY = this.world.driveHeight(r.x, r.z, r.y) + 0.1;
    if (!r.grounded) {
      r.vy -= 19.6 * dt;
      r.y += r.vy * dt;
      if (r.y <= groundY) {
        r.y = groundY;
        if (r.vy < -3) { audio.sfx('land'); r.shake = Math.max(r.shake, 0.14); }
        r.vy = 0; r.grounded = true;
      }
    } else {
      r.y = groundY;
    }

    // Drift charge + release boost.
    if (r.drifting && r.grounded) {
      r.driftCharge = Math.min(3.4, r.driftCharge + dt * (0.9 + 0.22 * Math.abs(r.steerInput)));
      let tier = 0;
      if (r.driftCharge >= DRIFT_TIERS[2]) tier = 3; else if (r.driftCharge >= DRIFT_TIERS[1]) tier = 2; else if (r.driftCharge >= DRIFT_TIERS[0]) tier = 1;
      if (tier > r.driftTier) {
        r.driftTier = tier;
        audio.sfx('driftTier');
        this.showToast(['', 'BLUE SPARKS', 'ORANGE SPARKS', 'PURPLE SPARKS'][tier], 0.9, ['', 'blue', 'orange', 'purple'][tier]);
      }
    }

    // Mapped speed humps: a small hop and a speed loss.
    if (r.grounded && r.bumpCooldown <= 0 && Math.abs(vF) > 4 && this.world.bumpAt(r.x, r.z)) {
      r.bumpCooldown = 0.9;
      vF *= 0.9;
      r.vx *= 0.9; r.vz *= 0.9; r.vF = vF;
      r.vy = 1.6; r.grounded = false; r.y += 0.03;
      r.shake = Math.max(r.shake, 0.3);
      audio.sfx('bump');
      this.showToast('SPEED HUMP', 0.85, 'warn');
    }

    // Building, street-object and interstate barrier collisions.
    const bHit = this.world.resolveBuildings(r.x, r.z, r.y + 0.45, 0.62);
    const pHit = this.world.resolveProps(r.x, r.z, 0.62, r.y);
    const wHit = this.world.resolveBarriers(r.x, r.z, 0.62, r.y);
    let hit = bHit.depth >= pHit.depth ? bHit : pHit;
    if (wHit.depth > hit.depth) hit = wHit;
    if (hit.hit) {
      r.x += hit.nx * hit.depth; r.z += hit.nz * hit.depth;
      const inward = r.vx * hit.nx + r.vz * hit.nz;
      if (inward < 0) {
        r.vx -= inward * hit.nx; r.vz -= inward * hit.nz;
        const curF = r.vx * fx + r.vz * fz;
        const newF = curF * 0.65;
        r.vx += fx * (newF - curF); r.vz += fz * (newF - curF);
        r.vF = newF;
      }
      if (r.shake < 0.2) {
        r.shake = 0.32;
        audio.sfx('bump');
        this.showToast(hit.name ? `BUMP · ${hit.name.toUpperCase().slice(0, 26)}` : 'BUMP · BUILDING', 1.0, 'warn');
      }
    }

    // Keep the kart inside the loaded map.
    const b = this.data.meta.bbox;
    const margin = 12;
    const bx0 = project(this.data.meta.bbox.north, b.west).x, bx1 = project(this.data.meta.bbox.north, b.east).x;
    const west = Math.min(bx0, bx1) + margin, east = Math.max(bx0, bx1) - margin;
    const south = Math.min(project(b.south, this.data.meta.origin.lon).z, project(b.north, this.data.meta.origin.lon).z) + margin;
    const north = Math.max(project(b.south, this.data.meta.origin.lon).z, project(b.north, this.data.meta.origin.lon).z) - margin;
    if (r.x < west) { r.x = west; r.vx = Math.max(0, r.vx); }
    if (r.x > east) { r.x = east; r.vx = Math.min(0, r.vx); }
    if (r.z < south) { r.z = south; r.vz = Math.max(0, r.vz); }
    if (r.z > north) { r.z = north; r.vz = Math.min(0, r.vz); }

    // Pothole impacts: gentle at low speed, much harsher when fast.
    if (r.grounded && r.potholeCooldown <= 0 && Math.abs(r.vF) > 3.2) {
      const ph = this.world.potholeAt(r.x, r.z);
      if (ph) {
        const impact = clamp(Math.abs(r.vF) / 19, 0, 1.5);
        r.potholeCooldown = 0.55;
        if (Math.abs(r.vF) > 6) {
          const cut = 0.05 + 0.075 * impact;
          vF = r.vF * (1 - cut);
          vL += (Math.random() > 0.5 ? 1 : -1) * (0.9 + 2.6 * impact);
          r.heading += (Math.random() > 0.5 ? 1 : -1) * 0.018 * impact;
          r.vx = Math.sin(r.heading) * vF + Math.cos(r.heading) * vL;
          r.vz = Math.cos(r.heading) * vF - Math.sin(r.heading) * vL;
          r.vF = vF;
          if (impact > 0.35) { r.vy = 1.5 + 1.7 * impact; r.grounded = false; r.y += 0.04; }
          r.shake = Math.max(r.shake, 0.34 + impact * 0.55);
          audio.sfx('pothole');
          const lost = Math.round(Math.abs(r.vF) * cut * 3.6);
          this.showToast(`POTHOLE · -${lost} km/h · ${impact > 0.85 ? 'HARD HIT' : 'ROUGH'}`, 1.15, 'warn');
          for (let i = 0; i < 7; i++) this.sparks.spawn(r.x, r.y + 0.2, r.z, (Math.random() - 0.5) * 5, 1 + Math.random() * 2.4, (Math.random() - 0.5) * 5, 0.45, [0.55, 0.48, 0.38]);
        } else {
          r.shake = Math.max(r.shake, 0.14);
          audio.sfx('bump');
          this.showToast('LOW-SPEED BUMP', 0.8, 'warn');
        }
      }
    }

    // Light contact with other karts keeps the pack from stacking up.
    if (allowInput) {
      for (const o of this.racers) {
        if (o === r) continue;
        const dx = r.x - o.x, dz = r.z - o.z;
        const d2 = dx * dx + dz * dz;
        const minD = 1.1;
        if (d2 > 1e-6 && d2 < minD * minD) {
          const d = Math.sqrt(d2), push = (minD - d) * 0.5;
          const nx = dx / d, nz = dz / d;
          r.x += nx * push; r.z += nz * push;
          o.x -= nx * push * (o.isAI ? 1 : 0); o.z -= nz * push * (o.isAI ? 1 : 0);
          const rel = r.vx * nx + r.vz * nz;
          if (rel < 0) { r.vx -= rel * nx * 0.7; r.vz -= rel * nz * 0.7; }
        }
      }
    }
    r.vx = clamp(r.vx, -60, 60); r.vz = clamp(r.vz, -60, 60);

    // Visual model.
    const speedNow = Math.hypot(r.vx, r.vz);
    r.topSpeed = Math.max(r.topSpeed, speedNow);
    r.wheelSpin += (vF / KART_WHEEL_R) * dt;
    r.model.group.position.set(r.x, r.y, r.z);
    r.model.group.rotation.set(0, r.heading, 0);
    r.model.setSpin(r.wheelSpin);
    const steerVis = -r.steerInput * 0.42 + (r.drifting ? -r.driftDir * 0.16 : 0);
    r.steerVisual += (steerVis - r.steerVisual) * Math.min(1, dt * 12);
    r.model.setSteer(r.steerVisual);
    const leanRoll = r.drifting ? -r.driftDir * 0.085 : -r.steerInput * 0.035 * Math.min(1, speedFrac * 1.4);
    const leanPitch = r.grounded ? (brake > 0 && vF > 1 ? 0.035 : throttle > 0 ? -0.018 * (1 - speedFrac) : 0) : (r.vy > 0 ? -0.05 : 0.04);
    r.model.setLean(leanRoll + (r.drifting ? Math.sin(this.envTime * 9) * 0.012 : 0), leanPitch);
    r.model.setBoost(boosting, boosting ? r.boostPower / 5 : 0);
    if (boosting) {
      const fwdX = Math.sin(r.heading), fwdZ = Math.cos(r.heading);
      for (let i = 0; i < 2; i++) {
        const spd = 3 + Math.random() * 3;
        this.sparks.spawn(r.x - fwdX * 0.72 + (Math.random() - 0.5) * 0.3, r.y + 0.45, r.z - fwdZ * 0.72 + (Math.random() - 0.5) * 0.3, -fwdX * spd + (Math.random() - 0.5) * 1.2, 0.4 + Math.random() * 1.2, -fwdZ * spd + (Math.random() - 0.5) * 1.2, 0.28, i === 0 ? [0.3, 0.64, 1.0] : [1.0, 0.72, 0.3]);
      }
    }
    // Drift sparks from the rear wheels.
    if (r.drifting && r.grounded) {
      const col = DRIFT_COLORS[r.driftTier];
      for (let k = 0; k < 2; k++) {
        const side = k === 0 ? 1 : -1;
        const ox = r.x + rx * 0.42 * side - fx * 0.42, oz = r.z + rz * 0.42 * side - fz * 0.42;
        this.sparks.spawn(ox, r.y + 0.1, oz, -fx * 2 + rx * side * (1 + Math.random() * 2) + (Math.random() - 0.5), 0.7 + Math.random() * 1.6, -fz * 2 + rz * side * (1 + Math.random() * 2) + (Math.random() - 0.5), 0.3 + Math.random() * 0.15, col);
      }
    }
    // A little dust off the pavement.
    if (!sq.onPavement && r.grounded && speedNow > 6 && Math.random() < 0.55) {
      this.sparks.spawn(r.x - fx * 0.6, r.y + 0.15, r.z - fz * 0.6, (Math.random() - 0.5) * 2.2, 0.6 + Math.random() * 1.2, (Math.random() - 0.5) * 2.2, 0.45, sq.surface === 'grass' ? [0.32, 0.44, 0.2] : [0.5, 0.4, 0.27]);
    }
  }

  private releaseDrift(r: Racer) {
    if (!r.drifting) return;
    const charge = r.driftCharge, tier = r.driftTier, grounded = r.grounded;
    r.drifting = false; r.driftCharge = 0; r.driftTier = 0; r.driftDir = 0;
    if (grounded && charge >= DRIFT_TIERS[0] && tier > 0) {
      const dur = [0, 0.62, 1.0, 1.5][tier];
      const power = [0, 2.2, 2.9, 3.8][tier];
      r.boostTimer = Math.max(r.boostTimer, dur); r.boostPower = Math.max(r.boostPower, power);
      audio.sfx('boost');
      r.shake = Math.max(r.shake, 0.15 + tier * 0.05);
      this.showToast(`${tier === 3 ? 'PURPLE' : tier === 2 ? 'ORANGE' : 'BLUE'} MINI-TURBO`, 1.3, ['', 'blue', 'orange', 'purple'][tier]);
    }
  }

  private updatePlayerProgress() {
    const r = this.player;
    if (r.finished) { r.progress = this.track.laps * this.track.pins.length; return; }
    const legLen = this.track.legs[r.legIndex]?.distance || 1;
    const pin = this.pinWorld[r.nextPin];
    const d = Math.hypot(r.x - pin.x, r.z - pin.z);
    const frac = clamp(1 - d / legLen, 0, 1);
    r.progress = r.lap * this.track.pins.length + (r.pinsHit - 1) + frac;
    const near = this.world.nearestOnLeg(r.legIndex, r.x, r.z);
    if (near.dist > 20) r.offRouteTime += 1 / 60; else r.offRouteTime = Math.max(0, r.offRouteTime - 1 / 60 * 0.6);
  }

  private checkPlayerCheckpoint() {
    const r = this.player, n = this.track.pins.length, pinIdx = r.nextPin;
    const pin = this.pinWorld[pinIdx];
    const dx = r.x - pin.x, dz = r.z - pin.z;
    if (dx * dx + dz * dz > 17.5 * 17.5) return;
    const leg = this.track.legs[r.legIndex];
    const legTime = this.elapsed - r.legStartTime;
    let shortcut = false;
    if (r.offRouteTime > 1.0 && leg.distance > 80 && legTime > 2.0 && legTime < leg.distance / 17.5) {
      shortcut = true;
      r.shortcuts++;
      r.boostTimer = Math.max(r.boostTimer, 0.75); r.boostPower = Math.max(r.boostPower, 2.2);
      r.shake = Math.max(r.shake, 0.2);
      audio.sfx('boost');
      this.showToast('SHORTCUT LINE · MINI-BOOST', 1.9, 'green');
    }
    if (pinIdx === 0) {
      // Lap complete.
      const lapTime = this.elapsed - r.lapStart;
      r.lapTimes.push(lapTime); r.lastLap = lapTime; r.lapStart = this.elapsed;
      r.lap += 1;
      if (r.lap >= this.track.laps) {
        this.finishPlayer();
        return;
      }
      r.pinsHit = 1; r.nextPin = 1; r.legIndex = 0; r.offRouteTime = 0; r.legStartTime = this.elapsed;
      this.targetPin = 1; this.world.setTargetPin(1, r.lap, this.track.laps);
      if (!shortcut) {
        audio.sfx('lap');
        this.showToast(`LAP ${r.lap} DONE · ${formatTime(lapTime)} · LAP ${r.lap + 1} OF ${this.track.laps}`, 2.2, 'green');
      }
    } else {
      r.pinsHit = pinIdx + 1;
      r.nextPin = (pinIdx + 1) % n;
      r.legIndex = (r.nextPin - 1 + n) % n;
      r.offRouteTime = 0; r.legStartTime = this.elapsed;
      this.targetPin = r.nextPin; this.world.setTargetPin(r.nextPin, r.lap, this.track.laps);
      if (!shortcut) {
        audio.sfx('checkpoint');
        if (r.nextPin === 0) this.showToast(`ALL PINS CLEARED · RETURN TO START`, 1.8, 'green');
        else this.showToast(`PIN ${pinIdx + 1} / ${n} CLEARED`, 1.2, 'green');
      }
    }
  }

  private finishPlayer() {
    const r = this.player;
    if (this.state !== 'racing') return;
    r.finished = true; r.finishTime = this.elapsed; r.lap = this.track.laps; r.progress = this.track.laps * this.track.pins.length;
    r.drifting = false; r.driftCharge = 0; r.driftTier = 0; r.boostTimer = 0; r.boostPower = 0;
    this.state = 'finished'; this.finishDelay = 1.25;
    this.finalOrder = this.computeOrder();
    this.pressed.clear();
    audio.setEngine(false, 0, 0); audio.setSkid(0);
    this.showToast('RACE COMPLETE', 2.2, 'gold');
  }

  private updatePlayerFinished(dt: number) {
    const r = this.player;
    // Coast to a stop after the flag.
    const fx = Math.sin(r.heading), fz = Math.cos(r.heading);
    let vF = r.vx * fx + r.vz * fz;
    vF -= Math.sign(vF) * Math.min(Math.abs(vF), (2.5 + Math.abs(vF) * 0.18) * dt);
    r.vx = fx * vF; r.vz = fz * vF; r.vF = vF;
    r.x += r.vx * dt; r.z += r.vz * dt;
    r.y = this.world.driveHeight(r.x, r.z, r.y) + 0.1;
    r.model.group.position.set(r.x, r.y, r.z); r.model.group.rotation.set(0, r.heading, 0);
    r.model.setBoost(false); r.model.setSteer(r.steerVisual);
    if (r.drifting) this.releaseDrift(r);
  }

  // ---------------------------------------------------------------- AI
  private updateAIs(dt: number) {
    const p = this.player;
    const n = this.track.pins.length;
    const avgLeg = this.track.length / n;
    for (const r of this.racers) {
      if (!r.isAI) continue;
      if (r.finished) { this.coastAI(r, dt); continue; }
      const leg = this.worldLegs[r.legIndex];
      const speed = Math.max(6, r.speed);
      const look = 4.5 + speed * 0.5;
      let target = sampleLeg(leg, r.legDist + look);
      // On a sharp corner the far target cuts across the grass. Use a nearer point then.
      if (!this.world.surfaceAt((r.x + target.x) * 0.5, (r.z + target.z) * 0.5).onPavement) {
        target = sampleLeg(leg, r.legDist + look * 0.45);
      }
      const lane = r.aiLane;
      const tx = target.x - target.tz * lane, tz = target.z + target.tx * lane;
      const desired = Math.atan2(tx - r.x, tz - r.z);
      const diff = angleDelta(r.heading, desired);
      const maxTurn = (3.2 + r.def.stats.handling * 0.12) * dt * (0.86 + 0.14 * clamp(speed / 20, 0, 1));
      r.heading += clamp(diff, -maxTurn, maxTurn);
      let targetSpeed = r.aiBase * r.aiSkill;
      // Anticipate bends ahead.
      const s1 = sampleLeg(leg, r.legDist + 8), s2 = sampleLeg(leg, r.legDist + 28);
      const bend = Math.abs(angleDelta(Math.atan2(s1.tx, s1.tz), Math.atan2(s2.tx, s2.tz)));
      targetSpeed *= 1 - Math.min(0.44, bend * 0.4);
      targetSpeed *= 1 - Math.min(0.28, Math.abs(diff) * 0.36);
      // Off-road penalty if they cut a corner badly.
      const sq = this.world.surfaceAt(r.x, r.z, r.y);
      if (!sq.onPavement) targetSpeed *= clamp(0.62 + r.def.stats.offroad * 0.035, 0.62, 0.86);
      // Gentle rubber band keeps the pack close and the race exciting.
      const gapMeters = (p.progress - r.progress) * avgLeg;
      if (gapMeters > 22) targetSpeed *= 1 + Math.min(0.085, (gapMeters - 22) / 480);
      else if (gapMeters < -26) targetSpeed *= 1 - Math.min(0.065, (-gapMeters - 26) / 650);
      targetSpeed = clamp(targetSpeed, 8, 27);
      const accel = 7 + r.def.stats.acceleration * 0.8;
      r.speed += clamp(targetSpeed - r.speed, -13 * dt, accel * dt);
      const fx = Math.sin(r.heading), fz = Math.cos(r.heading);
      r.x += fx * r.speed * dt; r.z += fz * r.speed * dt;
      const aiWall = this.world.resolveBarriers(r.x, r.z, 0.62, r.y);
      if (aiWall.hit) { r.x += aiWall.nx * aiWall.depth; r.z += aiWall.nz * aiWall.depth; }
      r.vF = r.speed; r.vx = fx * r.speed; r.vz = fz * r.speed;
      r.legDist += r.speed * dt;
      r.y = this.world.driveHeight(r.x, r.z, r.y) + 0.1;
      r.wheelSpin += (r.speed / KART_WHEEL_R) * dt;
      r.model.group.position.set(r.x, r.y, r.z); r.model.group.rotation.set(0, r.heading, 0);
      r.model.setSpin(r.wheelSpin); r.model.setSteer(clamp(diff * 0.9, -0.42, 0.42));
      r.model.setLean(-clamp(diff, -0.5, 0.5) * 0.11, 0);
      r.model.setBoost(false);
      if (r.legDist >= leg.length) {
        r.legDist -= leg.length;
        // Complete this leg's pin.
        const pinIdx = (r.legIndex + 1) % n;
        r.nextPin = (pinIdx + 1) % n;
        r.legIndex = (r.legIndex + 1) % n;
        r.pinsHit = pinIdx + 1;
        r.offRouteTime = 0;
        if (pinIdx === 0) {
          const lapTime = this.elapsed - r.lapStart;
          r.lapTimes.push(lapTime); r.lapStart = this.elapsed;
          r.lap += 1;
          r.pinsHit = 1;
          if (r.lap >= this.track.laps) {
            r.finished = true; r.finishTime = this.elapsed; r.progress = this.track.laps * n;
          }
        }
      }
      if (!r.finished) r.progress = r.lap * n + r.legIndex + clamp(r.legDist / Math.max(1, leg.length), 0, 1);
      // AI sound-free dust when on rough surfaces.
      if (!sq.onPavement && Math.random() < 0.18) this.sparks.spawn(r.x - fx, r.y + 0.12, r.z - fz, (Math.random() - 0.5) * 1.6, 0.5 + Math.random(), (Math.random() - 0.5) * 1.6, 0.4, [0.42, 0.38, 0.26]);
    }
  }

  private coastAI(r: Racer, dt: number) {
    r.speed = Math.max(0, r.speed - 8 * dt);
    const fx = Math.sin(r.heading), fz = Math.cos(r.heading);
    r.x += fx * r.speed * dt; r.z += fz * r.speed * dt;
    r.y = this.world.driveHeight(r.x, r.z, r.y) + 0.1;
    r.wheelSpin += (r.speed / KART_WHEEL_R) * dt;
    r.model.group.position.set(r.x, r.y, r.z); r.model.group.rotation.set(0, r.heading, 0);
    r.model.setSpin(r.wheelSpin); r.model.setSteer(0); r.model.setLean(0, 0.02); r.model.setBoost(false);
  }

  private updateAIsFinished(dt: number) {
    for (const r of this.racers) if (r.isAI) this.coastAI(r, dt);
  }

  private computeOrder(): Racer[] {
    return [...this.racers].sort((a, b) => {
      if (a.finished && b.finished) return (a.finishTime ?? Infinity) - (b.finishTime ?? Infinity);
      if (a.finished) return -1;
      if (b.finished) return 1;
      return b.progress - a.progress;
    });
  }

  private updateRanks() {
    const order = this.computeOrder();
    order.forEach((r, i) => { r.rank = i + 1; });
  }

  // ---------------------------------------------------------------- camera
  private updateCamera(dt: number) {
    const p = this.player;
    const fovBoost = p.boostTimer > 0 ? 7 : 0;
    const speedFrac = clamp(Math.abs(p.vF) / this.playerMaxSpeed(p), 0, 1);
    const targetFov = 60 + speedFrac * 6 + fovBoost;
    this.camera.fov += (targetFov - this.camera.fov) * Math.min(1, dt * 5);
    this.camera.updateProjectionMatrix();

    const h = p.heading + Math.PI + this.orbit.yaw;
    const horiz = Math.cos(this.orbit.pitch) * this.orbit.dist;
    let dx = p.x + Math.sin(h) * horiz;
    let dz = p.z + Math.cos(h) * horiz;
    let dy = p.y + 0.85 + Math.sin(this.orbit.pitch) * this.orbit.dist;
    const minY = this.world.driveHeight(dx, dz, p.y) + 0.9;
    if (dy < minY) dy = minY;
    // Slight look-ahead in the direction of travel.
    const fx = Math.sin(p.heading), fz = Math.cos(p.heading);
    const lx = p.x + fx * Math.min(4, Math.abs(p.vF) * 0.08) + p.vx * 0.05;
    const lz = p.z + fz * Math.min(4, Math.abs(p.vF) * 0.08) + p.vz * 0.05;
    const ly = p.y + 0.72;

    const shake = p.shake;
    const sx = shake > 0 ? (Math.random() - 0.5) * shake * 0.8 : 0;
    const sy = shake > 0 ? (Math.random() - 0.5) * shake * 0.65 : 0;
    const sz = shake > 0 ? (Math.random() - 0.5) * shake * 0.8 : 0;

    if (this.camSnap) {
      this.camPos.set(dx, dy, dz); this.camLook.set(lx, ly, lz); this.camSnap = false;
    } else {
      const k = 1 - Math.exp(-dt * 11);
      this.camPos.x += (dx - this.camPos.x) * k; this.camPos.y += (dy - this.camPos.y) * k; this.camPos.z += (dz - this.camPos.z) * k;
      const k2 = 1 - Math.exp(-dt * 14);
      this.camLook.x += (lx - this.camLook.x) * k2; this.camLook.y += (ly - this.camLook.y) * k2; this.camLook.z += (lz - this.camLook.z) * k2;
    }
    this.camera.position.set(this.camPos.x + sx, this.camPos.y + sy, this.camPos.z + sz);
    this.camera.lookAt(this.camLook.x + sx * 0.4, this.camLook.y + sy * 0.4, this.camLook.z + sz * 0.4);
  }

  // ---------------------------------------------------------------- HUD
  private showToast(message: string, duration = 1.4, kind = '') {
    const el = this.els['r-toast'];
    if (!el) return;
    el.textContent = message;
    el.className = 'toast show ' + kind;
    this.toastTimer = duration; this.toastDuration = duration;
  }

  private updateHud() {
    if (!this.els['r-hud'] || this.state === 'loading') return;
    const r = this.player, total = this.track.laps, n = this.track.pins.length;
    const e = this.els;
    e['r-pos'].textContent = ordinal(r.rank);
    e['r-lap'].textContent = String(Math.min(total, r.finished ? total : r.lap + 1));
    (e['r-lap'].nextElementSibling as HTMLElement).textContent = `/ ${total}`;
    e['r-time'].textContent = formatTime(r.finished ? r.finishTime ?? this.elapsed : this.elapsed);
    e['r-bestlap'].textContent = r.lapTimes.length ? `BEST LAP ${formatTime(Math.min(...r.lapTimes))}` : 'BEST LAP --:--.---';
    e['r-next-label'].textContent = this.targetPin === 0 ? 'NEXT · FINISH' : `NEXT · PIN ${this.targetPin + 1}`;
    const pin = this.pinWorld[this.targetPin];
    e['r-dist-label'].textContent = `${Math.round(Math.hypot(r.x - pin.x, r.z - pin.z))} m`;
    const nextPinLabel = e['r-next-label'].textContent || '';
    const pinLabelB = e['r-next-label-b'];
    if (pinLabelB) pinLabelB.textContent = nextPinLabel;
    // Yellow 3D guide arrow: points at the next pin in 3D from the chase camera.
    this.updateGuideArrow(pin, this.envTime);

    const kmh = Math.round(Math.abs(r.vF) * 3.6);
    e['r-speed'].textContent = String(kmh);
    const sq = r.lastSurface;
    if (sq) {
      e['r-surface-dot'].style.background = SURFACE_DOT[sq.surface] || '#7c8388';
      e['r-surface'].textContent = sq.label;
      e['r-road-name'].textContent = sq.onRoad && sq.roadIndex >= 0 ? `· ${this.world.getRoadName(sq.roadIndex)}` : '';
      const eff = this.effectiveSurface(r, sq);
      let effect = '';
      if (sq.surface === 'grass' || sq.surface === 'dirt' || sq.surface === 'gravel') {
        effect = `Off-road · speed ${Math.round(eff.speedMul * 100)}% · grip ${Math.round(eff.gripMul * 100)}%`;
      } else if (sq.construction) {
        effect = 'Construction zone · patched surface · grip -10% · speed -3%';
      } else if (sq.surface === 'parking') {
        effect = 'Asphalt lot · speed 95% · watch for kerbs and buildings';
      } else if (sq.discolor > 0.55) {
        effect = `Worn pavement · ${Math.round(sq.discolor * 100)}% patchwork · grip -${Math.round((1 - eff.gripMul) * 100)}% · potholes ${sq.potholeRate.toFixed(1)}/100m`;
      } else {
        effect = `Potholes ${sq.potholeRate.toFixed(1)}/100m · ${sq.potholeRate > 0.6 ? 'rough at speed' : 'mostly clean line'}`;
      }
      e['r-effect'].textContent = effect;
    }

    // Drift / boost meter.
    const fill = e['r-drift-fill'];
    const charge = r.drifting ? r.driftCharge : 0;
    const pct = clamp(charge / DRIFT_TIERS[2], 0, 1) * 100;
    fill.style.width = `${pct}%`;
    fill.className = 'drift-fill' + (r.drifting ? ` active tier-${Math.max(1, r.driftTier)}` : '');
    if (r.boostTimer > 0) {
      e['r-drift-label'].textContent = 'MINI-TURBO';
      e['r-drift-state'].textContent = `BOOST ${r.boostTimer.toFixed(1)}s`;
      e['r-boostbanner'].style.opacity = '1';
      e['r-boostbanner'].textContent = 'BOOST';
    } else if (r.drifting) {
      e['r-drift-label'].textContent = 'POWER SLIDE';
      e['r-drift-state'].textContent = r.driftTier === 0 ? 'CHARGING…' : ['', 'BLUE READY', 'ORANGE READY', 'PURPLE READY'][r.driftTier];
      e['r-boostbanner'].style.opacity = '0';
    } else {
      e['r-drift-label'].textContent = 'POWER SLIDE';
      e['r-drift-state'].textContent = `HOLD ${keyLabel(this.settings.controls.drift).toUpperCase()} + STEER`;
      e['r-boostbanner'].style.opacity = '0';
    }

    // Minimap.
    if (this.minimap) {
      const markers: MinimapRacer[] = this.racers.map((x) => ({
        x: x.x, z: x.z, heading: x.heading, name: x.name, avatar: x.avatar, color: x.color, isPlayer: !x.isAI,
      }));
      this.minimap.draw(markers, this.targetPin, r.legIndex, this.envTime);
    }
  }

  // ---------------------------------------------------------------- results
  private buildResult(): RaceResult {
    const order = this.finalOrder || this.computeOrder();
    const r = this.player, n = this.track.pins.length;
    const rows: RaceResultRow[] = order.map((x, i) => ({
      position: i + 1, name: x.name, avatar: x.avatar, color: x.color, isPlayer: !x.isAI,
      time: x.finishTime, isFinished: x.finished, racerId: x.def.id,
    }));
    const bestLap = r.lapTimes.length ? Math.min(...r.lapTimes) : null;
    return {
      trackId: this.track.id, racerId: this.playerDef.id, position: r.rank, totalTime: r.finishTime ?? this.elapsed,
      bestLap, lapTimes: [...r.lapTimes], shortcuts: r.shortcuts, topSpeed: r.topSpeed * 3.6, rows,
    };
  }

  private showResults() {
    this.resultsShown = true;
    const res = this.buildResult();
    if (!this.resultSaved) { this.resultSaved = true; this.callbacks.onFinish(res); }
    const favorite = this.callbacks.isFavorite?.() ?? false;
    const rating = this.callbacks.getRating?.() ?? 0;
    const placeWord = res.position === 1 ? 'Winner!' : res.position <= 3 ? 'On the podium.' : 'Good run.';
    const medal = res.position === 1 ? 'gold' : res.position === 2 ? 'silver' : res.position === 3 ? 'bronze' : '';
    const rowsHtml = res.rows.map((row) => `
      <div class="result-row ${row.isPlayer ? 'me' : ''}">
        <span class="result-pos">${row.position}</span>
        <img class="result-avatar" src="${row.avatar}" alt="" style="border-color:${row.color}" />
        <span class="result-name">${row.name}${row.isPlayer ? ' <em>YOU</em>' : ''}</span>
        <span class="result-time">${row.time != null ? formatTime(row.time) : '<small>ON TRACK</small>'}</span>
      </div>`).join('');
    const lapsHtml = res.lapTimes.map((t, i) => `<span>L${i + 1} <b>${formatTime(t)}</b></span>`).join('');
    const confetti = Array.from({ length: 36 }, (_, i) => `<i style="--x:${(i * 37) % 100}%;--d:${(i % 9) * 0.18}s;--c:${['#e9c26b', '#4df28a', '#e85d4a', '#4db7ff', '#f3f1e6'][i % 5]};--r:${(i % 2 ? 1 : -1) * (18 + (i * 13) % 50)}deg"></i>`).join('');
    const overlay = this.els['r-results'];
    overlay.innerHTML = `
      <div class="results-confetti" aria-hidden="true">${confetti}</div>
      <div class="overlay-card results-card">
        <div class="results-head">
          <div>
            <p class="eyebrow">RACE COMPLETE · ${this.track.name.toUpperCase()}</p>
            <h2><span class="place-medal ${medal}">${ordinal(res.position)}</span> ${placeWord}</h2>
            <p class="results-sub">${this.playerDef.name} · ${this.playerDef.title} · ${this.data.meta.title}</p>
          </div>
          <div class="results-stats">
            <div><span>TOTAL</span><b>${formatTime(res.totalTime)}</b></div>
            <div><span>BEST LAP</span><b>${res.bestLap != null ? formatTime(res.bestLap) : '--'}</b></div>
            <div><span>TOP SPEED</span><b>${Math.round(res.topSpeed)} <small>km/h</small></b></div>
            <div><span>SHORTCUTS</span><b>${res.shortcuts}</b></div>
          </div>
        </div>
        <div class="results-body">
          <div class="results-table">
            <div class="result-row head"><span class="result-pos">POS</span><span></span><span class="result-name">RACER</span><span class="result-time">TIME</span></div>
            ${rowsHtml}
            <div class="results-laps">${lapsHtml}</div>
          </div>
          <aside class="results-side">
            <div class="rate-box">
              <span class="hud-label">RANK THIS TRACK</span>
              <div class="stars" id="res-stars" role="group" aria-label="Track rating">
                ${[1, 2, 3, 4, 5].map((s) => `<button type="button" class="star ${s <= rating ? 'on' : ''}" data-star="${s}" aria-label="${s} star${s > 1 ? 's' : ''}">★</button>`).join('')}
              </div>
              <button type="button" class="fav-btn ${favorite ? 'on' : ''}" id="res-fav">${favorite ? '♥ Saved to favorites' : '♡ Save to favorites'}</button>
            </div>
            <div class="results-actions">
              <button class="btn primary" id="res-tracks" type="button">Track list</button>
              <button class="btn" id="res-again" type="button">Race again</button>
            </div>
            <p class="results-foot">Your best lap this race: <b>${res.bestLap != null ? formatTime(res.bestLap) : '--'}</b></p>
          </aside>
        </div>
      </div>`;
    overlay.classList.remove('hidden');
    overlay.querySelector('#res-tracks')?.addEventListener('click', () => { audio.sfx('click'); this.callbacks.onExit(); });
    overlay.querySelector('#res-again')?.addEventListener('click', () => { audio.sfx('select'); this.resetRace(); });
    overlay.querySelectorAll<HTMLButtonElement>('.star').forEach((btn) => {
      btn.addEventListener('click', () => {
        const s = Number(btn.dataset.star || 0);
        this.callbacks.onRate?.(s);
        overlay.querySelectorAll<HTMLButtonElement>('.star').forEach((b) => b.classList.toggle('on', Number(b.dataset.star) <= s));
        audio.sfx('select');
      });
    });
    overlay.querySelector('#res-fav')?.addEventListener('click', (ev) => {
      const now = this.callbacks.onToggleFavorite?.() ?? false;
      const b = ev.currentTarget as HTMLButtonElement;
      b.classList.toggle('on', now); b.textContent = now ? '♥ Saved to favorites' : '♡ Save to favorites';
      audio.sfx('select');
    });
  }
}

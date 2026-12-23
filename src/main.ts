import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import '@fontsource/barlow-condensed/600.css';
import '@fontsource/barlow-condensed/700.css';
import '@fontsource/barlow-condensed/800.css';
import '@fontsource/barlow-condensed/900.css';
import './styles.css';

import type { ActionName, MapData, Profile, RacerDef, ScreenName, Settings, Track } from './types';
import { RoadGraph } from './map/graph';
import { clamp, formatDistance, formatTime, project, projectLngLat, unproject } from './map/geo';
import { loadGoogleMaps, googleMapsKey, onGoogleAuthFailure, type GoogleMapsState } from './map/google';
import { applyGooglePlaces, loadGooglePlacesCache, type PlacesStatus } from './map/places';
import { buildBuiltinTracks, RACERS, racerById } from './data/tracks';
import {
  ACTION_META, DEFAULT_CONTROLS, keyLabel, loadCustomTracks, loadProfile, loadSettings, saveCustomTracks,
  saveProfile, saveSettings,
} from './state';
import { audio } from './game/audio';
import { RaceSession, type RaceResult } from './game/race';
import { TrackEditorScreen } from './editor';

// ------------------------------------------------------------------ app state

let data: MapData;
let graph: RoadGraph;
let builtinTracks: Track[] = [];
let customTracks: Track[] = [];
let settings: Settings;
let profile: Profile;
let googleState: GoogleMapsState = { ready: false, reason: 'Google Maps is still loading.' };
let placesState: PlacesStatus = { active: false, loaded: 0, matched: 0, added: 0, generated: '', searchCount: 0 };

let app!: HTMLElement;
let topbar!: HTMLElement;
let view!: HTMLElement;
let navigationEl!: HTMLElement;

let currentScreen: ScreenName = 'home';
let race: RaceSession | null = null;
let editor: TrackEditorScreen | null = null;
let editTrackId: string | null = null;
let tracksFilter: 'all' | 'favorites' | 'builtin' | 'custom' = 'all';
let settingsTab: 'controls' | 'audio' | 'about' = 'controls';
let listeningAction: ActionName | null = null;
let captureHandler: ((e: KeyboardEvent) => void) | null = null;
let appToastTimer = 0;

const thumbCache = new Map<string, string>();

function esc(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

function allTracks(): Track[] { return [...builtinTracks, ...customTracks]; }
function selectedRacer(): RacerDef { return racerById(profile.racerId); }
function hexOf(n: number): string { return '#' + n.toString(16).padStart(6, '0'); }

function navIcon(name: string): string {
  const paths: Record<string, string> = {
    wheel: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3.2"/><path d="M12 3v5.8M4.2 16.2l5-2.8M19.8 16.2l-5-2.8"/>',
    flag: '<path d="M5 21V4m0 0h11l-2 4 2 4H5"/><path d="M3 21h6"/>',
    pin: '<path d="M12 21s7-6.1 7-11a7 7 0 1 0-14 0c0 4.9 7 11 7 11Z"/><circle cx="12" cy="10" r="2.4"/>',
    chart: '<path d="M4 20V10m6 10V4m6 16v-7m5 7H2"/>',
    sliders: '<path d="M4 6h10m4 0h2M4 12h4m4 0h8M4 18h12m4 0h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
    arrow: '<path d="M5 12h14m-6-6 6 6-6 6"/>',
    heart: '<path d="M12 20s-7-4.4-7-9.4A3.9 3.9 0 0 1 12 8a3.9 3.9 0 0 1 7 2.6c0 5-7 9.4-7 9.4Z"/>',
  };
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || ''}</svg>`;
}

// ------------------------------------------------------------------ boot

function boot() {
  app = document.querySelector('#app') as HTMLElement;
  app.innerHTML = `
    <div class="splash">
      <div class="splash-mark">${navIcon('wheel')}</div>
      <p class="eyebrow">TAMPA · FLORIDA · 33610</p>
      <h1>GRID<span>LINE</span></h1>
      <p class="splash-copy">Loading real streets, buildings and elevation for the 33610 demo zone…</p>
      <div class="splash-bar"><i></i></div>
      <p class="splash-foot">Built from live map data · No install needed</p>
    </div>`;
  void loadEverything();
}

async function loadEverything() {
  try {
    const [res, placesCache] = await Promise.all([
      fetch('/data/tampa33610.json'),
      loadGooglePlacesCache(),
    ]);
    if (!res.ok) throw new Error(`Map data request failed (${res.status})`);
    data = await res.json() as MapData;
    // Cached Google Places data names the buildings along the built-in circuits and adds
    // blocks where Google lists a place that OpenStreetMap does not map yet.
    if (placesCache && placesCache.places.length) {
      const merged = applyGooglePlaces(data, placesCache.places);
      placesState = {
        active: true, loaded: placesCache.places.length, matched: merged.matched, added: merged.added,
        generated: placesCache.meta?.generated || '', searchCount: placesCache.meta?.searchCount || 0,
      };
    }
    graph = new RoadGraph(data);
    builtinTracks = buildBuiltinTracks(graph);
    settings = loadSettings();
    profile = loadProfile();
    customTracks = loadCustomTracks();
    if (!RACERS.some((r) => r.id === profile.racerId)) profile.racerId = RACERS[0].id;
    audio.setMusicVolume(settings.musicVolume);
    audio.setSfxVolume(settings.sfxVolume);
    buildShell();
    go('home');
    void loadGoogleMaps().then((state) => { googleState = state; updateTopbarRig(); });
    onGoogleAuthFailure(() => {
      googleState = { ready: false, reason: 'Google Maps refused the API key. Check billing, API restrictions and allowed sites.' };
      updateTopbarRig();
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    app.innerHTML = `<div class="splash"><div class="splash-mark">!</div><p class="eyebrow">STARTUP ERROR</p><h1>Could not load the map.</h1><p class="splash-copy">${esc(message)}</p><button class="btn primary" id="splash-retry" type="button">Try again</button></div>`;
    app.querySelector('#splash-retry')?.addEventListener('click', () => boot());
  }
}

function buildShell() {
  app.innerHTML = `
    <header class="topbar" id="topbar">
      <button class="brand" type="button" data-go="home" aria-label="GRIDLINE home">
        <span class="brand-mark">${navIcon('wheel')}</span>
        <span class="brand-text"><b>GRID<span>LINE</span></b><i>TAMPA · 33610</i></span>
      </button>
      <nav class="main-nav" id="main-nav" aria-label="Main navigation">
        <button type="button" data-go="home" data-nav="home">Drive</button>
        <button type="button" data-go="racers" data-nav="racers">Racers</button>
        <button type="button" data-go="tracks" data-nav="tracks">Tracks</button>
        <button type="button" data-go="editor" data-nav="editor">Track Lab</button>
        <button type="button" data-go="settings" data-nav="settings">Settings</button>
      </nav>
      <div class="topbar-right">
        <span class="zip-chip"><i></i>33610 DEMO</span>
        <button class="rig-chip" type="button" data-go="racers" aria-label="Change racer">
          <img id="top-rig-avatar" alt="" />
          <span><small>YOUR RIG</small><b id="top-rig-name">Ace · 07</b></span>
        </button>
      </div>
    </header>
    <main class="view" id="view" tabindex="-1"></main>
    <div class="app-toast" id="app-toast" role="status" aria-live="polite"></div>`;
  topbar = app.querySelector('#topbar') as HTMLElement;
  view = app.querySelector('#view') as HTMLElement;
  navigationEl = app.querySelector('#main-nav') as HTMLElement;
  // Delegate on the whole app so [data-go] buttons on any page work, not only in the top bar.
  app.addEventListener('click', (e) => {
    const target = (e.target as HTMLElement).closest<HTMLElement>('[data-go]');
    if (!target) return;
    audio.unlock();
    audio.sfx('click');
    go(target.dataset.go as ScreenName);
  });
  window.addEventListener('pointerdown', () => {
    audio.unlock();
    audio.setMusicVolume(settings.musicVolume);
    audio.setSfxVolume(settings.sfxVolume);
  });
  window.addEventListener('keydown', () => audio.unlock());
  updateTopbarRig();
}

function updateTopbarRig() {
  const r = selectedRacer();
  const av = document.querySelector('#top-rig-avatar') as HTMLImageElement | null;
  const nm = document.querySelector('#top-rig-name') as HTMLElement | null;
  if (av) { av.src = r.avatar; av.style.borderColor = hexOf(r.kartColor); }
  if (nm) nm.textContent = `${r.name} · ${r.number}`;
}

function setActiveNav(screen: ScreenName) {
  navigationEl.querySelectorAll<HTMLElement>('[data-nav]').forEach((b) => b.classList.toggle('active', b.dataset.nav === screen));
}

function showAppToast(message: string, ms = 3200) {
  const el = document.querySelector('#app-toast') as HTMLElement | null;
  if (!el) return;
  el.textContent = message; el.classList.add('show');
  if (appToastTimer) window.clearTimeout(appToastTimer);
  appToastTimer = window.setTimeout(() => el.classList.remove('show'), ms);
}

// ------------------------------------------------------------------ navigation

function disposeRace() {
  if (race) { race.dispose(); race = null; }
  app.classList.remove('race-mode');
}
function disposeEditor() {
  if (editor) { editor.destroy(); editor = null; }
  app.classList.remove('editor-mode');
}
function stopCapture() {
  if (captureHandler) window.removeEventListener('keydown', captureHandler, true);
  captureHandler = null; listeningAction = null;
}

function go(screen: ScreenName) {
  stopCapture();
  disposeRace();
  disposeEditor();
  currentScreen = screen;
  app.classList.remove('race-mode', 'editor-mode');
  view.className = `view view-${screen}`;
  topbar.classList.remove('hidden');
  setActiveNav(screen);
  window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
  switch (screen) {
    case 'home': renderHome(); break;
    case 'racers': renderRacers(); break;
    case 'tracks': renderTracks(); break;
    case 'editor': renderEditor(); break;
    case 'settings': renderSettings(); break;
  }
  updateTopbarRig();
}

// ------------------------------------------------------------------ home

function renderHome() {
  const rig = selectedRacer();
  const faveId = profile.favorites[0];
  const fave = allTracks().find((t) => t.id === faveId) || builtinTracks[0];
  const favCount = profile.favorites.filter((id) => allTracks().some((t) => t.id === id)).length;
  view.innerHTML = `
    <section class="home">
      <div class="home-hero">
        <div class="hero-copy">
          <p class="eyebrow live"><i></i>TAMPA, FLORIDA · 33610 DEMO</p>
          <h1>Your city.<br /><em>Full throttle.</em></h1>
          <p class="hero-lede">A kart racer built from the real streets of east Tampa. Real roads, real slopes, real parking lots. Drift behind the Hard Rock, cut through the Fairgrounds, and turn up to twenty pins into your own circuit.</p>
          <div class="hero-cta">
            <button class="btn primary big" type="button" data-go="racers">Enter the grid ${navIcon('arrow')}</button>
            <button class="btn ghost big" type="button" data-go="editor">Open Track Lab</button>
          </div>
          <div class="hero-meta">
            <div><b>${builtinTracks.length}</b><span>built-in circuits</span></div>
            <div><b>${data.roads.length.toLocaleString('en-US')}</b><span>real road segments</span></div>
            <div><b>${data.buildings.length.toLocaleString('en-US')}</b><span>real buildings</span></div>
            <div><b>5</b><span>racers per grid</span></div>
          </div>
        </div>
        <div class="hero-visual">
          <div class="hero-frame">
            <div class="hero-fallback">
              <div class="hf-sun"></div><div class="hf-road"></div><div class="hf-skyline"></div>
              <div class="hf-word">33610</div>
            </div>
            <img src="/images/hero.png" alt="A go-kart racing on a real 33610 street" onerror="this.style.display='none'" />
            <div class="hero-tag top"><span>REAL STREETS</span><b>Tampa · 33610</b></div>
            <div class="hero-tag bottom"><span>YOUR RIG</span><b>${esc(rig.name)} · #${rig.number}</b><img src="${rig.avatar}" alt="" /></div>
          </div>
          <div class="hero-float">
            <div class="hf-head"><span class="eyebrow">FAVORITE CIRCUIT</span><span class="hf-pill">${fave.badge}</span></div>
            <b>${esc(fave.name)}</b>
            <span>${formatDistance(fave.length)} · ${fave.pins.length} pins · ${fave.laps} lap${fave.laps > 1 ? 's' : ''}</span>
            <button class="text-link" type="button" data-go="tracks">View all tracks ${navIcon('arrow')}</button>
          </div>
        </div>
      </div>

      <section class="feature-grid">
        <article class="feature-card">
          <span class="feature-no">01</span>
          <div class="feature-icon">${navIcon('pin')}</div>
          <h3>Real roads. Real slopes.</h3>
          <p>Every circuit follows streets, service lanes and parking lots in 33610. Elevation comes from real terrain samples, so hills and dips change how the kart loads up through a corner.</p>
          <div class="feature-tags"><span>OpenStreetMap roads</span><span>Copernicus elevation</span></div>
        </article>
        <article class="feature-card">
          <span class="feature-no">02</span>
          <div class="feature-icon">${navIcon('wheel')}</div>
          <h3>Drive it like a kart.</h3>
          <p>Hop over potholes. Hold a power slide to charge blue, orange or purple sparks. Release for a mini-turbo. Grass, dirt, parking lots and patched pavement each change your grip and top speed.</p>
          <div class="feature-tags"><span>Grip model</span><span>Pothole physics</span><span>Drift boosts</span></div>
        </article>
        <article class="feature-card">
          <span class="feature-no">03</span>
          <div class="feature-icon">${navIcon('flag')}</div>
          <h3>Pins in. Shortcuts out.</h3>
          <p>Build a lap from up to twenty road pins in Track Lab. Pins mark checkpoints, not walls. Find a faster line through a lot or a side road and the race rewards you with a shortcut boost.</p>
          <div class="feature-tags"><span>Up to 20 pins</span><span>Shortcut boost</span><span>Saved locally</span></div>
        </article>
      </section>

      <section class="home-strip">
        <div class="strip-copy">
          <p class="eyebrow">RACE NIGHT IN EAST TAMPA</p>
          <h2>Three ways to learn 33610.</h2>
          <p>Start with a quick spin behind the casino. Step up to the Fairgrounds figure-eight. Then take on the long loop that links both to Orient Road and Hillsborough Avenue.</p>
        </div>
        <div class="strip-tracks">
          ${builtinTracks.map((t, i) => `
            <button class="strip-track" type="button" data-go="tracks">
              <img src="${trackThumb(t)}" alt="" />
              <span class="strip-no">0${i + 1}</span>
              <b>${esc(t.name)}</b>
              <small>${formatDistance(t.length)} · ${t.badge}</small>
            </button>`).join('')}
        </div>
      </section>

      <section class="home-bottom">
        <div class="hb-card">
          <img src="${rig.avatar}" alt="" class="hb-avatar" style="border-color:${hexOf(rig.kartColor)}" />
          <div><span class="eyebrow">CURRENT RACER</span><b>${rig.name} · ${rig.title}</b><p>${rig.blurb}</p></div>
          <button class="btn small" type="button" data-go="racers">Change racer</button>
        </div>
        <div class="hb-stats">
          <div><span class="eyebrow">YOUR RECORD</span><b>${profile.races} race${profile.races === 1 ? '' : 's'} · ${profile.wins} win${profile.wins === 1 ? '' : 's'}</b></div>
          <div><span class="eyebrow">FAVORITES</span><b>${favCount} saved circuit${favCount === 1 ? '' : 's'}</b></div>
          <div><span class="eyebrow">CUSTOM TRACKS</span><b>${customTracks.length} built in Track Lab</b></div>
        </div>
      </section>
    </section>`;
}

// ------------------------------------------------------------------ racer select

function statRow(label: string, value: number, color: string): string {
  return `<div class="stat-row"><span>${label}</span><div class="stat-pips">${[1, 2, 3, 4, 5].map((n) => `<i class="${n <= value ? 'on' : ''}" style="--c:${color}"></i>`).join('')}</div></div>`;
}

function renderRacers() {
  const rig = selectedRacer();
  view.innerHTML = `
    <section class="page racers-page">
      <header class="page-head">
        <div>
          <p class="eyebrow">STEP 01 · CHOOSE YOUR KART</p>
          <h1>Pick your driver.</h1>
          <p class="lede">Six classic go-karts, one simple black stick-figure driver. The balance underneath is what changes how each kart attacks the street.</p>
        </div>
        <div class="page-head-aside">
          <div class="rig-preview">
            <img src="${rig.avatar}" alt="" style="border-color:${hexOf(rig.kartColor)}" />
            <div><small>SELECTED</small><b>${rig.name} · #${rig.number}</b><span>${rig.title}</span></div>
          </div>
        </div>
      </header>
      <div class="racer-grid">
        ${RACERS.map((r) => {
          const c = hexOf(r.kartColor);
          const on = r.id === profile.racerId;
          return `
            <button class="racer-card ${on ? 'selected' : ''}" type="button" data-racer="${r.id}" aria-pressed="${on}" style="--kart:${c}">
              <div class="racer-card-top">
                <img class="racer-avatar" src="${r.avatar}" alt="${r.name} profile avatar" />
                <div class="racer-plate"><small>KART</small><b>#${r.number}</b><i style="background:${c}"></i></div>
              </div>
              <div class="racer-title"><h3>${r.name}</h3><span>${r.title}</span></div>
              <p class="racer-blurb">${r.blurb}</p>
              <div class="stat-list">
                ${statRow('Speed', r.stats.speed, c)}
                ${statRow('Acceleration', r.stats.acceleration, c)}
                ${statRow('Handling', r.stats.handling, c)}
                ${statRow('Weight', r.stats.weight, c)}
                ${statRow('Off-road', r.stats.offroad, c)}
              </div>
              <div class="racer-select-row"><span class="radio-dot"></span><b>${on ? 'Selected' : 'Choose ' + r.name}</b></div>
            </button>`;
        }).join('')}
      </div>
      <div class="page-foot-cta">
        <button class="btn ghost" type="button" data-go="home">← Back</button>
        <p>Racer choice is saved in this browser.</p>
        <button class="btn primary" type="button" data-go="tracks">Choose a track ${navIcon('arrow')}</button>
      </div>
    </section>`;
  view.querySelectorAll<HTMLButtonElement>('[data-racer]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.racer || 'ace';
      if (profile.racerId === id) return;
      profile.racerId = id; saveProfile(profile);
      audio.sfx('select');
      renderRacers(); updateTopbarRig();
    });
  });
}

// ------------------------------------------------------------------ track thumbnails

function trackThumb(track: Track): string {
  const key = `${track.id}:${track.length}:${track.legs.length}:${track.pins.length}:${track.pins[0]?.lat}:${track.pins[0]?.lng}`;
  const cached = thumbCache.get(key);
  if (cached) return cached;
  const W = 640, H = 300;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const ctx = c.getContext('2d')!;
  const legs = track.legs.map((l) => l.points.map((p) => project(p.lat, p.lng)));
  const pins = track.pins.map((p) => project(p.lat, p.lng));
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const leg of legs) for (const p of leg) { if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x; if (p.z < minZ) minZ = p.z; if (p.z > maxZ) maxZ = p.z; }
  if (!Number.isFinite(minX)) { minX = -500; maxX = 500; minZ = -500; maxZ = 500; }
  const padM = 130;
  const bw = Math.max(200, maxX - minX + padM * 2), bh = Math.max(160, maxZ - minZ + padM * 2);
  const scale = Math.min(W / bw, H / bh);
  const cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2;
  // World x grows to the west, so flip x to keep east on the right (north up).
  const sx = (x: number) => -(x - cx) * scale + W / 2;
  const sy = (z: number) => -(z - cz) * scale + H / 2;

  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#1a3328'); bg.addColorStop(0.55, '#12241c'); bg.addColorStop(1, '#0b1511');
  ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
  // Grid.
  ctx.strokeStyle = 'rgba(160,200,174,0.07)'; ctx.lineWidth = 1;
  for (let i = 0; i < 24; i++) { const gx = (i * 37) % W + 0.5; ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, H); ctx.stroke(); }
  for (let i = 0; i < 12; i++) { const gy = i * 29 + 0.5; ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(W, gy); ctx.stroke(); }
  // Context roads near the route.
  const maxXW = cx + W / 2 / scale, minXW = cx - W / 2 / scale, maxZW = cz + H / 2 / scale, minZW = cz - H / 2 / scale;
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  const drawContext = (major: boolean) => {
    for (const r of data.roads) {
      const isMajor = /^(motorway|trunk|primary|secondary|tertiary)/.test(r[2]);
      if (isMajor !== major) continue;
      if (r[2] === 'service') continue;
      let inside = false, started = false;
      ctx.beginPath();
      for (const pt of r[10]) {
        const p = projectLngLat(pt);
        if (p.x >= minXW && p.x <= maxXW && p.z >= minZW && p.z <= maxZW) inside = true;
        if (!started) { ctx.moveTo(sx(p.x), sy(p.z)); started = true; } else ctx.lineTo(sx(p.x), sy(p.z));
      }
      if (!inside) continue;
      ctx.strokeStyle = major ? 'rgba(185,170,128,0.42)' : 'rgba(158,184,166,0.2)';
      ctx.lineWidth = major ? 3.2 : 1.7;
      ctx.stroke();
    }
  };
  drawContext(false); drawContext(true);
  // Area patches for a hint of land use.
  ctx.fillStyle = 'rgba(5,10,8,0.35)'; ctx.fillRect(0, H - 70, W, 70);

  // Route.
  const n = legs.length;
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < n; i++) {
      const pts = legs[i]; if (!pts.length) continue;
      const closing = i === n - 1 && n > 2;
      if (pass === 0) { ctx.setLineDash([]); continue; }
      ctx.beginPath();
      pts.forEach((p, k) => { if (k === 0) ctx.moveTo(sx(p.x), sy(p.z)); else ctx.lineTo(sx(p.x), sy(p.z)); });
      ctx.save();
      ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      ctx.setLineDash(closing ? [7, 6] : []);
      ctx.strokeStyle = 'rgba(5,10,8,0.9)'; ctx.lineWidth = 9; ctx.stroke();
      ctx.strokeStyle = closing ? '#45dccf' : '#f4c456'; ctx.lineWidth = 4.2;
      ctx.shadowColor = closing ? 'rgba(69,220,207,0.75)' : 'rgba(244,196,86,0.8)'; ctx.shadowBlur = 8; ctx.stroke();
      ctx.restore();
    }
    if (pass === 0) {
      // Draw casing first for every leg.
      for (let i = 0; i < n; i++) {
        const pts = legs[i]; if (!pts.length) continue;
        ctx.beginPath();
        pts.forEach((p, k) => { if (k === 0) ctx.moveTo(sx(p.x), sy(p.z)); else ctx.lineTo(sx(p.x), sy(p.z)); });
        ctx.setLineDash(i === n - 1 && n > 2 ? [7, 6] : []);
        ctx.lineJoin = 'round'; ctx.lineCap = 'round';
        ctx.strokeStyle = 'rgba(5,10,8,0.9)'; ctx.lineWidth = 9; ctx.stroke();
      }
    }
  }
  // Pins.
  pins.forEach((p, i) => {
    const x = sx(p.x), y = sy(p.z), start = i === 0;
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.6)'; ctx.shadowBlur = 6; ctx.shadowOffsetY = 2;
    ctx.beginPath(); ctx.arc(x, y, start ? 10 : 8.5, 0, Math.PI * 2);
    ctx.fillStyle = start ? '#4df28a' : '#f4c456'; ctx.fill();
    ctx.shadowColor = 'transparent'; ctx.lineWidth = 2; ctx.strokeStyle = '#faf7ec'; ctx.stroke();
    ctx.fillStyle = start ? '#082114' : '#1b160a'; ctx.font = '800 10px Inter, Arial, sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(start ? 'S' : String(i + 1), x, y + 0.5);
    ctx.restore();
  });
  // Vignette.
  const vg = ctx.createRadialGradient(W / 2, H / 2, H * 0.25, W / 2, H / 2, W * 0.68);
  vg.addColorStop(0, 'rgba(0,0,0,0)'); vg.addColorStop(1, 'rgba(4,9,7,0.6)');
  ctx.fillStyle = vg; ctx.fillRect(0, 0, W, H);
  // Corner stamp.
  ctx.fillStyle = 'rgba(9,16,12,0.82)'; ctx.fillRect(14, 14, 92, 24);
  ctx.fillStyle = '#e8c367'; ctx.font = '800 11px Inter, Arial, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('ZIP 33610', 60, 26.5);
  const url = c.toDataURL('image/jpeg', 0.86);
  thumbCache.set(key, url);
  return url;
}

// ------------------------------------------------------------------ tracks

function ratingStars(trackId: string, rating: number): string {
  return [1, 2, 3, 4, 5].map((s) => `<button type="button" class="star ${s <= rating ? 'on' : ''}" data-star="${s}" data-track="${esc(trackId)}" aria-label="${s} star${s > 1 ? 's' : ''}" title="${s} / 5">★</button>`).join('');
}

function tracksEmptyState(title: string, copy: string): string {
  return `<div class="empty-state"><div class="empty-icon">${navIcon('pin')}</div><h3>${title}</h3><p>${copy}</p><button class="btn" type="button" data-filter-jump="all">Show all tracks</button></div>`;
}

function renderTracks() {
  const rig = selectedRacer();
  const favs = profile.favorites;
  const counts: Record<string, number> = {
    all: allTracks().length,
    favorites: allTracks().filter((t) => favs.includes(t.id)).length,
    builtin: builtinTracks.length,
    custom: customTracks.length,
  };
  const filtered = allTracks().filter((t) => {
    if (tracksFilter === 'favorites') return favs.includes(t.id);
    if (tracksFilter === 'builtin') return !!t.builtin;
    if (tracksFilter === 'custom') return !!t.custom;
    return true;
  });
  const tabs: { id: typeof tracksFilter; label: string }[] = [
    { id: 'all', label: 'All tracks' }, { id: 'favorites', label: 'Favorites' }, { id: 'builtin', label: 'Built-in' }, { id: 'custom', label: 'My tracks' },
  ];
  const cards = filtered.map((t) => {
    const fav = favs.includes(t.id);
    const rating = profile.ratings[t.id] || 0;
    const best = profile.bestLaps[t.id];
    const badgeClass = t.badge.toLowerCase();
    return `
      <article class="track-card ${t.custom ? 'custom' : ''} ${fav ? 'is-fav' : ''}" data-track-card="${esc(t.id)}">
        <div class="track-thumb">
          <img src="${trackThumb(t)}" alt="Route map of ${esc(t.name)}" />
          <span class="track-badge ${badgeClass}">${t.badge}</span>
          <button class="fav-toggle ${fav ? 'on' : ''}" type="button" data-fav="${esc(t.id)}" aria-label="${fav ? 'Remove from favorites' : 'Save to favorites'}" aria-pressed="${fav}" title="${fav ? 'Remove from favorites' : 'Save to favorites'}">${navIcon('heart')}</button>
          <div class="track-thumb-foot"><span>${t.pins.length} PINS</span><span>${t.laps} LAP${t.laps > 1 ? 'S' : ''}</span><span>ZIP 33610</span></div>
        </div>
        <div class="track-body">
          <div class="track-title-row"><h3>${esc(t.name)}</h3><span class="zip-tag">33610</span></div>
          <p class="track-tagline">${esc(t.tagline)}</p>
          <div class="track-stats">
            <div><span>LENGTH</span><b>${formatDistance(t.length)}</b></div>
            <div><span>PINS</span><b>${t.pins.length}</b></div>
            <div><span>LAPS</span><b>${t.laps}</b></div>
            <div><span>BEST LAP</span><b>${best ? formatTime(best) : '—'}</b></div>
          </div>
          <div class="track-rate-row">
            <span class="hud-label">YOUR RATING</span>
            <div class="stars" role="group" aria-label="Rate ${esc(t.name)}">${ratingStars(t.id, rating)}</div>
            <span class="rate-note">${rating ? `${rating}/5` : 'Not rated'}</span>
          </div>
          <div class="track-actions">
            <button class="btn primary" type="button" data-race="${esc(t.id)}">Race this track ${navIcon('arrow')}</button>
            ${t.custom ? `<button class="btn small" type="button" data-edit="${esc(t.id)}">Edit</button><button class="btn small ghost" type="button" data-delete="${esc(t.id)}">Delete</button>` : ''}
          </div>
        </div>
      </article>`;
  }).join('');

  let empty = '';
  if (!filtered.length) {
    if (tracksFilter === 'favorites') empty = tracksEmptyState('No favorites yet.', 'Tap the heart on any track card to keep it handy here.');
    else if (tracksFilter === 'custom') empty = tracksEmptyState('No custom tracks yet.', 'Track Lab lets you drop up to twenty pins on real roads in 33610. Build one and it will show up here.');
    else empty = tracksEmptyState('No tracks found.', 'Try another filter.');
  }

  view.innerHTML = `
    <section class="page tracks-page">
      <header class="page-head">
        <div>
          <p class="eyebrow">STEP 02 · CHOOSE YOUR CIRCUIT</p>
          <h1>Choose your track.</h1>
          <p class="lede">Only saved tracks appear here. Pick a built-in circuit, or make your own in Track Lab before race night. You cannot add pins from inside a race.</p>
        </div>
        <div class="page-head-aside tracks-aside">
          <div class="rig-preview small">
            <img src="${rig.avatar}" alt="" style="border-color:${hexOf(rig.kartColor)}" />
            <div><small>RACING WITH</small><b>${rig.name} · #${rig.number}</b><span>${rig.title}</span></div>
          </div>
          <button class="btn" type="button" data-go="editor">Open Track Lab ${navIcon('arrow')}</button>
        </div>
      </header>
      <div class="tracks-toolbar">
        <div class="filter-tabs" role="tablist" aria-label="Filter tracks">
          ${tabs.map((t) => `<button type="button" role="tab" aria-selected="${tracksFilter === t.id}" class="${tracksFilter === t.id ? 'on' : ''}" data-filter="${t.id}">${t.label}<span>${counts[t.id]}</span></button>`).join('')}
        </div>
        <p class="toolbar-note">Every lap follows real 33610 roads · find shortcuts to earn a mini-boost</p>
      </div>
      <div class="track-grid">${cards}${empty}</div>
      <div class="page-foot-cta">
        <button class="btn ghost" type="button" data-go="racers">← Change racer</button>
        <p>Ratings, favorites and best laps are saved in this browser.</p>
        <button class="btn" type="button" data-go="editor">Build a new track</button>
      </div>
    </section>`;

  view.querySelectorAll<HTMLButtonElement>('[data-filter]').forEach((btn) => btn.addEventListener('click', () => {
    tracksFilter = btn.dataset.filter as typeof tracksFilter;
    audio.sfx('click');
    renderTracks();
  }));
  view.querySelectorAll<HTMLButtonElement>('[data-filter-jump]').forEach((btn) => btn.addEventListener('click', () => {
    tracksFilter = 'all'; audio.sfx('click'); renderTracks();
  }));
  view.querySelectorAll<HTMLButtonElement>('[data-fav]').forEach((btn) => btn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    toggleFavorite(btn.dataset.fav || '');
  }));
  view.querySelectorAll<HTMLButtonElement>('[data-star]').forEach((btn) => btn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const id = btn.dataset.track || '', stars = Number(btn.dataset.star || 0);
    profile.ratings[id] = stars; saveProfile(profile);
    audio.sfx('select');
    const card = btn.closest('.track-card');
    if (card) {
      card.querySelectorAll<HTMLButtonElement>('.star').forEach((b) => b.classList.toggle('on', Number(b.dataset.star) <= stars));
      const note = card.querySelector('.rate-note'); if (note) note.textContent = `${stars}/5`;
    }
  }));
  view.querySelectorAll<HTMLButtonElement>('[data-race]').forEach((btn) => btn.addEventListener('click', () => {
    startRace(btn.dataset.race || '');
  }));
  view.querySelectorAll<HTMLButtonElement>('[data-edit]').forEach((btn) => btn.addEventListener('click', () => {
    editTrackId = btn.dataset.edit || null;
    audio.sfx('click');
    go('editor');
  }));
  view.querySelectorAll<HTMLButtonElement>('[data-delete]').forEach((btn) => btn.addEventListener('click', () => {
    const id = btn.dataset.delete || '';
    const t = customTracks.find((x) => x.id === id);
    if (!t) return;
    if (!window.confirm(`Delete "${t.name}"? This removes it from this browser.`)) return;
    customTracks = customTracks.filter((x) => x.id !== id);
    saveCustomTracks(customTracks);
    profile.favorites = profile.favorites.filter((x) => x !== id);
    delete profile.ratings[id]; delete profile.bestLaps[id]; delete profile.bestRaces[id];
    saveProfile(profile);
    audio.sfx('click');
    showAppToast('Track deleted.');
    renderTracks();
  }));
}

function toggleFavorite(id: string) {
  if (!id) return;
  const i = profile.favorites.indexOf(id);
  if (i >= 0) profile.favorites.splice(i, 1); else profile.favorites.unshift(id);
  saveProfile(profile);
  audio.sfx('select');
  if (currentScreen === 'tracks') renderTracks();
}

// ------------------------------------------------------------------ track editor

function renderEditor() {
  const editing = editTrackId ? customTracks.find((t) => t.id === editTrackId) || null : null;
  editTrackId = null;
  app.classList.add('editor-mode');
  view.className = 'view view-editor';
  editor = new TrackEditorScreen(view, data, graph, editing, {
    googleReady: googleState.ready,
    googleReason: googleState.reason,
    onSave: (track) => {
      const idx = customTracks.findIndex((t) => t.id === track.id);
      if (idx >= 0) customTracks[idx] = track; else customTracks.push(track);
      saveCustomTracks(customTracks);
      thumbCache.delete(track.id);
      const wasEdit = idx >= 0;
      editor = null;
      go('tracks');
      showAppToast(wasEdit ? `Saved changes to "${track.name}".` : `"${track.name}" saved. It is ready to race.`);
    },
    onCancel: () => {
      editor = null;
      go('tracks');
    },
  });
  editor.mount();
}

// ------------------------------------------------------------------ settings

function beginBinding(action: ActionName) {
  stopCapture();
  listeningAction = action;
  captureHandler = (e: KeyboardEvent) => {
    e.preventDefault(); e.stopImmediatePropagation();
    if (e.repeat) return;
    if (e.code === 'Escape') { stopCapture(); renderSettings(); return; }
    const code = e.code;
    if (!code) return;
    const controls = { ...settings.controls };
    const old = controls[action];
    const conflict = (Object.keys(controls) as ActionName[]).find((a) => a !== action && controls[a] === code);
    controls[action] = code;
    if (conflict) controls[conflict] = old;
    settings.controls = controls;
    saveSettings(settings);
    stopCapture();
    audio.unlock(); audio.sfx('select');
    renderSettings();
    showAppToast(conflict ? `Bound ${keyLabel(code)} to ${ACTION_META.find((m) => m.action === action)?.label}. ${ACTION_META.find((m) => m.action === conflict)?.label} now uses ${keyLabel(old)}.` : `Bound ${keyLabel(code)} to ${ACTION_META.find((m) => m.action === action)?.label}.`);
  };
  window.addEventListener('keydown', captureHandler, true);
  renderSettings();
}

function renderSettings() {
  const tabs: { id: typeof settingsTab; label: string }[] = [
    { id: 'controls', label: 'Controls' }, { id: 'audio', label: 'Audio' }, { id: 'about', label: 'About 33610' },
  ];
  let content = '';
  if (settingsTab === 'controls') {
    content = `
      <div class="settings-block">
        <div class="settings-block-head">
          <div><p class="eyebrow">KEY BINDINGS</p><h2>Map the controls to your keys.</h2><p>Click <b>Change</b>, then press the key you want. Esc cancels. If a key is already in use, the two actions swap keys.</p></div>
          <button class="btn small ghost" type="button" id="set-reset-controls">Reset defaults</button>
        </div>
        <div class="binding-list ${listeningAction ? 'listening' : ''}">
          ${ACTION_META.map((m) => `
            <div class="binding-row ${listeningAction === m.action ? 'waiting' : ''} ${settings.controls[m.action] !== DEFAULT_CONTROLS[m.action] ? 'changed' : ''}">
              <div class="binding-info"><b>${m.label}</b><span>${m.hint}</span></div>
              <kbd class="binding-key">${listeningAction === m.action ? 'Press a key…' : keyLabel(settings.controls[m.action])}</kbd>
              <button class="btn small ${listeningAction === m.action ? 'primary' : ''}" type="button" data-bind="${m.action}">${listeningAction === m.action ? 'Listening…' : 'Change'}</button>
            </div>`).join('')}
        </div>
        <div class="settings-note">
          <b>Mouse camera:</b> drag on the race view to look around, scroll to zoom, and press <kbd>${keyLabel(settings.controls.camera)}</kbd> to snap back behind the kart. Pause with <kbd>Esc</kbd> or <kbd>P</kbd>.
        </div>
      </div>`;
  } else if (settingsTab === 'audio') {
    content = `
      <div class="settings-block">
        <div class="settings-block-head">
          <div><p class="eyebrow">SOUND MIX</p><h2>Set the level for music and effects.</h2><p>The music and sound effects are synthesised in your browser. Turn them up, turn them down, or mute either one.</p></div>
        </div>
        <div class="audio-panel">
          <div class="slider-row">
            <div class="slider-label"><span class="slider-ico">${navIcon('chart')}</span><div><b>Music volume</b><small>Synthwave race loop</small></div></div>
            <input id="set-music" class="range" type="range" min="0" max="100" step="1" value="${Math.round(settings.musicVolume * 100)}" style="--fill:${Math.round(settings.musicVolume * 100)}%" aria-label="Music volume" />
            <output id="out-music" class="range-out" for="set-music">${Math.round(settings.musicVolume * 100)}%</output>
          </div>
          <div class="slider-row">
            <div class="slider-label"><span class="slider-ico">${navIcon('wheel')}</span><div><b>Sound effects volume</b><small>Engine, skids, hops, potholes, checkpoints</small></div></div>
            <input id="set-sfx" class="range" type="range" min="0" max="100" step="1" value="${Math.round(settings.sfxVolume * 100)}" style="--fill:${Math.round(settings.sfxVolume * 100)}%" aria-label="Sound effects volume" />
            <output id="out-sfx" class="range-out" for="set-sfx">${Math.round(settings.sfxVolume * 100)}%</output>
          </div>
          <div class="audio-actions">
            <button class="btn small" type="button" id="set-test-check">Test checkpoint chime</button>
            <button class="btn small" type="button" id="set-test-boost">Test boost</button>
            <span class="audio-hint">Engine sound follows your speed. Tyre squeal follows your slides.</span>
          </div>
        </div>
      </div>`;
  } else {
    content = `
      <div class="settings-block about-block">
        <div class="settings-block-head">
          <div><p class="eyebrow">ABOUT THIS DEMO</p><h2>33610, built into a kart racer.</h2><p>This demo covers a core section of east Tampa's 33610 area — roughly 5.5 km east to west and 3.2 km north to south around Orient Road, Hillsborough Avenue, the Seminole Hard Rock and the Florida State Fairgrounds.</p></div>
        </div>
        <div class="about-grid">
          <div class="about-card"><span>ROADS</span><b>${data.roads.length.toLocaleString()}</b><p>Real mapped roads only, from neighborhood streets and service lanes to Hillsborough Avenue and I-4. No extra roads are added. I-4 runs on raised decks with edge barriers, and ramps are the only way on or off.</p></div>
          <div class="about-card"><span>BUILDINGS</span><b>${data.buildings.length.toLocaleString()}</b><p>Only real footprints from OpenStreetMap and places on Google Maps. No extra buildings are added just to fill space. Height comes from map tags when present, otherwise from a use-based estimate.</p></div>
          <div class="about-card"><span>LAND USE</span><b>${data.areas.length.toLocaleString()}</b><p>Real parking lots, parks, lakes, the Tampa Bypass Canal, cemeteries, the Florida State Fairgrounds and commercial parcels from OpenStreetMap.</p></div>
          <div class="about-card"><span>TERRAIN</span><b>${data.elevation.rows} × ${data.elevation.cols}</b><p>Real elevation samples drive the road slopes. The engine applies a 3× visual scale so hills and dips read clearly at kart speed.</p></div>
        </div>
        <div class="about-info">
          <div>
            <h3>What is real, and what is play?</h3>
            <ul>
              <li><b>Real:</b> road geometry, street names, building footprints, lakes, canals and land use from OpenStreetMap; building names and uses along the built-in circuits from Google Places data (cached in the project); terrain heights from Copernicus DEM via Open-Meteo; traffic-signal locations from OpenStreetMap. No generated buildings or extra roads are added.</li>
              <li><b>Assumed:</b> building heights without map tags, facade styles, pothole positions, patchwork and construction zones. Interstate decks use a fixed height above the ground, and ramp slopes are estimated so ramps reach the mainline. These are seeded per road so they stay the same every run.</li>
              <li><b>Game:</b> arcade handling, drift boosts, AI racers, checkpoint radius, shortcut bonus and the 3× elevation scale.</li>
            </ul>
          </div>
          <div>
            <h3>Google Maps in this demo</h3>
            <p class="about-key-state">${googleState.ready ? '<span class="ok-dot"></span>Google Maps JavaScript API is active. The Track Lab uses it as the basemap, and Street View is available in races.' : '<span class="warn-dot"></span>Google Maps is not active yet. The Track Lab uses the built-in 33610 street map instead.'}</p>
            ${googleMapsKey() ? '' : `<p>To enable it, add <code>VITE_GOOGLE_MAPS_API_KEY</code> to a <code>.env</code> file in the project and restart the dev server. Enable the <b>Maps JavaScript API</b> and <b>Street View</b> for that key. Without a key, everything still works on the bundled map.</p>`}
            <p class="about-key-state small">${esc(googleState.reason || '')}</p>
            <p class="about-key-state small">${placesState.active ? `<span class="ok-dot"></span>Google Places cache is active: ${placesState.loaded.toLocaleString()} places${placesState.generated ? ` (${esc(placesState.generated)})` : ''}. ${placesState.matched.toLocaleString()} buildings got a name or use and ${placesState.added.toLocaleString()} were added.` : '<span class="warn-dot"></span>No Google Places data is cached yet. Run <code>npm run places</code> with a key that has Places API (New) enabled to fill the cache. Until then, building names and uses come from OpenStreetMap only.'}</p>
          </div>
        </div>
        <div class="settings-note">
          <b>Data credits:</b> © OpenStreetMap contributors (ODbL) · Place names and uses: Google Places API (New), cached in this project · Elevation: Copernicus DEM via Open-Meteo · Logos, karts, drivers and track names are original to GRIDLINE.
        </div>
      </div>`;
  }

  view.innerHTML = `
    <section class="page settings-page">
      <header class="page-head">
        <div>
          <p class="eyebrow">SYSTEM · CONTROLS, AUDIO & DATA</p>
          <h1>Settings.</h1>
          <p class="lede">Change your key bindings or the sound mix. Each lives on its own tab. Everything is saved in this browser.</p>
        </div>
      </header>
      <div class="settings-tabs" role="tablist" aria-label="Settings">
        ${tabs.map((t) => `<button type="button" role="tab" aria-selected="${settingsTab === t.id}" class="${settingsTab === t.id ? 'on' : ''}" data-stab="${t.id}">${t.label}</button>`).join('')}
      </div>
      ${content}
    </section>`;

  view.querySelectorAll<HTMLButtonElement>('[data-stab]').forEach((btn) => btn.addEventListener('click', () => {
    stopCapture();
    settingsTab = btn.dataset.stab as typeof settingsTab;
    audio.sfx('click');
    renderSettings();
  }));
  if (settingsTab === 'controls') {
    view.querySelectorAll<HTMLButtonElement>('[data-bind]').forEach((btn) => btn.addEventListener('click', () => {
      audio.unlock(); audio.sfx('click');
      beginBinding(btn.dataset.bind as ActionName);
    }));
    view.querySelector('#set-reset-controls')?.addEventListener('click', () => {
      stopCapture();
      settings.controls = { ...DEFAULT_CONTROLS };
      saveSettings(settings);
      audio.sfx('select');
      renderSettings();
      showAppToast('Controls reset to WASD, Space, Shift and R.');
    });
  } else if (settingsTab === 'audio') {
    const music = view.querySelector('#set-music') as HTMLInputElement;
    const sfx = view.querySelector('#set-sfx') as HTMLInputElement;
    music?.addEventListener('input', () => {
      const v = Number(music.value) / 100;
      settings.musicVolume = v; saveSettings(settings);
      audio.unlock(); audio.setMusicVolume(v);
      music.style.setProperty('--fill', `${music.value}%`);
      const out = view.querySelector('#out-music'); if (out) out.textContent = `${music.value}%`;
    });
    sfx?.addEventListener('input', () => {
      const v = Number(sfx.value) / 100;
      settings.sfxVolume = v; saveSettings(settings);
      audio.unlock(); audio.setSfxVolume(v);
      sfx.style.setProperty('--fill', `${sfx.value}%`);
      const out = view.querySelector('#out-sfx'); if (out) out.textContent = `${sfx.value}%`;
    });
    view.querySelector('#set-test-check')?.addEventListener('click', () => { audio.unlock(); audio.setSfxVolume(settings.sfxVolume); audio.sfx('checkpoint'); });
    view.querySelector('#set-test-boost')?.addEventListener('click', () => { audio.unlock(); audio.setSfxVolume(settings.sfxVolume); audio.sfx('boost'); });
  }
}

// ------------------------------------------------------------------ race

function saveRaceResult(res: RaceResult) {
  profile.races += 1;
  if (res.position === 1) profile.wins += 1;
  const prevLap = profile.bestLaps[res.trackId];
  if (res.bestLap != null && (prevLap == null || res.bestLap < prevLap)) profile.bestLaps[res.trackId] = res.bestLap;
  const prevRace = profile.bestRaces[res.trackId];
  if (prevRace == null || res.totalTime < prevRace) profile.bestRaces[res.trackId] = res.totalTime;
  saveProfile(profile);
}

async function startRace(trackId: string) {
  const track = allTracks().find((t) => t.id === trackId);
  if (!track) { showAppToast('That track could not be found.'); return; }
  disposeEditor(); disposeRace(); stopCapture();
  const racer = selectedRacer();
  app.classList.remove('editor-mode');
  app.classList.add('race-mode');
  topbar.classList.add('hidden');
  view.className = 'view view-race';
  race = new RaceSession(view, data, graph, track, racer, settings, {
    onExit: () => {
      if (race) { race.dispose(); race = null; }
      app.classList.remove('race-mode');
      topbar.classList.remove('hidden');
      currentScreen = 'tracks';
      view.className = 'view view-tracks';
      setActiveNav('tracks');
      renderTracks();
    },
    onFinish: (res) => saveRaceResult(res),
    onRate: (stars) => { profile.ratings[track.id] = stars; saveProfile(profile); },
    onToggleFavorite: () => {
      const i = profile.favorites.indexOf(track.id);
      if (i >= 0) profile.favorites.splice(i, 1); else profile.favorites.unshift(track.id);
      saveProfile(profile);
      return profile.favorites.includes(track.id);
    },
    isFavorite: () => profile.favorites.includes(track.id),
    getRating: () => profile.ratings[track.id] || 0,
    onOpenStreetView: googleState.ready ? (lat, lng, resume) => { void openStreetView(lat, lng, resume); } : undefined,
  });
  await race.start();
}

async function openStreetView(lat: number, lng: number, resume: () => void) {
  const w = window as unknown as { google?: { maps: { importLibrary: (n: string) => Promise<any>; ControlPosition?: any; event?: any } } };
  if (!w.google?.maps) { showAppToast('Google Maps is not available.'); resume(); return; }
  let lib: any;
  try { lib = await w.google.maps.importLibrary('streetView'); } catch { showAppToast('Street View could not be loaded.'); resume(); return; }
  const overlay = document.createElement('div');
  overlay.className = 'sv-overlay';
  overlay.innerHTML = `
    <div class="sv-card" role="dialog" aria-modal="true" aria-label="Street View">
      <header class="sv-head">
        <div><span class="eyebrow">GOOGLE STREET VIEW · CURRENT LOCATION</span><h2>Look around the street.</h2></div>
        <button class="btn primary" type="button" id="sv-close">Back to race</button>
      </header>
      <div class="sv-pano" id="sv-pano"><div class="sv-loading">Finding the nearest Street View panorama…</div></div>
      <footer class="sv-foot"><span>${lat.toFixed(5)}, ${lng.toFixed(5)} · 33610 demo zone</span><span>Imagery © Google. The race is paused while you look around.</span></footer>
    </div>`;
  document.body.appendChild(overlay);
  let closed = false;
  const close = () => {
    if (closed) return; closed = true;
    window.removeEventListener('keydown', onKey, true);
    overlay.remove();
    resume();
  };
  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(); } };
  window.addEventListener('keydown', onKey, true);
  overlay.querySelector('#sv-close')?.addEventListener('click', close);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  const panoEl = overlay.querySelector('#sv-pano') as HTMLElement;
  try {
    const service = new lib.StreetViewService();
    service.getPanorama({ location: { lat, lng }, radius: 90, source: lib.StreetViewSource?.OUTDOOR ?? undefined }, (result: any, status: string) => {
      if (closed) return;
      if (status !== 'OK' || !result || !result.location) {
        panoEl.innerHTML = `<div class="sv-loading"><b>No Street View panorama is nearby.</b><span>Try another spot on the road, or go back and keep racing.</span></div>`;
        return;
      }
      panoEl.innerHTML = '';
      new lib.StreetViewPanorama(panoEl, {
        position: result.location.latLng, pov: { heading: 20, pitch: 0 }, zoom: 1, visible: true,
        addressControl: true, addressControlOptions: { position: w.google!.maps.ControlPosition?.BOTTOM_LEFT ?? 0 },
        fullscreenControl: false, motionTracking: false, linksControl: true, panControl: true, enableCloseButton: false,
      });
    });
  } catch (err) {
    panoEl.innerHTML = `<div class="sv-loading"><b>Street View could not open.</b><span>${esc(err instanceof Error ? err.message : '')}</span></div>`;
  }
}

// ------------------------------------------------------------------ global events

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && listeningAction && captureHandler) {
    // Handled inside the capture handler, kept for clarity.
  }
});

boot();

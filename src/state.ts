import type { ActionName, Profile, Settings, Track } from './types';

const KEYS = {
  settings: 'gridline.settings.v1',
  profile: 'gridline.profile.v1',
  tracks: 'gridline.tracks.v1',
  seenHelp: 'gridline.help.v1',
};

export const DEFAULT_CONTROLS: Record<ActionName, string> = {
  accelerate: 'KeyW',
  brake: 'KeyS',
  left: 'KeyA',
  right: 'KeyD',
  hop: 'Space',
  drift: 'ShiftLeft',
  reset: 'KeyR',
  camera: 'KeyC',
};

export const ACTION_META: { action: ActionName; label: string; hint: string }[] = [
  { action: 'accelerate', label: 'Accelerate', hint: 'Engine goes forward' },
  { action: 'brake', label: 'Brake / Reverse', hint: 'Slow down, then reverse' },
  { action: 'left', label: 'Steer left', hint: 'Turn the kart left' },
  { action: 'right', label: 'Steer right', hint: 'Turn the kart right' },
  { action: 'hop', label: 'Hop', hint: 'Small jump over kerbs and potholes' },
  { action: 'drift', label: 'Power slide', hint: 'Hold with a turn to drift and charge a boost' },
  { action: 'reset', label: 'Reset to road', hint: 'Place the kart back on the standard route' },
  { action: 'camera', label: 'Reset camera', hint: 'Return the camera to the chase view' },
];

export const DEFAULT_SETTINGS: Settings = {
  controls: { ...DEFAULT_CONTROLS },
  musicVolume: 0.35,
  sfxVolume: 0.65,
};

export const DEFAULT_PROFILE: Profile = {
  favorites: ['hard-rock-hairpin'],
  ratings: {},
  bestLaps: {},
  bestRaces: {},
  wins: 0,
  races: 0,
  racerId: 'ace',
};

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown): void {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage can be blocked */ }
}

export function loadSettings(): Settings {
  const s = read<Partial<Settings>>(KEYS.settings, {});
  return {
    controls: { ...DEFAULT_CONTROLS, ...(s.controls || {}) },
    musicVolume: typeof s.musicVolume === 'number' ? s.musicVolume : DEFAULT_SETTINGS.musicVolume,
    sfxVolume: typeof s.sfxVolume === 'number' ? s.sfxVolume : DEFAULT_SETTINGS.sfxVolume,
  };
}

export function saveSettings(settings: Settings): void {
  write(KEYS.settings, settings);
}

export function loadProfile(): Profile {
  const p = read<Partial<Profile>>(KEYS.profile, {});
  return {
    favorites: Array.isArray(p.favorites) ? p.favorites : [...DEFAULT_PROFILE.favorites],
    ratings: p.ratings || {},
    bestLaps: p.bestLaps || {},
    bestRaces: p.bestRaces || {},
    wins: p.wins || 0,
    races: p.races || 0,
    racerId: p.racerId || DEFAULT_PROFILE.racerId,
  };
}

export function saveProfile(profile: Profile): void {
  write(KEYS.profile, profile);
}

export function loadCustomTracks(): Track[] {
  const list = read<Track[]>(KEYS.tracks, []);
  return Array.isArray(list) ? list.filter((t) => t && t.id && Array.isArray(t.pins) && Array.isArray(t.legs)) : [];
}

export function saveCustomTracks(tracks: Track[]): void {
  write(KEYS.tracks, tracks);
}

export function hasSeenRaceHelp(): boolean {
  return read<boolean>(KEYS.seenHelp, false) === true;
}

export function markRaceHelpSeen(): void {
  write(KEYS.seenHelp, true);
}

const KEY_LABELS: Record<string, string> = {
  Space: 'Space', ShiftLeft: 'Left Shift', ShiftRight: 'Right Shift', ControlLeft: 'Left Ctrl', ControlRight: 'Right Ctrl',
  AltLeft: 'Left Alt', AltRight: 'Right Alt', ArrowUp: 'Up Arrow', ArrowDown: 'Down Arrow', ArrowLeft: 'Left Arrow', ArrowRight: 'Right Arrow',
  Enter: 'Enter', Escape: 'Esc', Backspace: 'Backspace', Tab: 'Tab', CapsLock: 'Caps Lock', Comma: ',', Period: '.', Slash: '/',
  Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']', Backslash: '\\', Minus: '-', Equal: '=', Backquote: '`',
};

export function keyLabel(code: string): string {
  if (!code) return 'Unset';
  if (KEY_LABELS[code]) return KEY_LABELS[code];
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Numpad')) return `Num ${code.slice(6)}`;
  return code;
}

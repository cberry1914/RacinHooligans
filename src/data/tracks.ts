import type { RacerDef, Track } from '../types';
import type { RoadGraph } from '../map/graph';

export const RACERS: RacerDef[] = [
  {
    id: 'ace', name: 'Ace', title: 'The All-Rounder', number: '07', avatar: '/avatars/ace.svg',
    kartColor: 0xd13b2f, accentColor: 0xf6e7c8, blurb: 'No weak spots. A clean, predictable kart for learning every corner.',
    stats: { speed: 3, acceleration: 3, handling: 3, weight: 3, offroad: 3 },
  },
  {
    id: 'bolt', name: 'Bolt', title: 'Top-Speed Merchant', number: '11', avatar: '/avatars/bolt.svg',
    kartColor: 0xf2c230, accentColor: 0x1c1c1c, blurb: 'The fastest kart on a straight. Give it a long run and it will not look back.',
    stats: { speed: 5, acceleration: 2, handling: 2, weight: 3, offroad: 2 },
  },
  {
    id: 'dash', name: 'Dash', title: 'Launch Specialist', number: '24', avatar: '/avatars/dash.svg',
    kartColor: 0x27b6c7, accentColor: 0xf4f4f4, blurb: 'Explosive off the line with sharp turn-in. Rewards a brave right foot.',
    stats: { speed: 2, acceleration: 5, handling: 4, weight: 2, offroad: 3 },
  },
  {
    id: 'tank', name: 'Tank', title: 'Dirt Devourer', number: '44', avatar: '/avatars/tank.svg',
    kartColor: 0x5c8f3a, accentColor: 0x20261b, blurb: 'Heavy, stable and happy on grass or dirt. Hard to push off the racing line.',
    stats: { speed: 3, acceleration: 2, handling: 3, weight: 5, offroad: 5 },
  },
  {
    id: 'nova', name: 'Nova', title: 'Drift Prodigy', number: '03', avatar: '/avatars/nova.svg',
    kartColor: 0xd6408c, accentColor: 0xf7d8e8, blurb: 'Loose, lively and quick out of a power slide. Big mini-turbos are its fuel.',
    stats: { speed: 4, acceleration: 4, handling: 2, weight: 3, offroad: 2 },
  },
  {
    id: 'rook', name: 'Rook', title: 'Corner Carver', number: '18', avatar: '/avatars/rook.svg',
    kartColor: 0xe8782a, accentColor: 0x1d1a17, blurb: 'Turns on a coin. Threads tight parking-lot chicanes with ease.',
    stats: { speed: 3, acceleration: 3, handling: 5, weight: 2, offroad: 3 },
  },
];

export function racerById(id: string): RacerDef {
  return RACERS.find((r) => r.id === id) || RACERS[0];
}

export interface BuiltinTrackDef {
  id: string; name: string; laps: number; badge: string; tagline: string;
  pins: [number, number][]; // [lat, lng] after snapping
}

export const BUILTIN_TRACK_DEFS: BuiltinTrackDef[] = [
  {
    id: 'hard-rock-hairpin', name: 'Hard Rock Hairpin', laps: 2, badge: 'EASY',
    tagline: 'A tight spin behind the casino. Parking lots, service lanes and a fast run back to Orient Road.',
    pins: [
      [27.98926, -82.37315], [27.98892, -82.37199], [27.98890, -82.36937],
      [27.99076, -82.36929], [27.99242, -82.36775],
    ],
  },
  {
    id: 'fairgrounds-figure', name: 'Fairgrounds Figure', laps: 1, badge: 'MEDIUM',
    tagline: 'A figure-eight through the Florida State Fairgrounds. Wide service roads, tight halls, and a shortcut temptation in every gap.',
    pins: [
      [27.99054, -82.35994], [27.98693, -82.36402], [27.98576, -82.36426],
      [27.98634, -82.36196], [27.98806, -82.36040], [27.98910, -82.36058],
      [27.99115, -82.36139], [27.99265, -82.36377], [27.99115, -82.36463],
    ],
  },
  {
    id: 'casino-grand-loop', name: 'Casino Grand Loop', laps: 1, badge: 'EXPERT',
    tagline: 'The long way around 33610. Starts at the Fairgrounds gate, cuts behind the Hard Rock, then rejoins Orient Road and Hillsborough Avenue.',
    pins: [
      [27.99048, -82.35989], [27.99115, -82.36139], [27.99264, -82.36380],
      [27.99242, -82.36775], [27.99076, -82.36929], [27.98890, -82.36937],
      [27.98892, -82.37199], [27.98926, -82.37315], [27.99204, -82.37316],
      [27.99557, -82.37315],
    ],
  },
];

export function buildBuiltinTracks(graph: RoadGraph): Track[] {
  return BUILTIN_TRACK_DEFS.map((def) => graph.makeTrack({
    id: def.id, name: def.name, laps: def.laps, badge: def.badge, tagline: def.tagline,
    pins: def.pins.map(([lat, lng]) => ({ lat, lng })),
    builtin: true, creator: 'GRIDLINE', createdAt: 1734500000000,
  }));
}

export const AI_NAMES = ['Riley', 'Maya', 'Andre', 'Jo', 'Sam', 'Kai', 'Nia', 'Theo'];

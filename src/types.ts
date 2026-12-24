export type LngLat = [number, number]; // [longitude, latitude] — compact geometry format used by map data

export interface LL {
  lat: number;
  lng: number;
}

export type HighwayClass =
  | 'motorway' | 'trunk' | 'primary' | 'secondary' | 'tertiary' | 'unclassified'
  | 'residential' | 'service' | 'living_street' | 'road' | 'track'
  | 'motorway_link' | 'trunk_link' | 'primary_link' | 'secondary_link' | 'tertiary_link';

export type SurfaceKind = 'asphalt' | 'concrete' | 'dirt' | 'gravel' | 'grass';

export interface RoadTuple {
  0: number; 1: string; 2: HighwayClass; 3: number; 4: number; 5: SurfaceKind;
  6: number; 7: number; 8: number; 9: number; 10: LngLat[];
}
// [id, name, class, width(m), lanes, surface, throughRoad, bridge, layer, seed, points]

export interface BuildingTuple {
  0: number; 1: string; 2: string; 3: string; 4: number; 5: LngLat[];
  /** Specific type for the 3D asset: church, home, gas, dealership, fastfood, school, plaza, office, store, ... */
  6?: string;
}
// [id, name, type, style, height(m), footprint points, kind]

export interface AreaTuple {
  0: number; 1: string; 2: AreaKind; 3: LngLat[];
}

export type AreaKind = 'parking' | 'water' | 'event' | 'cemetery' | 'recreation' | 'park' | 'wood' | 'industrial' | 'commercial' | 'residential';

/** Real street object from OpenStreetMap. kind: 0 oak-like tree, 1 palm, 2 street lamp, 3 speed hump. */
export type PropTuple = [number, number, number, number]; // [kind, lng, lat, aux]

/** Real linear waterway from OpenStreetMap: [name, width in metres, line points]. */
export type WaterwayTuple = [string, number, LngLat[]];

export interface MapData {
  meta: {
    area: string; city: string; title: string; generated: string;
    bbox: { west: number; south: number; east: number; north: number };
    origin: { lat: number; lon: number };
    elevationNote: string; sources: string[];
  };
  elevation: { rows: number; cols: number; values: number[] };
  roads: RoadTuple[];
  buildings: BuildingTuple[];
  areas: AreaTuple[];
  signals: LngLat[];
  props?: PropTuple[];
  waterways?: WaterwayTuple[];
}

export interface Pin extends LL {
  /** Name of the nearest road at the snapped pin. */
  road?: string;
}

export interface RouteLeg {
  points: LL[];
  distance: number;
}

export interface Track {
  id: string;
  name: string;
  area: '33610';
  creator: string;
  createdAt: number;
  builtin?: boolean;
  pins: Pin[];
  legs: RouteLeg[];
  length: number;
  laps: number;
  tagline: string;
  badge: string;
  custom?: boolean;
}

export interface RacerStats {
  speed: number;        // 1..5
  acceleration: number; // 1..5
  handling: number;     // 1..5
  weight: number;       // 1..5
  offroad: number;      // 1..5
}

export interface RacerDef {
  id: string;
  name: string;
  title: string;
  blurb: string;
  avatar: string;
  kartColor: number;
  accentColor: number;
  number: string;
  stats: RacerStats;
}

export type ActionName = 'accelerate' | 'brake' | 'left' | 'right' | 'hop' | 'drift' | 'reset' | 'camera';

export interface Settings {
  controls: Record<ActionName, string>;
  musicVolume: number;
  sfxVolume: number;
}

export interface Profile {
  favorites: string[];
  ratings: Record<string, number>;
  bestLaps: Record<string, number>;
  bestRaces: Record<string, number>;
  wins: number;
  races: number;
  racerId: string;
}

export type ScreenName = 'home' | 'racers' | 'tracks' | 'editor' | 'settings' | 'race';

export interface LoadingState {
  loaded: boolean;
  error: string | null;
}

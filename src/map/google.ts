/* Google Maps JavaScript API loader. The editor basemap and the in-race Street View
   panel use it when VITE_GOOGLE_MAPS_API_KEY is set. Without a key the demo falls
   back to its built-in 33610 street map and hides the Street View button. */

export interface GoogleMapsState {
  ready: boolean;
  reason: string;
}

let loadPromise: Promise<GoogleMapsState> | null = null;
let authFailed = false;
const authListeners = new Set<() => void>();

export function googleMapsKey(): string {
  return String(import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '').trim();
}

/** True after Google refused the API key (billing, restrictions or allowed sites). */
export function googleMapsAuthFailed(): boolean {
  return authFailed;
}

/** Calls cb when Google refuses the API key while a map is open. */
export function onGoogleAuthFailure(cb: () => void): () => void {
  authListeners.add(cb);
  return () => { authListeners.delete(cb); };
}

export function loadGoogleMaps(): Promise<GoogleMapsState> {
  if (loadPromise) return loadPromise;
  loadPromise = new Promise<GoogleMapsState>((resolve) => {
    const key = googleMapsKey();
    if (!key) { resolve({ ready: false, reason: 'No VITE_GOOGLE_MAPS_API_KEY is set.' }); return; }
    const w = window as unknown as { google?: { maps?: { importLibrary?: (name: string) => Promise<unknown>; Map?: unknown } }; __gridlineGoogleMapsInit?: () => void };
    if (w.google?.maps?.Map) { resolve({ ready: true, reason: 'Google Maps is ready.' }); return; }

    let finished = false;
    const finish = (state: GoogleMapsState) => {
      if (finished) return;
      finished = true;
      resolve(state);
    };
    const timer = window.setTimeout(() => finish({ ready: false, reason: 'Google Maps did not load in time.' }), 14000);

    // Google calls this when the key is refused (bad key, billing off, wrong site).
    (window as unknown as { gm_authFailure?: () => void }).gm_authFailure = () => {
      authFailed = true;
      window.clearTimeout(timer);
      finish({ ready: false, reason: 'Google Maps refused the API key. Check billing, API restrictions and allowed sites.' });
      authListeners.forEach((cb) => { try { cb(); } catch { /* ignore */ } });
    };

    w.__gridlineGoogleMapsInit = async () => {
      try {
        const g = (window as unknown as { google: { maps: { importLibrary: (n: string) => Promise<unknown> } } }).google;
        await Promise.all([g.maps.importLibrary('maps'), g.maps.importLibrary('streetView')]);
        window.clearTimeout(timer);
        finish({ ready: true, reason: 'Google Maps is ready.' });
      } catch (err) {
        window.clearTimeout(timer);
        finish({ ready: false, reason: err instanceof Error ? err.message : 'Google Maps failed to initialise.' });
      }
    };

    const script = document.createElement('script');
    const params = new URLSearchParams({
      key, v: 'weekly', loading: 'async', callback: '__gridlineGoogleMapsInit', libraries: 'maps,streetView',
    });
    script.src = `https://maps.googleapis.com/maps/api/js?${params.toString()}`;
    script.async = true;
    script.defer = true;
    script.onerror = () => { window.clearTimeout(timer); finish({ ready: false, reason: 'The Google Maps script could not be downloaded.' }); };
    document.head.appendChild(script);
  });
  return loadPromise;
}

/** Google's own dark-green map style, tuned to match the GRIDLINE interface. */
export const GOOGLE_MAP_STYLE = [
  { elementType: 'geometry', stylers: [{ color: '#14231c' }] },
  { elementType: 'labels.text.fill', stylers: [{ color: '#a9b9ad' }] },
  { elementType: 'labels.text.stroke', stylers: [{ color: '#0e1a15' }] },
  { featureType: 'administrative', elementType: 'geometry.stroke', stylers: [{ color: '#3d5145' }] },
  { featureType: 'landscape.natural', elementType: 'geometry', stylers: [{ color: '#182b21' }] },
  { featureType: 'poi', elementType: 'geometry', stylers: [{ color: '#1c3026' }] },
  { featureType: 'poi.park', elementType: 'geometry', stylers: [{ color: '#1a3627' }] },
  { featureType: 'poi', elementType: 'labels.text.fill', stylers: [{ color: '#7f9b87' }] },
  { featureType: 'road', elementType: 'geometry.fill', stylers: [{ color: '#3e5148' }] },
  { featureType: 'road', elementType: 'geometry.stroke', stylers: [{ color: '#16241d' }] },
  { featureType: 'road.arterial', elementType: 'geometry.fill', stylers: [{ color: '#71827a' }] },
  { featureType: 'road.highway', elementType: 'geometry.fill', stylers: [{ color: '#b49a61' }] },
  { featureType: 'road.highway', elementType: 'geometry.stroke', stylers: [{ color: '#3e3423' }] },
  { featureType: 'road', elementType: 'labels.text.fill', stylers: [{ color: '#c2cec3' }] },
  { featureType: 'transit', elementType: 'geometry', stylers: [{ color: '#233a2e' }] },
  { featureType: 'water', elementType: 'geometry', stylers: [{ color: '#163548' }] },
  { featureType: 'water', elementType: 'labels.text.fill', stylers: [{ color: '#6c98a9' }] },
];

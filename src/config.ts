const env = import.meta.env;

export const APP_NAME = env.VITE_APP_NAME || 'Roam';

// Free OpenStreetMap vector tiles. Swap for Protomaps / MapTiler / self-hosted later.
export const MAP_STYLE_DAY = env.VITE_MAP_STYLE_DAY || 'https://tiles.openfreemap.org/styles/liberty';
export const MAP_STYLE_NIGHT = env.VITE_MAP_STYLE_NIGHT || 'https://tiles.openfreemap.org/styles/dark';

// OSRM routing. The public demo server is for testing only. Self-host for real use.
export const OSRM_URL = (env.VITE_OSRM_URL || 'https://router.project-osrm.org').replace(/\/$/, '');

// Photon geocoder (OSM-based, autocomplete-friendly).
export const GEOCODER_URL = (env.VITE_GEOCODER_URL || 'https://photon.komoot.io').replace(/\/$/, '');

// Optional: TomTom key enables the live traffic layer.
export const TOMTOM_KEY = env.VITE_TOMTOM_KEY || '';

export const SUPABASE_URL = env.VITE_SUPABASE_URL || '';
export const SUPABASE_ANON_KEY = env.VITE_SUPABASE_ANON_KEY || '';
export const HAS_BACKEND = Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);

export const DEFAULT_CENTER: [number, number] = [
  Number(env.VITE_DEFAULT_LNG ?? -122.4194),
  Number(env.VITE_DEFAULT_LAT ?? 37.7749),
];

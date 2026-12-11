/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_APP_NAME?: string;
  readonly VITE_MAP_STYLE_DAY?: string;
  readonly VITE_MAP_STYLE_NIGHT?: string;
  readonly VITE_VECTOR_TILES?: string;
  readonly VITE_GLYPHS?: string;
  readonly VITE_BASEMAP_GEOJSON?: string;
  readonly VITE_OSRM_URL?: string;
  readonly VITE_GEOCODER_URL?: string;
  readonly VITE_TOMTOM_KEY?: string;
  readonly VITE_SUPABASE_URL?: string;
  readonly VITE_SUPABASE_ANON_KEY?: string;
  readonly VITE_DEFAULT_LNG?: string;
  readonly VITE_DEFAULT_LAT?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

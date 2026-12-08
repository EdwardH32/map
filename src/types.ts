export type LngLat = [number, number];

export interface Maneuver {
  type: string;
  modifier?: string;
  location: LngLat;
  bearingAfter: number;
  exit?: number;
}

export interface Step {
  maneuver: Maneuver;
  name: string;
  ref?: string;
  destinations?: string;
  exits?: string;
  distance: number;
  duration: number;
  instruction: string;
  /** Distance along the route (meters) where this step's maneuver happens. */
  startDist: number;
}

export interface Route {
  coords: LngLat[];
  /** Cumulative distance (meters) at each coordinate. */
  cum: number[];
  distance: number;
  duration: number;
  steps: Step[];
  summary: string;
}

export interface Place {
  name: string;
  label: string;
  coord: LngLat;
}

export interface Fix {
  coord: LngLat;
  heading: number | null;
  /** meters / second */
  speed: number | null;
  accuracy: number;
  timestamp: number;
}

export type ReportType = 'police' | 'accident' | 'hazard' | 'traffic' | 'closure' | 'camera';

export interface Report {
  id: string;
  type: ReportType;
  lat: number;
  lng: number;
  heading: number | null;
  note: string | null;
  user_id: string;
  created_at: string;
  expires_at: string;
  thumbs_up: number;
  not_there: number;
}

export interface NewReport {
  type: ReportType;
  lat: number;
  lng: number;
  heading: number | null;
  note: string | null;
}

export interface Profile {
  id: string;
  display_name: string;
  points: number;
}

export interface UserInfo {
  id: string;
  email: string | null;
  anonymous: boolean;
}

export interface Bounds {
  west: number;
  south: number;
  east: number;
  north: number;
}

import { GEOCODER_URL } from '../config';
import type { LngLat, Place } from '../types';

/* eslint-disable @typescript-eslint/no-explicit-any */

function toPlace(f: any): Place {
  const p = f.properties ?? {};
  const street = [p.housenumber, p.street].filter(Boolean).join(' ');
  const name = p.name || street || p.city || 'Dropped pin';
  const parts = [p.name && street ? street : null, p.city || p.district, p.state, p.country];
  const label = [...new Set(parts.filter((x) => x && x !== name))].join(', ');
  return { name, label, coord: f.geometry.coordinates as LngLat };
}

export async function searchPlaces(q: string, near?: LngLat | null, signal?: AbortSignal): Promise<Place[]> {
  const params = new URLSearchParams({ q, limit: '7' });
  if (near) {
    params.set('lon', near[0].toFixed(5));
    params.set('lat', near[1].toFixed(5));
  }
  const res = await fetch(`${GEOCODER_URL}/api/?${params}`, { signal });
  if (!res.ok) throw new Error(`Search failed (${res.status})`);
  const json = await res.json();
  return (json.features ?? []).map(toPlace);
}

export async function reverseGeocode(c: LngLat): Promise<Place> {
  try {
    const res = await fetch(`${GEOCODER_URL}/reverse?lon=${c[0]}&lat=${c[1]}&limit=1`);
    const json = await res.json();
    const f = json.features?.[0];
    if (f) return { ...toPlace(f), coord: c };
  } catch {
    /* fall through */
  }
  return { name: 'Dropped pin', label: `${c[1].toFixed(5)}, ${c[0].toFixed(5)}`, coord: c };
}

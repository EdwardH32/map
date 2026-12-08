import { useEffect, useRef, useState } from 'react';
import type { Fix, LngLat } from '../types';
import { bearing, distance } from './geo';

export function useGeolocation() {
  const [fix, setFix] = useState<Fix | null>(null);
  const [error, setError] = useState<string | null>(null);
  const last = useRef<Fix | null>(null);

  useEffect(() => {
    if (!('geolocation' in navigator)) {
      setError('Geolocation not supported');
      return;
    }
    const id = navigator.geolocation.watchPosition(
      (p) => {
        const coord: LngLat = [p.coords.longitude, p.coords.latitude];
        const prev = last.current;
        const moved = prev ? distance(prev.coord, coord) : 0;
        const dt = prev ? (p.timestamp - prev.timestamp) / 1000 : 0;

        let speed = p.coords.speed;
        if ((speed == null || Number.isNaN(speed)) && prev && dt > 0) speed = moved / dt;

        // Device heading is often null or junk when slow; derive it from movement instead.
        let heading = p.coords.heading;
        if (heading == null || Number.isNaN(heading) || (speed ?? 0) < 1.5) {
          heading = prev && moved > 6 ? bearing(prev.coord, coord) : prev?.heading ?? null;
        }

        const f: Fix = { coord, heading, speed: speed ?? null, accuracy: p.coords.accuracy, timestamp: p.timestamp };
        last.current = f;
        setFix(f);
        setError(null);
      },
      (e) => setError(e.message || 'Location unavailable'),
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 },
    );
    return () => navigator.geolocation.clearWatch(id);
  }, []);

  return { fix, error };
}

let wakeLock: { release(): Promise<void> } | null = null;

export async function keepScreenOn(on: boolean) {
  try {
    if (on && 'wakeLock' in navigator && !wakeLock) {
      wakeLock = await (navigator as Navigator & { wakeLock: { request(t: 'screen'): Promise<{ release(): Promise<void> }> } }).wakeLock.request('screen');
    } else if (!on && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch {
    /* not supported / denied */
  }
}

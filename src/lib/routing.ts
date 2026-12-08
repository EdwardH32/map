import { OSRM_URL } from '../config';
import type { LngLat, Route, Step } from '../types';
import { cumulative } from './geo';
import { instructionFor } from './instructions';

/* eslint-disable @typescript-eslint/no-explicit-any */

export async function getRoutes(
  from: LngLat,
  to: LngLat,
  opts: { heading?: number | null; alternatives?: boolean; signal?: AbortSignal } = {},
): Promise<Route[]> {
  const params = new URLSearchParams({
    overview: 'full',
    geometries: 'geojson',
    steps: 'true',
    alternatives: String(opts.alternatives ?? true),
  });
  // When rerouting, tell OSRM which way we're facing so it doesn't route us into a U-turn.
  if (opts.heading != null) params.set('bearings', `${Math.round(opts.heading)},60;`);

  const coords = `${from[0]},${from[1]};${to[0]},${to[1]}`;
  const res = await fetch(`${OSRM_URL}/route/v1/driving/${coords}?${params}`, { signal: opts.signal });
  if (!res.ok) throw new Error(`Routing failed (${res.status})`);
  const json = await res.json();
  if (json.code !== 'Ok' || !json.routes?.length) throw new Error(json.message || 'No route found');
  return json.routes.map(parseRoute);
}

function parseRoute(r: any): Route {
  const coords: LngLat[] = r.geometry.coordinates;
  const cum = cumulative(coords);
  const total = cum[cum.length - 1];
  const raw: any[] = r.legs.flatMap((l: any) => l.steps);

  const stepSum = raw.reduce((a, s) => a + s.distance, 0) || 1;
  const scale = total / stepSum;

  let acc = 0;
  const steps: Step[] = raw.map((s) => {
    const step: Step = {
      maneuver: {
        type: s.maneuver.type,
        modifier: s.maneuver.modifier,
        location: s.maneuver.location,
        bearingAfter: s.maneuver.bearing_after ?? 0,
        exit: s.maneuver.exit,
      },
      name: s.name ?? '',
      ref: s.ref,
      destinations: s.destinations,
      exits: s.exits,
      distance: s.distance,
      duration: s.duration,
      instruction: instructionFor(s),
      startDist: acc * scale,
    };
    acc += s.distance;
    return step;
  });

  // Make sure "arrive" lands exactly at the end of the line.
  if (steps.length) steps[steps.length - 1].startDist = total;

  return {
    coords,
    cum,
    distance: total,
    duration: r.duration,
    steps,
    summary: r.legs.map((l: any) => l.summary).filter(Boolean).join(', '),
  };
}

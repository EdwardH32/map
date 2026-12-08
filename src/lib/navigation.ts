import type { LngLat, Route } from '../types';
import { snapToLine, type Snap } from './geo';
import { spokenDistance } from './units';
import { speak } from './voice';

export interface Progress {
  snap: Snap;
  /** Index of the step whose maneuver comes next. */
  stepIdx: number;
  distToManeuver: number;
  remaining: number;
  remainingTime: number;
  arrived: boolean;
}

export function computeProgress(route: Route, pos: LngLat, hint?: number | null): Progress {
  const snap = snapToLine(route.coords, route.cum, pos, hint);
  const total = route.distance;
  const along = snap.along;

  let stepIdx = route.steps.findIndex((s, i) => i > 0 && s.startDist > along + 3);
  if (stepIdx === -1) stepIdx = route.steps.length - 1;

  const remaining = Math.max(0, total - along);
  return {
    snap,
    stepIdx,
    distToManeuver: Math.max(0, route.steps[stepIdx].startDist - along),
    remaining,
    remainingTime: total > 0 ? route.duration * (remaining / total) : 0,
    arrived: remaining < 25 && snap.dist < 60,
  };
}

/** The remaining part of the route, starting at the snapped position. */
export function remainingLine(route: Route, p: Progress): LngLat[] {
  return [p.snap.point, ...route.coords.slice(p.snap.seg + 1)];
}

/**
 * Decides when to speak turn prompts. Three tiers per maneuver (far / mid / now),
 * with distances scaled by speed so highway prompts come earlier.
 */
export class Announcer {
  private said = new Set<string>();

  reset() {
    this.said.clear();
  }

  update(route: Route, p: Progress, speed: number, imperial: boolean) {
    const step = route.steps[p.stepIdx];
    if (!step) return;
    const d = p.distToManeuver;
    const v = Math.max(speed, 8);
    const nearD = Math.max(40, v * 4);
    const midD = Math.max(250, v * 12);
    const farD = Math.max(1200, v * 50);
    const key = (t: string) => `${p.stepIdx}:${t}`;
    const lower = step.instruction.charAt(0).toLowerCase() + step.instruction.slice(1);
    const isArrive = step.maneuver.type === 'arrive';

    if (d <= nearD) {
      if (!this.said.has(key('near'))) {
        this.mark(p.stepIdx, ['far', 'mid', 'near']);
        if (!isArrive) speak(step.instruction, true);
      }
    } else if (d <= midD) {
      if (!this.said.has(key('mid'))) {
        this.mark(p.stepIdx, ['far', 'mid']);
        speak(`In ${spokenDistance(d, imperial)}, ${lower}`, true);
      }
    } else if (d <= farD && d > midD + 300) {
      if (!this.said.has(key('far'))) {
        this.mark(p.stepIdx, ['far']);
        speak(`In ${spokenDistance(d, imperial)}, ${lower}`);
      }
    }
  }

  private mark(idx: number, tiers: string[]) {
    for (const t of tiers) this.said.add(`${idx}:${t}`);
  }
}

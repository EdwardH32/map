// Turns OSRM maneuvers into human sentences (a small subset of osrm-text-instructions).

interface RawStep {
  name?: string;
  ref?: string;
  destinations?: string;
  exits?: string;
  maneuver: { type: string; modifier?: string; bearing_after?: number; exit?: number };
}

const CARDINALS = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];

function cardinal(b = 0) {
  return CARDINALS[Math.round(((b % 360) + 360) % 360 / 45) % 8];
}

function ordinal(n: number) {
  const words = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];
  return words[n - 1] ?? `${n}th`;
}

function side(mod?: string) {
  return mod?.includes('left') ? 'left' : 'right';
}

function roadName(s: RawStep) {
  if (s.name && s.ref && !s.name.includes(s.ref)) return `${s.name} (${s.ref})`;
  return s.name || s.ref || '';
}

function toward(s: RawStep) {
  const d = s.destinations?.split(':').pop()?.split(',')[0]?.trim();
  return d ? ` toward ${d}` : '';
}

export function instructionFor(s: RawStep): string {
  const { type, modifier, exit } = s.maneuver;
  const road = roadName(s);
  const onto = road ? ` onto ${road}` : '';

  switch (type) {
    case 'depart':
      return `Head ${cardinal(s.maneuver.bearing_after)}${road ? ` on ${road}` : ''}`;
    case 'arrive':
      if (modifier?.includes('left')) return 'Your destination is on the left';
      if (modifier?.includes('right')) return 'Your destination is on the right';
      return 'You have arrived';
    case 'new name':
      return road ? `Continue onto ${road}` : 'Continue';
    case 'merge':
      return `Merge ${side(modifier)}${onto}`;
    case 'on ramp':
      return `Take the ramp on the ${side(modifier)}${toward(s) || onto}`;
    case 'off ramp': {
      const exitNo = s.exits ? ` ${s.exits.split(';')[0]}` : '';
      return `Take exit${exitNo} on the ${side(modifier)}${toward(s) || onto}`;
    }
    case 'fork':
      return `Keep ${side(modifier)} at the fork${toward(s) || onto}`;
    case 'end of road':
      return `At the end of the road, turn ${side(modifier)}${onto}`;
    case 'roundabout':
    case 'rotary':
      return exit ? `At the roundabout, take the ${ordinal(exit)} exit${onto}` : `Enter the roundabout${onto}`;
    case 'roundabout turn':
      return `At the roundabout, turn ${side(modifier)}${onto}`;
    case 'exit roundabout':
    case 'exit rotary':
      return `Exit the roundabout${onto}`;
    case 'continue':
    case 'turn':
    default:
      if (modifier === 'uturn') return `Make a U-turn${onto}`;
      if (!modifier || modifier === 'straight') return `Continue straight${onto}`;
      if (type === 'continue') return `Keep ${modifier.replace('slight ', '')}${onto}`;
      return `Turn ${modifier}${onto}`;
  }
}

/** Rotation (degrees) for the maneuver arrow icon. */
export function arrowAngle(modifier?: string, type?: string): number {
  if (type === 'roundabout' || type === 'rotary') return 0;
  switch (modifier) {
    case 'slight right': return 45;
    case 'right': return 90;
    case 'sharp right': return 135;
    case 'uturn': return 180;
    case 'sharp left': return -135;
    case 'left': return -90;
    case 'slight left': return -45;
    default: return 0;
  }
}

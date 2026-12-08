import { arrowAngle } from '../lib/instructions';
import type { Step } from '../types';

export function ManeuverIcon({ step, size = 44 }: { step: Step; size?: number }) {
  const { type, modifier } = step.maneuver;

  if (type === 'arrive') {
    return <span style={{ fontSize: size * 0.75, lineHeight: 1 }}>🏁</span>;
  }

  const stroke = { stroke: 'currentColor', strokeWidth: 5.5, fill: 'none', strokeLinecap: 'round', strokeLinejoin: 'round' } as const;

  if (modifier === 'uturn') {
    return (
      <svg viewBox="0 0 48 48" width={size} height={size} aria-hidden>
        <path d="M30 44 V20 a8 8 0 0 0 -16 0 V30" {...stroke} />
        <polygon points="6,28 22,28 14,38" fill="currentColor" />
      </svg>
    );
  }

  const roundabout = type === 'roundabout' || type === 'rotary';
  const a = (arrowAngle(modifier, roundabout ? undefined : type) * Math.PI) / 180;
  const dx = Math.sin(a);
  const dy = -Math.cos(a);
  const jx = 24;
  const jy = roundabout ? 22 : 27;
  const L = roundabout ? 9 : 11;
  const ex = jx + dx * L;
  const ey = jy + dy * L;
  const px = -dy;
  const py = dx;
  const head = [
    [ex + dx * 9, ey + dy * 9],
    [ex + px * 8, ey + py * 8],
    [ex - px * 8, ey - py * 8],
  ]
    .map((p) => p.join(','))
    .join(' ');

  return (
    <svg viewBox="0 0 48 48" width={size} height={size} aria-hidden>
      {roundabout && <circle cx="24" cy="22" r="8" {...stroke} strokeWidth={4} opacity={0.6} />}
      <path d={`M24 45 L24 ${jy} L${ex} ${ey}`} {...stroke} />
      <polygon points={head} fill="currentColor" />
    </svg>
  );
}

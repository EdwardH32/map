import type { Progress } from '../lib/navigation';
import { formatClock, formatDistance, formatDuration, formatSpeed } from '../lib/units';
import type { Place, Route } from '../types';
import { ManeuverIcon } from './ManeuverIcon';

export function NavBanner({ route, prog, imperial }: { route: Route; prog: Progress | null; imperial: boolean }) {
  const idx = prog?.stepIdx ?? 1;
  const step = route.steps[Math.min(idx, route.steps.length - 1)];
  const then = route.steps[idx + 1];
  const dist = prog?.distToManeuver ?? step.distance;
  const showThen = then && step.maneuver.type !== 'arrive' && then.startDist - step.startDist < 300;

  return (
    <div className="nav-banner">
      <div className="nav-main">
        <div className="nav-icon">
          <ManeuverIcon step={step} size={52} />
          <div className="nav-dist">{formatDistance(dist, imperial)}</div>
        </div>
        <div className="nav-text">{step.instruction}</div>
      </div>
      {showThen && (
        <div className="nav-then">
          Then <ManeuverIcon step={then} size={22} /> <span>{then.instruction}</span>
        </div>
      )}
    </div>
  );
}

export function NavFooter({
  route,
  prog,
  imperial,
  speed,
  onEnd,
}: {
  route: Route;
  prog: Progress | null;
  imperial: boolean;
  speed: number | null;
  onEnd: () => void;
}) {
  const remainingTime = prog?.remainingTime ?? route.duration;
  const remaining = prog?.remaining ?? route.distance;
  const eta = new Date(Date.now() + remainingTime * 1000);

  return (
    <div className="nav-footer">
      <div className="speedo">
        <b>{formatSpeed(speed, imperial)}</b>
        <small>{imperial ? 'mph' : 'km/h'}</small>
      </div>
      <div className="eta">
        <div className="eta-time">{formatClock(eta)}</div>
        <div className="eta-sub">
          {formatDuration(remainingTime)} · {formatDistance(remaining, imperial)}
        </div>
      </div>
      <button className="btn danger" onClick={onEnd}>
        End
      </button>
    </div>
  );
}

export function RoutePreview({
  dest,
  routes,
  activeIdx,
  loading,
  imperial,
  onSelect,
  onGo,
  onCancel,
}: {
  dest: Place;
  routes: Route[];
  activeIdx: number;
  loading: boolean;
  imperial: boolean;
  onSelect: (i: number) => void;
  onGo: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="sheet preview">
      <div className="sheet-head">
        <div>
          <div className="dest-name">{dest.name}</div>
          <div className="muted small">{dest.label}</div>
        </div>
        <button className="icon-btn" onClick={onCancel} aria-label="Cancel">
          ✕
        </button>
      </div>
      {loading && <div className="muted pad">Finding routes…</div>}
      {!loading && routes.length === 0 && <div className="muted pad">No route found.</div>}
      <div className="route-list">
        {routes.map((r, i) => (
          <button key={i} className={`route-opt ${i === activeIdx ? 'active' : ''}`} onClick={() => onSelect(i)}>
            <div className="route-time">{formatDuration(r.duration)}</div>
            <div className="muted small">
              {formatDistance(r.distance, imperial)}
              {r.summary ? ` · via ${r.summary}` : ''}
            </div>
            {i === 0 && routes.length > 1 && <span className="tag">Fastest</span>}
          </button>
        ))}
      </div>
      <button className="btn primary big" disabled={!routes.length} onClick={onGo}>
        Go now
      </button>
    </div>
  );
}

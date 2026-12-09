import { useEffect, useRef, useState } from 'react';
import { searchPlaces } from '../lib/geocode';
import type { LngLat, Place } from '../types';

interface Props {
  near: LngLat | null;
  onPick: (p: Place) => void;
  onProfile: () => void;
  points: number | null;
}

const RECENTS_KEY = 'recent-places';

function loadRecents(): Place[] {
  try {
    return JSON.parse(localStorage.getItem(RECENTS_KEY) || '[]');
  } catch {
    return [];
  }
}

export function SearchBar({ near, onPick, onProfile, points }: Props) {
  const [q, setQ] = useState('');
  const [focused, setFocused] = useState(false);
  const [results, setResults] = useState<Place[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const nearRef = useRef(near);
  nearRef.current = near;

  useEffect(() => {
    const query = q.trim();
    if (query.length < 2) {
      setResults([]);
      setErr(null);
      return;
    }
    const ctrl = new AbortController();
    const t = setTimeout(async () => {
      setLoading(true);
      try {
        setResults(await searchPlaces(query, nearRef.current, ctrl.signal));
        setErr(null);
      } catch (e) {
        if (!ctrl.signal.aborted) setErr((e as Error).message);
      } finally {
        if (!ctrl.signal.aborted) setLoading(false);
      }
    }, 300);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [q]);

  const pick = (p: Place) => {
    const recents = [p, ...loadRecents().filter((r) => r.label !== p.label || r.name !== p.name)].slice(0, 6);
    localStorage.setItem(RECENTS_KEY, JSON.stringify(recents));
    setQ('');
    setResults([]);
    setFocused(false);
    (document.activeElement as HTMLElement | null)?.blur();
    onPick(p);
  };

  const list = q.trim().length >= 2 ? results : focused ? loadRecents() : [];

  return (
    <div className={`search ${focused ? 'focused' : ''}`}>
      <div className="search-row">
        <span className="search-icon">🔍</span>
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={() => setTimeout(() => setFocused(false), 150)}
          placeholder="Where to?"
          enterKeyHint="search"
          onKeyDown={(e) => e.key === 'Enter' && results[0] && pick(results[0])}
        />
        {loading && <span className="spinner" />}
        {q && (
          <button className="icon-btn" onClick={() => setQ('')} aria-label="Clear">
            ✕
          </button>
        )}
        <button className="avatar" onClick={onProfile} aria-label="Profile">
          {points != null ? <b>{points}</b> : '👤'}
        </button>
      </div>
      {!focused && <div className="search-hint">Long-press the map to drive anywhere</div>}
      {focused && (list.length > 0 || err) && (
        <ul className="results">
          {err && <li className="muted">{err}</li>}
          {q.trim().length < 2 && list.length > 0 && <li className="results-head">Recent</li>}
          {list.map((p, i) => (
            <li key={`${p.coord.join()}-${i}`}>
              <button onMouseDown={(e) => e.preventDefault()} onClick={() => pick(p)}>
                <span className="r-name">{p.name}</span>
                <span className="r-label">{p.label}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

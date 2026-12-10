import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ProfileSheet, ReportCard, ReportSheet, SettingsSheet, type Settings } from './components/Sheets';
import { NavBanner, NavFooter, RoutePreview } from './components/Nav';
import { SearchBar } from './components/SearchBar';
import { APP_NAME, DEFAULT_CENTER, TOMTOM_KEY } from './config';
import { backend } from './lib/backend';
import { bearing, pointAlong, snapToLine } from './lib/geo';
import { reverseGeocode } from './lib/geocode';
import { Announcer, computeProgress, remainingLine, type Progress } from './lib/navigation';
import { REPORT_TYPES } from './lib/reportTypes';
import { getRoutes } from './lib/routing';
import { defaultImperial } from './lib/units';
import { keepScreenOn, useGeolocation } from './lib/useGeolocation';
import { setMuted, speak, unlockVoice } from './lib/voice';
import { MapController } from './map/MapController';
import type { Fix, LngLat, Place, Profile, Report, ReportType, Route, UserInfo } from './types';

type Mode = 'browse' | 'preview' | 'nav';
const SIM_MPS = 15; // ~34 mph

const errMsg = (e: unknown) => (e as { message?: string })?.message ?? String(e);
const isLive = (r: Report) => new Date(r.expires_at).getTime() > Date.now();

function loadSettings(): Settings {
  const saved = JSON.parse(localStorage.getItem('settings') || '{}');
  return {
    dark: saved.dark ?? true,
    traffic: saved.traffic ?? false,
    buildings3d: saved.buildings3d ?? true,
    imperial: saved.imperial ?? defaultImperial(),
    muted: localStorage.getItem('muted') === '1',
    sim: false,
    simMult: 1,
  };
}

export default function App() {
  const mapEl = useRef<HTMLDivElement>(null);
  const ctlRef = useRef<MapController | null>(null);

  const [settings, setSettings] = useState<Settings>(loadSettings);
  const { dark, traffic, buildings3d, imperial, sim, simMult } = settings;

  const [mode, setMode] = useState<Mode>('browse');
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const [dest, setDest] = useState<Place | null>(null);
  const [routes, setRoutes] = useState<Route[]>([]);
  const [activeIdx, setActiveIdx] = useState(0);
  const [routing, setRouting] = useState(false);
  const route: Route | null = routes[activeIdx] ?? null;
  const [prog, setProg] = useState<Progress | null>(null);
  const [following, setFollowing] = useState(true);
  const [tilted, setTilted] = useState(false);

  const gps = useGeolocation();
  const [simFix, setSimFix] = useState<Fix | null>(null);
  const fix = sim && mode === 'nav' ? simFix : gps.fix;

  const [reports, setReports] = useState<Map<string, Report>>(new Map());
  const [sheet, setSheet] = useState<null | 'report' | 'profile' | 'settings'>(null);
  const [selReport, setSelReport] = useState<Report | null>(null);
  const [ahead, setAhead] = useState<Report | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const [user, setUser] = useState<UserInfo | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);

  // Navigation bookkeeping that shouldn't trigger renders.
  const hintRef = useRef<number | null>(null);
  const offCountRef = useRef(0);
  const lastRerouteRef = useRef(0);
  const lastSampleRef = useRef(0);
  const simDistRef = useRef(0);
  const announcer = useRef(new Announcer()).current;
  const alertedRef = useRef(new Set<string>());
  const flewToGps = useRef(false);

  const toastTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const toast = useCallback((m: string) => {
    setToastMsg(m);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToastMsg(null), 3500);
  }, []);

  const updateSettings = (patch: Partial<Settings>) => {
    setSettings((s) => {
      const next = { ...s, ...patch };
      localStorage.setItem('settings', JSON.stringify({ dark: next.dark, traffic: next.traffic, buildings3d: next.buildings3d, imperial: next.imperial }));
      return next;
    });
    if (patch.muted != null) setMuted(patch.muted);
    if (patch.sim === true) simDistRef.current = prog?.snap.along ?? 0;
  };

  /* ------------------------------ map setup ------------------------------ */

  // Latest handlers, so map callbacks never see stale state.
  const handlers = useRef({
    longPress: (_c: LngLat) => {},
    routeClick: (_i: number) => {},
    reportClick: (_r: Report) => {},
    viewChange: () => {},
  });

  useEffect(() => {
    const saved = JSON.parse(localStorage.getItem('last-center') || 'null');
    const ctl = new MapController(mapEl.current!, saved ?? DEFAULT_CENTER, settings.dark);
    ctlRef.current = ctl;
    ctl.onLongPress = (c) => handlers.current.longPress(c);
    ctl.onRouteClick = (i) => handlers.current.routeClick(i);
    ctl.onReportClick = (r) => handlers.current.reportClick(r);
    ctl.onViewChange = () => handlers.current.viewChange();
    ctl.onUserMove = () => setFollowing(false);
    ctl.onPitchChange = setTilted;
    return () => {
      ctl.destroy();
      ctlRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => ctlRef.current?.setDark(dark), [dark]);
  useEffect(() => ctlRef.current?.setTraffic(traffic), [traffic]);
  useEffect(() => ctlRef.current?.setBuildings3d(buildings3d), [buildings3d]);

  // Fly to the user the first time we get a GPS fix.
  useEffect(() => {
    if (gps.fix && !flewToGps.current && modeRef.current === 'browse') {
      flewToGps.current = true;
      ctlRef.current?.flyTo(gps.fix.coord, 15);
    }
  }, [gps.fix]);

  /* ------------------------------ auth ------------------------------ */

  const refreshProfile = useCallback(() => {
    backend.getProfile().then(setProfile).catch(() => {});
  }, []);

  useEffect(() => {
    backend.getUser().then(setUser);
    return backend.onAuthChange(setUser);
  }, []);
  useEffect(refreshProfile, [user, refreshProfile]);

  /* ------------------------------ reports ------------------------------ */

  const loadReports = useCallback(async () => {
    const ctl = ctlRef.current;
    if (!ctl) return;
    try {
      const list = await backend.fetchReports(ctl.bounds());
      setReports((prev) => {
        const next = new Map(prev);
        for (const r of list) next.set(r.id, r);
        for (const [id, r] of next) if (!isLive(r)) next.delete(id);
        return next;
      });
    } catch (e) {
      console.warn('reports', e);
    }
  }, []);

  useEffect(() => {
    const unsub = backend.subscribeReports((ev) => {
      setReports((prev) => {
        const next = new Map(prev);
        if (ev.kind === 'delete' || !isLive(ev.report)) next.delete(ev.kind === 'delete' ? ev.id : ev.report.id);
        else next.set(ev.report.id, ev.report);
        return next;
      });
    });
    // Prune expired reports periodically.
    const iv = setInterval(() => {
      setReports((prev) => {
        const next = new Map([...prev].filter(([, r]) => isLive(r)));
        return next.size === prev.size ? prev : next;
      });
    }, 30_000);
    return () => {
      unsub();
      clearInterval(iv);
    };
  }, []);

  const reportList = useMemo(() => [...reports.values()], [reports]);
  useEffect(() => ctlRef.current?.setReports(reportList), [reportList]);

  // Which reports sit on the active route (and face the same way), and how far along it.
  const reportsOnRoute = useMemo(() => {
    if (!route || mode !== 'nav') return [];
    const out: { report: Report; along: number }[] = [];
    for (const r of reportList) {
      const s = snapToLine(route.coords, route.cum, [r.lng, r.lat]);
      if (s.dist > 35) continue;
      if (r.heading != null) {
        const segB = bearing(route.coords[s.seg], route.coords[s.seg + 1] ?? route.coords[s.seg]);
        const diff = Math.abs(((r.heading - segB + 540) % 360) - 180);
        if (diff > 90) continue; // opposite carriageway
      }
      out.push({ report: r, along: s.along });
    }
    return out;
  }, [route, reportList, mode]);

  const submitReport = async (type: ReportType) => {
    setSheet(null);
    const at = fix?.coord ?? ctlRef.current?.center();
    if (!at) return;
    try {
      await backend.ensureUser();
      const r = await backend.createReport({ type, lat: at[1], lng: at[0], heading: fix?.heading ?? null, note: null });
      setReports((prev) => new Map(prev).set(r.id, r));
      toast(`${REPORT_TYPES[type].emoji} ${REPORT_TYPES[type].label} reported. +1`);
      refreshProfile();
    } catch (e) {
      toast(errMsg(e));
      if (backend.live && !user) setSheet('profile');
    }
  };

  const vote = async (r: Report, stillThere: boolean) => {
    setSelReport(null);
    setAhead(null);
    try {
      await backend.ensureUser();
      const upd = await backend.vote(r.id, stillThere);
      setReports((prev) => {
        const next = new Map(prev);
        if (isLive(upd)) next.set(upd.id, upd);
        else next.delete(upd.id);
        return next;
      });
      toast(stillThere ? 'Thanks for confirming. +1' : 'Thanks for checking. +1');
      refreshProfile();
    } catch (e) {
      toast(errMsg(e));
    }
  };

  // Auto-dismiss the "report ahead" card.
  useEffect(() => {
    if (!ahead) return;
    const t = setTimeout(() => setAhead(null), 15_000);
    return () => clearTimeout(t);
  }, [ahead]);

  /* ------------------------------ routing ------------------------------ */

  useEffect(() => ctlRef.current?.setRoutes(routes, activeIdx), [routes, activeIdx]);

  const requestRoutes = async (place: Place) => {
    const ctl = ctlRef.current;
    if (!ctl) return;
    setDest(place);
    setMode('preview');
    setRoutes([]);
    setActiveIdx(0);
    setRouting(true);
    ctl.setDestination(place.coord);
    const from = gps.fix?.coord ?? ctl.center();
    if (!gps.fix) toast('No GPS fix yet. Routing from the map center.');
    try {
      const rs = await getRoutes(from, place.coord, { heading: gps.fix?.heading });
      if (modeRef.current !== 'preview') return;
      setRoutes(rs);
      ctl.fitRoute(rs[0]);
    } catch (e) {
      toast(errMsg(e));
    } finally {
      setRouting(false);
    }
  };

  const clearTrip = () => {
    const ctl = ctlRef.current;
    setMode('browse');
    setRoutes([]);
    setDest(null);
    setProg(null);
    setAhead(null);
    setSimFix(null);
    ctl?.setDestination(null);
    ctl?.setRemaining(null);
    ctl?.resetCamera();
    keepScreenOn(false);
  };

  const startNav = () => {
    if (!route) return;
    unlockVoice();
    setRoutes([route]);
    setActiveIdx(0);
    setMode('nav');
    setFollowing(true);
    hintRef.current = null;
    offCountRef.current = 0;
    simDistRef.current = 0;
    announcer.reset();
    alertedRef.current.clear();
    keepScreenOn(true);
    speak(`Let's go. ${route.steps[0]?.instruction ?? ''}`, true);
    if (sim) {
      const c = route.coords;
      setSimFix({ coord: c[0], heading: bearing(c[0], c[1] ?? c[0]), speed: 0, accuracy: 5, timestamp: Date.now() });
    }
  };

  const reroute = async (from: Fix) => {
    if (!dest) return;
    lastRerouteRef.current = Date.now();
    offCountRef.current = 0;
    speak('Recalculating', true);
    try {
      const [r] = await getRoutes(from.coord, dest.coord, { heading: from.heading, alternatives: false });
      if (modeRef.current !== 'nav') return;
      hintRef.current = null;
      simDistRef.current = 0;
      announcer.reset();
      setRoutes([r]);
      setActiveIdx(0);
    } catch (e) {
      toast(`Reroute failed: ${errMsg(e)}`);
    }
  };

  /* ------------------------------ simulator ------------------------------ */

  useEffect(() => {
    if (!sim || mode !== 'nav' || !route) return;
    const iv = setInterval(() => {
      const speed = SIM_MPS * simMult;
      simDistRef.current += speed * 0.5;
      const { point, seg } = pointAlong(route.coords, route.cum, simDistRef.current);
      const next = route.coords[seg + 1] ?? point;
      setSimFix({ coord: point, heading: bearing(route.coords[seg], next), speed, accuracy: 5, timestamp: Date.now() });
    }, 500);
    return () => clearInterval(iv);
  }, [sim, mode, route, simMult]);

  /* ------------------------------ nav loop (runs per GPS fix) ------------------------------ */

  useEffect(() => {
    const ctl = ctlRef.current;
    if (!ctl) return;
    ctl.setUser(fix, mode === 'nav');
    if (!fix || mode !== 'nav' || !route) return;

    const p = computeProgress(route, fix.coord, hintRef.current);
    hintRef.current = p.snap.seg;
    setProg(p);
    ctl.setRemaining(remainingLine(route, p));
    if (following) ctl.follow(fix);

    if (p.arrived) {
      speak(`You have arrived${dest ? ` at ${dest.name}` : ''}`, true);
      toast(`🏁 Arrived${dest ? ` at ${dest.name}` : ''}`);
      clearTrip();
      return;
    }

    // Off-route detection → reroute.
    const off = p.snap.dist > Math.max(40, fix.accuracy * 1.5);
    offCountRef.current = off ? offCountRef.current + 1 : 0;
    if (offCountRef.current >= 3 && Date.now() - lastRerouteRef.current > 10_000) {
      reroute(fix);
      return;
    }

    announcer.update(route, p, fix.speed ?? 0, imperial);

    // Reports ahead on the route.
    for (const { report, along } of reportsOnRoute) {
      const d = along - p.snap.along;
      if (d > 0 && d < 800 && !alertedRef.current.has(report.id)) {
        alertedRef.current.add(report.id);
        speak(REPORT_TYPES[report.type].spoken);
        setAhead(report);
      }
    }

    // Anonymous speed samples: the start of your own traffic data.
    if (!sim && backend.live && user && fix.speed != null && Date.now() - lastSampleRef.current > 15_000) {
      lastSampleRef.current = Date.now();
      backend
        .pushSpeedSample({ lat: fix.coord[1], lng: fix.coord[0], speed: fix.speed, heading: fix.heading })
        .catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fix]);

  useEffect(() => {
    if (mode === 'nav' && following && fix) ctlRef.current?.follow(fix);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [following]);

  /* ------------------------------ map event handlers ------------------------------ */

  const viewTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  handlers.current = {
    longPress: async (c) => {
      if (modeRef.current === 'nav') return;
      requestRoutes(await reverseGeocode(c));
    },
    routeClick: (i) => {
      if (modeRef.current === 'preview') setActiveIdx(i);
    },
    reportClick: (r) => setSelReport(reports.get(r.id) ?? r),
    viewChange: () => {
      clearTimeout(viewTimer.current);
      viewTimer.current = setTimeout(() => {
        loadReports();
        const c = ctlRef.current?.center();
        if (c) localStorage.setItem('last-center', JSON.stringify(c));
      }, 500);
    },
  };

  const recenter = () => {
    if (mode === 'nav') setFollowing(true);
    else if (gps.fix) ctlRef.current?.flyTo(gps.fix.coord, 16);
    else toast(gps.error ?? 'Waiting for GPS…');
  };

  /* ------------------------------ render ------------------------------ */

  const speed = fix?.speed ?? null;

  return (
    <div className={`app ${dark ? 'dark' : 'light'} mode-${mode}`}>
      <div ref={mapEl} className="map" />

      {mode === 'browse' && (
        <SearchBar near={gps.fix?.coord ?? null} onPick={requestRoutes} onProfile={() => setSheet('profile')} points={profile?.points ?? null} />
      )}

      {mode === 'nav' && route && <NavBanner route={route} prog={prog} imperial={imperial} />}

      <div className="fabs">
        <button className="fab" onClick={() => setSheet('settings')} aria-label="Settings">
          ⚙️
        </button>
        {mode !== 'nav' && (
          <button className="fab fab-text" onClick={() => setTilted(ctlRef.current?.toggleTilt() ?? false)} aria-label="Toggle 3D view">
            {tilted ? '2D' : '3D'}
          </button>
        )}
        {(mode !== 'nav' || !following) && (
          <button className="fab" onClick={recenter} aria-label="Recenter">
            🎯
          </button>
        )}
      </div>

      {mode !== 'preview' && (
        <button className="fab report-fab" onClick={() => setSheet('report')} aria-label="Report">
          <svg viewBox="0 0 24 24" width="32" height="32" aria-hidden>
            <path d="M12 3.5 L21.5 19.5 H2.5 Z" fill="#fff" stroke="#fff" strokeWidth="3" strokeLinejoin="round" />
            <rect x="10.9" y="8.5" width="2.2" height="6.2" rx="1.1" fill="#ff9e1b" />
            <circle cx="12" cy="17" r="1.3" fill="#ff9e1b" />
          </svg>
        </button>
      )}

      {mode === 'browse' && !backend.live && (
        <div className="demo-pill" onClick={() => setSheet('profile')}>
          {APP_NAME} · demo mode
        </div>
      )}

      {mode === 'preview' && dest && (
        <RoutePreview
          dest={dest}
          routes={routes}
          activeIdx={activeIdx}
          loading={routing}
          imperial={imperial}
          onSelect={(i) => {
            setActiveIdx(i);
            ctlRef.current?.fitRoute(routes[i]);
          }}
          onGo={startNav}
          onCancel={clearTrip}
        />
      )}

      {mode === 'nav' && route && (
        <NavFooter route={route} prog={prog} imperial={imperial} speed={speed} onEnd={clearTrip} />
      )}

      {(ahead || selReport) && (
        <div className="card-slot">
          <ReportCard
            report={(ahead ?? selReport)!}
            ahead={!!ahead}
            mine={(ahead ?? selReport)!.user_id === user?.id}
            onVote={(still) => vote((ahead ?? selReport)!, still)}
            onClose={() => (ahead ? setAhead(null) : setSelReport(null))}
          />
        </div>
      )}

      {sheet === 'report' && <ReportSheet onPick={submitReport} onClose={() => setSheet(null)} />}
      {sheet === 'profile' && (
        <ProfileSheet user={user} profile={profile} onClose={() => setSheet(null)} onChanged={refreshProfile} toast={toast} />
      )}
      {sheet === 'settings' && (
        <SettingsSheet s={settings} set={updateSettings} trafficAvailable={!!TOMTOM_KEY} onClose={() => setSheet(null)} />
      )}

      {toastMsg && <div className="toast">{toastMsg}</div>}
    </div>
  );
}

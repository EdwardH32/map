import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { backend } from '../lib/backend';
import { REPORT_ORDER, REPORT_TYPES } from '../lib/reportTypes';
import { timeAgo } from '../lib/units';
import type { Profile, Report, ReportType, UserInfo } from '../types';

export function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="backdrop" onClick={onClose}>
      <div className="sheet modal" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <h2>{title}</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function ReportSheet({ onPick, onClose }: { onPick: (t: ReportType) => void; onClose: () => void }) {
  return (
    <Sheet title="Report" onClose={onClose}>
      <div className="report-grid">
        {REPORT_ORDER.map((t) => (
          <button key={t} className="report-opt" style={{ '--c': REPORT_TYPES[t].color } as CSSProperties} onClick={() => onPick(t)}>
            <span className="report-emoji">{REPORT_TYPES[t].emoji}</span>
            <span>{REPORT_TYPES[t].label}</span>
          </button>
        ))}
      </div>
      <p className="muted small center">Reported at your current location. +1 point, +3 each time someone confirms it.</p>
    </Sheet>
  );
}

export function ReportCard({
  report,
  ahead,
  mine,
  onVote,
  onClose,
}: {
  report: Report;
  ahead?: boolean;
  mine: boolean;
  onVote: (stillThere: boolean) => void;
  onClose: () => void;
}) {
  const meta = REPORT_TYPES[report.type];
  return (
    <div className={`report-card ${ahead ? 'ahead' : ''}`} style={{ '--c': meta.color } as CSSProperties}>
      <div className="report-card-top">
        <span className="report-emoji big">{meta.emoji}</span>
        <div className="grow">
          <div className="report-title">{ahead ? `${meta.label} ahead` : meta.label}</div>
          <div className="muted small">
            Reported {timeAgo(report.created_at)} · 👍 {report.thumbs_up}
          </div>
          {report.note && <div className="small">{report.note}</div>}
        </div>
        <button className="icon-btn" onClick={onClose} aria-label="Close">
          ✕
        </button>
      </div>
      {mine ? (
        <div className="muted small center">Your report</div>
      ) : (
        <div className="vote-row">
          <button className="btn" onClick={() => onVote(false)}>
            Not there
          </button>
          <button className="btn primary" onClick={() => onVote(true)}>
            👍 Still there
          </button>
        </div>
      )}
    </div>
  );
}

export function ProfileSheet({
  user,
  profile,
  onClose,
  onChanged,
  toast,
}: {
  user: UserInfo | null;
  profile: Profile | null;
  onClose: () => void;
  onChanged: () => void;
  toast: (m: string) => void;
}) {
  const [name, setName] = useState(profile?.display_name ?? '');
  const [email, setEmail] = useState('');
  const [board, setBoard] = useState<Profile[]>([]);

  useEffect(() => setName(profile?.display_name ?? ''), [profile?.display_name]);
  useEffect(() => {
    backend.leaderboard().then(setBoard).catch(() => {});
  }, [profile?.points]);

  const saveName = async () => {
    try {
      if (!user) await backend.ensureUser();
      await backend.updateDisplayName(name.trim());
      onChanged();
      toast('Name saved');
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const sendLink = async () => {
    try {
      toast(await backend.signInWithEmail(email.trim()));
    } catch (e) {
      toast((e as Error).message);
    }
  };

  return (
    <Sheet title="You" onClose={onClose}>
      {!backend.live && (
        <p className="note">
          Demo mode: no Supabase configured, so reports and points only live in this browser. Add your Supabase keys to
          <code>.env</code> to go live.
        </p>
      )}

      <div className="stat-row">
        <div className="stat">
          <b>{profile?.points ?? 0}</b>
          <span>points</span>
        </div>
        <div className="stat">
          <b>{board.findIndex((p) => p.id === profile?.id) + 1 || '–'}</b>
          <span>rank</span>
        </div>
      </div>

      <label className="field">
        <span>Display name</span>
        <div className="field-row">
          <input value={name} maxLength={24} onChange={(e) => setName(e.target.value)} placeholder="Road warrior" />
          <button className="btn" disabled={!name.trim() || name === profile?.display_name} onClick={saveName}>
            Save
          </button>
        </div>
      </label>

      {backend.live && (!user || user.anonymous) && (
        <label className="field">
          <span>{user ? 'Save your points with an email' : 'Sign in'}</span>
          <div className="field-row">
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />
            <button className="btn primary" disabled={!email.includes('@')} onClick={sendLink}>
              Send link
            </button>
          </div>
        </label>
      )}
      {backend.live && user && !user.anonymous && (
        <div className="field-row spaced">
          <span className="muted small">Signed in as {user.email}</span>
          <button className="btn" onClick={() => backend.signOut()}>
            Sign out
          </button>
        </div>
      )}

      <h3>Leaderboard</h3>
      <ol className="board">
        {board.map((p, i) => (
          <li key={p.id} className={p.id === profile?.id ? 'me' : ''}>
            <span className="rank">{i + 1}</span>
            <span className="grow">{p.display_name}</span>
            <b>{p.points}</b>
          </li>
        ))}
        {!board.length && <li className="muted">Nobody yet. Go report something.</li>}
      </ol>
    </Sheet>
  );
}

export interface Settings {
  dark: boolean;
  traffic: boolean;
  buildings3d: boolean;
  imperial: boolean;
  muted: boolean;
  sim: boolean;
  simMult: number;
}

type BoolKey = 'dark' | 'traffic' | 'buildings3d' | 'imperial' | 'muted' | 'sim';

function Toggle({ s, set, k, label, hint }: { s: Settings; set: (p: Partial<Settings>) => void; k: BoolKey; label: string; hint?: string }) {
  return (
    <label className="toggle">
      <div className="grow">
        <div>{label}</div>
        {hint && <div className="muted small">{hint}</div>}
      </div>
      <input type="checkbox" checked={s[k]} onChange={(e) => set({ [k]: e.target.checked })} />
    </label>
  );
}

export function SettingsSheet({
  s,
  set,
  trafficAvailable,
  onClose,
}: {
  s: Settings;
  set: (patch: Partial<Settings>) => void;
  trafficAvailable: boolean;
  onClose: () => void;
}) {
  return (
    <Sheet title="Settings" onClose={onClose}>
      <Toggle s={s} set={set} k="dark" label="Night mode" />
      <Toggle
        s={s}
        set={set}
        k="traffic"
        label="Live traffic"
        hint={trafficAvailable ? 'TomTom traffic flow overlay' : 'Set VITE_TOMTOM_KEY to enable'}
      />
      <Toggle s={s} set={set} k="buildings3d" label="3D buildings" hint="Turn off if the map feels slow on an older phone" />
      <a className="drive-link" href="/drive.html">Test-drive the 3D town models (keyboard, QC mode) →</a>
      <Toggle s={s} set={set} k="imperial" label="Miles & feet" />
      <Toggle s={s} set={set} k="muted" label="Mute voice" />
      <Toggle s={s} set={set} k="sim" label="Simulate driving" hint="Fakes GPS along the route. For testing at your desk." />
      {s.sim && (
        <div className="seg">
          {[1, 2, 4, 8].map((m) => (
            <button key={m} className={s.simMult === m ? 'on' : ''} onClick={() => set({ simMult: m })}>
              {m}×
            </button>
          ))}
        </div>
      )}
    </Sheet>
  );
}

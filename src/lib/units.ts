export function defaultImperial(): boolean {
  const saved = localStorage.getItem('imperial');
  if (saved != null) return saved === '1';
  const lang = navigator.language || '';
  return /-(US|GB|LR|MM)$/i.test(lang);
}

const FT = 3.28084;
const MI = 1609.344;

export function formatDistance(m: number, imperial: boolean): string {
  if (imperial) {
    if (m < 0.1 * MI) return `${Math.max(50, Math.round((m * FT) / 50) * 50)} ft`;
    const mi = m / MI;
    return `${mi < 10 ? mi.toFixed(1) : Math.round(mi)} mi`;
  }
  if (m < 1000) return `${m < 100 ? Math.max(10, Math.round(m / 10) * 10) : Math.round(m / 50) * 50} m`;
  const km = m / 1000;
  return `${km < 10 ? km.toFixed(1) : Math.round(km)} km`;
}

export function spokenDistance(m: number, imperial: boolean): string {
  if (imperial) {
    if (m < 0.15 * MI) return `${Math.max(100, Math.round((m * FT) / 100) * 100)} feet`;
    const mi = m / MI;
    if (mi < 0.35) return 'a quarter mile';
    if (mi < 0.65) return 'half a mile';
    if (mi < 0.85) return 'three quarters of a mile';
    if (mi < 1.25) return '1 mile';
    return `${Math.round(mi)} miles`;
  }
  if (m < 950) return `${Math.round(m / 50) * 50} meters`;
  const km = m / 1000;
  return km < 1.5 ? '1 kilometer' : `${Math.round(km)} kilometers`;
}

export function formatDuration(sec: number): string {
  const min = Math.max(1, Math.round(sec / 60));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

export function formatClock(date: Date): string {
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export function formatSpeed(mps: number | null, imperial: boolean): string {
  if (mps == null || mps < 0) return '–';
  return String(Math.round(imperial ? mps * 2.23694 : mps * 3.6));
}

export function timeAgo(iso: string): string {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

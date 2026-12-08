import { createClient, type SupabaseClient, type User } from '@supabase/supabase-js';
import { HAS_BACKEND, SUPABASE_ANON_KEY, SUPABASE_URL } from '../config';
import type { Bounds, NewReport, Profile, Report, UserInfo } from '../types';
import { REPORT_TYPES } from './reportTypes';

export type ReportEvent = { kind: 'upsert'; report: Report } | { kind: 'delete'; id: string };

export interface Backend {
  /** false = demo mode, data lives in this browser only */
  live: boolean;
  getUser(): Promise<UserInfo | null>;
  /** Returns the current user, signing in anonymously if needed. */
  ensureUser(): Promise<UserInfo>;
  onAuthChange(cb: (u: UserInfo | null) => void): () => void;
  signInWithEmail(email: string): Promise<string>;
  signOut(): Promise<void>;
  getProfile(): Promise<Profile | null>;
  updateDisplayName(name: string): Promise<void>;
  leaderboard(): Promise<Profile[]>;
  fetchReports(b: Bounds): Promise<Report[]>;
  subscribeReports(cb: (e: ReportEvent) => void): () => void;
  createReport(r: NewReport): Promise<Report>;
  vote(reportId: string, stillThere: boolean): Promise<Report>;
  pushSpeedSample(s: { lat: number; lng: number; speed: number; heading: number | null }): Promise<void>;
}

/* ------------------------------------------------------------------ */
/* Supabase                                                           */
/* ------------------------------------------------------------------ */

function toUserInfo(u: User | null | undefined): UserInfo | null {
  if (!u) return null;
  return { id: u.id, email: u.email ?? null, anonymous: Boolean(u.is_anonymous) };
}

function supabaseBackend(): Backend {
  const sb: SupabaseClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

  const getUser = async () => toUserInfo((await sb.auth.getSession()).data.session?.user);

  return {
    live: true,
    getUser,

    async ensureUser() {
      const existing = await getUser();
      if (existing) return existing;
      const { data, error } = await sb.auth.signInAnonymously();
      if (error || !data.user) {
        throw new Error('Sign in to report (anonymous sign-in is disabled on this server)');
      }
      return toUserInfo(data.user)!;
    },

    onAuthChange(cb) {
      const { data } = sb.auth.onAuthStateChange((_e, session) => cb(toUserInfo(session?.user)));
      return () => data.subscription.unsubscribe();
    },

    async signInWithEmail(email) {
      const user = await getUser();
      const redirect = window.location.origin + window.location.pathname;
      // Anonymous user: attach the email so their points carry over.
      if (user?.anonymous) {
        const { error } = await sb.auth.updateUser({ email }, { emailRedirectTo: redirect });
        if (!error) return 'Check your email to confirm. Your points will be kept.';
      }
      const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: redirect } });
      if (error) throw error;
      return 'Check your email for a sign-in link.';
    },

    async signOut() {
      await sb.auth.signOut();
    },

    async getProfile() {
      const user = await getUser();
      if (!user) return null;
      const { data } = await sb.from('profiles').select('id, display_name, points').eq('id', user.id).maybeSingle();
      return (data as Profile) ?? null;
    },

    async updateDisplayName(name) {
      const user = await getUser();
      if (!user) throw new Error('Not signed in');
      const { error } = await sb.from('profiles').update({ display_name: name }).eq('id', user.id);
      if (error) throw error;
    },

    async leaderboard() {
      const { data, error } = await sb
        .from('profiles')
        .select('id, display_name, points')
        .order('points', { ascending: false })
        .limit(20);
      if (error) throw error;
      return data as Profile[];
    },

    async fetchReports(b) {
      const { data, error } = await sb
        .from('reports')
        .select('*')
        .gt('expires_at', new Date().toISOString())
        .gte('lat', b.south)
        .lte('lat', b.north)
        .gte('lng', b.west)
        .lte('lng', b.east)
        .limit(500);
      if (error) throw error;
      return data as Report[];
    },

    subscribeReports(cb) {
      const ch = sb
        .channel('reports-feed')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'reports' }, (payload) => {
          if (payload.eventType === 'DELETE') cb({ kind: 'delete', id: (payload.old as Report).id });
          else cb({ kind: 'upsert', report: payload.new as Report });
        })
        .subscribe();
      return () => void sb.removeChannel(ch);
    },

    async createReport(r) {
      const { data, error } = await sb.from('reports').insert(r).select().single();
      if (error) throw error;
      return data as Report;
    },

    async vote(reportId, stillThere) {
      const { data, error } = await sb.rpc('vote_report', { p_report: reportId, p_still_there: stillThere });
      if (error) throw error;
      return data as Report;
    },

    async pushSpeedSample(s) {
      await sb.from('speed_samples').insert({ lat: s.lat, lng: s.lng, speed_mps: s.speed, heading: s.heading });
    },
  };
}

/* ------------------------------------------------------------------ */
/* Local demo backend (no server).                                    */
/* ------------------------------------------------------------------ */

function localBackend(): Backend {
  const LS = 'demo-backend-v1';
  type State = { reports: Report[]; votes: string[]; profile: Profile };
  const load = (): State => {
    try {
      const s = JSON.parse(localStorage.getItem(LS) || '');
      if (s?.profile) return s;
    } catch {
      /* fresh */
    }
    return { reports: [], votes: [], profile: { id: 'local-user', display_name: 'You', points: 0 } };
  };
  let state = load();
  const save = () => localStorage.setItem(LS, JSON.stringify(state));
  const listeners = new Set<(e: ReportEvent) => void>();
  const emit = (e: ReportEvent) => listeners.forEach((l) => l(e));
  const user: UserInfo = { id: 'local-user', email: null, anonymous: true };
  const ttl = (r: Report) => REPORT_TYPES[r.type].ttlMin * 60_000;

  return {
    live: false,
    getUser: async () => user,
    ensureUser: async () => user,
    onAuthChange: () => () => {},
    signInWithEmail: async () => {
      throw new Error('Accounts need Supabase. See README.');
    },
    signOut: async () => {},
    getProfile: async () => state.profile,
    async updateDisplayName(name) {
      state.profile.display_name = name;
      save();
    },
    leaderboard: async () => [state.profile],

    async fetchReports(b) {
      const now = Date.now();
      state.reports = state.reports.filter((r) => new Date(r.expires_at).getTime() > now);
      save();
      return state.reports.filter((r) => r.lat >= b.south && r.lat <= b.north && r.lng >= b.west && r.lng <= b.east);
    },

    subscribeReports(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },

    async createReport(r) {
      const now = new Date();
      const report: Report = {
        ...r,
        id: crypto.randomUUID(),
        user_id: user.id,
        created_at: now.toISOString(),
        expires_at: new Date(now.getTime() + REPORT_TYPES[r.type].ttlMin * 60_000).toISOString(),
        thumbs_up: 0,
        not_there: 0,
      };
      state.reports.push(report);
      state.profile.points += 1;
      save();
      emit({ kind: 'upsert', report });
      return report;
    },

    async vote(reportId, stillThere) {
      const r = state.reports.find((x) => x.id === reportId);
      if (!r) throw new Error('Report not found');
      if (state.votes.includes(reportId)) return r;
      state.votes.push(reportId);
      state.profile.points += 1;
      if (stillThere) {
        r.thumbs_up += 1;
        const extended = Math.max(new Date(r.expires_at).getTime(), Date.now() + ttl(r) / 2);
        r.expires_at = new Date(Math.min(extended, Date.now() + ttl(r))).toISOString();
      } else {
        r.not_there += 1;
        // In demo mode there's only one voter, so one "not there" removes it.
        r.expires_at = new Date().toISOString();
      }
      save();
      emit({ kind: 'upsert', report: r });
      return r;
    },

    pushSpeedSample: async () => {},
  };
}

export const backend: Backend = HAS_BACKEND ? supabaseBackend() : localBackend();

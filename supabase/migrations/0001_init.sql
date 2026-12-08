-- Roam: initial schema. Run in Supabase SQL editor (or `supabase db push`).

-- ---------------------------------------------------------------------------
-- Profiles (one per auth user, including anonymous users)
-- ---------------------------------------------------------------------------
create table if not exists public.profiles (
  id           uuid primary key references auth.users on delete cascade,
  display_name text not null check (char_length(display_name) between 1 and 24),
  points       integer not null default 0,
  created_at   timestamptz not null default now()
);

create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, display_name)
  values (
    new.id,
    coalesce(nullif(new.raw_user_meta_data ->> 'display_name', ''), 'Driver ' || upper(substr(new.id::text, 1, 4)))
  )
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

alter table public.profiles enable row level security;

drop policy if exists "profiles are public" on public.profiles;
create policy "profiles are public" on public.profiles for select using (true);

drop policy if exists "update own profile" on public.profiles;
create policy "update own profile" on public.profiles for update
  to authenticated using (id = auth.uid()) with check (id = auth.uid());

-- Clients may only change display_name. Points are written by the functions below.
revoke insert, update, delete on public.profiles from anon, authenticated;
grant update (display_name) on public.profiles to authenticated;

-- ---------------------------------------------------------------------------
-- Reports
-- ---------------------------------------------------------------------------
do $$ begin
  create type public.report_type as enum ('police', 'accident', 'hazard', 'traffic', 'closure', 'camera');
exception when duplicate_object then null; end $$;

create or replace function public.report_ttl(t public.report_type)
returns interval language sql immutable as $$
  select case t
    when 'police'   then interval '30 minutes'
    when 'accident' then interval '45 minutes'
    when 'hazard'   then interval '1 hour'
    when 'traffic'  then interval '20 minutes'
    when 'closure'  then interval '6 hours'
    when 'camera'   then interval '30 days'
  end
$$;

create table if not exists public.reports (
  id         uuid primary key default gen_random_uuid(),
  type       public.report_type not null,
  lat        double precision not null check (lat between -90 and 90),
  lng        double precision not null check (lng between -180 and 180),
  heading    real,
  note       text check (char_length(note) <= 140),
  user_id    uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  thumbs_up  integer not null default 0,
  not_there  integer not null default 0
);

create index if not exists reports_expires_idx on public.reports (expires_at);
create index if not exists reports_latlng_idx on public.reports (lat, lng);

-- Server decides owner, timestamps and expiry; also rate-limits and awards a point.
create or replace function public.reports_before_insert()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  new.user_id := auth.uid();
  if new.user_id is null then
    raise exception 'Not signed in';
  end if;
  if exists (
    select 1 from public.reports
    where user_id = new.user_id and created_at > now() - interval '20 seconds'
  ) then
    raise exception 'Slow down: one report every 20 seconds';
  end if;
  new.created_at := now();
  new.expires_at := now() + public.report_ttl(new.type);
  new.thumbs_up  := 0;
  new.not_there  := 0;
  update public.profiles set points = points + 1 where id = new.user_id;
  return new;
end $$;

drop trigger if exists reports_before_insert on public.reports;
create trigger reports_before_insert
  before insert on public.reports
  for each row execute function public.reports_before_insert();

alter table public.reports enable row level security;

drop policy if exists "reports are public" on public.reports;
create policy "reports are public" on public.reports for select using (true);

drop policy if exists "signed in users report" on public.reports;
create policy "signed in users report" on public.reports for insert
  to authenticated with check (user_id = auth.uid());

drop policy if exists "delete own reports" on public.reports;
create policy "delete own reports" on public.reports for delete
  to authenticated using (user_id = auth.uid());

-- ---------------------------------------------------------------------------
-- Votes ("still there?" / "not there")
-- ---------------------------------------------------------------------------
create table if not exists public.report_votes (
  report_id   uuid not null references public.reports on delete cascade,
  user_id     uuid not null references public.profiles on delete cascade,
  still_there boolean not null,
  created_at  timestamptz not null default now(),
  primary key (report_id, user_id)
);

alter table public.report_votes enable row level security;
drop policy if exists "see own votes" on public.report_votes;
create policy "see own votes" on public.report_votes for select to authenticated using (user_id = auth.uid());

create or replace function public.vote_report(p_report uuid, p_still_there boolean)
returns public.reports language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  r   public.reports;
  ttl interval;
begin
  if uid is null then raise exception 'Not signed in'; end if;

  select * into r from public.reports where id = p_report for update;
  if not found then raise exception 'Report not found'; end if;
  if r.user_id = uid then raise exception 'You can''t vote on your own report'; end if;
  if r.expires_at < now() then return r; end if;

  insert into public.report_votes (report_id, user_id, still_there)
  values (p_report, uid, p_still_there)
  on conflict do nothing;
  if not found then return r; end if;  -- already voted

  update public.profiles set points = points + 1 where id = uid;

  if p_still_there then
    ttl := public.report_ttl(r.type);
    update public.reports
       set thumbs_up  = thumbs_up + 1,
           expires_at = least(greatest(expires_at, now() + ttl / 2), now() + ttl)
     where id = p_report
     returning * into r;
    update public.profiles set points = points + 3 where id = r.user_id;
  else
    update public.reports
       set not_there  = not_there + 1,
           expires_at = case when not_there + 1 >= 2 and not_there + 1 > thumbs_up then now() else expires_at end
     where id = p_report
     returning * into r;
  end if;

  return r;
end $$;

revoke execute on function public.vote_report(uuid, boolean) from public, anon;
grant execute on function public.vote_report(uuid, boolean) to authenticated;

-- ---------------------------------------------------------------------------
-- Speed samples: anonymous GPS speeds collected while navigating.
-- This is the raw material for your own traffic layer later.
-- ---------------------------------------------------------------------------
create table if not exists public.speed_samples (
  id         bigint generated always as identity primary key,
  lat        double precision not null,
  lng        double precision not null,
  speed_mps  real not null check (speed_mps between 0 and 120),
  heading    real,
  created_at timestamptz not null default now()
);
create index if not exists speed_samples_time_idx on public.speed_samples (created_at);

alter table public.speed_samples enable row level security;
drop policy if exists "signed in users add samples" on public.speed_samples;
create policy "signed in users add samples" on public.speed_samples for insert to authenticated with check (true);

-- ---------------------------------------------------------------------------
-- Realtime: push report inserts/updates to clients.
-- ---------------------------------------------------------------------------
do $$ begin
  alter publication supabase_realtime add table public.reports;
exception when duplicate_object then null; end $$;

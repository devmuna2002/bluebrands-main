-- ============================================================
-- Blubrands AI — Supabase schema (canonical backend database)
-- Project: qdihnbshzxwsjaacjxbl  (eu-west-1)
-- Run this once in the Supabase dashboard: SQL Editor -> New query.
-- ============================================================
-- The Node backend (server.js) keeps its whole JSON store
-- (users, sessions, usage, payments, conversations, notebooks,
-- scheduled tasks, preferences, library, artifacts, connectors,
-- token spend — the same shape as data/db.json) in ONE row of
-- this table. lib/supabase.js reads/writes it over PostgREST:
--   GET  /rest/v1/blubrands_store?id=eq.main&select=data
--   POST /rest/v1/blubrands_store?on_conflict=id   (upsert)
-- This keeps every existing server.js feature working unchanged
-- while making the data persistent on Vercel (where the local
-- /tmp JSON file is ephemeral). The local data/db.json remains
-- as an offline cache / fallback when SUPABASE_URL is unset.
-- ============================================================

create table if not exists public.blubrands_store (
    id         text primary key,
    data       jsonb       not null default '{}'::jsonb,
    updated_at timestamptz not null default now()
);

comment on table public.blubrands_store is
  'Blubrands canonical backend store — single row id=main holds the full db.json document as JSONB.';

-- Row Level Security -------------------------------------------------------
alter table public.blubrands_store enable row level security;

-- Backend access policies.
-- PREFERRED (once SUPABASE_SECRET_KEY / SUPABASE_SERVICE_ROLE_KEY is set in
-- the server .env): delete the two permissive policies below — the secret
-- (service_role) key bypasses RLS, so server-side access keeps working and
-- the public publishable key gets NO access to the store:
--   drop policy if exists "blubrands backend anon access"       on public.blubrands_store;
--   drop policy if exists "blubrands backend authenticated access" on public.blubrands_store;
--
-- Until then the backend authenticates with the publishable key, so these
-- permissive policies are required for reads/writes to work at all.
drop policy if exists "blubrands backend anon access" on public.blubrands_store;
create policy "blubrands backend anon access"
    on public.blubrands_store
    for all
    to anon
    using (true)
    with check (true);

drop policy if exists "blubrands backend authenticated access" on public.blubrands_store;
create policy "blubrands backend authenticated access"
    on public.blubrands_store
    for all
    to authenticated
    using (true)
    with check (true);

grant select, insert, update, delete on public.blubrands_store to anon, authenticated, service_role;

-- Seed the single store row (data is migrated by the backend / tools script).
insert into public.blubrands_store (id, data)
values ('main', '{}'::jsonb)
on conflict (id) do nothing;

-- NOTE on transport: the full store document is ~14 MB, which exceeds
-- PostgREST's server-side statement timeout (the `authenticator` role is
-- capped at 8s). lib/supabase.js therefore prefers a direct Postgres
-- connection (the `pg` driver via the session pooler, port 5432) and uses
-- PostgREST only as fallback. The raises below help medium-sized REST
-- payloads but cannot lift the authenticator cap — keep the pg path.
alter role anon set statement_timeout = '120s';
alter role authenticated set statement_timeout = '120s';
alter role service_role set statement_timeout = '120s';

-- Interior Builder — run this ONCE in Supabase: SQL Editor -> New query -> paste -> Run.
-- One table holds everything (accounts, projects, plan jobs, render queue).
-- Row Level Security is ON with no public policies: only the server,
-- using the service_role key from hosting env, can read/write.
create table if not exists public.ib_store (
  collection text not null,
  row_key text not null,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (collection, row_key)
);

alter table public.ib_store enable row level security;

-- No policies on purpose: anon/authenticated keys get nothing.
-- The service_role key (server-only) bypasses RLS.

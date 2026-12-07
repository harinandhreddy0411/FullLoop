create table if not exists public.lessons (
  key text primary key,
  title text not null,
  body text not null,
  created_by uuid,
  created_at timestamptz not null default now()
);

create index if not exists lessons_created_by_idx on public.lessons (created_by, created_at desc);

alter table public.lessons enable row level security;

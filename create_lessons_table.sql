create table if not exists public.lessons (
  key text primary key,
  title text not null,
  body text not null,
  sources jsonb not null default '[]'::jsonb,
  created_by uuid,
  created_at timestamptz not null default now()
);

alter table public.lessons add column if not exists sources jsonb not null default '[]'::jsonb;

delete from public.lessons where sources = '[]'::jsonb;

create index if not exists lessons_created_by_idx on public.lessons (created_by, created_at desc);

create table if not exists public.user_lessons (
  user_id uuid not null references auth.users(id) on delete cascade,
  key text not null references public.lessons(key) on delete cascade,
  saved_at timestamptz not null default now(),
  primary key (user_id, key)
);

alter table public.lessons enable row level security;
alter table public.user_lessons enable row level security;

drop policy if exists lessons_read on public.lessons;
create policy lessons_read on public.lessons for select to authenticated using (true);

drop policy if exists user_lessons_select on public.user_lessons;
create policy user_lessons_select on public.user_lessons for select to authenticated using (auth.uid() = user_id);

drop policy if exists user_lessons_delete on public.user_lessons;
create policy user_lessons_delete on public.user_lessons for delete to authenticated using (auth.uid() = user_id);

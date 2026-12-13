create table if not exists public.question_tests (
  question_id text primary key,
  test_cases jsonb not null
);

alter table public.question_tests enable row level security;

insert into public.question_tests (question_id, test_cases)
select id::text, test_cases::jsonb
from public.questions
where test_cases is not null
on conflict (question_id) do nothing;

update public.questions q
set test_cases = (
      select coalesce(jsonb_agg(x.t order by x.n), '[]'::jsonb)
      from jsonb_array_elements(q.test_cases::jsonb) with ordinality as x(t, n)
      where x.n <= 2
    ),
    reference_solution = ''
where exists (select 1 from public.question_tests qt where qt.question_id = q.id::text);

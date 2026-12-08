drop view if exists public.student_intelligence_profile;

create view public.student_intelligence_profile with (security_invoker = true) as
with base as (
    select
        s.id,
        s.user_id,
        s.activity_type,
        s.overall_score,
        s.composites,
        s.topic_scores,
        s.created_at,
        (
            select avg((a->>'selfReport')::numeric)
            from jsonb_array_elements(
                case when jsonb_typeof(s.answers) = 'array' then s.answers else '[]'::jsonb end
            ) a
            where a->>'selfReport' ~ '^[1-5](\.[0-9]+)?$'
        ) as session_conf
    from public.sessions s
),
interview_stats as (
    select
        user_id,
        count(*) as session_count,
        max(created_at) as last_activity,
        avg(overall_score) as avg_interview_score,
        avg((composites->>'correctness')::numeric) as avg_technical,
        avg((composites->>'communication')::numeric) as avg_communication,
        avg((composites->>'composure')::numeric) as avg_composure,
        avg(session_conf) as avg_confidence
    from base
    where activity_type = 'interview'
    group by user_id
),
oa_stats as (
    select user_id, count(*) as oa_count, avg(overall_score) as avg_oa_score
    from base
    where activity_type = 'oa'
    group by user_id
),
topic_aggs as (
    select b.user_id, e.key as topic, avg(e.value::numeric) as avg_topic_score
    from base b,
         jsonb_each_text(case when jsonb_typeof(b.topic_scores) = 'object' then b.topic_scores else '{}'::jsonb end) e
    where e.value ~ '^-?[0-9]+(\.[0-9]+)?$'
    group by b.user_id, e.key
),
ranked_topics as (
    select
        t1.user_id,
        (select jsonb_agg(jsonb_build_object('topic', x.topic, 'score', x.avg_topic_score) order by x.avg_topic_score desc)
         from (select topic, avg_topic_score from topic_aggs t2 where t2.user_id = t1.user_id and t2.avg_topic_score >= 70 order by avg_topic_score desc limit 3) x) as strong_topics,
        (select jsonb_agg(jsonb_build_object('topic', y.topic, 'score', y.avg_topic_score) order by y.avg_topic_score asc)
         from (select topic, avg_topic_score from topic_aggs t3 where t3.user_id = t1.user_id and t3.avg_topic_score < 70 order by avg_topic_score asc limit 3) y) as weak_topics
    from (select distinct user_id from topic_aggs) t1
),
session_trends as (
    select
        user_id,
        jsonb_agg(
            jsonb_build_object(
                'id', id,
                'date', created_at,
                'overall', overall_score,
                'technical', (composites->>'correctness')::numeric,
                'communication', (composites->>'communication')::numeric,
                'composure', (composites->>'composure')::numeric,
                'confidence', session_conf
            ) order by created_at asc
        ) as history_trend
    from base
    where activity_type = 'interview'
    group by user_id
),
oa_trends as (
    select
        user_id,
        jsonb_agg(
            jsonb_build_object(
                'id', id,
                'date', created_at,
                'overall', overall_score
            ) order by created_at asc
        ) as oa_trend
    from base
    where activity_type = 'oa'
    group by user_id
),
conf_points as (
    select
        user_id,
        (array_agg(session_conf order by created_at desc) filter (where session_conf is not null))[1] as last_conf,
        (array_agg(session_conf order by created_at desc) filter (where session_conf is not null))[2] as prev_conf
    from base
    where activity_type = 'interview'
    group by user_id
),
users as (
    select user_id from interview_stats
    union
    select user_id from oa_stats
)
select
    u.user_id,
    coalesce(i.session_count, 0) as session_count,
    coalesce(o.oa_count, 0) as oa_count,
    i.last_activity,
    i.avg_interview_score,
    o.avg_oa_score,
    i.avg_technical,
    i.avg_communication,
    i.avg_composure,
    i.avg_confidence,
    case
        when o.avg_oa_score is null then i.avg_interview_score
        when i.avg_interview_score is null then o.avg_oa_score
        else i.avg_interview_score * 0.7 + o.avg_oa_score * 0.3
    end as overall_readiness,
    rt.strong_topics,
    rt.weak_topics,
    st.history_trend,
    ot.oa_trend,
    case
        when cp.prev_conf is null or cp.last_conf is null then 'Stable'
        when cp.last_conf > cp.prev_conf then 'Increasing'
        when cp.last_conf < cp.prev_conf then 'Decreasing'
        else 'Stable'
    end as confidence_trend
from users u
left join interview_stats i on i.user_id = u.user_id
left join oa_stats o on o.user_id = u.user_id
left join ranked_topics rt on rt.user_id = u.user_id
left join session_trends st on st.user_id = u.user_id
left join oa_trends ot on ot.user_id = u.user_id
left join conf_points cp on cp.user_id = u.user_id;

grant select on public.student_intelligence_profile to authenticated;

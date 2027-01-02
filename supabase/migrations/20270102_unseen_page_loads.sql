-- A page load nobody saw is not a visitor.
--
-- Three kinds of page load have no person behind them, and all three were counted
-- as people who landed (measured 2027-01-02, docs/TRACKING-INVESTIGATION-HANDOFF-2027-01-02.md
-- section 0):
--   1. Instagram opens an ad's page in the background while the ad is on screen. It
--      marks those loads (context.mark nv_7 / nw_7, 20270102_landing_load_mark.sql).
--      On 1 Jan 2027, 21 of 72 "people" from the ads had never seen the page.
--   2. An iPhone browser that gives no name (device iphone, browser unknown): 273
--      landings since 13 Oct 2026, not one of which ever took a second step.
--   3. Robots. get_meta_ad_funnel() already left them out; the two reports behind
--      "Visitors" did not.
--
-- The rule lives in ONE function, and is deliberately shy: a visit is left out as
-- "not shown" only when EVERY page load in it was out of sight AND nothing else ever
-- happened in it. On 1 Jan one person's page loaded in the background and was then
-- opened for real 14 seconds later, and another was opened first and re-loaded in the
-- background 3 seconds later. Both are people and both stay.
--
-- Nothing is deleted: the rows stay in flow_analytics, so the rule can change later.
-- Each report is patched IN PLACE: read the live definition, change known lines, FAIL
-- if they are not there. Running this twice changes nothing.
--
-- APPLIED to the live database 2027-01-02 18:11 IST, with the owner's OK.

-- ── 1. The one rule ──────────────────────────────────────────────────────────
create or replace function analytics.visits_without_a_person(p_from timestamptz, p_to timestamptz)
 returns table (session_id text, why text)
 language sql
 stable
 set search_path to 'pg_catalog'
as $function$
  select l.session_id, case when l.robot then 'robot' else 'not_shown' end
  from (
    select f.session_id,
           bool_or(coalesce(f.context ->> 'browser' = 'robot', false)) as robot,
           bool_and(
             coalesce(f.context ->> 'mark' in ('nv_7', 'nw_7'), false)
             or coalesce(f.context ->> 'device' = 'iphone' and f.context ->> 'browser' = 'unknown', false)
           ) as hidden
    from public.flow_analytics f
    where f.event_type = 'page_view'
      and f.session_id is not null
      and f.created_at >= p_from and f.created_at < p_to
    group by f.session_id
  ) l
  where l.robot
     or (l.hidden and not exists (
           select 1 from public.flow_analytics g
           where g.session_id = l.session_id and g.event_type <> 'page_view'));
$function$;

comment on function analytics.visits_without_a_person(timestamptz, timestamptz) is
  'Visits that landed in the window with no person behind them: why = robot, or not_shown (every page load was out of sight, by Instagram''s mark nv_7/nw_7 or an iPhone browser with no name, and nothing else ever happened in the visit). The ONE definition; read by get_meta_ad_funnel, get_analytics_summary and snapshot_analytics_daily.';

revoke all on function analytics.visits_without_a_person(timestamptz, timestamptz) from public, anon, authenticated;

-- ── 2. Growth > Ads: people who landed ───────────────────────────────────────
do $mig$
declare
  v_def text := pg_get_functiondef('public.get_meta_ad_funnel(date, date, text)'::regprocedure);
  a constant text := $a$win as (
  select r.* from raw r
  where not exists (select 1 from robots b where b.session_id = r.session_id)
),$a$;
  b constant text := $b$    'robot_sessions_left_out', (select count(*) from robots),$b$;
begin
  if position('visits_without_a_person' in v_def) > 0 then return; end if;
  if (length(v_def) - length(replace(v_def, a, ''))) / length(a) <> 1
     or (length(v_def) - length(replace(v_def, b, ''))) / length(b) <> 1 then
    raise exception 'get_meta_ad_funnel(): a known line was not found exactly once, so nothing was changed';
  end if;
  v_def := replace(v_def, a, $n$-- Pages loaded out of sight and never opened (20270102_unseen_page_loads.sql).
unseen as (
  select distinct r.session_id
  from raw r
  join analytics.visits_without_a_person(
         p_since::timestamp at time zone 'Asia/Kolkata',
         (p_until + 1)::timestamp at time zone 'Asia/Kolkata') v
    on v.session_id = r.session_id and v.why = 'not_shown'
),
win as (
  select r.* from raw r
  where not exists (select 1 from robots b where b.session_id = r.session_id)
    and not exists (select 1 from unseen u where u.session_id = r.session_id)
),$n$);
  v_def := replace(v_def, b, b || $n$
    'unseen_sessions_left_out', (select count(*) from unseen),$n$);
  execute v_def;
end
$mig$;

-- ── 3. Growth > Analytics > Journey: Visitors ────────────────────────────────
do $mig$
declare
  v_def text := pg_get_functiondef('public.get_analytics_summary(timestamptz)'::regprocedure);
  a constant text := $a$win AS (
  SELECT event_type, session_id, event_id, event_title, city
  FROM public.flow_analytics
  WHERE created_at >= p_since
),$a$;
begin
  if position('visits_without_a_person' in v_def) > 0 then return; end if;
  if (length(v_def) - length(replace(v_def, a, ''))) / length(a) <> 1 then
    raise exception 'get_analytics_summary(): a known line was not found exactly once, so nothing was changed';
  end if;
  execute replace(v_def, a, $n$-- Robots, and pages loaded out of sight, are nobody's visit
-- (20270102_unseen_page_loads.sql).
nobody AS (
  SELECT v.session_id FROM analytics.visits_without_a_person(p_since, 'infinity') v
),
win AS (
  SELECT f.event_type, f.session_id, f.event_id, f.event_title, f.city
  FROM public.flow_analytics f
  WHERE f.created_at >= p_since
    AND NOT EXISTS (SELECT 1 FROM nobody n WHERE n.session_id = f.session_id)
),$n$);
end
$mig$;

-- ── 4. The nightly record of each day ────────────────────────────────────────
do $mig$
declare
  v_def text := pg_get_functiondef('public.snapshot_analytics_daily(date)'::regprocedure);
  a constant text := $a$   WHERE created_at >= v_from AND created_at < v_to AND event_type = 'page_view'$a$;
  b constant text := $b$    FROM public.flow_analytics
    WHERE created_at >= v_from AND created_at < v_to
  ),$b$;
begin
  if position('visits_without_a_person' in v_def) > 0 then return; end if;
  -- Twice on purpose: the visitors line and the page views line.
  if (length(v_def) - length(replace(v_def, a, ''))) / length(a) <> 2
     or (length(v_def) - length(replace(v_def, b, ''))) / length(b) <> 1 then
    raise exception 'snapshot_analytics_daily(): a known line was not found, so nothing was changed';
  end if;
  v_def := replace(v_def, a, a || $n$
     AND NOT EXISTS (SELECT 1 FROM analytics.visits_without_a_person(v_from, v_to) n
                     WHERE n.session_id = flow_analytics.session_id)$n$);
  v_def := replace(v_def, b, $n$    FROM public.flow_analytics
    WHERE created_at >= v_from AND created_at < v_to
      -- Robots, and pages loaded out of sight (20270102_unseen_page_loads.sql).
      AND NOT EXISTS (SELECT 1 FROM analytics.visits_without_a_person(v_from, v_to) n
                      WHERE n.session_id = flow_analytics.session_id)
  ),$n$);
  execute v_def;
end
$mig$;

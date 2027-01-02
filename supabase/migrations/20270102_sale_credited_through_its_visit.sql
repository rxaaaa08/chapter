-- A booking that lost its ad label is credited through its own visit.
--
-- WHY. About five seconds after the page opens, Apple's privacy feature can empty
-- what our site saved in an iPhone browser, if a new visitor has not touched the page
-- yet. The booking then carries no label, and every report said the ad sold nothing.
-- It happened to the first sale of the Founders Meet ads (1 Jan 2027): the address of
-- the page still held the ad, so the label came back with the guest from the payment
-- page, 40 seconds after the booking, in the SAME visit.
-- docs/TRACKING-INVESTIGATION-HANDOFF-2027-01-02.md section 0.
--
-- THE RULE, kept as narrow as src/attribution.ts asks ("We would rather under-credit
-- paid than invent conversions for it"):
--   * a booking with any label of its own keeps it, always: a bio-link or creator
--     booking can never be handed to an ad;
--   * a booking with none takes the label its OWN VISIT carried (same
--     first_session_id), up to one hour after it was made. Never from another visit of
--     the same person, so someone who comes back days later is still not credited.
-- The raw steps go after 90 days; analytics.visit_summary keeps the visit's label for
-- 12 months and is read when they are gone.
--
-- The booking itself is NOT edited, and no money rule reads this: creator commission
-- still goes by the booking's own label (public.booking_came_from_meta_ad).
--
-- Every report that credits a sale to an ad reads the one view, so they cannot
-- disagree. Each is patched IN PLACE at one known line, and FAILS if it is not there.
--
-- APPLIED to the live database 2027-01-02 18:15 IST, with the owner's OK.

create or replace view analytics.v_booking_label
with (security_invoker = true) as
select
  b.id, b.created_at, b.status, b.event_slug, b.phone, b.selected_city, b.ticket_count,
  b.first_session_id, b.first_visitor_id,
  b.attribution,
  case when b.has_own then 'booking' when b.attribution is not null then 'its visit' end as label_from
from (
  select
    a.id, a.created_at, a.status, a.event_slug, a.phone, a.selected_city, a.ticket_count,
    a.first_session_id, a.first_visitor_id,
    (a.attribution is not null and a.attribution <> '{}'::jsonb) as has_own,
    case when a.attribution is not null and a.attribution <> '{}'::jsonb then a.attribution
    -- landed_at is dropped from a label found this way: it is text a browser wrote,
    -- and when the label came back with the payment it is only the time of the return.
    -- Without it the reports use the booking's own day, the day of that same visit.
    else nullif(coalesce(
      (select f.attribution - 'landed_at'
         from public.flow_analytics f
        where f.session_id = a.first_session_id
          and f.attribution is not null
          and f.created_at <= a.created_at + interval '1 hour'
        order by f.created_at > a.created_at, abs(extract(epoch from f.created_at - a.created_at))
        limit 1),
      (select v.attribution - 'landed_at'
         from analytics.visit_summary v
        where v.session_id = a.first_session_id
          -- Compared as text, never cast: a bad value must not break a report.
          and v.attribution ->> 'landed_at'
              <= to_char((a.created_at + interval '1 hour') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    ), '{}'::jsonb) end as attribution
  from public.applications a
) b;

comment on view analytics.v_booking_label is
  'Every booking with the label that says where it came from: its own (label_from = booking), or when it has none, the label its own visit carried (label_from = its visit). The ONE definition; read by get_meta_ad_funnel, get_meta_ads_performance, get_meta_recommendation_scorecard, meta_ad_guardrail_breaches and analytics.source_report.';

revoke all on analytics.v_booking_label from public, anon, authenticated;

do $mig$
declare
  r record;
  v_def text;
begin
  for r in
    select * from (values
      ('public.get_meta_ad_funnel(date, date, text)',
       $a$  from public.applications a
  where a.attribution->>'utm_content' ~ '^[0-9]{6,}$'
    and (p_ad_id is null$a$),
      ('public.get_meta_ads_performance(date, date)',
       $a$  from public.applications a
  where a.attribution ? 'utm_content'$a$),
      ('public.get_meta_recommendation_scorecard(integer)',
       $a$  from public.applications a
  left join ($a$),
      ('public.meta_ad_guardrail_breaches()',
       $a$  from public.applications a
  left join public.events e on e.slug = a.event_slug$a$),
      ('analytics.source_report(date, date)',
       $a$    from public.applications a
    cross join lateral analytics.booking_source(a.attribution) s$a$)
    ) x(fn, line)
  loop
    v_def := pg_get_functiondef(r.fn::regprocedure);
    continue when position('v_booking_label' in v_def) > 0;
    if (length(v_def) - length(replace(v_def, r.line, ''))) / length(r.line) <> 1 then
      raise exception '%: the known line was not found exactly once, so nothing was changed', r.fn;
    end if;
    v_def := replace(v_def, r.line, replace(r.line, 'from public.applications a', 'from analytics.v_booking_label a'));
    v_def := replace(v_def,
      'the source stamped on the booking by the visit that made it; not the first time we were seen',
      'the source stamped on the booking by the visit that made it, or on that visit when the booking has none; not the first time we were seen');
    execute v_def;
  end loop;
end
$mig$;

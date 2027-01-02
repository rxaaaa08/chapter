-- Instagram opens an ad's page in the background, where nobody sees it, and says so
-- in its browser name: NV/7 on Android, NW/7 on iPhone. Until now that name was kept
-- only in the request logs, which last about a day. Save the mark with the landing.
-- Found and measured: docs/TRACKING-INVESTIGATION-HANDOFF-2027-01-02.md section 0.
--
-- APPLIED to the live database 2027-01-02 17:59 IST, with the owner's OK.

create or replace function analytics.caller_load_mark()
 returns text
 language plpgsql
 stable security definer
 set search_path to 'pg_catalog'
as $function$
declare
  h json;
begin
  begin
    h := nullif(current_setting('request.headers', true), '')::json;
  exception when others then
    return null;
  end;
  if h is null then return null; end if;
  -- The mark itself ('nv_7', 'nw_7', 'nw_3'), never a verdict: what a mark means
  -- is decided where visits are counted, so a new one can be read later.
  return lower(replace(substring(coalesce(h ->> 'user-agent', '') from '\m(N[VW]/[0-9]{1,3})\M'), '/', '_'));
exception when others then
  return null;
end;
$function$;

comment on function analytics.caller_load_mark() is
  'Instagram''s mark on how it loaded a page, read from the browser name of the request: nv_7 (Android) and nw_7 (iPhone) = loaded in the background, not shown. Null for everyone else. Saved by analytics.flow_row_guard() as context.mark on the landing.';

revoke all on function analytics.caller_load_mark() from public, anon, authenticated;

do $mig$
declare
  v_def text := pg_get_functiondef('analytics.flow_row_guard()'::regprocedure);
  a constant text := $a$        new.context := nullif(kept, '{}'::jsonb);$a$;
begin
  if position('caller_load_mark' in v_def) > 0 then return; end if;
  if (length(v_def) - length(replace(v_def, a, ''))) / length(a) <> 1 then
    raise exception 'flow_row_guard(): the insertion point was not found exactly once, so nothing was changed';
  end if;
  execute replace(v_def, a, $b$        -- Instagram's mark on a page it loaded without showing it
        -- (20270102_landing_load_mark.sql).
        begin
          if analytics.caller_load_mark() is not null then
            kept := kept || jsonb_build_object('mark', analytics.caller_load_mark());
          end if;
        exception when others then
          null;
        end;
$b$ || a);
end
$mig$;

revoke all on function analytics.flow_row_guard() from public, anon, authenticated;

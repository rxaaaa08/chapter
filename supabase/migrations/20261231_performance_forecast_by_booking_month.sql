-- Team > Performance: finished events leave the monthly profit forecast.
--
-- The forecast grouped all of an event's bookings together and put them at the
-- event's NEXT date, never earlier than the current month. So "Profit this
-- month" in December 2026 was all from events held by October, and August's
-- Founders Meet showed as January profit.
--
-- Now each booking goes by its own date (applications.selected_date):
--   * event in an earlier month: that month, so it is no longer in the forecast
--   * otherwise the month its balance is due (normal split events), or the
--     event's month (pay-at-venue and single-payment), never before this month
--   * a balance date already past when the guest booked is left over from an
--     earlier run of the event and is ignored
-- An event from earlier in the current month still counts in "this month".
--
-- Follows 20261230_performance_past_sales_at_price_paid.sql, which is also the
-- undo: running that file restores the version replaced here.

CREATE OR REPLACE FUNCTION public.get_performance_summary()
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
WITH bounds AS (
  SELECT date_trunc('month', (now() AT TIME ZONE 'Asia/Kolkata')) AS m0
),
paid_raw AS (
  -- Every successful payment, at the ticket money it really carried: the amount
  -- charged minus PayU's fee. Falls back to today's price only when the fee
  -- cannot be split off (none of the payments to 2026-12-30).
  SELECT p.event_slug, p.payment_type, p.created_at,
    right(regexp_replace(p.phone,'\D','','g'),10) AS phone10,
    GREATEST(COALESCE(p.quantity, 1), 1) AS quantity,
    p.reported_value,
    a.selected_city,
    COALESCE(
      fs.ticket_amount,
      CASE p.payment_type
        WHEN 'advance' THEN event_net_price(p.event_slug, a.selected_city, 'advance') * COALESCE(p.quantity, 1)
        WHEN 'balance' THEN (event_net_price(p.event_slug, a.selected_city, 'full')
                             - event_net_price(p.event_slug, a.selected_city, 'advance')) * COALESCE(p.quantity, 1)
        WHEN 'full'    THEN event_net_price(p.event_slug, a.selected_city, 'full') * COALESCE(p.quantity, 1)
        ELSE p.amount
      END
    ) AS amount
  FROM public.payu_payments p
  -- A payment whose booking no longer exists is a deleted test, not a sale.
  JOIN LATERAL (
    SELECT a2.selected_city FROM public.applications a2
    WHERE a2.event_slug = p.event_slug
      AND a2.status IN ('advance_paid','fully_paid')
      AND right(regexp_replace(a2.phone,'\D','','g'),10)
          = right(regexp_replace(p.phone,'\D','','g'),10)
    LIMIT 1
  ) a ON true
  CROSS JOIN LATERAL public.payu_fee_split(p.amount, p.payu_response->>'mode') fs
  WHERE p.status = 'success'
),
guest AS (
  -- One guest at one event: what they paid at each step, and the full ticket
  -- price they booked at when their own payments show it.
  SELECT event_slug, phone10,
    min(created_at) AS booked_at,
    max(selected_city) AS selected_city,
    sum(amount) FILTER (WHERE payment_type IN ('advance','full')) AS paid_booking,
    sum(amount) FILTER (WHERE payment_type = 'balance')           AS paid_balance,
    bool_or(payment_type = 'full') AS paid_in_one,
    max(amount / quantity) FILTER (WHERE payment_type = 'advance') AS advance_unit,
    COALESCE(
      max(amount / quantity) FILTER (WHERE payment_type = 'full'),
      max(reported_value / quantity) FILTER (WHERE payment_type = 'advance'),
      max(amount / quantity) FILTER (WHERE payment_type = 'advance')
        + max(amount / quantity) FILTER (WHERE payment_type = 'balance')
    ) AS own_full_unit
  FROM paid_raw
  GROUP BY event_slug, phone10
),
booked AS (
  -- Only an advance paid, and no price kept on it (before September 2026): use
  -- the guest nearest in time who paid the same advance for the same event.
  -- Today's price is the last resort.
  SELECT g.*,
    COALESCE(
      g.own_full_unit,
      (SELECT n.own_full_unit FROM guest n
        WHERE n.event_slug = g.event_slug
          AND n.own_full_unit IS NOT NULL
          AND n.advance_unit = g.advance_unit
        ORDER BY abs(extract(epoch FROM n.booked_at - g.booked_at)), n.phone10
        LIMIT 1),
      event_net_price(g.event_slug, g.selected_city, 'full')
    ) AS full_unit
  FROM guest g
),
pay AS (
  SELECT r.event_slug, r.payment_type, r.amount, r.quantity, b.full_unit AS full_price, r.phone10
  FROM paid_raw r
  JOIN booked b ON b.event_slug = r.event_slug AND b.phone10 = r.phone10
),
ev_manager AS (
  SELECT DISTINCT ON (em.event_slug) em.event_slug, m.commission_amount
  FROM public.event_managers em
  JOIN public.managers m ON m.id = em.manager_id AND m.active
  ORDER BY em.event_slug, em.created_at
),
ev_committed AS (
  -- One row per booking month, so two dates of one event never share a month
  -- by accident.
  SELECT a.event_slug, bm.m,
    -- Money in: what this guest paid, plus the balance still to come at the
    -- price they booked at. Once the event date has passed an unpaid balance is
    -- not coming, so it counts as nothing.
    SUM( CASE
           WHEN b.phone10 IS NULL THEN
             event_net_price(a.event_slug, a.selected_city, 'advance') * a.ticket_count
             + ( event_net_price(a.event_slug, a.selected_city, 'full')
                 - event_net_price(a.event_slug, a.selected_city, 'advance') )
               * COALESCE(a.attended_count, a.ticket_count)
           ELSE COALESCE(b.paid_booking, 0) + CASE
             WHEN b.paid_in_one             THEN 0
             WHEN b.paid_balance IS NOT NULL THEN b.paid_balance
             WHEN a.status = 'advance_paid'
              AND a.selected_date ~ '^\d{4}-\d{2}-\d{2}$'
              AND a.selected_date < to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') THEN 0
             ELSE GREATEST(b.full_unit - COALESCE(b.advance_unit, 0), 0)
                  * COALESCE(a.attended_count, a.ticket_count)
           END
         END
         - e.cost_per_ticket * a.ticket_count
         - CASE
             WHEN e.booking_url = 'payu-hosted'
              AND NOT public.open_lead_was_worked(
                        a.event_slug,
                        a.phone,
                        a.cart_abandoned
                      )
             THEN round(COALESCE(e.marketer_commission, cm.commission_amount, 0) / 2)
             ELSE COALESCE(e.marketer_commission, cm.commission_amount, 0)
           END
         - CASE WHEN mgr.commission_amount IS NOT NULL
                THEN COALESCE(e.manager_commission, mgr.commission_amount)
                ELSE 0 END
         - CASE WHEN e.affiliate_enabled AND a.affiliate_id IS NOT NULL
                     -- No creator commission on ad bookings (2026-09-26).
                     AND NOT public.booking_came_from_meta_ad(a.attribution)
                THEN COALESCE(
                       NULLIF(e.affiliate_commission, 0),
                       round(
                         COALESCE(e.affiliate_commission_pct, 8) / 100.0
                         * public.affiliate_full_price(a.event_slug, a.selected_city),
                         2
                       )
                     ) * a.ticket_count
                ELSE 0 END ) AS committed_profit
  FROM public.applications a
  JOIN public.events e ON e.slug = a.event_slug
  LEFT JOIN public.call_marketers cm ON cm.id = a.assigned_marketer_id
  LEFT JOIN ev_manager mgr ON mgr.event_slug = a.event_slug
  LEFT JOIN booked b ON b.event_slug = a.event_slug
                    AND b.phone10 = right(regexp_replace(a.phone,'\D','','g'),10)
  CROSS JOIN LATERAL (
    -- The date this guest is coming, and their balance date when there is one:
    -- the date's own first, then the event's. A balance date already past when
    -- they booked belongs to an earlier run of the event, so it is ignored.
    SELECT
      CASE WHEN a.selected_date ~ '^\d{4}-\d{2}-\d{2}$' THEN a.selected_date::date END AS event_day,
      COALESCE(
        (SELECT NULLIF(elem->>'date','')::date
           FROM public.event_dates ed
           CROSS JOIN LATERAL jsonb_array_elements(
             CASE WHEN jsonb_typeof(ed.booking_steps) = 'array' THEN ed.booking_steps ELSE '[]'::jsonb END) elem
          WHERE ed.event_id = e.id AND ed.start_date::text = a.selected_date
            AND elem->>'value' = '{balance}'
            AND NULLIF(elem->>'date','')::date >= (a.created_at AT TIME ZONE 'Asia/Kolkata')::date
          LIMIT 1),
        (SELECT NULLIF(elem->>'date','')::date
           FROM jsonb_array_elements(
             CASE WHEN jsonb_typeof(e.booking_steps) = 'array' THEN e.booking_steps ELSE '[]'::jsonb END) elem
          WHERE elem->>'value' = '{balance}'
            AND NULLIF(elem->>'date','')::date >= (a.created_at AT TIME ZONE 'Asia/Kolkata')::date
          LIMIT 1)
      ) AS balance_day
  ) d
  CROSS JOIN LATERAL (
    -- An event from an earlier month stays in that month, so it is no longer in
    -- the forecast. Everything else goes in the month its balance is due, or
    -- the event's month when no balance is due; never before the current month.
    SELECT CASE
      WHEN date_trunc('month', d.event_day::timestamp) < (SELECT m0 FROM bounds)
        THEN date_trunc('month', d.event_day::timestamp)
      ELSE GREATEST(
        date_trunc('month', COALESCE(
          CASE WHEN e.payment_mode = 'split' AND NOT COALESCE(e.pay_at_venue, false)
               THEN d.balance_day END,
          d.event_day)::timestamp),
        (SELECT m0 FROM bounds))
    END AS m
  ) bm
  WHERE a.status IN ('advance_paid','fully_paid')
  GROUP BY a.event_slug, bm.m
),
months6 AS (
  SELECT generate_series(
           (SELECT m0 FROM bounds),
           (SELECT m0 FROM bounds) + interval '5 months',
           interval '1 month'
         ) AS m
),
forecast AS (
  SELECT to_char(mo.m,'YYYY-MM') AS month,
         COALESCE((
           SELECT sum(committed_profit) FROM ev_committed b WHERE b.m = mo.m
         ), 0) AS profit
  FROM months6 mo
  ORDER BY mo.m
),
comm AS (
  SELECT ms.marketer_id, ms.amount FROM public.marketer_sales ms
),
ev_agg AS (
  SELECT e.id::text AS event_id, e.title, e.slug, e.cost_per_ticket, e.is_active,
    COALESCE(e.marketer_commission, 50) AS commission_per_ticket,
    CASE WHEN mgr.commission_amount IS NOT NULL
         THEN COALESCE(e.manager_commission, mgr.commission_amount)
         ELSE 0 END AS manager_commission_per_ticket,
    COALESCE(SUM(p.amount) FILTER (WHERE p.payment_type='advance'),0) AS advance_collected,
    COALESCE(SUM(p.amount) FILTER (WHERE p.payment_type='balance'),0) AS balance_collected,
    COALESCE(SUM(p.amount) FILTER (WHERE p.payment_type='full'),0) AS full_collected,
    COALESCE(SUM(p.quantity) FILTER (
      WHERE p.payment_type IN ('advance','full')
    ),0) AS tickets,
    COALESCE(AVG(p.full_price) FILTER (
      WHERE p.payment_type IN ('advance','full')
    ),0) AS price_per_ticket
  FROM public.events e
  LEFT JOIN pay p ON p.event_slug = e.slug
  LEFT JOIN ev_manager mgr ON mgr.event_slug = e.slug
  GROUP BY e.id, e.title, e.slug, e.cost_per_ticket, e.is_active,
           e.marketer_commission, e.manager_commission, mgr.commission_amount
  HAVING COUNT(p.phone10) > 0
),
mk_rev AS (
  SELECT a.assigned_marketer_id AS marketer_id,
    COALESCE(SUM(p.amount),0) AS revenue_generated,
    COALESCE(SUM(p.quantity) FILTER (
      WHERE p.payment_type IN ('advance','full')
    ),0) AS tickets
  FROM public.applications a
  JOIN pay p
    ON p.event_slug = a.event_slug
   AND p.phone10 = right(regexp_replace(a.phone,'\D','','g'),10)
  WHERE a.assigned_marketer_id IS NOT NULL
  GROUP BY a.assigned_marketer_id
),
mk_assigned AS (
  SELECT assigned_marketer_id AS marketer_id, count(*) AS assigned
  FROM public.applications
  WHERE assigned_marketer_id IS NOT NULL AND status <> 'rejected'
  GROUP BY assigned_marketer_id
)
SELECT CASE WHEN is_admin_strict() THEN jsonb_build_object(
  'this_month_profit', (
    SELECT profit FROM forecast
     WHERE month = to_char((SELECT m0 FROM bounds),'YYYY-MM')
  ),
  'committed_total', (
    SELECT COALESCE(sum(committed_profit),0) FROM ev_committed
  ),
  'fixed_costs_total', (
    SELECT COALESCE(sum(amount),0) FROM public.fixed_costs WHERE active
  ),
  'forecast', (
    SELECT COALESCE(
      jsonb_agg(jsonb_build_object('month',month,'profit',profit)),
      '[]'::jsonb
    ) FROM forecast
  ),
  'per_event', (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'event_id', event_id,
      'title', title,
      'cost_per_ticket', cost_per_ticket,
      'is_active', is_active,
      'commission_per_ticket', commission_per_ticket,
      'manager_commission_per_ticket', manager_commission_per_ticket,
      'tickets', tickets,
      'advance_collected', advance_collected,
      'balance_collected', balance_collected,
      'revenue', advance_collected + balance_collected + full_collected,
      'price_per_ticket', price_per_ticket
    ) ORDER BY (advance_collected + balance_collected + full_collected) DESC), '[]'::jsonb)
    FROM ev_agg
  ),
  'per_marketer', (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'marketer_id', cm.id,
      'name', cm.name,
      'active', cm.active,
      'assigned', COALESCE(asg.assigned,0),
      'tickets', COALESCE(r.tickets,0),
      'commission', COALESCE((
        SELECT sum(amount) FROM comm WHERE comm.marketer_id = cm.id
      ),0),
      'revenue_generated', COALESCE(r.revenue_generated,0)
    ) ORDER BY COALESCE(r.revenue_generated,0) DESC, COALESCE(asg.assigned,0) DESC), '[]'::jsonb)
    FROM public.call_marketers cm
    LEFT JOIN mk_rev r ON r.marketer_id = cm.id
    LEFT JOIN mk_assigned asg ON asg.marketer_id = cm.id
  )
) END;
$function$
;

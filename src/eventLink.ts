// The "one plan" link: /lifestyle?event=<slug>
//
// A visitor from an ad about ONE event lands on /lifestyle like everyone else
// (owner's standing rule, 2026-10-11) and, on "Tap to Enter", goes straight to
// that event's details instead of the /plans chat that asks which plan and
// which city (owner, 2026-12-30). First used for `founders-meet`.
//
// How it travels: /lifestyle?event=x → Enter → /plans?event=x → AppFlow opens
// x's details. It is the ordinary /plans page with the plan already chosen, NOT
// `preview_event`, whose back button drops every booking step at once and
// reloads the site.
//
// `event` was already on the allow-list of address parameters outside tools may
// see (KEEP in index.html), so nothing there had to change. PayU's return
// address also carries `event`, beside `payment_status`: that is a receipt, not
// a link to a plan, and is refused below.
const PARAM = 'event';
const SLUG = /^[a-z0-9_-]{1,120}$/i;

/** The plan a link points at, or null when there is none or it is not a slug. */
export function linkedEventSlug(search: string): string | null {
  try {
    const params = new URLSearchParams(search);
    if (params.get('payment_status') || params.get('preview_event')) return null;
    const slug = (params.get(PARAM) ?? '').trim();
    return SLUG.test(slug) ? slug.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Where "Tap to Enter" goes from a landing page. Only the plan is carried over:
 * the ad's own parameters were saved for the visit when the page first loaded
 * (attribution.ts, affiliate.ts, whatsappClick.ts), exactly as on a plain link.
 */
export function plansUrlFrom(landingSearch: string): string {
  const slug = linkedEventSlug(landingSearch);
  return slug ? `/plans?${PARAM}=${encodeURIComponent(slug)}` : '/plans';
}

/** The current address without the plan, for a slug that turned out not to exist. */
export function urlWithoutLinkedEvent(): string {
  const params = new URLSearchParams(window.location.search);
  params.delete(PARAM);
  const query = params.toString();
  return `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`;
}

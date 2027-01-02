/// <reference types="vite/client" />
import { createClient } from '@supabase/supabase-js';
import { readKept, writeKept } from './visitMemory';
import { trackPixel, getFbp, getFbc } from './metaPixel';
import { getCurrentPage, landingContext, type VisitorStorage } from './visitContext';
import { reportStepToGoogle } from './googleAnalytics';
// Imported for its VALUE at call time only — never read while this module is
// evaluating. attribution -> affiliate -> supabase makes this a cycle, and it is
// safe solely because of that: by the time trackEvent runs, every module in the
// ring is initialised. Do not move this call to module top level.
import { getFunnelAttribution } from './attribution';

// Fail loudly if env vars aren't wired up. We used to fall back to the
// production URL + anon key on a misconfigured preview deploy, which
// meant preview builds would silently write to the prod DB.
const supabaseUrl     = import.meta.env.VITE_SUPABASE_URL;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

if (!supabaseUrl)     throw new Error('VITE_SUPABASE_URL is not set');
if (!supabaseAnonKey) throw new Error('VITE_SUPABASE_ANON_KEY is not set');

export const supabase = createClient(supabaseUrl, supabaseAnonKey);

export function parseHeroImages(raw: unknown): string[] {
  const normalize = (arr: unknown[]) =>
    arr
      .map(item => (typeof item === 'string' ? item.trim() : ''))
      .filter(Boolean)
      .slice(0, 4);

  if (Array.isArray(raw)) return normalize(raw);
  if (typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return normalize(parsed);
    } catch {
      // fall through to single URL
    }
  }
  return [trimmed];
}

// ─── ANALYTICS ───────────────────────────────────────────────────────────────
// Falls back to an in-memory id when sessionStorage throws (storage blocked,
// some privacy modes). It used to throw straight into trackEvent's catch, which
// dropped EVERY funnel event for that visitor with no trace — found by the
// 2026-09-28 tracking audit (C4). Memory lives for this page load, which for an
// SPA is close to the visit. Deliberately NOT localStorage: a session id that
// outlives the tab would merge separate visits (see the note on getVisitorId).
let memorySessionId: string | null = null;

export function getSessionId(): string {
  const key = 'ca_session_id';
  try {
    let id = readKept('session', key);
    if (!id) {
      id = newUuid();
      writeKept('session', key, id);
    }
    return id;
  } catch {
    if (!memorySessionId) memorySessionId = newUuid();
    return memorySessionId;
  }
}

// A stable id for this BROWSER, as opposed to this visit.
//
// It lives here rather than in experiments.ts (its only real consumer) for one
// unglamorous reason: experiments.ts imports `supabase` from this file, so
// importing back the other way would be a cycle. Keeping both ids side by side
// also puts the contrast where someone will actually read it.
//
// THE TWO IDS ARE NOT INTERCHANGEABLE AND MUST NOT BE MERGED.
// getSessionId is sessionStorage — it dies with the tab, which is the right
// lifetime for "what happened in this visit" and the same deliberate choice
// src/attribution.ts makes so a returning visitor is not credited to an old ad.
// An experiment needs the opposite: assignment has to follow one person across
// visits, or they see version A today and version B on Thursday — which looks
// broken to them and quietly ruins the measurement, because someone exposed to
// both variants before booking belongs to neither.
//
// The fallback chain degrades honestly rather than throwing: localStorage
// (survives visits) → sessionStorage (stable within a visit) → memory (this
// page load). See the KNOWN LIMIT note in src/experiments.ts.
let memoryVisitorId: string | null = null;
// Which rung of that chain the id came from. Recorded with each landing
// (context.storage) because it decides whether the id can link two visits at
// all: only 'local' survives the tab. Without it nobody can tell which browser
// ids are worth trusting when visits are matched to each other.
let visitorStorage: VisitorStorage | null = null;

export function getVisitorId(): string | null {
  if (typeof window === 'undefined') return null;
  const key = 'ca_visitor_id';
  try {
    let id = readKept('local', key);
    if (!id) {
      id = newUuid();
      writeKept('local', key, id);
    }
    visitorStorage = 'local';
    return id;
  } catch {
    try {
      let id = sessionStorage.getItem(key);
      if (!id) {
        id = newUuid();
        sessionStorage.setItem(key, id);
      }
      visitorStorage = 'session';
      return id;
    } catch {
      if (!memoryVisitorId) memoryVisitorId = newUuid();
      visitorStorage = 'memory';
      return memoryVisitorId;
    }
  }
}

export function getVisitorStorage(): VisitorStorage | null {
  if (!visitorStorage) {
    try { getVisitorId(); } catch { /* no id at all: nothing to report */ }
  }
  return visitorStorage;
}

/**
 * This visit's two ids, for stamping on a booking attempt (a code asked for, an
 * application sent) so "this booking was made in this visit" is a stored fact
 * and not something worked out afterwards. They are analytics only and grant
 * nothing. Never throws: this is called on the booking path, and an id that
 * cannot be had is simply left empty.
 */
export function visitIds(): { session_id: string | null; visitor_id: string | null } {
  let session_id: string | null = null;
  let visitor_id: string | null = null;
  try { session_id = getSessionId(); } catch { /* left empty */ }
  try { visitor_id = getVisitorId(); } catch { /* left empty */ }
  return { session_id, visitor_id };
}

// Which of our funnel steps also gets reported to Meta, and under what name.
//
// The names look wrong for a meetup business ("AddToCart" for opening a date
// calendar) and that is deliberate: Meta's delivery model is trained on its own
// standard event names, and only standard events can be optimised toward
// without extra setup in Events Manager. Read the mapping, not the label.
//
// Only the _cta_ variants of book/contact are mapped. book_clicked and
// contact_clicked fire a moment later on the same journey, via onAction — using
// both would double-count every InitiateCheckout.
//
// Both invite (application_submitted) and open (details_form_submitted) flows
// map to Lead so the funnel reads the same shape whichever booking style an
// event uses.
const PIXEL_EVENTS: Partial<Record<string, { name: string; custom?: boolean; cta?: 'book' | 'contact' }>> = {
  page_view: { name: 'PageView' },
  event_selected: { name: 'ViewContent' },
  // "Join our plan" — the bottom CTA that opens the date calendar. The first
  // real sign the reel landed: they read the whole page and wanted the dates.
  calendar_opened: { name: 'AddToCart' },
  // Price becomes visible on picking a meeting point (not on picking a date).
  reached_pricing: { name: 'ReachedPricing', custom: true },
  // Price seen, then acted on. One shared event so Meta optimises on the
  // combined pool; cta_type keeps the two buttons distinguishable in the data.
  book_cta_clicked: { name: 'InitiateCheckout', cta: 'book' },
  contact_cta_clicked: { name: 'InitiateCheckout', cta: 'contact' },
  application_submitted: { name: 'Lead' },
  details_form_submitted: { name: 'Lead' },
};

export async function trackEvent(
  event_type: 'page_view' | 'city_selected' | 'category_selected' | 'event_selected' | 'calendar_opened' | 'date_selected' | 'reached_pricing' | 'book_clicked' | 'contact_clicked' | 'pricing_cta_clicked' | 'book_cta_clicked' | 'contact_cta_clicked' | 'external_redirect_initiated' | 'application_started' | 'application_submitted' | 'details_form_opened' | 'details_form_submitted' | 'community_sheet_opened' | 'community_whatsapp_clicked',
  meta: {
    city?: string; category?: string; event_id?: string; event_title?: string;
    /**
     * Deduplication key for the Meta event, when this step also gets reported
     * server-side. Passed straight through as fbq's `eventID` so the browser and
     * the server describe one action, not two. Named to avoid confusion with
     * `event_id` above, which is our EVENT's slug and has nothing to do with Meta.
     * Only Lead uses this today (see reportLead below).
     */
    dedupId?: string;
  } = {}
) {
  // Mirror to Meta first, and without awaiting: the Supabase insert below is a
  // network round-trip, and a visitor who taps through fast (or leaves) must
  // not lose the ad signal to it.
  const pixel = PIXEL_EVENTS[event_type];
  if (pixel) {
    trackPixel(
      pixel.name,
      {
        content_name: meta.event_title,
        content_ids: meta.event_id ? [meta.event_id] : undefined,
        content_category: meta.category,
        content_type: 'product',
        city: meta.city,
        cta_type: pixel.cta,
      },
      { custom: pixel.custom, eventID: meta.dedupId },
    );
  }
  // And to Google Analytics, for the same reason not awaited. Google counts page
  // views by itself, so that one step is left to it. Which of Google's names a
  // step goes under follows from its Meta name above, so the two tools can
  // never disagree about what "add to cart" means (src/googleAnalytics.ts).
  if (event_type !== 'page_view') {
    reportStepToGoogle(
      event_type,
      { event_id: meta.event_id, event_title: meta.event_title, category: meta.category },
      pixel?.name,
      pixel?.cta,
    );
  }
  // Instagram / Facebook in-app browsers used to be dropped here: the wall
  // meant their landing was a duplicate of the external-browser one that
  // followed. They're now first-class visitors who browse and pay in place, so
  // their funnel has to be counted like everyone else's.
  await saveStep(event_type, meta);
}

/**
 * Small details of a step. Fixed names whose values are short codes, never
 * anything a person typed: the database drops whatever is not on its list
 * (analytics.flow_row_guard), so a new name here needs adding there first.
 */
export type StepProps = Partial<{
  field: string; error: string; reason: string; step: string;
  from_page: string; to_page: string; button: string; n: number; ok: boolean;
}>;

type StepMeta = { city?: string; category?: string; event_id?: string; event_title?: string };

// Steps that could not be saved, counted so the loss is visible instead of
// silent (it used to be: the result of the insert was never read). Kept for the
// tab, and reported with the next step that does get through.
const LOST_STEPS_KEY = 'ca_steps_not_saved';
let lostStepsInMemory = 0;

function readLostSteps(): number {
  try {
    const n = Number(sessionStorage.getItem(LOST_STEPS_KEY) ?? '0');
    return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 99999) : 0;
  } catch {
    return lostStepsInMemory;
  }
}

function writeLostSteps(n: number): void {
  lostStepsInMemory = n;
  try {
    if (n > 0) sessionStorage.setItem(LOST_STEPS_KEY, String(n));
    else sessionStorage.removeItem(LOST_STEPS_KEY);
  } catch { /* storage blocked: the in-memory count is all there is */ }
}

// The one place a website step is written to our own database.
//
// Besides the step itself, every row now says which page it happened on, carries
// its own id and the phone's clock, and the first step of each landing carries
// where the visit started (src/visitContext.ts). Those extras must never cost
// the step: if the database refuses the row WITH them, it is saved again the old
// way, without them.
async function saveStep(event_type: string, meta: StepMeta = {}, props?: StepProps): Promise<void> {
  try {
    const base = {
      event_type,
      session_id: getSessionId(),
      // The join key between a funnel step and an experiment variant. Stamped
      // on EVERY row, not just rows inside an experiment: assignment is sticky
      // across visits, so a conversion in a later session still belongs to the
      // variant that visitor was assigned — and a row written without this can
      // never be attached to a person afterwards. NULL when storage is blocked,
      // which get_experiment_results reads as "not identifiable", not as zero.
      visitor_id: getVisitorId(),
      city: meta.city ?? null,
      category: meta.category ?? null,
      event_id: meta.event_id ?? null,
      event_title: meta.event_title ?? null,
      // Where this visitor came from. Without it a funnel step can say THAT
      // people left but never which ad's people they were — see the migration
      // 20260907_flow_analytics_attribution.sql. NULL = direct/organic, which
      // is a real answer rather than a missing one.
      attribution: getFunnelAttribution(),
    };
    const { error } = await supabase.from('flow_analytics').insert({
      ...base,
      event_uid: newUuid(),
      schema_v: STEP_SCHEMA_V,
      client_ts: new Date().toISOString(),
      // A page NAME, never the address (which can carry a phone or a link code).
      page: getCurrentPage(),
      // Once per landing: page_view is the first step of every full page load.
      context: event_type === 'page_view' ? landingContext(getVisitorStorage()) : null,
      props: props ?? null,
    });
    if (!error) {
      reportLostSteps();
      return;
    }
    console.warn('[steps] not saved:', event_type, error.code, error.message);
    // A code means the database answered and said no, so nothing was stored and
    // saving again cannot make a second copy. No code means the request itself
    // failed (offline, blocked): it may or may not have arrived, so it is
    // counted as lost and NOT sent again.
    if (error.code) {
      const { error: again } = await supabase.from('flow_analytics').insert(base);
      if (!again) return;
      console.warn('[steps] not saved the old way either:', event_type, again.code, again.message);
    }
    writeLostSteps(readLostSteps() + 1);
  } catch (_) {
    // fire-and-forget — never block the user flow
  }
}

// Bumped when the shape of what the site sends with a step changes, so a report
// can tell which rows were written by which shape.
const STEP_SCHEMA_V = 1;

// Tells the database how many steps this tab failed to save, once a step has
// got through again. One row, then the count starts over.
function reportLostSteps(): void {
  const n = readLostSteps();
  if (n <= 0) return;
  writeLostSteps(0);
  void supabase.from('flow_analytics').insert({
    event_type: 'steps_not_saved',
    session_id: getSessionId(),
    visitor_id: getVisitorId(),
    event_uid: newUuid(),
    schema_v: STEP_SCHEMA_V,
    client_ts: new Date().toISOString(),
    page: getCurrentPage(),
    props: { n },
  }).then(({ error }) => {
    // Still not getting through: keep the count for the next attempt.
    if (error) writeLostSteps(readLostSteps() + n);
  }, () => { writeLostSteps(readLostSteps() + n); });
}

/**
 * A step recorded in OUR database only. Unlike trackEvent it is never mirrored
 * to Meta or to Google, which is the whole reason it is a separate door: a new
 * step added through trackEvent would start reaching both tools, and the page
 * view in particular is counted by Meta as its own PageView.
 *
 *   page_seen        the visitor moved to another page inside the site (the
 *                    landing itself is the existing page_view step)
 *   booking_stopped  the site told a guest they could not go on, with the
 *                    reason as a short code in props.reason. It separates
 *                    "could not book" from "chose not to": a wrong code, a date
 *                    that filled up, a number that had already booked.
 */
export function noteStep(step: 'page_seen' | 'booking_stopped', meta: StepMeta = {}, props?: StepProps): void {
  void saveStep(step, meta, props);
}

/** A unique id that also works where crypto.randomUUID does not exist. */
export function newUuid(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch (_) { /* fall through */ }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : ((r & 0x3) | 0x8)).toString(16);
  });
}

// ─── Lead: the one funnel step we also report from the server ────────────────
//
// Invite-only events are optimised on Lead, because payment there is a separate
// admin-gated step that can land days later — so the application IS the
// conversion the ad produced. That makes Lead a number Meta bids against, and it
// has to be as complete as Purchase.
//
// The browser Lead alone is not: some visitors block fbevents.js (measured
// 11-16% in Aug, ~2-7% in Sep 2026) and it never fires for them. The capi-lead function sits on our own domain, which
// an ad blocker has no reason to block, so the same event still lands for those
// people. Both carry the same id, so Meta counts one.

/**
 * A dedup id for one Lead. Meta accepts any unique string for events with no
 * natural transaction id, as long as browser and server send the identical one.
 *
 * crypto.randomUUID needs a secure context and is missing from some older
 * in-app browsers — and Instagram's webview is where most of our customers
 * actually are. The fallback only has to be unique and match the server's uuid
 * shape check; it is a correlation key, never a secret.
 */
export function newLeadId(): string {
  return newUuid();
}

/**
 * Mirrors a submitted application to Meta server-side. Fire-and-forget by
 * contract: an ad event must never delay or break a booking, so every failure
 * path is swallowed.
 *
 * Deliberately sends almost nothing. Name, email and city are read from the
 * applications row by the function itself — the browser only supplies what the
 * server cannot know: the shared id, which row to look up, and the two Meta
 * cookies, which exist only in this browser.
 */
export function reportLead(args: {
  leadId: string;
  eventSlug: string;
  eventTitle?: string;
  phone: string;
}): void {
  try {
    if (!args.leadId || !args.eventSlug || !args.phone) return;
    void supabase.functions.invoke('capi-lead', {
      body: {
        leadId: args.leadId,
        eventSlug: args.eventSlug,
        eventTitle: args.eventTitle ?? '',
        phone: args.phone,
        fbp: getFbp() ?? undefined,
        fbc: getFbc() ?? undefined,
      },
    }).catch(() => { /* never block a booking for an ad event */ });
  } catch (_) {
    // never block a booking for an ad event
  }
}

// Maps a raw Supabase row + related rows to the Event shape used in AppFlow
export function mapDbEventToEvent(row: any): any {
  const heroImages = parseHeroImages(row.hero_image);
  const quickInfo = Array.isArray(row.quick_info) ? row.quick_info : [];
  const girlsOnlyFromQuickInfo = Array.isArray(quickInfo) && quickInfo.some((item: any) =>
    ['girls only event', "girl's only event", 'girls_only_event'].includes(String(item.label ?? '').trim().toLowerCase()) &&
    String(item.value ?? '').trim().toLowerCase() !== 'false'
  );
  return {
    id: row.slug ?? row.id,
    cities: Array.isArray(row.cities) ? row.cities : (row.cities ?? []),
    category: row.category ?? 'Trips',
    isActivity: row.is_activity ?? false,
    showSecretOffer: row.show_secret_offer ?? true,
    title: row.title,
    oneLiner: row.one_liner ?? '',
    timing: row.timing,
    price: `₹${Number(row.price_full).toLocaleString('en-IN')}`,
    priceFull: Number(row.price_full),
    advanceAmount: Number(row.price_advance),
    priceAdvance: Number(row.price_advance),
    description: row.description,
    heroImage: heroImages[0] ?? '',
    heroImages,
    foundersNoteUrl: row.founders_note_url || undefined,
    startLocation: row.start_location,
    transport: row.transport,
    groupSize: row.group_size,
    accommodationType: row.accommodation_type,
    included: Array.isArray(row.included) ? row.included : (row.included ?? []),
    notIncluded: Array.isArray(row.not_included) ? row.not_included : (row.not_included ?? []),
    optionalActivities: Array.isArray(row.optional_activities) ? row.optional_activities : (row.optional_activities ?? []),
    announcements: Array.isArray(row.announcements) ? row.announcements : (row.announcements ?? []),
    bookingUrl: row.booking_url,
    // 'whatsapp' = free community event (e.g. Weekly Creator's Meet). The
    // plans chat opens a WhatsApp-community bottom sheet instead of the
    // details page; booking_url holds the WhatsApp invite link and
    // description holds "The Essentials" copy (date / time / location).
    // (events.booking_flow is CHECK-constrained to 'payment' | 'whatsapp'.)
    bookingFlow: row.booking_flow ?? undefined,
    // 'full' = single payment (one amount, no advance/balance split); 'split' default.
    paymentMode: row.payment_mode ?? 'split',
    // Split events only: the balance is paid online AT THE VENUE (same PayU bill,
    // on the guest's phone, in front of the host) instead of days beforehand.
    // Presentation + group-chat access modifier — the payment plumbing is unchanged.
    payAtVenue: row.pay_at_venue ?? false,
    ctaLabel: row.cta_label ?? '',
    // Creator (affiliate) economics — used by the creator dashboard's upcoming-
    // events card to show "you'd earn ₹X per booking". Commission only pays when
    // affiliateEnabled is true at full-payment time.
    affiliateEnabled: row.affiliate_enabled ?? false,
    affiliateCommissionPct: Number(row.affiliate_commission_pct ?? 0) || 0,
    // Flat ₹ per ticket. When > 0 it overrides the percentage, so a creator sees
    // one figure regardless of the buyer's city or ticket type.
    affiliateCommission: Number(row.affiliate_commission ?? 0) || 0,
    // The first video a new creator is asked to make. Creators with no approved
    // video see only starter events until one is approved.
    affiliateStarterTask: row.affiliate_starter_task ?? false,
    inviteOnly: row.invite_only ?? false,
    waitlistUrl: row.waitlist_url ?? undefined,
    inviteSlug: row.invite_slug ?? undefined,
    girlsOnly: Boolean(row.girls_only) || girlsOnlyFromQuickInfo,
    quickInfo,
    pickupPoints: Array.isArray(row.pickup_points)
      ? row.pickup_points.map((p: any, i: number) => ({
          id: p.id ?? String(i),
          label: p.label ?? p.location ?? '',
          meetingSpot: p.meetingSpot ?? p.meeting_spot ?? p.location ?? '',
          time: p.time ?? '',
          transport: p.transport ?? '',
          dateOffset: Number(p.dateOffset ?? p.date_offset ?? 0) || 0,
          ownTransportPrice: Number(p.ownTransportPrice ?? p.own_transport_price ?? 0) || undefined,
          ownOnly: Boolean(p.ownOnly ?? p.own_only ?? false),
          otherPrice: Number(p.otherPrice ?? p.other_price ?? 0) || undefined,
          otherAdvance: Number(p.otherAdvance ?? p.other_advance ?? 0) || undefined,
          forOtherCity: p.forOtherCity ?? p.for_other_city ?? undefined,
          forCity: p.forCity ?? p.for_city ?? undefined,
        }))
      : [],
    transportPlan: row.transport_plan ?? [],
    itinerary: row.itinerary ?? [],
    cityDetails: row.city_details ?? {},
    showAccommodation: row.show_accommodation ?? false,
    accommodation: row.accommodation ?? { name: '', images: [], features: [], policy: '' },
    inviteSpots: row.invite_spots ?? null,
    totalCapacity: row.total_capacity ?? null,
    ticketTypes: Array.isArray(row.ticket_types) ? row.ticket_types : [],
    bookingSteps: Array.isArray(row.booking_steps) && row.booking_steps.length > 0 ? row.booking_steps : undefined,
    dates: (row.event_dates ?? []).map((d: any) => ({
      date: d.start_date,
      status: d.status,
      label: d.label ?? undefined,
      bookingSteps: Array.isArray(d.booking_steps) && d.booking_steps.length > 0 ? d.booking_steps : undefined,
      whatsappGroupUrl: d.whatsapp_group_url ?? undefined,
    })),
    videos: (row.event_media ?? []).map((m: any) => ({
      thumbnail: m.thumbnail_url,
      url: m.url ?? '',
      caption: m.caption,
    })),
    reviews: (row.event_reviews ?? []).filter((r: any) => r.name).map((r: any) => ({
      name: r.name,
      rating: r.rating,
      text: r.review_text,
      dateLabel: r.date_label ?? '',
      reviewCount: Number(r.review_count ?? 0) || undefined,
      images: Array.isArray(r.images) ? r.images : (r.images ?? []),
    })),
    faqs: (row.faqs ?? []).map((f: any) => ({
      question: f.question,
      answer: f.answer,
    })),
    inviteFaqs: Array.isArray(row.invite_faqs)
      ? row.invite_faqs.map((f: any) => ({ question: String(f.question ?? ''), answer: String(f.answer ?? '') })).filter((f: any) => f.question && f.answer)
      : [],
  };
}

// Fetches all bot messages as a key→template map
// Template vars: {city}, {category}, {title}, {name}, {phone}
export async function fetchChatMessages(): Promise<Record<string, string>> {
  const { data, error } = await supabase
    .from('chat_messages')
    .select('step_key, bot_message')
    .order('sort_order', { ascending: true });

  if (error) {
    console.error('Supabase fetchChatMessages error:', error);
    return {};
  }

  return Object.fromEntries((data ?? []).map((r: any) => [r.step_key, r.bot_message]));
}

// Fills {variable} placeholders in a message template
export function fillMsg(
  msgs: Record<string, string>,
  key: string,
  vars: Record<string, string> = {},
  fallback = ''
): string {
  const template = msgs[key] ?? fallback;
  return template.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? `{${k}}`);
}

// ─── EVENT COUNTS (registered + reserved) ────────────────────────────────────
// For invite-only events we surface two key metrics:
//   • registered → total applications submitted for this event (any status)
//   • reserved   → applications whose status is advance_paid OR fully_paid
//                  (i.e. people who actually paid the advance and locked a spot)
// "Spots left" anywhere in the UI = invite_spots − reserved.
export async function fetchEventCounts(eventSlug: string): Promise<{ registered: number; reserved: number }> {
  if (!eventSlug) return { registered: 0, reserved: 0 };
  // applications is RLS-locked to admins, so anon COUNTs return 0. The RPC
  // returns only aggregate integers and resolves invite_slug -> canonical slug.
  const { data, error } = await supabase.rpc('event_booking_counts', { p_slug: eventSlug });
  if (error) {
    console.error('Supabase event_booking_counts error:', error);
    return { registered: 0, reserved: 0 };
  }
  const row = Array.isArray(data) ? data[0] : data;
  return {
    registered: Number((row as any)?.registered ?? 0) || 0,
    reserved:   Number((row as any)?.reserved   ?? 0) || 0,
  };
}

// Per-date booking counts for the calendar's per-date spots-left logic.
// Returns a map keyed by selected_date (YYYY-MM-DD) → { registered, reserved }.
// applications is RLS-locked to admins, so this goes through the anon-safe
// event_booking_counts_by_date RPC (resolves invite_slug → canonical slug).
export async function fetchEventDateCounts(
  eventSlug: string
): Promise<Record<string, { registered: number; reserved: number }>> {
  if (!eventSlug) return {};
  const { data, error } = await supabase.rpc('event_booking_counts_by_date', { p_slug: eventSlug });
  if (error) {
    console.error('Supabase event_booking_counts_by_date error:', error);
    return {};
  }
  const map: Record<string, { registered: number; reserved: number }> = {};
  for (const row of (data ?? []) as any[]) {
    const key = String(row?.selected_date ?? '').slice(0, 10);
    if (!key) continue;
    map[key] = {
      registered: Number(row?.registered ?? 0) || 0,
      reserved:   Number(row?.reserved   ?? 0) || 0,
    };
  }
  return map;
}

// ─── DATE AVAILABILITY ───────────────────────────────────────────────────────
// Whether a given event date is still bookable is asked in six different places
// (calendar cells, which month the calendar opens on, the WhatsApp {eventdate}
// variable, the marketer spots card, the announcement rail, and the admin
// preview). Each used to answer it with its own hand-written copy of the same
// three-part rule, which is exactly how the announcement rail ended up missing
// the past-date half of it and advertised "3 spots left" for a meetup that had
// already happened. These two functions are the single answer — call them
// rather than re-deriving.
//
// IMPORTANT: none of this is stored. `event_dates.status` is the MANUAL field an
// admin sets by hand and means only "what the founder declared"; it is never
// written back from these rules. Availability is derived fresh on every read, so
// it can never go stale the way a nightly-cron flag would at midnight.
export type AnnouncementDate = { date?: string | null; status?: string | null };

// A date strictly before today (local midnight) has elapsed. A past date is
// NEVER bookable regardless of capacity or DB status — without this, raising an
// event's capacity would re-open already-elapsed dates whose "sold out" was only
// implied by reserved >= capacity (recurring events share one capacity across
// every date).
export function isElapsedDate(date?: string | null): boolean {
  if (!date) return false;
  const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
  return new Date(date + 'T00:00:00') < todayStart;
}

// A date is sold out when ANY of three things is true: the admin declared it
// sold out, its spots are gone, or it has already happened. `capacity` is null
// for events with no per-date capacity (community/whatsapp flows), in which case
// only the declared status and the calendar matter.
export function isDateSoldOut(opts: {
  status?: string | null;
  date?: string | null;
  capacity?: number | null;
  reserved?: number | null;
}): boolean {
  if (opts.status === 'sold_out') return true;
  if (isElapsedDate(opts.date)) return true;
  const capacity = opts.capacity;
  if (typeof capacity === 'number' && capacity > 0) {
    return capacity - (opts.reserved ?? 0) <= 0;
  }
  return false;
}

// Returns the announcement line, or null when the event should not be announced
// at all (no capacity set, or every date has already happened). Recurring
// events: capacity applies to EACH date independently, so we announce the
// earliest UPCOMING date that still has spots.
export async function buildEventAnnouncement(
  slug: string,
  title: string,
  capacity: number | null | undefined,
  dates: AnnouncementDate[] = [],
): Promise<string | null> {
  if (!slug || !capacity) return null;
  // trim() because event titles are hand-typed in admin and often carry a
  // trailing space, which showed up as "chill sunday meetup  - 3 spots left".
  const label = (title || slug).trim().toLowerCase();

  const allDates = dates.filter(d => d.date);
  const upcoming = allDates
    .filter(d => !isElapsedDate(d.date))
    .slice()
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));

  let registered: number;
  let reserved: number;

  if (upcoming.length > 0) {
    const perDate = await fetchEventDateCounts(slug);
    const earliest = upcoming.find(d => !isDateSoldOut({
      status: d.status,
      date: d.date,
      capacity,
      reserved: perDate[d.date as string]?.reserved ?? 0,
    }));
    if (!earliest) return `${label} - sold out`;
    reserved   = perDate[earliest.date as string]?.reserved   ?? 0;
    registered = perDate[earliest.date as string]?.registered ?? 0;
  } else if (allDates.length > 0) {
    // Every date has elapsed → there is nothing left to announce.
    return null;
  } else {
    // No per-date structure → fall back to event-level counts.
    ({ registered, reserved } = await fetchEventCounts(slug));
    if (reserved >= capacity) return `${label} - sold out`;
  }

  if (reserved / capacity >= 0.5) return `${label} - ${capacity - reserved} spots left`;
  const displayed = (capacity * 3) + registered;
  return `${label} - ${displayed} people have registered`;
}

export async function fetchEvents(): Promise<any[]> {
  const { data, error } = await supabase
    .from('events')
    .select(`
      *,
      event_dates ( * ),
      event_media ( * ),
      event_reviews ( * ),
      faqs ( * )
    `)
    .eq('is_active', true)
    .order('created_at', { ascending: true });

  if (error) {
    console.error('Supabase fetchEvents error:', error);
    return [];
  }

  return (data ?? []).map(mapDbEventToEvent);
}

export async function fetchEventByIdOrSlug(idOrSlug: string): Promise<any | null> {
  const baseSelect = `
      *,
      event_dates ( * ),
      event_media ( * ),
      event_reviews ( * ),
      faqs ( * )
    `;

  let { data, error } = await supabase
    .from('events')
    .select(baseSelect)
    .eq('id', idOrSlug)
    .single();

  if (error || !data) {
    const slugRes = await supabase
      .from('events')
      .select(baseSelect)
      .eq('slug', idOrSlug)
      .single();
    data = slugRes.data;
  }

  return data ? mapDbEventToEvent(data) : null;
}

// Booking moments, told to Google Analytics.
//
// Google's tag has always counted visitors. Until 2026-10-13 it knew nothing
// about what they did next, so its ready-made reports (by source, by city, by
// device) could show who came and never who booked. These calls give it the
// booking steps.
//
// WHAT IS SENT: the step's name, the plan (its slug, title and category) and,
// for a payment, PayU's transaction id and the value. Never a phone number, a
// name, an email or a link code: nothing in this file is ever given one. The
// page address Google attaches by itself is the cleaned one (the first script
// in index.html), and the sealed test in
// docs/details/tracker-address-leak-2026-10-11/ checks these messages too.
//
// THIS ONLY FILLS GOOGLE'S QUEUE. Google's own script is what sends, and it is
// started only for guests on the real site (the last script of the tool block
// in index.html). On localhost, on preview sites and in the team's tabs these
// calls do nothing, by design.
//
// Our own records (flow_analytics, payu_payments) stay the authority on what
// happened. This is a second view of the same steps, in a tool that already
// knows the visitor's source, city and device.

type PlanDetails = { event_id?: string; event_title?: string; category?: string };

// One meaning per standard name across both tools. A step that Meta is told
// about under one of its standard names reaches Google under Google's name for
// the same thing, so "AddToCart" in Ads Manager and "add_to_cart" in Analytics
// count the same moment. Which step that is, is decided in ONE place:
// PIXEL_EVENTS in src/supabase.ts. Every other step goes under our own name.
const GOOGLE_NAME_FOR_META_NAME: Record<string, string> = {
  ViewContent: 'view_item',
  AddToCart: 'add_to_cart',
  InitiateCheckout: 'begin_checkout',
  Lead: 'generate_lead',
};

function send(name: string, params: Record<string, unknown>): void {
  try {
    if (typeof window === 'undefined') return;
    const gtag = (window as unknown as { gtag?: (...args: unknown[]) => void }).gtag;
    if (typeof gtag !== 'function') return;
    const filled: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') filled[key] = value;
    }
    gtag('event', name, filled);
  } catch {
    // A report to Google must never get in the way of a booking.
  }
}

function planItems(plan: PlanDetails, extra: Record<string, unknown> = {}): Record<string, unknown>[] | undefined {
  if (!plan.event_id) return undefined;
  const item: Record<string, unknown> = { item_id: plan.event_id, ...extra };
  if (plan.event_title) item.item_name = plan.event_title;
  if (plan.category) item.item_category = plan.category;
  return [item];
}

/**
 * One booking step. Called from trackEvent for every step except the page view,
 * which Google counts by itself.
 *
 * `metaName` is the name the same step goes to Meta under, if any.
 */
export function reportStepToGoogle(
  step: string,
  plan: PlanDetails,
  metaName?: string,
  cta?: 'book' | 'contact',
): void {
  send((metaName && GOOGLE_NAME_FOR_META_NAME[metaName]) || step, {
    // Our own name for the step rides along, so two steps that share one of
    // Google's names (the two buttons behind begin_checkout) can be told apart.
    step,
    cta_type: cta,
    items: planItems(plan),
  });
}

/**
 * The bill page was opened: the last screen before PayU. Shared by the invite
 * flow and the open-event flow, so it is the one "about to pay" moment both
 * have. Not sent for a balance payment, which is the second half of a booking
 * already counted (the same rule as the purchase below).
 */
export function reportBillOpenedToGoogle(plan: PlanDetails, paymentType: string): void {
  if (paymentType === 'balance') return;
  send('add_payment_info', { step: 'bill_opened', payment_type: paymentType, items: planItems(plan) });
}

// A purchase is reported once per transaction from this browser. The receipt
// can be refreshed or reopened from history, and Google only recognises a
// repeat when it comes from the same browser and has not been forgotten.
// Same pattern, and for the same reason, as PURCHASE_DEDUP_KEY in metaPixel.ts.
const PURCHASE_SENT_KEY = 'ca_ga_purchase_sent';

/**
 * A booking was paid for. The caller (the receipt, in src/App.tsx) decides
 * WHETHER a payment counts, with the same checks it applies before telling
 * Meta: not a balance payment, not a receipt reopened a day later, not a test
 * number. So one booking is one purchase in both tools, with the same value.
 */
export function reportPurchaseToGoogleOnce(
  txnid: string,
  purchase: { value?: number; event_slug?: string; event_title?: string },
): void {
  try {
    if (!txnid) return;
    let sent: string[] = [];
    try {
      sent = JSON.parse(localStorage.getItem(PURCHASE_SENT_KEY) || '[]');
    } catch {
      sent = [];
    }
    if (!Array.isArray(sent)) sent = [];
    if (sent.includes(txnid)) return;

    const value = typeof purchase.value === 'number' && Number.isFinite(purchase.value) ? purchase.value : undefined;
    send('purchase', {
      transaction_id: txnid,
      value,
      currency: 'INR',
      items: planItems(
        { event_id: purchase.event_slug, event_title: purchase.event_title },
        { price: value, quantity: 1 },
      ),
    });

    try {
      localStorage.setItem(PURCHASE_SENT_KEY, JSON.stringify([...sent, txnid].slice(-25)));
    } catch {
      // Storage full or blocked: the purchase was already reported, which is the priority.
    }
  } catch {
    // Never block the receipt.
  }
}

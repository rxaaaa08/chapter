// A second copy of the few small things a visit carries, held by the open page.
//
// WHY THIS EXISTS
// On iPhone, about five seconds after a first landing that nobody has touched
// yet, Apple's tracking prevention can empty everything our scripts stored for
// this site (localStorage, sessionStorage, cookies) WHILE THE PAGE IS OPEN. The
// visitor then taps Enter and looks like a new person from nowhere: the ad
// label, the creator's credit and Meta's click id are gone. Measured 13 Oct 2026
// to 2 Jan 2027: 27 of 186 first-time iPhone visitors who pressed Enter.
//
// Nothing here outlives the page. A value found in storage always wins; the
// page's copy is used only when storage has nothing, and is then put back so a
// trip to the payment page still finds it.
type Area = 'local' | 'session';
const held = new Map<string, string>();
const store = (area: Area): Storage => (area === 'local' ? window.localStorage : window.sessionStorage);

/** Like a direct read, it throws when storage is blocked or full: every caller keeps its own fallback for that. */
export function readKept(area: Area, key: string): string | null {
  const id = `${area}:${key}`;
  const stored = store(area).getItem(key);
  if (stored !== null) { held.set(id, stored); return stored; }
  const mine = held.get(id);
  if (mine === undefined) return null;
  store(area).setItem(key, mine);
  return mine;
}

export function writeKept(area: Area, key: string, value: string): void {
  held.set(`${area}:${key}`, value);
  store(area).setItem(key, value);
}

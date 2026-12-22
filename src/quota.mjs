// The daily allowance, read from MegaSeek's quota headers.
//
// MegaSeek has no usage endpoint (GET /v1/usage, /v1/quota, /v1/me all 404,
// checked 2026-12-22): responses that reach the quota check carry
// x-quota-limit / x-quota-used / x-quota-remaining / x-quota-reset, and those
// headers are the only source of truth. Two MegaSeek specifics differ from
// 100milionseek and are handled here:
//
//   - x-quota-reset is Unix *seconds* (e.g. 1795910400), not an ISO string;
//   - x-quota-used counts tokens used *before* the request that carried it,
//     so a window read off a chat response lags that one request. It is
//     still the freshest figure the service will give without another call.
//
// The limit is not hardcoded into a window: a pass can raise it above the
// Free tier's 100,000,000, and the header is what magpie should route on.

export const DAY_S = 86400; // magpie's UsageWindow.span unit is seconds, not ms
export const DAY_MS = 86_400_000;
export const BASE_DAILY_TOKENS = 100_000_000; // the Free tier's documented allowance

// A header value as a whole count, or null when the API did not send one.
function count(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

export function nextUtcMidnight(now = Date.now()) {
  return new Date((Math.floor(now / DAY_MS) + 1) * DAY_MS);
}

// An instant from x-quota-reset: Unix seconds per the docs, with ISO strings
// and millisecond epochs tolerated, else the next 00:00 UTC (the documented
// reset). A reset in the past is stale — the window it described has rolled
// over — so it also falls back to the coming midnight.
export function resetInstant(value, now = Date.now()) {
  let at = NaN;
  if (typeof value === "number" && Number.isFinite(value)) {
    at = value > 1e12 ? value : value * 1000;
  } else if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      at = n > 1e12 ? n : n * 1000;
    } else {
      at = Date.parse(trimmed);
    }
  }
  return Number.isFinite(at) && at > now ? new Date(at) : nextUtcMidnight(now);
}

// One window for the UTC day, or undefined when the response said nothing
// about the allowance. `used` is left out — never written as 0 — when the
// spend is unknown, because magpie reads a missing percentage as "unknown"
// and a 0 as "nothing used", and routing on a made-up 0 would send work to
// an account that may already be spent.
export function quotaWindow(headers, now = Date.now()) {
  const limit = count(headers.get("x-quota-limit"));
  const used = count(headers.get("x-quota-used"));
  const remaining = count(headers.get("x-quota-remaining"));
  if (limit === null && used === null && remaining === null) return undefined;

  const total = limit ?? (used !== null && remaining !== null ? used + remaining : null);
  const spent =
    used !== null ? used : total !== null && remaining !== null ? Math.max(0, total - remaining) : null;

  const window = {
    name: "Tokens today (UTC)",
    span: DAY_S,
    unit: "tokens",
    resetsAt: resetInstant(headers.get("x-quota-reset"), now).toISOString(),
  };
  if (total !== null) window.limit = total;
  if (spent !== null) window.amount = spent;
  if (total !== null && spent !== null) {
    if (total > 0) window.used = (100 * spent) / total; // over 100 when the day is spent
    // amount / limit / unit is what magpie renders; no display line needed.
  } else if (spent !== null) {
    window.display = `${spent.toLocaleString("en-US")} tokens used today; the daily limit was not reported`;
  } else if (total !== null) {
    window.display = `${total.toLocaleString("en-US")} tokens a day; today's spend was not reported`;
  } else {
    window.display = `${remaining.toLocaleString("en-US")} tokens left today`;
  }
  return window;
}

// The plan name magpie shows on the account. The API reports no tier name,
// but a limit above the Free base can only come from a pass, so say what the
// number says instead of guessing a subscription.
export function planOf(window) {
  const limit = window?.limit;
  if (!Number.isFinite(limit) || limit <= BASE_DAILY_TOKENS) return "Free";
  return `Raised allowance (${limit.toLocaleString("en-US")}/day)`;
}

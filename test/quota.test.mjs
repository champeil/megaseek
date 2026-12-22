import test from "node:test";
import assert from "node:assert/strict";

import { quotaWindow, planOf, resetInstant, nextUtcMidnight } from "../src/quota.mjs";

const NOW = Date.parse("2026-12-22T03:00:00Z");
const RESET_S = Math.floor(Date.parse("2026-12-23T00:00:00Z") / 1000);
const headers = (obj) => new Headers(obj);

test("a full header set becomes a routed window with a Unix-seconds reset", () => {
  const w = quotaWindow(
    headers({
      "x-quota-limit": "100000000",
      "x-quota-used": "37412880",
      "x-quota-remaining": "62587120",
      "x-quota-reset": String(RESET_S),
    }),
    NOW,
  );
  assert.equal(w.limit, 100_000_000);
  assert.equal(w.amount, 37_412_880);
  assert.ok(Math.abs(w.used - 37.41288) < 1e-9);
  assert.equal(w.resetsAt, "2026-12-23T00:00:00.000Z");
  assert.equal(w.span, 86400);
  assert.equal(w.unit, "tokens");
  assert.equal(planOf(w), "Free");
});

test("no quota headers means no window, never a made-up 0%", () => {
  assert.equal(quotaWindow(headers({}), NOW), undefined);
  assert.equal(quotaWindow(headers({ "x-quota-reset": String(RESET_S) }), NOW), undefined);
});

test("partial headers still describe what is known, without inventing the rest", () => {
  const onlyRemaining = quotaWindow(headers({ "x-quota-remaining": "5000" }), NOW);
  assert.equal(onlyRemaining.used, undefined);
  assert.match(onlyRemaining.display, /5,000 tokens left/);

  const usedAndRemaining = quotaWindow(
    headers({ "x-quota-used": "30", "x-quota-remaining": "70" }),
    NOW,
  );
  assert.equal(usedAndRemaining.limit, 100);
  assert.equal(usedAndRemaining.used, 30);
});

test("a spent day reads over 100 rather than clamping", () => {
  const w = quotaWindow(
    headers({ "x-quota-limit": "100", "x-quota-used": "101", "x-quota-remaining": "0" }),
    NOW,
  );
  assert.equal(w.used, 101);
});

test("resetInstant takes Unix seconds, ISO, and falls back to next UTC midnight", () => {
  assert.equal(resetInstant(String(RESET_S), NOW).toISOString(), "2026-12-23T00:00:00.000Z");
  assert.equal(resetInstant("2026-12-23T00:00:00Z", NOW).toISOString(), "2026-12-23T00:00:00.000Z");
  assert.equal(resetInstant(null, NOW).getTime(), nextUtcMidnight(NOW).getTime());
  assert.equal(resetInstant("garbage", NOW).getTime(), nextUtcMidnight(NOW).getTime());
  // A reset already past is yesterday's window; the live one ends tonight.
  assert.equal(resetInstant(String(RESET_S - 2 * 86400), NOW).getTime(), nextUtcMidnight(NOW).getTime());
});

test("a limit above the Free base reads as a raised allowance", () => {
  assert.match(planOf({ limit: 300_000_000 }), /Raised allowance/);
  assert.equal(planOf({ limit: 100_000_000 }), "Free");
  assert.equal(planOf(null), "Free");
});

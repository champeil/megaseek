// Local usage ledger.
//
// MegaSeek reports the daily allowance only in x-quota-* headers on
// responses that reach the quota check — a chat response carries them, a
// GET /v1/models does not (verified with a real key, 2026-12-22). So a
// usage() that fetches remotely can never read the spend, and a cache in
// one plugin-host process is invisible to the next (the CLI, a restart,
// the web service each run their own host).
//
// Instead every response the loader sees is recorded here, on disk, under
// magpie's config directory: the header snapshot (exact, used-before-this-
// request) plus this request's own usage.total_tokens when the body
// reports it, or a plain local accumulation when a response carries no
// headers at all. usage() then reads only this file — no network, no
// deadline to miss on a slow host, and the same figures in every process.
//
// One entry per account, keyed by a hash of the API key (the key itself
// is never written here), rolled over by UTC day.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { nextUtcMidnight, resetInstant } from "./quota.mjs";

export const DEFAULT_LIMIT = 100_000_000;

export function ledgerPath(options = {}) {
  if (options.stateFile) return options.stateFile;
  if (process.env.MEGASEEK_USAGE_FILE) return process.env.MEGASEEK_USAGE_FILE;
  const config = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(config, "magpie", "megaseek-usage.json");
}

const accountId = (key) => createHash("sha256").update(key).digest("hex").slice(0, 16);
const utcDay = (now) => new Date(now).toISOString().slice(0, 10);

function readAll(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeAll(path, data) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 1) + "\n", { mode: 0o600 });
    renameSync(tmp, path);
  } catch {
    // A ledger that cannot be written must never break a chat request;
    // usage falls back to the in-process window.
  }
}

// Several magpie processes (web service, CLI) share this file, and each
// record is a read-modify-write: without a lock, two accounts recording
// at once can drop each other's entry. A mkdir lock is atomic on every
// filesystem we run on; a holder that died leaves it stale after 5s.
function withLock(path, fn) {
  const lock = `${path}.lock`;
  const deadline = Date.now() + 500;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > 5_000) {
          rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue; // released between the two calls; retry at once
      }
      if (Date.now() > deadline) return fn(); // never block a chat on bookkeeping
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

const num = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

// Record one response. `headers` is the response's Headers (quota snapshot
// when present), `totalTokens` this request's usage when the body gave
// one. Either may be missing; both missing records nothing.
export function recordResponse(path, key, headers, totalTokens, now = Date.now()) {
  if (!key || !path) return null;
  const usedBefore = num(headers?.get?.("x-quota-used"));
  const limit = num(headers?.get?.("x-quota-limit"));
  const total = num(totalTokens);
  if (usedBefore === null && total === null) return null;

  return withLock(path, () => recordLocked(path, key, usedBefore, limit, total, headers, now));
}

function recordLocked(path, key, usedBefore, limit, total, headers, now) {
  const all = readAll(path);
  const id = accountId(key);
  const day = utcDay(now);
  const prev = all[id]?.day === day ? all[id] : null;

  let used;
  if (usedBefore !== null) {
    // The header is exact but lags this request; add its own usage.
    used = usedBefore + (total ?? 0);
  } else {
    // No snapshot: count locally from whatever today already holds.
    used = (prev?.used ?? 0) + (total ?? 0);
  }
  // Concurrent requests report snapshots out of order; today's spend
  // never goes backwards.
  if (prev && prev.used > used) used = prev.used;

  const entry = {
    day,
    used,
    limit: limit ?? prev?.limit ?? DEFAULT_LIMIT,
    resetsAt: headers?.get?.("x-quota-reset")
      ? resetInstant(headers.get("x-quota-reset"), now).toISOString()
      : (prev?.resetsAt ?? nextUtcMidnight(new Date(now)).toISOString()),
    updatedAt: new Date(now).toISOString(),
  };
  all[id] = entry;
  // Yesterday's entries are dead weight; drop them on the way through.
  for (const [other, value] of Object.entries(all)) {
    if (value?.day !== day) delete all[other];
  }
  writeAll(path, all);
  return entry;
}

export function readEntry(path, key, now = Date.now()) {
  if (!key || !path) return null;
  const entry = readAll(path)[accountId(key)];
  if (!entry || entry.day !== utcDay(now)) return null;
  if (Date.parse(entry.resetsAt) <= now) return null;
  return entry;
}

export function windowFromEntry(entry) {
  if (!entry) return null;
  const { used, limit } = entry;
  return {
    name: "Tokens today (UTC)",
    span: 86400,
    resetsAt: entry.resetsAt,
    unit: "tokens",
    amount: used,
    limit,
    ...(limit > 0 ? { used: (used / limit) * 100 } : {}),
  };
}

// This request's token usage from a response body, without holding the
// response up: JSON bodies carry usage.total_tokens, streams carry it in
// a final chunk. Reads a clone; resolves null when the body says nothing.
export async function usageOfResponse(res) {
  try {
    const type = res.headers.get("content-type") ?? "";
    if (type.includes("application/json")) {
      const body = await res.clone().json();
      return num(body?.usage?.total_tokens);
    }
    if (type.includes("text/event-stream")) {
      // Parse line by line as the clone streams in, so a long reply is
      // never held whole in memory just to find its final usage chunk.
      let total = null;
      let buffer = "";
      const decoder = new TextDecoder();
      const scan = (line) => {
        if (!line.startsWith("data:")) return;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") return;
        try {
          const found = num(JSON.parse(payload)?.usage?.total_tokens);
          if (found !== null) total = found;
        } catch {
          /* a partial or non-JSON chunk */
        }
      };
      for await (const chunk of res.clone().body) {
        buffer += decoder.decode(chunk, { stream: true });
        let at;
        while ((at = buffer.indexOf("\n")) >= 0) {
          scan(buffer.slice(0, at));
          buffer = buffer.slice(at + 1);
        }
      }
      scan(buffer);
      return total;
    }
  } catch {
    /* an unreadable body records nothing */
  }
  return null;
}

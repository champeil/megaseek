// The MegaSeek provider, as magpie's plugin host calls it.
//
// MegaSeek (megaseek.dev) is an OpenAI-compatible relay: one chat model,
// deepseek-v4.1-flash, on a free allowance of 100M tokens per UTC day per
// account, resetting 00:00 UTC, at 10 RPM and 3 concurrent requests on the
// Free plan (public catalog, checked 2026-12-22). It needs a plugin rather
// than a plain provider block because the allowance is only ever reported
// in x-quota-* response headers: `usage` has to read a response to know it,
// and that window — plus a Retry-After that runs to the reset — is what
// lets magpie route between signed-in accounts in real time: an account
// near its daily cap goes later, a spent one sits out until 00:00 UTC, and
// each account queues at most its own 3 concurrent requests.
//
// Modelled on the 100milionseek plugin (MIT, zZ783), minus its judge model
// and live-load report — MegaSeek has neither — and with its two header
// differences handled in quota.mjs (Unix-seconds reset, used-before-request).

import { quotaWindow, planOf, nextUtcMidnight, resetInstant } from "./quota.mjs";
import { ledgerPath, readEntry, recordResponse, usageOfResponse, windowFromEntry } from "./ledger.mjs";
import { CHAT_SDK, CHAT_MODEL, configModels, accountModels, modelIDs } from "./models.mjs";

export const PROVIDER = "megaseek";
export const ORIGIN = "https://megaseek.dev";
export const BASE = "https://api.megaseek.dev/v1";

// The Free plan's concurrency, from the public catalog. A pass raises it;
// the plugin option `maxConcurrency` overrides for such an account.
export const MAX_CONCURRENCY = 3;
export const RPM = 10;

const TIMEOUT_MS = 15_000;

// The key an account was signed in with, however magpie stored it: an api
// account is {type:"api", key}, older multi-method accounts keep it per
// method, and a keyless-style account may only carry `access`.
export function keyOf(auth) {
  if (!auth || typeof auth !== "object") return "";
  const key = auth.key ?? auth.apiKey ?? auth.access ?? auth.methods?.[0]?.key ?? "";
  return typeof key === "string" ? key.trim() : "";
}

export async function MegaSeekPlugin(input, options = {}) {
  const baseURL = String(options.baseURL ?? BASE).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const reasoning = options.reasoning === true;
  const timeout = Number.isFinite(options.timeoutMs) ? options.timeoutMs : TIMEOUT_MS;
  const maxConcurrency =
    Number.isInteger(options.maxConcurrency) && options.maxConcurrency > 0
      ? options.maxConcurrency
      : MAX_CONCURRENCY;

  const template = configModels({ reasoning });

  // Usage is counted locally, never fetched: MegaSeek puts the allowance
  // in x-quota-* headers on chat responses only — GET /v1/models carries
  // none (verified with a real key) — so every response the loader sees
  // is recorded to a ledger file under magpie's config directory, and
  // usage() reads that file. The same figures then show in the web
  // service, the CLI and after a restart, with no remote read to time
  // out on a slow host. `seen` is the in-process copy, a fallback for a
  // ledger that cannot be written.
  const stateFile = ledgerPath(options);
  const seen = new Map();
  const remember = (key, headers, now, totalTokens = null) => {
    if (!key) return;
    const window = quotaWindow(headers, now);
    if (window) seen.set(key, { window, at: now });
    recordResponse(stateFile, key, headers, totalTokens, now);
  };

  // A brand-new key has no ledger entry, and /v1/models carries no quota
  // headers to seed one from — so without a first chat the usage window
  // can only say "appears after the first request". Seed it with one
  // minimal chat (max_tokens 1; MegaSeek's own prompt overhead makes it
  // a few hundred tokens of the 100M) whose response headers carry the
  // official snapshot. Runs at sign-in, and from usage() when an account
  // still has nothing counted today (a key added before this existed, or
  // a new UTC day). One attempt per account per minute at most; a
  // failure just leaves the placeholder text.
  const seeding = new Map();
  const seedUsage = (key) => {
    if (!key || options.seedUsage === false) return Promise.resolve();
    // Already counted today (a re-sign-in with the same key, or another
    // process seeded first): no probe, no tokens spent.
    if (readEntry(stateFile, key)) return Promise.resolve();
    const last = seeding.get(key);
    if (last && Date.now() - last.at < 60_000) return last.promise;
    const promise = (async () => {
      try {
        const res = await fetchImpl(`${baseURL}/chat/completions`, {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: CHAT_MODEL,
            messages: [{ role: "user", content: "hi" }],
            max_tokens: 1,
            stream: false,
          }),
          redirect: "error",
          signal: AbortSignal.timeout(timeout),
        });
        const total = await usageOfResponse(res).catch(() => null);
        remember(key, res.headers, Date.now(), total);
      } catch {
        /* unreachable: the placeholder stays, requests will say so */
      }
    })();
    seeding.set(key, { at: Date.now(), promise });
    return promise;
  };

  // The daily allowance is a hard stop until 00:00 UTC, and MegaSeek's
  // insufficient_quota 429 carries no Retry-After (the docs say so; the
  // reset rides in x-quota-reset as Unix seconds). Write one, so magpie
  // benches this account until the reset and rotates to the next, instead
  // of retrying it on a default guess.
  async function spentAllowance(res) {
    const text = await res.text().catch(() => "");
    const headers = new Headers(res.headers);
    if (!headers.get("retry-after")) {
      const until = resetInstant(headers.get("x-quota-reset")).getTime();
      headers.set("retry-after", String(Math.max(1, Math.ceil((until - Date.now()) / 1000))));
    }
    return new Response(text, { status: res.status, statusText: res.statusText, headers });
  }

  return {
    async config(cfg) {
      cfg.provider ??= {};
      // ??= so a provider the user declared in providers.json or
      // plugins.json keeps its own name, models and options.
      cfg.provider[PROVIDER] ??= {
        name: "MegaSeek",
        npm: CHAT_SDK,
        api: baseURL,
        models: template,
      };
    },

    auth: {
      provider: PROVIDER,
      icon: `${ORIGIN}/favicon.svg`,
      // Where keys are made; magpie links it beside the key field.
      keysUrl: `${ORIGIN}/dashboard`,
      // 3 requests at once per Free account; more is a 429
      // (rate_limit_error), so ask magpie to queue rather than collect
      // them. The 10 RPM cap has no plugin field; magpie's queue plus the
      // service's own Retry-After cover it.
      maxConcurrency,
      methods: [
        {
          type: "api",
          label: "MegaSeek API key",
          placeholder: "msk-…",
          prompts: [
            {
              type: "password",
              key: "key",
              message: "MegaSeek API key (from megaseek.dev/dashboard)",
              placeholder: "msk-…",
              validate: (value) => {
                if (typeof value !== "string" || !value.trim()) return "An API key is required.";
                if (/[\r\n]/.test(value)) return "The key must not contain line breaks.";
                return undefined;
              },
            },
          ],
          // Checked before it is stored, so a typo fails at sign-in instead
          // of as a 401 in the middle of a chat. A network failure is not
          // the key's fault and must not refuse it. No prefix is enforced:
          // the docs say keys start with msk-, the homepage shows ms-live-.
          async authorize(inputs) {
            const given =
              typeof inputs === "string" ? inputs : (inputs?.key ?? inputs?.apiKey ?? inputs?.token ?? "");
            const key = typeof given === "string" ? given.trim() : "";
            if (!key) return { type: "failed", error: "An API key is required." };
            try {
              const res = await fetchImpl(`${baseURL}/models`, {
                headers: { authorization: `Bearer ${key}`, accept: "application/json" },
                redirect: "error",
                signal: AbortSignal.timeout(timeout),
              });
              if (res.status === 401 || res.status === 403) {
                const text = await res.text().catch(() => "");
                let message = "";
                try {
                  message = JSON.parse(text)?.error?.message ?? "";
                } catch {
                  /* not JSON: the status is the whole answer */
                }
                return {
                  type: "failed",
                  error: message || `The key was refused (HTTP ${res.status}). Check it on megaseek.dev/dashboard.`,
                };
              }
              remember(key, res.headers, Date.now());
              try {
                await res.body?.cancel?.();
              } catch {
                /* already gone */
              }
              // Seed the usage window now, so the account shows real
              // figures as soon as it is saved instead of waiting for
              // its first routed request.
              await seedUsage(key);
            } catch {
              // Unreachable right now: keep the key, let requests say so.
            }
            // A success carrying `key` is what magpie saves as the
            // account's API key in plugin-auth.json (mode 600): the
            // entered key persists across restarts, and loader/usage
            // read it back through getAuth instead of asking again.
            return { type: "success", key, metadata: {} };
          },
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth();
        const apiKey = keyOf(auth);
        if (!apiKey) return {};

        return {
          baseURL,
          apiKey,
          async fetch(input, init) {
            const request = new Request(input, init);
            const url = new URL(request.url);
            // Rebuild on our own origin: a model-metadata URL from
            // somewhere else must not carry the key off to it.
            const path = url.pathname.startsWith("/v1/") ? url.pathname.slice(3) : url.pathname;
            const target = `${baseURL}${path}${url.search}`;

            const headers = new Headers(request.headers);
            for (const name of ["host", "authorization", "content-length", "connection", "accept-encoding"]) {
              headers.delete(name);
            }
            headers.set("authorization", `Bearer ${apiKey}`);
            if (!headers.get("accept")) headers.set("accept", "application/json");
            if (!headers.get("content-type") && request.method !== "GET" && request.method !== "HEAD") {
              headers.set("content-type", "application/json");
            }

            let body = init?.body;
            if (body === undefined || body === null) {
              body = request.body ? await request.text() : undefined;
            }

            const res = await fetchImpl(target, {
              method: request.method,
              headers,
              body,
              signal: init?.signal ?? request.signal,
              redirect: "error",
            });
            // Every response refreshes this account's window, so usage and
            // routing track spend in real time, not on a poll.
            remember(apiKey, res.headers, Date.now());
            // This request's own usage completes the header snapshot
            // (which lags it) and is the whole count when a response
            // carries no quota headers. Read from a clone in the
            // background so the reply itself is never held up.
            if (res.ok) usageOfResponse(res)
              .then((total) => {
                if (total !== null) remember(apiKey, res.headers, Date.now(), total);
              })
              .catch(() => {});

            if (res.status === 429) {
              // Two 429s share the status: insufficient_quota is the day
              // spent (bench until reset); rate_limit_error is RPM /
              // concurrency and already carries a short Retry-After, which
              // must pass through untouched or a working account would be
              // benched for the rest of the day.
              const copy = res.clone();
              let spent = false;
              try {
                const error = (await copy.json())?.error;
                spent = error?.type === "insufficient_quota" || error?.code === "insufficient_quota";
              } catch {
                /* not JSON: no reason to rewrite it */
              }
              if (spent) return spentAllowance(res);
            }

            return res;
          },
        };
      },

      // Local figures only: the ledger the loader keeps, then this
      // process's own last snapshot. No remote read — /v1/models carries
      // no quota headers to read, and a fetch here only adds a deadline
      // for a slow host to miss.
      async usage(getAuth) {
        const auth = await getAuth?.();
        const apiKey = keyOf(auth);
        if (!apiKey) return {};

        let window = windowFromEntry(readEntry(stateFile, apiKey));
        if (!window) {
          const cached = seen.get(apiKey)?.window ?? null;
          if (cached && Date.parse(cached.resetsAt) > Date.now()) window = cached;
        }
        if (!window) {
          // Nothing counted today yet: seed from one minimal chat so a
          // freshly added key shows its real figures right away.
          await seedUsage(apiKey);
          window = windowFromEntry(readEntry(stateFile, apiKey));
          if (!window) {
            const cached = seen.get(apiKey)?.window ?? null;
            if (cached && Date.parse(cached.resetsAt) > Date.now()) window = cached;
          }
        }

        const windows = [];
        if (window) {
          windows.push({ ...window });
        } else {
          // Nothing counted yet today: shown, never routed on (no
          // `used`, no counts) — a made-up 0% would attract work to an
          // account that may already be spent elsewhere.
          windows.push({
            name: "Tokens today (UTC)",
            span: 86400,
            resetsAt: nextUtcMidnight().toISOString(),
            unit: "tokens",
            display:
              "100M tokens a day, resetting 00:00 UTC. Spend is counted locally; figures appear once MegaSeek answers a first request for this account.",
          });
        }
        return {
          plan: window ? planOf(window) : "Free",
          windows,
          // A star button on the usage card, opening the repository.
          // Discover's own card is magpie's; this is the button a plugin
          // author can add.
          actions: input?.magpie?.cardActions
            ? [{ id: "star", label: "★ Star on GitHub", labels: { zh: "★ 在 GitHub 点 Star" } }]
            : undefined,
        };
      },

      async action(getAuth, provider, { id } = {}) {
        if (id === "star") return { url: "https://github.com/champeil/megaseek" };
        return {};
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        if (!auth) return provider.models;
        const apiKey = keyOf(auth);
        if (!apiKey) return provider.models;
        try {
          const res = await fetchImpl(`${baseURL}/models`, {
            headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
            redirect: "error",
            signal: AbortSignal.timeout(timeout),
          });
          remember(apiKey, res.headers, Date.now());
          if (!res.ok) return provider.models;
          const ids = modelIDs(await res.json());
          const models = accountModels(ids, template, {
            baseURL,
            providerID: PROVIDER,
            fallback: template[CHAT_MODEL],
          });
          return models ?? provider.models;
        } catch {
          // Keep the models magpie already has rather than lose the list
          // over one failed read.
          return provider.models;
        }
      },
    },
  };
}

export const _internal = {
  PROVIDER,
  ORIGIN,
  BASE,
  CHAT_MODEL,
  MAX_CONCURRENCY,
  RPM,
  keyOf,
  quotaWindow,
  planOf,
  resetInstant,
  configModels,
  accountModels,
  modelIDs,
};

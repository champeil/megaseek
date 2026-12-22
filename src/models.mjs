// The model MegaSeek serves, and how it reads on magpie's side.
//
// The public catalog (GET https://megaseek.dev/api/customer/catalog, checked
// 2026-12-22) lists exactly one model, deepseek-v4.1-flash, on a 200K
// context; passes and prepaid credits exist in the docs but are switched off
// in the catalog, so no second (long-context / credit) model is declared
// until the service actually offers one. A model the account listing names
// that this table does not know still gets the chat model's shape, so a
// model added upstream works before the next plugin release.
//
// Two shapes are needed. `config` takes the small table (name, limit,
// tool_call…); `provider.models` takes full OpenCode Model objects (api,
// capabilities, cost). `configModels` builds the first, `fullModel` expands
// an entry of the first into the second, so both hooks describe it alike.

export const CHAT_SDK = "@ai-sdk/openai-compatible";
export const CHAT_MODEL = "deepseek-v4.1-flash";

// 200K context is the catalog's free_context_tokens. MegaSeek publishes no
// output cap; 64K matches the same model's cap on the sister relay, and
// magpie only uses it as a ceiling descriptor, not a request value.
const CHAT_CONTEXT = 200_000;
const CHAT_OUTPUT = 65_536;

// A modality list as the capability map OpenCode reads ({text: true, …}).
export function flagMap(list, fallback = ["text"]) {
  const out = {};
  for (const m of Array.isArray(list) ? list : []) {
    if (typeof m === "string" && m) out[m] = true;
  }
  if (Object.keys(out).length) return out;
  for (const m of fallback) out[m] = true;
  return out;
}

// The `config` hook's model table: the smaller shape OpenCode and magpie
// take there (name, limit, tool_call, cost…), not a full Model object.
export function configModels({ reasoning = false } = {}) {
  return {
    [CHAT_MODEL]: {
      name: "DeepSeek V4.1 Flash (free)",
      limit: { context: CHAT_CONTEXT, output: CHAT_OUTPUT },
      // Thinking stays off unless the plugin option turns it on: the docs
      // list no reasoning parameters, and a chat that fails is worse than
      // one without a visible reasoning pane.
      reasoning,
      tool_call: true,
      attachment: false,
      modalities: { input: ["text"], output: ["text"] },
      // Charged in tokens against the daily allowance, never in money. No
      // `free` flag: magpie reads that as "does not spend the plan's
      // quota", and this model spends every token it answers.
      cost: { input: 0, output: 0 },
    },
  };
}

// An entry of the config table as the full Model the `provider.models` hook
// returns. `id` is what the agent writes after the provider id; `api.id` is
// what goes in the request body, and stays the service's own id.
export function fullModel(providerID, id, small, baseURL, npm = CHAT_SDK) {
  const known = small ?? {};
  const modalities = known.modalities ?? {};
  const limit = known.limit ?? {};
  return {
    id,
    providerID,
    name: known.name ?? id,
    api: { id: known.id ?? id, url: baseURL, npm },
    limit: {
      context: Number.isFinite(limit.context) ? limit.context : CHAT_CONTEXT,
      output: Number.isFinite(limit.output) ? limit.output : CHAT_OUTPUT,
    },
    capabilities: {
      temperature: true,
      reasoning: known.reasoning === true,
      toolcall: known.tool_call !== false,
      attachment: known.attachment === true,
      input: flagMap(modalities.input),
      output: flagMap(modalities.output),
      interleaved: false,
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    variants: {},
    release_date: "",
    status: "active",
  };
}

// A whole config table as full Models, for the fallback list.
export function fullModels(template, { baseURL, npm = CHAT_SDK, providerID } = {}) {
  const out = {};
  for (const [id, small] of Object.entries(template ?? {})) {
    out[id] = fullModel(providerID, id, small, baseURL, npm);
  }
  return out;
}

// The ids in a GET /v1/models answer, in the order the API gave them.
export function modelIDs(listing) {
  const rows = Array.isArray(listing)
    ? listing
    : Array.isArray(listing?.data)
      ? listing.data
      : Array.isArray(listing?.models)
        ? listing.models
        : [];
  const ids = [];
  for (const row of rows) {
    const id = typeof row === "string" ? row : row?.id;
    if (typeof id === "string" && id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

// The account's own model list, for the `provider.models` hook. A listed id
// the plugin knows gets its own description; one it does not know borrows
// `fallback`'s shape instead of vanishing, since the service only lists
// models it serves.
export function accountModels(ids, template, { baseURL, npm = CHAT_SDK, providerID, fallback } = {}) {
  const out = {};
  const spare = fallback ?? template?.[CHAT_MODEL];
  let described = 0;
  for (const id of ids ?? []) {
    const small = template?.[id] ?? spare;
    if (!small) continue;
    out[id] = fullModel(providerID, id, small, baseURL, npm);
    described += 1;
  }
  if (!described) return fullModels(template, { baseURL, npm, providerID });
  return out;
}

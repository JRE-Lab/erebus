// ============================================================================
// Multi-provider reasoning client. Anthropic (Claude) + OpenAI (GPT), with
// automatic fallback. LLM_PROVIDER = auto | anthropic | openai.
//  - auto (default): try Claude; on credit/auth/quota error fall back to OpenAI.
//  - anthropic / openai: force one provider.
// Tiers map per provider: deep = Opus / gpt-4o; fast = Sonnet / gpt-4o-mini.
// Every call logs spend to exploration_jobs. Offline only if NO provider key.
// ============================================================================
import Anthropic from "@anthropic-ai/sdk";
import { db, explorationJobs, isPaused, withinDailyBudget } from "@erebus/db";

const PROVIDER = (process.env.LLM_PROVIDER || "auto").toLowerCase();
const OPUS = process.env.OPUS_MODEL || "claude-opus-4-8";
const SONNET = process.env.SONNET_MODEL || "claude-sonnet-4-6";
const OAI_DEEP = process.env.OPENAI_DEEP_MODEL || "gpt-4o";
const OAI_FAST = process.env.OPENAI_FAST_MODEL || "gpt-4o-mini";

// USD per million tokens (input, output). Keep in sync with Anthropic pricing —
// this ledger feeds the budget governors, so wrong entries skew the caps.
const PRICING: Record<string, { in: number; out: number }> = {
  "claude-fable-5": { in: 10, out: 50 },
  "claude-opus-4-8": { in: 5, out: 25 },
  "claude-sonnet-5": { in: 3, out: 15 },
  "claude-sonnet-4-6": { in: 3, out: 15 },
  "claude-haiku-4-5": { in: 1, out: 5 },
  "gpt-4o": { in: 2.5, out: 10 },
  "gpt-4o-mini": { in: 0.15, out: 0.6 },
};

function anthropicKey() { return process.env.ANTHROPIC_API_KEY || ""; }
function openaiKey() { return process.env.OPENAI_API_KEY || ""; }
export function hasAnthropic() { return Boolean(anthropicKey()); }
export function hasOpenAI() { return Boolean(openaiKey()); }
export function llmLive() { return hasAnthropic() || hasOpenAI(); }

let _anth: Anthropic | null = null;
function anth(): Anthropic {
  if (!_anth) _anth = new Anthropic({ apiKey: anthropicKey() });
  return _anth;
}

function cost(model: string, i: number, o: number): number {
  // The API may return dated full IDs (e.g. claude-haiku-4-5-20251001) —
  // fall back to a prefix match before the conservative default.
  const p =
    PRICING[model] ??
    Object.entries(PRICING).find(([k]) => model.startsWith(k))?.[1] ??
    { in: 5, out: 15 };
  return (p.in * i + p.out * o) / 1_000_000;
}

async function logSpend(type: string, model: string, i: number, o: number, c: number, targetNode?: string) {
  try {
    await db.insert(explorationJobs).values({
      type, targetNode: targetNode ?? null, status: "done",
      inputTokens: i, outputTokens: o, costUsd: c, finishedAt: new Date(),
    });
  } catch { /* non-fatal */ }
}

async function retry<T>(fn: () => Promise<T>, tries = 2): Promise<T> {
  let last: unknown;
  for (let n = 0; n <= tries; n++) {
    try { return await fn(); }
    catch (e) {
      last = e;
      const s = (e as { status?: number }).status;
      if (s === 429 || (s && s >= 500)) { await new Promise((r) => setTimeout(r, 2 ** n * 800)); continue; }
      throw e;
    }
  }
  throw last;
}

interface Raw { content: string; input: number; output: number; model: string; }

async function callAnthropic(model: string, system: string | undefined, prompt: string, maxTokens: number): Promise<Raw> {
  // Fable 5: thinking is always on (never send a thinking param), and safety
  // classifiers can decline with stop_reason "refusal" (HTTP 200, empty
  // content). Opt into the server-side fallback so a decline is transparently
  // re-served by Opus 4.8 inside the same call (beta: server-side-fallback).
  const fable = model.startsWith("claude-fable") || model.startsWith("claude-mythos");
  const res = await retry(() =>
    fable
      ? (anth().beta.messages.create as unknown as (p: object) => Promise<Anthropic.Message>)({
          model,
          max_tokens: maxTokens,
          system,
          betas: ["server-side-fallback-2026-06-01"],
          fallbacks: [{ model: "claude-opus-4-8" }],
          messages: [{ role: "user", content: prompt }],
        })
      : anth().messages.create({ model, max_tokens: maxTokens, system, messages: [{ role: "user", content: prompt }] })
  );
  // Filtering to text blocks also skips Fable's always-on thinking blocks.
  const content = res.content.filter((b) => b.type === "text").map((b) => (b as { type: "text"; text: string }).text).join("\n");
  // Whole-chain refusal (or empty decline): throw so the provider chain falls
  // through to OpenAI instead of silently returning an empty result. Attach the
  // usage so call() can ledger any mid-stream spend that WAS billed (deep-review
  // finding: refusal spend vanished from the ledger, then the fallback re-spent).
  if (!content && (res as { stop_reason?: string }).stop_reason === "refusal") {
    const err = new Error(`anthropic refusal (${model})`) as Error & { usage?: { input: number; output: number }; servedModel?: string };
    err.usage = { input: res.usage.input_tokens, output: res.usage.output_tokens };
    err.servedModel = (res as { model?: string }).model || model;
    throw err;
  }
  const served = (res as { model?: string }).model || model;
  return { content, input: res.usage.input_tokens, output: res.usage.output_tokens, model: served };
}

async function callOpenAI(model: string, system: string | undefined, prompt: string, maxTokens: number): Promise<Raw> {
  const messages = [] as Array<{ role: string; content: string }>;
  if (system) messages.push({ role: "system", content: system });
  messages.push({ role: "user", content: prompt });
  const res = await retry(async () => {
    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${openaiKey()}` },
      // temperature 0 + a fixed seed. Without these the API default is 1.0, so
      // the resolution judge — which produces ~98% of the system's ground truth
      // — was non-deterministic, and its self-inconsistency was unmeasurable.
      // You cannot establish that a prompt change altered a verdict if
      // re-running the SAME prompt also alters it.
      body: JSON.stringify({ model, max_tokens: maxTokens, messages, temperature: 0, seed: 7 }),
    });
    if (!r.ok) { const err = new Error(`openai ${r.status}: ${await r.text()}`); (err as { status?: number }).status = r.status; throw err; }
    return r.json() as Promise<{ choices: Array<{ message: { content: string } }>; usage: { prompt_tokens: number; completion_tokens: number } }>;
  });
  return { content: res.choices[0]?.message.content ?? "", input: res.usage?.prompt_tokens ?? 0, output: res.usage?.completion_tokens ?? 0, model };
}

export interface CallOpts {
  tier?: "opus" | "sonnet";
  system?: string;
  maxTokens?: number;
  agent?: string;
  targetNode?: string;
}

export interface LLMResult {
  content: string; cost: number; model: string; offline: boolean;
  usage: { input: number; output: number };
}

function providerOrder(): Array<"anthropic" | "openai"> {
  if (PROVIDER === "anthropic") return hasAnthropic() ? ["anthropic"] : [];
  if (PROVIDER === "openai") return hasOpenAI() ? ["openai"] : [];
  // auto
  const order: Array<"anthropic" | "openai"> = [];
  if (hasAnthropic()) order.push("anthropic");
  if (hasOpenAI()) order.push("openai");
  return order;
}

export async function call(prompt: string, opts: CallOpts = {}): Promise<LLMResult> {
  // Global pause kill-switch — no spend while paused.
  if (await isPaused()) {
    return { content: "", cost: 0, model: "paused", offline: true, usage: { input: 0, output: 0 } };
  }
  // Shared daily budget — enforced HERE so every paid path (worker ticks, web
  // endpoints, matching, market, content scripts) hits one governor. Fail-closed
  // semantics live in @erebus/db/budget. Over budget degrades exactly like
  // paused: callers receive their offline fallback, no spend occurs.
  if (!(await withinDailyBudget())) {
    return { content: "", cost: 0, model: "budget", offline: true, usage: { input: 0, output: 0 } };
  }
  const order = providerOrder();
  if (order.length === 0) {
    return { content: "", cost: 0, model: "none", offline: true, usage: { input: 0, output: 0 } };
  }
  let lastErr: unknown;
  for (let i = 0; i < order.length; i++) {
    const provider = order[i]!;
    const model = provider === "anthropic" ? (opts.tier === "sonnet" ? SONNET : OPUS) : opts.tier === "sonnet" ? OAI_FAST : OAI_DEEP;
    try {
      const raw = provider === "anthropic"
        ? await callAnthropic(model, opts.system, prompt, opts.maxTokens || 4096)
        : await callOpenAI(model, opts.system, prompt, opts.maxTokens || 4096);
      const c = cost(raw.model, raw.input, raw.output);
      await logSpend(opts.agent || "agent", raw.model, raw.input, raw.output, c, opts.targetNode);
      return { content: raw.content, cost: c, model: raw.model, offline: false, usage: { input: raw.input, output: raw.output } };
    } catch (e) {
      lastErr = e;
      // A refusal after partial output WAS billed — ledger it before moving on.
      const errUsage = (e as { usage?: { input: number; output: number }; servedModel?: string }).usage;
      if (errUsage && (errUsage.input > 0 || errUsage.output > 0)) {
        const m = (e as { servedModel?: string }).servedModel || model;
        await logSpend(opts.agent || "agent", m, errUsage.input, errUsage.output, cost(m, errUsage.input, errUsage.output), opts.targetNode);
      }
      // In auto mode (another provider remains), ANY Anthropic failure after
      // retries — no credit, auth, rate, outage — falls through to OpenAI.
      if (i < order.length - 1) {
        console.warn(`[llm] ${provider} failed (${(e as Error).message?.slice(0, 100)}); falling back to ${order[i + 1]}`);
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

// `parsed` tells callers whether `data` is REAL model output (true) or the
// fallback (false, via offline/pause/budget/parse failure). Anything that
// PERSISTS a result must check it — the deep review found fallback verdicts
// being stored as real evidence, permanently poisoning the corroboration engine.
export async function callJSON<T>(
  prompt: string,
  fallback: T,
  opts: CallOpts = {}
): Promise<{ data: T; cost: number; offline: boolean; parsed: boolean; model: string }> {
  const system = (opts.system ? opts.system + "\n\n" : "") + "Respond with ONLY valid JSON — no prose, no markdown fences.";
  let r: LLMResult;
  try {
    r = await call(prompt, { ...opts, system });
  } catch {
    return { data: fallback, cost: 0, offline: true, parsed: false, model: "offline" };
  }
  if (r.offline || !r.content) {
    // note: an empty response can still have been billed (r.cost carries it)
    return { data: fallback, cost: r.cost ?? 0, offline: true, parsed: false, model: r.model };
  }
  try {
    const cleaned = r.content.replace(/```json\n?/g, "").replace(/```\n?/g, "").trim();
    return { data: JSON.parse(cleaned) as T, cost: r.cost, offline: false, parsed: true, model: r.model };
  } catch {
    console.warn(`[llm] JSON parse failure (${opts.agent || "agent"}): ${r.content.slice(0, 200)}`);
    return { data: fallback, cost: r.cost, offline: false, parsed: false, model: r.model };
  }
}

// Ledger non-LLM paid work (image gen, TTS) so the budget governor sees it.
export async function recordSpend(type: string, model: string, costUsd: number): Promise<void> {
  await logSpend(type, model, 0, 0, costUsd);
}

export { OPUS, SONNET };

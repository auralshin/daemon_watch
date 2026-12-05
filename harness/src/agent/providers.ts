// Thin drivers, one per API. Each keeps its own native history and turns one model reply into
// text plus tool calls; the shared loop in run.ts owns every safety rule.
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import type { Family, FamilySettings } from "./prompts.ts";

export type ProviderId = "anthropic" | "openai" | "oss";
export type Provider = { id: ProviderId; label: string; enabled: boolean; models: string[] };

const env = process.env;
const list = (v: string | undefined, d = "") => (v ?? d).split(",").map((s) => s.trim()).filter(Boolean);

export function providers(): { providers: Provider[]; allowCustomModels: boolean } {
  return {
    allowCustomModels: env.ALLOW_CUSTOM_MODELS === "true",
    providers: [
      { id: "anthropic", label: "Anthropic", enabled: !!(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN), models: list(env.ANTHROPIC_MODELS, "claude-opus-5-5,claude-sonnet-5-5,claude-haiku-5-5") },
      { id: "openai", label: "OpenAI", enabled: !!env.OPENAI_API_KEY, models: list(env.OPENAI_MODELS, "gpt-6.2-astra,gpt-6.2-sol") },
      { id: "oss", label: env.OSS_LABEL ?? "Open source (OpenAI-compatible)", enabled: !!env.OSS_BASE_URL, models: list(env.OSS_MODELS) },
    ],
  };
}

export function checkModel(provider: ProviderId, model: string): string | undefined {
  const { providers: all, allowCustomModels } = providers();
  const p = all.find((x) => x.id === provider);
  if (!p) return `unknown provider ${provider}`;
  if (!p.enabled) return `${p.label} is not configured on this server`;
  if (!model) return "model is required";
  if (!allowCustomModels && !p.models.includes(model)) return `model ${model} is not enabled for ${p.label}`;
}

export type ToolDef = { name: string; description: string; parameters: Record<string, unknown> };
export type ToolCall = { id: string; name: string; input: unknown; badJson?: true };
export type ToolOutcome = { id: string; output: string; isError: boolean };
export type Turn = { text: string; calls: ToolCall[]; refusal?: string };
export type ToolChoice = "auto" | "required" | "none";
/** notice: a harness message, already wrapped in the run marker, sent as user text after any results. */
export type TurnOptions = { toolChoice: ToolChoice; notice?: string; signal?: AbortSignal };
export type SessionInit = { model: string; family: Family; settings: FamilySettings; system: string; firstUser: string; tools: ToolDef[] };
export interface ModelSession {
  turn(results: ToolOutcome[], o: TurnOptions): Promise<Turn>;
}
export type SessionFactory = (init: SessionInit) => ModelSession;
/** Keys from auth.json or a CLI flag; unset fields fall back to the environment. Never logged or sent to a model. */
export type Credentials = { apiKey?: string; baseURL?: string };

export function openSession(provider: ProviderId, init: SessionInit, creds: Credentials = {}): ModelSession {
  if (provider === "anthropic") return anthropicSession(init, creds);
  if (provider === "openai") return openaiSession(init, creds);
  return ossSession(init, creds);
}

// SDK defaults are 10 min x 3 attempts per call; the run deadline in run.ts caps the whole run.
const LIMITS = { timeout: 120_000, maxRetries: 1 };

function parseArgs(id: string, name: string, args: string): ToolCall {
  try {
    return { id, name, input: JSON.parse(args || "{}") };
  } catch {
    return { id, name, input: null, badJson: true };
  }
}

// ---------- Anthropic Messages API ----------
// Server-side refusal fallback is accepted only on these models; Haiku returns a 400 for a fallback list.
const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-sonnet-5-5", "claude-opus-5", "claude-fable-5-1", "claude-fable-5-2"]);

export function anthropicUserBlocks(results: ToolOutcome[], notice?: string): Anthropic.Beta.BetaContentBlockParam[] {
  return [
    ...results.map((r): Anthropic.Beta.BetaToolResultBlockParam => ({ type: "tool_result", tool_use_id: r.id, content: r.output, ...(r.isError ? { is_error: true } : {}) })),
    ...(notice ? [{ type: "text" as const, text: notice }] : []),
  ];
}

export function parseAnthropic(res: Anthropic.Beta.BetaMessage): Turn {
  if (res.stop_reason === "refusal") return { text: "", calls: [], refusal: res.stop_details?.explanation ?? "refusal" };
  const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
  const calls = res.content.flatMap((b) => (b.type === "tool_use" ? [{ id: b.id, name: b.name, input: b.input }] : []));
  return { text, calls };
}

function anthropicSession(init: SessionInit, creds: Credentials): ModelSession {
  const client = new Anthropic({ ...LIMITS, ...(creds.apiKey ? { apiKey: creds.apiKey } : {}), ...(creds.baseURL ? { baseURL: creds.baseURL } : {}) });
  const tools: Anthropic.Beta.BetaTool[] = init.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters as Anthropic.Beta.BetaTool.InputSchema, strict: true }));
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: init.firstUser }];
  return {
    async turn(results, o) {
      const blocks = anthropicUserBlocks(results, o.notice);
      if (blocks.length) messages.push({ role: "user", content: blocks });
      const res = await client.beta.messages.create({
        model: init.model,
        max_tokens: init.settings.maxTokens,
        system: init.system,
        tools,
        messages,
        thinking: { type: "adaptive" },
        output_config: { effort: init.settings.effort },
        // any/tool return a 400 on current Claude models; code checks that a call was made instead.
        tool_choice: o.toolChoice === "none" ? { type: "none" } : { type: "auto", disable_parallel_tool_use: !init.settings.parallelTools },
        ...(FALLBACK_MODELS.has(init.model) ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
      }, { signal: o.signal });
      messages.push({ role: "assistant", content: res.content });
      return parseAnthropic(res);
    },
  };
}

// ---------- OpenAI Responses API (GPT-5.5+ / 6.x need it for tool calls) ----------
type ReplayItem = OpenAI.Responses.ResponseOutputMessage | OpenAI.Responses.ResponseFunctionToolCall | OpenAI.Responses.ResponseReasoningItem;

export function parseResponses(res: OpenAI.Responses.Response): Turn {
  const refusal = res.output.flatMap((i) => (i.type === "message" ? i.content.flatMap((c) => (c.type === "refusal" ? [c.refusal] : [])) : [])).join(" ");
  if (refusal) return { text: "", calls: [], refusal };
  const calls = res.output.flatMap((i) => (i.type === "function_call" ? [parseArgs(i.call_id, i.name, i.arguments)] : []));
  return { text: res.output_text ?? "", calls };
}

function openaiSession(init: SessionInit, creds: Credentials): ModelSession {
  const client = new OpenAI({ apiKey: creds.apiKey ?? env.OPENAI_API_KEY, baseURL: creds.baseURL ?? env.OPENAI_BASE_URL, ...LIMITS });
  const tools: OpenAI.Responses.FunctionTool[] = init.tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.parameters, strict: true }));
  // Stable instructions go first as a developer item: GPT-6.2 appends top-level `instructions` after the input.
  const input: OpenAI.Responses.ResponseInputItem[] = [
    { role: "developer", content: init.system },
    { role: "user", content: init.firstUser },
  ];
  return {
    async turn(results, o) {
      for (const r of results) input.push({ type: "function_call_output", call_id: r.id, output: r.output });
      if (o.notice) input.push({ role: "user", content: o.notice });
      const res = await client.responses.create({
        model: init.model,
        input,
        tools,
        tool_choice: o.toolChoice === "none" ? "none" : "auto",
        parallel_tool_calls: init.settings.parallelTools,
        reasoning: { effort: init.settings.effort },
        max_output_tokens: init.settings.maxTokens,
        // Stateless: reasoning comes back encrypted and is replayed in order with the tool outputs.
        store: false,
        include: ["reasoning.encrypted_content"],
      }, { signal: o.signal });
      for (const item of res.output) if (item.type === "message" || item.type === "function_call" || item.type === "reasoning") input.push(item satisfies ReplayItem);
      return parseResponses(res);
    },
  };
}

// ---------- open models over Chat Completions (vLLM, Ollama, OpenRouter, Together) ----------
function ossSession(init: SessionInit, creds: Credentials): ModelSession {
  const baseURL = creds.baseURL ?? env.OSS_BASE_URL;
  const client = new OpenAI({ apiKey: creds.apiKey ?? env.OSS_API_KEY ?? "not-needed", baseURL, ...LIMITS });
  const tools: OpenAI.Chat.Completions.ChatCompletionTool[] = init.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: "system", content: init.system },
    { role: "user", content: init.firstUser },
  ];
  const s = init.settings;
  // OpenRouter: route only to providers that honour tools and tool_choice.
  const routing = baseURL?.includes("openrouter.ai") ? { provider: { require_parameters: true } } : {};
  return {
    async turn(results, o) {
      for (const r of results) messages.push({ role: "tool", tool_call_id: r.id, content: r.output });
      if (o.notice) messages.push({ role: "user", content: o.notice });
      const body: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming = {
        model: init.model,
        messages,
        tools,
        tool_choice: o.toolChoice,
        parallel_tool_calls: s.parallelTools,
        max_tokens: s.maxTokens,
        ...(s.temperature === undefined ? {} : { temperature: s.temperature }),
        ...(/gpt-oss/i.test(init.model) ? { reasoning_effort: s.effort } : {}),
        ...routing,
      };
      const res = await client.chat.completions.create(body, { signal: o.signal });
      const msg = res.choices[0]?.message;
      if (!msg) return { text: "", calls: [] };
      // The whole message goes back, so DeepSeek's reasoning_content survives (it 400s without it).
      messages.push(msg);
      const calls = (msg.tool_calls ?? []).flatMap((c) => (c.type === "function" ? [parseArgs(c.id, c.function.name, c.function.arguments)] : []));
      return { text: msg.content ?? "", calls };
    },
  };
}

// ---------- tool calls written as text ----------
const CALL_MARKUP = /\[TOOL_CALLS\]|to=functions\.|<\|(?:channel|call|python_tag|tool_call)\|>|<tool_call>|<function[=>]/;

/** A reply that writes a tool call as text would otherwise end the run as if it were the answer. */
export function looksLikeToolCall(text: string, toolNames: readonly string[]): boolean {
  const t = text.slice(0, 20_000);
  if (CALL_MARKUP.test(t)) return true;
  const names = toolNames.map((n) => n.replace(/[^a-z0-9_]/gi, "")).join("|");
  const json = new RegExp(`"(?:name|function|tool|tool_name)"\\s*:\\s*"(?:functions\\.)?(?:${names})"`);
  const call = new RegExp(`\\b(?:${names})\\s*\\(\\s*(?:\\)|\\{|[a-z_]+\\s*=)`, "i");
  return json.test(t) || call.test(t);
}

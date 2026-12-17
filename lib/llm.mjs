import { execFileSync } from "node:child_process";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";

// Same source SD's inject-env.sh reads locally; kept in memory, never written to disk.
let secrets;
function secret(name) {
  if (process.env[name]) return process.env[name];
  if (!secrets) {
    const raw = execFileSync(
      "aws",
      ["secretsmanager", "get-secret-value", "--secret-id", "dev_root/doppler",
        "--region", "us-west-2", "--query", "SecretString", "--output", "text"],
      { env: { ...process.env, AWS_PROFILE: process.env.LAB_AWS_PROFILE || "usSearchDev" }, encoding: "utf8" },
    );
    secrets = JSON.parse(raw);
  }
  if (!secrets[name]) throw new Error(`${name} is not in dev_root/doppler`);
  return secrets[name];
}

// USD per 1M tokens [input, output]; Anthropic list prices. Unknown models report no cost.
const PRICES = {
  "claude-fable-5-1": [10, 50],
  "claude-opus-5-5": [4, 20],
  "claude-sonnet-5-5": [2, 10],
  "claude-haiku-5-5": [0.1, 0.5],
};

export const MODELS = [
  "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-1",
  "openai:gpt-5", "openai:gpt-5-mini",
  "openai:gpt-image-1",
];

// OpenAI image models: the conversation becomes the prompt and the answer is an <img> the output pane renders.
const isImageModel = (model) => /^(gpt-image|dall-e)/.test(model);

export function parseModel(spec) {
  if (spec.startsWith("openai:")) return ["openai", spec.slice(7)];
  if (spec.startsWith("anthropic:")) return ["anthropic", spec.slice(10)];
  return ["anthropic", spec];
}

let anthropic, openai;

// Leading system messages become the top-level system prompt; later ones stay in place as
// mid-conversation system messages. Adjacent user/assistant messages merge into one turn.
function toAnthropic(messages) {
  let i = 0;
  const system = [];
  while (i < messages.length && messages[i].role === "system") system.push({ type: "text", text: messages[i++].content });
  const turns = [];
  for (const m of messages.slice(i)) {
    const last = turns.at(-1);
    if (m.role === "system") turns.push({ role: "system", content: m.content });
    else if (last && last.role === m.role) last.content.push({ type: "text", text: m.content });
    else turns.push({ role: m.role, content: [{ type: "text", text: m.content }] });
  }
  return { system, turns };
}

/** One request. `messages` is an ordered [{role: system|user|assistant, content}]; `json` is a JSON schema for structured output. */
/** `onDelta({ text, thinking })` receives the accumulated text and thinking as they stream in. */
export async function callModel(spec, { messages, maxTokens = 16000, effort, json, thinking, onDelta }) {
  const [provider, model] = parseModel(spec);
  messages = messages.filter((m) => m.content?.trim());
  if (!messages.some((m) => m.role === "user")) throw new Error("Add at least one user message");
  const t0 = Date.now();
  let out;
  const live = { text: "", thinking: "" };
  const push = (k, d) => { if (!d) return; live[k] += d; onDelta?.(live); };
  if (provider === "anthropic") {
    anthropic ??= new Anthropic({ apiKey: secret("ANTHROPIC_API_KEY") });
    const outputConfig = { ...(effort ? { effort } : {}), ...(json ? { format: { type: "json_schema", schema: json } } : {}) };
    const { system, turns } = toAnthropic(messages);
    const params = {
      model,
      max_tokens: maxTokens,
      messages: turns,
      ...(system.length ? { system } : {}),
      ...(Object.keys(outputConfig).length ? { output_config: outputConfig } : {}),
      // Thinking runs (and is billed) either way; "summarized" just returns a readable summary of it.
      ...(thinking ? { thinking: { type: "adaptive", display: "summarized" } } : {}),
    };
    // Server-side fallback reroutes safety-classifier refusals on the 5.x models.
    const stream = /^claude-(opus-5|sonnet-5-5|fable-5)/.test(model)
      ? anthropic.beta.messages.stream({ ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" })
      : anthropic.messages.stream(params);
    stream.on("text", (d) => push("text", d));
    stream.on("thinking", (d) => push("thinking", d));
    const res = await stream.finalMessage();
    out = {
      text: res.content.filter((b) => b.type === "text").map((b) => b.text).join(""),
      thinking: res.content.filter((b) => b.type === "thinking" && b.thinking).map((b) => b.thinking).join("\n\n") || null,
      stopReason: res.stop_reason,
      model: res.model,
      tokensIn: res.usage.input_tokens,
      tokensOut: res.usage.output_tokens,
    };
  } else if (isImageModel(model)) {
    if (json) throw new Error(`${model} makes images; it can't be a judge`);
    openai ??= new OpenAI({ apiKey: secret("OPENAI_API_KEY") });
    // Image endpoints take one prompt: system text first, then the turns in order.
    const prompt = messages.map((m) => (m.role === "user" ? m.content : `[${m.role}] ${m.content}`)).join("\n\n");
    const res = await openai.images.generate({ model, prompt, n: 1, ...(model.startsWith("dall-e") ? { response_format: "b64_json" } : {}) });
    const img = res.data?.[0];
    if (!img?.b64_json && !img?.url) throw new Error("OpenAI returned no image");
    const src = img.b64_json ? `data:image/${res.output_format ?? "png"};base64,${img.b64_json}` : img.url;
    out = {
      text: `<figure style="margin:0"><img src="${src}" alt="Generated image" style="max-width:100%;height:auto;display:block"></figure>`,
      thinking: img.revised_prompt ? `Revised prompt: ${img.revised_prompt}` : null,
      stopReason: "completed",
      model,
      tokensIn: res.usage?.input_tokens,
      tokensOut: res.usage?.output_tokens,
    };
    push("text", out.text);
  } else {
    openai ??= new OpenAI({ apiKey: secret("OPENAI_API_KEY") });
    const events = await openai.responses.create({
      model,
      stream: true,
      input: messages.map((m) => ({ role: m.role, content: m.content })),
      max_output_tokens: maxTokens,
      ...(effort || thinking ? { reasoning: { ...(effort ? { effort } : {}), ...(thinking ? { summary: "auto" } : {}) } } : {}),
      ...(json ? { text: { format: { type: "json_schema", name: "out", schema: json, strict: true } } } : {}),
    });
    let res;
    for await (const e of events) {
      if (e.type === "response.output_text.delta") push("text", e.delta);
      else if (e.type === "response.reasoning_summary_text.delta") push("thinking", e.delta);
      else if (e.type === "response.completed" || e.type === "response.incomplete") res = e.response;
      else if (e.type === "response.failed" || e.type === "error") throw new Error(e.response?.error?.message ?? e.message ?? "OpenAI stream failed");
    }
    if (!res) throw new Error("OpenAI stream ended without a response");
    out = {
      // A streamed response has no output_text helper; the text is what streamed in.
      text: res.output_text ?? live.text,
      thinking: (res.output ?? []).filter((i) => i.type === "reasoning").flatMap((i) => (i.summary ?? []).map((x) => x.text)).join("\n\n") || null,
      stopReason: res.status,
      model: res.model,
      tokensIn: res.usage?.input_tokens,
      tokensOut: res.usage?.output_tokens,
    };
  }
  const price = PRICES[model];
  return {
    ...out,
    latencyMs: Date.now() - t0,
    costUsd: price ? (out.tokensIn * price[0] + out.tokensOut * price[1]) / 1e6 : null,
  };
}

// Notebook server: one source of truth for the browser UI and the `lab` CLI, synced over SSE.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { callModel, MODELS } from "./lib/llm.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const NB_DIR = path.join(ROOT, "notebooks");
const RUNS_DIR = path.join(ROOT, "runs");
export const PORT = Number(process.env.LAB_PORT || 7878);

fs.mkdirSync(NB_DIR, { recursive: true });
fs.mkdirSync(RUNS_DIR, { recursive: true });

// ---------- store ----------

const notebooks = new Map();
const safe = (s) => String(s).replace(/[^\w.-]/g, "_");

function load(name) {
  name = safe(name);
  if (notebooks.has(name)) return notebooks.get(name);
  const file = path.join(NB_DIR, `${name}.json`);
  if (!fs.existsSync(file)) return null;
  const nb = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const c of nb.cells) {
    // A server restart mid-run leaves cells stuck as running.
    if (c.status === "running") c.status = "idle";
    if (c.type === "llm" && !c.messages) {
      c.messages = [...(c.system ? [{ role: "system", content: c.system }] : []), { role: "user", content: c.prompt ?? "" }];
      delete c.system; delete c.prompt;
    }
    if (isConv(c)) normalizeMessages(c);
  }
  notebooks.set(name, nb);
  return nb;
}

function create(name) {
  name = safe(name);
  const nb = load(name) ?? { name, nextId: 1, execCounter: 0, cells: [] };
  if (!notebooks.has(name)) {
    notebooks.set(name, nb);
    nb.cells.push(newCell(nb, { type: "llm" }));
    persist(nb);
  }
  return nb;
}

function listNotebooks() {
  return fs.readdirSync(NB_DIR).filter((f) => f.endsWith(".json"))
    .map((f) => ({ name: f.slice(0, -5), mtime: fs.statSync(path.join(NB_DIR, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
}

function persist(nb) {
  fs.writeFileSync(path.join(NB_DIR, `${nb.name}.json`), JSON.stringify(nb, null, 2));
}

const EDITABLE = ["title", "model", "effort", "maxTokens", "prompt", "messages", "labels", "targets", "source", "base", "showStats", "view", "thinking", "runs", "collapsed"];
const ROLES = ["system", "user", "assistant"];

/** LLM cells and their variants both hold a runnable conversation. */
const isConv = (c) => c.type === "llm" || c.type === "variant";

function newCell(nb, fields = {}, id = `c${nb.nextId++}`) {
  const type = fields.type ?? "llm";
  const base = { id, type, title: "", status: "idle", execCount: null, lastRun: null };
  if (type === "markdown") return { ...base, source: "" , ...pick(fields) };
  if (type === "judge") {
    return { ...base, model: "claude-opus-5-5", effort: "low", prompt: "", labels: ["pass", "fail"], targets: [], ...pick(fields) };
  }
  if (type === "variant") {
    // A variant starts as a copy of its base; message ids are kept so the UI can diff message by message.
    const src = [findCell(nb, fields.base)].find((x) => x && isConv(x));
    if (!src) throw httpError(400, "A variant needs --base <id> of an LLM cell");
    const c = {
      ...base, base: src.id, title: fields.title ?? `${src.title || src.id} variant`,
      model: src.model, effort: src.effort, maxTokens: src.maxTokens, thinking: !!src.thinking,
      messages: src.messages.map((m) => ({ ...m })), nextMsg: src.nextMsg,
      ...pick({ model: fields.model, effort: fields.effort, maxTokens: fields.maxTokens }),
    };
    normalizeMessages(c);
    return c;
  }
  // `system` / `prompt` are shorthands for a one-system, one-user conversation.
  const { system, prompt, ...rest } = fields;
  const messages = fields.messages ?? [...(system ? [{ role: "system", content: system }] : []), { role: "user", content: prompt ?? "" }];
  const c = { ...base, model: "claude-opus-5-5", effort: "medium", maxTokens: 16000, ...pick(rest), messages };
  normalizeMessages(c);
  return c;
}

/** Gives every message a stable id (m1, m2, …) and a valid role. */
function normalizeMessages(c) {
  if (typeof c.messages === "string") c.messages = JSON.parse(c.messages);
  let max = 0;
  for (const m of c.messages) { const n = Number(String(m.id ?? "").slice(1)); if (n > max) max = n; }
  c.nextMsg = Math.max(c.nextMsg ?? 1, max + 1);
  c.messages = c.messages.map((m) => ({
    id: m.id ?? `m${c.nextMsg++}`,
    role: ROLES.includes(m.role) ? m.role : "user",
    content: String(m.content ?? ""),
  }));
}

function msgOf(c, mid) {
  if (!isConv(c)) throw httpError(400, `Cell ${c.id} is not an LLM cell`);
  // Accept an id (m3) or a 1-based position (3).
  const m = /^\d+$/.test(mid) ? c.messages[Number(mid) - 1] : c.messages.find((x) => x.id === mid);
  if (!m) throw httpError(404, `No message ${mid} in ${c.id}`);
  return m;
}

const transcript = (messages) => messages.map((m) => `[${m.role}]\n${m.content}`).join("\n\n");

function pick(fields) {
  const out = {};
  for (const k of EDITABLE) if (fields[k] !== undefined) out[k] = fields[k];
  if (typeof out.labels === "string") out.labels = out.labels.split(",").map((s) => s.trim()).filter(Boolean);
  if (typeof out.targets === "string") out.targets = out.targets.split(",").map((s) => s.trim()).filter(Boolean);
  if (out.maxTokens !== undefined) out.maxTokens = Number(out.maxTokens);
  if (out.runs !== undefined) out.runs = Math.min(MAX_RUNS, Math.max(1, Number(out.runs) || 1));
  return out;
}

// ---------- events ----------

const clients = new Set();

// Output streaming in for running cells, keyed "<notebook>:<cell>". Memory only; the finished run replaces it.
const live = new Map();
const liveTimers = new Map();

/** The notebook as clients see it: stored fields plus computed staleness and any in-progress output. */
const view = (nb) => ({ ...nb, cells: nb.cells.map((c) => ({ ...c, stale: isStale(c), ...(live.has(`${nb.name}:${c.id}`) ? { live: live.get(`${nb.name}:${c.id}`) } : {}) })) });

/** Sends a running cell's partial output to open pages, at most every 200ms. */
function streamPartial(nb, c, delta, sample = 0, n = 1) {
  const key = `${nb.name}:${c.id}`;
  const cur = live.get(key) ?? { samples: Array.from({ length: n }, () => ({ text: "", thinking: "" })) };
  cur.samples[sample] = { text: delta.text, thinking: delta.thinking };
  live.set(key, cur);
  if (liveTimers.has(key)) return;
  liveTimers.set(key, setTimeout(() => {
    liveTimers.delete(key);
    const p = live.get(key);
    if (!p) return;
    const msg = `data: ${JSON.stringify({ partial: { cell: c.id, ...p } })}\n\n`;
    for (const cl of clients) if (cl.nb === nb.name) cl.res.write(msg);
  }, 200));
}

function endStream(nb, c) {
  const key = `${nb.name}:${c.id}`;
  clearTimeout(liveTimers.get(key));
  liveTimers.delete(key);
  live.delete(key);
}

function broadcast(nb, origin, changed = []) {
  const msg = `data: ${JSON.stringify({ notebook: view(nb), origin, changed })}\n\n`;
  for (const c of clients) if (c.nb === nb.name) c.res.write(msg);
}

function commit(nb, origin, changed) {
  persist(nb);
  broadcast(nb, origin, changed.map((r) => findCell(nb, r)?.id ?? r));
}

// ---------- running ----------

/** A cell by its id (c3) or the name a user gave it (triage). */
function findCell(nb, ref) {
  return nb.cells.find((x) => x.id === ref) ?? nb.cells.find((x) => x.name && x.name === ref);
}

function cellOf(nb, ref) {
  const c = findCell(nb, ref);
  if (!c) throw httpError(404, `No cell ${ref}`);
  return c;
}

const NAME_RE = /^[a-z][a-z0-9_-]{0,39}$/;

/** Sets or clears a cell's name and rewrites references that used the old one. */
function renameCell(nb, c, raw) {
  const name = String(raw ?? "").trim().toLowerCase().replace(/\s+/g, "-");
  if (name && !NAME_RE.test(name)) throw httpError(400, "Names start with a letter and use a-z, 0-9, - or _ (max 40)");
  if (/^c\d+$/.test(name)) throw httpError(400, `"${name}" looks like a cell id; pick another name`);
  if (name && nb.cells.some((x) => x !== c && (x.name === name || x.id === name))) throw httpError(400, `Another cell is already called ${name}`);
  const old = c.name;
  if (name) c.name = name; else delete c.name;
  if (!old || old === name) return;
  const to = name || c.id;
  const swap = (t) => typeof t === "string" ? t.replace(new RegExp(`\\{\\{\\s*cell:${old}\\s*\\}\\}`, "g"), `{{cell:${to}}}`) : t;
  for (const x of nb.cells) {
    if (x.messages) for (const m of x.messages) m.content = swap(m.content);
    x.prompt = swap(x.prompt);
    x.source = swap(x.source);
    if (x.targets) x.targets = x.targets.map((t) => (t === old ? to : t));
  }
}

/** The fields a run depends on; a cell whose current config differs from its last run's is stale. */
function configOf(c) {
  return c.type === "judge"
    ? { model: c.model, effort: c.effort, prompt: c.prompt, labels: [...c.labels], targets: [...c.targets] }
    : { model: c.model, effort: c.effort, maxTokens: c.maxTokens, ...(c.thinking ? { thinking: true } : {}), messages: c.messages.map((m) => ({ ...m })), ...(c.base ? { base: c.base } : {}) };
}

function isStale(c) {
  if (!c.lastRun || c.lastRun.recorded || c.type === "markdown") return false;
  const cfg = c.lastRun.config ?? {};
  const now = configOf(c);
  const keys = new Set([...Object.keys(now), ...Object.keys(cfg).filter((k) => k !== "system" && k !== "prompt")]);
  return [...keys].some((k) => JSON.stringify(now[k] ?? null) !== JSON.stringify(cfg[k] ?? null));
}

// {{cell:c2}} pulls in another cell's latest output.
function renderRefs(nb, text) {
  return (text ?? "").replace(/\{\{\s*cell:([\w-]+)\s*\}\}/g, (m, id) => {
    const c = findCell(nb, id);
    return c?.lastRun?.output ?? m;
  });
}

const judgeSchema = (labels) => ({
  type: "object",
  properties: {
    label: { type: "string", enum: labels },
    confidence: { type: "number" },
    reason: { type: "string" },
  },
  required: ["label", "confidence", "reason"],
  additionalProperties: false,
});

const MAX_RUNS = 10;

/**
 * Runs the conversation `n` times in parallel (default 1). With several runs, `samples` holds each one and
 * output/thinking/stats mirror the active sample, so {{cell:…}}, continue and diffs use the run the person picked.
 */
async function runLlm(nb, c, n = 1) {
  const rendered = c.messages.map((m) => ({ ...m, content: renderRefs(nb, m.content) }));
  const one = async (i) => {
    try {
      const res = await callModel(c.model, { messages: rendered, effort: c.effort || undefined, maxTokens: c.maxTokens, thinking: !!c.thinking, onDelta: (d) => streamPartial(nb, c, d, i, n) });
      return { output: res.text, thinking: res.thinking, error: null,
        stats: { model: res.model, tokensIn: res.tokensIn, tokensOut: res.tokensOut, latencyMs: res.latencyMs, costUsd: res.costUsd, stopReason: res.stopReason } };
    } catch (e) {
      if (n === 1) throw e;
      return { output: null, thinking: null, error: e.message, stats: null };
    }
  };
  const samples = await Promise.all(Array.from({ length: n }, (_, i) => one(i)));
  const active = Math.max(0, samples.findIndex((x) => !x.error));
  if (samples[active].error) throw new Error(samples[active].error);
  const base = { renderedMessages: rendered, renderedPrompt: transcript(rendered.filter((m) => m.content.trim())) };
  if (n === 1) return { ...base, ...samples[0] };
  return { ...base, samples, active, ...mirror(samples[active]), summary: summarize(samples) };
}

const mirror = (sm) => ({ output: sm.output, thinking: sm.thinking, stats: sm.stats });

function summarize(samples) {
  const ok = samples.filter((x) => !x.error);
  const sum = (k) => ok.reduce((a, x) => a + (x.stats?.[k] ?? 0), 0);
  return {
    runs: samples.length, errors: samples.length - ok.length,
    totalCostUsd: ok.some((x) => x.stats?.costUsd != null) ? sum("costUsd") : null,
    avgLatencyMs: ok.length ? Math.round(sum("latencyMs") / ok.length) : null,
    avgTokensOut: ok.length ? Math.round(sum("tokensOut") / ok.length) : null,
  };
}

async function runJudge(nb, c) {
  const labels = c.labels?.length ? c.labels : ["pass", "fail"];
  const targets = c.targets?.length ? c.targets.map((t) => findCell(nb, t)?.id ?? t) : nb.cells.filter((x) => isConv(x) && x.lastRun).map((x) => x.id);
  if (!targets.length) throw new Error("No target cells with output to judge");
  const t0 = Date.now();
  // A target with several runs gets one judgment per run.
  const jobs = targets.flatMap((tid) => {
    const t = nb.cells.find((x) => x.id === tid);
    const ss = t?.lastRun?.samples;
    return ss?.length > 1 ? ss.map((sm, i) => ({ tid, t, sample: i, out: sm })) : [{ tid, t, sample: null, out: t?.lastRun }];
  });
  const judgments = await Promise.all(jobs.map(async ({ tid, t, sample, out }) => {
    if (!t?.lastRun) return { target: tid, error: "no output yet" };
    if (!out || out.error || out.output == null) return { target: tid, sample, error: out?.error ?? "no output" };
    const ts = out.stats ?? {};
    const res = await callModel(c.model, {
      effort: c.effort || undefined,
      maxTokens: 4000,
      json: judgeSchema(labels),
      messages: [{ role: "user", content: `Classify the OUTPUT using the RUBRIC. Pick exactly one label from: ${labels.join(", ")}.

RUBRIC:
${renderRefs(nb, c.prompt) || "(none: use your judgment of quality)"}

CONVERSATION THE MODEL RECEIVED:
${t.lastRun.renderedPrompt ?? ""}

OUTPUT (the model's next assistant turn):
${out.output}` }],
    });
    return {
      target: tid, sample, targetName: t.name, targetModel: ts.model, ...JSON.parse(res.text), stats: res,
      // What the judged answer cost; shown when the judge's "cost & latency" box is checked.
      targetStats: { tokensIn: ts.tokensIn, tokensOut: ts.tokensOut, latencyMs: ts.latencyMs, costUsd: ts.costUsd },
    };
  }));
  const sum = (k) => judgments.reduce((a, j) => a + (j.stats?.[k] ?? 0), 0);
  const counts = {};
  for (const j of judgments) if (j.label) counts[j.label] = (counts[j.label] ?? 0) + 1;
  return {
    output: judgments.map((j) => `${j.target}: ${j.label ?? "ERROR"}${j.reason ? ` (${j.reason})` : j.error ? ` (${j.error})` : ""}`).join("\n"),
    judgments: judgments.map(({ stats, ...j }) => j),
    counts,
    renderedPrompt: renderRefs(nb, c.prompt),
    stats: {
      model: c.model, tokensIn: sum("tokensIn"), tokensOut: sum("tokensOut"), latencyMs: Date.now() - t0,
      costUsd: judgments.some((j) => j.stats?.costUsd != null) ? sum("costUsd") : null, stopReason: "end_turn",
    },
  };
}

async function runCell(nb, id, origin, { save, note, runs } = {}) {
  const c = cellOf(nb, id);
  if (c.type === "markdown") return null;
  c.status = "running";
  c.startedAt = Date.now();
  c.execCount = null;
  commit(nb, origin, [id]);
  const snapshot = configOf(c);
  try {
    const n = Math.min(MAX_RUNS, Math.max(1, Number(runs ?? c.runs ?? 1) || 1));
    const r = c.type === "judge" ? await runJudge(nb, c) : await runLlm(nb, c, n);
    c.lastRun = { ...r, config: snapshot, ranAt: new Date().toISOString(), savedId: null, error: null };
    c.status = "idle";
  } catch (e) {
    c.lastRun = { config: snapshot, ranAt: new Date().toISOString(), error: e.message, output: null, stats: null, savedId: null };
    c.status = "error";
  }
  endStream(nb, c);
  c.execCount = ++nb.execCounter;
  if (save && !c.lastRun.error) saveRun(nb, c, note);
  commit(nb, origin, [id]);
  return c;
}

// ---------- history ----------

function saveRun(nb, c, note = "") {
  if (!c.lastRun) throw httpError(400, `Cell ${c.id} has no run to save`);
  const id = `${c.lastRun.ranAt.replace(/[-:.TZ]/g, "").slice(0, 14)}-${c.id}`;
  const dir = path.join(RUNS_DIR, nb.name);
  fs.mkdirSync(dir, { recursive: true });
  const targets = c.type === "judge"
    ? Object.fromEntries((c.lastRun.judgments ?? []).map((j) => [j.target, nb.cells.find((x) => x.id === j.target)?.lastRun ?? null]))
    : undefined;
  const record = { id, notebook: nb.name, cellId: c.id, cellType: c.type, title: c.title, note, savedAt: new Date().toISOString(), execCount: c.execCount, ...c.lastRun, targets };
  delete record.savedId;
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(record, null, 2));
  c.lastRun.savedId = id;
  c.lastRun.note = note;
  return record;
}

function listRuns(nb, cellId) {
  const dir = path.join(RUNS_DIR, nb.name);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort().reverse()
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")))
    .filter((r) => !cellId || r.cellId === cellId)
    .map(({ id, cellId, cellType, title, note, ranAt, savedAt, stats, counts, config, error }) =>
      ({ id, cellId, cellType, title, note, ranAt, savedAt, stats, counts, model: config?.model, error }));
}

function readRun(nb, runId) {
  const file = path.join(RUNS_DIR, nb.name, `${safe(runId)}.json`);
  if (!fs.existsSync(file)) throw httpError(404, `No run ${runId}`);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

// ---------- warehouse traces ----------

// The warehouse-traces script ships with the SD repo: LAB_WAREHOUSE_CLI, else $SD_REPO, else an SD checkout next to llm-lab.
const WAREHOUSE_SCRIPT = "agent-skills/warehouse-traces/warehouse-traces.sh";
function warehouseCli() {
  const candidates = [
    process.env.LAB_WAREHOUSE_CLI,
    process.env.SD_REPO && path.join(process.env.SD_REPO, WAREHOUSE_SCRIPT),
    path.join(ROOT, "..", "sd", WAREHOUSE_SCRIPT),
  ].filter(Boolean);
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw httpError(500, "Can't find warehouse-traces. Set SD_REPO to your SD checkout (or LAB_WAREHOUSE_CLI to the script) and restart the server.");
  return found;
}

// Warehouse host -> env map. Set LAB_ENV_HOSTS to a JSON object, e.g. {"search.example.com":"prod-us"}.
const ENV_HOSTS = { "dev.slapdash.app": "dev", ...JSON.parse(process.env.LAB_ENV_HOSTS || "{}") };
const ENV_URLS = Object.fromEntries(Object.entries(ENV_HOSTS).map(([h, e]) => [e, `https://${h}`]));

/** Accepts a warehouse trace URL (env from its host, span from its #fragment) or a bare trace id. */
function parseTraceRef(ref, env) {
  const m = String(ref).match(/^https?:\/\/([^/]+)\/admin\/warehouse\/traces\/([\w-]+)(?:[^#]*)(?:#([\w-]+))?/);
  if (m) {
    if (!ENV_HOSTS[m[1]]) throw httpError(400, `Unknown warehouse host ${m[1]}`);
    return { env: ENV_HOSTS[m[1]], traceId: m[2], spanId: m[3] };
  }
  if (!/^[\w-]+$/.test(ref)) throw httpError(400, "Paste a warehouse trace URL or a trace id");
  return { env: env || "staging", traceId: ref };
}

async function warehouse(env, args) {
  const { execFile } = await import("node:child_process");
  return new Promise((resolve, reject) => {
    execFile(warehouseCli(), [env, ...args], { maxBuffer: 512 * 1024 * 1024, env: { ...process.env } }, (err, stdout, stderr) => {
      const text = `${stderr}\n${stdout}`;
      if (/HTTP 302|HTTP 401|okta_signin|No token found/i.test(text)) {
        return reject(httpError(401, `Not signed in to the ${env} warehouse. Run \`warehouse-traces ${env} auth\` in a terminal, then retry.`));
      }
      if (err) return reject(httpError(502, (stderr || err.message).trim().slice(0, 500)));
      try { resolve(JSON.parse(stdout)); } catch { reject(httpError(502, `Unexpected warehouse output: ${stdout.slice(0, 200)}`)); }
    });
  });
}

const ROLE_TAGS = { SYSTEM: "system", DEVELOPER: "system", USER: "user", ASSISTANT: "assistant", TOOL: "tool" };

/** raw_message_NNN fields → ordered [{role, content}]; tool results become user turns since cells carry no tool schema. */
function spanMessages(src) {
  return Object.keys(src).filter((k) => /^raw_message_\d+$/.test(k)).sort()
    .map((k) => {
      const raw = String(src[k]);
      const tag = raw.match(/<\|(SYSTEM|DEVELOPER|USER|ASSISTANT|TOOL)\|>/)?.[1] ?? "USER";
      const content = raw.replace(/<\|(SYSTEM|DEVELOPER|USER|ASSISTANT|TOOL)\|>/g, "").trim();
      const role = ROLE_TAGS[tag];
      return role === "tool" ? { role: "user", content: `[tool result]\n${content}` } : { role, content };
    });
}

function labModel(model = "") {
  if (/^claude-/.test(model)) return model;
  if (/^(gpt|o\d|chatgpt)/.test(model)) return `openai:${model}`;
  return model ? `openai:${model}` : "claude-opus-5-5";
}

async function traceSpans(ref, env) {
  const t = parseTraceRef(ref, env);
  const res = await warehouse(t.env, ["query", JSON.stringify({ filters: { datasets: "openai,agent_harness", trace_id: t.traceId, size: 500 } })]);
  const hits = (res.hits ?? []).filter((h) => Object.keys(h.source ?? {}).some((k) => /^raw_message_\d+$/.test(k)));
  hits.sort((a, b) => String(a.source.timestamp).localeCompare(String(b.source.timestamp)));
  return { ...t, hits };
}

function summarizeSpan(h) {
  const s = h.source;
  return {
    id: h.id, dataset: h.index ?? s.dataset, name: s.name, model: s.model, timestamp: s.timestamp,
    messages: Object.keys(s).filter((k) => /^raw_message_\d+$/.test(k)).length,
    tokensIn: s.prompt_tokens ?? s.input_tokens, tokensOut: s.completion_tokens ?? s.output_tokens,
  };
}

async function importTrace(nb, { ref, env, spanId, after, origin }) {
  const t = await traceSpans(ref, env);
  if (!t.hits.length) throw httpError(404, `No LLM spans with messages in trace ${t.traceId} (${t.env})`);
  const want = spanId ?? t.spanId;
  const hit = want ? t.hits.find((h) => h.id === want) : t.hits.at(-1);
  if (!hit) throw httpError(404, `Span ${want} is not an LLM span in trace ${t.traceId}`);
  const s = hit.source;
  const url = `${ENV_URLS[t.env]}/admin/warehouse/traces/${t.traceId}#${hit.id}`;
  const c = newCell(nb, { type: "llm", title: s.name ?? "trace", model: labModel(s.model), messages: spanMessages(s) });
  c.trace = { env: t.env, traceId: t.traceId, spanId: hit.id, url, name: s.name, model: s.model };
  if (s.raw_response) {
    // The recorded answer shows as the cell's output so a variant can diff against production right away.
    c.lastRun = {
      output: String(s.raw_response).replace(/<\|ASSISTANT\|>/g, "").trim(),
      recorded: true, ranAt: s.timestamp ? new Date(s.timestamp).toISOString() : new Date().toISOString(), savedId: null, error: null,
      stats: { model: s.model, tokensIn: s.prompt_tokens ?? s.input_tokens, tokensOut: s.completion_tokens ?? s.output_tokens,
        latencyMs: s.duration_ms ?? null, costUsd: s.cost ?? null, stopReason: `recorded in ${t.env}` },
    };
  }
  const idx = after ? nb.cells.indexOf(findCell(nb, after)) : -1;
  nb.cells.splice(idx >= 0 ? idx + 1 : nb.cells.length, 0, c);
  commit(nb, origin, [c.id]);
  return { cell: c, spans: t.hits.map(summarizeSpan) };
}

// ---------- goal & status ----------

/**
 * Where the notebook stands against its goal, plus the next steps that close the loop.
 * The goal's checks run against a judge cell's last run: the share of "good" labels
 * (pass/yes/…; else the first label) and the judged answers' average cost and latency.
 */
function notebookStatus(nb) {
  const cells = nb.cells.map((c) => ({
    id: c.id, name: c.name, type: c.type, title: c.title, model: c.model, base: c.base,
    ran: !!c.lastRun, error: c.lastRun?.error ?? null, stale: isStale(c), saved: !!c.lastRun?.savedId,
    recorded: !!c.lastRun?.recorded, counts: c.lastRun?.counts, stats: c.lastRun?.stats ?? null,
  }));
  const g = nb.goal;
  const checks = [];
  let judge = null;
  if (g) {
    judge = g.judge ? findCell(nb, g.judge) : [...nb.cells].reverse().find((c) => c.type === "judge" && c.lastRun && !c.lastRun.error);
    const js = judge?.lastRun?.judgments?.filter((j) => j.label) ?? [];
    if (g.passRate != null) {
      const labels = judge?.labels ?? [];
      const good = labels.find((l) => /^(pass|yes|good|correct|true|ok)$/i.test(l)) ?? labels[0];
      const rate = js.length ? js.filter((j) => j.label === good).length / js.length : null;
      checks.push({ check: `"${good}" rate ≥ ${g.passRate}`, value: rate, ok: rate != null && rate >= g.passRate });
    }
    const avg = (k) => { const v = js.map((j) => j.targetStats?.[k]).filter((x) => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
    if (g.maxCostUsd != null) { const v = avg("costUsd"); checks.push({ check: `avg cost ≤ $${g.maxCostUsd}`, value: v, ok: v != null && v <= g.maxCostUsd }); }
    if (g.maxLatencyMs != null) { const v = avg("latencyMs"); checks.push({ check: `avg latency ≤ ${g.maxLatencyMs}ms`, value: v, ok: v != null && v <= g.maxLatencyMs }); }
  }
  const met = g ? (checks.length ? checks.every((c) => c.ok) : null) : null;
  const next = [];
  const ref = (c) => c.name ?? c.id;
  if (!g) next.push("Set a goal so progress is measurable: lab goal \"<what good looks like>\" --judge <cell> --pass-rate 1 [--max-cost 0.01] [--max-latency 5000]");
  if (g && !nb.cells.some((c) => c.type === "judge")) next.push("Add a judge cell that encodes the goal as a rubric: lab add judge --prompt \"<rubric>\" --labels pass,fail");
  const stale = cells.filter((c) => c.stale);
  if (stale.length) next.push(`Outputs are stale (edited since last run): ${stale.map(ref).join(", ")}. Rerun them, then the judge: lab run ${stale.map(ref).join(" ")}${judge ? ` ${ref(judge)}` : ""}`);
  const errored = cells.filter((c) => c.error);
  if (errored.length) next.push(`Fix errors in ${errored.map(ref).join(", ")} (lab show <cell>).`);
  if (judge && judge.lastRun && isStale(judge) === false) {
    const failing = (judge.lastRun.judgments ?? []).filter((j) => j.label && !/^(pass|yes|good|correct|true|ok)$/i.test(j.label));
    if (met === false && failing.length) next.push(`Goal not met. Read why ${failing.map((j) => j.targetName ?? j.target).join(", ")} failed (lab show ${ref(judge)}), make a variant of the best cell with one focused change (lab add variant --base <cell>), run it and the judge, compare (lab diff <base> <variant> --output).`);
  }
  const unsaved = cells.filter((c) => c.ran && !c.saved && !c.recorded && !c.error && c.type !== "markdown");
  if (unsaved.length) next.push(`Save runs worth keeping with a note on what changed: lab save <cell> --note "…" (unsaved: ${unsaved.map(ref).join(", ")}).`);
  if (met === true) next.push("Goal met. Save the winning runs, record what worked in the log (lab log \"…\"), and stop or tighten the goal.");
  else if (g) next.push("Record each hypothesis and result in the log (lab log \"…\") so the next iteration builds on it.");
  return { notebook: nb.name, goal: g ?? null, judge: judge ? ref(judge) : null, met, checks, cells, next };
}

function deleteRun(nb, runId) {
  const file = path.join(RUNS_DIR, nb.name, `${safe(runId)}.json`);
  if (!fs.existsSync(file)) throw httpError(404, `No run ${runId}`);
  const dest = path.join(ROOT, "trash", `${nb.name}-runs`);
  fs.mkdirSync(dest, { recursive: true });
  fs.renameSync(file, path.join(dest, `${safe(runId)}.json`));
  for (const c of nb.cells) if (c.lastRun?.savedId === runId) c.lastRun.savedId = null;
  commit(nb, null, []);
  return { trashed: runId };
}

// ---------- notebook deletion ----------

// Deleted notebooks (and their saved runs) move to trash/ instead of disappearing.
function deleteNotebook(name) {
  const nb = load(name);
  if (!nb) throw httpError(404, `No notebook ${name}`);
  const dest = path.join(ROOT, "trash", `${nb.name}-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}`);
  fs.mkdirSync(dest, { recursive: true });
  fs.renameSync(path.join(NB_DIR, `${nb.name}.json`), path.join(dest, `${nb.name}.json`));
  const runs = path.join(RUNS_DIR, nb.name);
  if (fs.existsSync(runs)) fs.renameSync(runs, path.join(dest, "runs"));
  notebooks.delete(nb.name);
  for (const c of clients) if (c.nb === nb.name) c.res.write(`data: ${JSON.stringify({ deleted: nb.name })}\n\n`);
  if (!listNotebooks().length) create("scratch");
  return { trashed: dest };
}

// ---------- icons ----------

// Inlines every Lucide icon the page references as #i-<name> into one SVG sprite.
function iconSprite(html) {
  const names = [...new Set([...html.matchAll(/#i-([a-z0-9-]+)/g)].map((m) => m[1]))];
  const symbols = names.map((name) => {
    const file = path.join(ROOT, "node_modules", "lucide-static", "icons", `${name}.svg`);
    if (!fs.existsSync(file)) return "";
    const inner = fs.readFileSync(file, "utf8").replace(/^[\s\S]*?<svg[^>]*>/, "").replace(/<\/svg>\s*$/, "");
    return `<symbol id="i-${name}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${inner}</symbol>`;
  });
  return `<svg width="0" height="0" style="position:absolute" aria-hidden="true">${symbols.join("")}</svg>`;
}

// ---------- http ----------

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

async function body(req) {
  let s = "";
  for await (const chunk of req) s += chunk;
  return s ? JSON.parse(s) : {};
}

function send(res, status, data) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
}

function nbOr404(name) {
  const nb = load(name);
  if (!nb) throw httpError(404, `No notebook ${name}`);
  return nb;
}

const routes = [
  ["GET", /^\/$/, (req, res) => {
    const html = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(html.replace("<!--ICONS-->", iconSprite(html)));
  }],
  ["GET", /^\/api\/meta$/, () => ({ models: MODELS, notebooks: listNotebooks() })],
  ["POST", /^\/api\/notebooks$/, async (req) => create((await body(req)).name)],
  ["GET", /^\/api\/nb\/([^/]+)$/, (req, res, [nb]) => view(nbOr404(nb))],
  ["DELETE", /^\/api\/nb\/([^/]+)$/, (req, res, [nb]) => deleteNotebook(nb)],
  ["PATCH", /^\/api\/nb\/([^/]+)$/, async (req, res, [name]) => {
    const nb = nbOr404(name);
    const { origin, goal } = await body(req);
    if (goal !== undefined) {
      if (!goal || !goal.text) delete nb.goal;
      else nb.goal = {
        text: String(goal.text),
        ...(goal.judge ? { judge: cellOf(nb, goal.judge).id } : {}),
        ...(goal.passRate != null && goal.passRate !== "" ? { passRate: Number(goal.passRate) } : {}),
        ...(goal.maxCostUsd != null && goal.maxCostUsd !== "" ? { maxCostUsd: Number(goal.maxCostUsd) } : {}),
        ...(goal.maxLatencyMs != null && goal.maxLatencyMs !== "" ? { maxLatencyMs: Number(goal.maxLatencyMs) } : {}),
      };
    }
    commit(nb, origin, []);
    return nb;
  }],
  ["GET", /^\/api\/nb\/([^/]+)\/status$/, (req, res, [name]) => notebookStatus(nbOr404(name))],
  ["DELETE", /^\/api\/nb\/([^/]+)\/runs\/([\w-]+)$/, (req, res, [name, runId]) => deleteRun(nbOr404(name), runId)],
  ["POST", /^\/api\/trace\/spans$/, async (req) => {
    const { ref, env } = await body(req);
    const t = await traceSpans(ref, env);
    return { env: t.env, traceId: t.traceId, spanId: t.spanId, spans: t.hits.map(summarizeSpan) };
  }],
  ["POST", /^\/api\/nb\/([^/]+)\/import-trace$/, async (req, res, [name]) => importTrace(nbOr404(name), await body(req))],
  ["POST", /^\/api\/nb\/([^/]+)\/cells$/, async (req, res, [name]) => {
    const nb = nbOr404(name);
    const { origin, after, name: cellName, ...fields } = await body(req);
    const c = newCell(nb, fields);
    if (cellName) renameCell(nb, c, cellName);
    const idx = after ? nb.cells.indexOf(findCell(nb, after)) : -1;
    nb.cells.splice(idx >= 0 ? idx + 1 : nb.cells.length, 0, c);
    commit(nb, origin, [c.id]);
    return c;
  }],
  ["PATCH", /^\/api\/nb\/([^/]+)\/cells\/([\w-]+)$/, async (req, res, [name, id]) => {
    const nb = nbOr404(name);
    const { origin, ...fields } = await body(req);
    let c = cellOf(nb, id);
    if (isConv(c) && !fields.type && (fields.prompt !== undefined || fields.system !== undefined)) {
      throw httpError(400, "LLM cells hold a conversation: edit it with `lab msg …` (or --messages-file)");
    }
    if (fields.base !== undefined || fields.type === "variant") {
      // A variant's comparison cell: any other LLM or variant cell, by id or name.
      const ref = fields.base ?? c.base;
      const src = ref && findCell(nb, ref);
      if (!src || !isConv(src) || src === c) throw httpError(400, "Pick another LLM or variant cell to compare against (base)");
      fields.base = src.id;
    }
    if (fields.type === "llm" && c.type === "variant") {
      // Detaching a variant keeps its conversation.
      c.type = "llm";
      delete c.base;
    } else if (fields.type === "variant" && isConv(c)) {
      // An LLM cell becomes a variant of the chosen cell; its own conversation is kept and diffed against the base.
      c.type = "variant";
    } else if (fields.type && fields.type !== c.type) {
      // Changing type keeps the id, title, and text; type-specific fields reset to defaults.
      const text = c.type === "markdown" ? c.source : isConv(c) ? c.messages.filter((m) => m.role === "user").map((m) => m.content).join("\n\n") : c.prompt;
      const fresh = newCell(nb, { type: fields.type, title: c.title, ...(fields.type === "markdown" ? { source: text } : { prompt: text }) }, c.id);
      if (c.name) fresh.name = c.name;
      if (c.trace) fresh.trace = c.trace;
      nb.cells[nb.cells.indexOf(c)] = c = fresh;
    }
    if (fields.name !== undefined) renameCell(nb, c, fields.name);
    Object.assign(c, pick(fields));
    if (isConv(c)) normalizeMessages(c);
    commit(nb, origin, [id]);
    return c;
  }],
  ["DELETE", /^\/api\/nb\/([^/]+)\/cells\/([\w-]+)$/, (req, res, [name, id]) => {
    const nb = nbOr404(name);
    cellOf(nb, id);
    nb.cells = nb.cells.filter((x) => x.id !== id);
    // Variants of a deleted cell become plain LLM cells with their conversation intact.
    const orphans = nb.cells.filter((x) => x.type === "variant" && x.base === id);
    for (const v of orphans) { v.type = "llm"; delete v.base; }
    commit(nb, new URL(req.url, "http://x").searchParams.get("origin"), [id, ...orphans.map((v) => v.id)]);
    return { ok: true };
  }],
  ["POST", /^\/api\/nb\/([^/]+)\/cells\/([\w-]+)\/move$/, async (req, res, [name, id]) => {
    const nb = nbOr404(name);
    const { origin, dir } = await body(req);
    const i = nb.cells.findIndex((x) => x.id === id);
    const j = i + (dir === "up" ? -1 : 1);
    if (i < 0 || j < 0 || j >= nb.cells.length) return { ok: false };
    [nb.cells[i], nb.cells[j]] = [nb.cells[j], nb.cells[i]];
    commit(nb, origin, [id]);
    return { ok: true };
  }],
  ["POST", /^\/api\/nb\/([^/]+)\/run$/, async (req, res, [name]) => {
    const nb = nbOr404(name);
    const { origin, ids, save, note, runs } = await body(req);
    const list = !ids || ids === "all" ? nb.cells.filter((c) => c.type !== "markdown").map((c) => c.id) : ids.map((r) => cellOf(nb, r).id);
    const out = [];
    // Sequential so {{cell:..}} references and judges see the outputs above them.
    for (const id of list) out.push(await runCell(nb, id, origin, { save, note, runs }));
    return out;
  }],
  ["POST", /^\/api\/nb\/([^/]+)\/cells\/([\w-]+)\/messages$/, async (req, res, [name, id]) => {
    const nb = nbOr404(name);
    const { origin, role = "user", content = "", at } = await body(req);
    const c = cellOf(nb, id);
    if (!isConv(c)) throw httpError(400, `Cell ${id} is not an LLM cell`);
    const m = { id: `m${c.nextMsg++}`, role: ROLES.includes(role) ? role : "user", content };
    // `at` is a 1-based position; default appends.
    c.messages.splice(at ? Math.max(0, Number(at) - 1) : c.messages.length, 0, m);
    commit(nb, origin, [id]);
    return m;
  }],
  ["PATCH", /^\/api\/nb\/([^/]+)\/cells\/([\w-]+)\/messages\/(\w+)$/, async (req, res, [name, id, mid]) => {
    const nb = nbOr404(name);
    const { origin, role, content } = await body(req);
    const m = msgOf(cellOf(nb, id), mid);
    if (role !== undefined && ROLES.includes(role)) m.role = role;
    if (content !== undefined) m.content = String(content);
    commit(nb, origin, [id]);
    return m;
  }],
  ["DELETE", /^\/api\/nb\/([^/]+)\/cells\/([\w-]+)\/messages\/(\w+)$/, (req, res, [name, id, mid]) => {
    const nb = nbOr404(name);
    const c = cellOf(nb, id);
    const m = msgOf(c, mid);
    c.messages = c.messages.filter((x) => x !== m);
    commit(nb, new URL(req.url, "http://x").searchParams.get("origin"), [id]);
    return { ok: true };
  }],
  ["POST", /^\/api\/nb\/([^/]+)\/cells\/([\w-]+)\/messages\/(\w+)\/move$/, async (req, res, [name, id, mid]) => {
    const nb = nbOr404(name);
    const { origin, to } = await body(req);
    const c = cellOf(nb, id);
    const m = msgOf(c, mid);
    const from = c.messages.indexOf(m);
    const dest = Math.min(Math.max(Number(to) - 1, 0), c.messages.length - 1);
    c.messages.splice(from, 1);
    c.messages.splice(dest, 0, m);
    commit(nb, origin, [id]);
    return { ok: true };
  }],
  ["POST", /^\/api\/nb\/([^/]+)\/cells\/([\w-]+)\/sample$/, async (req, res, [name, id]) => {
    const nb = nbOr404(name);
    const { origin, index } = await body(req);
    const c = cellOf(nb, id);
    const ss = c.lastRun?.samples;
    const i = Number(index);
    if (!ss || !(i >= 0 && i < ss.length)) throw httpError(400, `${id} has no run ${index}`);
    if (ss[i].error) throw httpError(400, `Run ${i + 1} failed: ${ss[i].error}`);
    Object.assign(c.lastRun, { active: i, ...mirror(ss[i]) });
    commit(nb, origin, [id]);
    return c;
  }],
  ["POST", /^\/api\/nb\/([^/]+)\/cells\/([\w-]+)\/reset$/, async (req, res, [name, id]) => {
    const nb = nbOr404(name);
    const { origin } = await body(req);
    const c = cellOf(nb, id);
    const src = c.type === "variant" && nb.cells.find((x) => x.id === c.base);
    if (!src) throw httpError(400, `Cell ${id} is not a variant of an existing cell`);
    Object.assign(c, { model: src.model, effort: src.effort, maxTokens: src.maxTokens, messages: src.messages.map((m) => ({ ...m })), nextMsg: src.nextMsg });
    normalizeMessages(c);
    commit(nb, origin, [id]);
    return c;
  }],
  // Next round: the last output becomes an assistant turn, followed by an empty (or given) user turn.
  ["POST", /^\/api\/nb\/([^/]+)\/cells\/([\w-]+)\/continue$/, async (req, res, [name, id]) => {
    const nb = nbOr404(name);
    const { origin, content = "" } = await body(req);
    const c = cellOf(nb, id);
    if (!isConv(c) || !c.lastRun?.output) throw httpError(400, `Cell ${id} has no output to continue from`);
    c.messages.push({ id: `m${c.nextMsg++}`, role: "assistant", content: c.lastRun.output });
    c.messages.push({ id: `m${c.nextMsg++}`, role: "user", content });
    commit(nb, origin, [id]);
    return c;
  }],
  // Clearing drops outputs (and execution counts) only; saved runs stay in history.
  ["POST", /^\/api\/nb\/([^/]+)\/clear$/, async (req, res, [name]) => {
    const nb = nbOr404(name);
    const { origin, ids } = await body(req);
    const cells = !ids || ids === "all" ? nb.cells : ids.map((r) => cellOf(nb, r));
    for (const c of cells) {
      if (c.status === "running") continue;
      c.lastRun = null;
      c.execCount = null;
      c.status = "idle";
    }
    commit(nb, origin, cells.map((c) => c.id));
    return { cleared: cells.map((c) => c.id) };
  }],
  ["POST", /^\/api\/nb\/([^/]+)\/cells\/([\w-]+)\/save$/, async (req, res, [name, id]) => {
    const nb = nbOr404(name);
    const { origin, note } = await body(req);
    const rec = saveRun(nb, cellOf(nb, id), note);
    commit(nb, origin, [id]);
    return rec;
  }],
  ["POST", /^\/api\/nb\/([^/]+)\/cells\/([\w-]+)\/restore$/, async (req, res, [name, id]) => {
    const nb = nbOr404(name);
    const { origin, runId } = await body(req);
    const c = cellOf(nb, id);
    const run = readRun(nb, runId);
    Object.assign(c, pick(run.config ?? {}));
    if (isConv(c)) {
      // Runs saved before conversations existed only have system/prompt.
      if (!run.config?.messages) c.messages = [...(run.config?.system ? [{ role: "system", content: run.config.system }] : []), { role: "user", content: run.config?.prompt ?? "" }];
      normalizeMessages(c);
    }
    c.lastRun = { ...run, savedId: run.id };
    delete c.lastRun.targets;
    c.execCount = run.execCount;
    c.status = run.error ? "error" : "idle";
    commit(nb, origin, [id]);
    return c;
  }],
  ["GET", /^\/api\/nb\/([^/]+)\/runs$/, (req, res, [name]) =>
    listRuns(nbOr404(name), new URL(req.url, "http://x").searchParams.get("cell"))],
  ["GET", /^\/api\/nb\/([^/]+)\/runs\/([\w-]+)$/, (req, res, [name, runId]) => readRun(nbOr404(name), runId)],
  ["GET", /^\/api\/events$/, (req, res) => {
    const nb = new URL(req.url, "http://x").searchParams.get("nb");
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write(": hi\n\n");
    const client = { nb, res };
    clients.add(client);
    req.on("close", () => clients.delete(client));
    return undefined;
  }],
];

export function startServer() {
  if (!listNotebooks().length) create("scratch");
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    try {
      // Writes must be JSON from this page or a non-browser client (the CLI sends no Origin).
      // This blocks form-style cross-site requests, including from sandboxed HTML outputs (Origin: null).
      if (req.method !== "GET") {
        const okOrigin = !req.headers.origin || [`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`].includes(req.headers.origin);
        if (!okOrigin || !String(req.headers["content-type"] ?? "").startsWith("application/json")) {
          return send(res, 403, { error: "Writes must be JSON requests from the notebook page or the lab CLI" });
        }
      }
      for (const [method, re, handler] of routes) {
        const m = req.method === method && url.pathname.match(re);
        if (!m) continue;
        const params = m.slice(1).map(decodeURIComponent);
        // Cell routes accept a name wherever they take an id.
        if (/^\/api\/nb\/[^/]+\/cells\/[^/]+/.test(url.pathname)) {
          const c = load(params[0]) && findCell(load(params[0]), params[1]);
          if (c) params[1] = c.id;
        }
        const out = await handler(req, res, params);
        if (out !== undefined && !res.headersSent) send(res, 200, out);
        return;
      }
      send(res, 404, { error: "not found" });
    } catch (e) {
      send(res, e.status ?? 500, { error: e.message });
    }
  });
  server.listen(PORT, "127.0.0.1", () => console.log(`llm-lab notebook on http://localhost:${PORT}`));
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) startServer();

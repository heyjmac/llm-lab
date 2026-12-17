#!/usr/bin/env node
// `lab` CLI: drives the notebook through the server, so every change shows up live in the browser.
import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.LAB_PORT || 7878);
const BASE = `http://127.0.0.1:${PORT}`;

function parseArgs(argv) {
  const pos = [], opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { pos.push(a); continue; }
    const [k, v] = a.slice(2).split(/=(.*)/s);
    opts[k] = v ?? (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[++i] : true);
  }
  return { pos, opts };
}

let JSON_OUT = false;
let LAST = null; // --json prints the command's last API response
async function api(method, url, body) {
  const res = await fetch(BASE + url, {
    method,
    headers: { "content-type": "application/json" },
    body: body ? JSON.stringify({ origin: "cli", ...body }) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  LAST = data;
  return data;
}

async function ensureServer() {
  try { await fetch(`${BASE}/api/meta`); return; } catch {}
  const log = fs.openSync(path.join(ROOT, "server.log"), "a");
  spawn(process.execPath, [path.join(ROOT, "server.mjs")], { detached: true, stdio: ["ignore", log, log] }).unref();
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try { await fetch(`${BASE}/api/meta`); return; } catch {}
  }
  throw new Error("Server did not start; see server.log");
}

// Fields shared by add/edit; *-file variants read the value from disk.
function cellFields(opts) {
  const f = {};
  for (const k of ["title", "name", "type", "model", "effort", "maxTokens", "system", "prompt", "messages", "labels", "targets", "source", "base", "view", "runs"]) {
    if (opts[`${k}-file`]) f[k] = fs.readFileSync(opts[`${k}-file`], "utf8");
    else if (opts[k] !== undefined) f[k] = opts[k];
  }
  for (const k of ["showStats", "thinking"]) if (opts[k] !== undefined) f[k] = opts[k] !== "false" && opts[k] !== false;
  return f;
}

const short = (s, n = 90) => {
  const one = String(s ?? "").replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
};

function statsLine(st) {
  if (!st) return "";
  return [st.model, `${st.tokensIn}→${st.tokensOut} tok`, `${st.latencyMs}ms`, st.costUsd != null ? `$${st.costUsd.toFixed(4)}` : null, st.stopReason]
    .filter(Boolean).join(" · ");
}

function printCell(c, full) {
  const head = `[${c.status === "running" ? "*" : c.execCount ?? " "}] ${c.id}${c.name ? ` (${c.name})` : ""} ${c.type}${c.base ? ` of ${c.base}` : ""}${c.title ? ` "${c.title}"` : ""}${c.model ? ` · ${c.model}` : ""}${c.effort ? `/${c.effort}` : ""}`;
  console.log(head);
  if (c.trace) console.log(`  trace: ${c.trace.url}`);
  if (c.type === "markdown") return console.log(full ? c.source : `  ${short(c.source)}`);
  if (c.type === "judge") {
    console.log(`  labels: ${c.labels.join(", ")} · targets: ${c.targets.length ? c.targets.join(", ") : "all llm cells"}${c.showStats ? " · showing cost & latency" : ""}`);
    console.log(full ? `--- rubric\n${c.prompt}` : `  rubric: ${short(c.prompt)}`);
  } else {
    c.messages.forEach((m, i) => console.log(full
      ? `--- ${i + 1}. ${m.id} ${m.role}\n${m.content}`
      : `  ${i + 1}. ${m.id} ${m.role.padEnd(9)} ${short(m.content)}`));
  }
  const r = c.lastRun;
  if (!r) return;
  if (r.error) return console.log(`  ERROR: ${r.error}`);
  if (r.samples?.length > 1) {
    r.samples.forEach((sm, i) => console.log(`  ${i === r.active ? "▸" : " "} run ${i + 1}: ${sm.error ? `ERROR ${sm.error}` : `${statsLine(sm.stats)} — ${short(sm.output, 90)}`}`));
    if (r.summary) console.log(`  ${r.summary.runs} runs · avg ${r.summary.avgLatencyMs}ms${r.summary.totalCostUsd != null ? ` · total $${r.summary.totalCostUsd.toFixed(4)}` : ""} · ▸ = run in use (lab sample <cell> <n>)`);
  }
  if (c.type === "judge" && r.judgments) {
    for (const j of r.judgments) {
      const ts = j.targetStats ?? {};
      const extra = c.showStats || full ? `  [${ts.tokensIn ?? "?"}→${ts.tokensOut ?? "?"} tok, ${ts.latencyMs ?? "?"}ms, ${ts.costUsd != null ? `$${ts.costUsd.toFixed(4)}` : "$?"}]` : "";
      console.log(`  ${j.target}${j.targetName ? ` (${j.targetName})` : ""}${j.sample != null ? ` run ${j.sample + 1}` : ""}: ${j.label ?? "ERROR"}${extra}${j.reason || j.error ? ` — ${full ? (j.reason ?? j.error) : short(j.reason ?? j.error, 120)}` : ""}`);
    }
  } else if (full) console.log(`${r.thinking ? `--- thinking\n${r.thinking}\n` : ""}--- output\n${r.output}`);
  else console.log(`  → ${short(r.output, 140)}`);
  console.log(`  ${statsLine(r.stats)}${r.recorded ? " · recorded" : r.savedId ? ` · saved ${r.savedId}` : " · unsaved"}${c.stale ? " · STALE (edited since this run)" : ""}`);
}

function printStatus(st, { brief } = {}) {
  const ref = (c) => c.name ? `${c.id} (${c.name})` : c.id;
  if (!brief) {
    console.log(`notebook ${st.notebook}`);
    for (const c of st.cells) {
      const state = c.error ? "error" : !c.ran ? "not run" : c.recorded ? "recorded" : c.stale ? "STALE" : "ok";
      const counts = c.counts ? " " + Object.entries(c.counts).map(([k, v]) => `${k}:${v}`).join(" ") : "";
      console.log(`  ${ref(c).padEnd(18)} ${c.type.padEnd(8)} ${state.padEnd(8)} ${c.saved ? "saved " : "      "}${c.stats ? statsLine(c.stats) : ""}${counts}`);
    }
  }
  if (st.goal) {
    console.log(`goal: ${st.goal.text}${st.judge ? `  [judge ${st.judge}]` : ""}`);
    for (const ch of st.checks) console.log(`  ${ch.ok ? "✓" : "✗"} ${ch.check}  (now ${ch.value == null ? "n/a" : typeof ch.value === "number" ? +ch.value.toFixed(4) : ch.value})`);
    console.log(st.met === true ? "  GOAL MET" : st.met === false ? "  goal not met" : "  (no measurable checks; add --judge/--pass-rate)");
  }
  if (st.next.length) {
    console.log("next:");
    for (const n of st.next) console.log(`  - ${n}`);
  }
}

// Line diff (LCS after trimming shared ends) printed in unified style with 3 lines of context.
function printDiff(a, b) {
  const A = a === "" ? [] : a.split("\n"), B = b === "" ? [] : b.split("\n");
  let p = 0;
  while (p < A.length && p < B.length && A[p] === B[p]) p++;
  let ea = A.length, eb = B.length;
  while (ea > p && eb > p && A[ea - 1] === B[eb - 1]) { ea--; eb--; }
  const mA = A.slice(p, ea), mB = B.slice(p, eb), ops = [];
  for (let i = 0; i < p; i++) ops.push([" ", A[i]]);
  if (mA.length * mB.length > 4e6) { mA.forEach((t) => ops.push(["-", t])); mB.forEach((t) => ops.push(["+", t])); }
  else {
    const L = Array.from({ length: mA.length + 1 }, () => new Uint32Array(mB.length + 1));
    for (let i = mA.length - 1; i >= 0; i--) for (let j = mB.length - 1; j >= 0; j--) L[i][j] = mA[i] === mB[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    let i = 0, j = 0;
    while (i < mA.length || j < mB.length) {
      if (i < mA.length && j < mB.length && mA[i] === mB[j]) { ops.push([" ", mA[i++]]); j++; }
      else if (i < mA.length && (j >= mB.length || L[i + 1][j] >= L[i][j + 1])) ops.push(["-", mA[i++]]);
      else ops.push(["+", mB[j++]]);
    }
  }
  for (let k = ea; k < A.length; k++) ops.push([" ", A[k]]);
  let shown = -1;
  ops.forEach((o, i) => {
    const near = ops.slice(Math.max(0, i - 3), i + 4).some((x) => x[0] !== " ");
    if (!near) return;
    if (shown >= 0 && i > shown + 1) console.log("  …");
    console.log(`${o[0]} ${o[1]}`);
    shown = i;
  });
  if (!ops.some((o) => o[0] !== " ")) console.log("  (identical)");
}

const HELP = `lab — LLM notebook CLI (UI: http://localhost:${PORT}). Agents: read AGENTS.md first.

  lab status                         goal, cell states, and suggested next steps (start here)
  lab goal "<text>" [--judge <cell>] [--pass-rate 0-1] [--max-cost USD] [--max-latency ms] | lab goal --clear
  lab log "<note>"                   append to the notebook's "log" markdown cell
  lab diff <a> <b> [--output]        line diff of two cells' messages (or last outputs)
  lab rename <cell> <name>           name a cell; names work anywhere an id does ("" clears)
  lab rm-run <runId>                 delete a saved run (moved to trash/)

  lab open                           open the notebook UI
  lab nbs | lab new-nb <name>        list / create notebooks
  lab rm-nb <name>                   delete a notebook (moved to trash/ with its runs)
  lab cells                          list cells (compact)
  lab show <id>                      full cell + output
  lab add <llm|judge|markdown> [--after id] [fields]
  lab add variant --base <id>        copy of an LLM cell, shown as a diff against it
  lab reset <id>                     reset a variant to its base
  lab trace-spans <url|traceId> [--env staging]          list a trace's LLM spans
  lab import-trace <url|traceId> [--env staging] [--span id] [--after id]
                                     load an LLM span (default: the URL's #span, else the last) as a cell
  lab edit <id> [fields]
  lab rm <id> | lab move <id> up|down
  lab msg add <id> <system|user|assistant> [--content ..|--content-file f] [--at N]
  lab msg edit <id> <m#|N> [--role ..] [--content ..|--content-file f]
  lab msg rm <id> <m#|N> | lab msg move <id> <m#|N> <toN>
  lab continue <id> [--content "next user turn"]   output → assistant turn + new user turn
  lab run <id...|all> [--save] [--note "what changed"] [--runs N]   N parallel runs (default 1; only when asked)
  lab sample <id> <n>                pick which parallel run feeds refs, continue and diffs
  lab save <id> [--note ...]         save the cell's last run to history
  lab clear <id...|all>              clear outputs (saved runs are kept)
  lab runs [--cell id]               saved history
  lab run-show <runId>               one saved run
  lab restore <id> <runId>           load a saved run back into a cell

fields: --title --model (claude-opus-5-5 | openai:gpt-5 …) --effort --maxTokens
        --messages-file f.json ([{role, content}], replaces the conversation)
        add llm only: --system/--system-file --prompt/--prompt-file (shorthand for a 2-message conversation)
        judge: --prompt (rubric) --labels a,b --targets c1,c2    markdown: --source/--source-file
judge: --showStats true|false shows each judged answer's tokens, latency and cost.
prompts can reference other cells with {{cell:c1}} or {{cell:<name>}}.
every command takes --nb <name> (default: most recent) and --json (raw API response).`;

const { pos: [cmd, ...args], opts } = parseArgs(process.argv.slice(2));
JSON_OUT = !!opts.json;
// --json: print each raw API response as JSON and nothing else.
const realLog = console.log;
if (JSON_OUT) console.log = () => {};
const printJson = (d) => realLog(JSON.stringify(d, null, 2));

try {
  if (!cmd || cmd === "help") { console.log(HELP); process.exit(0); }
  if (cmd === "serve") { (await import("./server.mjs")).startServer(); }
  else {
    await ensureServer();
    const meta = await api("GET", "/api/meta");
    const nbName = opts.nb ?? meta.notebooks[0]?.name;
    const nbUrl = `/api/nb/${encodeURIComponent(nbName)}`;
    switch (cmd) {
      case "open": execFileSync("open", [`${BASE.replace("127.0.0.1", "localhost")}/#${nbName}`]); break;
      case "nbs": for (const n of meta.notebooks) console.log(n.name); break;
      case "new-nb": console.log((await api("POST", "/api/notebooks", { name: args[0] })).name); break;
      case "rm-nb": console.log(`moved to ${(await api("DELETE", `/api/nb/${encodeURIComponent(args[0])}`)).trashed}`); break;
      case "reset": printCell(await api("POST", `${nbUrl}/cells/${args[0]}/reset`, {}), false); break;
      case "trace-spans": {
        const t = await api("POST", "/api/trace/spans", { ref: args[0], env: opts.env });
        console.log(`${t.env} trace ${t.traceId}${t.spanId ? ` (URL points at ${t.spanId})` : ""}`);
        for (const s of t.spans) console.log(`  ${s.id}  ${s.timestamp}  ${s.dataset ?? ""}  ${s.name}  ${s.model ?? ""}  ${s.messages} msgs  ${s.tokensIn ?? "?"}→${s.tokensOut ?? "?"} tok`);
        break;
      }
      case "import-trace": {
        const { cell, spans } = await api("POST", `${nbUrl}/import-trace`, { ref: args[0], env: opts.env, spanId: opts.span, after: opts.after });
        console.log(`imported span ${cell.trace.spanId} (${spans.length} LLM spans in trace) → ${cell.trace.url}`);
        printCell(cell, false);
        break;
      }
      case "status": {
        const st = await api("GET", `${nbUrl}/status`);
        if (JSON_OUT) break;
        printStatus(st);
        break;
      }
      case "goal": {
        if (!args.length && !opts.clear && !opts.judge && opts["pass-rate"] === undefined) {
          const st = await api("GET", `${nbUrl}/status`);
          if (!JSON_OUT) console.log(st.goal ? JSON.stringify(st.goal, null, 2) : "No goal set.");
          break;
        }
        const nb = await api("GET", nbUrl);
        const g = opts.clear ? null : {
          text: args.join(" ") || nb.goal?.text,
          judge: opts.judge ?? nb.goal?.judge, passRate: opts["pass-rate"] ?? nb.goal?.passRate,
          maxCostUsd: opts["max-cost"] ?? nb.goal?.maxCostUsd, maxLatencyMs: opts["max-latency"] ?? nb.goal?.maxLatencyMs,
        };
        await api("PATCH", nbUrl, { goal: g });
        if (!JSON_OUT) printStatus(await api("GET", `${nbUrl}/status`));
        break;
      }
      case "log": {
        const nb = await api("GET", nbUrl);
        const entry = `- ${new Date().toISOString().slice(0, 16).replace("T", " ")} ${args.join(" ")}`;
        const log = nb.cells.find((c) => c.name === "log" && c.type === "markdown");
        if (log) await api("PATCH", `${nbUrl}/cells/${log.id}`, { source: `${log.source.trimEnd()}\n${entry}` });
        else {
          const c = await api("POST", `${nbUrl}/cells`, { type: "markdown", name: "log", source: `## Log\n\n${entry}` });
          // The log lives at the top so humans see the history first.
          for (let i = nb.cells.length; i > 0; i--) await api("POST", `${nbUrl}/cells/${c.id}/move`, { dir: "up" });
        }
        if (!JSON_OUT) console.log(entry);
        break;
      }
      case "rename": {
        const c = await api("PATCH", `${nbUrl}/cells/${args[0]}`, { name: args[1] ?? "" });
        if (!JSON_OUT) console.log(`${c.id} is now ${c.name ?? "(unnamed)"}`);
        break;
      }
      case "rm-run": { const r = await api("DELETE", `${nbUrl}/runs/${args[0]}`); if (!JSON_OUT) console.log(`trashed ${r.trashed}`); break; }
      case "diff": {
        const nb = await api("GET", nbUrl);
        const find = (r) => nb.cells.find((c) => c.id === r || c.name === r) ?? (() => { throw new Error(`No cell ${r}`); })();
        const a = find(args[0]), b = find(args[1]);
        if (opts.output) {
          console.log(`--- ${a.name ?? a.id} output\n+++ ${b.name ?? b.id} output`);
          printDiff(a.lastRun?.output ?? "", b.lastRun?.output ?? "");
        } else {
          for (const k of ["model", "effort"]) if ((a[k] ?? "") !== (b[k] ?? "")) console.log(`${k}: ${a[k] ?? "default"} → ${b[k] ?? "default"}`);
          const am = a.messages ?? [], bm = b.messages ?? [];
          const ids = [...new Set([...am.map((m) => m.id), ...bm.map((m) => m.id)])];
          for (const id of ids) {
            const x = am.find((m) => m.id === id), y = bm.find((m) => m.id === id);
            if (x && y && x.content === y.content && x.role === y.role) continue;
            console.log(`@@ ${id} ${x ? x.role : "(none)"} → ${y ? y.role : "(removed)"}`);
            printDiff(x?.content ?? "", y?.content ?? "");
          }
        }
        break;
      }
      case "cells": {
        const nb = await api("GET", nbUrl);
        console.log(`notebook ${nb.name}`);
        for (const c of nb.cells) printCell(c, false);
        break;
      }
      case "show": {
        const cell = (await api("GET", nbUrl)).cells.find((c) => c.id === args[0] || c.name === args[0]);
        if (!cell) throw new Error(`No cell ${args[0]}`);
        LAST = cell;
        printCell(cell, true);
        break;
      }
      case "add": printCell(await api("POST", `${nbUrl}/cells`, { type: args[0] ?? "llm", after: opts.after, ...cellFields(opts) }), false); break;
      case "edit": printCell(await api("PATCH", `${nbUrl}/cells/${args[0]}`, cellFields(opts)), false); break;
      case "rm": await api("DELETE", `${nbUrl}/cells/${args[0]}?origin=cli`); console.log(`removed ${args[0]}`); break;
      case "move": await api("POST", `${nbUrl}/cells/${args[0]}/move`, { dir: args[1] }); break;
      case "msg": {
        const [sub, cell, ref, to] = args;
        const content = opts["content-file"] ? fs.readFileSync(opts["content-file"], "utf8") : opts.content;
        const base = `${nbUrl}/cells/${cell}/messages`;
        if (sub === "add") await api("POST", base, { role: ref, content: content ?? "", at: opts.at });
        else if (sub === "edit") await api("PATCH", `${base}/${ref}`, { role: opts.role, content });
        else if (sub === "rm") await api("DELETE", `${base}/${ref}?origin=cli`);
        else if (sub === "move") await api("POST", `${base}/${ref}/move`, { to });
        else throw new Error("lab msg add|edit|rm|move …");
        printCell((await api("GET", nbUrl)).cells.find((c) => c.id === cell || c.name === cell), false);
        break;
      }
      case "continue": printCell(await api("POST", `${nbUrl}/cells/${args[0]}/continue`, { content: opts.content ?? "" }), false); break;
      case "run": {
        const out = await api("POST", `${nbUrl}/run`, { ids: !args.length || args[0] === "all" ? "all" : args, save: !!opts.save, note: opts.note, ...(opts.runs ? { runs: Number(opts.runs) } : {}) });
        if (JSON_OUT) break;
        for (const c of out.filter(Boolean)) { printCell(c, !!opts.full); console.log(); }
        printStatus(await api("GET", `${nbUrl}/status`), { brief: true });
        break;
      }
      case "sample": {
        const c = await api("POST", `${nbUrl}/cells/${args[0]}/sample`, { index: Number(args[1]) - 1 });
        if (!JSON_OUT) printCell(c, false);
        break;
      }
      case "clear": {
        const r = await api("POST", `${nbUrl}/clear`, { ids: !args.length || args[0] === "all" ? "all" : args });
        if (!JSON_OUT) console.log(`cleared ${r.cleared.join(", ") || "nothing"} (saved runs are kept)`);
        break;
      }
      case "save": console.log(`saved ${(await api("POST", `${nbUrl}/cells/${args[0]}/save`, { note: opts.note ?? "" })).id}`); break;
      case "runs": {
        for (const r of await api("GET", `${nbUrl}/runs${opts.cell ? `?cell=${opts.cell}` : ""}`)) {
          const counts = r.counts ? " " + Object.entries(r.counts).map(([k, v]) => `${k}:${v}`).join(" ") : "";
          console.log(`${r.id}  ${r.cellType}  ${statsLine(r.stats)}${counts}${r.note ? `  "${r.note}"` : ""}`);
        }
        break;
      }
      case "run-show": console.log(JSON.stringify(await api("GET", `${nbUrl}/runs/${args[0]}`), null, 2)); break;
      case "restore": printCell(await api("POST", `${nbUrl}/cells/${args[0]}/restore`, { runId: args[1] }), false); break;
      default: console.log(HELP); process.exit(1);
    }
    if (JSON_OUT) printJson(LAST);
  }
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exit(1);
}

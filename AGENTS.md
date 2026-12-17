# llm-lab for agents

llm-lab is a notebook for testing LLM prompts. A person watches and edits it at http://localhost:7878. You drive the same notebook through the `lab` CLI. Every change either of you makes shows up live for the other, and anything a person can do in the page, you can do from the CLI.

Run everything from this directory: `node lab.mjs <command>`. Any command starts the server if it is down. Add `--json` to get the raw API response instead of text. Add `--nb <name>` to work on a notebook other than the most recently changed one.

## Start every session with `lab status`

It prints the goal, every cell's state (ok, STALE, error, not run), and a `next:` list of concrete commands. `lab run` prints the same goal check and next steps after each run. Follow them unless you have a better reason.

## The model

- **Notebook.** An ordered list of cells, plus an optional **goal**. It is autosaved.
- **Cell types:**
  - `llm`: an ordered conversation of `system`, `user` and `assistant` messages, plus a model and an effort level. The last message must be `user`: current models reject assistant prefill.
  - `variant`: a copy of an `llm` cell (`--base <cell>`). The page shows it as a diff against its base. Use variants for experiments, so the baseline stays intact. The two types convert into each other, and both keep their conversation: `lab edit <cell> --type variant --base <other>` makes an `llm` cell a variant of another cell, `lab edit <variant> --type llm` detaches it, and `lab edit <variant> --base <other>` changes what it is compared against.
  - `judge`: classifies other cells' latest outputs into `--labels` (default `pass,fail`) using a rubric (`--prompt`). `--targets` picks which cells it judges (default: every llm and variant cell). `--showStats true` adds each judged answer's tokens, latency and cost.
  - `markdown`: notes. A markdown cell named `log` is the experiment log (`lab log`).
- **Ids and names.** Every cell has an id (`c3`). A person, or you, can give it a name (`lab rename c3 judge`). Either works anywhere a cell is expected: commands, `--base`, `--targets`, and `{{cell:<id|name>}}` references, which insert that cell's latest output into a message. Renaming a cell rewrites references that used the old name.
- **Runs.** A run replaces the cell's output and is temporary until saved. `lab save <cell> --note "…"`, or `lab run … --save --note "…"`, writes the rendered conversation, the output and the stats to history. `lab runs` lists history, `lab run-show <id>` shows one run, and `lab restore <cell> <id>` puts a saved run back into its cell.
- **HTML outputs.** When an output is an HTML document, starts with markup, or contains fenced html blocks, the page renders it in a sandboxed frame. A mixed answer shows as alternating text and frames: prose, chart, prose. The frame can run scripts and load images, fonts and the CDN scripts from cdn.jsdelivr.net, cdnjs.cloudflare.com and unpkg.com, but it can't make network requests or reach the page. Set the view with `lab edit <cell> --view html|text|auto`. To get a visual result, ask the model in the system message for "only a single self-contained HTML document". You read the HTML source with `lab show`; the person sees it rendered.
- **Thinking.** `--thinking true` on an `llm` or variant cell returns the model's reasoning summary with the answer. It's stored as `lastRun.thinking`, printed by `lab show`, and shown collapsed above the output. It is a summary, not the raw chain of thought. The model reasons, and you pay for it, whether or not this is on. Judges and `continue` use only the answer, never the thinking.
- **Parallel runs.** A cell's `runs` (default 1), or `lab run <cell> --runs N` for a single run, executes the conversation N times at once. The output gets one tab per run. The run in use (`lab sample <cell> <n>`) feeds `{{cell:…}}`, `continue` and diffs, and a judge grades every run, so its pass rate measures run-to-run consistency. **Always run once by default. Use more than one run only when the person asks for it**: N runs cost N times as much.
- **Stale.** A cell edited since its last run is STALE. Its output no longer matches its inputs, so rerun it, and then the judge, before drawing conclusions.
- **Goal.** Plain text, plus optional checks against one judge's last run: `--pass-rate` (share of answers with the good label, such as "pass"), `--max-cost` (average USD per judged answer) and `--max-latency` (average ms). `lab status` reports whether the goal is met.

## The loop: work toward the goal

1. **Read the state.** Run `lab status`. If there is no goal, ask the person what good looks like, or propose one, then set it with `lab goal "…" --judge <cell> --pass-rate 1`. Do not iterate without a measurable goal.
2. **Make sure the judge encodes the goal.** Read the rubric (`lab show <judge>`). If the rubric disagrees with the goal, fix the rubric first. Otherwise you will optimize toward the wrong target.
3. **Set a baseline.** Run the cells and the judge, then save the baseline with a note.
4. **Diagnose.** Run `lab show <judge>` to read why each answer failed. Run `lab show <cell>` to see a full conversation and its output.
5. **Change one thing.** Create a variant (`lab add variant --base <best cell> --name <short-name>`) and make one focused edit, using `lab msg edit`, `lab msg add`, `--model` or `--effort`. One change per variant keeps cause and effect readable.
6. **Measure.** Run the variant, then the judge. `lab diff <base> <variant>` shows what you changed, and `lab diff <base> <variant> --output` shows how the answer changed.
7. **Record it.** Save runs worth keeping with a note on what changed and the result. Add one line per iteration to the log: `lab log "v3: dropped the 15-word cap → priority right on 3/3, cost $0.0011"`.
8. **Repeat** until `lab status` says GOAL MET. Then save the winner, summarize in the log what worked and what didn't, and tell the person.

Stop and ask the person instead of looping when:
- the goal seems wrong or contradicts the rubric;
- three iterations in a row bring no improvement;
- costs are adding up: every run calls a paid API, and a judge makes one call per target.

## Working alongside a person

- The person may be editing at the same time. Read a cell (`lab show <cell>`) right before you change it, and change only what your step needs.
- Never edit `notebooks/*.json` or `runs/` directly while the server is running. The server holds the state in memory and will overwrite your edits. Use the CLI or the HTTP API.
- Changing a cell from `llm` or `variant` to `judge` or `markdown` keeps only its user text. Its messages and output are lost, though saved runs survive. Do this only when asked.
- Deletions are recoverable but disruptive. Notebooks (`lab rm-nb`) and saved runs (`lab rm-run`) move to `trash/`. Deleted cells (`lab rm`) are gone, but their saved runs remain. Do not delete a person's cells or notebooks unless they asked.
- Your edits show up in the page tagged "Claude (CLI)", so the person can see what you touched.

## Commands

```
lab status                                    goal, cell states, next steps
lab goal "<text>" [--judge <cell>] [--pass-rate 0-1] [--max-cost USD] [--max-latency ms]
lab goal                                      show the goal;  lab goal --clear  removes it
lab log "<note>"                              append to the log cell (created at the top if missing)

lab nbs | new-nb <name> | rm-nb <name>        list / create / delete (to trash/) notebooks
lab cells                                     every cell, compact
lab show <cell>                               full cell: messages or rubric, output, judgments
lab diff <a> <b> [--output]                   messages (or last outputs) as a unified diff

lab add llm [--name n] [--after <cell>] [--model m] [--effort e] [--system "…"] [--prompt "…"|--prompt-file f]
lab add variant --base <cell> [--name n] [--model m]
lab add judge --prompt "<rubric>" [--labels a,b] [--targets c1,name] [--showStats true]
lab add markdown --source "…"
lab edit <cell> [--title] [--name] [--type llm|judge|markdown] [--model] [--effort] [--maxTokens] [--view html|text|auto] [--thinking true|false]
                [--messages-file f.json] [--prompt (judge rubric)] [--labels] [--targets] [--showStats] [--source]
lab rename <cell> <name>                      "" clears the name
lab rm <cell> | lab move <cell> up|down
lab reset <variant>                           copy the base again, discarding the variant's edits
lab edit <cell> --type variant --base <other> | lab edit <variant> --type llm | lab edit <variant> --base <other>

lab msg add <cell> <system|user|assistant> [--content "…"|--content-file f] [--at N]
lab msg edit <cell> <m#|N> [--role r] [--content "…"|--content-file f]
lab msg rm <cell> <m#|N> | lab msg move <cell> <m#|N> <toN>
lab continue <cell> [--content "next user turn"]     the output becomes an assistant turn, then a new user turn

lab run <cell…|all> [--save] [--note "…"] [--full] [--runs N]   N parallel runs: only when the person asks
lab sample <cell> <n>                         pick which parallel run is in use
lab save <cell> [--note "…"]
lab clear <cell…|all>                         clear outputs; saved runs are kept
lab runs [--cell <cell>] | run-show <runId> | restore <cell> <runId> | rm-run <runId>

lab trace-spans <warehouse URL|traceId> [--env staging]     the trace's LLM calls
lab import-trace <URL|traceId> [--env] [--span id] [--after <cell>] [--name n]
lab open                                      open the page for the person
```

Models: `claude-opus-5-5` (default), `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-fable-5-1`, or `openai:<model>` such as `openai:gpt-5-mini`. `openai:gpt-image-1` (or a `dall-e-*` model) makes an image from the conversation and shows it in the output; image cells cannot be judges. Effort: `low` through `max`, or empty for the model's default.

## Warehouse traces

`import-trace` turns a real LLM call from any environment (dev, staging, prod) into an `llm` cell, with the call's recorded answer as its output. That makes it a natural baseline: create a variant, change the prompt, and diff the output against production.

It uses the person's `warehouse-traces` login. If the command reports that you are not signed in, ask the person to run `warehouse-traces <env> auth` in their own terminal. Never try to authenticate yourself.

Tool results arrive as user turns marked `[tool result]`, and tool definitions are not replayed.

## HTTP API (what the CLI calls)

Base URL `http://127.0.0.1:7878`. Request and response bodies are JSON. Writes must send `content-type: application/json` and no foreign `Origin`; everything else gets a 403. Send `"origin": "<your-agent-name>"` in request bodies so the page can attribute your changes.

| Method and path | What it does |
| --- | --- |
| `GET /api/meta` | Models and notebooks |
| `POST /api/notebooks {name}` | Create a notebook |
| `GET /api/nb/:nb` | Notebook, with a computed `stale` flag on each cell |
| `PATCH /api/nb/:nb {goal}` | Set the goal (`null` clears it) |
| `DELETE /api/nb/:nb` | Delete a notebook (moved to `trash/`) |
| `GET /api/nb/:nb/status` | Goal checks and next steps |
| `POST /api/nb/:nb/cells {type, after?, name?, …fields}` | Add a cell |
| `PATCH /api/nb/:nb/cells/:cell {…fields}` | Edit a cell, including `name` and `type` |
| `DELETE /api/nb/:nb/cells/:cell` | Delete a cell |
| `POST /api/nb/:nb/cells/:cell/move {dir}` | Move a cell `up` or `down` |
| `POST/PATCH/DELETE /api/nb/:nb/cells/:cell/messages[/:mid]` | Add, edit or remove a message |
| `POST /api/nb/:nb/cells/:cell/messages/:mid/move {to}` | Move a message to a 1-based position |
| `POST /api/nb/:nb/cells/:cell/continue {content?}` | Start the next round |
| `POST /api/nb/:nb/cells/:cell/reset` | Reset a variant to its base |
| `POST /api/nb/:nb/run {ids: [...] or "all", save?, note?, runs?}` | Run cells (runs = parallel runs, default the cell's setting or 1); returns once they finish |
| `POST /api/nb/:nb/cells/:cell/save {note}` | Save the cell's last run |
| `POST /api/nb/:nb/cells/:cell/sample {index}` | Pick the parallel run in use (0-based) |
| `POST /api/nb/:nb/clear {ids: [...] or "all"}` | Clear outputs (saved runs are kept) |
| `POST /api/nb/:nb/cells/:cell/restore {runId}` | Restore a saved run into the cell |
| `GET /api/nb/:nb/runs[?cell=]` | List saved runs |
| `GET` or `DELETE /api/nb/:nb/runs/:runId` | Read or delete a saved run |
| `POST /api/trace/spans {ref, env?}` | List a trace's LLM spans |
| `POST /api/nb/:nb/import-trace {ref, env?, spanId?, after?}` | Import a span as a cell |
| `GET /api/events?nb=` | Server-sent events: the whole notebook after every change |

`:cell` accepts an id or a name.

# llm-lab

A notebook for testing LLM prompts: write conversations, run them on Claude or OpenAI models, grade the answers with LLM judges, and iterate toward a goal. You work in the browser, and agents such as Claude Code drive the same notebook from the `lab` CLI. Both see each other's changes live.

> Agents: read [AGENTS.md](AGENTS.md). It covers the full CLI and HTTP API and the goal-driven improvement loop.

## Quickstart

You need:
- **Node 22 or newer.**
- **The `usSearchDev` AWS profile**, the same one SD uses for local development. llm-lab reads the dev Anthropic and OpenAI keys from AWS Secrets Manager (`dev_root/doppler`) with it, keeps them in memory, and never writes them to disk. If you've run SD locally with `mise run …`, you already have the profile. To use your own keys instead, export `ANTHROPIC_API_KEY` and/or `OPENAI_API_KEY`.

```sh
git clone https://github.com/time-loop/llm-lab.git
cd llm-lab
npm install
npm link            # optional: puts `lab` on your PATH
lab open            # starts the server on http://localhost:7878 and opens it
```

Without `npm link`, use `node lab.mjs …` in place of `lab …`.

Optional settings:
- **Warehouse traces:** importing them needs your SD checkout. llm-lab looks for `sd/` next to its own folder. Otherwise set `SD_REPO=/path/to/sd`, or point `LAB_WAREHOUSE_CLI` at `agent-skills/warehouse-traces/warehouse-traces.sh`. Sign in once per environment with `warehouse-traces <env> auth`. To import by URL, map warehouse hosts to envs with `LAB_ENV_HOSTS='{"host":"env"}'`.
- **Port and profile:** `LAB_PORT` changes the port (default 7878), and `LAB_AWS_PROFILE` changes the AWS profile.

Before you start:
- **Every run costs money** on the company dev keys. Each cell shows its cost, and the status bar shows the total.
- **Notebooks stay local.** `notebooks/`, `runs/` and `trash/` are git-ignored, because imported production traces contain customer data. Don't commit or share them.
- **Local only.** The server listens on 127.0.0.1 and accepts changes only as JSON requests from its own page or the CLI.

## What's in a notebook

- **LLM cells** hold an ordered conversation: any mix of system, user and assistant messages. Drag the grip, or use the arrows, to reorder. Each cell has its own model, effort, thinking switch and run count.
  - System messages at the top become the system prompt. A system message later in the list is sent where it sits: as a mid-conversation system message for Claude, or a system input item for OpenAI.
  - **Continue** turns the latest answer into an assistant message plus an empty user message, so the next round can be run, edited and replayed.
  - The conversation must end on a user message, because current models reject assistant prefill.
- **Variant cells** start as a copy of an LLM cell (the compare icon on its toolbar, or `lab add variant --base c1`) and show only what differs, GitHub style:
  - per-message line diffs with 3 lines of context, with unchanged runs collapsed;
  - added and removed messages, and model and effort changes.

  The pencil edits a message, removed messages can be restored, and reset copies the base again. On the output, "Diff vs c1" compares the two answers. The cell-type menu turns an LLM cell into a variant of another cell, and back.
- **Judge cells** classify other cells' latest outputs into your labels using a rubric. The judge sees the full conversation and the answer. Tick "show cost & latency" to add each judged answer's tokens, latency and cost, plus averages.
- **Markdown cells** hold notes. A markdown cell named `log` is the experiment log (`lab log "…"`).
- **Goal.** The banner at the top holds what good looks like, plus optional checks against a judge: pass rate, average cost, average latency. It lists the next steps; `lab status` shows the same.
- **Import from the warehouse** (cloud icon, or `lab import-trace <url|traceId>`). Paste a trace URL from any environment (staging works while running locally) and pick an LLM span. It becomes an LLM cell with the span's messages and model, and the recorded answer as its output. Tool results come in as user turns marked `[tool result]`, and tool definitions are not replayed.

## Running and reading results

- **Live output.** Text, thinking and an HTML preview stream into the cell while it runs.
- **HTML outputs** render in the cell: a full document, an output that starts with markup, or fenced html blocks. Mixed answers show as text and frames in order. Text/HTML switches views, and the expand button opens it large. The frame is sandboxed: scripts run, but it has no network access and can't reach the notebook.
- **Thinking.** Tick "thinking" to get the model's reasoning summary above its answer.
- **Parallel runs.** Set ×N on a cell, or `lab run c1 --runs 3`, to run it N times at once. The output gets a tab per run, and judges grade each run. The default is 1.
- **Names.** Click a cell's id chip (c3) to name it. Names work in `{{cell:…}}`, judge targets, variant bases and every CLI command. `{{cell:c1}}` in any message inserts c1's latest output.
- **Saving.** Runs are temporary until you save them. **Save run** writes the rendered conversation, the output and the stats (tokens, latency, cost, stop reason) to `runs/<notebook>/`. History can reopen a saved run or restore it into its cell.
- **Clearing.** The eraser on a cell clears its output; the clear-all button clears every output (`lab clear <cell…|all>`). Saved runs are kept.
- **Housekeeping.** Notebooks autosave to `notebooks/<name>.json`. Deleting one (folder icon, or `lab rm-nb <name>`) moves it and its saved runs to `trash/`. Text boxes grow to 360px, then scroll; drag a corner to resize.

Keys: Shift+Enter runs, ⌘S saves the run, Enter edits, Esc leaves the editor, ↑/↓ or j/k move, b adds an LLM cell, m adds a markdown cell.

## CLI

```sh
lab                                           # help; any command starts the server if it is down
lab status                                    # goal, cell states, next steps
lab cells | show c1
lab add llm --model openai:gpt-5 --system "..." --prompt-file p.md --after c2
lab msg add c1 system --content "..." --at 2
lab msg edit c1 m3 --content-file turn.md | msg move c1 m3 1 | msg rm c1 m3
lab continue c1 --content "follow-up question"
lab run all --save --note "tighter rubric"
lab runs | run-show <id> | restore c1 <id>
lab add variant --base c1 | reset c6 | diff c1 c6 --output
lab goal "..." --judge judge --pass-rate 1
lab trace-spans <url> | import-trace <url> [--span id]
lab rm-nb <name>
```

Every command takes `--nb <name>`, and `--json` for raw output. See [AGENTS.md](AGENTS.md) for the full reference.

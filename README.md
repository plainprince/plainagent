# PlainAgent — Multi-Model Agent Orchestration System

PlainAgent is a sophisticated coding agent system with a **two-model pipeline**:

1. **Prompt Improvement** — A small/cheap model first analyzes and enriches your prompt
2. **Orchestration** — A powerful model coordinates specialized sub-agents to get the work done

It runs as either a keyboard-driven Ink TUI (with sessions, undo/redo, live feedback, and Cline OAuth) or as a one-shot CLI invocation from a prompt, file, or stdin pipe.

## Architecture

```
User Prompt → [Prompt Improver] → [Orchestrator] → Sub-agents → Result
                    │                    │
              small model            small model
                    │                    │         ↘
         Reads files, resolves       Spawns Readers,   [Escalation]
         @file refs, asks            Thinkers, Workers   switch_to_big_model
         clarifying questions            │               switch_to_small_model
                                         ▼
                                    Good model
                                    (shared by all sub-agents)
```

### Prompt Improver (small model)
- Reads and resolves `@file:path` references
- Explores the codebase for context (read-only tools only)
- Asks **clarifying** questions via `ask_human` when the request is genuinely too vague
- Emits a structured enriched prompt with `## Relevant files` and `## Approach`

### Orchestrator (small by default, escalates on demand)
- Delegates by default — keeps its own context slimmer
- Spawns **Reader** sub-agents for read-only exploration
- Spawns **Thinker** sub-agents for research + sandboxed code experiments
- Spawns **Worker** sub-agents for all writes, edits, deletes, and shell commands
- Uses `ask_human` only for true clarification
- **Escalation tools** — `switch_to_big_model` / `switch_to_small_model` relaunch the orchestrator on the other tier mid-run without losing context
- Auto-retries transient API errors (429/503/timeout) with exponential backoff: 5s → 20s → 60s
- Heavy lifting flows through sub-agents; trivial reads can stay on the orchestrator

### TUI (interactive mode only)
- Phase indicator: `Files → Improving → Orchestrating → Done`
- Live activity log with token usage and a context-window bar at the bottom
- Inline `@` file picker — type `@` to browse, no paths to memorize
- Multiline prompt input with `/` command suggestions and persistent history
- Mid-run feedback mode (Esc → redirect the running agent)
- Confirmation panel for `/undo` and `/redo`
- Session history browser (`/sessions`) — re-open past runs and keep appending

### @File Reference System
```
@file:path/to/file.js                        → Whole file
@file:path/to/file.js:42                     → Line 42
@file:path/to/file.js:42:10                  → Line 42, char 10
@file:path/to/file.js:20-45                  → Lines 20-45
@file:path/to/file.js:20:5-45:10             → Line 20, char 5 to Line 45, char 10
@file:"path/with spaces/file.js"             → File with spaces
```

You can either type these references manually **or** press `@` in the prompt to open the inline file picker. Line-range info is preserved through prompt improvement so it reaches the Worker that actually edits the file.

## Usage

### Interactive TUI Mode (keyboard-only)
```bash
bun run index.js
```

Opens the Ink-based terminal UI. Everything is keyboard-driven.

**Slash commands:**

| Command | Description |
|---------|-------------|
| `/model` | Open the model/provider picker (persisted to `~/.plainagent/config.json`) |
| `/new` / `/clear` | Start a fresh session |
| `/history` / `/sessions` | Browse and re-open past sessions for this directory |
| `/undo` | Undo the last Worker batch (write/edit/delete/run) |
| `/redo` | Redo a previously undone operation |
| `/bye` / `/quit` / `/exit` | Exit PlainAgent |
| `/help` | Show in-app help |

**Inline features:**
- Type `@` to open the file picker; arrow keys to navigate, Enter inserts `@file:relative/path`
- Type `/` to see live command suggestions
- `Ctrl+P` / `Ctrl+N` cycle through your prompt history (50 entries, persisted)
- `Esc` during a run opens a box to redirect the agent with fresh feedback
- `Esc` again during feedback stops the run cleanly (no error log spam)
- On macOS, **Option+Enter** submits the prompt; on Linux/Windows, **Ctrl/Shift+Enter**

### Direct Mode
```bash
bun run index.js "Add error handling to src/api.js @file:src/api.js"
```

Runs the same pipeline with no TUI. Mid-run `ask_human` calls read from stdin.

### Pipe Mode
```bash
cat prompt.txt | bun run index.js
```

## Configuration

Configuration resolves in this order: **persistent file** (`~/.plainagent/config.json`) → **environment variables** → **defaults**. The in-TUI `/model` picker writes back to the persistent file.

| Variable | Default | Description |
|----------|---------|-------------|
| `PLAINAGENT_GOOD_PROVIDER` | `cline` | Provider for the "good" (sub-agent + escalation) model |
| `PLAINAGENT_GOOD_MODEL` | `anthropic/claude-sonnet-4.6` | Model ID for the good model |
| `PLAINAGENT_SMALL_PROVIDER` | `cline` | Provider for the small (improver + orchestrator-default) model |
| `PLAINAGENT_SMALL_MODEL` | `google/gemini-3-flash-preview` | Model ID for the small model |
| `PLAINAGENT_API_KEY` | — | Shared API key |
| `PLAINAGENT_CWD` | `process.cwd()` | Working directory |
| `PLAINAGENT_MAX_ITERATIONS` | `25` | Max agent iterations (sub-agents are capped lower) |

Provider-specific overrides also work: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY`.

The default `cline` provider uses an **OAuth device flow** — the first run prints a verification URL and a short user code, then refreshes the token silently on every subsequent run. To use a raw provider instead, set `PLAINAGENT_*_PROVIDER` to `anthropic`/`openai`/`google` and supply the matching API key.

## Agent Types

### Reader Sub-agents
- **Tools**: `read_file`, `list_directory`, `search_codebase`
- **Role**: Read-only exploration of the codebase
- **Model**: runs on the **good model** for harder pattern-finding
- **Cannot**: write or edit anything

### Thinker Sub-agents
- **Tools**: `read_file`, `list_directory`, `search_codebase`, `web_search`, `code_interpreter`, `call_better_model`
- **Role**: research, library/API lookups, design questions, sandboxed code experiments
- **Model**: good model
- **Cannot**: edit files

### Worker Sub-agents
- **Tools**: `read_file`, `list_directory`, `write_file`, `edit_file`, `delete_file`, `run_command`, `call_better_model`
- **Role**: implementation — only sub-agent allowed to mutate the filesystem or run shell commands
- **Model**: good model
- **Behavior**: every mutation is piped through the **UndoTracker**, so `/undo` reverses an entire operation batch in one shot (not keystroke-by-keystroke)

### Q&A Bridge (`call_better_model`)
When a sub-agent is stuck, it can invoke this tool to ask the good model a focused question without losing its loop. The bridge result is appended to the sub-agent's context so it can pivot cleanly.

### Orchestrator-level tools (kept minimal)
- `delegate_to_reader` / `_thinker` / `_worker` — the primary delegation surface
- `ask_human` — true clarification only (not for trivial confirmation)
- `read_file`, `list_directory`, `search_codebase`, `web_search`, `code_interpreter` — for trivial single-call lookups where spinning up a sub-agent is overkill
- `switch_to_big_model` / `switch_to_small_model` — relaunches the orchestrator on the other tier with full context

## Human-in-the-Loop

A single source of truth lives in `src/agents/hitl-state.js`:

- **Clarification** (during prompt improvement): the prompt-improver may call `ask_human` when the request is genuinely too vague. The TUI pops a yellow input box; your answer is injected into the next model call and folded into the improved prompt.
- **Feedback** (during orchestration): press `Esc` to redirect the running orchestrator with new instructions. The agent continues with your feedback in place — no restart.
- **Stop**: press `Esc` again while in feedback mode, or send empty + Esc in direct mode, to abort the run cleanly.

All Worker writes flow through the built-in `UndoTracker` (capped at 100 entries, 1 MB per file for inline snapshots). Use `/undo` and `/redo` after a run completes.

## Sessions

Every run is recorded in `~/.plainagent/sessions.db` (`bun:sqlite`, WAL mode):

- The raw prompt text, every tool call (input, output, error, duration, sub-agent attribution)
- Phase artifacts: improved prompt, context, approach, final result
- Events stream for resumable re-hydration

`/sessions` (alias: `/history`) opens a browser scoped to the current directory. Pick a past entry to re-open it — the entire log (improved prompt, every delegation, final result) is re-hydrated and you can keep appending to the same `session_id`.

## Project Structure

```
plainagent/
├── index.js                              # Entry point: TUI / direct / pipe mode
├── package.json
├── src/
│   ├── config.js                         # Layered config (persistent > env > defaults)
│   ├── state.js                          # Global on-disk state helper
│   ├── auth/
│   │   └── index.js                      # Cline OAuth device flow + silent token refresh
│   ├── agents/
│   │   ├── prompt-improver.js            # Small-model prompt enrichment
│   │   ├── orchestrator.js               # Small-default, big-escalation orchestrator
│   │   ├── subagent-manager.js           # spawnReader / spawnThinker / spawnWorker
│   │   ├── qa-bridge.js                  # call_better_model tool
│   │   ├── hitl-state.js                 # Pending feedback + interrupt/stop flags
│   │   └── prompts/                      # All system prompts as .md files
│   │       ├── loader.js                 # Preload + sync cache for spawners
│   │       ├── prompt-improver.md
│   │       ├── orchestrator-small.md
│   │       ├── orchestrator-big.md
│   │       ├── orchestrator-guidance.md
│   │       ├── subagent-reader.md
│   │       ├── subagent-thinker.md
│   │       └── subagent-worker.md
│   ├── tools/
│   │   ├── file-reference.js             # @file parsing
│   │   ├── file-tools.js                 # read_file / list_directory / search_codebase
│   │   ├── write-tools.js                # write / edit / delete / run_command
│   │   ├── undo-tracker.js               # Undo/redo over Worker mutation batches
│   │   ├── web-search.js
│   │   └── sandbox.js                    # Sandboxed code-interpreter tool
│   ├── tui/
│   │   ├── app.jsx                       # Main Ink app: phase indicator + activity log
│   │   ├── prompt-input.jsx              # Multi-line input, @ picker, / suggestions
│   │   ├── feedback-input.jsx            # Mid-run feedback / clarification box
│   │   ├── model-picker-data.js          # Cline catalog fetchers
│   │   └── logo.jsx
│   ├── storage/
│   │   └── sessions-db.js                # bun:sqlite session persistence
│   └── utils/
│       ├── model-context.js              # model → context-window lookup
│       └── hash.js                       # blake3 hashing for undo snapshots
└── README.md
```

## Prompts (experimental) — contributors wanted

The prompts in `src/agents/prompts/` are **the brain of the system**. They decide when the orchestrator escalates, how aggressively the improver searches, what the Worker considers "close enough" before editing, and which sub-agent handles which class of task. Touch the right `.md` and the behavior of every run changes.

They are also **very experimental**. The current set was written fast, tested against a handful of real workflows, and hand-tuned. Rough edges you'll notice quickly:

- The orchestrator occasionally asks the user when it should just decide.
- The improver over-reads on small tasks and under-reads on big ones.
- Worker sub-agents sometimes re-write an `## Approach` section from scratch instead of trusting what the improver already produced.
- The Reader is unreliable when asked for "the smallest set of files that explains X" — it tends to dump everything it finds.
- `call_better_model` invocations are noisier than they need to be.

**We need contributors.** Concretely:

- New prompt **variants** A/B-tested against the current ones.
- Real task transcripts that show where a prompt failed + a proposed patch.
- Better tool descriptions: when to *escalate* vs *delegate*; when to *stop reading and start doing*.
- Opinions on whether the orchestrator should default to small or big.

To contribute a prompt change, open a PR that touches **a single `.md` file** and includes a before/after transcript for the same task. Don't bundle unrelated prompt edits — the failure modes are much easier to bisect when changes are isolated.

## Key Design Decisions

- **No TypeScript** — pure JavaScript with JSDoc comments
- **Bun runtime** — fast execution, native JSX support, `bun:sqlite` for sessions, no transpile step
- **Ink TUI** — React-based terminal UI for rich interactivity
- **Two-model architecture** — cheap model improves; expensive model orchestrates and is shared across all sub-agents
- **Sub-agents share the good model** — they need real capability to implement; super-cheap sub-agents just fail
- **Orchestrator delegates by default** — keeps its own context small and lets Reader/Thinker/Worker specialize
- **Inline model escalation** — `switch_to_big_model` lets the small orchestrator hand off cleanly mid-task without losing context
- **Q&A Bridge** — sub-agents can ask the better model a single focused question without losing their loop
- **Undo is per-run, not per-tool** — batches of Worker mutations undo as one logical operation
- **In-TUI model picker** — provider/model overrides survive across runs via the persistent config file

## Requirements

- **Bun** 1.x (recommended) or **Node.js** 22+
- API key for at least one LLM provider, **or** a Cline account (default — OAuth device flow on first run)

## License

[Apache-2.0](./LICENSE) — see the `LICENSE` file for the full text.

In short: a permissive license. You can use, modify, and distribute this software (including commercially) with very few restrictions. Derivative works do **not** need to be open-sourced, but must include the license, state any changes you made, and not use the project name or contributors' names to endorse your derivative without permission.

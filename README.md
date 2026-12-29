# pi-interactive-subagents

Async subagents for [pi](https://github.com/badlogic/pi-mono), running in tmux panes. Spawn a sub-agent, keep working in the main session, and get the result steered back when it finishes. Fully non-blocking.

**my personal fork of a tmux-only fork.** See [Acknowledgements](#acknowledgements) for the upstream projects.

## How it works

`subagent()` returns immediately. The sub-agent runs in its own tmux pane — a right split off the parent pi pane, so pane creation never steals keyboard focus. A live widget above the input tracks every running sub-agent, and when one finishes, its result is steered into the main session as a notification that triggers a new turn.

```
╭─ Subagents ──────────────────────────── 2 running ─╮
│ 00:23  scout      active · bash 7m                 │
│ 00:45  scout-2    waiting 2m                       │
╰────────────────────────────────────────────────────╯
```

Spawn several in parallel — they run concurrently and steer results back independently as each finishes.

Panes are kept evenly sized: the extension re-applies an `even-horizontal` layout after every spawn and exit (debounced). The layout is a single constant, `SUBAGENT_TMUX_LAYOUT` in `pi-extension/subagents/tmux.ts` — change it to any named tmux layout (`main-vertical`, `tiled`, …).

If your shell startup is slow and launch commands get dropped before the prompt is ready, raise the delay:

```bash
export PI_SUBAGENT_SHELL_READY_DELAY_MS=2500   # default: 500
```

## Tools

| Tool | Description |
| --- | --- |
| `subagent` | Spawn a sub-agent in a dedicated tmux pane (async) |
| `subagent_message` | Message a sub-agent by name — steers it if running, resumes its session if finished; `propagate: true` also forwards the message to every not-yet-started step of the addressed chain |
| `subagent_stop` | Gracefully cancel a running **chain** by name — the current step is asked to wrap up, no later step runs |
| `subagents_list` | List available agent definitions |
| `ask_question` | *(sub-agent sessions only)* Ask the orchestrator a question and wait for the reply |

There is also a `/subagent <agent> <task>` command for spawning directly.

### Spawning

```typescript
subagent({ agent: "scout", task: "Analyze the auth module" });
subagent({ agent: "worker", name: "dark-mode", task: "Implement the dark mode toggle" });
```

| Parameter | Type | Default | Description |
| --------- | ---- | ------- | ----------- |
| `agent` | string | required (single mode) | Which agent to spawn (must be known and permitted) |
| `task` | string | required (single mode) | Task prompt |
| `name` | string | agent name | Display name for the pane and widget. Must be unique **within your session**. A **defaulted** name is auto-suffixed (`scout`, `scout-2`, …). An **explicit** name is never renamed: if a running sub-agent, an in-flight spawn, a chain, a pending chain step, or the registry **of this session** already holds it, the call is **rejected** with `Sub-agent name "x" is already in use. Choose a different name.` and you pick another name — a sub-agent of another session in the same process never blocks a name here. In chain mode this names the **chain** (its steps get their own names) under exactly the same rule |
| `model` | string | agent's `model:` frontmatter, else parent session model | Override the model for this spawn |
| `cwd` | string | agent's `cwd` | Working directory (see [Role folders](#role-folders)) |
| `chain` | `{agent, task, name?, model?, cwd?}[]` | — | Run a sequence of subagents one after another instead of a single spawn (see [Chains](#chains)) |

**Ownership.** Every spawn belongs to the session that started it, and a session's shutdown tears down **only its own** sub-agents: their watchers stop, their widget rows go, and nothing else in the process is touched. pi can host more than one session per process, so an unrelated session exiting never aborts your running sub-agents (a shutdown that cannot identify its session falls back to stopping everything it can see). The one shared pair of refresh timers and the process-wide poll signal belong to the process: they stay armed while any session still has work, and come down with the last one. Two UI pieces are still process-wide rather than per-session: the status widget lists every session's rows, and a child's `ask_question` notification goes out through the most recently started session's runtime — so on a multi-session process that notice can surface in another session's transcript. The sub-agent it names is still the right one: `subagent_message` resolves names in the session that acts on it.

**Names.** A name is a sub-agent's handle for `subagent_message`, so uniqueness is enforced rather than engineered around — and the rule is the same everywhere a name can be given: a single spawn, a chain, or a chain step. A name the **system** generated because you omitted `name` is auto-suffixed against this session's running sub-agents, its in-flight parallel spawns, its chain handles, the step names its running chains have reserved, and its registry (`worker`, `worker-2`, …); a name **you** supplied that collides with any of those is **rejected** with one sentence — `Sub-agent name "x" is already in use. Choose a different name.`, or the `Sub-agent chain name …` / `Sub-agent chain step name …` shape when the name being taken is a chain handle or a step name. Nothing else goes in the text: who holds it, why, and which step it belongs to stay in the machine-readable `details` (`kind`, `holder`, `step`), which is also what the widget and renderers read. Silently suffixing a name you typed would leave you messaging a different sub-agent than the one you spawned, and registering it would overwrite the previous holder's entry. A rejected chain call launches nothing at all: **every** name you supply — the chain handle and each step name — is validated at the tool call against all of those, before anything is registered or launched, including against the names *other* chains have already reserved for their not-yet-run steps (which nothing answers to yet). So a chain call either starts cleanly or fails right there with that sentence and the offending step in `details.step`. **A chain's explicit step names are reserved the moment the chain starts** — not remembered per call site: the two central name checks consult that reservation themselves, so a spawn, another chain, or a chain step cannot take a name a running chain is saving for a later step, and a generated name silently suffixes past it. **Everything about naming is session-scoped** — the running rows, the in-flight spawn reservations, the chain step-name reservations, the chain handles and the registry — so nothing one session runs ever blocks or suffixes a name in another, and two sessions in one process may each run a `worker` and steer their own. It is released when that step starts (the running sub-agent owns the name from then on) and when the chain finishes, stops early on a failed step, loses its pane, is cancelled with `subagent_stop`, is aborted, dies on an unexpected error, or its session shuts down — so an ended chain never leaves a name spent for good. The only late name failure left is one that could not be known at the call: a name that was free when the chain started and was taken before the step ran (by a parallel spawn, or by an earlier step of the chain registering its own name). That stops the chain at that step with the same one-sentence error, repeated in the aggregate steer. Chains never share a handle with their own steps either: a generated step name steps aside for the chain's name (chain `worker` → step `worker-2`), and a step explicitly named after its own chain — or after any other chain of the session — is rejected. A finished chain's name stays spent, so a later chain has to take another one.

**Hand-off artifacts.** Every piece of text handed to a sub-agent is written to a file under the spawner's artifact dir, named so that two launches can never land on the same path: `context/<name>-<timestamp>-<launch-id>.md` for the task brief, `context/<name>-<sysprompt|chain-context>-<timestamp>-<launch-id>.md` for the system-prompt block, and `subagent-resume/<name>-<timestamp>-<launch-id>.md` for a resume message. `<launch-id>` is the same id that keys the sub-agent internally, so uniqueness is per **launch** — name and timestamp alone are only unique per name-per-second, and two parallel spawns of one name in one second would otherwise overwrite each other's brief before either read it. Writes never replace an existing file.

### Chains

Run subagents sequentially — e.g. `worker → reviewer → worker` — with the previous step's output **automatically appended** to the next step's task. The hand-off is driven by the extension, so the previous step's report can never be forgotten: there is no `{previous}` placeholder for the caller to add, and no pasting of prior output into the next task.

```typescript
subagent({
  name: "fix-auth",
  chain: [
    { agent: "worker",   task: "Implement the auth fix" },
    { agent: "reviewer", task: "Review the implementation" },
    { agent: "worker",   task: "Apply the review feedback" },
  ],
});
```

How it works:

- Each step runs in its own pane, tracked by the widget like any other subagent. Steps run **one after another**, in the order given (max 10 steps).
- Step N's final assistant message is appended to step N+1's task under an `## Output from previous step (step N: agent)` heading. An empty output appends nothing.
- Like every other spawn, the tool call is **fire-and-forget**: it returns an acknowledgement immediately, and ONE aggregate result for the whole chain — every step's status and output — is delivered as a steer message when the last step finishes, or when the chain stops early because a step failed. Do not poll; just wait for the steer.
- If a step fails (non-zero exit, provider error, or its pane was closed), the remaining steps are marked `skipped` and the aggregate steer says exactly where the chain stopped and what never ran.
- `subagent_stop({ name })` cancels a chain gracefully — the step that is running is asked to wrap up, and every step after it is marked `skipped` (see [Cancelling a chain](#cancelling-a-chain)).
- A chain belongs to the session that started it. Shutting **that** session down cancels it — the aggregate steer reads `Chain "fix-auth" was cancelled (parent session shut down). 1/3 steps completed.` Shutting down a different session never cancels it, even though both live in the same pi process.
- Steps are addressable by their names via `subagent_message`, as usual: a **generated** step name is auto-suffixed on collision (e.g. `worker`, `reviewer`, `worker-2`, and it also steps aside for the chain's own handle and for the step names any running chain has reserved), while an **explicit** one is **rejected at the chain call** — it is checked against duplicates within the chain, every chain handle (including this chain's own), other chains' reserved step names, this session's running sub-agents, its in-flight spawns, and its registry, and nothing is registered or launched when it clashes. Every explicit step name the chain keeps is then **reserved** — automatically, by the same checks every other name goes through — until that step starts, and the reservation is released when the step takes the name or the chain ends (completed, stopped by a failed step, cancelled with `subagent_stop`, aborted after a lost pane, killed by an unexpected error, or its session shut down). A message to the **chain name** is delivered to the chain's currently running step; a message to a finished chain's name gets an error pointing at its steps.
- **Mid-flight scope changes** (`subagent_message({ name, message, propagate: true })`): a plain message reaches only the step that is running, so a change of plan would be forgotten by every step that has not started yet. With `propagate` the same text is delivered to the running step **and** recorded on the chain as a scope change that is **appended to the task of every step that has not started**, under a `## Scope changes from the orchestrator` heading, after the previous-output block, numbered in the order the changes were sent:

  ```text
  ## Scope changes from the orchestrator

  These instructions were sent to the chain after it started and apply to this step and later ones;
  if two of them contradict each other, the later (higher-numbered) one is the one that stands:

  1. only touch files under src/
  2. skip the migration work
  ```

  It is **off by default**, so an un-amended chain is built exactly as it always was. A step that is **already running** keeps the task it was launched with — it gets the message as a live steer and nothing is ever rebuilt under it — so propagation is forward-looking only (that includes a step that has just begun launching: its task is already built, so a change sent in that window goes to the steps after it). The step's own `task` is never rewritten: the changes live in a chain-level log and are re-applied when a step's task is assembled, and the chain's aggregate result closes with the same log, so a chain that changed scope mid-flight does not read like one that did not. The flag works whichever name you address: the **chain handle** (steers its running step, then records), a **chain step's own name** (the step's chain is found through its records, exactly as `subagent_stop` finds it), or the chain handle **between steps**, where there is nobody to steer and the call therefore **succeeds by recording the change for every remaining step** instead of answering with the old "between steps" error — which covers the window in which the next step is still launching and no row is registered yet. A change that cannot reach the chain is never recorded: a **finished chain** keeps its existing refusal (nothing is delivered to it at all, with or without the flag), a steer whose pane write **failed** reports the failure and records nothing (so you can retry), and a chain whose last step is the one running says so plainly. A **resumed session** propagates only when that session is a step of a chain that is still active. Any other target — a single spawn, a resumed session that belongs to no running chain — is still delivered exactly as before, and the reply states that nothing was propagated (`details.propagated: false`, `details.amendedSteps`, `details.amendedAtStep`) rather than letting you assume the chain heard it. A chain that is being stopped (`subagent_stop`) still records the change, but the reply says its remaining steps may never run.
- **Chain names follow the same reject policy**: an explicit chain name that clashes with another chain of this session (running or already finished), a step name another chain has reserved, a running sub-agent or in-flight spawn of this session, or this session's registry is **rejected** and nothing is started; only a chain name the system generated auto-suffixes (`chain`, `chain-2`). A chain therefore never shares a name with anything else in the session, including its own steps. A name taken *after* the chain started is the one collision no up-front check can see; it fails at that step with the same one-sentence error and the chain stops there. If a collision appears on the messaging side anyway (a row no session owns answers to the name, or the registry is gone), the message goes to the running sub-agent — never to the chain — and the reply says the name is also an active chain and names the step to address instead (`details.chainShadowed`). If the delivery to that subagent fails, the reply says the message reached neither, rather than claiming it landed.
- Per-step `model`, `cwd`, and cosmetic `name` overrides work the same as for single spawns.
- Every step is told where it sits in the chain, so it knows the other steps exist: its system prompt gets a short `## Chain context` block — step N of M, the chain name, its own role, the full sequence (`worker → reviewer → worker`), and the fact that any later steps run automatically and receive its final message, along with the fact that only the final step's final message reaches the orchestrator that started the chain, so each step should carry relevant information from earlier steps forward — and the same facts in its environment as `PI_SUBAGENT_CHAIN_NAME`, `PI_SUBAGENT_CHAIN_STEP` (1-based), `PI_SUBAGENT_CHAIN_STEP_TOTAL`, and `PI_SUBAGENT_CHAIN_SEQUENCE`. This is informational only — a step learns where it sits and what happens next; no spawn restriction of any kind is imposed (the `subagent_agents` / `PI_SUBAGENT_ALLOWED` allowlist is unchanged and remains the only gate). A resumed chain step keeps the position it originally ran with — it is read from the step's `loadout.json` snapshot, never recomputed, and the resumed widget shows the same sanitized position as its block and env vars.

### Cancelling a chain

A running chain is cancelled by name, with the same resolution rules as `subagent_message`:

```typescript
subagent_stop({ name: "fix-auth" });     // the chain's handle
subagent_stop({ name: "reviewer" });     // or the name of any step of it, running or not
```

- **A step name cancels the whole chain**, not just that step — stopping one step of a sequence while the rest march on would be a surprise. The reply names the chain, the step that was interrupted (`step 2/3`), and how many steps will be skipped. A step name is an address of the chain whether or not that step happens to be running: while a step runs it is resolved through its running row, and when nothing is running (between two steps, or a step that has not started yet — including the lone step of a one-step chain, whose row carries no chain label) it is resolved through the chain's own step records.
- **Resolution order** is the same as `subagent_message`'s: running sub-agent → this session's chains (by handle, then by any step name) → nothing. A name that answers to both a running sub-agent and a chain goes to the sub-agent, so **a plain (non-chain) sub-agent is never stopped by this tool** — the call is refused with an error pointing at `subagent_message` instead of silently doing nothing, and when that running sub-agent's name also happens to be an active chain's handle the refusal says so too (`details.chainShadowed`), because under that name the chain cannot be reached: cancel it by one of its step names.
- **Cancellation is graceful, never a kill.** The flag is set first — the driver reads it before starting another step, so no later step can start even if the message below never lands — and then the step that is running is steered: *stop immediately, do no further work, reply with a short summary of what you did and did not finish*. Nothing is aborted, no `C-c` is typed, no pane is closed. A step blocked in `ask_question` receives the cancellation as the answer to its pending question.
- **The chain stays alive until the child actually stops.** There is no force-kill path: the child finishes its current tool call, then exits, and only then does the chain unwind — its names stay taken until then. The aggregate steer arrives at that point with `cancelled: true` **and** `stopRequested: true` in `details` (`stopRequested` is what separates an explicit stop from a shutdown abort — the renderer's tag reads `cancelled (stop requested)` vs `cancelled (session shut down)`), a `Chain "fix-auth" was cancelled (stop requested). 1/3 steps completed; remaining steps were not run.` head, the interrupted step as it actually ended (`completed` if it obeyed and exited cleanly, `cancelled`/`failed` otherwise) and the later steps as `skipped`. If a step that was told to stop dies for some other reason anyway, the head names that reason too (`Step 1/3 (worker) did not stop for the cancel — exit code 1.`). If the step cannot be reached (the pane write fails), the reply says so and the chain still stops after that step — and a second `subagent_stop` repeats the message, because the first one never landed. "Already told to stop" is only said when an earlier call actually delivered it.
- **Between steps there is nothing to interrupt**: the flag alone stops the chain, the reply says no step was running, and nothing is typed anywhere. A step that had already passed the driver's loop-top guard when the flag was set does run to its end — and is then the last one. (A finished step's pane is never written to: the reply checks the step record, not just the chain's `currentRunning` row, which only clears when the whole chain ends.)
- **The one hard stop is killing the pane.** `tmux kill-pane` on the running step still ends the chain immediately, through the existing lost-pane path: the step is recorded as failed (`surfaceLost`) and the remaining steps as skipped. Shutting the parent session down is the other teardown, and its head line stays the distinct `was cancelled (parent session shut down)` one. A chain that teardown has already taken down — aborted, or unwinding a lost pane, but not yet finished — is not cancellable: the call says it `is already being torn down` and types nothing into a pane that is going away.

Like every other sub-agent name, the chain handle is only looked up in the session that calls `subagent_stop` — cancelling another session's chain is not possible.

### Results identify themselves

A steer message only shows the model its **text** — `details` goes to the renderers — so every completion, error, and `ask_question` notification spells out which run it belongs to:

```
Sub-agent "worker-2" (agent: worker; chain "fix-auth" step 2/3) completed (2m 11s).
```

The agent type is included whenever it is known (single spawns, resumed sessions, chain steps — a resumed run reads it back from its own `loadout.json`), and the chain part appears only for a real chain step (two or more steps), read from the same sanitized position as the step's block and env vars. A watcher that dies mid-run leads with the same header — `Sub-agent "worker" (agent: worker) error: …` — on both the spawn and the resume path. The aggregate chain result needs no such suffix: its `## Step i/N: agent (name)` headings already identify every step. The follow-up line under the result always names the plain display name, because that is the persistent handle. In the widget, a chain step's row shows the chain alongside its position: `finalize (worker) [fix-auth] 2/3`. Status transition lines lead the same way: `worker-2 [fix-auth 2/3] running 0:44, recovered; …`.

### Messaging

`subagent_message` is addressed **by name only**. Names are unique per session and persist after a sub-agent finishes, so the same name works either way:

```typescript
subagent_message({ name: "scout", message: "Also check the auth middleware" });
```

- **Running** — the message is typed into the live pane (newlines flattened) and picked up at the next turn boundary. The call returns immediately; the eventual completion still arrives as a steer message.
- **Finished** — the session is resumed with the message as the follow-up task, like a fresh spawn: fire-and-forget, always autonomous, result steered back later. The resumed run reclaims its original name.
- **Resolution order** is running subagent → active chain (delivered to its current step) → this session's registry, and every one of those lookups is limited to the calling session's own rows: two sessions that each run a `worker` each steer their own, never an ambiguity error. A name that matches both a running subagent and an active chain goes to the running subagent, and the reply then flags the collision and names the chain's own step to address instead.
- **`propagate: true`** (optional, default off) is for a **chain** target only: the message is steered to the running step as usual **and** forwarded to every step of that chain that has not started yet, as a `## Scope changes from the orchestrator` block appended to their tasks — see [Chains](#chains) for the format and for what a step that is already running does *not* see. It is also what makes a message to an active chain that happens to be **between steps** succeed: with no step to steer, the call records the change for the remaining steps and says that nothing was steered (without the flag that call is still the error it always was). A **resumed session** propagates only when it is a step of a chain that is still active; a **finished chain** keeps its refusal. Sent to anything else — a single spawn, a resumed session of no running chain — the message is delivered as it always was and the reply says nothing was propagated (`details.propagated: false`). `details` carries the propagation result (`propagated`, `amendedSteps`, `amendedAtStep`) on every reply that got as far as deciding what to propagate; a call refused before any target was addressed (no name, ambiguous name, no tmux, resume refused) keeps its plain error shape.

Every spawn records name → session file in `artifacts/<sessionId>/subagent-registry.json`, so names stay addressable across pi restarts. A nested sub-agent that spawns children gets its own registry keyed by its own session id. Resume is refused with a clear error (listing known names) if the name isn't registered, the session file is gone, or the session predates sandboxed resume.

**Resume replays the original sandbox.** At spawn time the fully-resolved loadout — tool allowlist, backing extensions, model, thinking level, system prompt, spawn whitelist, cwd, chain position — is snapshotted to `<session>.loadout.json`. Resume rebuilds the exact same restricted process from that snapshot rather than relaunching unrestricted.

### ask_question

A sub-agent can ask its orchestrator a single freeform question when requirements are ambiguous or a decision materially affects the work. The tool call **blocks** until the orchestrator replies (up to 10 minutes): the sub-agent writes a `${sessionFile}.ask` signal, the parent is notified with the sub-agent's name, and the orchestrator replies via `subagent_message({ name, message })` — the parent writes the reply to `${sessionFile}.ask-reply` (as JSON `{ askedAt, text }`, echoed from the `.ask` file so a reply from a different question cycle is rejected), and the sub-agent's call returns it as the **tool result**. The question is answered within the same turn: the session shows as active while waiting, and the sub-agent continues immediately with the answer. If the parent never replies within 10 minutes, the tool returns a no-reply note and the sub-agent decides whether to proceed with its best judgment or stop and summarize. A reply sent *after* the call has already timed out (or the wait was interrupted) is not consumed by the call — it is typed into the sub-agent's pane as a normal steer, picked up on its next turn. Parallel questions are supported — each sub-agent has its own name. Only available inside sub-agent sessions.

**Two ways for a reply to land, and how the parent picks one.** The sidecar is the primary channel: before typing anything, the parent checks whether the child is parked, and that check reads the child's authoritative `askPending` activity marker (set by `ask_question`; cleared when the answer is consumed, when the wait is interrupted or times out, and when the child finishes), falling back to the child's `latestEvent` telemetry only for children that predate the marker. That matters because a child runs tool batches in parallel: a sibling tool's result moves `latestEvent` off `ask_question` while the question is still parked, so telemetry alone would misroute the reply. If the child is parked, `subagent_message` writes the reply to `${sessionFile}.ask-reply` and types nothing; if it is not parked, the message is typed into the pane as usual.

A single child parks ONE question at a time: a second `ask_question` from the same child while one is still waiting is refused with an error, because the sidecar pair and the input handle are per child.

Text that arrives in the pane of a parked child is not lost either -- that is the second reply channel. The parked call takes the submitted text as its answer and absorbs the input, so no extra turn is started: an answer typed by a human into the child's pane, or a steer that raced the child's cleanup, still becomes the tool result instead of sitting in the steering queue while the call waits out its 10 minutes. If both channels answer in the same instant, the call returns both texts rather than discarding one. This is also what lets `subagent_stop` reach a child blocked in `ask_question`, as promised above: the cancellation arrives as the answer to its pending question.

## Bundled agents

| Agent | Model | Tools | Role |
| ----- | ----- | ----- | ---- |
| **scout** | inherited (session model) | `read`, `grep`, `find`, `ls` | Fast read-only codebase recon |
| **researcher** | inherited (session model) | `web_search`, `web_fetch`, `safe_bash` | Web research, synthesized into a sourced brief |
| **planner** | inherited (session model) | `read`, `grep`, `find`, `ls` + spawning | Concrete implementation plans (Goal / Plan / Files to Modify / Risks); may spawn `scout` to gather context |
| **worker** | inherited (session model) | `read`, `write`, `edit`, `bash` + spawning | General implementer; may spawn `scout`, `planner`, and `reviewer` |
| **reviewer** | inherited (session model) | `read`, `grep`, `find`, `ls`, `bash` (read-only) | Code review: diff/changed files → structured findings (Critical / Warnings / Suggestions) |

All five are autonomous (`auto-exit: true`), carry their identity in the system prompt (`system-prompt: append`), and declare **no `model:`** — each runs on whatever model the parent session is using when it is spawned (see [model resolution](#model-resolution)). Only `thinking:` levels are pinned per agent (`xhigh` for the reviewer, `medium` for the rest). The `reviewer` is the natural middle step of a `worker → reviewer → worker` [chain](#chains), and a `planner` in front of a `worker` (e.g. `[{agent: "planner", …}, {agent: "worker", task: "Execute the plan"}]`) turns a vague brief into a plan, then a verbatim execution.

### Bundled web tools

`web_search` and `web_fetch` ship inside the package (`pi-extension/subagents/tools/`) — no separate install needed; the researcher gets them from its `tools:` list out of the box.

- **`web_search`** — web search via a [SearXNG](https://docs.searxng.org/) JSON API. The instance URL comes from the **`SEARXNG_URL`** env var (default `http://host.docker.internal:8088`, the docker-bridge route to a SearXNG running on the host). SearXNG's JSON format must be enabled in its `settings.yml` (`search.formats: [html, json]`). Returns a numbered title/URL/snippet list; the query supports SearXNG operators (`"exact phrase"`, `OR`, `inurl:`, `intitle:`, `filetype:`). **Rate-limited to one request per 61s** — SearXNG's upstream engines suspend the instance on query bursts, so the tool paces itself. The limit is **cross-process** (a small state file under the system temp dir, keyed by SearXNG URL, serialized with an `O_EXCL` lock), so parallel sub-agents can't burst the engine pool together; a call may wait before running, and waits are reported. Tune with **`WEB_SEARCH_MIN_INTERVAL_S`** (seconds, `0` disables). Because the upstream engines rate-limit aggressively, the tool also surfaces `unresponsive_engines` in the response, so a model can tell "nothing exists" from "engines are down — retry in a minute".
- **`web_fetch`** — fetches a URL and returns readable content as markdown: Readability + Turndown for HTML, unpdf text extraction for PDFs (max 100 pages), plain text passthrough, and Next.js RSC flight-data extraction. **Local-only**: the original implementation's Jina Reader fallback was removed — pages that can't be extracted produce an explanatory error (e.g. "page appears to be JavaScript-rendered") instead of phoning out to an external service. Limits: 5 MB (20 MB PDF), 30 s timeout.

The `web_fetch` tool has its own `package.json` (readability, linkedom, turndown, unpdf) in `tools/web-fetch/` — run `npm ci` there once (the Dockerfile does it at build time). `web_search` has no npm dependencies.

## Custom agents

Place a `.md` file in `.pi/agents/` (project) or `~/.pi/agent/agents/` (global). Discovery priority: **project > global > package-bundled** — a project-local file overrides a bundled agent with the same name.

```markdown
---
name: my-agent
description: Does something specific
thinking: medium
tools: read, edit, write, safe_bash, web_search
session-mode: lineage-only
auto-exit: true
---

You are a specialized agent that does X...
```

`model:` is **optional** and deliberately omitted here: without it the agent runs on the model the parent session is using at spawn time. Add `model: provider/id` only to pin this agent to a specific model regardless of the parent.

### Frontmatter reference

| Field | Type | Description |
| ----- | ---- | ----------- |
| `name` | string | Agent name (used in `agent: "my-agent"`) |
| `description` | string | Shown in `subagents_list` |
| `model` | string | Model for this agent. **Optional** — when omitted the model is inherited from the parent session (see below) |
| `thinking` | string | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` |
| `tools` | string | Strict tool allowlist. Built-ins: `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`. Extension-backed: `web_search`, `web_fetch`, `safe_bash`, `video_extract`, `youtube_search`, `google_image_search`. Only the extensions backing the listed tools are loaded into the child |
| `subagent_agents` | string | Comma-separated agent names this agent may spawn. **Presence of this field grants the spawning toolset** (`subagent`, `subagent_message`, `subagent_stop`, `subagents_list`) and restricts spawn targets to the list. Omit it and the agent cannot spawn at all |
| `skills` | string | Comma-separated skill names to auto-load |
| `session-mode` | string | `standalone` (default), `lineage-only`, or `fork` — see below |
| `system-prompt` | string | `append` or `replace`: pass the body as the child's `--append-system-prompt` / `--system-prompt`. Omit and the body is prepended to the task prompt instead |
| `auto-exit` | boolean | Auto-shutdown when the agent finishes (see below) |
| `interactive` | boolean | Whether stall/recovery transitions wake the parent (see below) |
| `cwd` | string | Default working directory |
| `disable-model-invocation` | boolean | Hide from `subagents_list`; still spawnable by explicit name |
| `cli` | string | `claude` runs the agent via the Claude Code CLI instead of pi |

#### Model resolution

The model for a spawn is resolved in this order (first hit wins):

1. **Explicit per-spawn `model` tool parameter** (or a chain step's own `model`)
2. **`/agent_model` override** set for this agent name in the parent session (see also [thinking resolution](#thinking-resolution) — `/agent_thinking` works the same way for the level)
3. **Inherited per-agent overrides** — the `PI_SUBAGENT_MODEL_OVERRIDES` snapshot the spawner passes down, so `/agent_model` choices propagate into nested spawns
4. **`model:` frontmatter** in the agent's `.md` file
5. **The parent session's current model** (`provider/id`, read live from the extension context at spawn time) — this is the default path for the bundled agents. A parent that switched models via `/model` *before* spawning is reflected; a model switch does **not** propagate into an already-running child
6. **Last resort:** if pi exposes no parent model to the extension (e.g. headless contexts), no `--model` flag is emitted and the child pi starts on its own configured default model

By default the child runs in the parent's working directory, so the inherited `provider/id` resolves against the same model configuration the parent uses. An agent that sets `cwd:` (or a `cwd` spawn parameter — see [Role folders](#role-folders)) runs elsewhere instead, and when that directory has its own `.pi/agent/` config it becomes the child's agent dir — so a role folder must know the parent's model in its own `models.json` for an inherited custom-provider model to resolve there. `cli: claude` agents are exempt from step 5 (Claude addresses models by its own names, so a pi `provider/id` reference there would be meaningless).

##### Thinking resolution

The thinking level is resolved independently of the model, with the same relationship `/agent_model` has to `model:` — a session override **beats** the agent's own `thinking:` frontmatter:

1. **`/agent_thinking` override** set for this agent name in the parent session — `/agent_thinking` (TUI: agent picker → level picker), `/agent_thinking <agent>` (level picker), `/agent_thinking <agent> <level>`; `default`/`reset` clears it back to the steps below. In-memory only, like `/agent_model` — never persisted to settings
2. **Inherited per-agent overrides** — the `PI_SUBAGENT_THINKING_OVERRIDES` snapshot the spawner passes down, so `/agent_thinking` choices propagate into nested spawns
3. **`thinking:` frontmatter** in the agent's `.md` file
4. Otherwise nothing is emitted and the child pi keeps its own default level

There is **no parent-thinking fallback** — the parent session's own thinking level is never inherited; only the per-agent override map propagates. Valid levels: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` (the installed pi's own set). Levels are validated against that set only, never per model: pi exposes just a boolean `reasoning` flag per model and clamps an unsupported level itself at runtime. The resolved level rides along as the `--model provider/id:level` shorthand; if step 6 of model resolution leaves the child with no resolved model at all, or the resolved model id *contains a colon anywhere* — a `:level` suffix (e.g. `model: "provider/id:high"` passed as a tool param) or part of the id itself (e.g. an ollama tag like `ollama/qwen2.5:7b`) — the level goes on a standalone `--thinking <level>` instead — pi documents `--thinking` as overriding the suffix, and a double `provider/id:high:medium` never reaches argv. A pi-launched child therefore never silently drops the level (`cli: claude` children receive no thinking at all — `/agent_thinking` is a documented no-op there). Like the model, the level is snapshotted at spawn: a `/agent_thinking` change made after a child was spawned does not affect that child or its resume.

### session-mode

- `standalone` — fresh session, no lineage link to the caller (default)
- `lineage-only` — fresh session with `parentSession` linkage for discovery/fork UX, but no copied turns
- `fork` — child session seeded with the caller's conversation context

### auto-exit

With `auto-exit: true`, the session shuts down when the agent's turn ends — the agent just writes its final message and stops (there is no "done" tool). The last assistant message becomes the summary returned to the parent. Recommended for all autonomous agents.

Notes:

- **Manual input does not strand an auto-exit sub-agent.** If a human types into the pane, the session still closes once that turn completes normally — only an escape/abort leaves it open.
- **Auto-exit is suppressed while work is in flight:** an in-flight `ask_question` call blocks the turn until the orchestrator replies (or the 10-minute timeout elapses), so the session stays open and shows as active for the duration of the wait — once the reply is consumed (or the timeout handled), the flag is cleared inside the tool and auto-exit resumes for the rest of the turn. The same suppression applies while the agent's own child sub-agents are still running (a worker can stop after dispatching children and stays open until the last result returns) — and it counts **its own** children only, so another session sharing the process can never keep it open.

### interactive

Controls whether `stalled`/`recovered` status transitions send a steer message to the parent session. Defaults to the inverse of `auto-exit`: autonomous agents get stall pings; user-driven agents stay quiet (the user is already working in that pane — the widget still updates). Set explicitly to override.

## Tool access control

Access is **whitelist-only**. Every sub-agent process is launched with `--no-extensions` (extension discovery disabled) and `--tools <allowlist>`; only the extensions backing the listed tools are loaded back in explicitly. There is no default toolset and no deny-list — an agent gets exactly what its frontmatter lists. The restriction survives resume via the loadout snapshot.

**Extensions backing allowed tools are inherited.** If the parent's effective implementation of an allowed tool comes from an installed extension rather than pi's built-in — e.g. a video-capable `read` that overrides the built-in — that extension is resolved at spawn time from the parent's live tool registry and loaded into the child with `-e` (an absolute path, even when the parent loaded it via a relative one). Tool names are matched the way `--tools` matches them: exact names and `*` patterns (e.g. `video_*`). The subagent control-plane names (`subagent*`, `ask_question`) are never inherited — their extensions are always provided directly. Inheritance covers children that carry a `tools:` allowlist **or** a `subagent_agents` spawning grant (both produce a restricted `--tools` list); unrestricted children keep global extensions as always. Known limitations: an extension provided to the parent as a directory (`-e <dir>`) is not propagated, and an inherited extension registering a tool the child was not allowed stays inert because `--tools` filters built-in and extension tools by the same name. When the parent's version of an allowed tool is a plain pi built-in, this is a no-op. The resolution happens once at spawn and is persisted in the loadout, so resume replays the same `-e` flags without re-resolving (the parent's tool set may have changed by then).

Spawns must name a known agent at **every** depth. A top-level session may spawn anything discoverable; a sub-agent may only spawn the agents in its `subagent_agents` list (enforced via `PI_SUBAGENT_ALLOWED`). There is no agentless spawn route, so a child can never escalate to a full-toolset profile by omitting its agent.

Extensions can register additional tools for sub-agents at runtime via `registerToolExtension(name, path)` on the `__pi_interactive_subagents` process global.

## Role folders

`cwd` starts a sub-agent in a directory with its own config, so role-specific setups (CLAUDE.md, skills, extensions) apply:

```
project/
└── agents/
    ├── game-designer/   ← CLAUDE.md, .pi/…
    └── sre/             ← CLAUDE.md, .pi/…
```

```typescript
subagent({ agent: "worker", cwd: "agents/sre", task: "Review the deployment pipeline" });
```

Set a per-agent default with `cwd:` in frontmatter.

## Status widget & configuration

The widget tracks each sub-agent from a runtime activity snapshot written by the child: `starting`, `active` (turn/provider/tool work), `waiting` (open for input or another stage), `stalled` (no valid snapshot for too long), or `running` (fallback). Sub-agent sessions also show their own tools widget — toggle it with `Ctrl+Alt+O`. Completion messages expand with `Ctrl+O`.

Status display is configured via `config.json` in the extension directory (copy `config.json.example`; it's gitignored):

```json
{
  "status": { "enabled": true }
}
```

## Requirements

- [pi](https://github.com/badlogic/pi-mono)
- [tmux](https://github.com/tmux/tmux)

```bash
tmux new -A -s pi 'pi'
```

## Acknowledgements

Forker from [amosblomqvist/pi-interactive-subagents](https://github.com/amosblomqvist/pi-interactive-subagents). I've since added sub-agent chains, a reviewer agents, and bundled web search tools. I yoinked the last two from here [amosblomqviest/pi-config](https://github.com/amosblomqvist/pi-config/) and tweaked them to suit my needs. I also made the sub-agent ask questions tool blocking instead of async (the bundled agents previously ran on a fixed local model and now inherit the parent session's model).
amosblomqviest/pi-interactive-subagents was forked from from [HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents), which originated the subagent architecture, the multi-multiplexer surface layer, and the status widget; its supervision features were inspired by [RepoPrompt](https://repoprompt.com/).

## License

MIT

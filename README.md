# RouteCraft

A Claude Code mod that picks an available model for each turn, matches the skills you actually have installed, and keeps helper agents bounded. It shows what it chose and why, in a band above the prompt, in a pane, and through `/route`.

Built against Claude Code 2.1.293's installed Mods declarations. Tests and live smoke runs used CLI 2.1.292, and the suite was re-run after the CLI auto-updated to 2.1.294. It now has 213 tests, all passing.

## What happens automatically

When a prompt you typed is submitted (and mode isn't `off`):

1. **Classification, without a model call.** Pure rules in `hooks/policy.ts` read task intent, scope, risk, uncertainty and the active task. Text inside code fences, inline code, quotes and block quotes doesn't count. Neither do negated phrases ("don't redesign…") or hypotheticals ("for example, a user might say…").
2. **A route.** The defaults below are configurable. With Balanced:

   | Evidence | Role → default alias |
   |---|---|
   | Bounded, stateless formatting, extraction or a lookup | light → `haiku` |
   | Implementation, focused debugging, tests, review | engineering → `sonnet` |
   | Architecture, unknown root cause, cross-repo migration, security design | deep → `opus` |
   | "continue", "yes", "fix it"… | keeps the active task's route |
   | Not enough evidence, or confidence below 0.55 | keeps the current model |

   Economy prefers the cheaper adequate role, and Quality leans toward reasoning. Neither mode bypasses restrictions. Off passes everything through unchanged.
3. **The real request model changes.** `turn.step` does not resolve aliases (live: `haiku` → `unrecognized_model`), so each alias is resolved to a full id: a configured id, else `ANTHROPIC_DEFAULT_<FAMILY>_MODEL`, else an id seen answering a main-loop request, else one derived from the session model's naming (labeled unverified). The `turn.step` hook sends each main-loop request of the turn with `next({ ...e, model })`. The route is fixed when the turn starts and is reused for every request in the turn. Subagent steps (those with an `agentId`) are never rewritten by the parent's route. Each request records the model the API reports as answering.
4. **Skill guidance.** RouteCraft selects at most three complementary skills from the engine's own command list, plus any platform-required skill (for example `plugin-authoring` for mod work). It names them in a model-only `context` note as guidance: "load it with the Skill tool if it fits". It doesn't inject SKILL.md bodies, and a skill grants no extra permissions. Calls to the `Skill` tool are observed, so the pane can say whether a suggested skill was actually invoked.
5. **Agent launches Claude requests.** These go through `agent.spawn`:
   - RouteCraft's own helpers get a model chosen for that work unit, a result contract, and limits: 2 at a time, no nesting, builders must declare `OWNED FILES` and never overlap.
   - `general-purpose` agents with no explicit model are routed only when classification is confident.
   - Other agent types, and any Agent call that names a model, are left alone.

## Explicit commands

```
/route status                     active policy, model, skills, helpers, usage
/route explain <task>             dry run: no turn, model call, helper, or setting change
/route mode balanced|economy|quality|off
/route cache 5m|1h               the prompt-cache TTL the cost check assumes (default 5m)
/route model auto|<alias or id>   set or release a RouteCraft lock
/route skills                     installed / disabled / recommended-but-missing
/route refresh [--probe]          rescan; --probe makes one 5-token request per role
/route run <task>                 route + bounded delegation (Scout/Builder/Reviewer/Verifier)
/route history | reset [--all] | pane | help
```

`/route run` sets the route itself and gives the model a plan note through `$.session.append`. It then submits your task text exactly as typed, from a timer, because the host refuses a submit made inside `command.run`. If the note can't be appended, it follows your text under a `[RouteCraft /route run note]` label. Helpers started under a run show as **via /route run**. Helpers Claude starts on its own show as **Claude-requested**.

Helper roles are registered as `routecraft:scout`, `routecraft:builder`, `routecraft:reviewer` and `routecraft:verifier`. Every role is denied the `Agent` tool. Scout, Reviewer and Verifier are also denied Edit, Write and NotebookEdit. Each ends with a `ROUTECRAFT_RESULT {...}` line. A run that was canceled, errored, or returned no structured result is never shown as successful.

## Precedence

1. Managed restrictions (`availableModels` / `deniedModels`): a blocked model is never sent.
2. An explicit choice. A prompt that asks for a model ("use opus for this") applies to that turn. A `/model` change made during the session locks routing: RouteCraft keeps the engine's model until you run `/route model auto`, or until `/model` is back at the session's starting model. An explicit Opus request is never silently downgraded.
3. A RouteCraft lock: `/route model <x>`.
4. Task policy.

An unavailable model means one of these: blocked by settings, a `--probe` verdict of unavailable, or a failure earlier in this session. In that case the current model is kept and the mismatch is shown. Authentication, billing and rate-limit probe results are reported as account-level conditions, not model verdicts.

## Failure behavior

- If a routed request fails before any content streams, it is retried **once** on the engine's original model. Envelope chunks are held until content arrives, so a failed attempt draws no error. Verified live with a nonexistent id. That alias is then skipped for the rest of the session. A request that already streamed is never replayed. Tools aren't touched, so no edit or shell command is rerun.
- A hook that errors before calling `next` falls through to normal Claude Code behavior. Bookkeeping after `next` is wrapped, so the continuation is never called twice.
- Native permission checks are untouched. RouteCraft observes tool calls (which tool, when, and the results of `Skill`, `TodoWrite` and the task tools) and passes every one on to the native check unchanged; it answers only its own `mcp__routecraft__progress` tool, and never retries or replays a call.
- A downgrade is kept off when it would not save money after the new model's cold cache (`CACHE_COST`, see **Cache-aware downgrades**). A low-confidence switch is also held back.

## Progress dashboard

`/route pane` (opened automatically by `/route run`) starts with a **Run box**: type a task and press Enter to do exactly what `/route run <task>` does, with no slash command (use this in the Desktop app; the phone surface has no text field). It then leads with a **workflow summary** and one **card per task**: the main session, every helper, and every planned task that has not started yet. Tap a card's `▸` to expand it (`Expand` / `Collapse` for all). `/route progress` prints the same thing as text; `/route progress json` as data.

Each card shows the task, its model, its **status** and **phase**, **elapsed** time, **time since the last observed activity** (and the tool it is inside, if any), a **progress bar with its basis written next to it**, a **remaining-time range** when one is justified, and on expansion its dependencies, waits, blocks, retries, scope changes, the evidence behind its status, and its final report.

### Status, and where it comes from

States are `pending` (planned, not started), `running`, `waiting`, `blocked`, `completed`, `failed`, `canceled` and `unknown`. A task's status always names its evidence:

| Evidence | What it is |
|---|---|
| `spawn` / `SubagentStart` | the engine started the agent |
| `turn.complete` / `SubagentStop` | the engine reports the agent's loop ended: aborted = `canceled`, error = `failed`, an answer = `completed` |
| `agent.list` | the runtime's own agent list (polled every 5s, locally) |
| `agent-report` | the agent said it is waiting on something or blocked |

* An agent that ends with an answer is **completed even if it gave no final report** (outcome `not-reported`). Its own `ROUTECRAFT_RESULT` line only refines the outcome (`done`, `partial`, `blocked`, `failed`). This fixes the earlier bug where every non-RouteCraft agent ended as `unknown`.
* **Missing activity never completes or fails a task.** `unknown` is used only when the runtime's agent list has dropped the task on two consecutive checks *and* it has been silent for two minutes *and* no end event was seen. It reverts to `running` the moment the list or any activity says so.
* Duplicate or replayed events change nothing (end events are de-duplicated by turn id, reports and task-tool calls by tool-use id). New activity from an agent that had ended reopens its card as `resumed`.
* A mod **reload** keeps all cards, marks live ones `reloaded`, and lets the runtime list settle them. An **interrupted** main turn is shown as canceled while its helpers keep their own state. A workflow ends only when the main turn is over, nothing is alive, and nothing has moved for 8 seconds (a helper's notification can start another turn); it is also recorded when the session ends.
* `blocked` and `waiting` are never inferred from a quiet tool call. A tool in flight is shown as exactly that.

### What a progress bar counts

A bar is drawn only from **counted items**, and its basis is printed beside it. It is never derived from elapsed time, token use, tool-call counts or an agent's own percentage.

| Basis | Label | Meaning |
|---|---|---|
| **Measured work units** | `3/5 units, measured` | a known total whose completions were observed: the agent's native task list (`TodoWrite`, `TaskCreate`/`TaskUpdate`) or its `units_total`/`units_done` report |
| **Planned milestones** | `2/4 milestones, planned` | ordered milestones the agent declared; the position is known, the sizes are not |
| **Planned tasks** (workflow) | `2/5 planned milestones` | the `/route run` plan: each helper task plus the main session's synthesis; tasks differ in size and it is not time-weighted |
| *Observed end* | `ended` | the engine says the agent finished |
| *none* | `completion unknown` | nothing countable has been reported. This is the honest answer for a task that is merely busy. |

A task that ends with items unfinished is labeled `ended early`. Growth or shrinkage of the unit count after work has begun is recorded as a **scope change**.

### Reporting from agents

* Native `TodoWrite` / `TaskCreate` / `TaskUpdate` calls are read from `tool.call` (interactive sessions; **`claude -p` does not offer these tools**).
* RouteCraft's helpers are told to call `mcp__routecraft__progress` first (declare 2-4 milestones) and again as each is done. Other fields: `phase`, `units_total`, `units_done`, `waiting_on`, `blocked`, `retry`, `scope_change`. It is local-only, has no side effects, and is answered by the mod itself; every other tool call goes to the native permission check untouched. Agent-written text is stripped of control characters and length-limited. A `done` naming no declared milestone is rejected with feedback rather than treated as a scope change.
* The engine serves that tool through a loopback MCP server it creates on `127.0.0.1` when the mod registers it.

### Remaining time

Shown only from **comparable completed runs on this machine**: the same role and model family, outcome `done` (or ended without a report), active time only (waiting excluded), no scope change. `partial`, blocked, failed and canceled runs are never used.

* Needs **3** such runs; otherwise `insufficient data` and the line `why:` names the first task that lacks them.
* For a task already running, only the runs that lasted longer than it has so far count (`time left`), as a min-max range (3-4 runs) or the middle half (5+). If it is already longer than nearly all of them: `no estimate (running long)`.
* If a task declared milestones and every remaining one has its own history, the milestone durations are summed instead.
* No estimate while a task is waiting, blocked, unknown or has changed scope, and a task behind a failed or canceled dependency `cannot finish as planned`.
* The workflow figure follows the **longest remaining dependency chain**: parallel branches take the maximum, sequential steps add (`scout → builder → reviewer`). One task without an estimate makes the whole figure `insufficient data`. It covers helpers only; the main session's synthesis is not modeled.
* A not-yet-started task is estimated for the model the plan implies; if the handoff later classifies differently, the run is learned under the model it actually used.

`/route progress samples` lists the stored runs; they are bounded (20 per key, 60 keys) and `/route reset --all` clears them. A finished workflow is stored as roles, models, statuses, outcomes and durations only (`/route progress last`), never task names or prompt text.

Refreshing is local: a one-second timer redraws the pane while something is live, and the runtime list is polled every five seconds. Neither calls a model.

## Cache-aware downgrades

Switching to a cheaper model is not free: that model has not read this conversation, so its prefix is cold and the first request pays a cache write, while the current model's prefix may still be warm and cost only a cache read. Before a **downgrade**, RouteCraft estimates this turn both ways and switches only if the cheaper model comes out cheaper.

**What is tracked.** After every main-loop answer, `usage.cache[family]` records when that model last served this conversation and the prompt it held (input + cache reads + cache writes of that request). Subagent answers are not recorded: they have their own conversations. A prefix is **warm** if its model served within the cache TTL (5 minutes by default; `/route cache 1h` for the 1-hour TTL, which also prices cache writes at the 1-hour rate). Each request refreshes the TTL, so the last request is what counts. This state is per session and cleared with it.

**The estimate (`hooks/cache.ts`).** For each of the two models, one turn costs:

| Part | Priced at |
|---|---|
| First request's prefix | cache read if warm, cache write if cold |
| The new prompt (about 4 characters per token) | cache write |
| Each later request in the turn | cache read of prefix + prompt |
| Output | output rate × requests × output per request |

Requests per turn and output per request are the session's own averages (last 10 turns; every request seen) once there are enough of them (3 turns, 3 requests). Until then they are **assumed** (3 requests, 600 output tokens) and the explanation says so. Output counts because it is often the larger difference: at 150k tokens of context, a cold Haiku turn can cost less than a warm Opus one purely on output price.

**Decision.** Only downgrades are checked. If the estimate says the cheaper model is not cheaper, the current model stays (`CACHE_COST`). Everything decided earlier is untouched and never reaches this check: a model you name, a `/route model` lock, a `/model` lock, "continue"-style prompts, and the low-confidence hold. An upgrade for quality (for example to Opus for architecture work) is never blocked. `/route explain`, `/route status` and `/route history` show the reason (the band shows only the route), for example:

```
Stayed on Sonnet: warm cache, switching to Haiku would not be cheaper — estimated this turn: Sonnet $0.063 vs Haiku $0.113 (150k-token prefix; assumed 3 requests and 600 output tokens per request).
```

**Where it flips.** With the assumed shape (3 requests, 600 output tokens per request), a warm current model and a cold cheaper one, the check keeps the current model once the context passes about:

| Downgrade | 5m TTL | 1h TTL |
|---|---|---|
| Opus → Sonnet | 8.8k tokens | 5.3k |
| Opus → Haiku | 252k | 100k |
| Sonnet → Haiku | 100k | 100k |
| Fable → Opus | 7.8k | 4.8k |

These come straight from the price table and the assumed shape, not from measured runs. They show where the rule bites, not what it saves. The 100k figures are Haiku 5.5's price tier boundary. The rest of the table is arithmetic you can reproduce from `hooks/pricing.ts`. Measured turn shapes move the numbers, and the explanation line always shows the two estimates it compared.

**Prices** live in one table, `hooks/pricing.ts`, copied from [the published pricing page](https://platform.claude.com/docs/en/about-claude/pricing) as of 2026-12-16 (`PRICES_CHECKED`). They change: re-check the page and update that date when you edit the table. Cache reads are not a flat fraction of input (0.05x on Opus and Sonnet 5.5, 0.1x on Haiku 5.5), and Haiku 5.5 costs more above 100k prompt tokens, so each row is explicit. A model with no row (an older version id, for example) is never priced: the check falls back to the old fixed rule, which keeps the current model when more than `cacheStickyTokens` (80k) tokens of context would be re-cached, and the explanation says no price was known.

**Limits.**
- It looks at one turn. A switch that would pay off across a long task is not credited, so the check leans toward staying.
- It assumes each model's cache is its own: the pricing page does not say whether a cache written by one model can be read by another.
- With no cache record yet (the mod just loaded, or a resumed session), the current model is assumed warm and the explanation says so.
- The usage the engine reports does not say which TTL a write used, so the TTL is the configured one, not an observation.
- Output length is taken to be the same on either model. A model that answers more verbosely would cost more than estimated.
- Estimated dollars are list-price estimates for comparing two options, not your bill, and no savings are claimed: the cost check is not measured against a baseline.

## Usage figures

- **Per-request tokens and the responding model** come from what the API reports. They're summed once per request. A turn's aggregate is used only when no request was seen.
- **Context window %, plan rate-limit windows, and the CLI cost ledger** come from `$.session.usage()` and are labeled as such. The ledger is an API list-price estimate, not your bill.
- No savings figure is shown, because there is no measured baseline. Missing values show as **unknown**.

## State and persistence

- **Session values** live in `$.state` (`routecraft.*`). They survive hot reloads, are scoped to the session, and are cleared on `/clear` and `/route reset`.
- **Across sessions**, `$.store` keeps `config` (mode, roles, limits), bounded per-session history (`history:<sessionId>`, 50 records, 20 sessions), comparable-run durations (`perf`) and the last finished workflow (`wf:last`).
- History records hold route metadata only: category, models, reason codes, timings and token counts. They never contain prompt text, code or tool output.

## Configuration

Mode is set with `/route mode` and the cache TTL with `/route cache`. Roles and limits live in the stored `config` object, sanitized on every read; see `hooks/config.ts` for defaults: `haiku` / `sonnet` / `opus`, cache TTL `5m`, max 3 skills, max 2 helpers, nesting off, `capAllAgents` off.

## Develop, test, load

```bash
claude plugin validate ~/Developer/routecraft
```

```bash
claude plugin test ~/Developer/routecraft
```

```bash
claude --plugin-dir ~/Developer/routecraft
```

The durable source is `~/Developer/routecraft` (a git repository). A Claude Code session that enabled hot reloading loads a synced copy from its session mods folder.

## Disable, uninstall, roll back

- Turn routing off without unloading anything: `/route mode off`. Prompts and requests then pass through unchanged and no helpers start.
- Unload it: start sessions without `--plugin-dir ~/Developer/routecraft`. A hot-reloaded session copy lives only for that session.
- Clear stored data: `/route reset --all`.
- Roll back: `git -C ~/Developer/routecraft log`, then check out an earlier commit.

## Limitations

- There is no API that lists the models an account can use. Availability is labeled *unverified* until `/route refresh --probe` or an observed response confirms it.
- Skill selection is guidance. The engine has no per-turn native enforcement, and RouteCraft reports whether the skill was actually invoked.
- Scout and Reviewer keep `Bash` for read-only inspection. Their read-only promise for shell commands rests on their instructions and your native permission rules.
- A `/model` lock is detected only for changes made during the session. A model chosen at launch is the baseline.
- The Agent tool resolves aliases on its own table (live: `haiku` → `claude-haiku-4-5-20251001`). Helpers therefore get a confirmed full id when one exists, and subagent answers never teach the resolver.
- Progress: helpers must follow the reporting instruction for milestones to appear; some end with none (shown as `completion unknown`, or `ended early`). Agents started by the `Workflow` tool carry ids the runtime does not list and are not tracked. An agent that started before the mod loaded is seen only from its `SubagentStart`/activity onward.
- Desktop app: `/route pane` ran from the message box, but a later `/route run …` typed there never reached the session (its record shows only `/route pane`), and the app showed "/route isn't a command here". Whether that is the app's slash-command handling or something else was not isolated; the pane's Run box avoids the question.
- A small inline pane shows only its first rows, so live cards are listed before waiting and finished ones; widen the terminal (or dock the pane in fullscreen) to see more. In the Desktop app the pane docks as a side panel and has been seen updating live (cards, milestones, activity, usage).
- Cross-session messaging is not used.

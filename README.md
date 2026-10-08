# RouteCraft

A Claude Code mod that picks an available model for each turn, matches the skills you actually have installed, and keeps helper agents bounded. It shows what it chose and why, in a band above the prompt, in a pane, and through `/route`.

Built against Claude Code 2.1.293's installed Mods declarations. Tests and live smoke runs used CLI 2.1.292, and the suite was re-run after the CLI auto-updated to 2.1.294 (102/102 passing).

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
3. **The real request model changes.** `turn.step` does not resolve aliases (live: `haiku` → `unrecognized_model`), so each alias is resolved to a full id: a configured id, else `ANTHROPIC_DEFAULT_<FAMILY>_MODEL`, else an id seen answering a main-loop request, else one derived from the session model's naming (labeled unverified). The router The `turn.step` hook sends each main-loop request of the turn with `next({ ...e, model })`. The route is fixed when the turn starts and is reused for every request in the turn. Subagent steps (those with an `agentId`) are never rewritten by the parent's route. Each request records the model the API reports as answering.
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
- Native permission checks are untouched. RouteCraft observes only the `Skill` tool and never answers or retries tool calls.
- When a downgrade would re-cache more than 80k context tokens, the current model is kept (`CACHE_STICKY`). A low-confidence switch is also held back.

## Usage figures

- **Per-request tokens and the responding model** come from what the API reports. They're summed once per request. A turn's aggregate is used only when no request was seen.
- **Context window %, plan rate-limit windows, and the CLI cost ledger** come from `$.session.usage()` and are labeled as such. The ledger is an API list-price estimate, not your bill.
- No savings figure is shown, because there is no measured baseline. Missing values show as **unknown**.

## State and persistence

- **Session values** live in `$.state` (`routecraft.*`). They survive hot reloads, are scoped to the session, and are cleared on `/clear` and `/route reset`.
- **Across sessions**, `$.store` keeps `config` (mode, roles, limits) and bounded per-session history (`history:<sessionId>`, 50 records, 20 sessions).
- History records hold route metadata only: category, models, reason codes, timings and token counts. They never contain prompt text, code or tool output.

## Configuration

Mode is set with `/route mode`. Roles and limits live in the stored `config` object, sanitized on every read; see `hooks/config.ts` for defaults: `haiku` / `sonnet` / `opus`, max 3 skills, max 2 helpers, nesting off, `capAllAgents` off.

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
- Desktop surface: the band and pane trees validate for `desktop` in tests, but a live Desktop render has not been verified.
- Cross-session messaging is not used.

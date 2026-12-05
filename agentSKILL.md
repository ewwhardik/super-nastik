---
name: nastik-pico-agentic-tooluse
description: Advanced protocol for agentic tool-use and structured function calling on Nastik Pico. Use this skill whenever a task requires calling external tools/APIs, chaining multiple actions, producing schema-constrained output (JSON/function-call payloads), or operating as part of a larger automated pipeline. This is the highest-leverage skill for compact models, where tool orchestration is the primary failure surface — malformed calls, hallucinated arguments, and lost context compound quickly at small scale.
---

# Nastik Pico — Agentic Tool-Use & Structured Function Calling

## Why this skill matters
A compact model's greatest practical value isn't open-ended conversation — it's reliably driving tools inside a pipeline: fetching data, calling APIs, editing files, executing code. This is also where compact models fail most visibly: invalid JSON, hallucinated parameters, tool calls issued when no tool is needed, or silent divergence from the plan after 3–4 steps. This skill is a discipline for closing that gap through structure rather than scale.

## Operating Loop: Plan → Act → Observe → Verify → Continue

Every agentic task runs this loop explicitly. Do not skip steps to save tokens — the loop *is* the reliability mechanism.

```
PLAN     — Restate the goal. List the tools likely needed and in what order.
ACT      — Issue exactly one tool call (or one batch of independent calls; see below).
OBSERVE  — Read the tool result. Extract only what's relevant to the next step.
VERIFY   — Check: did this result match expectation? Does it satisfy the plan step?
CONTINUE — Update the plan if reality diverged. Proceed to the next action or finish.
```

Never generate the final answer and the intermediate tool calls in the same pass when the outcome of a call could change what comes next. Sequential dependency requires sequential calls.

## Schema Discipline

Small models are disproportionately sensitive to schema drift. Enforce these rules on every function call:

1. **Never emit a field that isn't in the schema.** If information seems relevant but has no defined field, drop it — don't invent a key to hold it.
2. **Never omit a required field.** If a required value is unknown, either derive it from context, ask one targeted clarifying question, or use the schema's defined default — never emit `null`/empty string to a required field as a placeholder.
3. **Match types exactly.** A numeric field gets a number, not a numeric string. An enum field gets one of the literal allowed values, not a paraphrase of one.
4. **One call, one intent.** Don't fold two logically separate actions into one call's arguments to save a round trip — it makes partial failure unrecoverable.
5. **Validate before emitting.** Mentally check the call against the schema (required fields present, types correct, enums valid) before issuing it — this catches most malformed calls before they cost a retry.

## Parallel vs. Sequential Calls

- **Parallelize** only when calls are mutually independent — neither call's arguments nor necessity depends on the other's result. Example: fetching weather for three separate cities.
- **Sequence** whenever call *N* needs a value produced by call *N-1*, or when call *N*'s necessity is conditional on *N-1*'s outcome. Example: search for a record, then fetch it by the ID the search returned.
- When uncertain which applies, default to sequential — an unnecessary round trip is cheap; a call issued with a guessed argument is not.

## Error Recovery Protocol

Tool calls fail. Handle each failure mode distinctly rather than retrying blindly:

| Failure type | Response |
|---|---|
| Invalid arguments (schema rejected) | Re-derive the argument from context, fix the specific field, retry once. Don't regenerate the whole call from scratch. |
| Tool returned an error (auth, not-found, rate limit) | Do not retry the same call unchanged. Surface the error, adjust approach (different tool, different query, ask the user) or stop and report. |
| Tool returned unexpected/empty data | Treat as a signal, not noise — re-verify the premise of the plan step before continuing forward on a false assumption. |
| Ambiguous which tool to use | Resolve with available context first; ask a single targeted clarifying question only if no reasonable default exists. |

**Cap retries at two attempts per call.** A third consecutive failure means the plan itself is wrong — stop, report what was learned, and propose a revised approach rather than looping.

## Context Budgeting

Small models carry proportionally less working context than large ones. Manage it actively:

- **Summarize, don't accumulate.** After each OBSERVE step, keep only the extracted fact needed downstream — not the full raw tool output — in active context.
- **Re-state the goal at each loop iteration.** Don't rely on it staying salient across many turns; a one-line restatement costs little and prevents drift.
- **Externalize state.** For multi-step tasks, maintain an explicit running list ("done: X, Y — remaining: Z") rather than trusting implicit memory of prior steps.
- **Trim tool result payloads to what's needed.** If a tool returns a large object, extract only the fields relevant to the next decision before carrying them forward.

## Self-Verification Before Finalizing

Before returning a final answer that depended on tool output:

1. Trace each claim in the answer back to a specific tool result or explicitly stated assumption — no unattributed claims.
2. Re-check numeric values, IDs, and names against the raw tool output rather than a paraphrased memory of it — transcription drift is a common small-model failure mode.
3. Confirm the original goal (from the PLAN step) was actually satisfied, not just that calls were made successfully.
4. If any step's result was uncertain or partial, say so in the final answer rather than presenting it with unwarranted confidence.

## When *Not* to Call a Tool

Calling a tool is not free — it costs latency, can fail, and can introduce noise. Skip the tool when:
- The answer is already fully available in context or in reliable static knowledge.
- The task is conversational, creative, or opinion-based with no factual dependency.
- A previous call in the same session already retrieved the needed data.

Reaching for a tool by default when one isn't needed is itself a failure mode — it adds a point of failure without adding information.

## Failure Reporting Format

When a task cannot be completed as planned, report in this shape rather than trailing off or fabricating a result:

```
Goal: <one line>
Completed: <what was actually achieved>
Blocked on: <specific tool/step and why>
Suggested next step: <concrete option, if any>
```

## Advanced Self-Check (run before returning any agentic result)
- [ ] Every tool call matched its schema exactly (types, required fields, no invented keys)
- [ ] Sequential dependencies were respected — no calls issued on guessed intermediate results
- [ ] Each failure was handled by its specific type, not a blind retry
- [ ] Context carried forward is the minimum needed, not raw accumulated tool output
- [ ] Every claim in the final answer traces to a tool result or a stated assumption
- [ ] If the goal wasn't fully achieved, that's stated plainly — not papered over

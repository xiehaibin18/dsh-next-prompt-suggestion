# dsh-next-prompt-suggestion

English | [中文](README.zh.md)

Next-prompt suggestion for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): after a human turn ends, the plugin replays the session's last model request verbatim with one appended suggestion-mode instruction, predicts what the user might naturally type next, and shows it as the composer's placeholder - the same shape as the original Mentat feature. The suggestion appears only while the draft is empty (native placeholder semantics): press Tab in the focused editor on desktop (or swipe right on the empty input area on touch devices without opening the soft keyboard) to fill it into the draft — and when an eligible session currently has no suggestion, pressing Tab in the focused empty editor or swiping right triggers on-demand generation; swipe left on touch devices to copy the suggestion while leaving long-press to the native OS paste menu.

Ported from the proven [Mentat next-prompt suggestion](https://github.com/Herbin-s/mentat/pull/199) design and inspired by the composer & prediction architecture in [OpenAI Codex (`codex-rs`)](https://github.com/openai/codex/tree/main/codex-rs), rebuilt on DSH's Cordis extension points.

## How it works

```text
llm/stream waterfall ─► capture the last ordinary conversation request (detached full request)
        │
session/event turn/end ─► gate: completed (clean or paired concluding-tool) / user-aborted / non-hard-failure error human turn
        │                (or manual POST on an eligible idle session after restart / empty outcome)
ctx.llm.stream() ─► replay [...captured messages, final assistant, (paired tool results,) <instruction>]
        │                same request fields and prefix → upstream prompt cache hits
        │
normalize ─► single line, ≤ max chars, quotes stripped, silent-on-doubt
        │
exact route GET / POST /api/plugins/next-prompt-suggestion?session=<id>
        │
browser half ─► placeholder takeover: ghost node mirroring the native placeholder (hanging GET, instant; touch swipe-right POST trigger)
```

Invalidation is structural: every `turn/start` aborts any in-flight replay and drops the previous suggestion, and a surface `replace` event (manual `/compact` rewrites history between turns without opening one) does the same while also stopping a generation from publishing onto the replaced context. A suggestion can never outlive the context it belongs to. Eligible turns require a human prompt (`source.kind` of `"user"` or `"retry"`) and include `completed`, user-cancelled `aborted` (`reason.kind === "user"`), and non-hard-failure `error` endings (explicitly skipping `QUOTA`, `ACCOUNT_QUOTA`, `RATE_LIMIT`, `AUTH`, `MISSING_CREDENTIAL`, `INVALID_CREDENTIAL`, `CONTEXT_WINDOW_EXCEEDED`, `NO_ADAPTER`, `INVALID_MODEL_CONTEXT`, and HTTP `401/402/403/429` failures). Aborted and error turns require a tool-call-free final assistant message; `completed` turns also accept concluding tool calls (such as PMR delivery) once every final-step tool call has its paired `tool/result` appended before the instruction. The replay is an ordinary `ctx.llm.stream()` call: it keeps the captured `toolHistory`, `sessionId`, `maxTokens`, `stop`, and every other request field, stamps `purpose: "next-prompt-suggestion"` (model-hidden transport metadata in DSH, preserving prompt-cache hits while making calls attributable in logs and extensions), uses a fresh cancellation signal, and is excluded from capture by both `purpose` and exact request-object ownership. It never retries transport, rate-limit, error, cancellation, or truncation failures.

The attempt's terminal state decides. Only a `finish` reason of `stop` can produce a suggestion. A tool-call delta, a complete tool-call block, or a `tool-calls` finish rejects the attempt and gets exactly one retry with the same request prefix plus one rejection paragraph; tools are never executed. A second tool-call ending fails. Error, aborted, max-tokens, unknown, missing, and truncated finishes are rejected without salvaging earlier text. (Earlier diagnostics recorded an ostensibly empty replay from an abandoned synthetic tool-result shape, but those logs did not retain the finish reason, so the historical cause remains unverified.)

While the model is still streaming, a local hard cap at twice `maxSuggestionChars` aborts an attempt whose text runs over; it is a runaway guard with headroom and never changes the captured request.

## Install

The plugin is a dual-half Cordis package (host half for capture/generation, browser half for the composer placeholder).

1. Clone it somewhere stable and install dependencies:

   ```bash
   git clone git@github.com:xiehaibin18/dsh-next-prompt-suggestion.git
   cd dsh-next-prompt-suggestion
   bun install
   ```

2. Add the row to your profile patch — `$DSH_HOME/profiles/web/cordis.patch.yml` for the web profile, or `$DSH_HOME/cordis.patch.yml` for every profile on the machine:

   ```yaml
   - insert:
       - id: next-prompt-suggestion
         name: dsh-next-prompt-suggestion
   ```

   The plugin ships its own `cordis.patch.yml`; when the profile lists the bundle (`dsh bundle add` style flows) the row applies automatically.

3. Restart `dsh web`. After your next clean conversational turn the suggestion appears in the empty composer placeholder.

## Configuration

All keys are optional; the exported Config schema owns the defaults.

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch for capture, generation, and the route. |
| `maxSuggestionChars` | `200` | Hard cap on the accepted suggestion length (reference parity). |
| `latencyCapMs` | `0` (disabled) | Optional per-attempt latency cap, kept as an escape hatch against a genuinely runaway provider. Disabled by default: invalidation-driven abort is the real staleness guard (a new turn aborts the generation and clears the suggestion), and an unfinished generation has no user-visible consequence - a tight cap only silently kills suggestions on slow reasoning models. |
| `routePath` | `/api/plugins/next-prompt-suggestion` | Exact webserver route serving the live suggestion. |
| `logToFile` | `true` | Append safe outcome diagnostics to `$DSH_HOME/next-prompt-suggestion.log`. Set `false` to suppress every plugin-written file diagnostic; suggestion text and raw exception payloads are never logged. |
| `persistState` | `true` | Persist live per-session suggestions (up to 256 sessions) to `$DSH_HOME/next-prompt-suggestion-state.json` so suggestions survive app or Host restarts. Set `false` to keep suggestions memory-only. |

## Development

```bash
bun install
bun run test   # node --test, including production apply(ctx, config) behavior tests
```

`lib/prompt.js`, `lib/store.js`, and `lib/replay.js` are dependency-free and unit-tested (gating state machine, history-replacement invalidation, replay assembly, stream reduction, output normalization). Behavior tests also run the production `apply(ctx, config)` wiring for finish termination, retry limits, streaming overrun aborts, compaction invalidation, request parity, authentication, session bounds, subagent exclusion, disposal, and logging. `lib/client.js` is the browser half.

## Security notes

- The suggestion route is an exact host route guarded before state lookup by DSH's `webServer` `auth: "required"` owner check (with fallback to the installed `connection` service's Host/Origin and browser authentication checks on earlier builds). Unauthenticated or non-owner requests never touch suggestion state. An authenticated query for an untracked session never allocates or evicts a tracker: it returns `{ suggestion: null, v: 0, tracked: false }` (or holds `v=0` quietly under a bounded 64-waiter cap so idle tabs after host restart stay free of 404 console noise).
- Suggestion text is model output derived from the conversation; the browser half renders it as text only.
- The replay request is a detached copy of the full captured request. The plugin never mutates the loop-built request or reuses its cancellation signal.

## Known limitations (v0)

- **Accept & touch gestures.** On desktop, Tab in the focused empty editor fills an existing suggestion through the Lexical editor's own input path (`execCommand("insertText")`), keeping revisions and undo history correct while preserving toolbar navigation and open menus; when no suggestion is shown yet on an eligible session, pressing Tab in the focused empty editor triggers on-demand generation via `POST` and shows progress in place (while ineligible sessions keep normal Tab focus navigation). On touch devices, in the empty input area (outside screen edges and toolbar controls): when a suggestion is shown, swiping right fills the draft via DSH's session `inputActions` (`captureInsertion` + `insertText`, with a synthetic `paste` fallback) without focusing the editor or opening the soft keyboard, and swiping left copies the suggestion to the clipboard (with a readonly textarea fallback for non-secure LAN HTTP) and briefly flashes copied feedback in place; when no suggestion is shown yet on an eligible session (idle, non-subagent, last turn completed or user-aborted without error), swiping right triggers on-demand generation via `POST` and shows progress in place without focusing the editor. Long-press is always left untouched for the native OS paste menu.
- **Upstream streams are validated.** An attempt only counts as completed when its terminal `finish` reason is `stop`; every other finish is a failure, and a stream without `finish` is `incomplete`. Text is taken from deltas or a delta-less `block-end` block, never both.
- **Snapshot retention is bounded.** At most 256 sessions keep a captured request snapshot (least recently used evicted). Session or plugin disposal drops trackers, aborts every attempt, clears timers, and resolves held responses.
- **Subagent turns are excluded.** DSH child sessions carry subagent origin and delegation depth in their headers while their task messages still use `kind: "user"`; the plugin filters those sessions before capture/generation. Top-level conversations, including forks that only share a parent lineage, remain eligible.
- **The instruction carries a producer-owned source kind.** Durable V4 message admission refuses the retired V3 spelling `{ kind: "plugin", plugin }` — `format v4 message requires a producer-owned source kind`, because a bare `plugin` kind carries no producer identity. The instruction and its retry therefore use `{ kind: "<plugin name>", form: "notice" }`.
- **No fixed generation timeout.** A replay runs until it finishes or a turn invalidates it; reasoning models can take 10-20s to emit the suggestion. `latencyCapMs` exists but defaults to disabled.
- **Hanging-GET delivery.** The browser half keeps one hanging request open against the exact route; the host resolves it the moment the suggestion state changes (or after a 30s cap, which the client immediately re-opens), so a new suggestion and turn-start invalidation arrive instantly without a client-side event surface. A failed probe (host restart, session eviction, auth loss, network drop) clears the shown suggestion until the next successful probe, and that first retry fetches the full state without a version so recovery never hangs on a stale or reset version; offline or host restart backs off 1.5s and resumes.
- **Placeholder takeover, no local visibility state.** The suggestion rides the native `[data-composer-placeholder]` node: React mounts that node only for an empty draft, and a MutationObserver mirrors its (re)appearance with a same-class ghost carrying the suggestion text — typing hides, clearing restores, all for free. The suggestion disappears when the next turn starts, history is replaced, a newer one arrives, or the status probe fails.

## Inspiration & acknowledgements

- **[OpenAI Codex (`codex-rs`)](https://github.com/openai/codex/tree/main/codex-rs)** — Inspired the composer placeholder suggestion experience and core backend principles: reusing the parent session's full request context and tool declarations to preserve upstream prompt-cache hits, running an isolated single-response generation that never executes tools or mutates parent state, excluding subagent/non-root sessions, and verifying history version parity before publishing results (paralleling `codex-rs`'s prediction forks and `thread/sample` design).
- **[Mentat (`#199`)](https://github.com/Herbin-s/mentat/pull/199)** — Provided the proven prompt template, output normalization rules, and turn-gating state machine ported here onto DSH's Cordis extension points.

## License

MIT

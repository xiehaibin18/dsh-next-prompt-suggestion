/**
 * Per-session suggestion state machine: captured request snapshots, turn
 * gating, and the live suggestion. Pure bookkeeping - no LLM calls, no
 * timers, no host services; the service layer in index.js drives it.
 * @module dsh-next-prompt-suggestion/store
 */

const hasToolCallBlocks = (message) =>
	Array.isArray(message?.content) && message.content.some((block) => block.type === "tool-call")

const toolCallIdsOf = (message) =>
	Array.isArray(message?.content)
		? message.content
				.filter((block) => block.type === "tool-call" && typeof block.id === "string" && block.id.length > 0)
				.map((block) => block.id)
		: []

/** Direct human turn origins (a fresh prompt or an explicit user Retry click). */
const HUMAN_MESSAGE_KINDS = new Set(["user", "retry"])

/**
 * Structured turn-end error codes where replaying another model request would
 * waste quota, worsen throttling, or deterministically fail again.
 */
const BLOCKED_TURN_ERROR_CODES = new Set([
	"QUOTA",
	"ACCOUNT_QUOTA",
	"RATE_LIMIT",
	"AUTH",
	"MISSING_CREDENTIAL",
	"INVALID_CREDENTIAL",
	"CONTEXT_WINDOW_EXCEEDED",
	"NO_ADAPTER",
	"INVALID_MODEL_CONTEXT",
])

/** HTTP statuses that mirror the blocked error classes even on custom adapters. */
const BLOCKED_TURN_ERROR_STATUSES = new Set([401, 402, 403, 429])

const isBlockedTurnError = (error) => {
	if (error === null || typeof error !== "object") return false
	if (typeof error.code === "string" && BLOCKED_TURN_ERROR_CODES.has(error.code.toUpperCase())) return true
	if (typeof error.status === "number" && BLOCKED_TURN_ERROR_STATUSES.has(error.status)) return true
	return false
}

/**
 * Return null when a turn/end reason qualifies for suggestion generation, or
 * a structured skip reason otherwise.
 *
 * Eligible endings:
 * - `completed`
 * - `aborted` when explicitly cancelled by the user (`reason.kind === "user"`)
 * - `error` except quota/rate-limit/auth/credential/context-limit/config hard failures
 */
const turnEndRejectionReason = (reason) => {
	if (reason === null || typeof reason !== "object") return "turn_not_eligible"
	if (reason.kind === "completed") return null
	if (reason.kind === "aborted") {
		return reason.reason?.kind === "user" ? null : "turn_aborted_non_user"
	}
	if (reason.kind === "error") {
		return isBlockedTurnError(reason.error) ? "turn_error_blocked" : null
	}
	return "turn_not_eligible"
}

/**
 * A surface `replace` event rewrites already-captured history (manual
 * `/compact` runs between turns or mid-turn), so any captured replay snapshot
 * or settlement before the replacement no longer describes the live surface.
 * Append markers carry the literal `"append"`; any other defined `surfaceOp`
 * is a replacement.
 */
const isReplacementSurfaceEvent = (event) =>
	event !== null &&
	typeof event === "object" &&
	event.surfaceOp !== undefined &&
	event.surfaceOp !== "append"

/**
 * Detach one JSON-shaped request value. GenerateOptions messages, tools, and
 * tool history are durable JSON values; structuredClone preserves their full
 * nested prefix while keeping replay state independent of the caller.
 */
const copyRequestValue = (value) => structuredClone(value)

const copyMessage = (message) => copyRequestValue(message)

/**
 * Subagent executions carry durable lineage in the session header. A fork may
 * share `parentSession` without subagent origin and is still an independent,
 * interactive conversation, so only host-declared child identity qualifies.
 */
const isSubagentSession = (session) => {
	const header = session !== null && typeof session === "object" ? session.header : undefined
	return (
		header !== null &&
		typeof header === "object" &&
		(header.origin === "subagent" || (typeof header.delegationDepth === "number" && header.delegationDepth > 0))
	)
}

const toolResultCallId = (message) =>
	typeof message?.toolCallId === "string"
		? message.toolCallId
		: typeof message?.source?.callId === "string"
			? message.source.callId
			: null

/**
 * Verify that the final assistant settlement (and any paired concluding tool
 * results) still appear at the tail of the session's derived message surface.
 */
const derivedHistoryMatchesSettlement = (derivedMessages, last, concludingToolComplete) => {
	if (!Array.isArray(derivedMessages) || derivedMessages.length === 0) return false
	const anchorId = last.message?.id
	if (typeof anchorId !== "string" || anchorId.length === 0) return false
	let anchorIndex = -1
	for (let index = derivedMessages.length - 1; index >= 0; index -= 1) {
		if (derivedMessages[index]?.id === anchorId) {
			anchorIndex = index
			break
		}
	}
	if (anchorIndex === -1) return false
	const tail = derivedMessages.slice(anchorIndex + 1)
	if (!concludingToolComplete) {
		return tail.length === 0
	}
	if (tail.length !== last.toolCallIds.length) return false
	const seen = new Set()
	for (const entry of tail) {
		if (entry === null || typeof entry !== "object" || entry.role !== "tool") return false
		const callId = toolResultCallId(entry)
		if (callId === null || !last.toolCallIds.includes(callId) || seen.has(callId)) return false
		seen.add(callId)
	}
	return seen.size === last.toolCallIds.length
}

/**
 * Inspect a live DSH `Session` (e.g. a conversation loaded after Host restart)
 * and summarize its latest turn state from durable events.
 *
 * Returns `{ open, turn, humanOrigin, endReason, lastAssistant, replacedAfterTurn }`
 * or `null` when the session has no turn events yet.
 */
const summarizeSessionEvents = (events) => {
	if (!Array.isArray(events) || events.length === 0) return null
	let open = false
	let turn = null
	let humanOrigin = false
	let endReason = null
	let lastAssistant = null
	let replacedAfterTurn = false

	for (const event of events) {
		if (event === null || typeof event !== "object") continue
		const replaced = isReplacementSurfaceEvent(event)
		if (event.type === "turn/start") {
			open = true
			turn = event.data?.turn ?? null
			humanOrigin = false
			endReason = null
			lastAssistant = null
			replacedAfterTurn = false
		} else if (event.type === "user/message") {
			if (open && event.data?.source !== undefined && HUMAN_MESSAGE_KINDS.has(event.data.source.kind)) {
				humanOrigin = true
			}
		} else if (event.type === "assistant/attempt") {
			if (open && event.data?.turn === turn) {
				// A new assistant attempt supersedes any earlier step's settlement.
				lastAssistant = null
			}
		} else if (event.type === "assistant/message") {
			if (open && event.data?.turn === turn && event.data?.message !== undefined) {
				const message = event.data.message
				lastAssistant = {
					step: event.data.step,
					message,
					hasToolCalls: hasToolCallBlocks(message),
					toolCallIds: toolCallIdsOf(message),
					matchedToolCallIds: new Set(),
					toolResults: [],
				}
			}
		} else if (event.type === "tool/result") {
			const resultMessage = event.data?.message
			if (
				open &&
				lastAssistant !== null &&
				event.data?.turn === turn &&
				event.data?.step === lastAssistant.step &&
				resultMessage !== null &&
				typeof resultMessage === "object"
			) {
				const callId = toolResultCallId(resultMessage)
				if (callId !== null && lastAssistant.toolCallIds.includes(callId) && !lastAssistant.matchedToolCallIds.has(callId)) {
					lastAssistant.matchedToolCallIds.add(callId)
					lastAssistant.toolResults.push(resultMessage)
				}
			}
		} else if (event.type === "turn/end") {
			if (event.data?.turn === turn) {
				open = false
				endReason = event.data?.reason ?? null
			}
		}
		if (replaced) {
			if (open) {
				// A mid-turn surface replacement invalidates any settlement
				// recorded prior to the replacement event.
				if (event.type !== "assistant/message") lastAssistant = null
			} else {
				replacedAfterTurn = true
			}
		}
	}

	if (turn === null) return null
	return { open, turn, humanOrigin, endReason, lastAssistant, replacedAfterTurn }
}

/**
 * Whether a persisted suggestion still matches a loaded DSH `Session`.
 * Strictly requires a loaded live session with `snapshotEvents()`: returns
 * `false` when the session is missing/unloaded, a subagent, currently running
 * a turn, compacted after the turn, or moved past the suggestion's turn or
 * anchor message (including when the derived history no longer retains it).
 */
const isPersistedSuggestionFresh = (entry, session) => {
	if (entry === null || typeof entry !== "object") return false
	if (session === null || typeof session !== "object") return false
	if (isSubagentSession(session)) return false
	if (typeof session.snapshotEvents !== "function") return false
	const summary = summarizeSessionEvents(session.snapshotEvents())
	if (summary === null) return false
	if (summary.open || summary.replacedAfterTurn) return false
	if (summary.turn !== entry.turn) return false
	if (summary.lastAssistant === null || summary.lastAssistant.message?.id !== entry.anchorMessageId) return false
	if (typeof session.deriveMessages === "function") {
		const derived = session.deriveMessages()
		const concludingToolComplete =
			summary.lastAssistant.hasToolCalls &&
			summary.endReason?.kind === "completed" &&
			summary.lastAssistant.toolCallIds.length > 0 &&
			summary.lastAssistant.matchedToolCallIds.size === summary.lastAssistant.toolCallIds.length
		if (!derivedHistoryMatchesSettlement(derived, summary.lastAssistant, concludingToolComplete)) return false
	}
	return true
}

/**
 * Lightweight eligibility check for on-demand manual generation against a
 * loaded DSH `Session`. Avoids `toolHistory()` lookup and deep cloning so
 * routine status polls stay cheap.
 */
const inspectSessionEligibility = (session) => {
	if (session === null || typeof session !== "object") return { eligible: false, reason: "session_not_loaded" }
	if (isSubagentSession(session)) return { eligible: false, reason: "subagent" }
	if (
		typeof session.snapshotEvents !== "function" ||
		typeof session.requestHeader !== "function" ||
		typeof session.deriveMessages !== "function"
	) {
		return { eligible: false, reason: "session_api_unavailable" }
	}
	const summary = summarizeSessionEvents(session.snapshotEvents())
	if (summary === null) return { eligible: false, reason: "no_turns" }
	if (summary.open) return { eligible: false, reason: "turn_in_progress" }
	if (summary.replacedAfterTurn) return { eligible: false, reason: "history_replaced" }
	const endKind = summary.endReason?.kind
	const endAllowed =
		endKind === "completed" || (endKind === "aborted" && summary.endReason?.reason?.kind === "user")
	if (!endAllowed) return { eligible: false, reason: endKind === "error" ? "last_turn_errored" : "turn_not_eligible" }
	const last = summary.lastAssistant
	if (last === null) return { eligible: false, reason: "no_assistant_settlement" }
	const concludingToolComplete =
		last.hasToolCalls &&
		endKind === "completed" &&
		last.toolCallIds.length > 0 &&
		last.matchedToolCallIds.size === last.toolCallIds.length
	if (last.hasToolCalls && !concludingToolComplete) {
		return { eligible: false, reason: "final_assistant_has_tool_calls" }
	}
	const header = session.requestHeader()
	if (
		header === undefined ||
		header === null ||
		typeof header.config?.provider !== "string" ||
		typeof header.config?.model !== "string"
	) {
		return { eligible: false, reason: "no_request_header" }
	}
	const derivedMessages = session.deriveMessages()
	if (!Array.isArray(derivedMessages) || derivedMessages.length === 0) {
		return { eligible: false, reason: "no_derived_messages" }
	}
	if (!derivedHistoryMatchesSettlement(derivedMessages, last, concludingToolComplete)) {
		return { eligible: false, reason: "history_replaced" }
	}
	return {
		eligible: true,
		turn: summary.turn,
		lastAssistant: last,
		header,
		derivedMessages,
	}
}

/**
 * Inspect a loaded DSH `Session` and materialize a detached replay action for
 * on-demand generation. Call only once after POST admission so routine GET
 * polls do not clone full message histories.
 */
const inspectSessionForReplay = (session, sessionId) => {
	const check = inspectSessionEligibility(session)
	if (check.eligible !== true) return check
	const snapshot = copyRequestValue({
		...check.header.config,
		messages: check.derivedMessages,
		...(typeof session.toolHistory === "function" ? { toolHistory: session.toolHistory() } : {}),
		...(check.header.tools !== undefined ? { tools: check.header.tools } : {}),
		sessionId: sessionId ?? session.id,
	})
	return {
		eligible: true,
		action: {
			type: "generate",
			snapshot,
			assistant: copyMessage(check.lastAssistant.message),
			toolResults: [],
			alreadyIncludesSettlement: true,
			turn: check.turn,
		},
	}
}

/**
 * One session's tracker. Events are applied in log order; every
 * `onSessionEvent` returns the action the service layer must take:
 *
 * - `cancel_inflight` - a new turn opened or history was replaced; abort any
 *   running replay and drop the previous suggestion (it is stale by definition).
 * - `generate` - a human turn completed cleanly; replay the captured request.
 * - `none` - no service-layer work.
 */
class SuggestionTracker {
	constructor() {
		/** Last ordinary conversation request of the session, or null. */
		this.snapshot = null
		/** History context version active when `this.snapshot` was captured. */
		this.snapshotContextVersion = 0
		/** Monotonic capture sequence identifying the latest captured request. */
		this.captureSeq = 0
		/** Open-turn bookkeeping: { turn, humanOrigin, lastAssistant } or null. */
		this.turn = null
		/** Live suggestion: { text, turn, anchorMessageId, createdAt } or null. */
		this.suggestion = null
		/**
		 * Last turn eligible for on-demand manual regeneration (completed or
		 * user-aborted without error), cleared on turn/start or surface replace.
		 */
		this.eligibleTurn = null
		/** True while a replay generation is in flight for this session. */
		this.generating = false
		/**
		 * Monotonic state version, bumped on every suggestion, generating, or
		 * manual-eligibility transition. The route layer hands it to hanging
		 * GETs so state changes can be pushed the moment they happen.
		 */
		this.version = 0
		/**
		 * Monotonic history-shape version, bumped whenever a surface
		 * `replace` event rewrites the conversation. Both captured snapshots
		 * and in-flight generations verify parity against this counter so a
		 * replacement can never publish onto stale context.
		 */
		this.contextVersion = 0
		/** Change hook set by the service layer; receives the new version. */
		this.onChange = null
	}

	notifyChange() {
		this.version += 1
		if (this.onChange !== null) this.onChange(this.version)
	}

	/**
	 * Capture one dispatched model request. The service layer selects ordinary
	 * conversation calls and excludes its own suggestion requests before
	 * calling this method.
	 *
	 * @param options - the `llm/stream` waterfall's GenerateOptions.
	 */
	captureRequest(options) {
		if (typeof options.sessionId !== "string") return
		const { signal: _signal, ...request } = options
		this.captureSeq += 1
		this.snapshot = copyRequestValue(request)
		this.snapshotContextVersion = this.contextVersion
		if (this.turn !== null) {
			// A new model call within the same turn begins a new step: clear any
			// earlier step's assistant settlement so a failure/abort on this step
			// cannot replay the prior assistant message twice.
			this.turn.lastAssistant = null
		}
	}

	/**
	 * Apply one durable session event.
	 *
	 * @param event - a SessionEvent (`turn/start`, `user/message`,
	 *   `assistant/message`, `assistant/attempt`, `tool/result`, `turn/end`, ...).
	 * @returns the service-layer action; see the class doc.
	 */
	onSessionEvent(event) {
		const wasManualEligible = this.canManualGenerate()
		let notified = false
		const markChanged = () => {
			notified = true
			this.notifyChange()
		}

		const historyReplaced = isReplacementSurfaceEvent(event)
		if (historyReplaced) {
			this.contextVersion += 1
			this.snapshot = null
			if (this.turn !== null && event.type !== "assistant/message") {
				this.turn.lastAssistant = null
			}
		}

		let action = { type: "none" }
		if (event.type === "turn/start") {
			this.turn = { turn: event.data.turn, humanOrigin: false, lastAssistant: null }
			this.eligibleTurn = null
			if (this.suggestion !== null) {
				this.suggestion = null
				markChanged()
			}
			action = { type: "cancel_inflight" }
		} else if (event.type === "user/message") {
			// Only a direct human prompt (or explicit user Retry) makes the turn
			// suggestion-worthy; plugin-injected context (`agent.inject()`,
			// memory heads, cron notifications, goal rounds) does not.
			if (this.turn !== null && event.data.source !== undefined && HUMAN_MESSAGE_KINDS.has(event.data.source.kind)) {
				this.turn.humanOrigin = true
			}
		} else if (event.type === "assistant/attempt") {
			if (this.turn !== null && event.data?.turn === this.turn.turn) {
				this.turn.lastAssistant = null
			}
		} else if (event.type === "assistant/message") {
			if (this.turn !== null && event.data.turn === this.turn.turn) {
				const message = event.data.message
				this.turn.lastAssistant = {
					step: event.data.step,
					message: copyMessage(message),
					hasToolCalls: hasToolCallBlocks(message),
					toolCallIds: toolCallIdsOf(message),
					matchedToolCallIds: new Set(),
					toolResults: [],
					captureSeq: this.captureSeq,
					contextVersion: this.contextVersion,
				}
			}
		} else if (event.type === "tool/result") {
			const last = this.turn?.lastAssistant ?? null
			const resultMessage = event.data?.message
			if (
				last !== null &&
				event.data.turn === this.turn.turn &&
				event.data.step === last.step &&
				resultMessage !== null &&
				typeof resultMessage === "object"
			) {
				const callId = toolResultCallId(resultMessage)
				if (callId !== null && last.toolCallIds.includes(callId) && last.matchedToolCallIds.has(callId) === false) {
					last.matchedToolCallIds.add(callId)
					last.toolResults.push(copyMessage(resultMessage))
				}
			}
		} else if (event.type === "turn/end") {
			if (this.turn !== null && event.data?.turn !== undefined && event.data.turn !== this.turn.turn) {
				action = { type: "none", reason: "turn_mismatch" }
			} else {
				const endRejection = turnEndRejectionReason(event.data.reason)
				if (endRejection !== null) action = { type: "none", reason: endRejection }
				else if (this.turn === null) action = { type: "none", reason: "no_open_turn" }
				else {
					const last = this.turn.lastAssistant
					const concludingToolComplete =
						last !== null &&
						last.hasToolCalls &&
						event.data.reason?.kind === "completed" &&
						last.toolCallIds.length > 0 &&
						last.matchedToolCallIds.size === last.toolCallIds.length
					const replayReady =
						last !== null &&
						(!last.hasToolCalls || concludingToolComplete) &&
						this.snapshot !== null &&
						this.snapshotContextVersion === this.contextVersion &&
						last.contextVersion === this.contextVersion &&
						last.captureSeq === this.captureSeq
					const endKind = event.data.reason?.kind
					const manualCleanEnd =
						endKind === "completed" || (endKind === "aborted" && event.data.reason?.reason?.kind === "user")
					const replayMaterial = replayReady
						? {
								type: "generate",
								snapshot: this.snapshot,
								assistant: last.message,
								toolResults: concludingToolComplete ? last.toolResults : [],
								turn: this.turn.turn,
								contextVersion: this.contextVersion,
							}
						: null
					if (this.turn.humanOrigin !== true) {
						// Automatic generation skips non-human turns (such as scheduled
						// runs), but retain clean replay material so an explicit manual
						// Tab / swipe-right trigger from the user still works.
						this.eligibleTurn = manualCleanEnd && replayMaterial !== null ? { ...replayMaterial } : null
						action = { type: "none", reason: "not_human_origin" }
					} else if (last === null) action = { type: "none", reason: "no_assistant_settlement" }
					else if (last.hasToolCalls && concludingToolComplete === false) {
						action = { type: "none", reason: "final_assistant_has_tool_calls" }
					} else if (this.snapshot === null) action = { type: "none", reason: "no_captured_snapshot" }
					else if (
						this.snapshotContextVersion !== this.contextVersion ||
						last.contextVersion !== this.contextVersion ||
						last.captureSeq !== this.captureSeq
					) {
						action = { type: "none", reason: "history_replaced" }
					} else {
						this.suggestion = null
						action = replayMaterial
						// Keep clean (non-error) turn material so the user can
						// manually trigger suggestion generation later if the first
						// attempt stayed silent or failed.
						this.eligibleTurn = manualCleanEnd ? { ...action } : null
					}
				}
				// Turn is now closed; keep `eligibleTurn` if populated above.
				this.turn = null
			}
		}
		if (historyReplaced) {
			this.eligibleTurn = null
			if (this.suggestion !== null) {
				this.suggestion = null
				markChanged()
			}
			// A `generate` action and a replacement cannot share one event
			// (turn/end is log-only); any other event type yields a cancel.
			if (action.type !== "generate") action = { type: "cancel_inflight", reason: "history_replaced" }
		}
		if (!notified && this.canManualGenerate() !== wasManualEligible && action.type !== "generate") {
			this.notifyChange()
		}
		return action
	}

	setGenerating(active) {
		const next = active === true
		if (this.generating === next) return
		this.generating = next
		this.notifyChange()
	}

	canManualGenerate() {
		return this.suggestion === null && this.generating === false && this.eligibleTurn !== null
	}

	hydrateSuggestion(suggestion) {
		this.suggestion = suggestion
		if (this.version < 1) this.version = 1
	}

	setSuggestion(suggestion) {
		const replacing =
			this.suggestion !== null && suggestion !== null && this.suggestion.text === suggestion.text
		this.suggestion = suggestion
		if (!replacing) this.notifyChange()
	}

	getSuggestion() {
		return this.suggestion
	}
}

export {
	SuggestionTracker,
	inspectSessionEligibility,
	inspectSessionForReplay,
	isPersistedSuggestionFresh,
	isReplacementSurfaceEvent,
	isSubagentSession,
}

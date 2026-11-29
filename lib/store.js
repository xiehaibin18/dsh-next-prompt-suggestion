/**
 * Per-session suggestion state machine: captured request snapshots, turn
 * gating, and the live suggestion. Pure bookkeeping - no LLM calls, no
 * timers, no host services; the service layer in index.js drives it.
 * @module dsh-next-prompt-suggestion/store
 */

const hasToolCallBlocks = (message) => message.content.some((block) => block.type === "tool-call")

const toolCallIdsOf = (message) =>
	message.content
		.filter((block) => block.type === "tool-call" && typeof block.id === "string" && block.id.length > 0)
		.map((block) => block.id)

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
 * - `error` except quota/rate-limit/auth/context-limit/config hard failures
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
 * `/compact` runs between turns and never opens one), so the captured replay
 * snapshot no longer describes the live conversation. Append markers carry
 * the literal `"append"`; any other defined `surfaceOp` is a replacement.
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

/**
 * Inspect a live DSH `Session` (e.g. a conversation loaded after Host restart)
 * and summarize its latest turn state from durable events.
 *
 * Returns `{ open, humanOrigin, turn, endReason, lastAssistant, hasCompactionAfter }`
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
				const callId =
					typeof resultMessage.toolCallId === "string"
						? resultMessage.toolCallId
						: typeof resultMessage.source?.callId === "string"
							? resultMessage.source.callId
							: null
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
		if (replaced && !open) replacedAfterTurn = true
	}

	if (turn === null) return null
	return { open, turn, humanOrigin, endReason, lastAssistant, replacedAfterTurn }
}

/**
 * Whether a persisted suggestion still matches a loaded DSH `Session`.
 * Returns `false` if the session is a subagent, currently running a turn,
 * compacted after the turn, or moved past the suggestion's turn/anchor message.
 */
const isPersistedSuggestionFresh = (entry, session) => {
	if (entry === null || typeof entry !== "object") return false
	if (session === null || typeof session !== "object") return true
	if (isSubagentSession(session)) return false
	if (typeof session.snapshotEvents !== "function") return true
	const summary = summarizeSessionEvents(session.snapshotEvents())
	if (summary === null) return false
	if (summary.open || summary.replacedAfterTurn) return false
	if (summary.turn !== entry.turn) return false
	if (summary.lastAssistant === null || summary.lastAssistant.message?.id !== entry.anchorMessageId) return false
	return true
}

/**
 * Inspect a loaded DSH `Session` to decide whether on-demand generation can
 * run against it (even after a Host restart before any new turn occurs).
 *
 * Manual on-demand generation is intentionally stricter than automatic error
 * fallback: it requires an idle, non-subagent session whose latest turn was a
 * human turn ending without an error (`completed` or user-`aborted`), with a
 * settled final assistant (or completed paired concluding tool calls) and a
 * reconstructible request header + derived messages.
 */
const inspectSessionForReplay = (session, sessionId) => {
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
	if (!summary.humanOrigin) return { eligible: false, reason: "not_human_origin" }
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
	const snapshot = copyRequestValue({
		...header.config,
		messages: derivedMessages,
		...(typeof session.toolHistory === "function" ? { toolHistory: session.toolHistory() } : {}),
		...(header.tools !== undefined ? { tools: header.tools } : {}),
		sessionId: sessionId ?? session.id,
	})
	return {
		eligible: true,
		action: {
			type: "generate",
			snapshot,
			assistant: copyMessage(last.message),
			toolResults: [],
			alreadyIncludesSettlement: true,
			turn: summary.turn,
		},
	}
}

/**
 * One session's tracker. Events are applied in log order; every
 * `onSessionEvent` returns the action the service layer must take:
 *
 * - `cancel_inflight` - a new turn opened; abort any running replay and drop
 *   the previous suggestion (it is stale by definition).
 * - `generate` - a human turn completed cleanly; replay the captured request.
 * - `none` - no service-layer work.
 */
class SuggestionTracker {
	constructor() {
		/** Last ordinary conversation request of the session, or null. */
		this.snapshot = null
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
		 * Monotonic state version, bumped on every suggestion/generating
		 * transition. The route layer hands it to hanging GETs so state
		 * changes can be pushed the moment they happen.
		 */
		this.version = 0
		/**
		 * Monotonic history-shape version, bumped whenever a surface
		 * `replace` event rewrites the conversation. A generation records the
		 * version it started against and re-checks it before publishing, so a
		 * replacement racing the generation cannot publish onto a context it
		 * no longer matches.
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
		this.snapshot = copyRequestValue(request)
	}

	/**
	 * Apply one durable session event.
	 *
	 * @param event - a SessionEvent (`turn/start`, `user/message`,
	 *   `assistant/message`, `turn/end`, ...).
	 * @returns the service-layer action; see the class doc.
	 */
	onSessionEvent(event) {
		const historyReplaced = isReplacementSurfaceEvent(event)
		if (historyReplaced) this.contextVersion += 1
		let action = { type: "none" }
		if (event.type === "turn/start") {
			this.turn = { turn: event.data.turn, humanOrigin: false, lastAssistant: null }
			this.eligibleTurn = null
			if (this.suggestion !== null) {
				this.suggestion = null
				this.notifyChange()
			}
			action = { type: "cancel_inflight" }
		} else if (event.type === "user/message") {
			// Only a direct human prompt (or explicit user Retry) makes the turn
			// suggestion-worthy; plugin-injected context (`agent.inject()`,
			// memory heads, cron notifications, goal rounds) does not.
			if (this.turn !== null && event.data.source !== undefined && HUMAN_MESSAGE_KINDS.has(event.data.source.kind)) {
				this.turn.humanOrigin = true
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
				const callId =
					typeof resultMessage.toolCallId === "string"
						? resultMessage.toolCallId
						: typeof resultMessage.source?.callId === "string"
							? resultMessage.source.callId
							: null
				if (callId !== null && last.toolCallIds.includes(callId) && last.matchedToolCallIds.has(callId) === false) {
					last.matchedToolCallIds.add(callId)
					last.toolResults.push(copyMessage(resultMessage))
				}
			}
		} else if (event.type === "turn/end") {
			const endRejection = turnEndRejectionReason(event.data.reason)
			if (endRejection !== null) action = { type: "none", reason: endRejection }
			else if (this.turn === null) action = { type: "none", reason: "no_open_turn" }
			else if (this.turn.humanOrigin !== true) action = { type: "none", reason: "not_human_origin" }
			else {
				const last = this.turn.lastAssistant
				const concludingToolComplete =
					last !== null &&
					last.hasToolCalls &&
					event.data.reason?.kind === "completed" &&
					last.toolCallIds.length > 0 &&
					last.matchedToolCallIds.size === last.toolCallIds.length
				if (last === null) action = { type: "none", reason: "no_assistant_settlement" }
				else if (last.hasToolCalls && concludingToolComplete === false) {
					action = { type: "none", reason: "final_assistant_has_tool_calls" }
				} else if (this.snapshot === null) action = { type: "none", reason: "no_captured_snapshot" }
				else {
					this.suggestion = null
					action = {
						type: "generate",
						snapshot: this.snapshot,
						assistant: last.message,
						toolResults: concludingToolComplete ? last.toolResults : [],
						turn: this.turn.turn,
						contextVersion: this.contextVersion,
					}
					// Keep clean (non-error) turn material so the user can
					// manually trigger suggestion generation later if the first
					// attempt stayed silent or failed.
					const endKind = event.data.reason?.kind
					this.eligibleTurn =
						endKind === "completed" || (endKind === "aborted" && event.data.reason?.reason?.kind === "user")
							? { ...action }
							: null
				}
			}
		}
		if (historyReplaced) {
			this.eligibleTurn = null
			if (this.suggestion !== null) {
				this.suggestion = null
				this.notifyChange()
			}
			// A `generate` action and a replacement cannot share one event
			// (turn/end is log-only); any other event type yields a cancel.
			if (action.type !== "generate") action = { type: "cancel_inflight", reason: "history_replaced" }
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
	inspectSessionForReplay,
	isPersistedSuggestionFresh,
	isSubagentSession,
}

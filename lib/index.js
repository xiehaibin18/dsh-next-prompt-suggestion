/**
 * Next-prompt suggestion, host half.
 *
 * After a successful human turn ends, replay the session's last ordinary
 * model request verbatim with one appended suggestion-mode instruction and
 * predict what the user might type next. The normalized one-liner is kept
 * per session and served to the browser half over an exact webserver route.
 *
 * Gating mirrors the proven feature design: only completed, user-aborted, or
 * non-blocked error human turns produce a suggestion; every new turn or
 * surface history replacement invalidates the previous suggestion and aborts
 * any in-flight replay.
 *
 * The browser half ships via exports["./client"], discovered through the
 * package.json `dsh.client` declaration.
 * @module dsh-next-prompt-suggestion
 */

import z from "@deepseek-ai/schemastery"
import { appendFile, rename, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { nextPromptInstruction, normalizeSuggestion } from "./prompt.js"
import { createSuggestionPersistence } from "./persistence.js"
import {
	SuggestionTracker,
	inspectSessionEligibility,
	inspectSessionForReplay,
	isPersistedSuggestionFresh,
	isReplacementSurfaceEvent,
	isSubagentSession,
} from "./store.js"
import { buildReplayRequest, buildRetryRequest, createStreamReducer } from "./replay.js"

export const name = "next-prompt-suggestion"
export const inject = ["llm"]

export const Config = z.object({
	/** Master switch; `false` disables capture, generation, and the route. */
	enabled: z.boolean().default(true),
	/** Hard cap on the accepted suggestion length in characters. */
	maxSuggestionChars: z.number().step(1).min(10).default(200),
	/**
	 * Optional per-attempt latency cap in milliseconds; `0` (the default)
	 * disables it. Invalidation-driven abort is the real staleness guard -
	 * a new turn aborts the in-flight generation and clears the suggestion -
	 * and an unfinished generation has no user-visible consequence, so no
	 * fixed timeout is needed (the proven design has none either). A cap
	 * that is too tight silently kills every attempt on slow reasoning
	 * models; raise it only to bound a genuinely runaway provider.
	 */
	latencyCapMs: z.number().step(1).min(0).default(0),
	/** Exact webserver route serving the live suggestion to the browser half. */
	routePath: z.string().default("/api/plugins/next-prompt-suggestion"),
	/**
	 * Also append outcome lines to $DSH_HOME/next-prompt-suggestion.log:
	 * the desktop app's host logger writes to stdout only, which a GUI
	 * launch does not persist. Set this to `false` to suppress every
	 * plugin-written file diagnostic while retaining host logger output.
	 */
	logToFile: z.boolean().default(true),
	/**
	 * Persist live per-session suggestions under
	 * `$DSH_HOME/next-prompt-suggestion-state.json` so suggestions survive app
	 * or Host restarts. Set to `false` to keep suggestions memory-only.
	 */
	persistState: z.boolean().default(true),
})

const dshHome = () =>
	typeof process.env.DSH_HOME === "string" && process.env.DSH_HOME.length > 0
		? process.env.DSH_HOME
		: join(homedir(), ".dsh")

const usageLogPath = () => join(dshHome(), "next-prompt-suggestion.log")

const stateFilePath = () => join(dshHome(), "next-prompt-suggestion-state.json")

/** Best-effort bounded file sink: rotate to .old past 1 MiB, never throw. */
const appendUsageLog = async (line) => {
	try {
		const path = usageLogPath()
		const stats = await stat(path).catch(() => undefined)
		if (stats !== undefined && stats.size > 1_048_576) {
			await rename(path, `${path}.old`).catch(() => undefined)
		}
		await appendFile(path, `${new Date().toISOString()} ${line}\n`)
	} catch {
		// Best-effort observability; the ctx.logger line already went out.
	}
}

/** Extract the session identity from a `session/event` session argument. */
const sessionKey = (session) => {
	if (session !== null && typeof session === "object") {
		if (typeof session.id === "string") return session.id
		if (typeof session.sessionId === "string") return session.sessionId
	}
	return null
}

/** Hanging-GET cap: a held response resolves with the current state at latest this. */
const HANG_CAP_MS = 30000

/**
 * Local streaming hard cap, applied while the model is still talking. The
 * acceptance cap (`maxSuggestionChars`) stays the only acceptance rule; this
 * cap is a runaway guard with headroom for trim/whitespace and short
 * overshoot, so a model that ignores the suggestion format is aborted early
 * instead of consuming an unbounded reply.
 */
const STREAM_CHAR_HEADROOM_MULTIPLIER = 2

/** Sessions whose captured request snapshots are retained (reference parity). */
const MAX_TRACKED_SESSIONS = 256

/**
 * Cap on concurrent hanging GETs held across ALL sessions (tracked +
 * untracked), plus a tighter sub-cap on untracked sessions so idle tabs after
 * a host restart cannot starve active sessions or retain unbounded responses.
 */
const MAX_TOTAL_WAITERS = 128
const MAX_UNTRACKED_WAITERS = 64

/** Client backoff suggested when a query cannot be held (cap hit or non-interactive). */
const UNHELD_BACKOFF_MS = 1500

const RELEVANT_SESSION_EVENT_TYPES = new Set([
	"turn/start",
	"user/message",
	"assistant/message",
	"assistant/attempt",
	"tool/result",
	"turn/end",
])

const isRelevantSessionEvent = (event) =>
	event !== null &&
	typeof event === "object" &&
	(RELEVANT_SESSION_EVENT_TYPES.has(event.type) || isReplacementSurfaceEvent(event))

const writeJson = (res, statusCode, payload) => {
	res.statusCode = statusCode
	res.setHeader("content-type", "application/json")
	res.end(JSON.stringify(payload))
}

const SAFE_CODE = /^[a-z0-9][a-z0-9_.:-]{0,79}$/iu

const safeCode = (value, fallback = "unknown") =>
	typeof value === "string" && SAFE_CODE.test(value) ? value : fallback

const errorCode = (error) => {
	if (error === null || typeof error !== "object") return "unknown"
	if (typeof error.code === "string" && SAFE_CODE.test(error.code)) return error.code
	if (typeof error.name === "string" && SAFE_CODE.test(error.name)) return error.name
	return "unknown"
}

/**
 * Enforce DSH host trust & browser authentication across DSH 0.2.3+
 * (`webServer` `auth: "required"` passes an already-admitted `peer`) and
 * earlier builds (`connection.admit(req)` first so owner principal is enforced
 * even on builds where `requestRejection()` discards the admitted peer;
 * `connection.requestRejection(req)` only when `admit()` is absent). Always
 * fails closed.
 */
const resolveRouteRejection = (connection, req, peer) => {
	if (peer !== null && typeof peer === "object") {
		return peer.principal?.kind === "owner" ? undefined : 403
	}
	if (connection !== null && typeof connection === "object") {
		if (typeof connection.admit === "function") {
			const admission = connection.admit(req)
			if (admission === null || typeof admission !== "object") return 401
			if ("rejection" in admission && typeof admission.rejection === "number") return admission.rejection
			return admission.peer?.principal?.kind === "owner" ? undefined : 403
		}
		if (typeof connection.requestRejection === "function") {
			const rejection = connection.requestRejection(req)
			if (typeof rejection === "number") return rejection
			return rejection === undefined ? undefined : 401
		}
	}
	return 401
}

export function apply(ctx, config) {
	if (config.enabled === false) return

	const maxSuggestionChars = config.maxSuggestionChars
	const latencyCapMs = config.latencyCapMs
	const routePath = config.routePath
	const logToFile = config.logToFile
	const persistState = config.persistState !== false
	let disposed = false

	const logLine = (level, line) => {
		ctx.logger?.[level]?.(line)
		if (logToFile) void appendUsageLog(line)
	}

	const persistence = createSuggestionPersistence({
		filePath: stateFilePath(),
		enabled: persistState,
		maxEntries: MAX_TRACKED_SESSIONS,
		maxTextChars: Math.max(2048, maxSuggestionChars),
		onError: (code) => {
			logLine("warn", `next-prompt-suggestion: persistence_error code=${safeCode(code)}`)
		},
	})

	/** Per-session trackers keyed by session id (bounded LRU of snapshots). */
	const trackers = new Map()
	/** Per-session in-flight replay abort handles (one handle per generation). */
	const inflight = new Map()
	/** Per-session hanging-GET entries, held open until the state changes. */
	const waiters = new Map()
	/** Host-declared subagent sessions never qualify as interactive turns. */
	const nonInteractiveSessions = new Set()
	/**
	 * Monotonic display version for loaded sessions that do not have a tracker
	 * yet (e.g. a restarted session serving a verified persisted suggestion or
	 * `canGenerate: true`). Only populated for live sessions and cleared on
	 * disposal or tracker creation, so unknown IDs never allocate entries.
	 */
	const untrackedVersions = new Map()
	/** Fallback registry of live Session instances announced via `session/created`. */
	const announcedSessions = new Map()
	/** Per-Session eligibility cache keyed by live revision so polls stay O(1). */
	const eligibilityCache = new WeakMap()
	/** Per-Session persisted freshness cache keyed by revision + entry anchor. */
	const freshnessCache = new WeakMap()
	/** Exact request objects this plugin dispatches for suggestion replay. */
	let suggestionRequests = new WeakSet()

	const getLiveSession = (sessionId) => {
		try {
			const store = typeof ctx.get === "function" ? ctx.get("sessions") : ctx.sessions
			if (typeof store?.get === "function") {
				return store.get(sessionId)
			}
		} catch {
			// Fall back to locally announced live sessions when ctx.sessions is unavailable.
		}
		return announcedSessions.get(sessionId)
	}

	const cachedSessionEligibility = (session) => {
		if (session === null || session === undefined || typeof session !== "object") {
			return { eligible: false, reason: "session_not_loaded" }
		}
		const cached = eligibilityCache.get(session)
		if (typeof session.seq === "number") {
			if (cached !== undefined && cached.seq === session.seq) return cached.result
			const checked = inspectSessionEligibility(session)
			const result = { eligible: checked.eligible === true, reason: checked.reason }
			eligibilityCache.set(session, { seq: session.seq, result })
			return result
		}
		const events = typeof session.snapshotEvents === "function" ? session.snapshotEvents() : null
		const length = Array.isArray(events) ? events.length : -1
		const tail = length > 0 ? events[length - 1] : null
		if (cached !== undefined && cached.seq === undefined && cached.length === length && cached.tail === tail) {
			return cached.result
		}
		const checked = inspectSessionEligibility(session)
		const result = { eligible: checked.eligible === true, reason: checked.reason }
		eligibilityCache.set(session, { length, tail, result })
		return result
	}

	/**
	 * Resolve a persisted suggestion ONLY when a loaded live session confirms
	 * its anchor is still fresh. When no live session is loaded (e.g. before
	 * `session/created` after restart, or for a permanently deleted session),
	 * returns `null` without serving unverified text and keeps the disk entry
	 * pending. When a loaded session refutes freshness, deletes the stale disk
	 * entry immediately.
	 */
	const resolveVerifiedPersisted = (sessionId, liveSession) => {
		const persisted = persistence.get(sessionId)
		if (persisted === null) return null
		if (liveSession === undefined || liveSession === null) return null
		const cached = freshnessCache.get(liveSession)
		const hasSeq = typeof liveSession.seq === "number"
		let fresh
		if (
			hasSeq &&
			cached !== undefined &&
			cached.seq === liveSession.seq &&
			cached.turn === persisted.turn &&
			cached.anchorMessageId === persisted.anchorMessageId
		) {
			fresh = cached.fresh
		} else if (!hasSeq) {
			const events = typeof liveSession.snapshotEvents === "function" ? liveSession.snapshotEvents() : null
			const length = Array.isArray(events) ? events.length : -1
			const tail = length > 0 ? events[length - 1] : null
			if (
				cached !== undefined &&
				cached.seq === undefined &&
				cached.length === length &&
				cached.tail === tail &&
				cached.turn === persisted.turn &&
				cached.anchorMessageId === persisted.anchorMessageId
			) {
				fresh = cached.fresh
			} else {
				fresh = isPersistedSuggestionFresh(persisted, liveSession)
				freshnessCache.set(liveSession, {
					length,
					tail,
					turn: persisted.turn,
					anchorMessageId: persisted.anchorMessageId,
					fresh,
				})
			}
		} else {
			fresh = isPersistedSuggestionFresh(persisted, liveSession)
			freshnessCache.set(liveSession, {
				seq: liveSession.seq,
				turn: persisted.turn,
				anchorMessageId: persisted.anchorMessageId,
				fresh,
			})
		}
		if (fresh) {
			return persisted
		}
		persistence.delete(sessionId)
		return null
	}

	const setUntrackedVersion = (sessionId, version) => {
		untrackedVersions.delete(sessionId)
		untrackedVersions.set(sessionId, version)
		while (untrackedVersions.size > MAX_TRACKED_SESSIONS) {
			const oldest = untrackedVersions.keys().next().value
			if (oldest === undefined) break
			untrackedVersions.delete(oldest)
		}
	}

	const canGenerateForTracker = (sessionId, tracker, liveSession) => {
		if (tracker.getSuggestion() !== null || tracker.generating) return false
		if (tracker.canManualGenerate()) return true
		if (tracker.turn !== null) return false
		if (nonInteractiveSessions.has(sessionId)) return false
		return cachedSessionEligibility(liveSession).eligible === true
	}

	/**
	 * Compute the observational state payload for a session WITHOUT allocating
	 * a snapshot tracker or evicting any active session from the LRU.
	 */
	const statePayloadFor = (sessionId) => {
		const liveSession = getLiveSession(sessionId)
		if (liveSession !== undefined && liveSession !== null && isSubagentSession(liveSession)) {
			nonInteractiveSessions.add(sessionId)
			persistence.delete(sessionId)
		}
		const tracker = trackers.get(sessionId)
		if (tracker !== undefined) {
			const liveSuggestion = tracker.getSuggestion()
			const verifiedPersisted =
				liveSuggestion === null && tracker.turn === null && tracker.generating === false && tracker.contextVersion === 0
					? resolveVerifiedPersisted(sessionId, liveSession)
					: null
			const suggestion = liveSuggestion ?? verifiedPersisted
			const canGenerate =
				suggestion !== null ? false : canGenerateForTracker(sessionId, tracker, liveSession)
			return {
				suggestion,
				v: suggestion !== null && tracker.version < 1 ? 1 : tracker.version,
				tracked: true,
				canGenerate,
				generating: tracker.generating,
			}
		}
		if (nonInteractiveSessions.has(sessionId)) {
			return {
				suggestion: null,
				v: 0,
				tracked: false,
				canGenerate: false,
				generating: false,
			}
		}
		const persisted = resolveVerifiedPersisted(sessionId, liveSession)
		if (persisted !== null) {
			const version = Math.max(1, untrackedVersions.get(sessionId) ?? 1)
			setUntrackedVersion(sessionId, version)
			return {
				suggestion: persisted,
				v: version,
				tracked: false,
				canGenerate: false,
				generating: false,
			}
		}
		const canGenerate = cachedSessionEligibility(liveSession).eligible === true
		let version = untrackedVersions.get(sessionId) ?? 0
		if (canGenerate) {
			version = Math.max(1, version)
			setUntrackedVersion(sessionId, version)
		}
		return {
			suggestion: null,
			v: version,
			tracked: false,
			canGenerate,
			generating: false,
		}
	}

	const respondWithPayload = (res, payload, backoffMs) => {
		const body = backoffMs === undefined ? payload : { ...payload, backoffMs }
		writeJson(res, 200, body)
	}

	const respondWithSession = (res, sessionId) => {
		writeJson(res, 200, statePayloadFor(sessionId))
	}

	const totalWaiterCount = () => {
		let count = 0
		for (const set of waiters.values()) count += set.size
		return count
	}

	const untrackedWaiterCount = () => {
		let count = 0
		for (const [id, set] of waiters) {
			if (trackers.has(id) === false) count += set.size
		}
		return count
	}

	const dropWaiter = (sessionId, waiter) => {
		const set = waiters.get(sessionId)
		if (set === undefined) return
		set.delete(waiter)
		if (set.size === 0) waiters.delete(sessionId)
	}

	const flushWaiters = (sessionId) => {
		const set = waiters.get(sessionId)
		if (set === undefined) return
		waiters.delete(sessionId)
		const payload = statePayloadFor(sessionId)
		for (const waiter of set) {
			clearTimeout(waiter.timer)
			if (!waiter.res.writableEnded) writeJson(waiter.res, 200, payload)
		}
	}

	/**
	 * Hold one response open until the session's suggestion state changes (or
	 * the cap elapses), then resolve it with the fresh state. Works for both
	 * tracked sessions and idle/restarted sessions waiting for their first
	 * turn or session load, without allocating a tracker.
	 */
	const holdUntilChange = (res, sessionId) => {
		let set = waiters.get(sessionId)
		if (set === undefined) {
			set = new Set()
			waiters.set(sessionId, set)
		}
		const waiter = { res, timer: null }
		waiter.timer = setTimeout(() => {
			dropWaiter(sessionId, waiter)
			if (!res.writableEnded) respondWithSession(res, sessionId)
		}, HANG_CAP_MS)
		set.add(waiter)
		res.on("close", () => {
			clearTimeout(waiter.timer)
			dropWaiter(sessionId, waiter)
		})
	}

	const trackerFor = (sessionId) => {
		if (disposed) return null
		let tracker = trackers.get(sessionId)
		if (tracker === undefined) {
			tracker = new SuggestionTracker()
			const priorVersion = untrackedVersions.get(sessionId) ?? 0
			untrackedVersions.delete(sessionId)
			if (priorVersion > 0) tracker.version = priorVersion
			tracker.onChange = () => flushWaiters(sessionId)
			trackers.set(sessionId, tracker)
		} else {
			// Refresh recency so eviction takes the least recently used
			// session; each tracker holds a full request snapshot.
			trackers.delete(sessionId)
			trackers.set(sessionId, tracker)
		}
		evictStaleTrackers()
		return tracker
	}

	/**
	 * Bound the sessions holding captured request snapshots (reference
	 * parity: 256). A tracker retains a full message array, so an unbounded
	 * map grows with every session the process ever sees.
	 */
	const evictStaleTrackers = () => {
		while (trackers.size > MAX_TRACKED_SESSIONS) {
			const oldest = trackers.keys().next().value
			if (oldest === undefined) break
			dropSession(oldest)
		}
	}

	const abortInflight = (sessionId, reason = "turn_start") => {
		const handle = inflight.get(sessionId)
		if (handle !== undefined) {
			handle.abort(reason)
			inflight.delete(sessionId)
			const tracker = trackers.get(sessionId)
			if (tracker !== undefined && tracker.generating) {
				tracker.setGenerating(false)
			}
		}
	}

	/**
	 * Forget one session's live in-memory state: resolve anything held for it,
	 * abort its in-flight generation, and drop its tracker. Used by session
	 * disposal and by the snapshot bound's eviction; held responses are
	 * answered first so an evicted session never leaves a client waiting.
	 */
	const dropSession = (sessionId, reason = "session_disposed") => {
		const held = waiters.get(sessionId)
		if (held !== undefined) {
			waiters.delete(sessionId)
			for (const waiter of held) {
				clearTimeout(waiter.timer)
				if (!waiter.res.writableEnded) {
					respondWithPayload(waiter.res, {
						suggestion: null,
						v: 0,
						tracked: false,
						canGenerate: false,
						generating: false,
					})
				}
			}
		}
		abortInflight(sessionId, reason)
		trackers.delete(sessionId)
		untrackedVersions.delete(sessionId)
	}

	const disposeAll = () => {
		if (disposed) return persistence.flush()
		disposed = true
		const sessionIds = new Set([...trackers.keys(), ...waiters.keys(), ...inflight.keys()])
		for (const sessionId of sessionIds) dropSession(sessionId, "plugin_disposed")
		trackers.clear()
		waiters.clear()
		inflight.clear()
		nonInteractiveSessions.clear()
		untrackedVersions.clear()
		announcedSessions.clear()
		suggestionRequests = new WeakSet()
		return persistence.flush()
	}

	ctx.effect(() => disposeAll, "next-prompt-suggestion: lifecycle")

	/**
	 * Replay the captured request and store the normalized suggestion. Only a
	 * tool-call termination receives the single bounded retry; all other
	 * failures give up without another provider call.
	 */
	const generate = async (sessionId, action, { trigger = "auto" } = {}) => {
		if (disposed) return
		abortInflight(sessionId, "superseded")
		/**
		 * Per-generation abort handle. Each attempt gets its own controller
		 * (a tool-call rejection ends one attempt without poisoning the
		 * retry); each attempt gets its own latency budget.
		 */
		const handle = {
			aborted: false,
			abortReason: null,
			controllers: new Set(),
			timer: null,
			abort(reason = "cancelled") {
				if (this.aborted) return
				this.aborted = true
				this.abortReason = reason
				if (this.timer !== null) {
					clearTimeout(this.timer)
					this.timer = null
				}
				for (const controller of this.controllers) controller.abort()
			},
		}
		inflight.set(sessionId, handle)
		if (trigger === "manual") {
			const activeTracker = trackers.get(sessionId)
			if (activeTracker !== undefined) activeTracker.setGenerating(true)
		}
		const startedAt = Date.now()
		let capTimer = null
		/**
		 * Per-attempt latency budget: the first attempt and the one tool-call
		 * retry each get a fresh cap. Sharing one budget squeezed the retry
		 * out entirely on large sessions, where a single attempt alone can
		 * take 12-15s; turn-start invalidation stays the real staleness
		 * guard, so the cap only bounds a runaway generation.
		 */
		const armCap = () => {
			if (capTimer !== null) clearTimeout(capTimer)
			capTimer = null
			handle.timer = null
			if (latencyCapMs <= 0) return
			capTimer = setTimeout(() => {
				if (inflight.get(sessionId) === handle) abortInflight(sessionId, "latency_cap")
				else handle.abort("latency_cap")
			}, latencyCapMs)
			handle.timer = capTimer
		}
		/** One structured line per replay attempt: route, tokens, latency, outcome. */
		const logOutcome = (outcome, reducer, extra = "") => {
			const usage = reducer.usage
			const usagePart =
				usage === undefined
					? "tokens=-/-"
					: `tokens=${String(usage.inputTokens)}/${String(usage.outputTokens)}` +
						(usage.cacheReadTokens === undefined ? "" : ` cacheRead=${String(usage.cacheReadTokens)}`) +
						(usage.cacheWriteTokens === undefined ? "" : ` cacheWrite=${String(usage.cacheWriteTokens)}`)
			const line =
				`next-prompt-suggestion: ${outcome} session=${sessionId} turn=${String(action.turn)} ` +
				`provider=${String(action.snapshot.provider)} model=${String(action.snapshot.model)} ` +
				`${usagePart} latencyMs=${String(Date.now() - startedAt)} chunks=${reducer.chunkTypes}${extra}`
			logLine("info", line)
		}
		/** Run one attempt to its first terminal chunk; never throws past cancel. */
		const runAttempt = async (request) => {
			const controller = new AbortController()
			handle.controllers.add(controller)
			armCap()
			const reducer = createStreamReducer({ maxChars: maxSuggestionChars * STREAM_CHAR_HEADROOM_MULTIPLIER })
			try {
				const streamRequest = { ...request, signal: controller.signal }
				suggestionRequests.add(streamRequest)
				for await (const chunk of ctx.llm.stream(streamRequest)) {
					const outcome = reducer.push(chunk)
					if (outcome === "tool_call") {
						controller.abort()
						return { outcome: "tool_call", reducer }
					}
					if (outcome === "over_limit") {
						controller.abort()
						return { outcome: "over_limit", reducer }
					}
					if (outcome === "done") return { outcome: "completed", reducer }
					if (outcome === "failed") {
						controller.abort()
						return {
							outcome: "failed",
							reducer,
							finishKind: reducer.finishKind,
							failureCode: reducer.finishFailureCode,
						}
					}
					if (controller.signal.aborted) return { outcome: "cancelled", reducer }
				}
				// The iterator ended without a terminal `finish` chunk: the
				// upstream stream was empty or truncated. Never treat that as
				// a completed attempt - the main loop guards this exact case
				// ("stream ended before a terminal completion event").
				return { outcome: controller.signal.aborted ? "cancelled" : "incomplete", reducer }
			} finally {
				handle.controllers.delete(controller)
			}
		}
		try {
			const request = buildReplayRequest({
				snapshot: action.snapshot,
				assistant: action.assistant,
				toolResults: action.toolResults,
				alreadyIncludesSettlement: action.alreadyIncludesSettlement === true,
				instruction: nextPromptInstruction,
				pluginName: name,
			})
			let attempts = 1
			let result = await runAttempt(request)
			if (result.outcome === "tool_call" && handle.aborted === false && disposed === false) {
				// The terminal state decides. An attempt that ended in a tool
				// call chose to work instead of answering, so everything it
				// wrote on the way is narration, not a suggestion: discard it
				// and give exactly one more round with the rejection notice.
				// Tools are never executed.
				attempts = 2
				result = await runAttempt(
					buildRetryRequest({
						snapshot: action.snapshot,
						assistant: action.assistant,
						toolResults: action.toolResults,
						alreadyIncludesSettlement: action.alreadyIncludesSettlement === true,
						instruction: nextPromptInstruction,
						pluginName: name,
					}),
				)
			}
			const suffix = ` attempts=${String(attempts)}`
			if (handle.aborted || disposed) {
				if (!disposed) {
					logOutcome("cancelled", result.reducer, `${suffix} reason=${safeCode(handle.abortReason, "cancelled")}`)
				}
				return
			}
			if (result.outcome === "tool_call") {
				logOutcome("tool_call_rejected", result.reducer, suffix)
				return
			}
			if (result.outcome === "cancelled") {
				logOutcome("cancelled", result.reducer, suffix)
				return
			}
			if (result.outcome === "incomplete") {
				logOutcome("incomplete", result.reducer, suffix)
				return
			}
			if (result.outcome === "over_limit") {
				logOutcome(
					"over_limit",
					result.reducer,
					`${suffix} chars=${String(result.reducer.text.length)} cap=${String(maxSuggestionChars * STREAM_CHAR_HEADROOM_MULTIPLIER)}`,
				)
				return
			}
			if (result.outcome === "failed") {
				const failure = result.failureCode === null ? "" : ` code=${safeCode(result.failureCode, "unknown")}`
				logOutcome("failed", result.reducer, `${suffix} finish=${safeCode(result.finishKind, "unknown")}${failure}`)
				return
			}
			// Only an attempt that ended in a normal message is ever adopted.
			const text = normalizeSuggestion(result.reducer.text, maxSuggestionChars)
			if (text === null) {
				logOutcome("empty", result.reducer, `${suffix} chars=${String(result.reducer.text.length)}`)
				return
			}
			const tracker = trackerFor(sessionId)
			// A surface `replace` (manual `/compact` runs between turns without
			// opening one) can invalidate the generation's context while the
			// replay was in flight; the abort arrives via the tracker event,
			// and this check closes the race where the result was already
			// complete when the replacement landed.
			if (tracker === null || tracker.contextVersion !== action.contextVersion) {
				logOutcome("stale", result.reducer, suffix)
				return
			}
			const nextSuggestion = {
				text,
				turn: action.turn,
				anchorMessageId: action.assistant.id,
				createdAt: Date.now(),
			}
			tracker.generating = false
			tracker.setSuggestion(nextSuggestion)
			persistence.set(sessionId, nextSuggestion)
			logOutcome("emitted", result.reducer, `${suffix} chars=${String(text.length)} trigger=${trigger}`)
		} catch (error) {
			if (handle.aborted || disposed) return
			const line =
				`next-prompt-suggestion: error session=${sessionId} turn=${String(action.turn)} ` +
				`provider=${String(action.snapshot.provider)} model=${String(action.snapshot.model)} ` +
				`latencyMs=${String(Date.now() - startedAt)} code=${errorCode(error)}`
			logLine("warn", line)
		} finally {
			if (capTimer !== null) clearTimeout(capTimer)
			handle.timer = null
			if (inflight.get(sessionId) === handle) {
				inflight.delete(sessionId)
				const currentTracker = trackers.get(sessionId)
				if (currentTracker !== undefined) {
					if (currentTracker.generating) {
						currentTracker.setGenerating(false)
					} else if (
						!handle.aborted &&
						!disposed &&
						currentTracker.getSuggestion() === null &&
						currentTracker.canManualGenerate()
					) {
						currentTracker.notifyChange()
					}
				}
			}
		}
	}

	// Passive capture: ordinary conversation calls carry a session id and no
	// host auxiliary purpose. This plugin's own suggestion request stamps
	// `purpose: name` for host/gateway attribution and is also tracked by exact
	// object ownership in `suggestionRequests` as a second guard.
	ctx.on("llm/stream", (options, next) => {
		if (
			disposed === false &&
			typeof options.sessionId === "string" &&
			options.purpose === undefined &&
			suggestionRequests.has(options) === false &&
			nonInteractiveSessions.has(options.sessionId) === false
		) {
			const tracker = trackerFor(options.sessionId)
			if (tracker === null) return next()
			const first = tracker.snapshot === null
			tracker.captureRequest(options)
			if (first) {
				logLine(
					"info",
					`next-prompt-suggestion: outcome=ready event=capture session=${options.sessionId} provider=${String(options.provider)} model=${String(options.model)}`,
				)
			}
		}
		return next()
	})

	ctx.on("session/created", (session) => {
		const sessionId = sessionKey(session)
		if (sessionId === null) return
		eligibilityCache.delete(session)
		freshnessCache.delete(session)
		if (isSubagentSession(session)) {
			nonInteractiveSessions.add(sessionId)
			announcedSessions.delete(sessionId)
			persistence.delete(sessionId)
			if (trackers.has(sessionId) || waiters.has(sessionId) || inflight.has(sessionId)) {
				dropSession(sessionId, "subagent")
			}
			return
		}
		announcedSessions.set(sessionId, session)
		const persisted = persistence.get(sessionId)
		const tracker = trackers.get(sessionId)
		if (persisted !== null && isPersistedSuggestionFresh(persisted, session) === false) {
			persistence.delete(sessionId)
			if (tracker !== undefined && tracker.getSuggestion() !== null) {
				tracker.setSuggestion(null)
			}
		}
		// Wake any browser hanging GET that opened before this session finished
		// loading (for example, right after Host restart) so it immediately
		// receives either a verified persisted suggestion or `canGenerate: true`.
		const hasPersisted = persisted !== null && persistence.has(sessionId)
		const eligible = hasPersisted === false && cachedSessionEligibility(session).eligible === true
		if (tracker === undefined && (hasPersisted || eligible)) {
			const nextVersion = (untrackedVersions.get(sessionId) ?? 0) + 1
			setUntrackedVersion(sessionId, nextVersion)
			if (waiters.has(sessionId)) {
				flushWaiters(sessionId)
			}
		}
	})

	// Session disposal: drop live tracker, snapshot, in-flight generation, and
	// held responses. Persisted entries stay on disk across shutdown/unload and
	// are never served again unless a freshly loaded session verifies them.
	ctx.on("session/disposed", (session) => {
		const sessionId = sessionKey(session)
		if (sessionId === null) return
		eligibilityCache.delete(session)
		freshnessCache.delete(session)
		announcedSessions.delete(sessionId)
		nonInteractiveSessions.delete(sessionId)
		if (
			trackers.has(sessionId) === false &&
			waiters.has(sessionId) === false &&
			inflight.has(sessionId) === false &&
			untrackedVersions.has(sessionId) === false
		) {
			return
		}
		dropSession(sessionId)
		logLine("info", `next-prompt-suggestion: outcome=disposed session=${sessionId}`)
	})

	// If a host emits an authoritative permanent-deletion event, purge disk too.
	ctx.on("session/deleted", (sessionOrId) => {
		const sessionId = typeof sessionOrId === "string" ? sessionOrId : sessionKey(sessionOrId)
		if (sessionId === null) return
		announcedSessions.delete(sessionId)
		nonInteractiveSessions.delete(sessionId)
		persistence.delete(sessionId)
		if (trackers.has(sessionId) || waiters.has(sessionId) || inflight.has(sessionId)) {
			dropSession(sessionId, "session_deleted")
		}
	})

	ctx.on("session/event", (session, event) => {
		const sessionId = sessionKey(session)
		if (sessionId === null) {
			if (event.type === "turn/start") {
				logLine(
					"warn",
					`next-prompt-suggestion: outcome=gate reason=unresolvable_session keys=${Object.keys(session ?? {})
						.join("|")
						.slice(0, 120)}`,
				)
			}
			return
		}
		eligibilityCache.delete(session)
		freshnessCache.delete(session)
		if (isSubagentSession(session)) {
			nonInteractiveSessions.add(sessionId)
			announcedSessions.delete(sessionId)
			persistence.delete(sessionId)
			if (trackers.has(sessionId) || waiters.has(sessionId) || inflight.has(sessionId)) {
				dropSession(sessionId, "subagent")
			}
			return
		}
		// Avoid allocating a tracker (or evicting another session) for harmless
		// non-lifecycle events like `model/selection` before any turn occurs.
		if (trackers.has(sessionId) === false && isRelevantSessionEvent(event) === false) {
			return
		}
		const existingTrackerBefore = trackers.get(sessionId)
		const hadLiveEligibleBefore =
			existingTrackerBefore !== undefined && canGenerateForTracker(sessionId, existingTrackerBefore, getLiveSession(sessionId))
		const hadUntrackedState =
			existingTrackerBefore === undefined && (persistence.has(sessionId) || untrackedVersions.has(sessionId))
		const tracker = trackerFor(sessionId)
		if (tracker === null) return
		const versionBefore = tracker.version
		const action = tracker.onSessionEvent(event)
		if (event.type === "turn/end") {
			const endReason = safeCode(event.data.reason?.kind)
			const detail =
				endReason === "aborted"
					? ` cancelCause=${safeCode(event.data.reason?.reason?.kind)}`
					: endReason === "error"
						? ` errorCode=${safeCode(event.data.reason?.error?.code)}`
						: ""
			logLine(
				"info",
				`next-prompt-suggestion: outcome=gate session=${sessionId} turn=${String(event.data.turn)} endReason=${endReason}${detail} action=${action.type} reason=${safeCode(action.reason, "-")}`,
			)
		}
		if (action.type === "cancel_inflight") {
			persistence.delete(sessionId)
			abortInflight(sessionId, action.reason ?? "turn_start")
			// If a persisted suggestion, untracked baseline, or live-derived
			// `canGenerate` was active before this event, bump version and wake
			// waiters so clients clear the old state immediately.
			if ((hadUntrackedState || hadLiveEligibleBefore) && tracker.version === versionBefore) {
				tracker.notifyChange()
			}
		} else if (action.type === "generate") {
			persistence.delete(sessionId)
			void generate(sessionId, action, { trigger: "auto" })
		}
	})

	// Serve the live suggestion to the browser half. Registered as an exact
	// route (exact matches dispatch before the gateway's /api prefix route),
	// so the browser half can hold a plain same-origin GET for placeholder state.
	ctx.inject(["webServer", "connection"], (scope) => {
		scope.effect(
			() =>
				scope.webServer.register({
					kind: "exact",
					auth: "required",
					path: routePath,
					handler: async (req, res, peer) => {
						try {
							const rejection = resolveRouteRejection(Reflect.get(scope, "connection"), req, peer)
							if (rejection !== undefined) {
								res.statusCode = rejection
								res.end()
								return
							}
							if (req.method !== "GET" && req.method !== "POST") {
								writeJson(res, 405, { error: "GET or POST only" })
								return
							}
							if (disposed) {
								writeJson(res, 404, { error: "plugin disposed" })
								return
							}
							const url = new URL(req.url ?? "/", "http://localhost")
							const sessionId = url.searchParams.get("session")
							if (sessionId === null || sessionId.length === 0) {
								writeJson(res, 400, { error: "session query parameter required" })
								return
							}
							if (req.method === "POST") {
								if (nonInteractiveSessions.has(sessionId)) {
									writeJson(res, 409, { error: "not_eligible", reason: "subagent" })
									return
								}
								if (inflight.has(sessionId)) {
									trackers.get(sessionId)?.setGenerating(true)
									writeJson(res, 200, { status: "already_running" })
									return
								}
								const liveSession = getLiveSession(sessionId)
								if (liveSession !== undefined && liveSession !== null && isSubagentSession(liveSession)) {
									nonInteractiveSessions.add(sessionId)
									persistence.delete(sessionId)
									writeJson(res, 409, { error: "not_eligible", reason: "subagent" })
									return
								}
								const existingTracker = trackers.get(sessionId)
								const existingSuggestion =
									existingTracker?.getSuggestion() ?? resolveVerifiedPersisted(sessionId, liveSession)
								if (existingSuggestion !== null) {
									const version =
										existingTracker !== undefined
											? Math.max(1, existingTracker.version)
											: Math.max(1, untrackedVersions.get(sessionId) ?? 1)
									writeJson(res, 200, {
										status: "already_present",
										suggestion: existingSuggestion,
										v: version,
									})
									return
								}
								let action = null
								let rejectReason = "last_turn_not_eligible"
								if (existingTracker?.eligibleTurn !== null && existingTracker?.eligibleTurn !== undefined) {
									action = { ...existingTracker.eligibleTurn, contextVersion: existingTracker.contextVersion }
								} else if (existingTracker === undefined || existingTracker.turn === null) {
									const inspected = inspectSessionForReplay(liveSession, sessionId)
									if (inspected.eligible) action = inspected.action
									else rejectReason = inspected.reason
								} else {
									rejectReason = "turn_in_progress"
								}
								if (action === null) {
									writeJson(res, 409, { error: "not_eligible", reason: rejectReason })
									return
								}
								const tracker = trackerFor(sessionId)
								if (tracker === null) {
									writeJson(res, 404, { error: "plugin disposed" })
									return
								}
								if (waiters.has(sessionId) && tracker.version < 1) tracker.version = 1
								const replayAction = { ...action, contextVersion: tracker.contextVersion }
								tracker.eligibleTurn = { ...replayAction }
								logLine(
									"info",
									`next-prompt-suggestion: outcome=manual_trigger session=${sessionId} turn=${String(replayAction.turn)}`,
								)
								void generate(sessionId, replayAction, { trigger: "manual" })
								writeJson(res, 202, { status: "started" })
								return
							}
							const knownRaw = url.searchParams.get("v")
							const known = knownRaw === null ? null : Number(knownRaw)
							const payload = statePayloadFor(sessionId)
							const versionMatches = known !== null && Number.isFinite(known) && known === payload.v
							if (payload.tracked === false) {
								// A query is observational: never allocate a tracker
								// or evict a real session. When the client already
								// holds the current untracked baseline, hold the
								// request quietly under both total and untracked
								// waiter caps until state changes or the hang cap
								// elapses, avoiding browser console 404 noise.
								if (
									versionMatches &&
									nonInteractiveSessions.has(sessionId) === false &&
									untrackedWaiterCount() < MAX_UNTRACKED_WAITERS &&
									totalWaiterCount() < MAX_TOTAL_WAITERS
								) {
									holdUntilChange(res, sessionId)
									return
								}
								respondWithPayload(res, payload, versionMatches ? UNHELD_BACKOFF_MS : undefined)
								return
							}
							// Hanging GET (long poll): with a known version that
							// still matches, hold the response open (within the
							// global waiter cap) until state changes or the cap
							// elapses; otherwise respond immediately.
							if (versionMatches) {
								if (totalWaiterCount() < MAX_TOTAL_WAITERS) {
									holdUntilChange(res, sessionId)
									return
								}
								respondWithPayload(res, payload, UNHELD_BACKOFF_MS)
								return
							}
							writeJson(res, 200, payload)
						} catch (error) {
							logLine("warn", `next-prompt-suggestion: route_error code=${errorCode(error)}`)
							res.statusCode = 500
							res.end()
						}
					},
				}),
			"next-prompt-suggestion: suggestion route",
		)
	})
}

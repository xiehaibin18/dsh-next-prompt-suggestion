import test from "node:test"
import assert from "node:assert/strict"

import {
	SuggestionTracker,
	inspectSessionForReplay,
	isPersistedSuggestionFresh,
} from "../lib/store.js"

const textBlock = (text) => ({ type: "text", text })
const toolCallBlock = (name) => ({ type: "tool-call", id: `call-${name}`, name, arguments: "{}" })

const request = (sessionId, overrides = {}) => ({
	provider: "deepseek-official",
	model: "deepseek-v4-flash",
	sessionId,
	messages: [
		{ id: "m0", role: "system", content: [textBlock("system prompt")], source: { kind: "system-prompt", form: "instructions" } },
		{ id: "m1", role: "user", content: [textBlock("fix the failing test")], source: { kind: "user" } },
	],
	tools: [{ type: "function", name: "shell", parameters: { type: "object" } }],
	...overrides,
})

const turnStart = (turn) => ({ type: "turn/start", data: { turn } })
const turnEnd = (turn, kind = "completed") => ({ type: "turn/end", data: { turn, reason: { kind } } })
const humanMessage = (turn = 1) => ({
	type: "user/message",
	data: { id: `u-${turn}`, role: "user", content: [textBlock("fix the failing test")], source: { kind: "user" } },
})
const injectedMessage = (turn = 1) => ({
	type: "user/message",
	data: {
		id: `inj-${turn}`,
		role: "user",
		content: [textBlock("memory head")],
		source: { kind: "herbin-memory", form: "snapshot" },
	},
})
const assistantMessage = (turn, step, blocks) => ({
	type: "assistant/message",
	data: {
		turn,
		step,
		message: { id: `a-${turn}-${step}`, role: "assistant", content: blocks, source: { kind: "model" } },
		stream: [],
	},
})

test("captureRequest keeps ordinary conversation requests", () => {
	const tracker = new SuggestionTracker()
	tracker.captureRequest(request("s1"))
	assert.ok(tracker.snapshot !== null)
	assert.equal(tracker.snapshot.provider, "deepseek-official")
	assert.equal(tracker.snapshot.messages.length, 2)
})

test("captureRequest skips session-less calls and preserves the complete request", () => {
	const tracker = new SuggestionTracker()
	const { sessionId, ...withoutSession } = request("s1")
	void sessionId
	tracker.captureRequest(withoutSession)
	assert.equal(tracker.snapshot, null)
	tracker.captureRequest(
		request("s1", {
			toolHistory: [{ kind: "tool", name: "shell", loadedAt: 1 }],
			maxTokens: 321,
			stop: ["END"],
		}),
	)
	assert.equal(tracker.snapshot.sessionId, "s1")
	assert.deepEqual(tracker.snapshot.toolHistory, [{ kind: "tool", name: "shell", loadedAt: 1 }])
	assert.equal(tracker.snapshot.maxTokens, 321)
	assert.deepEqual(tracker.snapshot.stop, ["END"])
})

test("captureRequest copies nested messages, tools, and request fields defensively", () => {
	const options = request("s1", {
		toolHistory: [{ kind: "tool", name: "shell", loadedAt: 1 }],
		stop: ["END"],
		signal: new AbortController().signal,
	})
	const tracker = new SuggestionTracker()
	tracker.captureRequest(options)
	options.messages.push({ id: "m2", role: "user", content: [textBlock("later")], source: { kind: "user" } })
	options.tools.push({ type: "function", name: "extra", parameters: { type: "object" } })
	options.toolHistory[0].loadedAt = 2
	options.stop.push("OTHER")
	assert.equal(tracker.snapshot.messages.length, 2)
	assert.equal(tracker.snapshot.tools.length, 1)
	assert.equal(tracker.snapshot.toolHistory[0].loadedAt, 1)
	assert.deepEqual(tracker.snapshot.stop, ["END"])
	assert.equal(Object.hasOwn(tracker.snapshot, "signal"), false)
})

test("turn/start cancels in-flight work and drops the previous suggestion", () => {
	const tracker = new SuggestionTracker()
	tracker.setSuggestion({ text: "old", turn: 1, anchorMessageId: "a-1-1", createdAt: 1 })
	assert.deepEqual(tracker.onSessionEvent(turnStart(2)), { type: "cancel_inflight" })
	assert.equal(tracker.getSuggestion(), null)
})

test("a completed human turn with a clean final assistant generates", () => {
	const tracker = new SuggestionTracker()
	tracker.captureRequest(request("s1"))
	tracker.onSessionEvent(turnStart(1))
	tracker.onSessionEvent(humanMessage(1))
	tracker.onSessionEvent(assistantMessage(1, 1, [toolCallBlock("shell")]))
	tracker.onSessionEvent(assistantMessage(1, 2, [textBlock("tests pass now")]))
	const action = tracker.onSessionEvent(turnEnd(1))
	assert.equal(action.type, "generate")
	assert.equal(action.turn, 1)
	assert.equal(action.assistant.id, "a-1-2")
	assert.equal(action.snapshot.model, "deepseek-v4-flash")
})

test("a final assistant with unpaired tool calls does not generate", () => {
	const tracker = new SuggestionTracker()
	tracker.captureRequest(request("s1"))
	tracker.onSessionEvent(turnStart(1))
	tracker.onSessionEvent(humanMessage(1))
	tracker.onSessionEvent(assistantMessage(1, 1, [toolCallBlock("shell")]))
	assert.equal(tracker.onSessionEvent(turnEnd(1)).type, "none")
})

test("a completed turn ending in a concluding tool call with paired tool/result generates", () => {
	const tracker = new SuggestionTracker()
	tracker.captureRequest(request("s1"))
	tracker.onSessionEvent(turnStart(1))
	tracker.onSessionEvent(humanMessage(1))
	tracker.onSessionEvent(assistantMessage(1, 1, [toolCallBlock("run_code")]))
	tracker.onSessionEvent({
		type: "tool/result",
		data: {
			turn: 1,
			step: 1,
			message: {
				role: "tool",
				toolCallId: "call-run_code",
				source: { kind: "tool", callId: "call-run_code" },
				content: [textBlock('{"delivered":"markdown"}')],
			},
		},
	})
	const action = tracker.onSessionEvent(turnEnd(1))
	assert.equal(action.type, "generate")
	assert.equal(action.assistant.id, "a-1-1")
	assert.equal(action.toolResults.length, 1)
	assert.equal(action.toolResults[0].toolCallId, "call-run_code")

	// Aborted/error turns with tool calls stay rejected even when tool results arrived.
	const abortedTool = new SuggestionTracker()
	abortedTool.captureRequest(request("s1"))
	abortedTool.onSessionEvent(turnStart(2))
	abortedTool.onSessionEvent(humanMessage(2))
	abortedTool.onSessionEvent(assistantMessage(2, 1, [toolCallBlock("run_code")]))
	abortedTool.onSessionEvent({
		type: "tool/result",
		data: {
			turn: 2,
			step: 1,
			message: {
				role: "tool",
				toolCallId: "call-run_code",
				source: { kind: "tool", callId: "call-run_code" },
				content: [textBlock("aborted")],
			},
		},
	})
	assert.deepEqual(
		abortedTool.onSessionEvent({
			type: "turn/end",
			data: { turn: 2, reason: { kind: "aborted", reason: { kind: "user" } } },
		}),
		{ type: "none", reason: "final_assistant_has_tool_calls" },
	)
})

test("a user retry message counts as human origin", () => {
	const tracker = new SuggestionTracker()
	tracker.captureRequest(request("s1"))
	tracker.onSessionEvent(turnStart(1))
	tracker.onSessionEvent({
		type: "user/message",
		data: { id: "retry-1", role: "user", content: [textBlock("retry")], source: { kind: "retry" } },
	})
	tracker.onSessionEvent(assistantMessage(1, 1, [textBlock("recovered")]))
	const action = tracker.onSessionEvent(turnEnd(1))
	assert.equal(action.type, "generate")
})

test("user-aborted turns with a clean final assistant generate; other aborts and tool-call endings do not", () => {
	const userAborted = new SuggestionTracker()
	userAborted.captureRequest(request("s1"))
	userAborted.onSessionEvent(turnStart(1))
	userAborted.onSessionEvent(humanMessage(1))
	userAborted.onSessionEvent(assistantMessage(1, 1, [textBlock("partial answer")]))
	const action = userAborted.onSessionEvent({
		type: "turn/end",
		data: { turn: 1, reason: { kind: "aborted", reason: { kind: "user" } } },
	})
	assert.equal(action.type, "generate")
	assert.equal(action.assistant.id, "a-1-1")

	for (const reason of [
		{ kind: "aborted" },
		{ kind: "aborted", reason: { kind: "disposed" } },
		{ kind: "aborted", reason: { kind: "parent" } },
	]) {
		const tracker = new SuggestionTracker()
		tracker.captureRequest(request("s1"))
		tracker.onSessionEvent(turnStart(1))
		tracker.onSessionEvent(humanMessage(1))
		tracker.onSessionEvent(assistantMessage(1, 1, [textBlock("partial")]))
		assert.deepEqual(tracker.onSessionEvent({ type: "turn/end", data: { turn: 1, reason } }), {
			type: "none",
			reason: "turn_aborted_non_user",
		})
	}

	const toolAborted = new SuggestionTracker()
	toolAborted.captureRequest(request("s1"))
	toolAborted.onSessionEvent(turnStart(1))
	toolAborted.onSessionEvent(humanMessage(1))
	toolAborted.onSessionEvent(assistantMessage(1, 1, [toolCallBlock("shell")]))
	assert.deepEqual(
		toolAborted.onSessionEvent({
			type: "turn/end",
			data: { turn: 1, reason: { kind: "aborted", reason: { kind: "user" } } },
		}),
		{ type: "none", reason: "final_assistant_has_tool_calls" },
	)

	const emptyAborted = new SuggestionTracker()
	emptyAborted.captureRequest(request("s1"))
	emptyAborted.onSessionEvent(turnStart(1))
	emptyAborted.onSessionEvent(humanMessage(1))
	assert.deepEqual(
		emptyAborted.onSessionEvent({
			type: "turn/end",
			data: { turn: 1, reason: { kind: "aborted", reason: { kind: "user" } } },
		}),
		{ type: "none", reason: "no_assistant_settlement" },
	)
})

test("non-blocked error turns with a clean assistant generate; quota, rate-limit, auth, and context errors are skipped", () => {
	const transient = new SuggestionTracker()
	transient.captureRequest(request("s1"))
	transient.onSessionEvent(turnStart(1))
	transient.onSessionEvent(humanMessage(1))
	transient.onSessionEvent(assistantMessage(1, 1, [textBlock("step 1 done")]))
	const action = transient.onSessionEvent({
		type: "turn/end",
		data: {
			turn: 1,
			reason: { kind: "error", error: { code: "UPSTREAM_TIMEOUT", message: "timed out" } },
		},
	})
	assert.equal(action.type, "generate")
	assert.equal(action.assistant.id, "a-1-1")

	for (const error of [
		{ code: "QUOTA", message: "credits exhausted" },
		{ code: "ACCOUNT_QUOTA", message: "account quota exhausted" },
		{ code: "RATE_LIMIT", message: "too many requests" },
		{ code: "AUTH", message: "unauthorized" },
		{ code: "CONTEXT_WINDOW_EXCEEDED", message: "too long" },
		{ code: "NO_ADAPTER", message: "missing route" },
		{ code: "INVALID_MODEL_CONTEXT", message: "invalid" },
		{ code: "CUSTOM_ERROR", status: 402, message: "payment required" },
		{ code: "CUSTOM_ERROR", status: 429, message: "throttled" },
		{ code: "CUSTOM_ERROR", status: 401, message: "bad token" },
		{ code: "CUSTOM_ERROR", status: 403, message: "forbidden" },
	]) {
		const tracker = new SuggestionTracker()
		tracker.captureRequest(request("s1"))
		tracker.onSessionEvent(turnStart(1))
		tracker.onSessionEvent(humanMessage(1))
		tracker.onSessionEvent(assistantMessage(1, 1, [textBlock("partial")]))
		assert.deepEqual(
			tracker.onSessionEvent({ type: "turn/end", data: { turn: 1, reason: { kind: "error", error } } }),
			{ type: "none", reason: "turn_error_blocked" },
		)
	}

	const toolError = new SuggestionTracker()
	toolError.captureRequest(request("s1"))
	toolError.onSessionEvent(turnStart(1))
	toolError.onSessionEvent(humanMessage(1))
	toolError.onSessionEvent(assistantMessage(1, 1, [toolCallBlock("shell")]))
	assert.deepEqual(
		toolError.onSessionEvent({
			type: "turn/end",
			data: { turn: 1, reason: { kind: "error", error: { code: "UNKNOWN", message: "tool crashed" } } },
		}),
		{ type: "none", reason: "final_assistant_has_tool_calls" },
	)
})

test("plugin-injected context alone does not make a turn human", () => {
	const tracker = new SuggestionTracker()
	tracker.captureRequest(request("s1"))
	tracker.onSessionEvent(turnStart(1))
	tracker.onSessionEvent(injectedMessage(1))
	tracker.onSessionEvent(assistantMessage(1, 1, [textBlock("noted")]))
	assert.equal(tracker.onSessionEvent(turnEnd(1)).type, "none")
})

test("injected context beside a human prompt still counts as human", () => {
	const tracker = new SuggestionTracker()
	tracker.captureRequest(request("s1"))
	tracker.onSessionEvent(turnStart(1))
	tracker.onSessionEvent(injectedMessage(1))
	tracker.onSessionEvent(humanMessage(1))
	tracker.onSessionEvent(assistantMessage(1, 1, [textBlock("done")]))
	assert.equal(tracker.onSessionEvent(turnEnd(1)).type, "generate")
})

test("no captured snapshot means no generation", () => {
	const tracker = new SuggestionTracker()
	tracker.onSessionEvent(turnStart(1))
	tracker.onSessionEvent(humanMessage(1))
	tracker.onSessionEvent(assistantMessage(1, 1, [textBlock("done")]))
	assert.equal(tracker.onSessionEvent(turnEnd(1)).type, "none")
})

test("assistant settlements from another turn are ignored", () => {
	const tracker = new SuggestionTracker()
	tracker.captureRequest(request("s1"))
	tracker.onSessionEvent(turnStart(1))
	tracker.onSessionEvent(humanMessage(1))
	tracker.onSessionEvent(assistantMessage(2, 1, [textBlock("other turn")]))
	tracker.onSessionEvent(assistantMessage(1, 1, [textBlock("this turn")]))
	const action = tracker.onSessionEvent(turnEnd(1))
	assert.equal(action.type, "generate")
	assert.equal(action.assistant.id, "a-1-1")
})

test("turn/start bumps the version and notifies only when a suggestion was live", () => {
	const tracker = new SuggestionTracker()
	const versions = []
	tracker.onChange = (version) => versions.push(version)
	tracker.onSessionEvent(turnStart(1))
	assert.equal(tracker.version, 0)
	assert.deepEqual(versions, [])
	tracker.setSuggestion({ text: "hi", turn: 1, anchorMessageId: "a-1-1", createdAt: 1 })
	assert.equal(tracker.version, 1)
	assert.deepEqual(versions, [1])
	tracker.onSessionEvent(turnStart(2))
	assert.equal(tracker.version, 2)
	assert.deepEqual(versions, [1, 2])
})

test("a surface replace event invalidates the suggestion and cancels in-flight work", () => {
	const tracker = new SuggestionTracker()
	tracker.captureRequest(request("s1"))
	tracker.onSessionEvent(turnStart(1))
	tracker.onSessionEvent(humanMessage(1))
	tracker.onSessionEvent(assistantMessage(1, 1, [textBlock("done")]))
	const generate = tracker.onSessionEvent(turnEnd(1))
	assert.equal(generate.type, "generate")
	assert.equal(generate.contextVersion, 0)
	tracker.setSuggestion({ text: "old", turn: 1, anchorMessageId: "a-1-1", createdAt: 1 })

	// Manual `/compact` runs between turns: a surface `replace` event over
	// the compacted range, without opening a turn.
	const compaction = {
		type: "user/message",
		surfaceOp: { op: "replace", startSeq: 1, endSeq: 3 },
		data: { id: "compact-1", role: "user", content: [textBlock("summary")], source: { kind: "compaction", form: "summary" } },
	}
	const action = tracker.onSessionEvent(compaction)
	assert.deepEqual(action, { type: "cancel_inflight", reason: "history_replaced" })
	assert.equal(tracker.getSuggestion(), null)
	assert.equal(tracker.contextVersion, 1)
})

test("append surface events and log-only events never bump the context version", () => {
	const tracker = new SuggestionTracker()
	tracker.captureRequest(request("s1"))
	tracker.onSessionEvent(turnStart(1))
	assert.equal(tracker.contextVersion, 0)
	assert.equal(tracker.onSessionEvent(humanMessage(1)).type, "none")
	assert.equal(tracker.contextVersion, 0)
	const append = { ...humanMessage(1), surfaceOp: "append" }
	assert.equal(tracker.onSessionEvent(append).type, "none")
	assert.equal(tracker.contextVersion, 0)
})

test("a generate action records the context version it started against", () => {
	const tracker = new SuggestionTracker()
	tracker.captureRequest(request("s1"))
	tracker.onSessionEvent(turnStart(1))
	tracker.onSessionEvent(humanMessage(1))
	tracker.onSessionEvent(assistantMessage(1, 1, [textBlock("done")]))
	assert.equal(tracker.onSessionEvent(turnEnd(1)).contextVersion, 0)

	// A replaced history must no longer satisfy a stale generation.
	tracker.onSessionEvent({
		type: "assistant/message",
		surfaceOp: { op: "replace", startSeq: 2, endSeq: 4 },
		data: assistantMessage(1, 1, [textBlock("done")]).data,
	})
	tracker.onSessionEvent(turnStart(2))
	tracker.captureRequest(request("s1"))
	tracker.onSessionEvent(humanMessage(2))
	tracker.onSessionEvent(assistantMessage(2, 1, [textBlock("done again")]))
	const action = tracker.onSessionEvent(turnEnd(2))
	assert.equal(action.type, "generate")
	assert.equal(action.contextVersion, 1)
})

test("setSuggestion notifies on change and stays quiet on identical text", () => {
	const tracker = new SuggestionTracker()
	const versions = []
	tracker.onChange = (version) => versions.push(version)
	tracker.setSuggestion({ text: "run tests", turn: 1, anchorMessageId: "a-1-1", createdAt: 1 })
	assert.deepEqual(versions, [1])
	// Same text (e.g. re-set): no visible change, no notification.
	tracker.setSuggestion({ text: "run tests", turn: 1, anchorMessageId: "a-1-1", createdAt: 2 })
	assert.deepEqual(versions, [1])
	tracker.setSuggestion({ text: "ship it", turn: 1, anchorMessageId: "a-1-1", createdAt: 3 })
	assert.deepEqual(versions, [1, 2])
})

test("inspectSessionForReplay reconstructs eligible idle sessions and rejects errored, running, compacted, or subagent sessions", () => {
	const makeLiveSession = ({ events, header = {}, requestHeader, derivedMessages }) => ({
		id: "live-1",
		header: { version: 4, id: "live-1", isSeeded: false, ...header },
		snapshotEvents: () => events,
		requestHeader: () =>
			requestHeader ?? {
				config: { provider: "deepseek-account", model: "deepseek-flash", reasoningEffort: "high" },
				tools: [{ type: "function", name: "run_code", parameters: { type: "object" } }],
			},
		toolHistory: () => ({ tools: [], updates: [] }),
		deriveMessages: () =>
			derivedMessages ?? [
				{ id: "u-1", role: "user", content: [textBlock("fix bug")], source: { kind: "user" } },
				{ id: "a-1-1", role: "assistant", content: [textBlock("fixed")], source: { kind: "model" } },
			],
	})

	const clean = makeLiveSession({
		events: [turnStart(1), humanMessage(1), assistantMessage(1, 1, [textBlock("fixed")]), turnEnd(1)],
	})
	const inspected = inspectSessionForReplay(clean, "live-1")
	assert.equal(inspected.eligible, true)
	assert.equal(inspected.action.turn, 1)
	assert.equal(inspected.action.alreadyIncludesSettlement, true)
	assert.equal(inspected.action.assistant.id, "a-1-1")
	assert.equal(inspected.action.snapshot.model, "deepseek-flash")

	// Errored last turn is rejected for manual on-demand generation.
	const errored = makeLiveSession({
		events: [
			turnStart(1),
			humanMessage(1),
			assistantMessage(1, 1, [textBlock("partial")]),
			{ type: "turn/end", data: { turn: 1, reason: { kind: "error", error: { code: "RATE_LIMIT" } } } },
		],
	})
	assert.deepEqual(inspectSessionForReplay(errored, "live-1"), {
		eligible: false,
		reason: "last_turn_errored",
	})

	// Running (open) turn is rejected.
	const running = makeLiveSession({
		events: [turnStart(1), humanMessage(1)],
	})
	assert.deepEqual(inspectSessionForReplay(running, "live-1"), {
		eligible: false,
		reason: "turn_in_progress",
	})

	// Subagent session is rejected.
	const subagent = makeLiveSession({
		header: { origin: "subagent", delegationDepth: 1 },
		events: [turnStart(1), humanMessage(1), assistantMessage(1, 1, [textBlock("done")]), turnEnd(1)],
	})
	assert.deepEqual(inspectSessionForReplay(subagent, "live-1"), {
		eligible: false,
		reason: "subagent",
	})

	// Completed PMR / concluding tool-call turn with paired tool/result is eligible.
	const pmr = makeLiveSession({
		events: [
			turnStart(1),
			humanMessage(1),
			assistantMessage(1, 1, [toolCallBlock("run_code")]),
			{
				type: "tool/result",
				data: {
					turn: 1,
					step: 1,
					message: {
						role: "tool",
						toolCallId: "call-run_code",
						source: { kind: "tool", callId: "call-run_code" },
						content: [textBlock('{"delivered":"markdown"}')],
					},
				},
			},
			turnEnd(1),
		],
		derivedMessages: [
			{ id: "u-1", role: "user", content: [textBlock("render")], source: { kind: "user" } },
			{ id: "a-1-1", role: "assistant", content: [toolCallBlock("run_code")], source: { kind: "model" } },
			{
				id: "t-1-1",
				role: "tool",
				toolCallId: "call-run_code",
				source: { kind: "tool", callId: "call-run_code" },
				content: [textBlock('{"delivered":"markdown"}')],
			},
		],
	})
	assert.equal(inspectSessionForReplay(pmr, "live-1").eligible, true)
})

test("isPersistedSuggestionFresh verifies persisted entries against loaded session state", () => {
	const entry = { text: "run tests", turn: 2, anchorMessageId: "a-2-1", createdAt: 100 }
	const makeSession = (events, header = {}) => ({
		header: { version: 4, id: "s1", isSeeded: false, ...header },
		snapshotEvents: () => events,
	})

	assert.equal(
		isPersistedSuggestionFresh(
			entry,
			makeSession([turnStart(2), humanMessage(2), assistantMessage(2, 1, [textBlock("ok")]), turnEnd(2)]),
		),
		true,
	)
	// Newer turn invalidates it.
	assert.equal(
		isPersistedSuggestionFresh(
			entry,
			makeSession([
				turnStart(2),
				humanMessage(2),
				assistantMessage(2, 1, [textBlock("ok")]),
				turnEnd(2),
				turnStart(3),
				humanMessage(3),
				assistantMessage(3, 1, [textBlock("later")]),
				turnEnd(3),
			]),
		),
		false,
	)
	// Compaction after the turn invalidates it.
	assert.equal(
		isPersistedSuggestionFresh(
			entry,
			makeSession([
				turnStart(2),
				humanMessage(2),
				assistantMessage(2, 1, [textBlock("ok")]),
				turnEnd(2),
				{
					type: "user/message",
					surfaceOp: { op: "replace", startSeq: 1, endSeq: 3 },
					data: { id: "c1", role: "user", content: [textBlock("summary")], source: { kind: "compaction" } },
				},
			]),
		),
		false,
	)
	// Active running turn invalidates it.
	assert.equal(
		isPersistedSuggestionFresh(
			entry,
			makeSession([turnStart(2), humanMessage(2), assistantMessage(2, 1, [textBlock("ok")]), turnEnd(2), turnStart(3)]),
		),
		false,
	)
	// Missing/unloaded session never counts as fresh.
	assert.equal(isPersistedSuggestionFresh(entry, null), false)
	assert.equal(isPersistedSuggestionFresh(entry, undefined), false)
	// Derived history that dropped the anchor invalidates it.
	assert.equal(
		isPersistedSuggestionFresh(entry, {
			...makeSession([turnStart(2), humanMessage(2), assistantMessage(2, 1, [textBlock("ok")]), turnEnd(2)]),
			deriveMessages: () => [{ id: "summary-1", role: "user", content: [textBlock("summary")] }],
		}),
		false,
	)
})

test("failed or aborted second step clears prior assistant settlement and status-less credential errors stay blocked", () => {
	// Multi-step turn: step 1 settles, step 2 sends a new request and ends with assistant/attempt.
	const tracker = new SuggestionTracker()
	tracker.onSessionEvent(turnStart(1))
	tracker.onSessionEvent(humanMessage(1))
	tracker.captureRequest(request("s1"))
	tracker.onSessionEvent(assistantMessage(1, 1, [textBlock("step 1 answer")]))
	// Step 2 starts a new request (already containing step 1) and fails without assistant/message.
	tracker.captureRequest({
		...request("s1"),
		messages: [
			...request("s1").messages,
			{ id: "a-1-1", role: "assistant", content: [textBlock("step 1 answer")] },
			{ id: "follow", role: "user", content: [textBlock("follow-up")] },
		],
	})
	tracker.onSessionEvent({ type: "assistant/attempt", data: { turn: 1, step: 2 } })
	const errorEnd = tracker.onSessionEvent({
		type: "turn/end",
		data: { turn: 1, reason: { kind: "error", error: { code: "TRANSIENT_TIMEOUT" } } },
	})
	assert.deepEqual(errorEnd, { type: "none", reason: "no_assistant_settlement" })

	// Status-less MISSING_CREDENTIAL and INVALID_CREDENTIAL errors are blocked.
	for (const code of ["MISSING_CREDENTIAL", "INVALID_CREDENTIAL"]) {
		const credTracker = new SuggestionTracker()
		credTracker.captureRequest(request("s1"))
		credTracker.onSessionEvent(turnStart(1))
		credTracker.onSessionEvent(humanMessage(1))
		credTracker.onSessionEvent(assistantMessage(1, 1, [textBlock("partial")]))
		assert.deepEqual(
			credTracker.onSessionEvent({
				type: "turn/end",
				data: { turn: 1, reason: { kind: "error", error: { code } } },
			}),
			{ type: "none", reason: "turn_error_blocked" },
		)
	}
})

test("mid-turn surface replacement invalidates pre-replacement captures, settlements, and manual reconstruction", () => {
	const tracker = new SuggestionTracker()
	tracker.onSessionEvent(turnStart(1))
	tracker.onSessionEvent(humanMessage(1))
	tracker.captureRequest(request("s1"))
	tracker.onSessionEvent(assistantMessage(1, 1, [textBlock("pre-compaction answer")]))
	const replaceEvent = {
		type: "user/message",
		surfaceOp: { op: "replace", startSeq: 1, endSeq: 4 },
		data: { id: "compact-mid", role: "user", content: [textBlock("summary")], source: { kind: "compaction" } },
	}
	assert.deepEqual(tracker.onSessionEvent(replaceEvent), {
		type: "cancel_inflight",
		reason: "history_replaced",
	})
	const ended = tracker.onSessionEvent(turnEnd(1))
	assert.equal(ended.type, "none")

	// Manual replay reconstruction rejects when derivedMessages replaced the anchor with a summary.
	const replacedSession = {
		id: "replaced-1",
		header: { version: 4, id: "replaced-1", isSeeded: false },
		snapshotEvents: () => [
			turnStart(1),
			humanMessage(1),
			assistantMessage(1, 1, [textBlock("old answer")]),
			replaceEvent,
			turnEnd(1),
		],
		requestHeader: () => ({ config: { provider: "p", model: "m" } }),
		deriveMessages: () => [{ id: "compact-mid", role: "user", content: [textBlock("summary")] }],
	}
	assert.equal(inspectSessionForReplay(replacedSession, "replaced-1").eligible, false)
})

test("turn/start notifies when clearing manual eligibility even if suggestion was already empty", () => {
	const tracker = new SuggestionTracker()
	const versions = []
	tracker.onChange = (version) => versions.push(version)
	tracker.captureRequest(request("s1"))
	tracker.onSessionEvent(turnStart(1))
	tracker.onSessionEvent(humanMessage(1))
	tracker.onSessionEvent(assistantMessage(1, 1, [textBlock("done")]))
	assert.equal(tracker.onSessionEvent(turnEnd(1)).type, "generate")
	assert.equal(tracker.canManualGenerate(), true)

	// New turn clears eligibleTurn while suggestion is null -> must bump version to wake waiters.
	tracker.onSessionEvent(turnStart(2))
	assert.equal(tracker.canManualGenerate(), false)
	assert.deepEqual(versions, [1])
})

test("non-human (e.g. scheduled) completed turns skip automatic generation but remain eligible for explicit manual trigger", () => {
	const tracker = new SuggestionTracker()
	const versions = []
	tracker.onChange = (version) => versions.push(version)
	tracker.captureRequest(request("s-cron"))
	tracker.onSessionEvent(turnStart(1))
	tracker.onSessionEvent({
		type: "user/message",
		data: { id: "u-cron", role: "user", content: [textBlock("daily report")], source: { kind: "schedule" } },
	})
	tracker.onSessionEvent(assistantMessage(1, 1, [textBlock("all checks green")]))
	const action = tracker.onSessionEvent(turnEnd(1))
	assert.deepEqual(action, { type: "none", reason: "not_human_origin" })
	assert.equal(tracker.canManualGenerate(), true)
	assert.deepEqual(versions, [1])

	const scheduledSession = {
		id: "s-cron",
		header: { version: 4, id: "s-cron", isSeeded: false },
		snapshotEvents: () => [
			turnStart(1),
			{
				type: "user/message",
				data: { id: "u-cron", role: "user", content: [textBlock("daily report")], source: { kind: "schedule" } },
			},
			assistantMessage(1, 1, [textBlock("all checks green")]),
			turnEnd(1),
		],
		requestHeader: () => ({ config: { provider: "deepseek-account", model: "deepseek-flash" } }),
		deriveMessages: () => [
			{ id: "u-cron", role: "user", content: [textBlock("daily report")], source: { kind: "schedule" } },
			{ id: "a-1-1", role: "assistant", content: [textBlock("all checks green")], source: { kind: "model" } },
		],
	}
	assert.equal(inspectSessionForReplay(scheduledSession, "s-cron").eligible, true)
})

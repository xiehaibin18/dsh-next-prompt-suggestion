import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { apply } from "../lib/index.js"
import { TOOL_REJECTION_NOTICE } from "../lib/replay.js"

const DEFAULT_CONFIG = {
	enabled: true,
	maxSuggestionChars: 200,
	latencyCapMs: 0,
	routePath: "/api/plugins/next-prompt-suggestion",
	logToFile: false,
	persistState: false,
}

const settle = () => new Promise((resolve) => setImmediate(resolve))

const waitFor = async (predicate, timeoutMs = 1000) => {
	const deadline = Date.now() + timeoutMs
	while (!(await predicate())) {
		if (Date.now() >= deadline) throw new Error("condition was not met before timeout")
		await settle()
	}
}

const textBlock = (text) => ({ type: "text", text })

const message = (id, role, text) => ({
	id,
	role,
	content: [textBlock(text)],
	source: role === "assistant" ? { kind: "model", provider: "test-provider", model: "test-model" } : { kind: role },
})

const modelRequest = (sessionId, prompt = "original prompt") => ({
	provider: "test-provider",
	model: "test-model",
	reasoningEffort: "high",
	system: "captured system prompt",
	temperature: 0.2,
	maxTokens: 900,
	stop: ["STOP"],
	sessionId,
	tools: [{ type: "function", name: "shell", parameters: { type: "object" } }],
	toolHistory: [{ kind: "tool", name: "shell", loadedAt: 1 }],
	messages: [
		{
			id: "system-1",
			role: "system",
			content: [textBlock("system")],
			source: { kind: "system-prompt", form: "instructions" },
		},
		message("user-1", "user", prompt),
	],
	signal: new AbortController().signal,
})

const session = (id, header = {}) => ({ id, header: { version: 4, id, isSeeded: false, ...header } })

const turnStart = (turn) => ({ type: "turn/start", data: { turn } })
const humanMessage = (turn) => ({
	type: "user/message",
	data: { ...message(`user-${String(turn)}`, "user", "human prompt"), turn },
})
const assistantMessage = (turn, text = "finished") => ({
	type: "assistant/message",
	data: {
		turn,
		step: 1,
		message: message(`assistant-${String(turn)}`, "assistant", text),
		stream: [],
	},
})
const turnEnd = (turn) => ({ type: "turn/end", data: { turn, reason: { kind: "completed" } } })

const deepFreeze = (value) => {
	if (value !== null && typeof value === "object" && Object.isFrozen(value) === false) {
		Object.freeze(value)
		for (const child of Object.values(value)) deepFreeze(child)
	}
	return value
}

const fixedStream = (chunks) => () => chunks[Symbol.iterator]()

const createPendingStream = () => {
	let resolveStarted
	const started = new Promise((resolve) => {
		resolveStarted = resolve
	})
	let resolveAborted
	const aborted = new Promise((resolve) => {
		resolveAborted = resolve
	})
	const stream = (request) =>
		(async function* () {
			resolveStarted()
			await new Promise((resolve) => {
				if (request.signal.aborted) {
					resolveAborted(request.signal.reason)
					resolve()
					return
				}
				request.signal.addEventListener(
					"abort",
					() => {
						resolveAborted(request.signal.reason)
						resolve()
					},
					{ once: true },
				)
			})
			yield { type: "text-delta", index: 0, text: "late" }
			yield { type: "finish", reason: { kind: "stop" } }
		})()
	return { stream, started, aborted }
}

const createHarness = ({ config = {}, rejection, connection, sessions, streams = [] } = {}) => {
	const listeners = new Map()
	const disposers = []
	const streamCalls = []
	const logEntries = []
	const streamQueue = [...streams]
	const sessionMap = sessions instanceof Map ? sessions : new Map()
	let route = null
	let rejectRequest = rejection

	const ctx = {
		logger: {
			info: (line) => logEntries.push({ level: "info", line }),
			warn: (line) => logEntries.push({ level: "warn", line }),
		},
		sessions: {
			get: (id) => sessionMap.get(id),
		},
		get(serviceName) {
			if (serviceName === "sessions") return this.sessions
			return undefined
		},
		on(name, listener) {
			let handlers = listeners.get(name)
			if (handlers === undefined) {
				handlers = []
				listeners.set(name, handlers)
			}
			handlers.push(listener)
			const dispose = () => {
				const current = listeners.get(name)
				if (current === undefined) return
				const index = current.indexOf(listener)
				if (index >= 0) current.splice(index, 1)
			}
			disposers.push(dispose)
			return dispose
		},
		effect(effect) {
			const dispose = effect()
			disposers.push(dispose)
			return dispose
		},
		inject(dependencies, callback) {
			assert.deepEqual(dependencies, ["webServer", "connection"])
			callback(ctx)
		},
		llm: {
			stream(request) {
				streamCalls.push(request)
				const stream = streamQueue.shift()
				assert.equal(typeof stream, "function", `missing stream script for attempt ${String(streamCalls.length)}`)
				return runWaterfall("llm/stream", request, () => stream(request))
			},
		},
		webServer: {
			register(definition) {
				route = definition
				return () => {
					if (route === definition) route = null
				}
			},
		},
		connection: connection ?? {
			requestRejection(request) {
				return rejectRequest?.(request)
			},
		},
	}

	apply(ctx, { ...DEFAULT_CONFIG, ...config })

	const runWaterfall = (eventName, value, next) => {
		const handlers = listeners.get(eventName) ?? []
		let downstream = next
		for (const listener of [...handlers].reverse()) {
			const following = downstream
			downstream = () => listener(value, following)
		}
		return downstream()
	}

	return {
		ctx,
		streamCalls,
		logEntries,
		get route() {
			return route
		},
		emit(name, ...args) {
			const handlers = listeners.get(name)
			assert.ok(handlers !== undefined && handlers.length > 0, `no listener for ${name}`)
			for (const listener of handlers) listener(...args)
		},
		runWaterfall,
		pushStreams(...values) {
			streamQueue.push(...values)
		},
		setRejection(value) {
			rejectRequest = value
		},
		dispose() {
			return Promise.all(disposers.reverse().map((dispose) => dispose?.()))
		},
	}
}

const makeResponse = () => {
	const closeListeners = []
	return {
		statusCode: 200,
		writableEnded: false,
		headers: {},
		rawBody: "",
		setHeader(name, value) {
			this.headers[name.toLowerCase()] = value
		},
		on(name, listener) {
			if (name === "close") closeListeners.push(listener)
		},
		end(chunk = "") {
			if (this.writableEnded) return
			this.rawBody = typeof chunk === "string" ? chunk : String(chunk)
			this.writableEnded = true
			for (const listener of closeListeners) listener()
		},
		get payload() {
			return this.rawBody.length === 0 ? null : JSON.parse(this.rawBody)
		},
	}
}

const queryRoute = async (harness, sessionId, version, peer) => {
	const res = makeResponse()
	const suffix = version === undefined ? "" : `&v=${String(version)}`
	await harness.route.handler(
		{
			method: "GET",
			url: `${DEFAULT_CONFIG.routePath}?session=${encodeURIComponent(sessionId)}${suffix}`,
			headers: {},
		},
		res,
		peer,
	)
	return res
}

const triggerRoute = async (harness, sessionId, peer) => {
	const res = makeResponse()
	await harness.route.handler(
		{
			method: "POST",
			url: `${DEFAULT_CONFIG.routePath}?session=${encodeURIComponent(sessionId)}`,
			headers: {},
		},
		res,
		peer,
	)
	return res
}

const capture = (harness, request) => {
	harness.emit("llm/stream", request, () => [])
}

const runCleanHumanTurn = (harness, targetSession, turn = 1) => {
	harness.emit("session/event", targetSession, turnStart(turn))
	harness.emit("session/event", targetSession, humanMessage(turn))
	harness.emit("session/event", targetSession, assistantMessage(turn))
	harness.emit("session/event", targetSession, turnEnd(turn))
}

test("production apply adopts only a stop finish and never salvages failed text", async (t) => {
	const cases = [
		{
			name: "stop",
			chunks: [
				{ type: "text-delta", index: 0, text: "safe next" },
				{ type: "finish", reason: { kind: "stop" } },
			],
			expected: "safe next",
			log: "emitted",
		},
		{
			name: "error",
			chunks: [
				{ type: "text-delta", index: 0, text: "partial" },
				{ type: "finish", reason: { kind: "error" } },
			],
			expected: null,
			log: "failed",
		},
		{
			name: "aborted",
			chunks: [
				{ type: "text-delta", index: 0, text: "partial" },
				{ type: "finish", reason: { kind: "aborted" } },
			],
			expected: null,
			log: "failed",
		},
		{
			name: "max-tokens",
			chunks: [
				{ type: "text-delta", index: 0, text: "partial" },
				{ type: "finish", reason: { kind: "max-tokens" } },
			],
			expected: null,
			log: "failed",
		},
		{
			name: "unknown",
			chunks: [
				{ type: "text-delta", index: 0, text: "partial" },
				{ type: "finish", reason: { kind: "future" } },
			],
			expected: null,
			log: "failed",
		},
		{
			name: "missing reason",
			chunks: [{ type: "text-delta", index: 0, text: "partial" }, { type: "finish" }],
			expected: null,
			log: "failed",
		},
		{
			name: "missing finish",
			chunks: [{ type: "text-delta", index: 0, text: "partial" }],
			expected: null,
			log: "incomplete",
		},
	]

	for (const item of cases) {
		await t.test(item.name, async () => {
			const harness = createHarness({ streams: [fixedStream(item.chunks)] })
			const targetSession = session(`finish-${item.name}`)
			capture(harness, modelRequest(targetSession.id))
			runCleanHumanTurn(harness, targetSession)
			await settle()
			const response = await queryRoute(harness, targetSession.id)
			assert.equal(response.statusCode, 200)
			assert.equal(response.payload.suggestion?.text ?? null, item.expected)
			assert.equal(harness.streamCalls.length, 1)
			assert.ok(
				harness.logEntries.some((entry) => entry.line.includes(`next-prompt-suggestion: ${item.log} `)),
				`missing ${item.log} outcome`,
			)
		})
	}
})

test("tool-call deltas and whole tool-call blocks each reject and retry exactly once", async (t) => {
	const triggers = [
		{
			name: "tool-call delta",
			chunks: [
				{ type: "text-delta", index: 0, text: "narration" },
				{ type: "tool-call-delta", index: 1, id: "call-1", name: "shell", argumentsDelta: "{}" },
			],
		},
		{
			name: "whole tool-call block",
			chunks: [
				{ type: "text-delta", index: 0, text: "narration" },
				{
					type: "block-end",
					index: 1,
					block: { type: "tool-call", id: "call-1", name: "shell", arguments: "{}" },
				},
			],
		},
		{
			name: "tool-calls finish",
			chunks: [
				{ type: "text-delta", index: 0, text: "narration" },
				{ type: "finish", reason: { kind: "tool-calls" } },
			],
		},
	]

	for (const trigger of triggers) {
		await t.test(`${trigger.name} stops after the second rejection`, async () => {
			const harness = createHarness({
				streams: [fixedStream(trigger.chunks), fixedStream(trigger.chunks)],
			})
			const targetSession = session(`tool-${trigger.name}`)
			capture(harness, modelRequest(targetSession.id))
			runCleanHumanTurn(harness, targetSession)
			await settle()
			const response = await queryRoute(harness, targetSession.id)
			assert.equal(response.payload.suggestion, null)
			assert.equal(harness.streamCalls.length, 2)
			assert.equal(harness.streamCalls[1].messages.at(-1).content[0].text.includes(TOOL_REJECTION_NOTICE), true)
			assert.equal(
				harness.streamCalls[1].messages.some((item) => item.role === "tool"),
				false,
			)
		})
	}

	await t.test("a clean retry emits its text", async () => {
		const harness = createHarness({
			streams: [
				fixedStream([{ type: "tool-call-delta", index: 0, id: "call-1", name: "shell", argumentsDelta: "{}" }]),
				fixedStream([
					{ type: "text-delta", index: 0, text: "retry succeeded" },
					{ type: "finish", reason: { kind: "stop" } },
				]),
			],
		})
		const targetSession = session("tool-retry-success")
		capture(harness, modelRequest(targetSession.id))
		runCleanHumanTurn(harness, targetSession)
		await settle()
		const response = await queryRoute(harness, targetSession.id)
		assert.equal(response.payload.suggestion.text, "retry succeeded")
		assert.equal(harness.streamCalls.length, 2)
	})
})

test("finish failures log their safe code without raw failure or suggestion text", async () => {
	const harness = createHarness({
		streams: [
			fixedStream([
				{ type: "text-delta", index: 0, text: "SECRET_SUGGESTION_BODY" },
				{
					type: "finish",
					reason: {
						kind: "error",
						failure: {
							code: "UPSTREAM_TIMEOUT",
							message: "SECRET_RAW_PROVIDER_BODY",
						},
					},
				},
			]),
		],
	})
	const targetSession = session("finish-failure-code")
	capture(harness, modelRequest(targetSession.id))
	runCleanHumanTurn(harness, targetSession)
	await settle()

	const response = await queryRoute(harness, targetSession.id)
	assert.equal(response.payload.suggestion, null)
	const failureLog = harness.logEntries.find((entry) => entry.line.includes("next-prompt-suggestion: failed "))
	assert.ok(failureLog !== undefined)
	assert.ok(failureLog.line.includes("finish=error code=UPSTREAM_TIMEOUT"))
	assert.equal(failureLog.line.includes("SECRET_SUGGESTION_BODY"), false)
	assert.equal(failureLog.line.includes("SECRET_RAW_PROVIDER_BODY"), false)
})

test("a runaway stream is aborted at the local cap without a retry", async () => {
	const chunk = "a".repeat(40)
	const harness = createHarness({
		config: { maxSuggestionChars: 50 },
		streams: [
			fixedStream([
				{ type: "text-delta", index: 0, text: chunk },
				{ type: "text-delta", index: 0, text: chunk },
				{ type: "text-delta", index: 0, text: chunk },
				{ type: "finish", reason: { kind: "stop" } },
			]),
		],
	})
	const targetSession = session("stream-cap")
	capture(harness, modelRequest(targetSession.id))
	runCleanHumanTurn(harness, targetSession)
	await settle()

	const response = await queryRoute(harness, targetSession.id)
	assert.equal(response.payload.suggestion, null)
	// The reducer rejects at the cap (40*3 = 120 > 2*50), so the retry never
	// starts and the trailing finish never turns the overrun into a result.
	assert.equal(harness.streamCalls.length, 1)
	const capLog = harness.logEntries.find((entry) => entry.line.includes("next-prompt-suggestion: over_limit "))
	assert.ok(capLog !== undefined)
	assert.ok(capLog.line.includes("chars=120 cap=100"))
})

test("a manual compaction replacement aborts the in-flight generation and clears state", async () => {
	const releaseStream = (() => {
		let release
		const gate = new Promise((resolve) => {
			release = resolve
		})
		return {
			stream: () =>
				(async function* () {
					await gate
					yield { type: "text-delta", index: 0, text: "stale next prompt" }
					yield { type: "finish", reason: { kind: "stop" } }
				})(),
			release,
		}
	})()
	const harness = createHarness({ streams: [releaseStream.stream] })
	const targetSession = session("compaction-replace")
	capture(harness, modelRequest(targetSession.id))
	runCleanHumanTurn(harness, targetSession)
	await waitFor(() => harness.streamCalls.length === 1)

	// DSH's manual `/compact` runs `runMaintenance()` between turns: the
	// replacement surface event never opens a turn.
	harness.emit("session/event", targetSession, {
		type: "user/message",
		surfaceOp: { op: "replace", startSeq: 1, endSeq: 3 },
		data: {
			id: "compaction-summary",
			role: "user",
			content: [textBlock("compacted summary")],
			source: { kind: "compaction", form: "summary" },
		},
	})
	releaseStream.release()
	await settle()

	const response = await queryRoute(harness, targetSession.id)
	assert.equal(response.statusCode, 200)
	assert.equal(response.payload.suggestion, null)
	assert.equal(harness.streamCalls.length, 1)
	const cancelLog = harness.logEntries.find((entry) =>
		entry.line.includes("next-prompt-suggestion: cancelled "),
	)
	assert.ok(cancelLog !== undefined)
	assert.ok(cancelLog.line.includes("reason=history_replaced"))
})

test("production capture preserves the full request and excludes its own replay and purpose side calls", async () => {
	const harness = createHarness({
		streams: [
			fixedStream([
				{ type: "text-delta", index: 0, text: "discard" },
				{
					type: "block-end",
					index: 1,
					block: { type: "tool-call", id: "call-1", name: "shell", arguments: "{}" },
				},
			]),
			fixedStream([
				{ type: "text-delta", index: 0, text: "parity held" },
				{ type: "finish", reason: { kind: "stop" } },
			]),
			fixedStream([
				{ type: "text-delta", index: 0, text: "second turn" },
				{ type: "finish", reason: { kind: "stop" } },
			]),
		],
	})
	const targetSession = session("parity")
	const options = deepFreeze(modelRequest(targetSession.id))
	const expected = {
		provider: options.provider,
		model: options.model,
		reasoningEffort: options.reasoningEffort,
		system: options.system,
		temperature: options.temperature,
		maxTokens: options.maxTokens,
		stop: structuredClone(options.stop),
		sessionId: options.sessionId,
		tools: structuredClone(options.tools),
		toolHistory: structuredClone(options.toolHistory),
		messages: structuredClone(options.messages),
	}
	capture(harness, options)
	capture(harness, { ...modelRequest(targetSession.id, "compaction side call"), purpose: "compaction" })
	const { sessionId: _sideSessionId, ...sessionlessSideCall } = modelRequest(targetSession.id, "review side call")
	void _sideSessionId
	capture(harness, sessionlessSideCall)
	runCleanHumanTurn(harness, targetSession)
	await settle()
	runCleanHumanTurn(harness, targetSession, 2)
	await settle()

	assert.equal(harness.streamCalls.length, 3)
	for (const [attempt, request] of harness.streamCalls.entries()) {
		assert.equal(request.provider, expected.provider)
		assert.equal(request.model, expected.model)
		assert.equal(request.reasoningEffort, expected.reasoningEffort)
		assert.equal(request.system, expected.system)
		assert.equal(request.temperature, expected.temperature)
		assert.equal(request.maxTokens, expected.maxTokens)
		assert.deepEqual(request.stop, expected.stop)
		assert.equal(request.sessionId, expected.sessionId)
		assert.equal(request.purpose, "next-prompt-suggestion")
		assert.deepEqual(request.tools, expected.tools)
		assert.deepEqual(request.toolHistory, expected.toolHistory)
		assert.deepEqual(request.messages.slice(0, expected.messages.length), expected.messages)
		assert.ok(request.signal instanceof AbortSignal)
		assert.notEqual(request.signal, options.signal)
		if (attempt === 1) {
			assert.equal(request.messages.at(-1).content[0].text.includes(TOOL_REJECTION_NOTICE), true)
		}
	}
	const response = await queryRoute(harness, targetSession.id)
	assert.equal(response.payload.suggestion.text, "second turn")
})

test("user-aborted and non-blocked error turns generate while quota and rate-limit errors stay silent with attributable gate logs", async () => {
	const harness = createHarness({
		streams: [
			fixedStream([
				{ type: "text-delta", index: 0, text: "continue where you stopped" },
				{ type: "finish", reason: { kind: "stop" } },
			]),
			fixedStream([
				{ type: "text-delta", index: 0, text: "try again" },
				{ type: "finish", reason: { kind: "stop" } },
			]),
		],
	})
	const abortedSession = session("user-aborted")
	capture(harness, modelRequest(abortedSession.id))
	harness.emit("session/event", abortedSession, turnStart(1))
	harness.emit("session/event", abortedSession, humanMessage(1))
	harness.emit("session/event", abortedSession, assistantMessage(1, "halfway"))
	harness.emit("session/event", abortedSession, {
		type: "turn/end",
		data: { turn: 1, reason: { kind: "aborted", reason: { kind: "user" } } },
	})
	await settle()
	assert.equal((await queryRoute(harness, abortedSession.id)).payload.suggestion.text, "continue where you stopped")
	assert.ok(
		harness.logEntries.some(
			(entry) =>
				entry.line.includes("session=user-aborted") &&
				entry.line.includes("endReason=aborted cancelCause=user action=generate"),
		),
	)

	const quotaSession = session("quota-failed")
	capture(harness, modelRequest(quotaSession.id))
	harness.emit("session/event", quotaSession, turnStart(1))
	harness.emit("session/event", quotaSession, humanMessage(1))
	harness.emit("session/event", quotaSession, assistantMessage(1, "before quota"))
	harness.emit("session/event", quotaSession, {
		type: "turn/end",
		data: { turn: 1, reason: { kind: "error", error: { code: "QUOTA", message: "insufficient quota" } } },
	})
	await settle()
	assert.equal((await queryRoute(harness, quotaSession.id)).payload.suggestion, null)
	assert.equal(harness.streamCalls.length, 1)
	assert.ok(
		harness.logEntries.some(
			(entry) =>
				entry.line.includes("session=quota-failed") &&
				entry.line.includes("endReason=error errorCode=QUOTA action=none reason=turn_error_blocked"),
		),
	)

	const transientErrorSession = session("transient-error")
	capture(harness, modelRequest(transientErrorSession.id))
	harness.emit("session/event", transientErrorSession, turnStart(1))
	harness.emit("session/event", transientErrorSession, humanMessage(1))
	harness.emit("session/event", transientErrorSession, assistantMessage(1, "partial before timeout"))
	harness.emit("session/event", transientErrorSession, {
		type: "turn/end",
		data: { turn: 1, reason: { kind: "error", error: { code: "UPSTREAM_TIMEOUT", message: "timed out" } } },
	})
	await settle()
	assert.equal((await queryRoute(harness, transientErrorSession.id)).payload.suggestion.text, "try again")
	assert.equal(harness.streamCalls.length, 2)
	assert.ok(
		harness.logEntries.some(
			(entry) =>
				entry.line.includes("session=transient-error") &&
				entry.line.includes("endReason=error errorCode=UPSTREAM_TIMEOUT action=generate"),
		),
	)
})

test("retry-initiated turns and completed concluding-tool turns (such as PMR) generate suggestions with paired tool results", async () => {
	const harness = createHarness({
		streams: [
			fixedStream([
				{ type: "text-delta", index: 0, text: "check the rendered preview" },
				{ type: "finish", reason: { kind: "stop" } },
			]),
		],
	})
	const pmrSession = session("pmr-retry")
	capture(harness, modelRequest(pmrSession.id))
	harness.emit("session/event", pmrSession, turnStart(1))
	harness.emit("session/event", pmrSession, {
		type: "user/message",
		data: {
			id: "retry-msg-1",
			role: "user",
			content: [textBlock("retry request")],
			source: { kind: "retry", rpcId: "rpc-1" },
		},
	})
	harness.emit("session/event", pmrSession, {
		type: "assistant/message",
		data: {
			turn: 1,
			step: 1,
			message: {
				id: "assistant-pmr-1",
				role: "assistant",
				content: [{ type: "tool-call", id: "call-pmr-1", name: "run_code", arguments: "{}" }],
				source: { kind: "model", provider: "test-provider", model: "test-model" },
			},
			stream: [],
		},
	})
	harness.emit("session/event", pmrSession, {
		type: "tool/result",
		data: {
			turn: 1,
			step: 1,
			message: {
				role: "tool",
				toolCallId: "call-pmr-1",
				source: { kind: "tool", callId: "call-pmr-1" },
				content: [textBlock('{"delivered":"markdown"}')],
			},
		},
	})
	harness.emit("session/event", pmrSession, turnEnd(1))
	await settle()

	assert.equal(harness.streamCalls.length, 1)
	const replayMessages = harness.streamCalls[0].messages
	assert.equal(replayMessages.at(-3).id, "assistant-pmr-1")
	assert.equal(replayMessages.at(-2).role, "tool")
	assert.equal(replayMessages.at(-2).toolCallId, "call-pmr-1")
	assert.equal(replayMessages.at(-1).role, "user")
	assert.equal((await queryRoute(harness, pmrSession.id)).payload.suggestion.text, "check the rendered preview")
})

test("suggestion routing authenticates before lookup and unknown sessions cannot allocate or evict", async () => {
	const harness = createHarness()
	harness.setRejection(() => 401)
	const unauthorized = await queryRoute(harness, "unknown-before-auth")
	assert.equal(unauthorized.statusCode, 401)
	assert.equal(unauthorized.rawBody, "")

	harness.setRejection(undefined)
	const unknown = await queryRoute(harness, "unknown-before-auth")
	assert.equal(unknown.statusCode, 200)
	assert.deepEqual(unknown.payload, {
		suggestion: null,
		v: 0,
		tracked: false,
		canGenerate: false,
		generating: false,
	})

	for (let index = 0; index < 256; index += 1) {
		capture(harness, modelRequest(`session-${String(index)}`))
	}
	const observational = await queryRoute(harness, "unknown-after-full-cache")
	assert.equal(observational.statusCode, 200)
	assert.equal(observational.payload.tracked, false)
	capture(harness, modelRequest("session-new"))

	const evicted = await queryRoute(harness, "session-0")
	assert.equal(evicted.statusCode, 200)
	assert.equal(evicted.payload.tracked, false)
	const retained = await queryRoute(harness, "session-1")
	assert.equal(retained.statusCode, 200)
	assert.equal(retained.payload.tracked, true)
})

test("an idle unknown session holds v=0 quietly without allocating a tracker and resolves immediately on its first suggestion", async () => {
	const harness = createHarness({
		streams: [
			fixedStream([
				{ type: "text-delta", index: 0, text: "first after restart" },
				{ type: "finish", reason: { kind: "stop" } },
			]),
		],
	})
	const idleSession = session("idle-restarted")
	// Client opens hanging GET with v=0 before any turn occurs after host restart.
	const held = await queryRoute(harness, idleSession.id, 0)
	assert.equal(held.writableEnded, false)
	// Observational query with no version still reports untracked (no tracker allocated).
	const probe = await queryRoute(harness, idleSession.id)
	assert.equal(probe.statusCode, 200)
	assert.equal(probe.payload.tracked, false)

	// Once the session completes its first turn, the held GET resolves immediately.
	capture(harness, modelRequest(idleSession.id))
	runCleanHumanTurn(harness, idleSession)
	await settle()

	assert.equal(held.writableEnded, true)
	assert.equal(held.statusCode, 200)
	assert.equal(held.payload.tracked, true)
	assert.equal(held.payload.v, 1)
	assert.equal(held.payload.suggestion.text, "first after restart")
})

test("suggestion routing honors DSH 0.2.3+ webServer-admitted peer without re-calling connection.admit", async () => {
	let admitCalls = 0
	const harness = createHarness({
		connection: {
			admit() {
				admitCalls += 1
				throw new Error('cannot get property "connection.authentication" without inject')
			},
		},
	})
	assert.equal(harness.route.auth, "required")
	capture(harness, modelRequest("peer-session"))

	const nonOwner = await queryRoute(harness, "peer-session", undefined, { principal: { kind: "guest" } })
	assert.equal(nonOwner.statusCode, 403)

	const ok = await queryRoute(harness, "peer-session", undefined, { principal: { kind: "owner" } })
	assert.equal(ok.statusCode, 200)
	assert.equal(ok.payload.suggestion, null)
	assert.equal(admitCalls, 0)
})

test("suggestion routing falls back to connection.admit when no peer is supplied", async () => {
	let admission = { rejection: 401 }
	const harness = createHarness({
		connection: {
			admit() {
				return admission
			},
		},
	})
	capture(harness, modelRequest("admit-session"))

	const unauthenticated = await queryRoute(harness, "admit-session")
	assert.equal(unauthenticated.statusCode, 401)

	admission = { peer: { principal: { kind: "guest" } } }
	const nonOwner = await queryRoute(harness, "admit-session")
	assert.equal(nonOwner.statusCode, 403)

	admission = { peer: { principal: { kind: "owner" } } }
	const ok = await queryRoute(harness, "admit-session")
	assert.equal(ok.statusCode, 200)
	assert.equal(ok.payload.suggestion, null)
})

test("subagent lineage is excluded while a top-level fork remains interactive", async () => {
	const harness = createHarness({
		streams: [
			fixedStream([
				{ type: "text-delta", index: 0, text: "fork suggestion" },
				{ type: "finish", reason: { kind: "stop" } },
			]),
		],
	})
	const child = session("child", {
		parentSession: "parent",
		origin: "subagent",
		delegationDepth: 1,
	})
	harness.emit("session/created", child)
	capture(harness, modelRequest(child.id))
	runCleanHumanTurn(harness, child)
	await settle()
	assert.equal(harness.streamCalls.length, 0)
	const childState = await queryRoute(harness, child.id)
	assert.equal(childState.statusCode, 200)
	assert.equal(childState.payload.tracked, false)
	const childHeld = await queryRoute(harness, child.id, 0)
	assert.equal(childHeld.writableEnded, true)
	assert.equal(childHeld.payload.tracked, false)
	assert.ok(childHeld.payload.backoffMs > 0)

	const fork = session("fork", { parentSession: "source", delegationDepth: 0 })
	capture(harness, modelRequest(fork.id))
	runCleanHumanTurn(harness, fork)
	await settle()
	assert.equal(harness.streamCalls.length, 1)
	assert.equal((await queryRoute(harness, fork.id)).payload.suggestion.text, "fork suggestion")
})

test("plugin disposal aborts attempts, flushes held responses, and prevents late emission or retry", async () => {
	const pending = createPendingStream()
	const harness = createHarness({
		config: { latencyCapMs: 60_000 },
		streams: [pending.stream],
	})
	const targetSession = session("dispose")
	capture(harness, modelRequest(targetSession.id))
	runCleanHumanTurn(harness, targetSession)
	await pending.started
	const held = await queryRoute(harness, targetSession.id, 0)
	assert.equal(held.writableEnded, false)
	const routeBeforeDispose = harness.route

	harness.dispose()
	await Promise.race([
		pending.aborted,
		new Promise((_, reject) => setTimeout(() => reject(new Error("stream was not aborted")), 1000)),
	])
	await settle()

	assert.equal(held.writableEnded, true)
	assert.equal(held.payload.suggestion, null)
	assert.equal(harness.streamCalls.length, 1)
	assert.equal(
		harness.logEntries.some((entry) => entry.line.includes("next-prompt-suggestion: emitted ")),
		false,
	)
	const staleResponse = makeResponse()
	await routeBeforeDispose.handler(
		{ method: "GET", url: `${DEFAULT_CONFIG.routePath}?session=dispose`, headers: {} },
		staleResponse,
	)
	assert.equal(staleResponse.statusCode, 404)
})

test("session disposal aborts its generation, clears state, and resolves its held query", async () => {
	const pending = createPendingStream()
	const harness = createHarness({ streams: [pending.stream] })
	const targetSession = session("session-dispose")
	capture(harness, modelRequest(targetSession.id))
	runCleanHumanTurn(harness, targetSession)
	await pending.started
	const held = await queryRoute(harness, targetSession.id, 0)
	assert.equal(held.writableEnded, false)

	harness.emit("session/disposed", targetSession)
	await pending.aborted
	await settle()

	assert.equal(held.writableEnded, true)
	assert.equal(held.payload.suggestion, null)
	assert.equal(harness.streamCalls.length, 1)
	const afterDispose = await queryRoute(harness, targetSession.id)
	assert.equal(afterDispose.statusCode, 200)
	assert.equal(afterDispose.payload.tracked, false)
	assert.equal(afterDispose.payload.suggestion, null)
})

test("file logging obeys logToFile and never records suggestion or raw exception text", async () => {
	const scratch = await mkdtemp(join(tmpdir(), "dsh-next-prompt-log-"))
	const previousHome = process.env.DSH_HOME
	process.env.DSH_HOME = scratch
	try {
		const disabled = createHarness({
			config: { maxSuggestionChars: 200 },
			streams: [
				fixedStream([
					{ type: "text-delta", index: 0, text: "not persisted" },
					{ type: "finish", reason: { kind: "stop" } },
				]),
			],
		})
		const disabledSession = session("logging-disabled")
		capture(disabled, modelRequest(disabledSession.id))
		runCleanHumanTurn(disabled, disabledSession)
		await settle()
		await settle()
		await assert.rejects(stat(join(scratch, "next-prompt-suggestion.log")), { code: "ENOENT" })

		const thrownFailure = Object.assign(new Error("SECRET_EXCEPTION_PAYLOAD"), { code: "INTERNAL_BOOM" })
		const enabled = createHarness({
			config: { logToFile: true },
			streams: [
				fixedStream([
					{ type: "text-delta", index: 0, text: "SECRET_SUGGESTION_TEXT" },
					{ type: "finish", reason: { kind: "stop" } },
				]),
				fixedStream([
					{ type: "text-delta", index: 0, text: "SECRET_FINISH_TEXT" },
					{
						type: "finish",
						reason: {
							kind: "error",
							failure: { code: "UPSTREAM_FAILED", message: "SECRET_FINISH_PAYLOAD" },
						},
					},
				]),
				() => ({
					[Symbol.iterator]() {
						throw thrownFailure
					},
				}),
			],
		})
		const emittedSession = session("logging-emitted")
		capture(enabled, modelRequest(emittedSession.id))
		runCleanHumanTurn(enabled, emittedSession)
		await settle()

		const finishFailedSession = session("logging-finish-failed")
		capture(enabled, modelRequest(finishFailedSession.id))
		runCleanHumanTurn(enabled, finishFailedSession)
		await settle()

		const thrownSession = session("logging-thrown")
		capture(enabled, modelRequest(thrownSession.id))
		runCleanHumanTurn(enabled, thrownSession)
		await settle()

		const logPath = join(scratch, "next-prompt-suggestion.log")
		await waitFor(async () => {
			const current = await readFile(logPath, "utf8").catch(() => "")
			return current.includes("code=UPSTREAM_FAILED") && current.includes("code=INTERNAL_BOOM")
		})
		const contents = await readFile(logPath, "utf8")
		assert.ok(contents.includes("next-prompt-suggestion: emitted "))
		assert.ok(contents.includes("next-prompt-suggestion: error "))
		assert.ok(contents.includes("code=UPSTREAM_FAILED"))
		assert.ok(contents.includes("code=INTERNAL_BOOM"))
		assert.equal(contents.includes("SECRET_SUGGESTION_TEXT"), false)
		assert.equal(contents.includes("SECRET_FINISH_TEXT"), false)
		assert.equal(contents.includes("SECRET_FINISH_PAYLOAD"), false)
		assert.equal(contents.includes("SECRET_EXCEPTION_PAYLOAD"), false)
	} finally {
		if (previousHome === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = previousHome
		await rm(scratch, { recursive: true, force: true })
	}
})

test("suggestions persist across host restarts and survive shutdown session/disposed events", async () => {
	const scratch = await mkdtemp(join(tmpdir(), "dsh-nps-restart-"))
	const previousHome = process.env.DSH_HOME
	process.env.DSH_HOME = scratch
	try {
		const targetSession = session("persisted-session")
		const firstHost = createHarness({
			config: { persistState: true },
			streams: [
				fixedStream([
					{ type: "text-delta", index: 0, text: "survive restart" },
					{ type: "finish", reason: { kind: "stop" } },
				]),
			],
		})
		capture(firstHost, modelRequest(targetSession.id))
		runCleanHumanTurn(firstHost, targetSession)
		await settle()
		await waitFor(async () => {
			const raw = await readFile(join(scratch, "next-prompt-suggestion-state.json"), "utf8").catch(() => "")
			return raw.includes("survive restart")
		})
		// Simulate Host shutdown: session/disposed fires before plugin dispose.
		firstHost.emit("session/disposed", targetSession)
		await firstHost.dispose()
		await settle()

		// Start a brand-new Host instance with the same session loaded in ctx.sessions.
		const liveSession = {
			...targetSession,
			snapshotEvents: () => [turnStart(1), humanMessage(1), assistantMessage(1), turnEnd(1)],
		}
		const secondHost = createHarness({
			config: { persistState: true },
			sessions: new Map([[targetSession.id, liveSession]]),
		})
		const restored = await queryRoute(secondHost, targetSession.id, 0)
		assert.equal(restored.statusCode, 200)
		assert.equal(restored.payload.tracked, false)
		assert.equal(restored.payload.v, 1)
		assert.equal(restored.payload.suggestion.text, "survive restart")
		await secondHost.dispose()

		// If the session moved to a newer turn, the persisted suggestion is dropped as stale.
		const movedSession = {
			...targetSession,
			snapshotEvents: () => [
				turnStart(1),
				humanMessage(1),
				assistantMessage(1),
				turnEnd(1),
				turnStart(2),
				humanMessage(2),
				assistantMessage(2),
				turnEnd(2),
			],
		}
		const thirdHost = createHarness({
			config: { persistState: true },
			sessions: new Map([[targetSession.id, movedSession]]),
		})
		const stale = await queryRoute(thirdHost, targetSession.id)
		assert.equal(stale.statusCode, 200)
		assert.equal(stale.payload.suggestion, null)
		await thirdHost.dispose()
	} finally {
		if (previousHome === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = previousHome
		await rm(scratch, { recursive: true, force: true })
	}
})

test("POST triggers on-demand generation for an eligible loaded session and rejects errored sessions", async () => {
	const eligibleSession = {
		id: "restarted-eligible",
		header: { version: 4, id: "restarted-eligible", isSeeded: false },
		snapshotEvents: () => [turnStart(3), humanMessage(3), assistantMessage(3, "all done"), turnEnd(3)],
		requestHeader: () => ({
			config: { provider: "test-provider", model: "test-model", reasoningEffort: "high" },
			tools: [{ type: "function", name: "shell", parameters: { type: "object" } }],
		}),
		toolHistory: () => ({ tools: [], updates: [] }),
		deriveMessages: () => [
			message("user-3", "user", "fix the bug"),
			message("assistant-3", "assistant", "all done"),
		],
	}
	const erroredSession = {
		id: "restarted-errored",
		header: { version: 4, id: "restarted-errored", isSeeded: false },
		snapshotEvents: () => [
			turnStart(1),
			humanMessage(1),
			assistantMessage(1, "partial"),
			{ type: "turn/end", data: { turn: 1, reason: { kind: "error", error: { code: "RATE_LIMIT" } } } },
		],
		requestHeader: () => ({ config: { provider: "test-provider", model: "test-model" } }),
		deriveMessages: () => [message("user-1", "user", "hi"), message("assistant-1", "assistant", "partial")],
	}
	const harness = createHarness({
		sessions: new Map([
			[eligibleSession.id, eligibleSession],
			[erroredSession.id, erroredSession],
		]),
		streams: [
			fixedStream([
				{ type: "text-delta", index: 0, text: "commit the fix" },
				{ type: "finish", reason: { kind: "stop" } },
			]),
		],
	})

	// Initial GET with v=0 immediately reports canGenerate=true for an eligible restarted session.
	const initial = await queryRoute(harness, eligibleSession.id, 0)
	assert.equal(initial.writableEnded, true)
	assert.equal(initial.statusCode, 200)
	assert.equal(initial.payload.suggestion, null)
	assert.equal(initial.payload.canGenerate, true)
	assert.equal(initial.payload.v, 1)

	// Next GET hangs on v=1, then POST triggers generation without duplicating assistant messages.
	const held = await queryRoute(harness, eligibleSession.id, 1)
	assert.equal(held.writableEnded, false)
	const triggered = await triggerRoute(harness, eligibleSession.id)
	assert.equal(triggered.statusCode, 202)
	assert.equal(triggered.payload.status, "started")
	await settle()

	assert.equal(harness.streamCalls.length, 1)
	// Derived messages already contain assistant-3, so only the instruction is appended.
	assert.equal(harness.streamCalls[0].messages.length, 3)
	assert.equal(harness.streamCalls[0].messages[1].id, "assistant-3")
	assert.equal(harness.streamCalls[0].messages[2].role, "user")

	const after = await queryRoute(harness, eligibleSession.id)
	assert.equal(after.payload.suggestion.text, "commit the fix")
	assert.equal(after.payload.canGenerate, false)
	assert.equal(after.payload.generating, false)

	// Errored session reports canGenerate=false and rejects POST with 409.
	const erroredState = await queryRoute(harness, erroredSession.id)
	assert.equal(erroredState.payload.canGenerate, false)
	const rejected = await triggerRoute(harness, erroredSession.id)
	assert.equal(rejected.statusCode, 409)
	assert.equal(rejected.payload.reason, "last_turn_errored")
})

test("legacy route auth prefers connection.admit over requestRejection and requires explicit owner", async () => {
	let admission = { peer: { principal: { kind: "guest" } } }
	let requestRejectionCalls = 0
	const harness = createHarness({
		connection: {
			requestRejection() {
				requestRejectionCalls += 1
				return undefined
			},
			admit() {
				return admission
			},
		},
	})
	capture(harness, modelRequest("legacy-dual"))

	assert.equal((await queryRoute(harness, "legacy-dual")).statusCode, 403)
	assert.equal(requestRejectionCalls, 0)

	// An object with no principal must fail closed (403).
	admission = {}
	assert.equal((await queryRoute(harness, "legacy-dual")).statusCode, 403)

	admission = { peer: { principal: { kind: "owner" } } }
	assert.equal((await queryRoute(harness, "legacy-dual")).statusCode, 200)
})

test("persisted entries stay pending until session load, wake waiters on session/created, resist harmless events, and never evict active trackers", async () => {
	const scratch = await mkdtemp(join(tmpdir(), "dsh-nps-hydration-"))
	const previousHome = process.env.DSH_HOME
	process.env.DSH_HOME = scratch
	try {
		const target = session("hydrate-s1")
		const first = createHarness({
			config: { persistState: true },
			streams: [
				fixedStream([
					{ type: "text-delta", index: 0, text: "verified after load" },
					{ type: "finish", reason: { kind: "stop" } },
				]),
			],
		})
		capture(first, modelRequest(target.id))
		runCleanHumanTurn(first, target)
		await settle()
		await first.dispose()

		// Restart with empty ctx.sessions (session not loaded yet): GET must NOT serve unverified text.
		const sessionsMap = new Map()
		const second = createHarness({ config: { persistState: true }, sessions: sessionsMap })
		const beforeLoad = await queryRoute(second, target.id)
		assert.equal(beforeLoad.payload.suggestion, null)
		assert.equal(beforeLoad.payload.v, 0)
		const parked = await queryRoute(second, target.id, 0)
		assert.equal(parked.writableEnded, false)

		// Harmless non-lifecycle event before GET must not allocate a tracker or hide the persisted entry.
		second.emit("session/event", target, { type: "model/selection", data: { model: "m" } })

		// Fill all 256 active tracker slots to confirm reading persisted state never evicts them.
		for (let i = 0; i < 256; i += 1) capture(second, modelRequest(`active-${String(i)}`))

		// Load the matching session -> parked GET wakes immediately with verified text, and active-0 survives.
		const matchingLive = {
			...target,
			snapshotEvents: () => [turnStart(1), humanMessage(1), assistantMessage(1), turnEnd(1)],
		}
		sessionsMap.set(target.id, matchingLive)
		second.emit("session/created", matchingLive)
		assert.equal(parked.writableEnded, true)
		assert.equal(parked.payload.suggestion.text, "verified after load")
		assert.equal((await queryRoute(second, "active-0")).payload.tracked, true)
		await second.dispose()

		// Restart again, poll before load, then announce a session that already opened a new turn -> purged & stays null.
		const sessionsMap2 = new Map()
		const third = createHarness({ config: { persistState: true }, sessions: sessionsMap2 })
		assert.equal((await queryRoute(third, target.id)).payload.suggestion, null)
		const movedLive = {
			...target,
			snapshotEvents: () => [turnStart(1), humanMessage(1), assistantMessage(1), turnEnd(1), turnStart(2)],
		}
		sessionsMap2.set(target.id, movedLive)
		third.emit("session/created", movedLive)
		assert.equal((await queryRoute(third, target.id)).payload.suggestion, null)
		await third.dispose()
	} finally {
		if (previousHome === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = previousHome
		await rm(scratch, { recursive: true, force: true })
	}
})

test("cancelling manual generation clears generating flag immediately and wakes waiters", async () => {
	const pending = createPendingStream()
	const live = {
		id: "manual-cancel",
		header: { version: 4, id: "manual-cancel", isSeeded: false },
		seq: 4,
		snapshotEvents: () => [turnStart(1), humanMessage(1), assistantMessage(1, "done"), turnEnd(1)],
		requestHeader: () => ({ config: { provider: "p", model: "m" } }),
		deriveMessages: () => [message("u-1", "user", "hi"), message("assistant-1", "assistant", "done")],
	}
	const harness = createHarness({
		sessions: new Map([[live.id, live]]),
		streams: [pending.stream],
	})
	const started = await triggerRoute(harness, live.id)
	assert.equal(started.statusCode, 202)
	await pending.started
	const whileRunning = await queryRoute(harness, live.id)
	assert.equal(whileRunning.payload.generating, true)
	const waiter = await queryRoute(harness, live.id, whileRunning.payload.v)
	assert.equal(waiter.writableEnded, false)

	// Opening a new turn cancels manual generation and clears generating immediately.
	harness.emit("session/event", live, turnStart(2))
	await pending.aborted
	await settle()
	assert.equal(waiter.writableEnded, true)
	assert.equal(waiter.payload.generating, false)
	assert.equal((await queryRoute(harness, live.id)).payload.generating, false)
})

test("routine GET polls cache eligibility by session revision and POST derives messages at most once", async () => {
	let deriveCalls = 0
	let toolHistoryCalls = 0
	const live = {
		id: "cached-eligible",
		header: { version: 4, id: "cached-eligible", isSeeded: false },
		seq: 10,
		snapshotEvents: () => [turnStart(1), humanMessage(1), assistantMessage(1, "done"), turnEnd(1)],
		requestHeader: () => ({ config: { provider: "p", model: "m" } }),
		toolHistory: () => {
			toolHistoryCalls += 1
			return { tools: [], updates: [] }
		},
		deriveMessages: () => {
			deriveCalls += 1
			return [message("u-1", "user", "hi"), message("assistant-1", "assistant", "done")]
		},
	}
	const harness = createHarness({
		sessions: new Map([[live.id, live]]),
		streams: [
			fixedStream([
				{ type: "text-delta", index: 0, text: "next step" },
				{ type: "finish", reason: { kind: "stop" } },
			]),
		],
	})

	// Three consecutive GET polls at the same seq compute eligibility only once and never clone toolHistory.
	assert.equal((await queryRoute(harness, live.id)).payload.canGenerate, true)
	assert.equal((await queryRoute(harness, live.id)).payload.canGenerate, true)
	assert.equal((await queryRoute(harness, live.id)).payload.canGenerate, true)
	assert.equal(deriveCalls, 1)
	assert.equal(toolHistoryCalls, 0)

	// Single POST materializes the replay exactly once.
	deriveCalls = 0
	const post = await triggerRoute(harness, live.id)
	assert.equal(post.statusCode, 202)
	assert.equal(deriveCalls, 1)
	assert.equal(toolHistoryCalls, 1)
	await settle()
})

test("tracked waiter cap bounds concurrent hanging GETs and returns backoff when full", async () => {
	const harness = createHarness()
	capture(harness, modelRequest("bounded-tracked"))
	const held = []
	for (let i = 0; i < 128; i += 1) {
		const res = await queryRoute(harness, "bounded-tracked", 0)
		assert.equal(res.writableEnded, false)
		held.push(res)
	}
	// 129th matching-version GET must not be retained; responds immediately with backoffMs.
	const overflow = await queryRoute(harness, "bounded-tracked", 0)
	assert.equal(overflow.writableEnded, true)
	assert.equal(overflow.statusCode, 200)
	assert.ok(overflow.payload.backoffMs > 0)
	await harness.dispose()
})

test("session/created wakes a parked v=0 GET when a restarted session becomes manually eligible", async () => {
	const sessionsMap = new Map()
	const harness = createHarness({ sessions: sessionsMap })
	const parked = await queryRoute(harness, "late-load-eligible", 0)
	assert.equal(parked.writableEnded, false)

	const live = {
		id: "late-load-eligible",
		header: { version: 4, id: "late-load-eligible", isSeeded: false },
		seq: 4,
		snapshotEvents: () => [turnStart(1), humanMessage(1), assistantMessage(1, "done"), turnEnd(1)],
		requestHeader: () => ({ config: { provider: "p", model: "m" } }),
		deriveMessages: () => [message("u-1", "user", "hi"), message("assistant-1", "assistant", "done")],
	}
	sessionsMap.set(live.id, live)
	harness.emit("session/created", live)
	assert.equal(parked.writableEnded, true)
	assert.equal(parked.payload.canGenerate, true)
	assert.equal(parked.payload.v, 1)

	// Next hanging GET on v=1 wakes immediately when a new turn starts and clears eligibility.
	const parkedAfter = await queryRoute(harness, live.id, 1)
	assert.equal(parkedAfter.writableEnded, false)
	harness.emit("session/event", live, turnStart(2))
	assert.equal(parkedAfter.writableEnded, true)
	assert.equal(parkedAfter.payload.canGenerate, false)
})

test("polling a persisted suggestion caches freshness by revision, latency-cap clears generating immediately, and tracked live-derived eligibility wakes waiters on turn/start", async () => {
	const scratch = await mkdtemp(join(tmpdir(), "dsh-nps-polish-"))
	const previousHome = process.env.DSH_HOME
	process.env.DSH_HOME = scratch
	try {
		// 1. Freshness cache: repeated GETs for a persisted suggestion at the same seq derive once.
		const target = session("fresh-cache")
		const first = createHarness({
			config: { persistState: true },
			streams: [
				fixedStream([
					{ type: "text-delta", index: 0, text: "cached suggestion" },
					{ type: "finish", reason: { kind: "stop" } },
				]),
			],
		})
		capture(first, modelRequest(target.id))
		runCleanHumanTurn(first, target)
		await settle()
		await first.dispose()

		let deriveCalls = 0
		const livePersisted = {
			...target,
			seq: 7,
			snapshotEvents: () => [turnStart(1), humanMessage(1), assistantMessage(1), turnEnd(1)],
			deriveMessages: () => {
				deriveCalls += 1
				return [message("u-1", "user", "hi"), message("assistant-1", "assistant", "done")]
			},
		}
		const second = createHarness({
			config: { persistState: true },
			sessions: new Map([[target.id, livePersisted]]),
		})
		assert.equal((await queryRoute(second, target.id)).payload.suggestion.text, "cached suggestion")
		assert.equal((await queryRoute(second, target.id)).payload.suggestion.text, "cached suggestion")
		assert.equal((await queryRoute(second, target.id)).payload.suggestion.text, "cached suggestion")
		assert.equal(deriveCalls, 1)
		await second.dispose()

		// 2. Latency-cap cancellation clears generating immediately even if upstream stream ignores abort.
		const hungStream = () => ({
			async *[Symbol.asyncIterator]() {
				await new Promise(() => {})
			},
		})
		const liveHung = {
			id: "hung-cap",
			header: { version: 4, id: "hung-cap", isSeeded: false },
			seq: 4,
			snapshotEvents: () => [turnStart(1), humanMessage(1), assistantMessage(1, "done"), turnEnd(1)],
			requestHeader: () => ({ config: { provider: "p", model: "m" } }),
			deriveMessages: () => [message("u-1", "user", "hi"), message("assistant-1", "assistant", "done")],
		}
		const capHarness = createHarness({
			config: { latencyCapMs: 25 },
			sessions: new Map([[liveHung.id, liveHung]]),
			streams: [hungStream],
		})
		assert.equal((await triggerRoute(capHarness, liveHung.id)).statusCode, 202)
		const running = await queryRoute(capHarness, liveHung.id)
		assert.equal(running.payload.generating, true)
		const capWaiter = await queryRoute(capHarness, liveHung.id, running.payload.v)
		assert.equal(capWaiter.writableEnded, false)
		await waitFor(() => capWaiter.writableEnded === true, 1000)
		assert.equal(capWaiter.payload.generating, false)
		await capHarness.dispose()

		// 3. Tracked session deriving canGenerate from live history wakes parked waiter on turn/start.
		const liveTracked = {
			id: "tracked-live-eligible",
			header: { version: 4, id: "tracked-live-eligible", isSeeded: false },
			seq: 4,
			snapshotEvents: () => [turnStart(1), humanMessage(1), assistantMessage(1, "done"), turnEnd(1)],
			requestHeader: () => ({ config: { provider: "p", model: "m" } }),
			deriveMessages: () => [message("u-1", "user", "hi"), message("assistant-1", "assistant", "done")],
		}
		const trackedHarness = createHarness({ sessions: new Map([[liveTracked.id, liveTracked]]) })
		capture(trackedHarness, modelRequest(liveTracked.id))
		const initial = await queryRoute(trackedHarness, liveTracked.id)
		assert.equal(initial.payload.tracked, true)
		assert.equal(initial.payload.canGenerate, true)
		const parked = await queryRoute(trackedHarness, liveTracked.id, initial.payload.v)
		assert.equal(parked.writableEnded, false)
		trackedHarness.emit("session/event", liveTracked, turnStart(2))
		assert.equal(parked.writableEnded, true)
		assert.equal(parked.payload.canGenerate, false)
		await trackedHarness.dispose()
	} finally {
		if (previousHome === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = previousHome
		await rm(scratch, { recursive: true, force: true })
	}
})

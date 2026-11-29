/**
 * Lightweight atomic disk persistence for live per-session suggestions.
 *
 * Retains at most `maxEntries` (default 256) session suggestions under
 * `$DSH_HOME/next-prompt-suggestion-state.json` so suggestions survive app or
 * Host restarts. Writes serialize per resolved file path, merge dirty deltas
 * against the latest on-disk state so concurrent writers do not clobber each
 * other, enforce private file permissions (`0600`), and keep dirty state on
 * failure so a later write or flush can recover cleanly.
 * @module dsh-next-prompt-suggestion/persistence
 */

import { chmodSync, closeSync, fstatSync, openSync, readFileSync } from "node:fs"
import { mkdir, open, rename, rm, writeFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"

const STATE_VERSION = 1
const MAX_STATE_FILE_BYTES = 1024 * 1024
const MAX_SESSION_ID_LENGTH = 256
const MAX_ANCHOR_ID_LENGTH = 256
const DEFAULT_MAX_TEXT_CHARS = 2048
const MAX_PARSED_ENTRIES = 4096
const SAFE_ERROR_CODE = /^[a-z0-9][a-z0-9_.:-]{0,79}$/iu

/** Per-resolved-path write queues so co-located writers serialize atomically. */
const pathWriteQueues = new Map()

const enqueuePathWrite = (resolvedPath, task) => {
	const previous = pathWriteQueues.get(resolvedPath) ?? Promise.resolve()
	const run = previous.then(task, task)
	const tail = run.then(
		() => undefined,
		() => undefined,
	)
	pathWriteQueues.set(resolvedPath, tail)
	void tail.finally(() => {
		if (pathWriteQueues.get(resolvedPath) === tail) pathWriteQueues.delete(resolvedPath)
	})
	return run
}

const safeErrorCode = (error) => {
	if (error === null || typeof error !== "object") return "write_failed"
	if (typeof error.code === "string" && SAFE_ERROR_CODE.test(error.code)) return error.code
	if (typeof error.name === "string" && SAFE_ERROR_CODE.test(error.name)) return error.name
	return "write_failed"
}

const isValidSessionId = (sessionId) =>
	typeof sessionId === "string" && sessionId.length > 0 && sessionId.length <= MAX_SESSION_ID_LENGTH

const isValidEntry = (value, maxTextChars = DEFAULT_MAX_TEXT_CHARS) =>
	value !== null &&
	typeof value === "object" &&
	typeof value.text === "string" &&
	value.text.length > 0 &&
	value.text.length <= maxTextChars &&
	typeof value.turn === "number" &&
	Number.isFinite(value.turn) &&
	typeof value.anchorMessageId === "string" &&
	value.anchorMessageId.length > 0 &&
	value.anchorMessageId.length <= MAX_ANCHOR_ID_LENGTH &&
	typeof value.createdAt === "number" &&
	Number.isFinite(value.createdAt)

const normalizeEntry = (value) => ({
	text: value.text,
	turn: value.turn,
	anchorMessageId: value.anchorMessageId,
	createdAt: value.createdAt,
})

const parsePersistedJson = (raw, maxEntries, maxTextChars) => {
	const entries = new Map()
	const parsed = JSON.parse(raw)
	if (parsed === null || typeof parsed !== "object" || parsed.version !== STATE_VERSION) return entries
	const record = parsed.entries
	if (record === null || typeof record !== "object" || Array.isArray(record)) return entries
	const items = []
	let scanned = 0
	for (const [sessionId, value] of Object.entries(record)) {
		if (scanned >= MAX_PARSED_ENTRIES) break
		scanned += 1
		if (isValidSessionId(sessionId) && isValidEntry(value, maxTextChars)) {
			items.push([sessionId, normalizeEntry(value)])
		}
	}
	items.sort((left, right) => left[1].createdAt - right[1].createdAt)
	for (const [sessionId, value] of items.slice(-maxEntries)) {
		entries.set(sessionId, value)
	}
	return entries
}

/**
 * Synchronously load persisted session suggestions at plugin startup with a
 * strict byte cap before parsing so a large or corrupt file cannot stall or
 * exhaust host memory.
 */
const loadPersistedSuggestionsSync = (
	filePath,
	maxEntries = 256,
	{ maxFileBytes = MAX_STATE_FILE_BYTES, maxTextChars = DEFAULT_MAX_TEXT_CHARS } = {},
) => {
	let fd = null
	try {
		fd = openSync(filePath, "r")
		const stats = fstatSync(fd)
		if (!stats.isFile() || stats.size > maxFileBytes) return new Map()
		if ((stats.mode & 0o777) !== 0o600) {
			try {
				chmodSync(filePath, 0o600)
			} catch {
				// Best-effort tightening for legacy 0644 files from earlier versions.
			}
		}
		const raw = readFileSync(fd, "utf8")
		return parsePersistedJson(raw, maxEntries, maxTextChars)
	} catch {
		return new Map()
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd)
			} catch {
				// Ignore close error on read-only startup descriptor.
			}
		}
	}
}

const loadPersistedSuggestionsAsync = async (filePath, maxEntries, maxFileBytes, maxTextChars) => {
	let handle = null
	try {
		handle = await open(filePath, "r")
		const stats = await handle.stat()
		if (!stats.isFile() || stats.size > maxFileBytes) return new Map()
		const raw = await handle.readFile("utf8")
		try {
			return parsePersistedJson(raw, maxEntries, maxTextChars)
		} catch {
			return new Map()
		}
	} catch (error) {
		if (error?.code === "ENOENT") return new Map()
		throw error
	} finally {
		if (handle !== null) {
			await handle.close().catch(() => undefined)
		}
	}
}

/**
 * Create a bounded, serialized persistence store backed by a JSON file.
 * When `enabled` is false, operates as a pure no-op store (never touches disk).
 */
const createSuggestionPersistence = ({
	filePath,
	enabled = true,
	maxEntries = 256,
	maxFileBytes = MAX_STATE_FILE_BYTES,
	maxTextChars = DEFAULT_MAX_TEXT_CHARS,
	onError = null,
}) => {
	const resolvedPath = resolve(filePath)
	const entries = enabled
		? loadPersistedSuggestionsSync(resolvedPath, maxEntries, { maxFileBytes, maxTextChars })
		: new Map()
	const dirtySets = new Map()
	const dirtyDeletes = new Map()
	let mutationSeq = 0
	let writeSeq = 0
	let activeSave = null
	let scheduled = false
	let lastError = null

	const hasDirty = () => dirtySets.size > 0 || dirtyDeletes.size > 0

	const prune = (map, recordEviction) => {
		while (map.size > maxEntries) {
			const oldest = map.keys().next().value
			if (oldest === undefined) break
			map.delete(oldest)
			if (recordEviction) {
				dirtySets.delete(oldest)
				dirtyDeletes.set(oldest, ++mutationSeq)
			}
		}
	}

	const writeDirtyBatch = async () => {
		const batchSets = new Map(dirtySets)
		const batchDeletes = new Map(dirtyDeletes)
		if (batchSets.size === 0 && batchDeletes.size === 0) return { ok: true }

		return enqueuePathWrite(resolvedPath, async () => {
			const tempPath = `${resolvedPath}.tmp.${String(process.pid)}.${String(++writeSeq)}.${Math.random().toString(36).slice(2, 8)}`
			try {
				const merged = await loadPersistedSuggestionsAsync(resolvedPath, maxEntries, maxFileBytes, maxTextChars)
				for (const sessionId of batchDeletes.keys()) merged.delete(sessionId)
				for (const [sessionId, { entry }] of batchSets) {
					merged.delete(sessionId)
					merged.set(sessionId, entry)
				}
				prune(merged, false)

				const serializeMerged = () =>
					`${JSON.stringify(
						{
							version: STATE_VERSION,
							entries: Object.fromEntries(merged),
						},
						null,
						2,
					)}\n`
				let serialized = serializeMerged()
				// Guarantee the written file always fits within the startup byte cap.
				while (Buffer.byteLength(serialized, "utf8") > maxFileBytes && merged.size > 0) {
					const oldest = merged.keys().next().value
					if (oldest === undefined) break
					merged.delete(oldest)
					serialized = serializeMerged()
				}

				await mkdir(dirname(resolvedPath), { recursive: true, mode: 0o700 })
				await writeFile(tempPath, serialized, { encoding: "utf8", mode: 0o600 })
				await rename(tempPath, resolvedPath)
				for (const [sessionId, { seq }] of batchSets) {
					if (dirtySets.get(sessionId)?.seq === seq) dirtySets.delete(sessionId)
				}
				for (const [sessionId, seq] of batchDeletes) {
					if (dirtyDeletes.get(sessionId) === seq) dirtyDeletes.delete(sessionId)
				}
				lastError = null
				return { ok: true }
			} catch (error) {
				await rm(tempPath, { force: true }).catch(() => undefined)
				const code = safeErrorCode(error)
				lastError = code
				if (typeof onError === "function") onError(code)
				return { ok: false, code }
			}
		})
	}

	const drainDirty = async () => {
		let lastResult = { ok: true }
		while (hasDirty()) {
			lastResult = await writeDirtyBatch()
			if (lastResult.ok === false) return lastResult
		}
		return lastResult
	}

	const scheduleSave = () => {
		if (!enabled || scheduled) return
		scheduled = true
		const run = (activeSave ?? Promise.resolve()).then(async () => {
			scheduled = false
			return drainDirty()
		})
		activeSave = run
		void run.finally(() => {
			if (activeSave === run && !scheduled) activeSave = null
		})
	}

	return {
		get(sessionId) {
			const entry = entries.get(sessionId)
			return entry === undefined ? null : { ...entry }
		},
		has(sessionId) {
			return entries.has(sessionId)
		},
		set(sessionId, suggestion) {
			if (!enabled || !isValidSessionId(sessionId) || !isValidEntry(suggestion, maxTextChars)) return
			const normalized = normalizeEntry(suggestion)
			entries.delete(sessionId)
			entries.set(sessionId, normalized)
			const seq = ++mutationSeq
			dirtyDeletes.delete(sessionId)
			dirtySets.set(sessionId, { entry: normalized, seq })
			prune(entries, true)
			scheduleSave()
		},
		delete(sessionId) {
			if (!enabled || !isValidSessionId(sessionId)) return
			const existed = entries.delete(sessionId)
			const hadDirtySet = dirtySets.delete(sessionId)
			if (!existed && !hadDirtySet) return
			dirtyDeletes.set(sessionId, ++mutationSeq)
			scheduleSave()
		},
		async flush() {
			if (!enabled) return { ok: true }
			let result = { ok: true }
			if (activeSave !== null) {
				result = await activeSave
			}
			if (hasDirty()) {
				const retry = drainDirty()
				activeSave = retry
				try {
					result = await retry
				} finally {
					if (activeSave === retry && !scheduled) activeSave = null
				}
			}
			return result
		},
		get dirty() {
			return hasDirty()
		},
		get lastError() {
			return lastError
		},
		get size() {
			return entries.size
		},
	}
}

export {
	DEFAULT_MAX_TEXT_CHARS,
	MAX_ANCHOR_ID_LENGTH,
	MAX_SESSION_ID_LENGTH,
	MAX_STATE_FILE_BYTES,
	createSuggestionPersistence,
	loadPersistedSuggestionsSync,
}

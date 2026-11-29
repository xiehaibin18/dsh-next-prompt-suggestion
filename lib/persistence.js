/**
 * Lightweight atomic disk persistence for live per-session suggestions.
 *
 * Retains at most `maxEntries` (default 256) session suggestions under
 * `$DSH_HOME/next-prompt-suggestion-state.json` so suggestions survive app or
 * Host restarts. Writes serialize through an in-process queue using temp-file
 * + rename so abrupt restarts never leave a truncated JSON file.
 * @module dsh-next-prompt-suggestion/persistence
 */

import { readFileSync } from "node:fs"
import { mkdir, rename, rm, writeFile } from "node:fs/promises"
import { dirname } from "node:path"

const STATE_VERSION = 1

const isValidEntry = (value) =>
	value !== null &&
	typeof value === "object" &&
	typeof value.text === "string" &&
	value.text.length > 0 &&
	typeof value.turn === "number" &&
	Number.isFinite(value.turn) &&
	typeof value.anchorMessageId === "string" &&
	value.anchorMessageId.length > 0 &&
	typeof value.createdAt === "number" &&
	Number.isFinite(value.createdAt)

const normalizeEntry = (value) => ({
	text: value.text,
	turn: value.turn,
	anchorMessageId: value.anchorMessageId,
	createdAt: value.createdAt,
})

/**
 * Synchronously load persisted session suggestions at plugin startup so the
 * very first browser poll after a Host restart sees restored state immediately.
 */
const loadPersistedSuggestionsSync = (filePath, maxEntries = 256) => {
	const entries = new Map()
	try {
		const raw = readFileSync(filePath, "utf8")
		const parsed = JSON.parse(raw)
		if (parsed === null || typeof parsed !== "object" || parsed.version !== STATE_VERSION) return entries
		const record = parsed.entries
		if (record === null || typeof record !== "object") return entries
		const items = Object.entries(record)
			.filter(([sessionId, value]) => typeof sessionId === "string" && sessionId.length > 0 && isValidEntry(value))
			.sort((left, right) => left[1].createdAt - right[1].createdAt)
		for (const [sessionId, value] of items.slice(-maxEntries)) {
			entries.set(sessionId, normalizeEntry(value))
		}
	} catch {
		// Missing or corrupt state file: start clean without blocking startup.
	}
	return entries
}

/**
 * Create a bounded, serialized persistence store backed by a JSON file.
 * When `enabled` is false, operates as a pure no-op store (never touches disk).
 */
const createSuggestionPersistence = ({ filePath, enabled = true, maxEntries = 256 }) => {
	const entries = enabled ? loadPersistedSuggestionsSync(filePath, maxEntries) : new Map()
	let writeChain = Promise.resolve()
	let pendingSave = false
	let writeSeq = 0

	const prune = () => {
		while (entries.size > maxEntries) {
			const oldest = entries.keys().next().value
			if (oldest === undefined) break
			entries.delete(oldest)
		}
	}

	const writeSnapshot = async () => {
		const serialized = JSON.stringify(
			{
				version: STATE_VERSION,
				entries: Object.fromEntries(entries),
			},
			null,
			2,
		)
		const tempPath = `${filePath}.tmp.${String(process.pid)}.${String(++writeSeq)}`
		try {
			await mkdir(dirname(filePath), { recursive: true })
			await writeFile(tempPath, `${serialized}\n`, "utf8")
			await rename(tempPath, filePath)
		} catch {
			await rm(tempPath, { force: true }).catch(() => undefined)
		}
	}

	const scheduleSave = () => {
		if (!enabled || pendingSave) return
		pendingSave = true
		writeChain = writeChain.then(async () => {
			pendingSave = false
			await writeSnapshot()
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
			if (!enabled || typeof sessionId !== "string" || sessionId.length === 0 || !isValidEntry(suggestion)) return
			entries.delete(sessionId)
			entries.set(sessionId, normalizeEntry(suggestion))
			prune()
			scheduleSave()
		},
		delete(sessionId) {
			if (!enabled || entries.delete(sessionId) === false) return
			scheduleSave()
		},
		flush() {
			return writeChain
		},
		get size() {
			return entries.size
		},
	}
}

export { createSuggestionPersistence, loadPersistedSuggestionsSync }

import test from "node:test"
import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createSuggestionPersistence, loadPersistedSuggestionsSync } from "../lib/persistence.js"

test("persistence writes atomically, reloads across restarts, and enforces maxEntries LRU", async () => {
	const dir = await mkdtemp(join(tmpdir(), "dsh-nps-persist-"))
	const filePath = join(dir, "state.json")
	try {
		const writer = createSuggestionPersistence({ filePath, enabled: true, maxEntries: 2 })
		writer.set("s1", { text: "first", turn: 1, anchorMessageId: "a1", createdAt: 10 })
		writer.set("s2", { text: "second", turn: 2, anchorMessageId: "a2", createdAt: 20 })
		writer.set("s3", { text: "third", turn: 3, anchorMessageId: "a3", createdAt: 30 })
		await writer.flush()

		const reloaded = createSuggestionPersistence({ filePath, enabled: true, maxEntries: 2 })
		assert.equal(reloaded.get("s1"), null)
		assert.deepEqual(reloaded.get("s2"), { text: "second", turn: 2, anchorMessageId: "a2", createdAt: 20 })
		assert.deepEqual(reloaded.get("s3"), { text: "third", turn: 3, anchorMessageId: "a3", createdAt: 30 })

		reloaded.delete("s2")
		await reloaded.flush()
		const afterDelete = loadPersistedSuggestionsSync(filePath, 2)
		assert.equal(afterDelete.has("s2"), false)
		assert.equal(afterDelete.get("s3").text, "third")
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test("persistence handles corrupt or missing files and respects enabled=false", async () => {
	const dir = await mkdtemp(join(tmpdir(), "dsh-nps-corrupt-"))
	try {
		const missing = join(dir, "missing.json")
		assert.equal(loadPersistedSuggestionsSync(missing).size, 0)

		const corrupt = join(dir, "corrupt.json")
		await writeFile(corrupt, "{not valid json", "utf8")
		assert.equal(loadPersistedSuggestionsSync(corrupt).size, 0)

		const disabledPath = join(dir, "disabled.json")
		const disabled = createSuggestionPersistence({ filePath: disabledPath, enabled: false })
		disabled.set("s1", { text: "never written", turn: 1, anchorMessageId: "a1", createdAt: 1 })
		await disabled.flush()
		assert.equal(disabled.get("s1"), null)
		await assert.rejects(stat(disabledPath), { code: "ENOENT" })
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test("persistence enforces byte/field caps, private 0600 permissions, concurrent writer merges, and failed-write recovery", async () => {
	const dir = await mkdtemp(join(tmpdir(), "dsh-nps-hardening-"))
	const filePath = join(dir, "state.json")
	try {
		// Two concurrent writers sharing the same path must preserve both sessions.
		const writerA = createSuggestionPersistence({ filePath, enabled: true })
		const writerB = createSuggestionPersistence({ filePath, enabled: true })
		writerA.set("session-a", { text: "from A", turn: 1, anchorMessageId: "a1", createdAt: 100 })
		writerB.set("session-b", { text: "from B", turn: 2, anchorMessageId: "b2", createdAt: 200 })
		const [resA, resB] = await Promise.all([writerA.flush(), writerB.flush()])
		assert.deepEqual(resA, { ok: true })
		assert.deepEqual(resB, { ok: true })

		const merged = loadPersistedSuggestionsSync(filePath)
		assert.equal(merged.get("session-a")?.text, "from A")
		assert.equal(merged.get("session-b")?.text, "from B")

		// Private 0600 file permissions (owner read/write only).
		const fileStats = await stat(filePath)
		assert.equal(fileStats.mode & 0o777, 0o600)

		// Oversized file and overlong fields are rejected safely at load time.
		const oversizedPath = join(dir, "oversized.json")
		await writeFile(oversizedPath, JSON.stringify({ version: 1, entries: { s1: { text: "x".repeat(400), turn: 1, anchorMessageId: "a1", createdAt: 1 } } }), "utf8")
		assert.equal(loadPersistedSuggestionsSync(oversizedPath, 256, { maxFileBytes: 64 }).size, 0)
		assert.equal(loadPersistedSuggestionsSync(oversizedPath, 256, { maxTextChars: 100 }).size, 0)

		// Failed rename/write keeps dirty state and surfaces error, then recovers on retry.
		const blockedPath = join(dir, "blocked-state.json")
		await mkdir(blockedPath)
		const errors = []
		const failing = createSuggestionPersistence({
			filePath: blockedPath,
			enabled: true,
			onError: (code) => errors.push(code),
		})
		failing.set("s-retry", { text: "recover me", turn: 1, anchorMessageId: "a1", createdAt: 10 })
		const failedFlush = await failing.flush()
		assert.equal(failedFlush.ok, false)
		assert.ok(typeof failedFlush.code === "string" && failedFlush.code.length > 0)
		assert.equal(failing.dirty, true)
		assert.ok(errors.length >= 1)

		// Remove the obstructing directory and flush again -> dirty entry persists cleanly.
		await rm(blockedPath, { recursive: true, force: true })
		const recoveredFlush = await failing.flush()
		assert.deepEqual(recoveredFlush, { ok: true })
		assert.equal(failing.dirty, false)
		assert.equal(loadPersistedSuggestionsSync(blockedPath).get("s-retry")?.text, "recover me")

		// Legacy 0644 file is tightened to 0600 on startup load.
		const legacyPath = join(dir, "legacy-mode.json")
		await writeFile(
			legacyPath,
			JSON.stringify({ version: 1, entries: { s1: { text: "old", turn: 1, anchorMessageId: "a1", createdAt: 1 } } }),
			{ encoding: "utf8", mode: 0o644 },
		)
		await chmod(legacyPath, 0o644)
		assert.equal(loadPersistedSuggestionsSync(legacyPath).get("s1")?.text, "old")
		assert.equal((await stat(legacyPath)).mode & 0o777, 0o600)

		// Serialized output is pruned to stay within maxFileBytes so restart never drops everything.
		const tightPath = join(dir, "tight-cap.json")
		const tight = createSuggestionPersistence({ filePath: tightPath, enabled: true, maxEntries: 10, maxFileBytes: 420 })
		tight.set("s1", { text: "a".repeat(120), turn: 1, anchorMessageId: "a1", createdAt: 1 })
		tight.set("s2", { text: "b".repeat(120), turn: 2, anchorMessageId: "a2", createdAt: 2 })
		tight.set("s3", { text: "c".repeat(120), turn: 3, anchorMessageId: "a3", createdAt: 3 })
		assert.deepEqual(await tight.flush(), { ok: true })
		assert.ok((await stat(tightPath)).size <= 420)
		const reloadedTight = loadPersistedSuggestionsSync(tightPath, 10, { maxFileBytes: 420 })
		assert.ok(reloadedTight.size >= 1)
		assert.equal(reloadedTight.get("s3")?.text, "c".repeat(120))
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

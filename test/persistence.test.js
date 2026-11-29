import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises"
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

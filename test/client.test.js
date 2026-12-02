import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import vm from "node:vm"

const clientSource = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8")

const createClientSandbox = (environment = {}) => {
	const registrations = []
	const sandbox = {
		AbortController,
		clearTimeout,
		setTimeout,
		...environment,
		window: {
			__ModuleLoader__: {
				mode: "queue",
				pendingQueue: [],
				load(registration) {
					registrations.push(registration)
				},
			},
		},
	}
	return { sandbox, registrations }
}

const runClientScript = (context) => {
	vm.runInContext(clientSource, context, { filename: "lib/client.js" })
}

const loadClientBundle = (environment) => {
	const created = createClientSandbox(environment)
	runClientScript(vm.createContext(created.sandbox))
	return { registrations: created.registrations, window: created.sandbox.window }
}

const reactStub = () => ({
	createElement: (type, props, ...children) => ({ type, props, children }),
	useEffect: () => {},
	useRef: (value) => ({ current: value }),
	useState: (value) => [value, () => {}],
})

const attributeMatches = (element, selector) => {
	const conditions = [...selector.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)]
	const tag = selector.replace(/\[[^\]]+\]/g, "").trim()
	if (tag.length > 0 && element.tagName !== tag.toUpperCase()) return false
	return conditions.every((match) => {
		const [, name, expected] = match
		if (!element.hasAttribute(name)) return false
		return expected === undefined || element.getAttribute(name) === expected
	})
}

class FakeElement {
	constructor(tagName, documentRef) {
		this.tagName = tagName.toUpperCase()
		this.ownerDocument = documentRef
		this.attributes = new Map()
		this.children = []
		this.parentNode = null
		this.style = {}
		this.className = ""
		this.textContent = ""
		this.focusCalls = 0
	}

	setAttribute(name, value) {
		this.attributes.set(name, String(value))
	}

	getAttribute(name) {
		return this.attributes.get(name) ?? null
	}

	hasAttribute(name) {
		return this.attributes.has(name)
	}

	append(...children) {
		for (const child of children) {
			child.parentNode = this
			this.children.push(child)
		}
	}

	insertBefore(node, reference) {
		const index = this.children.indexOf(reference)
		node.parentNode = this
		if (index < 0) this.children.push(node)
		else this.children.splice(index, 0, node)
	}

	remove() {
		if (this.parentNode === null) return
		const index = this.parentNode.children.indexOf(this)
		if (index >= 0) this.parentNode.children.splice(index, 1)
		this.parentNode = null
	}

	contains(candidate) {
		if (candidate === this) return true
		return this.children.some((child) => child.contains(candidate))
	}

	matches(selector) {
		return attributeMatches(this, selector)
	}

	closest(selector) {
		let current = this
		while (current !== null) {
			if (current.matches(selector)) return current
			current = current.parentNode
		}
		return null
	}

	querySelector(selector) {
		for (const child of this.children) {
			if (child.matches(selector)) return child
			const nested = child.querySelector(selector)
			if (nested !== null) return nested
		}
		return null
	}

	focus() {
		this.focusCalls += 1
		this.ownerDocument.activeElement = this
	}

	blur() {
		if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null
	}

	appendChild(child) {
		this.append(child)
		return child
	}

	select() {
		this.selected = true
	}

	setSelectionRange(start, end) {
		this.selectionRange = [start, end]
	}

	dispatchEvent(event) {
		if (typeof this.onDispatchEvent === "function") this.onDispatchEvent(event)
		return !event.defaultPrevented
	}
}

const createComposerDom = ({ current, draft = "", placeholder = true, lang = "zh-CN", allowCopyCommand = true }) => {
	const listeners = new Map()
	const execCalls = []
	const observers = []
	let lastCreatedTextarea = null
	const documentRef = {
		activeElement: null,
		documentElement: { lang },
		body: null,
		addEventListener(name, listener) {
			const entries = listeners.get(name) ?? []
			entries.push(listener)
			listeners.set(name, entries)
		},
		removeEventListener(name, listener) {
			const entries = listeners.get(name) ?? []
			const index = entries.indexOf(listener)
			if (index >= 0) entries.splice(index, 1)
		},
		createElement(tagName) {
			const element = new FakeElement(tagName, documentRef)
			if (tagName.toLowerCase() === "textarea") lastCreatedTextarea = element
			return element
		},
		execCommand(command, _showUi, text) {
			execCalls.push({ command, text: command === "copy" ? lastCreatedTextarea?.value : text })
			if (command === "copy") return allowCopyCommand
			if (command !== "insertText") return false
			const composerEditor = cardElement.querySelector('[data-composer-input][contenteditable="true"]')
			if (composerEditor === null) return false
			composerEditor.textContent = text
			return true
		},
		dispatch(name, event) {
			for (const listener of listeners.get(name) ?? []) listener(event)
		},
	}
	documentRef.body = new FakeElement("body", documentRef)
	class FakeMutationObserver {
		constructor(callback) {
			this.callback = callback
			this.disconnected = false
			observers.push(this)
		}

		observe() {}

		disconnect() {
			this.disconnected = true
		}
	}

	const cardElement = new FakeElement("div", documentRef)
	cardElement.setAttribute("data-composer-card", "")
	const overlay = new FakeElement("div", documentRef)
	overlay.setAttribute("data-composer-overlay", "")
	const wrapper = new FakeElement("div", documentRef)
	overlay.append(wrapper)
	const scrollArea = new FakeElement("div", documentRef)
	scrollArea.setAttribute("data-input-scroll", "")
	const editor = new FakeElement("div", documentRef)
	editor.setAttribute("data-composer-input", "")
	editor.setAttribute("contenteditable", "true")
	editor.textContent = draft
	const paragraph = new FakeElement("p", documentRef)
	editor.append(paragraph)
	const toolbar = new FakeElement("button", documentRef)
	toolbar.setAttribute("data-composer-toolbar", "")
	const nativePlaceholder = placeholder ? new FakeElement("div", documentRef) : null
	if (nativePlaceholder !== null) nativePlaceholder.setAttribute("data-composer-placeholder", "")
	scrollArea.append(editor, ...(nativePlaceholder === null ? [] : [nativePlaceholder]))
	cardElement.append(overlay, scrollArea, toolbar)
	documentRef.activeElement = editor
	const dom = {
		document: documentRef,
		MutationObserver: FakeMutationObserver,
		card: cardElement,
		overlay,
		scrollArea,
		wrapper,
		editor,
		paragraph,
		toolbar,
		nativePlaceholder,
		execCalls,
		current,
		get lastCreatedTextarea() {
			return lastCreatedTextarea
		},
		mutations() {
			for (const observer of observers) {
				if (!observer.disconnected) observer.callback([], observer)
			}
		},
	}
	return dom
}

const createReactHarness = (current, documentRef, mountTarget) => {
	const effects = []
	const react = {
		createElement: (type, props, ...children) => {
			if (typeof type !== "string") return { type, props: props ?? {}, children }
			const element = documentRef.createElement(type)
			if (props?.className !== undefined) element.className = props.className
			if (props?.style !== undefined) Object.assign(element.style, props.style)
			if (props?.ref !== undefined) props.ref.current = element
			element.append(...children.filter((child) => child instanceof FakeElement))
			return element
		},
		useEffect: (effect) => {
			effects.push(effect)
		},
		useRef: (value) => ({ current: value }),
		useState: () => [current, () => {}],
	}
	return {
		react,
		mount(component, props) {
			const tree = component(props)
			mountTarget.append(tree)
			for (const effect of effects.splice(0)) effect()
		},
	}
}

/**
 * Minimal stateful React harness: re-renders on setState and runs effects
 * with dependency tracking, so the polling loop's success/failure branches
 * can be driven without a real React.
 */
const createDynamicReactHarness = (documentRef, mountTarget) => {
	const slots = []
	let hookCursor = 0
	let runEffects = []
	let lastEffects = []
	let currentTree = null
	let mountedComponent = null
	let mountedProps = null
	let flushing = false
	let needsRender = false

	const depsEqual = (a, b) =>
		Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))

	const scheduleRender = () => {
		if (flushing) {
			needsRender = true
			return
		}
		do {
			needsRender = false
			flushing = true
			try {
				render()
			} finally {
				flushing = false
			}
		} while (needsRender)
	}

	const react = {
		createElement: (type, props, ...children) => {
			if (typeof type !== "string") return { type, props: props ?? {}, children }
			const element = documentRef.createElement(type)
			if (props?.className !== undefined) element.className = props.className
			if (props?.style !== undefined) Object.assign(element.style, props.style)
			if (props?.ref !== undefined) props.ref.current = element
			element.append(...children.filter((child) => child instanceof FakeElement))
			return element
		},
		useRef: (value) => {
			const index = hookCursor++
			if (slots[index] === undefined) slots[index] = { current: value }
			return slots[index]
		},
		useState: (initial) => {
			const index = hookCursor++
			if (slots[index] === undefined) slots[index] = { value: initial }
			const slot = slots[index]
			const setState = (next) => {
				const nextValue = typeof next === "function" ? next(slot.value) : next
				if (Object.is(slot.value, nextValue)) return
				slot.value = nextValue
				scheduleRender()
			}
			return [slot.value, setState]
		},
		useEffect: (effect, deps) => {
			runEffects.push({ index: hookCursor++, effect, deps })
		},
	}

	const render = () => {
		runEffects = []
		hookCursor = 0
		if (currentTree !== null) currentTree.remove()
		currentTree = mountedComponent(mountedProps)
		mountTarget.append(currentTree)
		const previousByIndex = new Map(lastEffects.map((entry) => [entry.index, entry]))
		const mountedIndexes = new Set(runEffects.map((entry) => entry.index))
		lastEffects = runEffects
		for (const entry of runEffects) {
			const previous = previousByIndex.get(entry.index)
			if (previous !== undefined && depsEqual(previous.deps, entry.deps)) {
				entry.cleanup = previous.cleanup
				continue
			}
			previous?.cleanup?.()
			entry.cleanup = entry.effect()
		}
		for (const [index, previous] of previousByIndex) {
			if (mountedIndexes.has(index) === false) previous.cleanup?.()
		}
	}

	return {
		react,
		mount(component, props) {
			mountedComponent = component
			mountedProps = props
			scheduleRender()
		},
		unmount() {
			for (const entry of lastEffects) entry.cleanup?.()
			lastEffects = []
			if (currentTree !== null) currentTree.remove()
			currentTree = null
		},
	}
}

const mountSuggestion = (dom, { inputActions, environment = {}, windowOverrides = {} } = {}) => {
	const { sandbox, registrations } = createClientSandbox({
		document: dom.document,
		MutationObserver: dom.MutationObserver,
		fetch: async () => {
			throw new Error("fetch is not used by this fixture")
		},
		...environment,
	})
	Object.assign(sandbox.window, { innerWidth: 390, isSecureContext: true }, windowOverrides)
	runClientScript(vm.createContext(sandbox))
	const reactHarness = createReactHarness(dom.current, dom.document, dom.overlay)
	const exports = registrations[0].factory((specifier) => {
		if (specifier === "react") return reactHarness.react
		throw new Error(`unexpected client dependency: ${specifier}`)
	})
	let component = null
	const ctx = {
		slots: {
			inject: (_slotName, register) => register(),
			register: (_entry, registeredComponent) => {
				component = registeredComponent
				return _entry
			},
		},
	}
	exports.apply(ctx, {})
	reactHarness.mount(component, {
		suggestion: {
			sessionId: "session-1",
			load: () => new Promise(() => {}),
		},
		inputActions,
	})
	return component
}

const makeTouchEvent = (target, touches, changedTouches = touches) => ({
	target,
	touches,
	changedTouches,
	cancelable: true,
	defaultPrevented: false,
	propagationStopped: false,
	preventDefault() {
		this.defaultPrevented = true
	},
	stopPropagation() {
		this.propagationStopped = true
	},
})

const performSwipe = (dom, { target = dom.paragraph, startX = 120, startY = 500, endX = 200, endY = 504 } = {}) => {
	const midX = Math.round((startX + endX) / 2)
	const midY = Math.round((startY + endY) / 2)
	const start = makeTouchEvent(target, [{ identifier: 1, clientX: startX, clientY: startY }])
	const move = makeTouchEvent(target, [{ identifier: 1, clientX: midX, clientY: midY }])
	const end = makeTouchEvent(target, [], [{ identifier: 1, clientX: endX, clientY: endY }])
	dom.document.dispatch("touchstart", start)
	dom.document.dispatch("touchmove", move)
	dom.document.dispatch("touchend", end)
	return { start, move, end }
}

const settle = () => new Promise((resolve) => setImmediate(resolve))

const tabEvent = (dom, target = dom.editor, overrides = {}) => {
	const event = {
		key: "Tab",
		shiftKey: false,
		altKey: false,
		ctrlKey: false,
		metaKey: false,
		isComposing: false,
		target,
		defaultPrevented: false,
		propagationStopped: false,
		preventDefault() {
			this.defaultPrevented = true
		},
		stopPropagation() {
			this.propagationStopped = true
		},
		...overrides,
	}
	dom.document.dispatch("keydown", event)
	return event
}

test("client bundle registers through __ModuleLoader__ with the package id", () => {
	const { registrations } = loadClientBundle()
	assert.equal(registrations.length, 1)
	assert.equal(registrations[0].id, "dsh-next-prompt-suggestion")
	assert.equal(typeof registrations[0].factory, "function")
})

test("client factory returns Cordis plugin exports requiring only react", () => {
	const { registrations } = loadClientBundle()
	const exports = registrations[0].factory(reactStub)
	assert.equal(exports.name, "next-prompt-suggestion/client")
	// Cross-realm arrays fail deepEqual prototype checks; compare element-wise.
	assert.equal(exports.inject.length, 1)
	assert.equal(exports.inject[0], "slots")
	assert.equal(typeof exports.apply, "function")
})

test("client apply registers the overlay entry with a per-session inject face", () => {
	const { registrations } = loadClientBundle()
	const exports = registrations[0].factory(reactStub)
	const registered = []
	const captured = []
	const ctx = {
		slots: {
			inject: (slotName, register) => {
				registered.push(slotName)
				register()
			},
			register: (entry, component) => {
				captured.push({ entry, component })
				return entry
			},
		},
	}
	exports.apply(ctx, {})
	assert.deepEqual(registered, ["conversation.input.overlay"])
	assert.equal(captured.length, 1)
	assert.equal(captured[0].entry.id, "next-prompt-suggestion")
	assert.equal(captured[0].entry.name, "conversation.input.overlay")
	assert.equal(typeof captured[0].component, "function")
	const face = captured[0].entry.inject("session-1")
	assert.equal(face.suggestion.sessionId, "session-1")
	assert.equal(typeof face.suggestion.load, "function")
})

test("client apply skips registration when the plugin is disabled", () => {
	const { registrations } = loadClientBundle()
	const exports = registrations[0].factory(reactStub)
	let injectCalls = 0
	const ctx = {
		slots: {
			inject: () => {
				injectCalls += 1
			},
			register: () => undefined,
		},
	}
	exports.apply(ctx, { enabled: false })
	assert.equal(injectCalls, 0)
})

const mountProductionSuggestion = async ({ dom, parkedTimers, server, fetchCalls, onFetch }) => {
	const { sandbox, registrations } = createClientSandbox({
		document: dom.document,
		MutationObserver: dom.MutationObserver,
		URLSearchParams,
		setTimeout: (callback) => {
			parkedTimers.push(callback)
			return parkedTimers.length
		},
		fetch: async (url, init) => {
			fetchCalls.push(String(url))
			if (typeof onFetch === "function") return onFetch(String(url), init)
			return server.respond(String(url), init)
		},
	})
	Object.assign(sandbox.window, { innerWidth: 390, isSecureContext: true })
	runClientScript(vm.createContext(sandbox))
	const harness = createDynamicReactHarness(dom.document, dom.overlay)
	const exports = registrations[0].factory((specifier) => {
		if (specifier === "react") return harness.react
		throw new Error(`unexpected client dependency: ${specifier}`)
	})
	let component = null
	let entry = null
	const ctx = {
		slots: {
			inject: (_slotName, register) => register(),
			register: (registeredEntry, registeredComponent) => {
				entry = registeredEntry
				component = registeredComponent
				return registeredEntry
			},
		},
	}
	exports.apply(ctx, {})
	const suggestionFace = entry.inject("session-1").suggestion
	harness.mount(component, { suggestion: suggestionFace })
	return {
		harness,
		flushRetry: () => parkedTimers.shift()?.(),
		switchSession: (nextSessionId) => {
			harness.mount(component, { suggestion: entry.inject(nextSessionId).suggestion })
		},
	}
}

const settleAll = async () => {
	for (let index = 0; index < 6; index += 1) await settle()
}

test("a failed probe clears the suggestion; the forced refresh restores it without waiting", async () => {
	const dom = createComposerDom({ current: null, placeholder: true })
	// Park retry timers instead of firing them: the test drives the loop's
	// turns directly and must not leave real timers behind.
	const parkedTimers = []
	const fetchCalls = []
	let pendingReject = null
	// The server version stays constant across the outage: only the forced
	// (version-less) recovery request can restore the suggestion promptly.
	const server = {
		failHangingRequest() {
			pendingReject?.(new Error("network lost"))
		},
		respond(url) {
			const knownVersion = new URL(url, "http://localhost").searchParams.get("v")
			if (knownVersion !== null && Number(knownVersion) === 1) {
				// Long poll: hold until the test fails the connection.
				return new Promise((_resolve, reject) => {
					pendingReject = reject
				})
			}
			return {
				ok: true,
				status: 200,
				json: async () => ({ suggestion: { text: "run the tests" }, v: 1 }),
			}
		},
	}
	const { harness, flushRetry } = await mountProductionSuggestion({ dom, parkedTimers, server, fetchCalls })

	const ghost = () => dom.card.querySelector('[data-next-prompt-suggestion-ghost="true"]')
	await settleAll()
	dom.mutations()
	assert.notEqual(ghost(), null)
	assert.equal(ghost().textContent, "run the tests")
	assert.equal(fetchCalls.length, 2)
	assert.equal(new URL(fetchCalls[0], "http://localhost").searchParams.has("v"), false)
	assert.ok(fetchCalls[1].includes("v=1"))

	// The hanging probe fails; the previously shown suggestion must be
	// dropped instead of surviving the outage.
	server.failHangingRequest()
	await settleAll()
	assert.equal(ghost(), null)
	let event = tabEvent(dom)
	assert.equal(event.defaultPrevented, false)
	assert.equal(dom.execCalls.length, 0)

	// The forced (version-less) recovery request restores the unchanged
	// suggestion immediately instead of hanging on the known version.
	assert.equal(parkedTimers.length, 1)
	flushRetry()
	await settleAll()
	// The recovery request carries no version, and the loop immediately
	// re-opens the versioned long poll afterwards.
	assert.equal(fetchCalls.length, 4)
	assert.equal(new URL(fetchCalls[2], "http://localhost").searchParams.has("v"), false)
	assert.notEqual(ghost(), null)
	assert.equal(ghost().textContent, "run the tests")
	event = tabEvent(dom)
	assert.equal(event.defaultPrevented, true)
	assert.deepEqual(dom.execCalls, [{ command: "insertText", text: "run the tests" }])
	assert.ok(fetchCalls[3].includes("v=1"))

	harness.unmount()
})

test("after a host restart resets the version to zero, recovery never hangs on v=0", async () => {
	const dom = createComposerDom({ current: null, placeholder: true })
	const parkedTimers = []
	const fetchCalls = []
	let pendingReject = null
	let serverState = { text: "before restart" }
	let serverVersion = 5
	const server = {
		failHangingRequest() {
			pendingReject?.(new Error("network lost"))
		},
		restart() {
			serverState = { text: "fresh after restart" }
			serverVersion = 0
		},
		respond(url) {
			const knownVersion = new URL(url, "http://localhost").searchParams.get("v")
			if (knownVersion !== null && Number(knownVersion) === serverVersion) {
				return new Promise((_resolve, reject) => {
					pendingReject = reject
				})
			}
			return {
				ok: true,
				status: 200,
				json: async () => ({ suggestion: { text: serverState.text }, v: serverVersion }),
			}
		},
	}
	const { harness, flushRetry } = await mountProductionSuggestion({ dom, parkedTimers, server, fetchCalls })

	const ghost = () => dom.card.querySelector('[data-next-prompt-suggestion-ghost="true"]')
	await settleAll()
	assert.notEqual(ghost(), null)
	assert.ok(fetchCalls[1].includes("v=5"))

	server.failHangingRequest()
	await settleAll()
	assert.equal(ghost(), null)

	// A restarted host may expose exactly version 0; resetting the client's
	// version to 0 instead of forcing a full snapshot would hang here.
	server.restart()
	assert.equal(parkedTimers.length, 1)
	flushRetry()
	await settleAll()
	assert.equal(new URL(fetchCalls[2], "http://localhost").searchParams.has("v"), false)
	assert.notEqual(ghost(), null)
	assert.equal(ghost().textContent, "fresh after restart")
	assert.ok(fetchCalls[3].includes("v=0"))

	harness.unmount()
})

test("client classic script can reload twice in the same JavaScript global context", () => {
	const created = createClientSandbox()
	const context = vm.createContext(created.sandbox)
	runClientScript(context)
	runClientScript(context)
	assert.equal(created.registrations.length, 2)
	assert.equal(created.registrations[0].id, "dsh-next-prompt-suggestion")
	assert.equal(created.registrations[1].id, "dsh-next-prompt-suggestion")
	const exports = created.registrations[1].factory(reactStub)
	assert.equal(exports.name, "next-prompt-suggestion/client")
})

test("Tab in the focused editable inserts the visible suggestion", () => {
	const dom = createComposerDom({ current: { text: "run focused tests" } })
	mountSuggestion(dom)
	assert.ok(dom.card.querySelector("[data-next-prompt-suggestion-ghost]") !== null)

	const event = tabEvent(dom, dom.paragraph)
	assert.equal(event.defaultPrevented, true)
	assert.equal(event.propagationStopped, true)
	assert.deepEqual(dom.execCalls, [{ command: "insertText", text: "run focused tests" }])
	assert.equal(dom.editor.textContent, "run focused tests")
	assert.equal(dom.document.activeElement, dom.editor)
})

test("Tab from a composer toolbar control keeps normal navigation and does not insert", () => {
	const dom = createComposerDom({ current: { text: "must not insert" } })
	mountSuggestion(dom)
	dom.document.activeElement = dom.toolbar

	const event = tabEvent(dom, dom.toolbar)
	assert.equal(event.defaultPrevented, false)
	assert.equal(event.propagationStopped, false)
	assert.deepEqual(dom.execCalls, [])
	assert.equal(dom.document.activeElement, dom.toolbar)
	assert.equal(dom.editor.textContent, "")
})

test("Tab requires focus and event ownership in the actual editable composer", () => {
	const dom = createComposerDom({ current: { text: "must not insert" } })
	mountSuggestion(dom)
	dom.document.activeElement = dom.toolbar

	const event = tabEvent(dom, dom.editor)
	assert.equal(event.defaultPrevented, false)
	assert.deepEqual(dom.execCalls, [])
	assert.equal(dom.document.activeElement, dom.toolbar)
})

test("Tab rejects a nonempty draft even if a placeholder snapshot remains", () => {
	const dom = createComposerDom({ current: { text: "must not insert" }, draft: "already typed" })
	mountSuggestion(dom)

	const event = tabEvent(dom, dom.paragraph)
	assert.equal(event.defaultPrevented, false)
	assert.deepEqual(dom.execCalls, [])
	assert.equal(dom.editor.textContent, "already typed")
})

test("Tab rejects when the native placeholder or owned ghost suggestion is absent", async (t) => {
	await t.test("missing native placeholder", () => {
		const dom = createComposerDom({ current: { text: "must not insert" }, placeholder: false })
		mountSuggestion(dom)
		const event = tabEvent(dom, dom.paragraph)
		assert.equal(event.defaultPrevented, false)
		assert.deepEqual(dom.execCalls, [])
	})

	await t.test("detached ghost", () => {
		const dom = createComposerDom({ current: { text: "must not insert" } })
		mountSuggestion(dom)
		const ghost = dom.card.querySelector("[data-next-prompt-suggestion-ghost]")
		assert.ok(ghost !== null)
		ghost.remove()
		const event = tabEvent(dom, dom.paragraph)
		assert.equal(event.defaultPrevented, false)
		assert.deepEqual(dom.execCalls, [])
	})
})

test("Tab preserves an open composer menu", () => {
	const dom = createComposerDom({ current: { text: "must not insert" } })
	mountSuggestion(dom)
	const listbox = dom.document.createElement("div")
	listbox.setAttribute("role", "listbox")
	dom.card.append(listbox)

	const event = tabEvent(dom, dom.editor)
	assert.equal(event.defaultPrevented, false)
	assert.deepEqual(dom.execCalls, [])
})

test("Tab ignores modifier and composition variants", async (t) => {
	const variants = [
		{ name: "shift", value: { shiftKey: true } },
		{ name: "alt", value: { altKey: true } },
		{ name: "control", value: { ctrlKey: true } },
		{ name: "meta", value: { metaKey: true } },
		{ name: "composition", value: { isComposing: true } },
	]
	for (const variant of variants) {
		await t.test(variant.name, () => {
			const dom = createComposerDom({ current: { text: "must not insert" } })
			mountSuggestion(dom)
			const event = tabEvent(dom, dom.editor, variant.value)
			assert.equal(event.defaultPrevented, false)
			assert.deepEqual(dom.execCalls, [])
		})
	}
})

test("clearing the draft restores placeholder visibility and Tab acceptance", () => {
	const dom = createComposerDom({ current: { text: "restored suggestion" }, draft: "temporary", placeholder: false })
	mountSuggestion(dom)
	assert.equal(dom.card.querySelector("[data-next-prompt-suggestion-ghost]"), null)

	dom.editor.textContent = ""
	const nativePlaceholder = dom.document.createElement("div")
	nativePlaceholder.setAttribute("data-composer-placeholder", "")
	dom.scrollArea.append(nativePlaceholder)
	dom.mutations()

	assert.ok(dom.card.querySelector("[data-next-prompt-suggestion-ghost]") !== null)
	const event = tabEvent(dom, dom.paragraph)
	assert.equal(event.defaultPrevented, true)
	assert.deepEqual(dom.execCalls, [{ command: "insertText", text: "restored suggestion" }])
	assert.equal(dom.editor.textContent, "restored suggestion")
})

test("touch swipe right inserts the suggestion via inputActions without focusing the editor", () => {
	const dom = createComposerDom({ current: { text: "swipe to accept" } })
	dom.document.activeElement = null
	const inserted = []
	const inputActions = {
		captureInsertion: () => ({ start: 0, end: 0, draftRev: 7 }),
		insertText: (text, span) => {
			inserted.push({ text, span })
			dom.editor.textContent = text
			return true
		},
	}
	mountSuggestion(dom, { inputActions })

	const { start, move, end } = performSwipe(dom, { startX: 100, startY: 500, endX: 180, endY: 506 })
	assert.equal(start.defaultPrevented, false)
	assert.equal(move.defaultPrevented, true)
	assert.equal(end.defaultPrevented, true)
	assert.equal(end.propagationStopped, true)
	assert.deepEqual(inserted, [{ text: "swipe to accept", span: { start: 0, end: 0, draftRev: 7 } }])
	assert.equal(dom.editor.textContent, "swipe to accept")
	assert.equal(dom.editor.focusCalls, 0)
	assert.equal(dom.document.activeElement, null)
})

test("touch swipe right falls back to a synthetic paste event without focusing when inputActions is absent", () => {
	const dom = createComposerDom({ current: { text: "paste fallback" } })
	dom.document.activeElement = null
	const pasted = []
	dom.editor.onDispatchEvent = (event) => {
		if (event.type !== "paste") return
		pasted.push(event.clipboardData.getData("text/plain"))
		dom.editor.textContent = event.clipboardData.getData("text/plain")
		event.preventDefault()
	}
	mountSuggestion(dom)

	const { end } = performSwipe(dom, { startX: 100, startY: 500, endX: 170, endY: 502 })
	assert.equal(end.defaultPrevented, true)
	assert.deepEqual(pasted, ["paste fallback"])
	assert.equal(dom.editor.focusCalls, 0)
	assert.equal(dom.document.activeElement, null)
})

test("touch swipe left copies the suggestion and briefly replaces the ghost text with copied feedback", async () => {
	const dom = createComposerDom({ current: { text: "copy me next" }, lang: "zh-CN" })
	dom.document.activeElement = null
	const copied = []
	const parkedTimers = []
	mountSuggestion(dom, {
		environment: {
			navigator: {
				clipboard: {
					writeText: async (value) => {
						copied.push(value)
					},
				},
			},
			setTimeout: (callback) => {
				parkedTimers.push(callback)
				return parkedTimers.length
			},
		},
	})
	const ghost = () => dom.card.querySelector('[data-next-prompt-suggestion-ghost="true"]')
	assert.equal(ghost().textContent, "copy me next")

	const { start, end } = performSwipe(dom, { startX: 220, startY: 500, endX: 140, endY: 504 })
	await settle()
	assert.equal(start.defaultPrevented, false)
	assert.equal(end.defaultPrevented, true)
	assert.deepEqual(copied, ["copy me next"])
	assert.equal(ghost().textContent, "已复制")
	assert.equal(dom.editor.focusCalls, 0)
	assert.equal(dom.document.activeElement, null)
	assert.equal(parkedTimers.length, 1)

	parkedTimers.shift()()
	assert.equal(ghost().textContent, "copy me next")
})

test("touch swipe left falls back to readonly off-screen textarea copy on non-secure LAN HTTP", async () => {
	const dom = createComposerDom({ current: { text: "lan copy text" }, lang: "en-US" })
	dom.document.activeElement = null
	const parkedTimers = []
	mountSuggestion(dom, {
		windowOverrides: { isSecureContext: false },
		environment: {
			setTimeout: (callback) => {
				parkedTimers.push(callback)
				return parkedTimers.length
			},
		},
	})
	const ghost = () => dom.card.querySelector('[data-next-prompt-suggestion-ghost="true"]')

	const { end } = performSwipe(dom, { startX: 220, startY: 500, endX: 150, endY: 500 })
	await settle()
	assert.equal(end.defaultPrevented, true)
	assert.deepEqual(dom.execCalls, [{ command: "copy", text: "lan copy text" }])
	assert.equal(dom.lastCreatedTextarea.getAttribute("readonly"), "")
	assert.equal(dom.lastCreatedTextarea.getAttribute("inputmode"), "none")
	assert.equal(ghost().textContent, "Copied")
	assert.equal(dom.editor.focusCalls, 0)
})

test("touch gestures ignore vertical scroll, short moves, edge swipes, toolbar touches, and leave tap/long-press untouched", async () => {
	const dom = createComposerDom({ current: { text: "keep safe" } })
	dom.document.activeElement = null
	const inserted = []
	const copied = []
	const inputActions = {
		captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
		insertText: (text) => {
			inserted.push(text)
			return true
		},
	}
	mountSuggestion(dom, {
		inputActions,
		environment: {
			navigator: { clipboard: { writeText: async (value) => copied.push(value) } },
		},
	})

	// Vertical scroll
	let result = performSwipe(dom, { startX: 150, startY: 500, endX: 165, endY: 420 })
	assert.equal(result.end.defaultPrevented, false)
	// Short horizontal drag (< 48px)
	result = performSwipe(dom, { startX: 150, startY: 500, endX: 185, endY: 500 })
	assert.equal(result.end.defaultPrevented, false)
	// Screen left-edge swipe (reserved for OS back navigation)
	result = performSwipe(dom, { startX: 10, startY: 500, endX: 120, endY: 500 })
	assert.equal(result.end.defaultPrevented, false)
	// Screen right-edge swipe
	result = performSwipe(dom, { startX: 380, startY: 500, endX: 260, endY: 500 })
	assert.equal(result.end.defaultPrevented, false)
	// Swipe starting on toolbar button
	result = performSwipe(dom, { target: dom.toolbar, startX: 120, startY: 540, endX: 220, endY: 540 })
	assert.equal(result.end.defaultPrevented, false)
	// Tap / stationary long-press (leaves native OS focus / paste menu untouched)
	const tapStart = makeTouchEvent(dom.paragraph, [{ identifier: 2, clientX: 150, clientY: 500 }])
	const tapEnd = makeTouchEvent(dom.paragraph, [], [{ identifier: 2, clientX: 151, clientY: 500 }])
	dom.document.dispatch("touchstart", tapStart)
	dom.document.dispatch("touchend", tapEnd)
	assert.equal(tapStart.defaultPrevented, false)
	assert.equal(tapEnd.defaultPrevented, false)

	await settle()
	assert.deepEqual(inserted, [])
	assert.deepEqual(copied, [])
})

test("touch swipe right on an empty eligible session triggers on-demand generation without focusing and shows status in place", async () => {
	const dom = createComposerDom({ current: null, placeholder: true, lang: "zh-CN" })
	dom.document.activeElement = null
	const parkedTimers = []
	const fetchCalls = []
	const postCalls = []
	let resolveHanging = null
	let state = { suggestion: null, v: 1, tracked: false, canGenerate: true, generating: false }
	const server = {
		respond(url, init) {
			if (init?.method === "POST") {
				postCalls.push(url)
				return { ok: true, status: 202, json: async () => ({ status: "started" }) }
			}
			const known = new URL(url, "http://localhost").searchParams.get("v")
			if (known !== null && Number(known) === state.v) {
				return new Promise((resolve) => {
					resolveHanging = resolve
				})
			}
			const snapshot = state
			return { ok: true, status: 200, json: async () => snapshot }
		},
		push(next) {
			state = next
			const pending = resolveHanging
			resolveHanging = null
			pending?.({ ok: true, status: 200, json: async () => state })
		},
	}
	const { harness } = await mountProductionSuggestion({ dom, parkedTimers, server, fetchCalls })
	const ghost = () => dom.card.querySelector('[data-next-prompt-suggestion-ghost="true"]')
	await settleAll()
	assert.equal(ghost(), null)

	// Left swipe when there is no suggestion must do nothing.
	const left = performSwipe(dom, { startX: 220, startY: 500, endX: 120, endY: 500 })
	assert.equal(left.end.defaultPrevented, false)
	assert.equal(postCalls.length, 0)

	// Right swipe triggers POST without focusing the editor and shows generating feedback.
	const right = performSwipe(dom, { startX: 100, startY: 500, endX: 180, endY: 502 })
	assert.equal(right.end.defaultPrevented, true)
	assert.equal(dom.editor.focusCalls, 0)
	assert.equal(dom.document.activeElement, null)
	assert.equal(postCalls.length, 1)
	assert.equal(ghost().textContent, "正在生成建议…")

	// When the host emits the suggestion, the ghost updates to the live suggestion.
	server.push({
		suggestion: { text: "run integration tests" },
		v: 2,
		tracked: true,
		canGenerate: false,
		generating: false,
	})
	await settleAll()
	assert.equal(ghost().textContent, "run integration tests")
	harness.unmount()
})

test("touch swipe right manual trigger flashes empty feedback when generation returns no suggestion and ignores ineligible sessions", async () => {
	const dom = createComposerDom({ current: null, placeholder: true, lang: "zh-CN" })
	dom.document.activeElement = null
	const parkedTimers = []
	const fetchCalls = []
	let resolveHanging = null
	let state = { suggestion: null, v: 1, tracked: false, canGenerate: true, generating: false }
	const server = {
		respond(url, init) {
			if (init?.method === "POST") {
				return { ok: true, status: 202, json: async () => ({ status: "started" }) }
			}
			const known = new URL(url, "http://localhost").searchParams.get("v")
			if (known !== null && Number(known) === state.v) {
				return new Promise((resolve) => {
					resolveHanging = resolve
				})
			}
			const snapshot = state
			return { ok: true, status: 200, json: async () => snapshot }
		},
		push(next) {
			state = next
			const pending = resolveHanging
			resolveHanging = null
			pending?.({ ok: true, status: 200, json: async () => state })
		},
	}
	const { harness } = await mountProductionSuggestion({ dom, parkedTimers, server, fetchCalls })
	const ghost = () => dom.card.querySelector('[data-next-prompt-suggestion-ghost="true"]')
	await settleAll()

	performSwipe(dom, { startX: 100, startY: 500, endX: 180, endY: 500 })
	await settleAll()
	assert.equal(ghost().textContent, "正在生成建议…")

	// Generation finishes empty -> flashes "暂无建议", then restores native placeholder.
	server.push({ suggestion: null, v: 2, tracked: true, canGenerate: false, generating: false })
	await settleAll()
	assert.equal(ghost().textContent, "暂无建议")
	parkedTimers.shift()()
	assert.equal(ghost(), null)

	// Now that canGenerate is false, another right swipe does nothing.
	const ignored = performSwipe(dom, { startX: 100, startY: 500, endX: 180, endY: 500 })
	assert.equal(ignored.end.defaultPrevented, false)
	harness.unmount()
})

test("touch swipe right treats inputActions.insertText() === false as authoritative without calling setDraft or paste", () => {
	const dom = createComposerDom({ current: { text: "respect refusal" } })
	dom.document.activeElement = null
	let setDraftCalls = 0
	let pasteCalls = 0
	dom.editor.onDispatchEvent = (event) => {
		if (event.type === "paste") pasteCalls += 1
	}
	const inputActions = {
		captureInsertion: () => ({ start: 0, end: 0, draftRev: 9 }),
		insertText: () => false,
		setDraft: () => {
			setDraftCalls += 1
		},
	}
	mountSuggestion(dom, { inputActions })

	const { end } = performSwipe(dom, { startX: 100, startY: 500, endX: 180, endY: 500 })
	assert.equal(end.defaultPrevented, false)
	assert.equal(setDraftCalls, 0)
	assert.equal(pasteCalls, 0)
	assert.equal(dom.editor.textContent, "")
})

test("delayed POST already_present response cannot resurrect a suggestion cleared by a newer GET", async () => {
	const dom = createComposerDom({ current: null, placeholder: true, lang: "en-US" })
	dom.document.activeElement = null
	const parkedTimers = []
	const fetchCalls = []
	let resolveHanging = null
	let resolvePost = null
	let state = { suggestion: null, v: 1, tracked: false, canGenerate: true, generating: false }
	const server = {
		respond(url, init) {
			if (init?.method === "POST") {
				return new Promise((resolve) => {
					resolvePost = resolve
				})
			}
			const known = new URL(url, "http://localhost").searchParams.get("v")
			if (known !== null && Number(known) === state.v) {
				return new Promise((resolve) => {
					resolveHanging = resolve
				})
			}
			const snapshot = state
			return { ok: true, status: 200, json: async () => snapshot }
		},
		push(next) {
			state = next
			const pending = resolveHanging
			resolveHanging = null
			pending?.({ ok: true, status: 200, json: async () => state })
		},
	}
	const { harness } = await mountProductionSuggestion({ dom, parkedTimers, server, fetchCalls })
	const ghost = () => dom.card.querySelector('[data-next-prompt-suggestion-ghost="true"]')
	await settleAll()

	// Trigger POST, then deliver a newer GET clearing the state at v=3 BEFORE POST resolves with stale v=2.
	performSwipe(dom, { startX: 100, startY: 500, endX: 180, endY: 500 })
	await settleAll()
	server.push({ suggestion: null, v: 3, tracked: true, canGenerate: false, generating: false })
	await settleAll()
	while (parkedTimers.length > 0) parkedTimers.shift()()
	assert.equal(ghost(), null)

	resolvePost?.({
		ok: true,
		status: 200,
		json: async () => ({ status: "already_present", suggestion: { text: "stale ghost" }, v: 2 }),
	})
	await settleAll()
	assert.equal(ghost(), null)
	harness.unmount()
})

test("legacy textarea copy restores focus to a previously focused control when selection moves focus", async () => {
	const dom = createComposerDom({ current: { text: "copy restore" }, lang: "en-US" })
	const previousControl = {
		focusCalls: 0,
		focus() {
			this.focusCalls += 1
			dom.document.activeElement = this
		},
	}
	dom.document.activeElement = previousControl
	const originalCreate = dom.document.createElement.bind(dom.document)
	dom.document.createElement = (tag) => {
		const node = originalCreate(tag)
		if (tag === "textarea") {
			node.select = () => {
				dom.document.activeElement = node
			}
		}
		return node
	}
	mountSuggestion(dom, {
		windowOverrides: { isSecureContext: false },
		environment: { setTimeout: () => 1 },
	})

	performSwipe(dom, { startX: 220, startY: 500, endX: 140, endY: 500 })
	await settle()
	assert.equal(previousControl.focusCalls, 1)
	assert.equal(dom.document.activeElement, previousControl)
})

test("Tab in focused empty eligible editor triggers on-demand generation and can then accept it", async () => {
	const dom = createComposerDom({ current: null, placeholder: true, lang: "zh-CN" })
	const parkedTimers = []
	const fetchCalls = []
	const postCalls = []
	let resolveHanging = null
	let state = { suggestion: null, v: 1, tracked: false, canGenerate: true, generating: false }
	const server = {
		respond(url, init) {
			if (init?.method === "POST") {
				postCalls.push(url)
				return { ok: true, status: 202, json: async () => ({ status: "started" }) }
			}
			const known = new URL(url, "http://localhost").searchParams.get("v")
			if (known !== null && Number(known) === state.v) {
				return new Promise((resolve) => {
					resolveHanging = resolve
				})
			}
			const snapshot = state
			return { ok: true, status: 200, json: async () => snapshot }
		},
		push(next) {
			state = next
			const pending = resolveHanging
			resolveHanging = null
			pending?.({ ok: true, status: 200, json: async () => state })
		},
	}
	const { harness } = await mountProductionSuggestion({ dom, parkedTimers, server, fetchCalls })
	const ghost = () => dom.card.querySelector('[data-next-prompt-suggestion-ghost="true"]')
	await settleAll()
	assert.equal(ghost(), null)

	// Guard checks: toolbar focus, modifier, open menu, and non-empty draft must keep normal Tab.
	dom.document.activeElement = dom.toolbar
	assert.equal(tabEvent(dom, dom.toolbar).defaultPrevented, false)
	dom.document.activeElement = dom.editor
	assert.equal(tabEvent(dom, dom.paragraph, { shiftKey: true }).defaultPrevented, false)
	const listbox = dom.document.createElement("div")
	listbox.setAttribute("role", "listbox")
	dom.card.append(listbox)
	assert.equal(tabEvent(dom, dom.paragraph).defaultPrevented, false)
	listbox.remove()
	dom.editor.textContent = "typed"
	assert.equal(tabEvent(dom, dom.paragraph).defaultPrevented, false)
	dom.editor.textContent = ""
	assert.equal(postCalls.length, 0)

	// Valid Tab on focused empty eligible editor triggers generation and intercepts focus move.
	const triggerTab = tabEvent(dom, dom.paragraph)
	assert.equal(triggerTab.defaultPrevented, true)
	assert.equal(triggerTab.propagationStopped, true)
	assert.equal(postCalls.length, 1)
	assert.equal(ghost().textContent, "正在生成建议…")

	// Second Tab while already generating does not fire a duplicate POST.
	assert.equal(tabEvent(dom, dom.paragraph).defaultPrevented, false)
	assert.equal(postCalls.length, 1)

	// Host emits suggestion -> ghost updates -> next Tab accepts into draft.
	server.push({
		suggestion: { text: "add unit tests" },
		v: 2,
		tracked: true,
		canGenerate: false,
		generating: false,
	})
	await settleAll()
	assert.equal(ghost().textContent, "add unit tests")

	const acceptTab = tabEvent(dom, dom.paragraph)
	assert.equal(acceptTab.defaultPrevented, true)
	assert.equal(acceptTab.propagationStopped, true)
	assert.deepEqual(dom.execCalls, [{ command: "insertText", text: "add unit tests" }])
	assert.equal(dom.editor.textContent, "add unit tests")
	harness.unmount()
})

test("Tab preserves normal navigation when session is ineligible and flashes empty feedback on empty generation", async () => {
	const dom = createComposerDom({ current: null, placeholder: true, lang: "en-US" })
	const parkedTimers = []
	const fetchCalls = []
	const postCalls = []
	let resolveHanging = null
	let state = { suggestion: null, v: 1, tracked: false, canGenerate: true, generating: false }
	const server = {
		respond(url, init) {
			if (init?.method === "POST") {
				postCalls.push(url)
				return { ok: true, status: 202, json: async () => ({ status: "started" }) }
			}
			const known = new URL(url, "http://localhost").searchParams.get("v")
			if (known !== null && Number(known) === state.v) {
				return new Promise((resolve) => {
					resolveHanging = resolve
				})
			}
			const snapshot = state
			return { ok: true, status: 200, json: async () => snapshot }
		},
		push(next) {
			state = next
			const pending = resolveHanging
			resolveHanging = null
			pending?.({ ok: true, status: 200, json: async () => state })
		},
	}
	const { harness } = await mountProductionSuggestion({ dom, parkedTimers, server, fetchCalls })
	const ghost = () => dom.card.querySelector('[data-next-prompt-suggestion-ghost="true"]')
	await settleAll()

	const triggerTab = tabEvent(dom, dom.paragraph)
	assert.equal(triggerTab.defaultPrevented, true)
	assert.equal(postCalls.length, 1)
	assert.equal(ghost().textContent, "Generating suggestion…")

	// Empty completion flashes "No suggestion", then clears and leaves Tab as normal navigation.
	server.push({ suggestion: null, v: 2, tracked: true, canGenerate: false, generating: false })
	await settleAll()
	assert.equal(ghost().textContent, "No suggestion")
	parkedTimers.shift()()
	assert.equal(ghost(), null)

	const normalTab = tabEvent(dom, dom.paragraph)
	assert.equal(normalTab.defaultPrevented, false)
	assert.equal(postCalls.length, 1)
	harness.unmount()
})

test("switching from a v=1 suggestion session to a v=1 eligible session fetches without hanging and lets Tab trigger immediately", async () => {
	const dom = createComposerDom({ current: null, placeholder: true, lang: "zh-CN" })
	const parkedTimers = []
	const fetchCalls = []
	const postCalls = []
	const states = new Map([
		["session-1", { suggestion: { text: "from session A" }, v: 1, tracked: false, canGenerate: false, generating: false }],
		["session-2", { suggestion: null, v: 1, tracked: false, canGenerate: true, generating: false }],
	])
	const server = {
		respond(url, init) {
			const parsed = new URL(url, "http://localhost")
			const sessionId = parsed.searchParams.get("session")
			if (init?.method === "POST") {
				postCalls.push(sessionId)
				return { ok: true, status: 202, json: async () => ({ status: "started" }) }
			}
			const state = states.get(sessionId)
			const known = parsed.searchParams.get("v")
			if (known !== null && Number(known) === state.v) {
				// Simulate the host hanging when known version matches state.v.
				return new Promise(() => {})
			}
			return { ok: true, status: 200, json: async () => state }
		},
	}
	const { harness, switchSession } = await mountProductionSuggestion({ dom, parkedTimers, server, fetchCalls })
	const ghost = () => dom.card.querySelector('[data-next-prompt-suggestion-ghost="true"]')
	await settleAll()
	assert.equal(ghost().textContent, "from session A")

	// Switch to session-2 (also v=1, no suggestion, canGenerate=true).
	switchSession("session-2")
	await settleAll()
	// Session A's suggestion must be cleared and session-2's initial GET must omit v= so it does not hang.
	assert.equal(ghost(), null)
	const session2Gets = fetchCalls.filter((url) => url.includes("session=session-2"))
	assert.ok(session2Gets.length >= 1)
	assert.equal(new URL(session2Gets[0], "http://localhost").searchParams.has("v"), false)

	// Pressing Tab immediately triggers manual generation on session-2.
	const tab = tabEvent(dom, dom.paragraph)
	assert.equal(tab.defaultPrevented, true)
	assert.deepEqual(postCalls, ["session-2"])
	assert.equal(ghost().textContent, "正在生成建议…")
	harness.unmount()
})

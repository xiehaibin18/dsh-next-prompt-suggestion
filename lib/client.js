/**
 * Next-prompt suggestion, browser half.
 *
 * One `conversation.input.overlay` entry per Session: polls the host half's
 * exact route and, while a live suggestion exists, takes over the composer's
 * placeholder - the Mentat shape. A ghost text node with the native
 * placeholder's own class name replaces `[data-composer-placeholder]` while
 * the suggestion lives; because React mounts that native node only for an
 * empty draft, placeholder semantics give the show/hide behavior for free:
 * typing swaps the native node out (the ghost follows), clearing brings it
 * back, and a new turn drops the suggestion server-side. Tab in the focused
 * editable, while this component's suggestion is showing, fills the empty
 * draft through the editor's own input path.
 *
 * Format note: plugin client resources execute as classic scripts through
 * the lazy CommonJS module table. The file must register a closure factory
 * via `window.__ModuleLoader__.load({ id, factory })`; the factory receives
 * the module-table `require` (platform modules only - react lives there) and
 * returns the Cordis plugin exports. First-party packages get this shape
 * from the shared tsdown client preset; this plugin ships the factory
 * hand-written because it has no build step.
 * @module dsh-next-prompt-suggestion/client
 */

;(() => {
	const PLUGIN_ID = "dsh-next-prompt-suggestion"

	const DEFAULT_ROUTE_PATH = "/api/plugins/next-prompt-suggestion"
	const RETRY_DELAY_MS = 1500
	const SWIPE_MIN_DISTANCE_PX = 48
	const SWIPE_LOCK_DISTANCE_PX = 10
	const SWIPE_DIRECTION_RATIO = 1.5
	const SWIPE_EDGE_GUARD_PX = 24
	const SWIPE_MAX_DURATION_MS = 1000
	const SWIPE_MAX_OFFSET_PX = 36
	const COPY_FEEDBACK_MS = 1200

	const GHOST_ATTRIBUTE = "data-next-prompt-suggestion-ghost"

	/**
	 * Fetch the suggestion state, hanging until it differs from the known
	 * version: the host holds the request open and resolves it the moment the
	 * suggestion appears, is invalidated, or its hang cap elapses.
	 *
	 * Omitting `version` forces a full snapshot: after a failed probe the
	 * client must not re-send a possibly stale version, or the route would
	 * hang on an unchanged version and hide a valid suggestion.
	 *
	 * @returns {suggestion, v} - the live suggestion (or null) and the state
	 *   version to present on the next call.
	 */
	const fetchSuggestionState = async (routePath, sessionId, version, signal) => {
		const params = new URLSearchParams({ session: sessionId })
		if (typeof version === "number" && Number.isFinite(version)) params.set("v", String(version))
		const response = await fetch(`${routePath}?${params.toString()}`, { signal })
		if (!response.ok) throw new Error(`suggestion route HTTP ${String(response.status)}`)
		const payload = await response.json()
		if (payload === null || typeof payload !== "object") throw new Error("suggestion route malformed payload")
		const suggestion = payload.suggestion
		const normalized =
			suggestion !== null &&
			suggestion !== undefined &&
			typeof suggestion.text === "string" &&
			suggestion.text.length > 0
				? suggestion
				: null
		return {
			suggestion: normalized,
			v: typeof payload.v === "number" && Number.isFinite(payload.v) ? payload.v : version,
			canGenerate: payload.canGenerate === true,
			generating: payload.generating === true,
			backoffMs:
				typeof payload.backoffMs === "number" && Number.isFinite(payload.backoffMs) && payload.backoffMs > 0
					? payload.backoffMs
					: 0,
		}
	}

	/**
	 * Ask the host to actively generate a suggestion for an eligible session
	 * that currently has none.
	 */
	const triggerSuggestionGeneration = async (routePath, sessionId, signal) => {
		const params = new URLSearchParams({ session: sessionId })
		const response = await fetch(`${routePath}?${params.toString()}`, { method: "POST", signal })
		if (!response.ok) return { started: false, status: response.status, payload: null }
		const payload = await response.json().catch(() => null)
		return { started: true, status: response.status, payload }
	}

	window.__ModuleLoader__.load({
		id: PLUGIN_ID,
		factory: (require) => {
			const { createElement, useEffect, useRef, useState } = require("react")

			const cardOf = (element) => element.closest("[data-composer-card]")

			const composerEditorOf = (card) => card.querySelector('[data-composer-input][contenteditable="true"]')

			const composerTouchAreaOf = (card) => card.querySelector("[data-input-scroll]") ?? composerEditorOf(card)

			const editorTextOf = (editor) => {
				if (editor === null || editor === undefined) return ""
				return typeof editor.textContent === "string" ? editor.textContent : ""
			}

			const isElementInside = (container, target) => {
				if (container === null || container === undefined || target === null || target === undefined) return false
				return target === container || (typeof container.contains === "function" && container.contains(target) === true)
			}

			const canMutateEmptyDraft = (card) => {
				// Never steal input from an open trigger menu (its listbox lives
				// in the same overlay anchor and owns navigation while visible).
				if (card.querySelector('[role="listbox"]') !== null) return null
				const editor = composerEditorOf(card)
				if (editor === null || editor === undefined) return null
				if (editorTextOf(editor).replace(/[\u200B\uFEFF]/gu, "").trim().length > 0) return null
				return editor
			}

			/**
			 * Insert text into this composer's draft while the editor is already
			 * focused (desktop Tab path). `execCommand("insertText")` enters
			 * through Lexical's own beforeinput path, keeping revisions and undo
			 * history correct. Only an untouched (empty) draft qualifies.
			 */
			const insertIntoDraft = (card, text) => {
				if (canMutateEmptyDraft(card) === null) return false
				try {
					return document.execCommand("insertText", false, text)
				} catch {
					return false
				}
			}

			/**
			 * Insert text into the empty draft without focusing the editor or
			 * opening the mobile soft keyboard (touch swipe-right path).
			 *
			 * Uses DSH's session-scoped `inputActions` face when provided
			 * (`captureInsertion` + `insertText` preserves undo history and
			 * respects busy/locked phases without touching DOM focus); falls
			 * back to a synthetic paste event for Lexical's PASTE_COMMAND when
			 * `inputActions` is absent.
			 */
			const insertIntoDraftWithoutFocus = (card, text, inputActions) => {
				const editor = canMutateEmptyDraft(card)
				if (editor === null) return false
				if (inputActions !== null && inputActions !== undefined && typeof inputActions === "object") {
					if (typeof inputActions.captureInsertion === "function" && typeof inputActions.insertText === "function") {
						try {
							const span = inputActions.captureInsertion()
							// Guarded insertion is authoritative: `false` signals a
							// frozen/disposed composer or stale revision and must not
							// be overridden by `setDraft` or synthetic paste.
							return inputActions.insertText(text, span) === true
						} catch {
							return false
						}
					}
					if (typeof inputActions.setDraft === "function") {
						try {
							inputActions.setDraft(text)
							return true
						} catch {
							return false
						}
					}
				}
				if (typeof editor.dispatchEvent === "function") {
					try {
						const clipboardData = {
							items: [],
							getData: (type) => (type === "text/plain" ? text : ""),
						}
						const pasteEvent =
							typeof Event === "function"
								? new Event("paste", { bubbles: true, cancelable: true })
								: {
										type: "paste",
										defaultPrevented: false,
										preventDefault() {
											this.defaultPrevented = true
										},
									}
						Object.defineProperty(pasteEvent, "clipboardData", { value: clipboardData, configurable: true })
						editor.dispatchEvent(pasteEvent)
						return pasteEvent.defaultPrevented === true
					} catch {
						return false
					}
				}
				return false
			}

			const copyWithLegacyTextarea = (text) => {
				if (typeof document.createElement !== "function" || typeof document.execCommand !== "function") return false
				const container = document.body ?? document.documentElement
				if (container === null || container === undefined || typeof container.appendChild !== "function") return false
				const textarea = document.createElement("textarea")
				textarea.value = text
				textarea.setAttribute("readonly", "")
				textarea.setAttribute("aria-hidden", "true")
				textarea.setAttribute("inputmode", "none")
				textarea.style.position = "fixed"
				textarea.style.left = "-9999px"
				textarea.style.top = "0"
				textarea.style.opacity = "0"
				textarea.style.pointerEvents = "none"
				textarea.style.fontSize = "16px"
				const previousFocus = document.activeElement
				container.appendChild(textarea)
				try {
					if (typeof textarea.select === "function") textarea.select()
					if (typeof textarea.setSelectionRange === "function") textarea.setSelectionRange(0, text.length)
					return document.execCommand("copy") === true
				} catch {
					return false
				} finally {
					textarea.remove()
					if (document.activeElement === textarea && typeof textarea.blur === "function") {
						textarea.blur()
					}
					if (
						previousFocus !== null &&
						previousFocus !== undefined &&
						previousFocus !== textarea &&
						previousFocus !== document.body &&
						previousFocus !== document.documentElement &&
						document.activeElement !== previousFocus &&
						typeof previousFocus.focus === "function"
					) {
						try {
							previousFocus.focus({ preventScroll: true })
						} catch {
							try {
								previousFocus.focus()
							} catch {
								// Ignore focus restoration errors on detached elements.
							}
						}
					}
				}
			}

			/**
			 * Copy suggestion text from a synchronous touch gesture. Prefers the
			 * async Clipboard API when available in secure contexts, and falls
			 * back to a readonly off-screen textarea for LAN HTTP or restricted
			 * mobile WebViews without opening the soft keyboard.
			 */
			const copySuggestionText = async (text) => {
				const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined
				const secure = typeof window === "undefined" || window.isSecureContext !== false
				if (secure && clipboard !== undefined && typeof clipboard.writeText === "function") {
					try {
						await clipboard.writeText(text)
						return true
					} catch {
						// Fall back to legacy copy below.
					}
				}
				return copyWithLegacyTextarea(text)
			}

			const isEnglishUi = () => {
				const lang = typeof document !== "undefined" ? document.documentElement?.lang : undefined
				return typeof lang === "string" && /^en\b/iu.test(lang)
			}

			const copiedFeedbackLabel = () => (isEnglishUi() ? "Copied" : "已复制")

			const generatingFeedbackLabel = () => (isEnglishUi() ? "Generating suggestion…" : "正在生成建议…")

			const noSuggestionFeedbackLabel = () => (isEnglishUi() ? "No suggestion" : "暂无建议")

			const clampOffset = (value) => Math.max(-SWIPE_MAX_OFFSET_PX, Math.min(SWIPE_MAX_OFFSET_PX, value))

			const findTouchById = (touchList, identifier) => {
				if (touchList === null || touchList === undefined || typeof touchList.length !== "number") return null
				for (let index = 0; index < touchList.length; index += 1) {
					if (touchList[index]?.identifier === identifier) return touchList[index]
				}
				return null
			}

			/**
			 * Mirror the native placeholder with the suggestion text while a
			 * suggestion is live. The native `[data-composer-placeholder]` node
			 * is React-mounted exactly while the draft is empty; the ghost
			 * adopts its class name (identical styling for free) and the native
			 * node is hidden via visibility. A MutationObserver on the composer
			 * card re-applies on every placeholder (re)mount - typing unmounts
			 * it, clearing remounts it - so the ghost's presence tracks the
			 * native placeholder's presence without any local draft state.
			 */
			const createPlaceholderTakeover = (card) => {
				const state = {
					ghost: null,
					native: null,
					observer: null,
					text: null,
					statusText: null,
					flashText: null,
					flashTimer: null,
					offsetPx: 0,
					applying: false,
				}

				const clearFlashTimer = () => {
					if (state.flashTimer !== null) {
						clearTimeout(state.flashTimer)
						state.flashTimer = null
					}
				}

				const displayedText = () =>
					state.flashText !== null ? state.flashText : state.text !== null ? state.text : state.statusText

				const releaseNative = () => {
					if (state.native !== null) {
						state.native.style.visibility = ""
						state.native = null
					}
				}

				const removeGhost = () => {
					if (state.ghost !== null) {
						state.ghost.remove()
						state.ghost = null
					}
				}

				const applyOffset = () => {
					if (state.ghost === null) return
					state.ghost.style.transform = state.offsetPx === 0 ? "" : `translateX(${String(state.offsetPx)}px)`
				}

				const apply = () => {
					if (state.applying) return
					state.applying = true
					try {
						const native = card.querySelector("[data-composer-placeholder]")
						const shown = displayedText()
						if (native === null || shown === null) {
							removeGhost()
							releaseNative()
							return
						}
						if (state.native !== native) releaseNative()
						state.native = native
						native.style.visibility = "hidden"
						if (state.ghost === null || state.ghost.parentNode !== native.parentNode) {
							removeGhost()
							const parent = native.parentNode
							if (parent === null) return
							const ghost = document.createElement("div")
							ghost.className = native.className
							ghost.setAttribute("aria-hidden", "true")
							ghost.setAttribute(GHOST_ATTRIBUTE, "true")
							ghost.style.pointerEvents = "none"
							parent.insertBefore(ghost, native.nextSibling)
							state.ghost = ghost
						}
						if (state.ghost.textContent !== shown) state.ghost.textContent = shown
						applyOffset()
					} finally {
						state.applying = false
					}
				}

				return {
					set text(value) {
						clearFlashTimer()
						state.flashText = null
						state.offsetPx = 0
						state.text = value
						apply()
					},
					set status(value) {
						state.statusText = value
						apply()
					},
					flash(message, durationMs = COPY_FEEDBACK_MS) {
						if (typeof message !== "string" || message.length === 0) return
						clearFlashTimer()
						state.flashText = message
						state.offsetPx = 0
						apply()
						state.flashTimer = setTimeout(() => {
							state.flashTimer = null
							state.flashText = null
							apply()
						}, durationMs)
					},
					setOffset(px) {
						const next = clampOffset(px)
						if (state.offsetPx === next) return
						state.offsetPx = next
						applyOffset()
					},
					hasNativePlaceholder() {
						return card.querySelector("[data-composer-placeholder]") !== null
					},
					isShowing() {
						const native = card.querySelector("[data-composer-placeholder]")
						const shown = displayedText()
						return (
							typeof state.text === "string" &&
							state.text.length > 0 &&
							typeof shown === "string" &&
							shown.length > 0 &&
							native !== null &&
							state.native === native &&
							native.style.visibility === "hidden" &&
							state.ghost !== null &&
							state.ghost.parentNode !== null &&
							state.ghost.parentNode === native.parentNode &&
							state.ghost.getAttribute(GHOST_ATTRIBUTE) === "true" &&
							state.ghost.textContent === shown
						)
					},
					start() {
						state.observer = new MutationObserver(apply)
						state.observer.observe(card, { subtree: true, childList: true, characterData: true })
					},
					dispose() {
						clearFlashTimer()
						state.flashText = null
						state.statusText = null
						state.offsetPx = 0
						if (state.observer !== null) state.observer.disconnect()
						removeGhost()
						releaseNative()
					},
				}
			}

			/**
			 * The placeholder takeover entry: owns no visible chrome of its own.
			 *
			 * @param props.suggestion - injected face: { sessionId, load(signal) }.
			 * @param props.inputActions - DSH session-scoped InputActions face
			 *   (injected by ui-conversation), used for focus-free draft writes.
			 */
			function SuggestionPlaceholder({ suggestion, inputActions }) {
				const [current, setCurrent] = useState(null)
				const takeoverRef = useRef(null)
				const cardRef = useRef(null)
				const activeSessionIdRef = useRef(null)
				const clearedForSessionRef = useRef(null)
				const versionRef = useRef(0)
				const getSeqRef = useRef(0)
				const canGenerateRef = useRef(false)
				const generatingRef = useRef(false)
				const manualPendingRef = useRef(false)
				const triggerAbortRef = useRef(null)
				// The overlay entry mounts inside the composer card, so a stable
				// hidden wrapper locates the card even while this entry renders
				// nothing.
				const wrapperRef = useRef(null)

				const resolveCard = () => {
					const element = wrapperRef.current
					if (element === null || element === undefined) return null
					const card = cardOf(element)
					cardRef.current = card
					return card
				}

				const currentCard = () =>
					cardRef.current !== null && cardRef.current.isConnected !== false ? cardRef.current : resolveCard()

				const syncStatus = (nextGenerating) => {
					generatingRef.current = nextGenerating
					const takeover = takeoverRef.current
					if (takeover !== null) takeover.status = nextGenerating ? generatingFeedbackLabel() : null
				}

				const canTriggerManual = (card) => {
					if (current !== null) return false
					if (canMutateEmptyDraft(card) === null) return false
					const takeover = takeoverRef.current
					if (takeover === null || takeover.hasNativePlaceholder() !== true) return false
					return (
						canGenerateRef.current === true &&
						generatingRef.current === false &&
						typeof suggestion.trigger === "function"
					)
				}

				const startManualTrigger = () => {
					const takeover = takeoverRef.current
					const triggerGetSeq = getSeqRef.current
					manualPendingRef.current = true
					syncStatus(true)
					triggerAbortRef.current?.abort()
					const triggerController = new AbortController()
					triggerAbortRef.current = triggerController
					void Promise.resolve(suggestion.trigger(triggerController.signal))
						.then((result) => {
							if (triggerAbortRef.current === triggerController) triggerAbortRef.current = null
							if (triggerController.signal.aborted) return
							// If a newer GET observation or reset landed while
							// POST was in flight, GET is authoritative; never
							// let a delayed POST resurrect cleared text or flash
							// stale failure feedback.
							if (getSeqRef.current !== triggerGetSeq) return
							if (result !== null && typeof result === "object" && result.started === true) {
								const present = result.payload?.suggestion
								const presentVersion = result.payload?.v
								if (
									result.payload?.status === "already_present" &&
									present !== null &&
									present !== undefined &&
									typeof present.text === "string" &&
									present.text.length > 0 &&
									typeof presentVersion === "number" &&
									Number.isFinite(presentVersion) &&
									presentVersion >= versionRef.current
								) {
									versionRef.current = presentVersion
									manualPendingRef.current = false
									syncStatus(false)
									setCurrent(present)
								}
								return
							}
							manualPendingRef.current = false
							syncStatus(false)
							if (result?.status === 409) canGenerateRef.current = false
							if (takeoverRef.current === takeover) {
								takeover?.flash(noSuggestionFeedbackLabel(), COPY_FEEDBACK_MS)
							}
						})
						.catch(() => {
							if (triggerAbortRef.current === triggerController) triggerAbortRef.current = null
							if (triggerController.signal.aborted) return
							if (getSeqRef.current !== triggerGetSeq) return
							manualPendingRef.current = false
							syncStatus(false)
							if (takeoverRef.current === takeover) {
								takeover?.flash(noSuggestionFeedbackLabel(), COPY_FEEDBACK_MS)
							}
						})
				}

				// One hanging request at a time: the host resolves it the moment
				// the suggestion state changes (or after its cap), and the loop
				// immediately re-opens. Always start a newly mounted or switched
				// session with a version-less snapshot fetch so a version leaked
				// from a previous session (or a tracked v=0 session with
				// canGenerate=true) never hangs for the 30s poll cap.
				useEffect(() => {
					let stopped = false
					const controller = new AbortController()
					const previousSessionId = activeSessionIdRef.current
					activeSessionIdRef.current = suggestion?.sessionId ?? null
					const switchedSession = previousSessionId !== null && previousSessionId !== activeSessionIdRef.current
					versionRef.current = 0
					getSeqRef.current += 1
					canGenerateRef.current = false
					manualPendingRef.current = false
					syncStatus(false)
					if (switchedSession) {
						clearedForSessionRef.current = activeSessionIdRef.current
						if (takeoverRef.current !== null) takeoverRef.current.text = null
						setCurrent(null)
					}
					let refreshFromScratch = true
					const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
					const loop = async () => {
						while (!stopped) {
							try {
								// After a failed probe, the first retry must fetch
								// the full state instead of re-sending the known
								// version: an unchanged or reset server version
								// would hang the request and hide a live
								// suggestion for up to the host's hang cap.
								const state = await suggestion.load(
									controller.signal,
									refreshFromScratch === true ? undefined : versionRef.current,
								)
								if (stopped) return
								getSeqRef.current += 1
								refreshFromScratch = false
								versionRef.current = state.v
								canGenerateRef.current = state.canGenerate === true
								const nextGenerating = state.generating === true
								syncStatus(nextGenerating)
								if (state.suggestion !== null) {
									manualPendingRef.current = false
								} else if (manualPendingRef.current === true && nextGenerating === false) {
									manualPendingRef.current = false
									takeoverRef.current?.flash(noSuggestionFeedbackLabel(), COPY_FEEDBACK_MS)
								}
								setCurrent(state.suggestion)
								if (state.backoffMs > 0) await sleep(state.backoffMs)
							} catch {
								if (stopped) return
								// A failed status probe (host restart, session
								// eviction, auth loss, network drop) carries no
								// valid state, so a previously shown suggestion
								// must not survive it: clear now, restore on the
								// next successful probe.
								getSeqRef.current += 1
								canGenerateRef.current = false
								manualPendingRef.current = false
								syncStatus(false)
								setCurrent(null)
								refreshFromScratch = true
								await sleep(RETRY_DELAY_MS)
							}
						}
					}
					void loop()
					return () => {
						stopped = true
						controller.abort()
						triggerAbortRef.current?.abort()
						triggerAbortRef.current = null
					}
				}, [suggestion])

				useEffect(() => {
					const card = resolveCard()
					if (card === null) return undefined
					const takeover = createPlaceholderTakeover(card)
					takeoverRef.current = takeover
					takeover.start()
					const sessionId = suggestion?.sessionId ?? null
					if (clearedForSessionRef.current === null || clearedForSessionRef.current !== sessionId) {
						takeover.text = current === null ? null : current.text
					}
					takeover.status = generatingRef.current ? generatingFeedbackLabel() : null
					return () => {
						takeoverRef.current = null
						takeover.dispose()
					}
				}, [suggestion])

				useEffect(() => {
					const sessionId = suggestion?.sessionId ?? null
					if (current === null) clearedForSessionRef.current = null
					const takeover = takeoverRef.current
					if (takeover === null) return
					if (clearedForSessionRef.current !== null && clearedForSessionRef.current === sessionId) {
						takeover.text = null
						return
					}
					takeover.text = current === null ? null : current.text
				}, [current, suggestion])

				useEffect(() => {
					const onKeyDown = (event) => {
						if (event.key !== "Tab" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return
						if (event.isComposing === true) return
						const card = currentCard()
						if (card === null) return
						const editor = composerEditorOf(card)
						if (editor === null || editor === undefined) return
						if (document.activeElement !== editor && editor.contains(document.activeElement) !== true) return
						if (event.target !== editor && editor.contains(event.target) !== true) return
						const takeover = takeoverRef.current
						if (takeover === null) return
						if (current !== null) {
							if (takeover.isShowing() !== true) return
							if (insertIntoDraft(card, current.text) === true) {
								event.preventDefault()
								event.stopPropagation()
							}
							return
						}
						if (canTriggerManual(card) !== true) return
						event.preventDefault()
						event.stopPropagation()
						startManualTrigger()
					}
					document.addEventListener("keydown", onKeyDown, true)
					return () => document.removeEventListener("keydown", onKeyDown, true)
				}, [current, suggestion])

				// Touch gestures over the empty input surface:
				// - While a suggestion is visible: swipe right fills the draft
				//   without focusing the keyboard; swipe left copies the
				//   suggestion and flashes feedback in place.
				// - While no suggestion is visible and the session is eligible
				//   (`canGenerate`): swipe right triggers on-demand generation
				//   without focusing the keyboard.
				// Long-press is always left untouched for the native OS paste menu.
				useEffect(() => {
					let gesture = null

					const resetGesture = () => {
						gesture = null
						takeoverRef.current?.setOffset(0)
					}

					const touchModeNow = (card) => {
						if (current !== null) {
							if (canMutateEmptyDraft(card) === null) return null
							const takeover = takeoverRef.current
							return takeover !== null && takeover.isShowing() === true ? "suggestion" : null
						}
						return canTriggerManual(card) ? "trigger" : null
					}

					const onTouchStart = (event) => {
						if (event.touches === undefined || event.touches.length !== 1) {
							resetGesture()
							return
						}
						const card = currentCard()
						if (card === null) return
						const mode = touchModeNow(card)
						if (mode === null) return
						const touchArea = composerTouchAreaOf(card)
						if (isElementInside(touchArea, event.target) !== true) return
						const touch = event.touches[0]
						if (touch === undefined) return
						if (
							typeof window !== "undefined" &&
							typeof window.innerWidth === "number" &&
							window.innerWidth > 0 &&
							(touch.clientX < SWIPE_EDGE_GUARD_PX || touch.clientX > window.innerWidth - SWIPE_EDGE_GUARD_PX)
						) {
							return
						}
						gesture = {
							mode,
							identifier: touch.identifier,
							startX: touch.clientX,
							startY: touch.clientY,
							lastX: touch.clientX,
							lastY: touch.clientY,
							startedAt: Date.now(),
							locked: null,
						}
					}

					const onTouchMove = (event) => {
						if (gesture === null) return
						if (event.touches === undefined || event.touches.length !== 1) {
							resetGesture()
							return
						}
						const touch = findTouchById(event.touches, gesture.identifier) ?? event.touches[0]
						if (touch === undefined) {
							resetGesture()
							return
						}
						const dx = touch.clientX - gesture.startX
						const dy = touch.clientY - gesture.startY
						gesture.lastX = touch.clientX
						gesture.lastY = touch.clientY
						if (gesture.locked === null && Math.hypot(dx, dy) >= SWIPE_LOCK_DISTANCE_PX) {
							const directionOk = gesture.mode === "trigger" ? dx > 0 : true
							if (directionOk && Math.abs(dx) >= Math.abs(dy) * SWIPE_DIRECTION_RATIO) {
								gesture.locked = "horizontal"
							} else {
								resetGesture()
								return
							}
						}
						if (gesture.locked === "horizontal") {
							if (event.cancelable !== false && typeof event.preventDefault === "function") event.preventDefault()
							if (gesture.mode === "suggestion") {
								takeoverRef.current?.setOffset(Math.round(dx * 0.4))
							}
						}
					}

					const onTouchEnd = (event) => {
						if (gesture === null) return
						const completed = gesture
						resetGesture()
						const endTouch = findTouchById(event.changedTouches, completed.identifier) ?? {
							clientX: completed.lastX,
							clientY: completed.lastY,
						}
						const dx = endTouch.clientX - completed.startX
						const dy = endTouch.clientY - completed.startY
						const elapsed = Date.now() - completed.startedAt
						if (elapsed > SWIPE_MAX_DURATION_MS) return
						if (Math.abs(dx) < SWIPE_MIN_DISTANCE_PX) return
						if (Math.abs(dx) < Math.abs(dy) * SWIPE_DIRECTION_RATIO) return
						const card = currentCard()
						if (card === null) return
						const mode = touchModeNow(card)
						if (mode !== completed.mode) return
						if (mode === "trigger") {
							if (dx <= 0) return
							if (typeof event.preventDefault === "function") event.preventDefault()
							if (typeof event.stopPropagation === "function") event.stopPropagation()
							startManualTrigger()
							return
						}
						if (dx > 0) {
							if (insertIntoDraftWithoutFocus(card, current.text, inputActions) === true) {
								if (typeof event.preventDefault === "function") event.preventDefault()
								if (typeof event.stopPropagation === "function") event.stopPropagation()
							}
							return
						}
						if (typeof event.preventDefault === "function") event.preventDefault()
						if (typeof event.stopPropagation === "function") event.stopPropagation()
						const takeover = takeoverRef.current
						void copySuggestionText(current.text).then((copied) => {
							if (copied === true && takeoverRef.current === takeover) {
								takeover?.flash(copiedFeedbackLabel(), COPY_FEEDBACK_MS)
							}
						})
					}

					const onTouchCancel = () => {
						resetGesture()
					}

					document.addEventListener("touchstart", onTouchStart, { capture: true, passive: true })
					document.addEventListener("touchmove", onTouchMove, { capture: true, passive: false })
					document.addEventListener("touchend", onTouchEnd, { capture: true, passive: false })
					document.addEventListener("touchcancel", onTouchCancel, { capture: true, passive: true })
					return () => {
						resetGesture()
						document.removeEventListener("touchstart", onTouchStart, true)
						document.removeEventListener("touchmove", onTouchMove, true)
						document.removeEventListener("touchend", onTouchEnd, true)
						document.removeEventListener("touchcancel", onTouchCancel, true)
					}
				}, [current, inputActions, suggestion])

				return createElement("div", { ref: wrapperRef, style: { display: "none" } })
			}

			/**
			 * Client plugin body: register the overlay entry.
			 *
			 * @param ctx - client root context.
			 * @param config - the composition row config (shared with the host
			 *   half). `enabled: false` mirrors the host half's early return so
			 *   the browser stops polling a route the host never registers.
			 */
			const apply = (ctx, config) => {
				if (config !== null && typeof config === "object" && config.enabled === false) return
				const routePath =
					config !== null && typeof config === "object" && typeof config.routePath === "string"
						? config.routePath
						: DEFAULT_ROUTE_PATH

				ctx.slots.inject("conversation.input.overlay", () =>
					ctx.slots.register(
						{
							name: "conversation.input.overlay",
							id: "next-prompt-suggestion",
							order: 3,
							inject: (sessionId) => ({
								suggestion: {
									sessionId,
									load: (signal, version) =>
										fetchSuggestionState(routePath, sessionId, version, signal),
									trigger: (signal) => triggerSuggestionGeneration(routePath, sessionId, signal),
								},
							}),
						},
						SuggestionPlaceholder,
					),
				)
			}

			return {
				name: "next-prompt-suggestion/client",
				inject: ["slots"],
				apply,
			}
		},
	})
})()

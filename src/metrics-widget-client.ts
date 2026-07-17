import type {
	MetricsMessageFromParent,
	MetricsData,
	MetricsWidgetEventMap,
	MetricsWidgetConfig,
	MetricsWidgetStyleMode,
	MetricsWidgetSize,
} from "@ddc/shared"
import { WidgetError, WidgetErrors, isMetricsWidgetMessage, TIMING } from "@ddc/shared"
import { WIDGET_URL } from "./config"

/**
 * Decodes a composite secret containing both token and API URL.
 * Composite secrets are base64-encoded JSON: { token: string, url: string }
 * Falls back to treating the secret as a plain token for backward compatibility.
 */
function decodeSecret(secret: string): { token: string; apiUrl?: string } {
	try {
		const decoded = JSON.parse(atob(secret))
		if (typeof decoded === "object" && decoded !== null && typeof decoded.token === "string") {
			return {
				token: decoded.token,
				apiUrl: typeof decoded.url === "string" ? decoded.url : undefined,
			}
		}
	} catch {
		// Not a valid base64 JSON - treat as plain token (backwards compatibility)
	}
	return { token: secret }
}

/**
 * Metrics Widget interface for displaying impact metrics and donation history
 */
export interface MetricsWidget {
	/**
	 * Mounts the widget iframe into the specified container
	 * @param container - DOM element or CSS selector string
	 * @returns Promise that resolves when widget is ready
	 */
	mount(container: HTMLElement | string): Promise<void>

	/**
	 * Destroys the widget and cleans up all resources
	 */
	destroy(): void

	/**
	 * Checks if the widget has finished loading and is ready to use
	 */
	isReady(): boolean

	/**
	 * Gets the unique session ID
	 */
	getSessionId(): string

	/**
	 * Gets the current metrics data including summary and history
	 */
	getMetrics(): MetricsData | null

	/**
	 * Refetches metrics data from the API
	 */
	refresh(): Promise<void>

	/**
	 * Registers an event listener (chainable)
	 * @param event - Event name
	 * @param handler - Event handler function
	 */
	on<K extends keyof MetricsWidgetEventMap>(event: K, handler: (data: MetricsWidgetEventMap[K]) => void): this

	/**
	 * Removes an event listener (chainable)
	 * @param event - Event name
	 * @param handler - Specific handler to remove, or omit to remove all
	 */
	off<K extends keyof MetricsWidgetEventMap>(event: K, handler?: (data: MetricsWidgetEventMap[K]) => void): this

	/**
	 * Waits for a specific event to fire (promise-based)
	 * @param event - Event name
	 * @param options - Optional timeout configuration
	 * @returns Promise that resolves with event data
	 */
	waitFor<K extends keyof MetricsWidgetEventMap>(
		event: K,
		options?: { timeout?: number }
	): Promise<MetricsWidgetEventMap[K]>
}

/**
 * Creates a metrics widget instance for displaying impact metrics and donation history
 *
 * @example
 * ```ts
 * const widget = createMetricsWidget({
 *   sessionId: 'metrics-session-123',
 *   secret: 'session-secret',
 *   styleMode: 'light'
 * })
 *
 * await widget.mount('#metrics-container')
 *
 * // Listen to metrics loaded event:
 * widget.on('metrics-loaded', (data) => {
 *   console.log('Summary:', data.summary)
 *   console.log('History:', data.history)
 * })
 *
 * // Refresh metrics data:
 * await widget.refresh()
 * ```
 */
export function createMetricsWidget(config: MetricsWidgetConfig): MetricsWidget {
	return new MetricsWidgetClient(config)
}

// ============================================================================
// Metrics Widget Client
// ============================================================================

class MetricsWidgetClient implements MetricsWidget {
	private iframe: HTMLIFrameElement | null = null
	private container: HTMLElement | null = null
	private eventHandlers = new Map<keyof MetricsWidgetEventMap, Set<Function>>()
	private widgetUrl: string
	private targetOrigin: string
	private styleMode?: MetricsWidgetStyleMode
	private size?: MetricsWidgetSize
	private debug: boolean
	private isWidgetReady = false
	private pendingMessages: MetricsMessageFromParent[] = []
	private metricsData: MetricsData | null = null
	private messageListener: ((event: MessageEvent) => void) | null = null
	private readyTimeoutId: ReturnType<typeof setTimeout> | null = null

	// Handshake state for widget-ready-for-init protocol
	private widgetReadyForInit = false
	private initMessagePending = false

	// Config
	private sessionId: string
	private token: string
	private apiUrl?: string

	constructor(config: MetricsWidgetConfig) {
		// Validate required config
		if (!config.sessionId || typeof config.sessionId !== "string" || config.sessionId.trim() === "") {
			throw WidgetErrors.invalidConfig("sessionId must be a non-empty string")
		}
		if (!config.secret || typeof config.secret !== "string" || config.secret.trim() === "") {
			throw WidgetErrors.invalidConfig("secret must be a non-empty string")
		}

		this.sessionId = config.sessionId

		// Decode composite secret to extract token and optional apiUrl
		const decoded = decodeSecret(config.secret)
		this.token = decoded.token
		this.apiUrl = decoded.apiUrl

		this.styleMode = config.styleMode
		this.size = config.size
		this.widgetUrl = WIDGET_URL

		// Auto-derive targetOrigin from widget URL for security
		try {
			const url = new URL(this.widgetUrl)
			this.targetOrigin = url.origin
		} catch (e) {
			console.error("[DDC Metrics Widget] Invalid WIDGET_URL, cannot determine targetOrigin")
			throw WidgetErrors.invalidConfig("Invalid WIDGET_URL format")
		}

		// Auto-enable debug mode in development
		this.debug = process.env.NODE_ENV !== "production"

		this.setupMessageListener()
	}

	async mount(container: HTMLElement | string): Promise<void> {
		// If already mounted, destroy first (allows remounting)
		if (this.iframe) {
			this.log("Widget already mounted, destroying previous instance")
			this.destroy()
		}

		// Resolve container
		const containerEl =
			typeof container === "string"
				? document.getElementById(container) || document.querySelector(container)
				: container

		if (!containerEl) {
			throw WidgetErrors.containerNotFound(typeof container === "string" ? container : "[HTMLElement]")
		}

		this.container = containerEl as HTMLElement

		try {
			this.createIframe()
			await this.waitForReady()
		} catch (error) {
			const widgetError =
				error instanceof WidgetError ? error : WidgetErrors.mountFailed("Failed to mount widget", error as Error)
			this.log("Error mounting widget:", widgetError)
			throw widgetError
		}
	}

	destroy(): void {
		this.log("Destroying widget")

		// Cancel pending waitForReady timeout
		if (this.readyTimeoutId !== null) {
			clearTimeout(this.readyTimeoutId)
			this.readyTimeoutId = null
		}

		// Send destroy message to widget
		if (this.iframe?.contentWindow && this.isWidgetReady) {
			this.sendMessageToWidget({ type: "destroy" })
		}

		// Remove iframe from DOM
		if (this.iframe?.parentNode) {
			this.iframe.parentNode.removeChild(this.iframe)
		}

		// Remove message listener
		if (this.messageListener) {
			window.removeEventListener("message", this.messageListener)
			this.messageListener = null
		}

		// Clear state
		this.iframe = null
		this.container = null
		this.isWidgetReady = false
		this.pendingMessages = []
		this.widgetReadyForInit = false
		this.initMessagePending = false
	}

	isReady(): boolean {
		return this.isWidgetReady
	}

	getSessionId(): string {
		return this.sessionId
	}

	getMetrics(): MetricsData | null {
		return this.metricsData
	}

	async refresh(): Promise<void> {
		this.log("Refreshing metrics data...")
		this.sendMessageToWidget({ type: "refresh" })
		await this.waitFor("metrics-loaded", { timeout: TIMING.DEFAULT_TIMEOUT_MS })
		this.log("Metrics data refreshed")
	}

	on<K extends keyof MetricsWidgetEventMap>(
		event: K,
		handler: (data: MetricsWidgetEventMap[K]) => void
	): this {
		if (!this.eventHandlers.has(event)) {
			this.eventHandlers.set(event, new Set())
		}
		const handlers = this.eventHandlers.get(event)
		if (handlers) {
			handlers.add(handler)
		}
		this.log(`Registered handler for event: ${String(event)}`)
		return this
	}

	off<K extends keyof MetricsWidgetEventMap>(
		event: K,
		handler?: (data: MetricsWidgetEventMap[K]) => void
	): this {
		if (!handler) {
			this.eventHandlers.delete(event)
			this.log(`Removed all handlers for event: ${String(event)}`)
		} else {
			const handlers = this.eventHandlers.get(event)
			if (handlers) {
				handlers.delete(handler)
				this.log(`Removed specific handler for event: ${String(event)}`)
			}
		}
		return this
	}

	waitFor<K extends keyof MetricsWidgetEventMap>(
		event: K,
		options?: { timeout?: number }
	): Promise<MetricsWidgetEventMap[K]> {
		return new Promise((resolve, reject) => {
			const timeout = options?.timeout || TIMING.DEFAULT_TIMEOUT_MS

			const timer = setTimeout(() => {
				this.off(event, handler)
				reject(WidgetErrors.timeout(`waitFor('${String(event)}')`, timeout))
			}, timeout)

			const handler = (data: MetricsWidgetEventMap[K]) => {
				clearTimeout(timer)
				this.off(event, handler)
				resolve(data)
			}

			this.on(event, handler)
		})
	}

	// ============================================================================
	// Private methods
	// ============================================================================

	private emit<K extends keyof MetricsWidgetEventMap>(event: K, data: MetricsWidgetEventMap[K]): void {
		const handlers = this.eventHandlers.get(event)
		if (handlers && handlers.size > 0) {
			this.log(`Emitting event: ${String(event)}`, data)
			handlers.forEach(handler => {
				try {
					handler(data)
				} catch (error) {
					this.log(`Error in event handler for ${String(event)}:`, error)
				}
			})
		}
	}

	private buildIframeUrl(): string {
		const url = new URL(this.widgetUrl)
		url.searchParams.set("widgetType", "metrics")
		url.searchParams.set("sessionId", this.sessionId)

		if (this.styleMode) {
			url.searchParams.set("styleMode", this.styleMode)
		}

		if (this.size) {
			url.searchParams.set("size", this.size)
		}

		return url.toString()
	}

	private createIframe(): void {
		if (!this.container) {
			throw WidgetErrors.mountFailed("Container not set")
		}

		this.iframe = document.createElement("iframe")
		this.iframe.src = this.buildIframeUrl()
		this.iframe.style.width = "100%"
		this.iframe.style.height = "100%"
		this.iframe.style.border = "none"
		this.iframe.title = "DDC Impact Metrics Widget"

		this.container.appendChild(this.iframe)

		this.iframe.addEventListener("load", () => {
			this.sendInitMessage()
		})

		this.log("Iframe created with URL:", this.iframe.src)
	}

	private setupMessageListener(): void {
		this.messageListener = (event: MessageEvent) => {
			if (!this.iframe || event.source !== this.iframe.contentWindow) {
				return
			}

			// Handle widget-ready-for-init signal (different format without sessionId)
			if (event.data?.type === "metrics-widget-ready-for-init") {
				this.log("Received metrics-widget-ready-for-init signal")
				this.widgetReadyForInit = true
				if (this.initMessagePending) {
					this.doSendInitMessage()
				}
				return
			}

			try {
				// Validate message structure
				if (!isMetricsWidgetMessage(event.data)) {
					this.log("Received invalid message format, ignoring")
					return
				}

				const message = event.data

				this.log("Received message:", message)

				// Handle ready state
				if (message.type === "ready") {
					this.isWidgetReady = true
					this.processPendingMessages()
				}

				// Handle resize messages
				if (message.type === "resize") {
					this.handleResize(message.payload as { width?: number; height?: number })
				}

				// Track metrics data updates
				if (message.type === "metrics-loaded") {
					this.metricsData = message.payload as MetricsData
				}

				// Emit to user handlers
				this.emit(message.type as keyof MetricsWidgetEventMap, message.payload as any)
			} catch (error) {
				this.log("Error processing message:", error)
			}
		}

		window.addEventListener("message", this.messageListener)
	}

	private handleResize(data: { width?: number; height?: number }): void {
		if (!this.iframe) return

		if (data.height !== undefined) {
			this.iframe.style.height = `${data.height}px`
			this.log("Iframe height updated to:", data.height)
		}

		if (data.width !== undefined) {
			this.iframe.style.width = `${data.width}px`
			this.log("Iframe width updated to:", data.width)
		}
	}

	private processPendingMessages(): void {
		while (this.pendingMessages.length > 0 && this.isWidgetReady) {
			const message = this.pendingMessages.shift()
			if (message) {
				this.sendMessageToWidget(message)
			}
		}
	}

	private sendMessageToWidget(message: MetricsMessageFromParent): void {
		if (!this.iframe?.contentWindow) {
			this.log("No iframe content window available")
			return
		}

		// Allow metrics-init message to go through even before ready
		if (!this.isWidgetReady && message.type !== "metrics-init") {
			this.pendingMessages.push(message)
			this.log("Widget not ready, queuing message:", message)
			return
		}

		this.log("Sending message to widget:", message)
		this.iframe.contentWindow.postMessage(message, this.targetOrigin)
	}

	private sendInitMessage(): void {
		this.initMessagePending = true

		if (this.widgetReadyForInit) {
			this.doSendInitMessage()
		} else {
			this.log("Waiting for metrics-widget-ready-for-init signal...")
		}
	}

	private doSendInitMessage(): void {
		this.initMessagePending = false
		this.log("Sending metrics-init message to widget")
		this.sendMessageToWidget({
			type: "metrics-init",
			secret: this.token,
			size: this.size,
			...(this.apiUrl && { apiUrl: this.apiUrl }),
		})
	}

	private waitForReady(): Promise<string> {
		return new Promise((resolve, reject) => {
			if (this.isWidgetReady) {
				resolve(this.sessionId)
				return
			}

			const timeout = setTimeout(() => {
				cleanup()
				reject(WidgetErrors.timeout("Widget ready", TIMING.DEFAULT_TIMEOUT_MS))
			}, TIMING.DEFAULT_TIMEOUT_MS)

			this.readyTimeoutId = timeout

			const readyHandler = (data: { sessionId: string; version: string }) => {
				cleanup()
				resolve(data.sessionId)
			}

			this.on("ready", readyHandler)

			const cleanup = () => {
				clearTimeout(timeout)
				this.readyTimeoutId = null
				this.off("ready", readyHandler)
			}
		})
	}

	private log(message: string, data?: unknown): void {
		if (this.debug) {
			// eslint-disable-next-line no-console
			console.log(`[DDC Metrics Widget SDK] ${message}`, data !== undefined ? data : "")
		}
	}
}

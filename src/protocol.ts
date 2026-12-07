import type { EventBus, Theme } from "@earendil-works/pi-coding-agent";

/**
 * Versioned `pi.events` protocol for `@vegardx/pi-dock`.
 *
 * Sibling extensions (`pi-subagent`, `pi-workflow`, `pi-tasks`, etc.) register
 * providers over `pi.events` with zero runtime coupling. All channels are
 * process-local and safe when no dock host is installed.
 */
export const DOCK_PROTOCOL_VERSION = 1 as const;

export const DOCK_CHANNELS = {
	hostQuery: "pi-dock:v1:host-query",
	hostReady: "pi-dock:v1:host-ready",
	registerProvider: "pi-dock:v1:register-provider",
	notify: "pi-dock:v1:notify",
	switchView: "pi-dock:v1:switch-view",
	footerAttach: "pi-dock:v1:footer-attach",
} as const;

export type DockPlacement = "afterFooter" | "beforeFooter";

export interface DockFooterAttachPayload {
	readonly version: typeof DOCK_PROTOCOL_VERSION;
	/** Called by pi-dock when its lines change so the footer re-renders. */
	readonly requestRender: () => void;
	/** Called by pi-dock with the renderer that produces lines to append after the footer. */
	onAttached(
		renderLines: (width: number, theme: Theme) => string[],
		dispose: () => void,
	): void;
}

export const MAIN_VIEW_ID = "main" as const;

export type DockProviderSection = "sessions" | "tasks";

export type DockItemKind = "agent" | "workflow" | "task";

export type DockItemStatus =
	| "active"
	| "waiting"
	| "done"
	| "failed"
	| "open"
	| "blocked";

export interface DockItemProgress {
	readonly done: number;
	readonly total: number;
}

export interface DockItemAction {
	readonly id: string;
	readonly key: string;
	readonly label: string;
}

export interface DockItem {
	/** Globally unique item id (e.g. `subagent:<runId>`, `workflow:<runId>`, `task:<id>`). */
	readonly id: string;
	readonly kind: DockItemKind;
	/** Short display name (e.g. `reviewer`, `webhook-platform-policy-reader`, `#1`). */
	readonly name: string;
	/** Live activity, goal, or task title. */
	readonly summary: string;
	readonly status: DockItemStatus;
	/** Optional right-aligned telemetry (e.g. `13m 34s · ↓ 233.7k tokens`). */
	readonly metaRight?: string;
	/** Optional determinate progress bar (primarily for workflows). */
	readonly progress?: DockItemProgress;
	/**
	 * When true, this item keeps the below-input live deck visible automatically
	 * even while unfocused (running subagents, running/parked workflows, etc.).
	 */
	readonly live?: boolean;
	/** When true, pressing Enter switches the viewport into this item's view. */
	readonly canOpenView?: boolean;
	/** Optional inline quick-actions shown when this item is selected in the deck. */
	readonly actions?: readonly DockItemAction[];
}

export interface DockViewportHostContext {
	readonly viewId: string;
	/** Request an immediate re-render of the active viewport. */
	requestRender(): void;
	/** Switch directly to another item's viewport or `"main"`. */
	switchTo(viewId: string): void;
	/** Return to the previous viewport in the navigation stack (or `"main"`). */
	popView(): void;
	/** Notify the user without closing the viewport. */
	notify(message: string, type?: "info" | "warning" | "error"): void;
}

export interface DockViewportRenderContext {
	readonly inputFocused: boolean;
}

export interface DockViewport {
	/** Render the viewport body above the symmetric bottom session list. */
	renderBody(
		width: number,
		height: number,
		theme: Theme,
		context?: DockViewportRenderContext,
	): string[];
	/** Optional quiet hint line shown right above the bottom session list. */
	renderHint?(width: number, theme: Theme): string;
	/**
	 * Handle input inside this viewport.
	 * Return `true` when consumed; returning `false` lets the host handle
	 * navigation (e.g. `↓` stepping into the bottom session list or `Esc`).
	 */
	handleInput(data: string): boolean;
	/** Clean up subscriptions/timers when leaving this viewport. */
	dispose?(): void;
}

export interface DockProvider {
	readonly id: string;
	readonly label: string;
	readonly section: DockProviderSection;
	/** Lower priority sorts earlier within its section. */
	readonly priority: number;
	getItems(): readonly DockItem[];
	/** Optional summary badge when collapsed (e.g. `2/4`). */
	getBadge?(): string | undefined;
	/** Open a full-screen viewport for `itemId`. */
	openViewport?(
		itemId: string,
		host: DockViewportHostContext,
	): DockViewport | Promise<DockViewport | undefined> | undefined;
	/** Execute an inline quick-action declared on `DockItem.actions`. */
	onAction?(itemId: string, actionId: string): void | Promise<void>;
	/** Optional section-level shortcut (e.g. `n` to add a new task). */
	onSectionAction?(actionKey: string): void | Promise<void>;
	/** Section-level quick hints shown when focused in this section. */
	readonly sectionHints?: readonly string[];
}

export interface DockHostInfo {
	readonly version: typeof DOCK_PROTOCOL_VERSION;
	readonly active: boolean;
}

export interface DockHostQueryPayload {
	respond(info: DockHostInfo): void;
}

export interface DockRegisterProviderPayload {
	readonly version: typeof DOCK_PROTOCOL_VERSION;
	readonly provider: DockProvider;
	onRegistered?(dispose: () => void): void;
}

export interface DockNotifyPayload {
	readonly providerId?: string;
}

export interface DockSwitchViewPayload {
	readonly viewId: string;
	/** When true, pushes onto the navigation stack so Esc returns to caller. */
	readonly push?: boolean;
}

/** Synchronously check whether `@vegardx/pi-dock` is mounted on `events`. */
export function queryDockHost(events: EventBus): DockHostInfo | undefined {
	let result: DockHostInfo | undefined;
	const payload: DockHostQueryPayload = {
		respond(info) {
			if (info.version === DOCK_PROTOCOL_VERSION && info.active) {
				result = info;
			}
		},
	};
	events.emit(DOCK_CHANNELS.hostQuery, payload);
	return result;
}

/**
 * Register a `DockProvider` on `events`, automatically re-registering if
 * `@vegardx/pi-dock` finishes starting after this extension.
 */
export function registerDockProvider(
	events: EventBus,
	provider: DockProvider,
): () => void {
	let hostDispose: (() => void) | undefined;
	let disposed = false;

	const register = () => {
		if (disposed) return;
		hostDispose?.();
		hostDispose = undefined;
		const payload: DockRegisterProviderPayload = {
			version: DOCK_PROTOCOL_VERSION,
			provider,
			onRegistered(cleanup) {
				if (disposed) {
					cleanup();
					return;
				}
				hostDispose = cleanup;
			},
		};
		events.emit(DOCK_CHANNELS.registerProvider, payload);
	};

	register();
	const unsubReady = events.on(DOCK_CHANNELS.hostReady, () => {
		register();
	});

	return () => {
		disposed = true;
		unsubReady();
		hostDispose?.();
		hostDispose = undefined;
	};
}

/** Tell `@vegardx/pi-dock` that provider items changed and need a re-render. */
export function notifyDockChange(events: EventBus, providerId?: string): void {
	const payload: DockNotifyPayload = providerId ? { providerId } : {};
	events.emit(DOCK_CHANNELS.notify, payload);
}

/** Ask `@vegardx/pi-dock` to switch the active viewport (`"main"` or an item id). */
export function requestDockSwitch(
	events: EventBus,
	viewId: string,
	options?: { readonly push?: boolean },
): void {
	const payload: DockSwitchViewPayload =
		options?.push !== undefined ? { viewId, push: options.push } : { viewId };
	events.emit(DOCK_CHANNELS.switchView, payload);
}

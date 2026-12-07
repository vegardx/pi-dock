import {
	CustomEditor,
	type ExtensionAPI,
	type ExtensionContext,
	SettingsManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, type TUI } from "@earendil-works/pi-tui";
import { renderDockLines } from "./dock-view.js";
import { wrapEditorWithDockBridge } from "./editor-bridge.js";
import {
	DOCK_CHANNELS,
	DOCK_PROTOCOL_VERSION,
	type DockFooterAttachPayload,
	type DockHostQueryPayload,
	type DockPlacement,
	type DockProvider,
	type DockRegisterProviderPayload,
	type DockSwitchViewPayload,
	type DockViewport,
	type DockViewportHostContext,
	MAIN_VIEW_ID,
} from "./protocol.js";
import {
	activeViewId,
	buildDockSnapshot,
	createInitialDockState,
	type DockAction,
	type DockSnapshot,
	type DockState,
	findProviderForItemId,
	findProviderForRow,
	hasAnyDockContent,
	isAtMainView,
	reduceDockState,
	selectedRow,
} from "./state.js";
import { createViewportHostComponent } from "./viewport-host.js";

export const DOCK_WIDGET_KEY = "pi-dock";
const TICK_INTERVAL_MS = 1_000;

export function parseDockPlacement(raw: unknown): DockPlacement {
	return raw === "beforeFooter" ? "beforeFooter" : "afterFooter";
}

function readDockPlacement(ctx: ExtensionContext): DockPlacement {
	try {
		const cwd = ctx.cwd ?? process.cwd();
		const projectTrusted =
			typeof ctx.isProjectTrusted === "function"
				? ctx.isProjectTrusted()
				: false;
		const manager = SettingsManager.create(cwd, undefined, { projectTrusted });
		const pick = (raw: unknown): unknown => {
			if (!raw || typeof raw !== "object") return undefined;
			const ec = (raw as { extensionConfig?: unknown }).extensionConfig;
			if (!ec || typeof ec !== "object") return undefined;
			const dock = (ec as Record<string, unknown>)["pi-dock"];
			if (!dock || typeof dock !== "object") return undefined;
			return (dock as Record<string, unknown>).placement;
		};
		const projectVal = projectTrusted
			? pick(manager.getProjectSettings())
			: undefined;
		const globalVal = pick(manager.getGlobalSettings());
		return parseDockPlacement(projectVal ?? globalVal);
	} catch {
		return "afterFooter";
	}
}

export default function piDockExtension(pi: ExtensionAPI): void {
	const providers = new Map<string, DockProvider>();
	let state: DockState = createInitialDockState();
	let activeCtx: ExtensionContext | undefined;
	let widgetTui: TUI | undefined;
	let tickTimer: ReturnType<typeof setInterval> | undefined;
	let placement: DockPlacement = "afterFooter";
	let footerHost: { readonly requestRender: () => void } | undefined;

	let activeViewport: DockViewport | undefined;
	let activeViewportId: string | undefined;
	let overlayOpen = false;
	let closeOverlay: (() => void) | undefined;
	let overlayTui: TUI | undefined;
	let sessionGeneration = 0;

	function currentMainSummary(): {
		readonly summary: string;
		readonly metaRight?: string;
	} {
		// Footer already displays the current model/branch/mode, so `● main`
		// stays completely clean with zero redundant right-side text.
		return { summary: "" };
	}

	function snapshot(): DockSnapshot {
		return buildDockSnapshot([...providers.values()], currentMainSummary());
	}

	function requestRender(): void {
		widgetTui?.requestRender();
		footerHost?.requestRender();
		overlayTui?.requestRender();
	}

	function rendersInFooter(): boolean {
		return placement === "afterFooter" && footerHost !== undefined;
	}

	function syncTickTimer(snap: DockSnapshot): void {
		const needsTick = snap.hasLiveSessions || overlayOpen;
		if (needsTick && !tickTimer) {
			tickTimer = setInterval(() => {
				requestRender();
			}, TICK_INTERVAL_MS);
			tickTimer.unref?.();
		} else if (!needsTick && tickTimer) {
			clearInterval(tickTimer);
			tickTimer = undefined;
		}
	}

	function disposeActiveViewport(): void {
		try {
			activeViewport?.dispose?.();
		} catch {
			// Viewport cleanup must never throw into host teardown.
		}
		activeViewport = undefined;
		activeViewportId = undefined;
	}

	function closeToMain(options?: { readonly keepFocus?: boolean }): void {
		disposeActiveViewport();
		const keepFocus =
			options?.keepFocus === true && snapshot().sessionRows.length > 0;
		state = reduceDockState(state, {
			type: "return-main",
			keepFocus,
		});
		const close = closeOverlay;
		closeOverlay = undefined;
		overlayOpen = false;
		overlayTui = undefined;
		close?.();
		syncTickTimer(snapshot());
		requestRender();
	}

	async function loadViewportFor(viewId: string): Promise<void> {
		if (viewId === MAIN_VIEW_ID) {
			closeToMain();
			return;
		}
		const match = findProviderForItemId([...providers.values()], viewId);
		if (!match?.provider.openViewport) {
			activeCtx?.ui.notify(`No viewport available for ${viewId}.`, "warning");
			closeToMain();
			return;
		}
		disposeActiveViewport();
		activeViewportId = viewId;
		const hostContext: DockViewportHostContext = {
			viewId,
			requestRender,
			switchTo(nextId) {
				void openView(nextId, { push: true });
			},
			popView() {
				dispatch({ type: "pop-view" });
			},
			notify(message, type) {
				activeCtx?.ui.notify(message, type);
			},
		};
		try {
			const opened = await match.provider.openViewport(viewId, hostContext);
			// Guard against stale async resolution if user already switched away.
			if (activeViewportId !== viewId) {
				opened?.dispose?.();
				return;
			}
			if (!opened) {
				closeToMain();
				return;
			}
			activeViewport = opened;
			requestRender();
		} catch (error) {
			activeCtx?.ui.notify(
				error instanceof Error ? error.message : String(error),
				"error",
			);
			closeToMain();
		}
	}

	async function openView(
		viewId: string,
		options?: { readonly push?: boolean; readonly keepSwitcherFocus?: boolean },
	): Promise<void> {
		const ctx = activeCtx;
		if (!ctx?.hasUI) return;
		if (viewId === MAIN_VIEW_ID) {
			closeToMain({
				keepFocus: options?.keepSwitcherFocus === true,
			});
			return;
		}

		state = reduceDockState(state, {
			type: "open-view",
			viewId,
			...(options?.push !== undefined ? { push: options.push } : {}),
		});
		syncTickTimer(snapshot());
		requestRender();

		if (!overlayOpen) {
			overlayOpen = true;
			const generation = sessionGeneration;
			void loadViewportFor(viewId);
			await ctx.ui.custom<void>(
				(tui, theme, _keybindings, done) => {
					overlayTui = tui;
					closeOverlay = () => done();
					return createViewportHostComponent({
						tui,
						theme,
						getState: () => state,
						getSnapshot: () => snapshot(),
						getActiveViewport: () => activeViewport,
						initialSwitcherFocused: options?.keepSwitcherFocus === true,
						onDispatch(action) {
							dispatch(action);
						},
						onSelectView(nextId) {
							void openView(nextId, { push: false, keepSwitcherFocus: true });
						},
						onCloseToMain(closeOptions) {
							closeToMain(closeOptions);
						},
					});
				},
				{
					overlay: true,
					overlayOptions: {
						width: "100%",
						maxHeight: "100%",
						anchor: "top-left",
					},
				},
			);
			if (generation === sessionGeneration && overlayOpen) {
				closeToMain();
			}
			return;
		}

		await loadViewportFor(viewId);
	}

	function dispatch(action: DockAction): void {
		const previousView = activeViewId(state);
		state = reduceDockState(state, action);
		const nextView = activeViewId(state);
		const snap = snapshot();
		syncTickTimer(snap);
		requestRender();

		if (previousView !== nextView) {
			if (nextView === MAIN_VIEW_ID) {
				closeToMain();
			} else {
				void loadViewportFor(nextView);
			}
		}
	}

	function handleFocusedDockInput(data: string): void {
		const snap = snapshot();
		if (matchesKey(data, Key.escape)) {
			dispatch({ type: "blur" });
			return;
		}
		if (matchesKey(data, Key.up) || data === "k") {
			dispatch({ type: "move", delta: -1, snapshot: snap });
			return;
		}
		if (matchesKey(data, Key.down) || data === "j") {
			dispatch({ type: "move", delta: 1, snapshot: snap });
			return;
		}
		if (
			matchesKey(data, Key.tab) ||
			matchesKey(data, Key.left) ||
			matchesKey(data, Key.right) ||
			data === "h" ||
			data === "l"
		) {
			dispatch({ type: "switch-tab", snapshot: snap });
			return;
		}
		if (data === "p" && state.activeTab === "tasks") {
			dispatch({ type: "toggle-pin-tasks" });
			return;
		}
		if (matchesKey(data, Key.enter)) {
			const row = selectedRow(state, snap);
			if (!row) {
				dispatch({ type: "blur" });
				return;
			}
			if (row.kind === "main") {
				dispatch({ type: "blur" });
				return;
			}
			if (row.item.canOpenView) {
				void openView(row.id, { keepSwitcherFocus: true });
				return;
			}
			const provider = findProviderForRow([...providers.values()], row);
			const primary = row.item.actions?.[0];
			if (provider?.onAction && primary) {
				void Promise.resolve(provider.onAction(row.id, primary.id)).then(() => {
					dispatch({ type: "reconcile", snapshot: snapshot() });
				});
			}
			return;
		}

		// Item-specific quick actions (e.g. `space` toggle task, `x` stop).
		const row = selectedRow(state, snap);
		if (row && row.kind !== "main") {
			const action = row.item.actions?.find(
				(candidate) => candidate.key === data,
			);
			if (action) {
				const provider = findProviderForRow([...providers.values()], row);
				if (provider?.onAction) {
					void Promise.resolve(provider.onAction(row.id, action.id)).then(
						() => {
							dispatch({ type: "reconcile", snapshot: snapshot() });
						},
					);
				}
				return;
			}
		}

		// Section-level shortcuts (e.g. `n` new task).
		const sectionProviders = [...providers.values()].filter(
			(provider) => provider.section === state.activeTab,
		);
		for (const provider of sectionProviders) {
			if (provider.onSectionAction) {
				void Promise.resolve(provider.onSectionAction(data)).then(() => {
					dispatch({ type: "reconcile", snapshot: snapshot() });
				});
				return;
			}
		}
	}

	function installEditorBridge(ctx: ExtensionContext): void {
		const previousFactory = ctx.ui.getEditorComponent();
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			const inner = previousFactory
				? previousFactory(tui, theme, keybindings)
				: new CustomEditor(tui, theme, keybindings);
			return wrapEditorWithDockBridge(inner, {
				isDockFocused: () => state.focused && isAtMainView(state),
				hasDockItems: () => hasAnyDockContent(snapshot()),
				focusDock: () => {
					dispatch({ type: "focus", snapshot: snapshot() });
				},
				handleDockInput: handleFocusedDockInput,
			});
		});
	}

	function installWidget(ctx: ExtensionContext): void {
		ctx.ui.setWidget(
			DOCK_WIDGET_KEY,
			(tui, theme) => {
				widgetTui = tui;
				return {
					invalidate(): void {
						tui.requestRender();
					},
					render(width: number): string[] {
						if (rendersInFooter()) return [];
						return renderDockLines(state, snapshot(), width, theme);
					},
					dispose(): void {
						if (widgetTui === tui) widgetTui = undefined;
					},
				};
			},
			{ placement: "belowEditor" },
		);
	}

	// Protocol listeners live for the lifetime of the extension.
	pi.events.on(DOCK_CHANNELS.footerAttach, (raw) => {
		const payload = raw as DockFooterAttachPayload | undefined;
		if (
			!payload ||
			payload.version !== DOCK_PROTOCOL_VERSION ||
			typeof payload.onAttached !== "function" ||
			typeof payload.requestRender !== "function"
		) {
			return;
		}
		const hostEntry = { requestRender: payload.requestRender };
		footerHost = hostEntry;
		const renderLines = (width: number, theme: Theme): string[] => {
			if (placement !== "afterFooter") return [];
			return renderDockLines(state, snapshot(), width, theme, {
				leadingSpacer: true,
			});
		};
		payload.onAttached(renderLines, () => {
			if (footerHost === hostEntry) {
				footerHost = undefined;
				requestRender();
			}
		});
		requestRender();
	});
	pi.events.on(DOCK_CHANNELS.hostQuery, (raw) => {
		const payload = raw as DockHostQueryPayload | undefined;
		if (!payload || typeof payload.respond !== "function") return;
		payload.respond({
			version: DOCK_PROTOCOL_VERSION,
			active: Boolean(activeCtx?.hasUI),
		});
	});

	pi.events.on(DOCK_CHANNELS.registerProvider, (raw) => {
		const payload = raw as DockRegisterProviderPayload | undefined;
		if (
			!payload ||
			payload.version !== DOCK_PROTOCOL_VERSION ||
			!payload.provider?.id
		) {
			return;
		}
		const { provider } = payload;
		providers.set(provider.id, provider);
		payload.onRegistered?.(() => {
			if (providers.get(provider.id) === provider) {
				providers.delete(provider.id);
				dispatch({ type: "reconcile", snapshot: snapshot() });
			}
		});
		dispatch({ type: "reconcile", snapshot: snapshot() });
	});

	pi.events.on(DOCK_CHANNELS.notify, () => {
		dispatch({ type: "reconcile", snapshot: snapshot() });
	});

	pi.events.on(DOCK_CHANNELS.switchView, (raw) => {
		const payload = raw as DockSwitchViewPayload | undefined;
		if (!payload || typeof payload.viewId !== "string") return;
		void openView(
			payload.viewId,
			payload.push !== undefined ? { push: payload.push } : undefined,
		);
	});

	pi.on("session_start", (_event, ctx) => {
		sessionGeneration += 1;
		const generation = sessionGeneration;
		closeToMain();
		activeCtx = ctx;
		footerHost = undefined;
		placement = readDockPlacement(ctx);
		state = createInitialDockState();
		if (!ctx.hasUI) return;

		installWidget(ctx);
		// Defer one microtask so synchronous `session_start` editor customizers
		// (like `prompt-assist`'s GhostEditor) install first and we wrap them cleanly.
		queueMicrotask(() => {
			if (generation !== sessionGeneration || activeCtx !== ctx) return;
			installEditorBridge(ctx);
			pi.events.emit(DOCK_CHANNELS.hostReady, {
				version: DOCK_PROTOCOL_VERSION,
				active: true,
			});
			dispatch({ type: "reconcile", snapshot: snapshot() });
		});
	});

	pi.on("session_shutdown", () => {
		sessionGeneration += 1;
		closeToMain();
		if (tickTimer) {
			clearInterval(tickTimer);
			tickTimer = undefined;
		}
		if (activeCtx?.hasUI) {
			activeCtx.ui.setWidget(DOCK_WIDGET_KEY, undefined);
		}
		activeCtx = undefined;
		widgetTui = undefined;
	});

	pi.registerCommand("dock", {
		description: "Focus the below-input live session & task dock",
		async handler(_args, ctx) {
			if (!ctx.hasUI) return;
			const snap = snapshot();
			if (!hasAnyDockContent(snap)) {
				ctx.ui.notify(
					"No active sessions, workflows, or tasks in the dock.",
					"info",
				);
				return;
			}
			dispatch({ type: "focus", snapshot: snap });
		},
	});
}

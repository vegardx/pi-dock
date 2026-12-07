import type {
	EventBus,
	ExtensionAPI,
	ExtensionContext,
	Theme,
} from "@earendil-works/pi-coding-agent";
import {
	type EditorComponent,
	type TUI,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { renderDockLines } from "../src/dock-view.js";
import { wrapEditorWithDockBridge } from "../src/editor-bridge.js";
import piDockExtension, { DOCK_WIDGET_KEY } from "../src/extension.js";
import {
	DOCK_CHANNELS,
	DOCK_PROTOCOL_VERSION,
	type DockItem,
	type DockProvider,
	type DockViewport,
	MAIN_VIEW_ID,
	notifyDockChange,
	queryDockHost,
	registerDockProvider,
	requestDockSwitch,
} from "../src/protocol.js";
import {
	activeViewId,
	buildDockSnapshot,
	createInitialDockState,
	reduceDockState,
} from "../src/state.js";
import { createViewportHostComponent } from "../src/viewport-host.js";

function createTestEventBus(): EventBus {
	const handlers = new Map<string, Set<(data: unknown) => void>>();
	return {
		emit(channel: string, data: unknown) {
			for (const handler of [...(handlers.get(channel) ?? [])]) {
				handler(data);
			}
		},
		on(channel: string, handler: (data: unknown) => void) {
			let set = handlers.get(channel);
			if (!set) {
				set = new Set();
				handlers.set(channel, set);
			}
			set.add(handler);
			return () => {
				set?.delete(handler);
			};
		},
	};
}

function createPlainTheme(): Theme {
	return {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		italic: (text: string) => text,
		underline: (text: string) => text,
		strikethrough: (text: string) => text,
		inverse: (text: string) => text,
	} as unknown as Theme;
}

function createFakeTui(rows = 30): TUI {
	return {
		terminal: { rows, columns: 100 },
		requestRender: vi.fn(),
	} as unknown as TUI;
}

function makeProvider(
	id: string,
	section: "sessions" | "tasks",
	items: () => readonly DockItem[],
	extra?: Partial<DockProvider>,
): DockProvider {
	return {
		id,
		label: id,
		section,
		priority: section === "sessions" ? 10 : 20,
		getItems: items,
		...extra,
	};
}

describe("pi-dock protocol", () => {
	it("registers providers, survives hostReady re-registration, and queries host", () => {
		const events = createTestEventBus();
		expect(queryDockHost(events)).toBeUndefined();

		const registered = new Map<string, DockProvider>();
		events.on(DOCK_CHANNELS.hostQuery, (raw) => {
			(raw as { respond: (info: unknown) => void }).respond({
				version: DOCK_PROTOCOL_VERSION,
				active: true,
			});
		});
		events.on(DOCK_CHANNELS.registerProvider, (raw) => {
			const payload = raw as {
				provider: DockProvider;
				onRegistered?: (dispose: () => void) => void;
			};
			registered.set(payload.provider.id, payload.provider);
			payload.onRegistered?.(() => registered.delete(payload.provider.id));
		});

		expect(queryDockHost(events)?.active).toBe(true);

		const provider = makeProvider("agents", "sessions", () => []);
		const dispose = registerDockProvider(events, provider);
		expect(registered.has("agents")).toBe(true);

		// Simulate late host startup re-announcement.
		registered.clear();
		events.emit(DOCK_CHANNELS.hostReady, {
			version: DOCK_PROTOCOL_VERSION,
			active: true,
		});
		expect(registered.has("agents")).toBe(true);

		dispose();
		expect(registered.has("agents")).toBe(false);
	});
});

describe("pi-dock state machine", () => {
	const agentItem: DockItem = {
		id: "subagent:run-1",
		kind: "agent",
		name: "reviewer",
		summary: "Inspecting auth middleware",
		status: "active",
		metaRight: "18s · ↓ 14.2k tokens",
		live: true,
		canOpenView: true,
	};
	const taskItem: DockItem = {
		id: "task:1",
		kind: "task",
		name: "#1",
		summary: "Audit auth middleware",
		status: "open",
	};

	it("lands on the first non-main session on ↓ focus and blurs on ↑ past top", () => {
		const snapshot = buildDockSnapshot(
			[
				makeProvider("agents", "sessions", () => [agentItem]),
				makeProvider("tasks", "tasks", () => [taskItem], {
					getBadge: () => "0/1",
				}),
			],
			{ summary: "", metaRight: "GPT 6.2 Sol" },
		);

		let state = createInitialDockState();
		state = reduceDockState(state, { type: "focus", snapshot });
		expect(state.focused).toBe(true);
		expect(state.activeTab).toBe("sessions");
		// Index 0 is `main`, index 1 is `reviewer`.
		expect(state.selectedIndex).toBe(1);

		// Move up to `main`.
		state = reduceDockState(state, { type: "move", delta: -1, snapshot });
		expect(state.focused).toBe(true);
		expect(state.selectedIndex).toBe(0);

		// Move up past `main` -> returns focus to prompt.
		state = reduceDockState(state, { type: "move", delta: -1, snapshot });
		expect(state.focused).toBe(false);
	});

	it("supports switching between sessions and tasks and nested view stack pop", () => {
		const snapshot = buildDockSnapshot(
			[
				makeProvider("agents", "sessions", () => [agentItem]),
				makeProvider("tasks", "tasks", () => [taskItem]),
			],
			{ summary: "" },
		);

		let state = createInitialDockState();
		state = reduceDockState(state, { type: "focus", snapshot });
		state = reduceDockState(state, { type: "switch-tab", snapshot });
		expect(state.activeTab).toBe("tasks");
		expect(state.selectedIndex).toBe(0);

		// Push main -> workflow -> agent, then pop back to workflow, then return-main.
		state = reduceDockState(state, {
			type: "open-view",
			viewId: "workflow:wf-1",
		});
		expect(activeViewId(state)).toBe("workflow:wf-1");
		state = reduceDockState(state, {
			type: "open-view",
			viewId: "subagent:run-1",
			push: true,
		});
		expect(activeViewId(state)).toBe("subagent:run-1");
		state = reduceDockState(state, { type: "pop-view" });
		expect(activeViewId(state)).toBe("workflow:wf-1");
		state = reduceDockState(state, { type: "return-main" });
		expect(activeViewId(state)).toBe(MAIN_VIEW_ID);
	});
});

describe("pi-dock rendering", () => {
	const theme = createPlainTheme();

	it("renders zero lines when idle and renders ● main + live rows cleanly within width", () => {
		const emptySnap = buildDockSnapshot([], { summary: "" });
		expect(
			renderDockLines(createInitialDockState(), emptySnap, 100, theme),
		).toEqual([]);

		const snapshot = buildDockSnapshot(
			[
				makeProvider("agents", "sessions", () => [
					{
						id: "subagent:r1",
						kind: "agent",
						name: "general-purpose",
						summary: "Updating re-qualification runbook in live-providers.md",
						status: "active",
						metaRight: "13m 34s · ↓ 233.7k tokens",
						live: true,
						canOpenView: true,
					},
				]),
				makeProvider("workflows", "sessions", () => [
					{
						id: "workflow:w1",
						kind: "workflow",
						name: "webhook-read",
						summary: "Implement (0/1)",
						status: "active",
						progress: { done: 1, total: 3 },
						metaRight: "24m 47s",
						live: true,
						canOpenView: true,
					},
				]),
			],
			{ summary: "", metaRight: "GPT 6.2 Sol" },
		);

		const lines = renderDockLines(
			createInitialDockState(),
			snapshot,
			90,
			theme,
		);
		expect(lines.length).toBe(3);
		expect(lines.join("\n")).not.toContain("↓ to manage");
		expect(lines.join("\n")).not.toContain("sessions ");
		expect(lines.join("\n")).toContain("● main");
		expect(lines.join("\n")).toContain("○ general-purpose");
		expect(lines.join("\n")).toContain("1/3");
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(90);
		}

		// With leadingSpacer (afterFooter mode), adds one clean blank breathing line.
		const spaced = renderDockLines(
			createInitialDockState(),
			snapshot,
			90,
			theme,
			{ leadingSpacer: true },
		);
		expect(spaced[0]).toBe("");
		expect(spaced[1]).toContain("● main");
	});

	it("keeps tasks-only collapsed to a single quiet line until focused or pinned", () => {
		const snapshot = buildDockSnapshot(
			[
				makeProvider(
					"tasks",
					"tasks",
					() => [
						{
							id: "task:1",
							kind: "task",
							name: "#1",
							summary: "Wire workflow view",
							status: "open",
						},
					],
					{ getBadge: () => "0/1" },
				),
			],
			{ summary: "" },
		);

		const idleState = createInitialDockState();
		const collapsed = renderDockLines(idleState, snapshot, 80, theme);
		expect(collapsed).toHaveLength(1);
		expect(collapsed[0]).toContain("tasks 0/1");

		const pinned = renderDockLines(
			reduceDockState(idleState, { type: "toggle-pin-tasks" }),
			snapshot,
			80,
			theme,
		);
		expect(pinned.length).toBeGreaterThan(1);
		expect(pinned.join("\n")).toContain("Wire workflow view");
	});
});

describe("pi-dock viewport host", () => {
	it("captures viewport input, renders symmetric main switcher, and switches back to main", () => {
		const theme = createPlainTheme();
		const tui = createFakeTui(20);
		const snapshot = buildDockSnapshot(
			[
				makeProvider("agents", "sessions", () => [
					{
						id: "subagent:r1",
						kind: "agent",
						name: "reviewer",
						summary: "Running tests",
						status: "active",
						live: true,
						canOpenView: true,
					},
				]),
			],
			{ summary: "" },
		);

		let state = reduceDockState(createInitialDockState(), {
			type: "open-view",
			viewId: "subagent:r1",
		});
		const closed = vi.fn();
		const selected = vi.fn();

		const observedInputFocus: boolean[] = [];
		const viewport: DockViewport = {
			renderBody: (_w, height, _theme, ctx) => {
				observedInputFocus.push(ctx?.inputFocused ?? true);
				const out = ["reviewer header", "✓ read src/auth.ts"];
				while (out.length < height) out.push("");
				return out;
			},
			renderHint: () => "j/k scroll · s steer · ↓ switch",
			handleInput: (data) => data === "j",
		};

		const host = createViewportHostComponent({
			tui,
			theme,
			getState: () => state,
			getSnapshot: () => snapshot,
			getActiveViewport: () => viewport,
			onDispatch: (action) => {
				state = reduceDockState(state, action);
			},
			onSelectView: selected,
			onCloseToMain: closed,
		});

		expect(host.capturesViewportInput).toBe(true);
		const rendered = host.render(80);
		expect(observedInputFocus.at(-1)).toBe(true);
		expect(rendered).toHaveLength(20);
		expect(rendered.join("\n")).toContain("reviewer header");
		expect(rendered.join("\n")).toContain("○ main");
		expect(rendered.join("\n")).toContain("● reviewer");

		// Press ↓ (not consumed by viewport) -> focuses switcher on the currently
		// active session (`reviewer`, row 1) and marks viewport input unfocused!
		host.handleInput?.("\x1b[B");
		host.render(80);
		expect(observedInputFocus.at(-1)).toBe(false);
		host.handleInput?.("\x1b[A");
		host.handleInput?.("\r");
		expect(closed).toHaveBeenCalledWith({ keepFocus: true });

		// When opened from the main switcher (`initialSwitcherFocused: true`),
		// focus stays on `reviewer` (row 1) so ↑ + Enter returns straight to main
		// without needing an extra ↓ first.
		closed.mockClear();
		const hostPreserved = createViewportHostComponent({
			tui,
			theme,
			getState: () => state,
			getSnapshot: () => snapshot,
			getActiveViewport: () => viewport,
			initialSwitcherFocused: true,
			onDispatch: (action) => {
				state = reduceDockState(state, action);
			},
			onSelectView: selected,
			onCloseToMain: closed,
		});
		hostPreserved.handleInput?.("\x1b[A");
		hostPreserved.handleInput?.("\r");
		expect(closed).toHaveBeenCalledWith({ keepFocus: true });
	});
});

describe("pi-dock editor bridge", () => {
	function createMockEditor(initial: {
		text?: string;
		line?: number;
		totalLines?: number;
		autocomplete?: boolean;
		historyMovesOnDown?: boolean;
	}) {
		let text = initial.text ?? "";
		let line = initial.line ?? 0;
		const totalLines = initial.totalLines ?? 1;
		const autocomplete = initial.autocomplete ?? false;
		const calls: string[] = [];

		const editor = {
			focused: true,
			getText: () => text,
			setText: (next: string) => {
				text = next;
			},
			getCursor: () => ({ line, col: 0 }),
			isShowingAutocomplete: () => autocomplete,
			render: () => ["───", editor.focused ? `> ${text}▌` : `> ${text}`, "───"],
			invalidate: () => {},
			handleInput: (data: string) => {
				calls.push(data);
				if (data === "\x1b[B") {
					if (initial.historyMovesOnDown) {
						text = "earlier prompt";
					} else if (!autocomplete && line < totalLines - 1) {
						line += 1;
					}
				}
			},
		};
		return { editor: editor as unknown as EditorComponent, calls };
	}

	it("focuses dock on ↓ at bottom boundary without interfering with multiline, history, or autocomplete", () => {
		const focusDock = vi.fn();
		const handleDockInput = vi.fn();
		let focused = false;

		// 1. Autocomplete open -> ↓ must NOT focus dock.
		const auto = createMockEditor({ autocomplete: true });
		const wrappedAuto = wrapEditorWithDockBridge(auto.editor, {
			isDockFocused: () => focused,
			hasDockItems: () => true,
			focusDock,
			handleDockInput,
		});
		wrappedAuto.handleInput?.("\x1b[B");
		expect(focusDock).not.toHaveBeenCalled();

		// 2. Multiline draft on line 0 -> ↓ moves cursor to line 1, does NOT focus dock.
		const multi = createMockEditor({
			text: "line1\nline2",
			line: 0,
			totalLines: 2,
		});
		const wrappedMulti = wrapEditorWithDockBridge(multi.editor, {
			isDockFocused: () => focused,
			hasDockItems: () => true,
			focusDock,
			handleDockInput,
		});
		wrappedMulti.handleInput?.("\x1b[B");
		expect(focusDock).not.toHaveBeenCalled();

		// Now at last line (line 1) -> second ↓ hits bottom boundary and focuses dock!
		wrappedMulti.handleInput?.("\x1b[B");
		expect(focusDock).toHaveBeenCalledTimes(1);

		// 3. History browsing -> ↓ changes text, does NOT focus dock.
		focusDock.mockClear();
		const hist = createMockEditor({ historyMovesOnDown: true });
		const wrappedHist = wrapEditorWithDockBridge(hist.editor, {
			isDockFocused: () => focused,
			hasDockItems: () => true,
			focusDock,
			handleDockInput,
		});
		wrappedHist.handleInput?.("\x1b[B");
		expect(focusDock).not.toHaveBeenCalled();

		// 4. While dock is focused, editor hides its block cursor and routes keys to dock.
		expect(wrappedMulti.render(80)[1]).toContain("▌");
		focused = true;
		expect(wrappedMulti.render(80)[1]).not.toContain("▌");
		wrappedMulti.handleInput?.("j");
		expect(handleDockInput).toHaveBeenCalledWith("j");
	});
});

describe("pi-dock extension integration", () => {
	it("installs below-editor widget, wraps editor factory, and opens viewports on switch", async () => {
		const events = createTestEventBus();
		const lifecycle = new Map<
			string,
			((e: unknown, ctx: ExtensionContext) => void)[]
		>();
		const commands = new Map<
			string,
			{ handler: (args: string, ctx: ExtensionContext) => Promise<void> }
		>();

		const pi = {
			events,
			on(name: string, fn: (e: unknown, ctx: ExtensionContext) => void) {
				const list = lifecycle.get(name) ?? [];
				list.push(fn);
				lifecycle.set(name, list);
			},
			registerCommand(
				name: string,
				def: {
					handler: (args: string, ctx: ExtensionContext) => Promise<void>;
				},
			) {
				commands.set(name, def);
			},
		} as unknown as ExtensionAPI;

		piDockExtension(pi);

		let widgetFactory:
			| ((tui: TUI, theme: Theme) => { render(w: number): string[] })
			| undefined;
		let editorFactory:
			| ((tui: TUI, theme: unknown, kb: unknown) => EditorComponent)
			| undefined;
		const customCalls: unknown[] = [];

		const innerEditor = {
			getText: () => "",
			setText: () => {},
			getCursor: () => ({ line: 0, col: 0 }),
			isShowingAutocomplete: () => false,
			render: () => ["───", "> ", "───"],
			invalidate: () => {},
			handleInput: vi.fn(),
		} as unknown as EditorComponent;
		editorFactory = () => innerEditor;

		const ctx = {
			hasUI: true,
			model: { id: "gpt-6.2-sol", name: "GPT 6.2 Sol" },
			ui: {
				setWidget: vi.fn((key: string, factory: typeof widgetFactory) => {
					if (key === DOCK_WIDGET_KEY) widgetFactory = factory;
				}),
				getEditorComponent: () => editorFactory,
				setEditorComponent: (next: typeof editorFactory) => {
					editorFactory = next;
				},
				custom: vi.fn(
					async (
						factory: (
							tui: TUI,
							theme: Theme,
							kb: unknown,
							done: () => void,
						) => unknown,
					) => {
						let resolve!: () => void;
						const donePromise = new Promise<void>((r) => {
							resolve = r;
						});
						const comp = factory(
							createFakeTui(20),
							createPlainTheme(),
							{},
							resolve,
						);
						customCalls.push({ comp, close: resolve });
						return donePromise;
					},
				),
				notify: vi.fn(),
			},
		} as unknown as ExtensionContext;

		for (const fn of lifecycle.get("session_start") ?? []) {
			fn({}, ctx);
		}
		// Flush microtask that installs editor bridge + emits hostReady.
		await Promise.resolve();

		expect(queryDockHost(events)?.active).toBe(true);
		expect(widgetFactory).toBeDefined();

		const openedViews: string[] = [];
		const disposeProvider = registerDockProvider(
			events,
			makeProvider(
				"agents",
				"sessions",
				() => [
					{
						id: "subagent:run-1",
						kind: "agent",
						name: "reviewer",
						summary: "Checking files",
						status: "active",
						live: true,
						canOpenView: true,
					},
				],
				{
					openViewport: (id) => {
						openedViews.push(id);
						return {
							renderBody: () => [`body for ${id}`],
							handleInput: () => false,
						};
					},
				},
			),
		);
		notifyDockChange(events, "agents");

		const widget = widgetFactory?.(createFakeTui(24), createPlainTheme());
		const initialLines = widget?.render(80) ?? [];
		expect(initialLines.join("\n")).toContain("● main");
		expect(initialLines.join("\n")).toContain("○ reviewer");

		// Step down out of editor with ↓ -> focuses dock -> Enter opens reviewer viewport!
		const wrappedEditor = editorFactory?.(createFakeTui(24), {}, {});
		wrappedEditor?.handleInput?.("\x1b[B");
		wrappedEditor?.handleInput?.("\r");
		await Promise.resolve();

		expect(customCalls).toHaveLength(1);
		expect(openedViews).toEqual(["subagent:run-1"]);

		// Switch back to main via protocol closes overlay cleanly.
		requestDockSwitch(events, MAIN_VIEW_ID);
		await Promise.resolve();

		// When a footer attaches in default afterFooter mode, lines move from
		// the belowEditor widget into the footer slot with zero duplication.
		let renderAfterFooter:
			| ((width: number, theme: Theme) => string[])
			| undefined;
		let detachFooter: (() => void) | undefined;
		const footerRequestRender = vi.fn();
		events.emit(DOCK_CHANNELS.footerAttach, {
			version: DOCK_PROTOCOL_VERSION,
			requestRender: footerRequestRender,
			onAttached(
				renderLines: (width: number, theme: Theme) => string[],
				dispose: () => void,
			) {
				renderAfterFooter = renderLines;
				detachFooter = dispose;
			},
		});
		expect(widget?.render(80)).toEqual([]);
		const footerLines = renderAfterFooter?.(80, createPlainTheme()) ?? [];
		expect(footerLines.join("\n")).toContain("● main");
		expect(footerLines.join("\n")).toContain("○ reviewer");

		detachFooter?.();
		expect(widget?.render(80)?.join("\n")).toContain("● main");

		disposeProvider();
	});
});

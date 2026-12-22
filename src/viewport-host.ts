import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Focusable,
	Key,
	matchesKey,
	type TUI,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { renderDockLines } from "./dock-view.js";
import { type DockViewport, MAIN_VIEW_ID } from "./protocol.js";
import {
	activeViewId,
	type DockSnapshot,
	type DockState,
	type reduceDockState,
	selectedRow,
} from "./state.js";

export interface ViewportHostOptions {
	readonly tui: TUI;
	readonly theme: Theme;
	readonly getState: () => DockState;
	readonly getSnapshot: () => DockSnapshot;
	readonly getActiveViewport: () => DockViewport | undefined;
	readonly onDispatch: (action: Parameters<typeof reduceDockState>[1]) => void;
	readonly onSelectView: (viewId: string) => void;
	readonly onCloseToMain: (options?: { readonly keepFocus?: boolean }) => void;
	readonly initialSwitcherFocused?: boolean;
}

export interface ViewportHostComponent extends Component, Focusable {
	readonly capturesViewportInput: boolean;
	dispose(): void;
}

/**
 * Full-screen (`100% × 100%`) viewport container that keeps the exact visual
 * rhythm of the main Pi session: the active viewport owns the transcript,
 * input box, and status line, and this host appends a clean blank line plus
 * the symmetric session list (with `○ main` at row 0) right below it.
 */
export function createViewportHostComponent(
	options: ViewportHostOptions,
): ViewportHostComponent {
	let switcherFocused = options.initialSwitcherFocused === true;
	let switcherIndex = 0;
	// Pi clears this the moment another component takes the keyboard, and sets
	// it again when that component closes.
	let ownsKeyboard = true;

	function currentSessionRows() {
		return options.getSnapshot().sessionRows;
	}

	function syncSwitcherToActive(): void {
		const rows = currentSessionRows();
		if (rows.length === 0) {
			switcherIndex = 0;
			switcherFocused = false;
			return;
		}
		const currentId = activeViewId(options.getState());
		const activeIdx = rows.findIndex((row) => row.id === currentId);
		switcherIndex = activeIdx >= 0 ? activeIdx : 0;
	}

	if (switcherFocused) {
		syncSwitcherToActive();
	}

	function clampSwitcher(): void {
		const rows = currentSessionRows();
		if (rows.length === 0) {
			switcherIndex = 0;
			switcherFocused = false;
			return;
		}
		switcherIndex = Math.max(0, Math.min(switcherIndex, rows.length - 1));
	}

	function focusSwitcher(): void {
		const rows = currentSessionRows();
		if (rows.length === 0) return;
		const currentId = activeViewId(options.getState());
		// Land on the currently active session row so `↑` moves spatially up to
		// `main` (row 0) and `↓` moves down to the next session below it.
		const activeIdx = rows.findIndex((row) => row.id === currentId);
		switcherIndex = activeIdx >= 0 ? activeIdx : 0;
		switcherFocused = true;
		options.tui.requestRender();
	}

	return {
		get capturesViewportInput(): boolean {
			return true;
		},
		get focused(): boolean {
			return ownsKeyboard;
		},
		set focused(value: boolean) {
			ownsKeyboard = value;
		},
		invalidate(): void {
			// Rendered dynamically from live provider state.
		},
		dispose(): void {
			switcherFocused = false;
		},
		render(width: number): string[] {
			// A dialog opened by another extension takes the keyboard but renders
			// below this full-screen overlay. Drawing nothing uncovers it, so nobody
			// types into, or confirms, a dialog they cannot see.
			if (!ownsKeyboard) return [];
			const safeWidth = Math.max(24, width);
			const totalRows = Math.max(12, options.tui.terminal?.rows ?? 24);
			const state = options.getState();
			const snapshot = options.getSnapshot();
			const viewport = options.getActiveViewport();

			clampSwitcher();

			const switcherState: DockState = {
				...state,
				focused: switcherFocused,
				activeTab: "sessions",
				selectedIndex: switcherIndex,
			};
			const switcherLines = renderDockLines(
				switcherState,
				snapshot,
				safeWidth,
				options.theme,
				{
					forceShowSessions: true,
					leadingSpacer: true,
				},
			);
			const hintLine = viewport?.renderHint
				? truncateToWidth(
						viewport.renderHint(safeWidth, options.theme),
						safeWidth,
					)
				: undefined;

			const chromeRows = (hintLine ? 1 : 0) + switcherLines.length;
			const bodyHeight = Math.max(4, totalRows - chromeRows);

			const rawBody = viewport
				? viewport.renderBody(safeWidth, bodyHeight, options.theme, {
						inputFocused: !switcherFocused,
					})
				: [options.theme.fg("dim", `Loading ${activeViewId(state)}…`)];

			const lines: string[] = [];
			for (let row = 0; row < bodyHeight; row += 1) {
				lines.push(truncateToWidth(rawBody[row] ?? "", safeWidth));
			}
			if (hintLine) lines.push(hintLine);
			for (const line of switcherLines) {
				lines.push(truncateToWidth(line, safeWidth));
			}
			return lines;
		},
		handleInput(data: string): void {
			const snapshot = options.getSnapshot();
			const viewport = options.getActiveViewport();

			if (switcherFocused) {
				const rows = snapshot.sessionRows;
				if (matchesKey(data, Key.escape)) {
					switcherFocused = false;
					options.tui.requestRender();
					return;
				}
				if (matchesKey(data, Key.up) || data === "k") {
					if (switcherIndex <= 0) {
						switcherFocused = false;
					} else {
						switcherIndex -= 1;
					}
					options.tui.requestRender();
					return;
				}
				if (matchesKey(data, Key.down) || data === "j") {
					if (rows.length > 0) {
						switcherIndex = Math.min(rows.length - 1, switcherIndex + 1);
					}
					options.tui.requestRender();
					return;
				}
				if (matchesKey(data, Key.enter)) {
					const target = selectedRow(
						{
							...options.getState(),
							focused: true,
							activeTab: "sessions",
							selectedIndex: switcherIndex,
						},
						snapshot,
					);
					if (!target || target.id === MAIN_VIEW_ID) {
						// Preserve switcher focus on `main` (row 0) so flipping back and
						// forth between sessions never loses focus or selection.
						switcherFocused = false;
						options.onCloseToMain({ keepFocus: true });
						return;
					}
					if (target.id === activeViewId(options.getState())) {
						// Pressing Enter on the already-active session drops focus cleanly
						// into its input box.
						switcherFocused = false;
						options.tui.requestRender();
						return;
					}
					// Keep switcher focused on the newly selected session so you can
					// keep browsing with ↑/↓ + Enter without re-entering the switcher.
					options.onSelectView(target.id);
					return;
				}
				return;
			}

			// Let the active subagent/workflow viewport consume keys first.
			if (viewport?.handleInput(data)) {
				options.tui.requestRender();
				return;
			}

			if (matchesKey(data, Key.down)) {
				focusSwitcher();
				return;
			}
			if (matchesKey(data, Key.escape)) {
				const stack = options.getState().viewStack;
				if (stack.length > 2) {
					options.onDispatch({ type: "pop-view" });
				} else {
					options.onCloseToMain();
				}
			}
		},
	};
}

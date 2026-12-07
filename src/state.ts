import { type DockItem, type DockProvider, MAIN_VIEW_ID } from "./protocol.js";

export type DockSectionTab = "sessions" | "tasks";

export interface MainSessionRow {
	readonly id: typeof MAIN_VIEW_ID;
	readonly kind: "main";
	readonly name: "main";
	readonly summary: string;
	readonly metaRight?: string;
}

export type DockRow =
	| MainSessionRow
	| {
			readonly id: string;
			readonly kind: DockItem["kind"];
			readonly providerId: string;
			readonly item: DockItem;
	  };

export interface DockSnapshot {
	readonly sessionRows: readonly DockRow[];
	readonly taskRows: readonly DockRow[];
	readonly hasLiveSessions: boolean;
	readonly hasTasks: boolean;
	readonly taskBadge?: string;
	readonly taskSectionHints: readonly string[];
	readonly sessionSectionHints: readonly string[];
}

export interface DockState {
	readonly focused: boolean;
	readonly activeTab: DockSectionTab;
	readonly selectedIndex: number;
	readonly pinnedTasks: boolean;
	/** Navigation stack of open viewports; top is active (`"main"` when at root). */
	readonly viewStack: readonly string[];
}

export type DockAction =
	| { readonly type: "focus"; readonly snapshot: DockSnapshot }
	| { readonly type: "blur" }
	| {
			readonly type: "move";
			readonly delta: number;
			readonly snapshot: DockSnapshot;
	  }
	| { readonly type: "switch-tab"; readonly snapshot: DockSnapshot }
	| {
			readonly type: "select-tab";
			readonly tab: DockSectionTab;
			readonly snapshot: DockSnapshot;
	  }
	| { readonly type: "toggle-pin-tasks" }
	| {
			readonly type: "open-view";
			readonly viewId: string;
			readonly push?: boolean;
	  }
	| { readonly type: "pop-view" }
	| { readonly type: "return-main"; readonly keepFocus?: boolean }
	| { readonly type: "reconcile"; readonly snapshot: DockSnapshot };

export function createInitialDockState(): DockState {
	return {
		focused: false,
		activeTab: "sessions",
		selectedIndex: 0,
		pinnedTasks: false,
		viewStack: [MAIN_VIEW_ID],
	};
}

export function activeViewId(state: DockState): string {
	return state.viewStack.at(-1) ?? MAIN_VIEW_ID;
}

export function isAtMainView(state: DockState): boolean {
	return activeViewId(state) === MAIN_VIEW_ID;
}

export function buildDockSnapshot(
	providers: readonly DockProvider[],
	mainSummary: { readonly summary: string; readonly metaRight?: string },
): DockSnapshot {
	const sorted = [...providers].sort((a, b) => a.priority - b.priority);
	const sessionItems: DockRow[] = [];
	const taskItems: DockRow[] = [];
	const taskSectionHints: string[] = [];
	const sessionSectionHints: string[] = [];
	let taskBadge: string | undefined;

	for (const provider of sorted) {
		let items: readonly DockItem[];
		try {
			items = provider.getItems();
		} catch {
			items = [];
		}
		if (provider.section === "tasks") {
			if (!taskBadge && provider.getBadge) {
				try {
					taskBadge = provider.getBadge();
				} catch {
					// Ignore failing badge providers so the dock never crashes.
				}
			}
			if (provider.sectionHints) {
				taskSectionHints.push(...provider.sectionHints);
			}
			for (const item of items) {
				taskItems.push({
					id: item.id,
					kind: item.kind,
					providerId: provider.id,
					item,
				});
			}
		} else {
			if (provider.sectionHints) {
				sessionSectionHints.push(...provider.sectionHints);
			}
			for (const item of items) {
				sessionItems.push({
					id: item.id,
					kind: item.kind,
					providerId: provider.id,
					item,
				});
			}
		}
	}

	const hasLiveSessions = sessionItems.some(
		(row) => row.kind !== "main" && (row.item.live ?? false),
	);
	const mainRow: MainSessionRow = {
		id: MAIN_VIEW_ID,
		kind: "main",
		name: "main",
		summary: mainSummary.summary,
		...(mainSummary.metaRight ? { metaRight: mainSummary.metaRight } : {}),
	};

	const sessionRows: DockRow[] =
		sessionItems.length > 0 ? [mainRow, ...sessionItems] : [];

	return {
		sessionRows,
		taskRows: taskItems,
		hasLiveSessions,
		hasTasks: taskItems.length > 0,
		...(taskBadge ? { taskBadge } : {}),
		taskSectionHints,
		sessionSectionHints,
	};
}

export function visibleRowsForTab(
	tab: DockSectionTab,
	snapshot: DockSnapshot,
): readonly DockRow[] {
	return tab === "tasks" ? snapshot.taskRows : snapshot.sessionRows;
}

export function hasAnyDockContent(snapshot: DockSnapshot): boolean {
	return snapshot.sessionRows.length > 0 || snapshot.taskRows.length > 0;
}

export function shouldRenderBelowEditor(
	state: DockState,
	snapshot: DockSnapshot,
): boolean {
	if (!hasAnyDockContent(snapshot)) return false;
	if (state.focused) return true;
	if (snapshot.hasLiveSessions || snapshot.sessionRows.length > 0) return true;
	if (snapshot.hasTasks) return true;
	return false;
}

function resolveTab(
	preferred: DockSectionTab,
	snapshot: DockSnapshot,
): DockSectionTab {
	if (preferred === "tasks" && snapshot.hasTasks) return "tasks";
	if (preferred === "sessions" && snapshot.sessionRows.length > 0) {
		return "sessions";
	}
	if (snapshot.sessionRows.length > 0) return "sessions";
	if (snapshot.hasTasks) return "tasks";
	return preferred;
}

function clampIndex(index: number, length: number): number {
	if (length <= 0) return 0;
	return Math.max(0, Math.min(index, length - 1));
}

export function reduceDockState(
	state: DockState,
	action: DockAction,
): DockState {
	switch (action.type) {
		case "focus": {
			if (!hasAnyDockContent(action.snapshot)) return state;
			const tab = resolveTab(state.activeTab, action.snapshot);
			const rows = visibleRowsForTab(tab, action.snapshot);
			// When focusing from main with running subagents/workflows, land directly
			// on the first non-main item so `↓` + `Enter` is a two-key switch.
			const defaultIndex =
				tab === "sessions" && isAtMainView(state) && rows.length > 1 ? 1 : 0;
			return {
				...state,
				focused: true,
				activeTab: tab,
				selectedIndex: clampIndex(defaultIndex, rows.length),
			};
		}
		case "blur": {
			if (!state.focused) return state;
			return { ...state, focused: false };
		}
		case "move": {
			const rows = visibleRowsForTab(state.activeTab, action.snapshot);
			if (rows.length === 0) return { ...state, focused: false };
			const next = state.selectedIndex + action.delta;
			// Stepping up past the first item returns focus cleanly into the prompt.
			if (next < 0) {
				return { ...state, focused: false, selectedIndex: 0 };
			}
			return {
				...state,
				selectedIndex: clampIndex(next, rows.length),
			};
		}
		case "switch-tab": {
			const bothAvailable =
				action.snapshot.sessionRows.length > 0 && action.snapshot.hasTasks;
			if (!bothAvailable) return state;
			const nextTab: DockSectionTab =
				state.activeTab === "sessions" ? "tasks" : "sessions";
			const rows = visibleRowsForTab(nextTab, action.snapshot);
			return {
				...state,
				activeTab: nextTab,
				selectedIndex: clampIndex(0, rows.length),
			};
		}
		case "select-tab": {
			const tab = resolveTab(action.tab, action.snapshot);
			const rows = visibleRowsForTab(tab, action.snapshot);
			return {
				...state,
				activeTab: tab,
				selectedIndex: clampIndex(0, rows.length),
			};
		}
		case "toggle-pin-tasks": {
			return { ...state, pinnedTasks: !state.pinnedTasks };
		}
		case "open-view": {
			if (action.viewId === MAIN_VIEW_ID) {
				return {
					...state,
					focused: false,
					viewStack: [MAIN_VIEW_ID],
				};
			}
			const current = activeViewId(state);
			if (current === action.viewId) {
				return { ...state, focused: false };
			}
			const stack = action.push
				? [...state.viewStack, action.viewId]
				: [MAIN_VIEW_ID, action.viewId];
			return {
				...state,
				focused: false,
				viewStack: stack,
			};
		}
		case "pop-view": {
			if (state.viewStack.length <= 1) {
				return { ...state, focused: false, viewStack: [MAIN_VIEW_ID] };
			}
			return {
				...state,
				focused: false,
				viewStack: state.viewStack.slice(0, -1),
			};
		}
		case "return-main": {
			return {
				...state,
				focused: action.keepFocus === true,
				activeTab: "sessions",
				selectedIndex: 0,
				viewStack: [MAIN_VIEW_ID],
			};
		}
		case "reconcile": {
			if (!hasAnyDockContent(action.snapshot)) {
				return {
					...state,
					focused: false,
					selectedIndex: 0,
				};
			}
			const tab = resolveTab(state.activeTab, action.snapshot);
			const rows = visibleRowsForTab(tab, action.snapshot);
			return {
				...state,
				activeTab: tab,
				selectedIndex: clampIndex(state.selectedIndex, rows.length),
			};
		}
	}
}

export function selectedRow(
	state: DockState,
	snapshot: DockSnapshot,
): DockRow | undefined {
	const rows = visibleRowsForTab(state.activeTab, snapshot);
	return rows[state.selectedIndex];
}

export function findProviderForRow(
	providers: readonly DockProvider[],
	row: DockRow,
): DockProvider | undefined {
	if (row.kind === "main") return undefined;
	return providers.find((provider) => provider.id === row.providerId);
}

export function findProviderForItemId(
	providers: readonly DockProvider[],
	itemId: string,
): { readonly provider: DockProvider; readonly item: DockItem } | undefined {
	for (const provider of providers) {
		let items: readonly DockItem[];
		try {
			items = provider.getItems();
		} catch {
			items = [];
		}
		const match = items.find((item) => item.id === itemId);
		if (match) return { provider, item: match };
	}
	return undefined;
}

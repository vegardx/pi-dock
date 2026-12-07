import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { DockItemProgress, DockItemStatus } from "./protocol.js";
import {
	activeViewId,
	type DockRow,
	type DockSnapshot,
	type DockState,
	shouldRenderBelowEditor,
	visibleRowsForTab,
} from "./state.js";

const PROGRESS_BAR_WIDTH = 10;
const MAX_VISIBLE_ROWS = 6;
const MIN_NAME_COL = 12;
const MAX_NAME_COL = 22;

function statusColor(status: DockItemStatus): ThemeColor {
	switch (status) {
		case "active":
			return "accent";
		case "waiting":
			return "warning";
		case "done":
			return "success";
		case "failed":
			return "error";
		case "open":
		case "blocked":
			return "dim";
	}
}

export function formatProgressBar(
	progress: DockItemProgress,
	theme: Theme,
): string {
	const total = Math.max(1, progress.total);
	const done = Math.max(0, Math.min(progress.done, total));
	const filled = Math.round((done / total) * PROGRESS_BAR_WIDTH);
	const empty = Math.max(0, PROGRESS_BAR_WIDTH - filled);
	const bar = `${theme.fg("accent", "█".repeat(filled))}${theme.fg("dim", "░".repeat(empty))}`;
	return `[${bar}] ${done}/${total}`;
}

function padToWidth(text: string, targetWidth: number): string {
	const clipped = truncateToWidth(text, targetWidth);
	const pad = Math.max(0, targetWidth - visibleWidth(clipped));
	return `${clipped}${" ".repeat(pad)}`;
}

function composeTwoColumns(left: string, right: string, width: number): string {
	if (width <= 0) return "";
	if (!right) return truncateToWidth(left, width);
	const rightW = visibleWidth(right);
	if (rightW + 2 >= width) {
		return truncateToWidth(left, width);
	}
	const maxLeft = Math.max(0, width - rightW - 2);
	const clippedLeft = truncateToWidth(left, maxLeft);
	const gap = Math.max(2, width - visibleWidth(clippedLeft) - rightW);
	return truncateToWidth(`${clippedLeft}${" ".repeat(gap)}${right}`, width);
}

function computeNameColWidth(rows: readonly DockRow[]): number {
	let longest = MIN_NAME_COL;
	for (const row of rows) {
		const name = row.kind === "main" ? row.name : row.item.name;
		longest = Math.max(longest, visibleWidth(name));
	}
	return Math.min(MAX_NAME_COL, longest);
}

function renderDockRow(
	row: DockRow,
	options: {
		readonly width: number;
		readonly nameCol: number;
		readonly isCurrentView: boolean;
		readonly isSelected: boolean;
		readonly focused: boolean;
		readonly theme: Theme;
	},
): string {
	const { width, nameCol, isCurrentView, isSelected, focused, theme } = options;
	const prefix =
		focused && isSelected
			? theme.fg("accent", "▸ ")
			: isCurrentView
				? theme.fg("text", "● ")
				: row.kind === "main"
					? theme.fg("dim", "○ ")
					: theme.fg(statusColor(row.item.status), "○ ");

	if (row.kind === "main") {
		const styledName = isCurrentView
			? theme.bold(theme.fg("text", "main"))
			: theme.fg("muted", "main");
		const summary = row.summary ? `  ${theme.fg("dim", row.summary)}` : "";
		const left = `${prefix}${styledName}${summary}`;
		const right = row.metaRight ? theme.fg("dim", row.metaRight) : "";
		const line = composeTwoColumns(left, right, width);
		return focused && isSelected ? theme.bg("selectedBg", line) : line;
	}

	const { item } = row;
	const nameColor: ThemeColor = isCurrentView
		? "text"
		: item.status === "waiting"
			? "warning"
			: item.status === "failed"
				? "error"
				: item.status === "done"
					? "success"
					: item.status === "active"
						? "muted"
						: "dim";
	const rawName = padToWidth(item.name, nameCol);
	const styledName = isCurrentView
		? theme.bold(theme.fg(nameColor, rawName))
		: theme.fg(nameColor, rawName);

	const progressPart = item.progress
		? `${formatProgressBar(item.progress, theme)}  `
		: "";
	const summaryColor: ThemeColor =
		item.status === "waiting"
			? "warning"
			: item.status === "failed"
				? "error"
				: isCurrentView || (focused && isSelected)
					? "text"
					: "dim";
	const summaryPart = item.summary ? theme.fg(summaryColor, item.summary) : "";
	const left = `${prefix}${styledName}  ${progressPart}${summaryPart}`;
	const right = item.metaRight ? theme.fg("dim", item.metaRight) : "";
	const line = composeTwoColumns(left, right, width);
	return focused && isSelected ? theme.bg("selectedBg", line) : line;
}

function renderSectionHeader(
	state: DockState,
	snapshot: DockSnapshot,
	width: number,
	theme: Theme,
): string | undefined {
	const hasBoth = snapshot.sessionRows.length > 0 && snapshot.hasTasks;

	// When only sessions/workflows exist, show no header chrome at all — just
	// the clean rows with a single blank breathing line above them.
	if (!snapshot.hasTasks) {
		return undefined;
	}

	const taskLabel = snapshot.taskBadge
		? `tasks ${snapshot.taskBadge}`
		: `tasks ${snapshot.taskRows.length}`;

	if (!state.focused) {
		return truncateToWidth(
			theme.fg(hasBoth ? "dim" : "muted", taskLabel),
			width,
		);
	}

	if (!hasBoth) {
		const hints = [...snapshot.taskSectionHints, "enter open", "esc back"].join(
			" · ",
		);
		return composeTwoColumns(
			theme.fg("muted", taskLabel),
			theme.fg("dim", hints),
			width,
		);
	}

	const sessionsTab =
		state.activeTab === "sessions"
			? theme.bold(theme.fg("text", "sessions"))
			: theme.fg("dim", "sessions");
	const tasksTab =
		state.activeTab === "tasks"
			? theme.bold(theme.fg("text", taskLabel))
			: theme.fg("dim", taskLabel);
	const sectionHints =
		state.activeTab === "tasks"
			? snapshot.taskSectionHints
			: snapshot.sessionSectionHints;
	const hints = ["tab switch", ...sectionHints, "enter open", "esc back"].join(
		" · ",
	);
	return composeTwoColumns(
		`${sessionsTab}  ${tasksTab}`,
		theme.fg("dim", hints),
		width,
	);
}

function sliceWindow<T>(
	items: readonly T[],
	selectedIndex: number,
	maxRows: number,
): { readonly rows: readonly T[]; readonly offset: number } {
	if (items.length <= maxRows) {
		return { rows: items, offset: 0 };
	}
	const start = Math.max(
		0,
		Math.min(selectedIndex - Math.floor(maxRows / 2), items.length - maxRows),
	);
	return { rows: items.slice(start, start + maxRows), offset: start };
}

/**
 * Render the below-input live session / task deck.
 * Returns `[]` when completely idle (zero vertical footprint).
 */
export function renderDockLines(
	state: DockState,
	snapshot: DockSnapshot,
	width: number,
	theme: Theme,
	options?: {
		readonly forceShowSessions?: boolean;
		readonly leadingSpacer?: boolean;
	},
): string[] {
	const safeWidth = Math.max(24, width);
	if (
		!options?.forceShowSessions &&
		!shouldRenderBelowEditor(state, snapshot)
	) {
		return [];
	}

	const lines: string[] = [];
	if (options?.leadingSpacer) {
		lines.push("");
	}
	const currentView = activeViewId(state);

	// When unfocused and only tasks exist (no sessions/workflows), stay a quiet
	// 1-line bar unless pinned open so we never steal vertical space while idle.
	if (
		!state.focused &&
		!options?.forceShowSessions &&
		snapshot.sessionRows.length === 0 &&
		snapshot.hasTasks &&
		!state.pinnedTasks
	) {
		const header = renderSectionHeader(state, snapshot, safeWidth, theme);
		if (header) lines.push(header);
		return lines;
	}

	const tab = options?.forceShowSessions
		? "sessions"
		: state.activeTab === "sessions" &&
				snapshot.sessionRows.length === 0 &&
				snapshot.hasTasks
			? "tasks"
			: state.activeTab === "tasks" &&
					!snapshot.hasTasks &&
					snapshot.sessionRows.length > 0
				? "sessions"
				: state.activeTab;
	const rows = visibleRowsForTab(tab, snapshot);

	const header = options?.forceShowSessions
		? undefined
		: renderSectionHeader(state, snapshot, safeWidth, theme);
	if (header) lines.push(header);

	if (rows.length === 0) {
		return lines;
	}

	const nameCol = computeNameColWidth(rows);
	const { rows: windowed, offset } = sliceWindow(
		rows,
		state.selectedIndex,
		MAX_VISIBLE_ROWS,
	);
	for (let i = 0; i < windowed.length; i += 1) {
		const row = windowed[i];
		if (!row) continue;
		const absoluteIndex = offset + i;
		lines.push(
			renderDockRow(row, {
				width: safeWidth,
				nameCol,
				isCurrentView: row.id === currentView,
				isSelected: absoluteIndex === state.selectedIndex,
				focused: state.focused,
				theme,
			}),
		);
	}

	if (rows.length > MAX_VISIBLE_ROWS) {
		const shownStart = offset + 1;
		const shownEnd = offset + windowed.length;
		lines.push(
			truncateToWidth(
				`    ${theme.fg("dim", `${shownStart}–${shownEnd} of ${rows.length}`)}`,
				safeWidth,
			),
		);
	}

	return lines;
}

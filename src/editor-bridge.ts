import { type EditorComponent, Key, matchesKey } from "@earendil-works/pi-tui";

export interface EditorDockBridge {
	readonly isDockFocused: () => boolean;
	readonly hasDockItems: () => boolean;
	readonly focusDock: () => void;
	readonly handleDockInput: (data: string) => void;
}

interface InspectableEditor extends EditorComponent {
	focused?: boolean;
	getCursor?(): { readonly line: number; readonly col: number };
	isShowingAutocomplete?(): boolean;
}

/**
 * Wrap any Pi `EditorComponent` (default `CustomEditor`, `GhostEditor`, etc.)
 * via a transparent `Proxy` so:
 * - all existing editor properties, callbacks, ghost text, autocomplete, and
 *   prompt history keep working untouched;
 * - pressing `↓` at the bottom boundary of the editor (a no-op in the editor)
 *   steps focus cleanly down into the below-input dock when items exist;
 * - while the dock is focused, keystrokes route to the dock until `↑` past the
 *   top row or `Esc` returns focus to the editor.
 */
export function wrapEditorWithDockBridge(
	inner: EditorComponent,
	bridge: EditorDockBridge,
): EditorComponent {
	const inspectable = inner as InspectableEditor;

	function handleInput(data: string): void {
		if (bridge.isDockFocused()) {
			bridge.handleDockInput(data);
			return;
		}

		if (!matchesKey(data, Key.down) || !bridge.hasDockItems()) {
			inner.handleInput?.(data);
			return;
		}

		const wasAutocomplete = inspectable.isShowingAutocomplete?.() ?? false;
		const beforeText = inner.getText();
		const beforeCursor = inspectable.getCursor?.();

		inner.handleInput?.(data);

		if (wasAutocomplete) return;
		const afterText = inner.getText();
		const afterCursor = inspectable.getCursor?.();

		const textUnchanged = afterText === beforeText;
		const cursorUnchanged =
			beforeCursor === undefined ||
			afterCursor === undefined ||
			(afterCursor.line === beforeCursor.line &&
				afterCursor.col === beforeCursor.col);

		if (textUnchanged && cursorUnchanged) {
			bridge.focusDock();
		}
	}

	function render(width: number): readonly string[] {
		if (!bridge.isDockFocused() || typeof inspectable.focused !== "boolean") {
			return inner.render(width);
		}
		// Temporarily suppress the editor's block cursor while focus lives in the
		// below-input dock so only the dock row is visibly focused.
		const previous = inspectable.focused;
		inspectable.focused = false;
		try {
			return inner.render(width);
		} finally {
			inspectable.focused = previous;
		}
	}

	return new Proxy(inner, {
		get(target, prop, receiver) {
			if (prop === "handleInput") return handleInput;
			if (prop === "render") return render;
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
		set(target, prop, value, receiver) {
			return Reflect.set(target, prop, value, receiver);
		},
	});
}

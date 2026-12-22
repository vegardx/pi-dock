import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	type Terminal,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import {
	buildDockSnapshot,
	createInitialDockState,
	reduceDockState,
} from "../src/state.js";
import { createViewportHostComponent } from "../src/viewport-host.js";

const theme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

const terminal = new Proxy(
	{ columns: 80, rows: 24, kittyProtocolActive: false },
	{
		get: (target, key) =>
			key in target ? target[key as keyof typeof target] : () => {},
	},
) as unknown as Terminal;

/** Exposes the frame Pi would draw, overlays included. */
class ScreenTui extends TuiMainScreen {
	screen(): string {
		return this.compositeOverlays([...this.render(80)], 80, 24).join("\n");
	}
}

function pane(label: string, input: string[]): Component {
	return {
		render: () => [label],
		invalidate() {},
		handleInput: (data: string) => {
			input.push(data);
		},
	};
}

describe("a dialog opened while a viewport covers the screen", () => {
	it("is uncovered while it has the keyboard, and the viewport returns after", () => {
		const tui = new ScreenTui(terminal, false);
		const editorSlot = new Container();
		const editor = pane("EDITOR", []);
		editorSlot.addChild(editor);
		tui.addChild(editorSlot);
		tui.setFocus(editor);

		const typed: string[] = [];
		const state = reduceDockState(createInitialDockState(), {
			type: "open-view",
			viewId: "a",
		});
		const host = createViewportHostComponent({
			tui,
			theme,
			getState: () => state,
			getSnapshot: () => buildDockSnapshot([], { summary: "main" }),
			getActiveViewport: () => ({
				renderBody: () => ["SUBAGENT"],
				handleInput: (data) => {
					typed.push(data);
					return true;
				},
			}),
			onDispatch() {},
			onSelectView() {},
			onCloseToMain() {},
		});
		tui.showOverlay(host, {
			width: "100%",
			maxHeight: "100%",
			anchor: "top-left",
		});
		const type = (data: string) =>
			tui.getFocusedComponent()?.handleInput?.(data);

		expect(tui.screen()).toContain("SUBAGENT");
		type("h");
		expect(typed).toEqual(["h"]);

		const answers: string[] = [];
		const dialog = pane("Approve deploy?", answers);
		editorSlot.clear();
		editorSlot.addChild(dialog);
		tui.setFocus(dialog);
		expect(tui.screen()).toContain("Approve deploy?");
		expect(tui.screen()).not.toContain("SUBAGENT");
		type("y");
		expect(answers).toEqual(["y"]);
		expect(typed).toEqual(["h"]);

		editorSlot.clear();
		editorSlot.addChild(editor);
		tui.setFocus(editor);
		expect(tui.screen()).toContain("SUBAGENT");
		type("i");
		expect(typed).toEqual(["h", "i"]);
	});
});

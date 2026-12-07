export { formatProgressBar, renderDockLines } from "./dock-view.js";
export {
	type EditorDockBridge,
	wrapEditorWithDockBridge,
} from "./editor-bridge.js";
export { DOCK_WIDGET_KEY, default } from "./extension.js";
export {
	DOCK_CHANNELS,
	DOCK_PROTOCOL_VERSION,
	type DockHostInfo,
	type DockHostQueryPayload,
	type DockItem,
	type DockItemAction,
	type DockItemKind,
	type DockItemProgress,
	type DockItemStatus,
	type DockNotifyPayload,
	type DockProvider,
	type DockProviderSection,
	type DockRegisterProviderPayload,
	type DockSwitchViewPayload,
	type DockViewport,
	type DockViewportHostContext,
	MAIN_VIEW_ID,
	notifyDockChange,
	queryDockHost,
	registerDockProvider,
	requestDockSwitch,
} from "./protocol.js";
export {
	activeViewId,
	buildDockSnapshot,
	createInitialDockState,
	type DockAction,
	type DockRow,
	type DockSectionTab,
	type DockSnapshot,
	type DockState,
	findProviderForItemId,
	findProviderForRow,
	hasAnyDockContent,
	isAtMainView,
	type MainSessionRow,
	reduceDockState,
	selectedRow,
	shouldRenderBelowEditor,
	visibleRowsForTab,
} from "./state.js";
export {
	createViewportHostComponent,
	type ViewportHostComponent,
	type ViewportHostOptions,
} from "./viewport-host.js";

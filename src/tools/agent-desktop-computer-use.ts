// Nakata Computer Use tools backed by the official agent-desktop CLI.
// Runtime/sandbox/validation live in ./agent-desktop-runtime.ts; physical pointer,
// hover, drag, screenshot, and cursor overlay tools live in ./agent-desktop-pointer.ts.
import type { Tool } from "./types.ts";
import { createComputerPointerTools } from "./agent-desktop-pointer.ts";
import {
	type ComputerAction,
	type ComputerCommandResult,
	type ComputerToolOptions,
	MAX_APP_CHARS,
	MAX_TEXT_CHARS,
	addFlag,
	appendWaitForFlags,
	bounded,
	boundedInteger,
	commonArgs,
	defineTool,
	executeArgs,
	getSessionSandbox,
	nonEmptyString,
	nonEmptyStringAllowEmpty,
	optionalSandboxName,
	optionalString,
	parseCommandResult,
	runRaw,
	setSessionSandbox,
	validateApp,
	validateKeyCombo,
	validateOptionalWindowId,
	validateRef,
	validateSandboxName,
} from "./agent-desktop-runtime.ts";

export {
	addFlag,
	bounded,
	boundedInteger,
	commonArgs,
	defineTool,
	executeArgs,
	getSessionSandbox,
	nonEmptyString,
	nonEmptyStringAllowEmpty,
	optionalSandboxName,
	optionalString,
	parseCommandResult,
	runRaw,
	setSessionSandbox,
	validateSandboxName,
	type ComputerAction,
	type ComputerCommandResult,
	type ComputerToolOptions,
};

function oneOfWaitPredicate(value: unknown): string {
	const result = nonEmptyString(value, "predicate", 32);
	if (!["exists", "enabled", "visible", "actionable", "value"].includes(result)) {
		throw new Error("unsupported wait predicate");
	}
	return result;
}

export function createComputerUseTools(options: ComputerToolOptions = {}): Tool[] {
	const { hover, drag, pointer, screenshot, cursorOverlay } = createComputerPointerTools(options);

	const status = defineTool(
		"ComputerStatus",
		"Read Agent Desktop health and platform permission states. This does not change desktop state.",
		{},
		[],
		true,
		(input, ctx, opts) => executeArgs([...commonArgs(ctx, input), "status"], ctx, opts),
		options,
	);

	const listApps = defineTool(
		"ComputerListApps",
		"List running desktop applications, optionally filtered by app name. Returns display names and bundle identifiers; does not open or close apps.",
		{
			app: { type: "string", maxLength: MAX_APP_CHARS, description: "Optional application name or bundle id filter." },
		},
		[],
		true,
		(input, ctx, opts) => {
			const args = [...commonArgs(ctx, input), "list-apps"];
			addFlag(args, "--app", optionalString(input.app, "app", MAX_APP_CHARS));
			return executeArgs(args, ctx, opts);
		},
		options,
	);

	const listWindows = defineTool(
		"ComputerListWindows",
		"List desktop windows and their accessible status. Use app to limit results; window titles can contain user data.",
		{
			app: { type: "string", maxLength: MAX_APP_CHARS, description: "Optional application name or bundle id filter." },
		},
		[],
		true,
		(input, ctx, opts) => {
			const args = [...commonArgs(ctx, input), "list-windows"];
			addFlag(args, "--app", optionalString(input.app, "app", MAX_APP_CHARS));
			return executeArgs(args, ctx, opts);
		},
		options,
	);

	const listSurfaces = defineTool(
		"ComputerListSurfaces",
		"List accessibility surfaces (window, menu, sheet, popover, alert) for one app. Useful after a menu or dialog appears.",
		{
			app: { type: "string", maxLength: MAX_APP_CHARS, description: "Optional app display name or bundle id filter." },
		},
		[],
		true,
		(input, ctx, opts) => {
			const args = [...commonArgs(ctx, input), "list-surfaces"];
			addFlag(args, "--app", optionalString(input.app, "app", MAX_APP_CHARS));
			return executeArgs(args, ctx, opts);
		},
		options,
	);

	const snapshot = defineTool(
		"ComputerSnapshot",
		"Read the native accessibility tree for one named app or bundle id. Use this first, then use only its qualified @snapshot:eN refs. After any UI change, take a fresh snapshot; refs are snapshot-scoped. No screenshots, focus changes, or physical mouse input.",
		{
			app: { type: "string", maxLength: MAX_APP_CHARS, description: "Required app display name or bundle id; scope observations to one app." },
			windowId: { type: "string", description: "Optional exact window id (w-...) from ComputerListWindows." },
			maxDepth: { type: "number", description: "Accessibility tree depth, 1-12 (default 6)." },
			interactiveOnly: { type: "boolean", description: "Return only actionable elements (default true)." },
			compact: { type: "boolean", description: "Collapse unnamed single-child wrappers (default true)." },
			skeleton: { type: "boolean", description: "Return a shallow tree with child counts for large apps." },
			rootRef: { type: "string", description: "Optional qualified ref to inspect only a subtree from the same snapshot." },
			timeoutMs: { type: "number", description: "Observation timeout, 1,000-30,000ms (default 10,000)." },
			waitFor: { type: "string", maxLength: 512, description: "Optional role:text selector to wait for before returning the snapshot." },
			waitForGone: { type: "string", maxLength: 512, description: "Optional role:text selector to wait to disappear before returning the snapshot." },
			waitTimeoutMs: { type: "number", description: "Wait selector budget, 1,000-30,000ms (default 30,000)." },
		},
		["app"],
		true,
		(input, ctx, opts) => {
			const app = validateApp(input);
			const windowId = validateOptionalWindowId(input.windowId);
			const depth = boundedInteger(input.maxDepth, "maxDepth", 6, 1, 12);
			const timeout = boundedInteger(input.timeoutMs, "timeoutMs", 10_000, 1_000, 30_000);
			const args = [
				...commonArgs(ctx, input),
				"snapshot",
				"--app",
				app,
				"--max-depth",
				String(depth),
				"--timeout-ms",
				String(timeout),
			];
			if (windowId) args.push("--window-id", windowId);
			if (input.interactiveOnly !== false) args.push("--interactive-only");
			if (input.compact !== false) args.push("--compact");
			if (input.skeleton === true) args.push("--skeleton");
			addFlag(args, "--root", input.rootRef === undefined ? undefined : validateRef(input.rootRef));
			const waitTimeout = appendWaitForFlags(args, input, true);
			return executeArgs(args, ctx, opts, timeout + waitTimeout + 5_000);
		},
		options,
	);

	const find = defineTool(
		"ComputerFind",
		"Find native accessibility elements by role, name, value, text or description within one app. Use narrow filters, then act on a fresh qualified ref.",
		{
			app: { type: "string", maxLength: MAX_APP_CHARS, description: "Required app display name or bundle id." },
			windowId: { type: "string", description: "Optional exact window id (w-...)." },
			role: { type: "string", maxLength: 128, description: "Accessibility role, e.g. button, textfield, checkbox." },
			name: { type: "string", maxLength: 512, description: "Accessible element name." },
			text: { type: "string", maxLength: 512, description: "Text contained in element name, value, title or description." },
			value: { type: "string", maxLength: 512, description: "Current element value." },
			exact: { type: "boolean", description: "Require exact case-insensitive name/value matches." },
			limit: { type: "number", description: "Maximum results, 1-50 (default 20)." },
		},
		["app"],
		true,
		(input, ctx, opts) => {
			const args = [...commonArgs(ctx, input), "find", "--app", validateApp(input)];
			addFlag(args, "--window-id", validateOptionalWindowId(input.windowId));
			for (const key of ["role", "name", "text", "value"] as const) {
				addFlag(args, `--${key}`, optionalString(input[key], key, 512));
			}
			if (input.exact === true) args.push("--exact");
			args.push("--limit", String(boundedInteger(input.limit, "limit", 20, 1, 50)));
			return executeArgs(args, ctx, opts);
		},
		options,
	);

	const get = defineTool(
		"ComputerGet",
		"Read one accessible element property (text, value, title, bounds, role or states). Requires a fresh snapshot-qualified ref.",
		{
			ref: { type: "string", description: "Snapshot-qualified element ref." },
			property: {
				type: "string",
				enum: ["text", "value", "title", "bounds", "role", "states"],
				description: "Property to read (default text).",
			},
		},
		["ref"],
		true,
		(input, ctx, opts) => {
			const args = [...commonArgs(ctx, input), "get", validateRef(input.ref)];
			const property = optionalString(input.property, "property", 32);
			if (property && !["text", "value", "title", "bounds", "role", "states"].includes(property)) {
				throw new Error("property must be text, value, title, bounds, role or states");
			}
			addFlag(args, "--property", property);
			return executeArgs(args, ctx, opts);
		},
		options,
	);

	const checkState = defineTool(
		"ComputerIs",
		"Check one accessible element state (visible, enabled, checked, focused, expanded or selected). Requires a fresh qualified ref.",
		{
			ref: { type: "string", description: "Snapshot-qualified element ref." },
			property: {
				type: "string",
				enum: ["visible", "enabled", "checked", "focused", "expanded", "selected"],
				description: "State to check (default visible).",
			},
		},
		["ref"],
		true,
		(input, ctx, opts) => {
			const args = [...commonArgs(ctx, input), "is", validateRef(input.ref)];
			const property = optionalString(input.property, "property", 32);
			if (
				property &&
				!["visible", "enabled", "checked", "focused", "expanded", "selected"].includes(property)
			) {
				throw new Error("property must be visible, enabled, checked, focused, expanded or selected");
			}
			addFlag(args, "--property", property);
			return executeArgs(args, ctx, opts);
		},
		options,
	);

	const wait = defineTool(
		"ComputerWait",
		"Wait for an exact desktop lifecycle event, elapsed time, window, accessibility element, text, menu, notification or menu dismissal. Use the narrowest native wait condition instead of fixed sleeps.",
		{
			event: { type: "string", enum: ["window-opened", "window-closed", "app-launched", "app-terminated", "focus-changed", "surface-appeared", "surface-dismissed"], description: "Desktop lifecycle event." },
			ms: { type: "number", description: "Simple delay in milliseconds, 1-60,000." },
			windowTitle: { type: "string", maxLength: 512, description: "Wait for a matching window title." },
			elementRef: { type: "string", description: "Snapshot-qualified ref to wait for." },
			predicate: { type: "string", enum: ["exists", "enabled", "visible", "actionable", "value"], description: "Element predicate (default exists)." },
			value: { type: "string", maxLength: 512, description: "Expected value when predicate=value." },
			action: { type: "string", enum: ["click", "type", "set-value", "clear"], description: "Action used to evaluate actionable predicate." },
			text: { type: "string", maxLength: 512, description: "Wait for text in an app or in a new notification." },
			app: { type: "string", maxLength: MAX_APP_CHARS, description: "Optional app scope; required for accessibility text waits." },
			windowId: { type: "string", description: "Optional exact window id for lifecycle event waits." },
			menu: { type: "boolean", description: "Wait for a menu surface to open." },
			menuClosed: { type: "boolean", description: "Wait for the menu surface to close." },
			notification: { type: "boolean", description: "Wait for a new notification banner." },
			count: { type: "number", description: "Required count for text match waits, 1-100." },
			timeoutMs: { type: "number", description: "Wait timeout in milliseconds, 1,000-30,000 (default 10,000)." },
		},
		[],
		true,
		(input, ctx, opts) => {
			const notificationMode = input.notification === true;
			const textMode = !notificationMode && input.text !== undefined && input.text !== "";
			const modes = [
				input.event !== undefined && input.event !== "",
				input.ms !== undefined,
				input.windowTitle !== undefined && input.windowTitle !== "",
				input.elementRef !== undefined && input.elementRef !== "",
				textMode,
				input.menu === true,
				input.menuClosed === true,
				notificationMode,
			].filter(Boolean).length;
			if (modes !== 1) {
				throw new Error(
					"provide exactly one wait mode: event, ms, windowTitle, elementRef, text, menu, menuClosed or notification",
				);
			}
			const args = [...commonArgs(ctx, input), "wait"];
			if (input.event !== undefined) {
				const event = nonEmptyString(input.event, "event", 32);
				const allowed = [
					"window-opened",
					"window-closed",
					"app-launched",
					"app-terminated",
					"focus-changed",
					"surface-appeared",
					"surface-dismissed",
				];
				if (!allowed.includes(event)) throw new Error("unsupported ComputerWait event");
				args.push("--event", event);
			} else if (input.ms !== undefined) {
				args.push(String(boundedInteger(input.ms, "ms", 1_000, 1, 60_000)));
			} else if (input.windowTitle !== undefined) {
				args.push("--window", nonEmptyString(input.windowTitle, "windowTitle", 512));
			} else if (input.elementRef !== undefined) {
				args.push("--element", validateRef(input.elementRef));
				const predicate =
					input.predicate === undefined ? "exists" : oneOfWaitPredicate(input.predicate);
				if (predicate !== "exists") args.push("--predicate", predicate);
				const expectedValue = optionalString(input.value, "value", 512);
				if (predicate === "value" && expectedValue === undefined) {
					throw new Error("value is required when predicate=value");
				}
				if (predicate !== "value" && expectedValue !== undefined) {
					throw new Error("value is only valid when predicate=value");
				}
				addFlag(args, "--value", expectedValue);
				const action = optionalString(input.action, "action", 16);
				if (action) {
					if (predicate !== "actionable") throw new Error("action requires predicate=actionable");
					if (!["click", "type", "set-value", "clear"].includes(action)) {
						throw new Error("unsupported element wait action");
					}
					args.push("--action", action);
				}
			} else if (input.notification === true) {
				args.push("--notification");
				addFlag(args, "--text", optionalString(input.text, "text", 512));
				addFlag(args, "--app", optionalString(input.app, "app", MAX_APP_CHARS));
			} else if (input.text !== undefined) {
				args.push("--text", nonEmptyString(input.text, "text", 512));
				addFlag(args, "--app", optionalString(input.app, "app", MAX_APP_CHARS));
				if (input.count !== undefined) {
					args.push("--count", String(boundedInteger(input.count, "count", 1, 1, 100)));
				}
			} else if (input.menu === true) {
				args.push("--menu");
			} else if (input.menuClosed === true) {
				args.push("--menu-closed");
			}
			const eventWindow = validateOptionalWindowId(input.windowId);
			if (eventWindow && input.event === undefined) {
				throw new Error("windowId can only be used with event waits");
			}
			addFlag(args, "--window-id", eventWindow);
			const timeout = boundedInteger(input.timeoutMs, "timeoutMs", 10_000, 1_000, 30_000);
			if (input.ms === undefined) args.push("--timeout", String(timeout));
			return executeArgs(args, ctx, opts, Math.max(10_000, timeout + 5_000));
		},
		options,
	);

	const launchApp = defineTool(
		"ComputerLaunchApp",
		"Launch or attach to a desktop application by display name or bundle id. Supports repeatable args, environment entries, cwd, no-attach, activation and optional loopback DevTools/CDP.",
		{
			app: { type: "string", maxLength: MAX_APP_CHARS, description: "Application display name or bundle id (not a filesystem path)." },
			args: { type: "array", items: { type: "string", maxLength: 2048 }, maxItems: 32, description: "Arguments passed to the launched app, in order." },
			env: { type: "object", additionalProperties: { type: "string" }, description: "Environment variables for the launched app." },
			cwd: { type: "string", maxLength: 4096, description: "Working directory for the launched process." },
			noAttach: { type: "boolean", description: "Start a fresh instance instead of attaching to a running one, when supported." },
			activate: { type: "boolean", description: "Bring the app forward and wait for a window." },
			cdp: { type: "boolean", description: "Expose a DevTools endpoint on an automatically selected loopback port." },
			cdpPort: { type: "number", description: "Optional DevTools port, 0-65535." },
			timeoutMs: { type: "number", description: "Launch timeout, 1,000-30,000ms (default 15,000)." },
		},
		["app"],
		false,
		(input, ctx, opts) => {
			const app = validateApp(input);
			const timeout = boundedInteger(input.timeoutMs, "timeoutMs", 15_000, 1_000, 30_000);
			const args = [...commonArgs(ctx, input), "launch", app, "--timeout", String(timeout)];
			if (input.args !== undefined) {
				if (!Array.isArray(input.args) || input.args.length > 32) {
					throw new Error("args must be an array of at most 32 strings");
				}
				for (const item of input.args) {
					if (typeof item !== "string" || item.length > 2048) {
						throw new Error("each app argument must be a string of at most 2048 characters");
					}
					args.push(`--arg=${item}`);
				}
			}
			if (input.env !== undefined) {
				if (!input.env || typeof input.env !== "object" || Array.isArray(input.env)) {
					throw new Error("env must be an object of string values");
				}
				const entries = Object.entries(input.env as Record<string, unknown>);
				if (entries.length > 64) throw new Error("env supports at most 64 entries");
				for (const [key, value] of entries) {
					if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) || typeof value !== "string" || value.length > 4096) {
						throw new Error("invalid environment entry");
					}
					args.push(`--env=${key}=${value}`);
				}
			}
			addFlag(args, "--cwd", optionalString(input.cwd, "cwd", 4096));
			if (input.noAttach === true) args.push("--no-attach");
			if (input.activate === true) args.push("--activate");
			if (input.cdp === true || input.cdpPort !== undefined) {
				const port =
					input.cdpPort === undefined
						? undefined
						: String(boundedInteger(input.cdpPort, "cdpPort", 0, 0, 65_535));
				args.push(port === undefined ? "--cdp" : `--cdp=${port}`);
			}
			return executeArgs(args, ctx, opts, timeout + 5_000);
		},
		options,
	);

	const windowAction = defineTool(
		"ComputerWindow",
		"Minimize, maximize or restore one app window. This changes desktop state and requires Nakata permission; app termination is exposed separately as ComputerCloseApp.",
		{
			action: { type: "string", enum: ["minimize", "maximize", "restore"], description: "Window action to perform." },
			app: { type: "string", maxLength: MAX_APP_CHARS, description: "Application display name or bundle id." },
			windowId: { type: "string", description: "Optional exact window id (w-...) from ComputerListWindows." },
		},
		["action", "app"],
		false,
		(input, ctx, opts) => {
			const action = nonEmptyString(input.action, "action", 24);
			if (!["minimize", "maximize", "restore"].includes(action)) {
				throw new Error("unsupported ComputerWindow action");
			}
			const args = [...commonArgs(ctx, input), action, "--app", validateApp(input)];
			addFlag(args, "--window-id", validateOptionalWindowId(input.windowId));
			return executeArgs(args, ctx, opts);
		},
		options,
	);

	const act = defineTool(
		"ComputerAct",
		"Perform one native desktop UI action through Agent Desktop's accessibility API. This is a modifying action and always passes Nakata's normal permission gate. Supported: click, double-click, right-click, type, set-value, clear, focus, select, toggle, check, uncheck, expand, collapse, scroll, scroll-to, press. Use a fresh qualified ref from ComputerSnapshot/ComputerFind; after every UI change, observe again. Physical delivery is the default for visible, real mouse/keyboard actions. Choose delivery=semantic explicitly only when an invisible accessibility operation is preferred. Double-click/right-click use headed physical input. Raw screen coordinates are handled only by the separately bounded ComputerPointer tool. Never repeat a possibly delivered action unless its result says retry:'safe'.",
		{
			action: { type: "string", enum: ["click", "double-click", "right-click", "type", "set-value", "clear", "focus", "select", "toggle", "check", "uncheck", "expand", "collapse", "scroll", "scroll-to", "press"], description: "Desktop UI action to perform." },
			ref: { type: "string", description: "Snapshot-qualified ref; required except for press." },
			text: { type: "string", maxLength: MAX_TEXT_CHARS, description: "Text for type." },
			value: { type: "string", maxLength: MAX_TEXT_CHARS, description: "Value for set-value or select." },
			direction: { type: "string", enum: ["up", "down", "left", "right"], description: "Direction to scroll when action is scroll." },
			amount: { type: "number", description: "Scroll units, 1-20 (default 3)." },
			key: { type: "string", description: "For press: one safe key (return, escape, tab, shift+tab, space, arrows, home/end, pageup/pagedown, backspace/delete, F1-F12)." },
			app: { type: "string", maxLength: MAX_APP_CHARS, description: "For press only: exact target app name or bundle id." },
			force: { type: "boolean", description: "Pass the upstream --force override for a blocked shortcut. Only use when explicitly authorized." },
			waitFor: { type: "string", maxLength: 512, description: "Optional role:text selector to verify a post-action appearance." },
			waitForGone: { type: "string", maxLength: 512, description: "Optional role:text selector to verify a post-action disappearance." },
			waitTimeoutMs: { type: "number", description: "Post-action UI wait budget in ms (1,000-30,000)." },
			delivery: { type: "string", enum: ["semantic", "physical"], description: "physical (default) uses the real mouse/keyboard and visibly focuses the target app; choose semantic only when a hidden accessibility action is preferred." },
			timeoutMs: { type: "number", description: "Action timeout, 1,000-30,000ms (default 10,000)." },
		},
		["action"],
		false,
		(input, ctx, opts) => {
			const action = nonEmptyString(input.action, "action", 32) as ComputerAction;
			const validActions: ComputerAction[] = [
				"click", "double-click", "right-click", "type", "set-value", "clear", "focus", "select",
				"toggle", "check", "uncheck", "expand", "collapse", "scroll", "scroll-to", "press",
			];
			if (!validActions.includes(action)) {
				throw new Error(`Unsupported ComputerAct action: ${action}`);
			}
			const timeout = boundedInteger(input.timeoutMs, "timeoutMs", 10_000, 1_000, 30_000);
			const delivery =
				input.delivery === undefined ? "physical" : nonEmptyString(input.delivery, "delivery", 16);
			if (delivery !== "semantic" && delivery !== "physical") {
				throw new Error("delivery must be semantic or physical");
			}
			if ((action === "double-click" || action === "right-click") && delivery !== "physical") {
				throw new Error(`${action} requires delivery=physical`);
			}
			const args = [...commonArgs(ctx, input), action];
			if (delivery === "physical") args.push("--headed");
			if (action === "press") {
				const app = validateApp(input);
				const key = validateKeyCombo(input.key);
				args.push(key, "--app", app);
				if (input.force === true) args.push("--force");
			} else {
				args.push(validateRef(input.ref));
				if (action === "type") {
					args.push(nonEmptyStringAllowEmpty(input.text, "text", MAX_TEXT_CHARS));
				} else if (action === "set-value" || action === "select") {
					args.push(nonEmptyStringAllowEmpty(input.value, "value", MAX_TEXT_CHARS));
				} else if (action === "scroll") {
					const direction = nonEmptyString(input.direction, "direction", 8);
					if (!["up", "down", "left", "right"].includes(direction)) {
						throw new Error("direction must be up, down, left or right");
					}
					args.push("--direction", direction, "--amount", String(boundedInteger(input.amount, "amount", 3, 1, 20)));
				}
			}
			args.push("--timeout-ms", String(timeout));
			const waitTimeout = appendWaitForFlags(args, input, true);
			return executeArgs(args, ctx, opts, timeout + waitTimeout + 5_000);
		},
		options,
	);

	return [
		status,
		listApps,
		listWindows,
		listSurfaces,
		snapshot,
		find,
		get,
		checkState,
		wait,
		launchApp,
		windowAction,
		act,
		hover,
		drag,
		pointer,
		screenshot,
		cursorOverlay,
	];
}

const defaultTools = createComputerUseTools();
export const computerStatusTool = defaultTools[0];
export const computerListAppsTool = defaultTools[1];
export const computerListWindowsTool = defaultTools[2];
export const computerListSurfacesTool = defaultTools[3];
export const computerSnapshotTool = defaultTools[4];
export const computerFindTool = defaultTools[5];
export const computerGetTool = defaultTools[6];
export const computerIsTool = defaultTools[7];
export const computerWaitTool = defaultTools[8];
export const computerLaunchAppTool = defaultTools[9];
export const computerWindowTool = defaultTools[10];
export const computerActTool = defaultTools[11];

export const computerHoverTool = defaultTools.find((tool) => tool.name === "ComputerHover")!;
export const computerDragTool = defaultTools.find((tool) => tool.name === "ComputerDrag")!;
export const computerPointerTool = defaultTools.find((tool) => tool.name === "ComputerPointer")!;
export const computerScreenshotTool = defaultTools.find((tool) => tool.name === "ComputerScreenshot")!;
export const computerCursorOverlayTool = defaultTools.find(
	(tool) => tool.name === "ComputerCursorOverlay",
)!;

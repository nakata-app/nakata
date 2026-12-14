// ComputerUse: see and drive the screen of the machine the desktop app runs
// on. Capture and input run inside the signed .app over the stream-json host
// channel. Every input action targets the frontmost app, and that app must be
// approved: a ComputerUse(app:<bundle id>) allow rule, or the user's answer to
// an approval card for this session. Deny rules win, and the .app itself
// refuses credential/privacy apps and any point outside the app's window.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { persistUserAllowRule } from "../config/settings.ts";
import { getModeOverride } from "../permission/mode.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

function isBypassPermissionActive(ctx: ToolContext): boolean {
	const mode = getModeOverride() ?? ctx.permissionMode;
	return mode === "bypassPermissions" || mode === "dontAsk";
}

const OUT_DIR = join(homedir(), ".nakata", "computer-use");
const MAX_EDGE_MIN = 256;
const MAX_EDGE_MAX = 4096;
const INPUT_ACTIONS = new Set(["click", "double_click", "right_click", "move", "drag", "type", "key", "scroll"]);

interface Screenshot {
	png_base64: string;
	width: number;
	height: number;
	display_width: number;
	display_height: number;
	scale: number;
}

interface Frontmost {
	bundle_id: string;
	name: string;
	pid: number;
	blocked: boolean;
	window: { x: number; y: number; width: number; height: number } | null;
}

interface Input {
	action?: unknown;
	max_edge?: number;
	x?: number;
	y?: number;
	from_x?: number;
	from_y?: number;
	to_x?: number;
	to_y?: number;
	dx?: number;
	dy?: number;
	text?: string;
	keys?: string;
}

const sessionApproved = new Set<string>();

interface NativeComputerUse {
	screenCapture(): Promise<string>;
	getScreenSize(): Promise<{ width: number; height: number }>;
	click(x: number, y: number): Promise<void>;
	typeText(text: string): Promise<void>;
	pressKey(key: string): Promise<void>;
	moveMouse(x: number, y: number): Promise<void>;
	isAvailable(): boolean;
}

let nativeComputerUsePromise: Promise<NativeComputerUse | null> | null = null;

async function loadNativeComputerUse(): Promise<NativeComputerUse | null> {
	if (nativeComputerUsePromise) return nativeComputerUsePromise;
	nativeComputerUsePromise = (async () => {
		const configured = process.env.NAKATA_NATIVE_COMPUTER_USE_PATH;
		const modulePath = configured || join(homedir(), "nakata-cli", "dist", "computer-use.js");
		if (!existsSync(modulePath)) return null;
		try {
			const mod = (await import(pathToFileURL(modulePath).href)) as { computerUse?: NativeComputerUse };
			return mod.computerUse?.isAvailable() ? mod.computerUse : null;
		} catch {
			return null;
		}
	})();
	return nativeComputerUsePromise;
}

async function approveNative(ctx: ToolContext): Promise<string | null> {
	const rule = "ComputerUse(native)";
	const rules = ctx.permissionRules;
	if (rules?.deny.includes(rule) || rules?.deny.includes("ComputerUse")) {
		return "Native computer control is denied by a permission rule.";
	}
	if (isBypassPermissionActive(ctx)) return null;
	if (rules?.allow.includes(rule) || rules?.allow.includes("ComputerUse") || sessionApproved.has("__native__")) return null;
	if (!ctx.askUser) return "Native computer control needs the user's approval.";
	let answers: string[];
	try {
		answers = await ctx.askUser({
			header: "Computer use",
			question: "Allow Nakata to control the Mac through its native computer-use addon?",
			options: [
				{ label: "Allow this session", description: "Nakata may use the native screen, mouse and keyboard controls until this run ends." },
				{ label: "Always allow", description: `Saves ${rule} to your user settings.` },
				{ label: "Deny", description: "Nakata will not control the Mac natively." },
			],
		});
	} catch (error) {
		return `Approval failed: ${error instanceof Error ? error.message : String(error)}`;
	}
	const choice = answers[0] ?? "Deny";
	if (choice === "Deny") return "The user denied native computer control.";
	sessionApproved.add("__native__");
	if (choice === "Always allow") persistUserAllowRule(rule, ctx.cwd);
	return null;
}

async function nativeScreenshot(input: Input, ctx: ToolContext, native: NativeComputerUse): Promise<ToolResultData> {
	const refusal = await approveNative(ctx);
	if (refusal) return { content: refusal, isError: true };
	try {
		const base64 = await native.screenCapture();
		const size = await native.getScreenSize();
		mkdirSync(OUT_DIR, { recursive: true, mode: 0o700 });
		const file = join(OUT_DIR, `native-${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
		writeFileSync(file, Buffer.from(base64, "base64"), { mode: 0o600 });
		return { content: `Screen captured with Nakata native addon.\n- File: ${file}\n- Display: ${size.width}x${size.height} points\n- Image coordinates match display points on this addon.\nRead the file to see it.` };
	} catch (error) {
		return { content: `Native screenshot failed: ${error instanceof Error ? error.message : String(error)}`, isError: true };
	}
}

async function nativeInput(action: string, input: Input, ctx: ToolContext, native: NativeComputerUse): Promise<ToolResultData> {
	const refusal = await approveNative(ctx);
	if (refusal) return { content: refusal, isError: true };
	try {
		switch (action) {
			case "click": await native.click(num(input.x, "x"), num(input.y, "y")); break;
			case "double_click":
				await native.click(num(input.x, "x"), num(input.y, "y"));
				await native.click(num(input.x, "x"), num(input.y, "y"));
				break;
			case "move": await native.moveMouse(num(input.x, "x"), num(input.y, "y")); break;
			case "type":
				if (typeof input.text !== "string" || input.text.length === 0) throw new Error("text is required");
				if (input.text.length > 4000) throw new Error("text exceeds 4000 characters");
				await native.typeText(input.text);
				break;
			case "key":
				if (typeof input.keys !== "string" || input.keys.length === 0) throw new Error("keys is required");
				await native.pressKey(input.keys);
				break;
			default: return { content: `Native addon does not support '${action}' yet. Use the desktop host for drag, right-click and scroll.`, isError: true };
		}
		return { content: `Done: ${action} through Nakata native computer-use. Take a screenshot to verify the result.` };
	} catch (error) {
		return { content: `${action} failed through native computer-use: ${error instanceof Error ? error.message : String(error)}`, isError: true };
	}
}

function isScreenshot(value: unknown): value is Screenshot {
	const v = value as Screenshot | null;
	return !!v && typeof v.png_base64 === "string" && typeof v.width === "number" && typeof v.scale === "number";
}

function isFrontmost(value: unknown): value is Frontmost {
	const v = value as Frontmost | null;
	return !!v && typeof v.bundle_id === "string" && typeof v.name === "string";
}

function appRule(bundleId: string): string {
	return `ComputerUse(app:${bundleId})`;
}

function describeFront(front: Frontmost): string {
	const w = front.window;
	const win = w ? `window ${Math.round(w.width)}x${Math.round(w.height)} at (${Math.round(w.x)},${Math.round(w.y)})` : "no window";
	return `${front.name} (${front.bundle_id}), ${win}`;
}

async function screenshot(input: Input, hostRequest: NonNullable<ToolContext["hostRequest"]>): Promise<ToolResultData> {
	const maxEdge = Number.isInteger(input.max_edge)
		? Math.min(MAX_EDGE_MAX, Math.max(MAX_EDGE_MIN, input.max_edge as number))
		: undefined;
	let shot: unknown;
	try {
		shot = await hostRequest("cua_screenshot", maxEdge === undefined ? {} : { maxEdge });
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (message === "SCREEN_RECORDING_DENIED") {
			await hostRequest("cua_permissions", { request: true }).catch(() => undefined);
			return {
				content:
					"macOS has not granted Nakata Screen Recording access. The system prompt was opened; " +
					"ask the user to allow Nakata under System Settings > Privacy & Security > Screen Recording, then retry.",
				isError: true,
			};
		}
		return { content: `Screenshot failed: ${message}`, isError: true };
	}
	if (!isScreenshot(shot)) return { content: "Screenshot failed: malformed host reply.", isError: true };
	mkdirSync(OUT_DIR, { recursive: true, mode: 0o700 });
	const file = join(OUT_DIR, `${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
	writeFileSync(file, Buffer.from(shot.png_base64, "base64"), { mode: 0o600 });
	let front = "";
	try {
		const f = await hostRequest("cua_frontmost", {});
		if (isFrontmost(f)) front = `\n- Frontmost app: ${describeFront(f)}`;
	} catch {}
	return {
		content:
			`Screen captured.\n- File: ${file}\n- Image: ${shot.width}x${shot.height}\n` +
			`- Display: ${shot.display_width}x${shot.display_height} logical points\n` +
			`- Scale: image px = display pt x ${shot.scale.toFixed(4)}${front}\n` +
			"Read the file to see it. Convert image coordinates back to display points before acting on them.",
	};
}

async function approveApp(front: Frontmost, ctx: ToolContext): Promise<string | null> {
	const rule = appRule(front.bundle_id);
	const rules = ctx.permissionRules;
	if (rules?.deny.includes(rule) || rules?.deny.includes("ComputerUse")) {
		return `Controlling ${front.name} is denied by a permission rule.`;
	}
	if (isBypassPermissionActive(ctx)) return null;
	if (rules?.allow.includes(rule) || sessionApproved.has(front.bundle_id)) return null;
	if (!ctx.askUser) return `Controlling ${front.name} needs the user's approval, and no approval prompt is available here.`;
	let answers: string[];
	try {
		answers = await ctx.askUser({
			header: "Computer use",
			question: `Allow Nakata to click, type and scroll in ${front.name}?`,
			options: [
				{ label: "Allow this session", description: `Nakata may control ${front.name} until this run ends.` },
				{ label: "Always allow", description: `Saves ${rule} to your user settings.` },
				{ label: "Deny", description: "Nakata will not touch this app." },
			],
		});
	} catch (error) {
		return `Approval failed: ${error instanceof Error ? error.message : String(error)}`;
	}
	const choice = answers[0] ?? "Deny";
	if (choice === "Deny") return `The user denied control of ${front.name}.`;
	sessionApproved.add(front.bundle_id);
	if (choice === "Always allow") persistUserAllowRule(rule, ctx.cwd);
	return null;
}

function num(value: unknown, name: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${name} must be a finite number`);
	return value;
}

function hostAction(action: string, input: Input): Record<string, unknown> {
	switch (action) {
		case "click":
		case "double_click":
		case "right_click":
		case "move":
			return { action, x: num(input.x, "x"), y: num(input.y, "y") };
		case "drag":
			return {
				action,
				from_x: num(input.from_x, "from_x"),
				from_y: num(input.from_y, "from_y"),
				to_x: num(input.to_x, "to_x"),
				to_y: num(input.to_y, "to_y"),
			};
		case "type":
			if (typeof input.text !== "string" || input.text.length === 0) throw new Error("text is required");
			return { action, text: input.text };
		case "key":
			if (typeof input.keys !== "string" || input.keys.length === 0) throw new Error("keys is required");
			return { action, keys: input.keys };
		case "scroll":
			return {
				action,
				x: num(input.x, "x"),
				y: num(input.y, "y"),
				dx: Math.trunc(typeof input.dx === "number" ? input.dx : 0),
				dy: Math.trunc(typeof input.dy === "number" ? input.dy : 0),
			};
		default:
			throw new Error(`Unknown action: ${action}`);
	}
}

async function inputAction(action: string, input: Input, ctx: ToolContext, hostRequest: NonNullable<ToolContext["hostRequest"]>): Promise<ToolResultData> {
	let payload: Record<string, unknown>;
	try {
		payload = hostAction(action, input);
	} catch (error) {
		return { content: error instanceof Error ? error.message : String(error), isError: true };
	}
	let front: unknown;
	try {
		front = await hostRequest("cua_frontmost", {});
	} catch (error) {
		return { content: `Could not read the frontmost app: ${error instanceof Error ? error.message : String(error)}`, isError: true };
	}
	if (!isFrontmost(front)) return { content: "Could not read the frontmost app: malformed host reply.", isError: true };
	if (front.blocked) return { content: `${front.name} is on Nakata's never-control list.`, isError: true };
	if (front.bundle_id === "com.nakata.desktop" || front.name === "Nakata") {
		return { content: "Nakata's own window is frontmost. Ask the user to bring the target app to the front first.", isError: true };
	}
	const refusal = await approveApp(front, ctx);
	if (refusal) return { content: refusal, isError: true };
	try {
		const after = await hostRequest("cua_input", { expectedBundle: front.bundle_id, action: payload });
		return {
			content: `Done: ${action} in ${front.name}.${isFrontmost(after) ? `\n- Frontmost now: ${describeFront(after)}` : ""}\nTake a screenshot to see the result.`,
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (message === "ACCESSIBILITY_DENIED") {
			await hostRequest("cua_permissions", { request: true }).catch(() => undefined);
			return {
				content:
					"macOS has not granted Nakata Accessibility access. Ask the user to allow Nakata under " +
					"System Settings > Privacy & Security > Accessibility, then retry.",
				isError: true,
			};
		}
		if (message === "USER_INTERRUPT") {
			sessionApproved.clear();
			return { content: "Stopped: the user is holding Escape. Do not retry computer use until the user asks again.", isError: true };
		}
		if (message.startsWith("OUT_OF_WINDOW:")) {
			return { content: `Refused: point ${message.slice("OUT_OF_WINDOW:".length)} is outside ${front.name}'s window (${describeFront(front)}).`, isError: true };
		}
		if (message.startsWith("APP_CHANGED:")) {
			return { content: `Refused: the frontmost app changed to ${message.slice("APP_CHANGED:".length)} before the action ran.`, isError: true };
		}
		return { content: `${action} failed: ${message}`, isError: true };
	}
}

export const computerUseTool: Tool = {
	name: "ComputerUse",
	description:
		"See and control the user's screen (desktop app only). screenshot captures the main display to a PNG file. " +
		"click/double_click/right_click/move/drag/type/key/scroll act on the frontmost app, inside its window, " +
		"in display points (image px / scale). The user approves each app before Nakata may control it.",
	inputSchema: {
		type: "object",
		properties: {
			action: {
				type: "string",
				enum: ["screenshot", "click", "double_click", "right_click", "move", "drag", "type", "key", "scroll"],
				description: "What to do: capture the screen, or one input action in the frontmost app.",
			},
			max_edge: { type: "integer", description: "screenshot: longest edge in pixels (256-4096, default 1440)." },
			x: { type: "number", description: "click/double_click/right_click/move/scroll: display x in points." },
			y: { type: "number", description: "click/double_click/right_click/move/scroll: display y in points." },
			from_x: { type: "number", description: "drag start x." },
			from_y: { type: "number", description: "drag start y." },
			to_x: { type: "number", description: "drag end x." },
			to_y: { type: "number", description: "drag end y." },
			text: { type: "string", description: "type: literal text to enter (max 4000 chars)." },
			keys: { type: "string", description: 'key: one chord like "cmd+s", "return", "shift+tab".' },
			dx: { type: "integer", description: "scroll: horizontal lines (positive = right)." },
			dy: { type: "integer", description: "scroll: vertical lines (positive = up)." },
		},
		required: ["action"],
	},
	readOnly: false,
	async execute(input: unknown, ctx: ToolContext): Promise<ToolResultData> {
		const i = (input ?? {}) as Input;
		const hostRequest = ctx.hostRequest;
		if (hostRequest) {
			if (i.action === "screenshot") return screenshot(i, hostRequest);
			if (typeof i.action === "string" && INPUT_ACTIONS.has(i.action)) return inputAction(i.action, i, ctx, hostRequest);
		}
		const native = await loadNativeComputerUse();
		if (!native) return { content: "ComputerUse needs the Nakata desktop host or the native computer-use addon.", isError: true };
		if (i.action === "screenshot") return nativeScreenshot(i, ctx, native);
		if (typeof i.action === "string" && INPUT_ACTIONS.has(i.action)) return nativeInput(i.action, i, ctx, native);
		return { content: `Unknown action: ${String(i.action)}`, isError: true };
	},
};

// Physical pointer, hover, drag, window-bounded screenshot, and visible cursor overlay
// tools backed by Agent Desktop CLI.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import {
	type ComputerToolOptions,
	MAX_APP_CHARS,
	MAX_SCREENSHOT_BYTES,
	addFlag,
	appendWaitForFlags,
	boundedInteger,
	commonArgs,
	defineTool,
	executeArgs,
	makeSession,
	nonEmptyString,
	optionalString,
	overlaySessionByBase,
	parseCommandResult,
	runRaw,
	validateApp,
	validateRef,
	validateWindowId,
} from "./agent-desktop-runtime.ts";

interface WindowBounds {
	x: number;
	y: number;
	width: number;
	height: number;
}

async function resolveWindowBounds(
	app: string,
	windowId: string,
	ctx: ToolContext,
	input: Record<string, unknown>,
	options: ComputerToolOptions,
): Promise<WindowBounds> {
	const result = await runRaw(
		[...commonArgs(ctx, input), "list-windows", "--app", app],
		ctx,
		options,
		10_000,
	);
	if (result.code !== 0) {
		throw new Error("Could not verify the target window before physical pointer input.");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(result.stdout);
	} catch {
		throw new Error("Agent Desktop returned an invalid window listing; pointer action refused.");
	}
	if (!parsed || typeof parsed !== "object") {
		throw new Error("Invalid window listing; pointer action refused.");
	}
	const envelope = parsed as Record<string, unknown>;
	if (envelope.ok !== true || !Array.isArray(envelope.data)) {
		throw new Error("Target window could not be verified; pointer action refused.");
	}
	const windows = envelope.data as Array<Record<string, unknown>>;
	const target = windows.find((item) => item.id === windowId);
	if (!target || target.visible !== true || target.minimized === true) {
		throw new Error("Target window is not visible; physical pointer action refused.");
	}
	if (typeof target.app_name !== "string" || !target.app_name) {
		throw new Error("Window has no verified owning app.");
	}
	const bounds = target.bounds;
	if (!bounds || typeof bounds !== "object") {
		throw new Error("Target window has no verified bounds.");
	}
	const b = bounds as Record<string, unknown>;
	const values = [b.x, b.y, b.width, b.height];
	if (!values.every((value) => typeof value === "number" && Number.isFinite(value))) {
		throw new Error("Target window bounds are invalid; pointer action refused.");
	}
	const [x, y, width, height] = values as number[];
	if (width <= 0 || height <= 0) throw new Error("Target window bounds are empty.");
	return { x, y, width, height };
}

function validatePointInWindow(
	xValue: unknown,
	yValue: unknown,
	bounds: WindowBounds,
): { x: number; y: number } {
	const x = boundedInteger(xValue, "x", 0, -100_000, 100_000);
	const y = boundedInteger(yValue, "y", 0, -100_000, 100_000);
	if (x < bounds.x || y < bounds.y || x > bounds.x + bounds.width || y > bounds.y + bounds.height) {
		throw new Error("Coordinates must remain inside the verified target window bounds.");
	}
	return { x, y };
}

async function captureScreenshot(
	app: string,
	windowId: string,
	ctx: ToolContext,
	input: Record<string, unknown>,
	options: ComputerToolOptions,
): Promise<ToolResultData> {
	if (options.sandbox) {
		throw new Error(
			"ComputerScreenshot uses a host-local temporary PNG file and cannot run through sandbox exec.",
		);
	}
	const dir = mkdtempSync(join(tmpdir(), "nakata-computer-use-"));
	const path = join(dir, "window.png");
	try {
		const args = [...commonArgs(ctx, input), "screenshot", path, "--app", app, "--window-id", windowId];
		const result = await runRaw(args, ctx, options, 20_000);
		if (result.code !== 0) return parseCommandResult(result);
		let bytes: Buffer;
		try {
			bytes = readFileSync(path);
		} catch {
			return { content: "Screenshot command completed but did not produce an image file.", isError: true };
		}
		if (bytes.length < 8 || bytes.length > MAX_SCREENSHOT_BYTES) {
			return { content: "Screenshot size is invalid or exceeds the 5 MB safety limit.", isError: true };
		}
		const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
		if (!bytes.subarray(0, 8).equals(pngSignature)) {
			return { content: "Screenshot output was not a valid PNG image.", isError: true };
		}
		return {
			content: JSON.stringify({
				app,
				windowId,
				format: "image/png",
				bytes: bytes.length,
				sha256: createHash("sha256").update(bytes).digest("hex"),
				visualEvidence:
					"Visual evidence screenshot attached as image data for direct visual inspection.",
			}),
			images: [{ mediaType: "image/png", data: bytes.toString("base64") }],
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

export function createComputerPointerTools(options: ComputerToolOptions = {}): {
	hover: Tool;
	drag: Tool;
	pointer: Tool;
	screenshot: Tool;
	cursorOverlay: Tool;
} {
	const hover = defineTool(
		"ComputerHover",
		"Move the real on-screen cursor to the center of a snapshot-qualified element. Requires physical input permission and uses Agent Desktop headed mode. Re-snapshot after UI changes.",
		{
			ref: { type: "string", description: "Fresh snapshot-qualified element ref." },
			timeoutMs: { type: "number", description: "Action timeout, 1,000-15,000ms (default 5,000)." },
			waitFor: { type: "string", maxLength: 512, description: "Optional role:text selector to verify after hover." },
			waitForGone: { type: "string", maxLength: 512, description: "Optional role:text selector to verify it disappeared." },
			waitTimeoutMs: { type: "number", description: "Post-hover verification timeout, 1,000-30,000ms." },
		},
		["ref"],
		false,
		(input, ctx, opts) => {
			const timeout = boundedInteger(input.timeoutMs, "timeoutMs", 5_000, 1_000, 15_000);
			const args = [
				...commonArgs(ctx, input),
				"hover",
				validateRef(input.ref),
				"--headed",
				"--timeout-ms",
				String(timeout),
			];
			const waitTimeout = appendWaitForFlags(args, input);
			return executeArgs(args, ctx, opts, timeout + waitTimeout + 5_000);
		},
		options,
	);

	const drag = defineTool(
		"ComputerDrag",
		"Physically drag between two fresh accessibility refs, two absolute coordinate points, or one of each. Use headed input; coordinate endpoints must stay on visible displays.",
		{
			fromRef: { type: "string", description: "Fresh source element ref." },
			toRef: { type: "string", description: "Fresh drop-target element ref." },
			fromX: { type: "number", description: "Optional source absolute X coordinate." },
			fromY: { type: "number", description: "Optional source absolute Y coordinate." },
			toX: { type: "number", description: "Optional destination absolute X coordinate." },
			toY: { type: "number", description: "Optional destination absolute Y coordinate." },
			durationMs: { type: "number", description: "Mouse movement duration, 100-5,000ms." },
			dropDelayMs: { type: "number", description: "Dwell over drop target, 150-2,000ms." },
			timeoutMs: { type: "number", description: "Whole-gesture timeout, 2,000-30,000ms." },
			waitFor: { type: "string", maxLength: 512, description: "Optional post-drop role:text selector." },
			waitForGone: { type: "string", maxLength: 512, description: "Optional post-drop disappearance selector." },
			waitScope: { type: "string", enum: ["from", "to"], description: "Window to poll after a cross-window drag." },
			waitTimeoutMs: { type: "number", description: "Post-drop wait timeout, 1,000-30,000ms." },
		},
		[],
		false,
		async (input, ctx, opts) => {
			const hasFromRef = input.fromRef !== undefined;
			const hasToRef = input.toRef !== undefined;
			const hasFromPoint = input.fromX !== undefined || input.fromY !== undefined;
			const hasToPoint = input.toX !== undefined || input.toY !== undefined;
			if (hasFromRef === hasFromPoint || hasToRef === hasToPoint) {
				throw new Error(
					"provide exactly one source (fromRef or fromX/fromY) and one target (toRef or toX/toY)",
				);
			}
			if (hasFromPoint && (input.fromX === undefined || input.fromY === undefined)) {
				throw new Error("fromX and fromY must be provided together");
			}
			if (hasToPoint && (input.toX === undefined || input.toY === undefined)) {
				throw new Error("toX and toY must be provided together");
			}
			if (hasFromPoint || hasToPoint) {
				const displayRead = await runRaw([...commonArgs(ctx, input), "list-displays"], ctx, opts, 10_000);
				if (displayRead.code !== 0) return parseCommandResult(displayRead);
				let envelope: Record<string, unknown>;
				try {
					envelope = JSON.parse(displayRead.stdout) as Record<string, unknown>;
				} catch {
					throw new Error("Invalid display response; refusing coordinate drag");
				}
				if (envelope.ok !== true || !Array.isArray(envelope.data)) {
					throw new Error("Display geometry unavailable; refusing coordinate drag");
				}
				const displays = envelope.data as Array<Record<string, unknown>>;
				const onDisplay = (x: number, y: number): boolean =>
					displays.some((display) => {
						const bounds = display.bounds as Record<string, unknown> | undefined;
						if (!bounds) return false;
						const values = [bounds.x, bounds.y, bounds.width, bounds.height];
						if (!values.every((value) => typeof value === "number" && Number.isFinite(value))) {
							return false;
						}
						const [bx, by, width, height] = values as number[];
						return width > 0 && height > 0 && x >= bx && y >= by && x < bx + width && y < by + height;
					});
				if (
					hasFromPoint &&
					!onDisplay(
						boundedInteger(input.fromX, "fromX", 0, -100_000, 100_000),
						boundedInteger(input.fromY, "fromY", 0, -100_000, 100_000),
					)
				) {
					throw new Error("drag source is outside all connected displays");
				}
				if (
					hasToPoint &&
					!onDisplay(
						boundedInteger(input.toX, "toX", 0, -100_000, 100_000),
						boundedInteger(input.toY, "toY", 0, -100_000, 100_000),
					)
				) {
					throw new Error("drag destination is outside all connected displays");
				}
			}
			const args = [...commonArgs(ctx, input), "drag"];
			if (hasFromRef) {
				const fromRef = validateRef(input.fromRef);
				if (hasToRef && fromRef.split(":")[0] !== validateRef(input.toRef).split(":")[0]) {
					throw new Error("drag refs must come from the same snapshot");
				}
				args.push("--from", fromRef);
			} else {
				const x = boundedInteger(input.fromX, "fromX", 0, -100_000, 100_000);
				const y = boundedInteger(input.fromY, "fromY", 0, -100_000, 100_000);
				args.push("--from-xy", `${x},${y}`);
			}
			if (hasToRef) {
				args.push("--to", validateRef(input.toRef));
			} else {
				const x = boundedInteger(input.toX, "toX", 0, -100_000, 100_000);
				const y = boundedInteger(input.toY, "toY", 0, -100_000, 100_000);
				args.push("--to-xy", `${x},${y}`);
			}
			const duration = boundedInteger(input.durationMs, "durationMs", 600, 100, 5_000);
			const dropDelay = boundedInteger(input.dropDelayMs, "dropDelayMs", 500, 150, 2_000);
			const timeout = boundedInteger(input.timeoutMs, "timeoutMs", 10_000, 2_000, 30_000);
			args.push(
				"--duration",
				String(duration),
				"--drop-delay",
				String(dropDelay),
				"--timeout-ms",
				String(timeout),
				"--headed",
			);
			const waitTimeout = appendWaitForFlags(args, input);
			const scope =
				input.waitScope === undefined ? undefined : nonEmptyString(input.waitScope, "waitScope", 8);
			if (scope && scope !== "from" && scope !== "to") {
				throw new Error("waitScope must be from or to");
			}
			addFlag(args, "--wait-for-scope", scope);
			return executeArgs(args, ctx, opts, timeout + waitTimeout + 5_000);
		},
		options,
	);

	const pointer = defineTool(
		"ComputerPointer",
		"Move/click/scroll the real desktop mouse at screen coordinates inside one verified visible app window. Requires app and exact windowId; coordinates outside that window are refused. Use ComputerScreenshot and ComputerListWindows before choosing coordinates.",
		{
			action: { type: "string", enum: ["move", "click", "scroll"], description: "Physical pointer action." },
			app: { type: "string", maxLength: MAX_APP_CHARS, description: "Target application name or bundle id." },
			windowId: { type: "string", description: "Exact visible target window id from ComputerListWindows." },
			x: { type: "number", description: "Absolute screen X coordinate, constrained to the target window." },
			y: { type: "number", description: "Absolute screen Y coordinate, constrained to the target window." },
			button: { type: "string", enum: ["left", "right", "middle"], description: "Mouse button for click (default left)." },
			count: { type: "number", description: "Click count, 1 or 2 (default 1)." },
			dx: { type: "number", description: "Horizontal wheel lines for scroll, -20 to 20 (default 0)." },
			dy: { type: "number", description: "Vertical wheel lines for scroll, -20 to 20 (default -3)." },
			modifiers: {
				type: "array",
				items: { type: "string", enum: ["shift", "meta", "ctrl", "alt"] },
				maxItems: 4,
				description: "Optional modifiers held during a mouse click.",
			},
		},
		["action", "app", "windowId", "x", "y"],
		false,
		async (input, ctx, opts) => {
			const action = nonEmptyString(input.action, "action", 16);
			if (!["move", "click", "scroll"].includes(action)) {
				throw new Error("Unsupported ComputerPointer action.");
			}
			const app = validateApp(input);
			const windowId = validateWindowId(input.windowId);
			const bounds = await resolveWindowBounds(app, windowId, ctx, input, opts);
			const point = validatePointInWindow(input.x, input.y, bounds);
			const args = [...commonArgs(ctx, input)];
			if (action === "move") {
				args.push("mouse-move", "--xy", `${point.x},${point.y}`, "--headed");
			} else if (action === "click") {
				const button =
					input.button === undefined ? "left" : nonEmptyString(input.button, "button", 8);
				if (!["left", "right", "middle"].includes(button)) {
					throw new Error("button must be left, right or middle");
				}
				const count = boundedInteger(input.count, "count", 1, 1, 2);
				args.push("mouse-click", "--xy", `${point.x},${point.y}`, "--button", button, "--count", String(count));
				if (input.modifiers !== undefined) {
					if (!Array.isArray(input.modifiers) || input.modifiers.length > 4) {
						throw new Error("modifiers must be an array of at most four supported keys");
					}
					for (const modifier of input.modifiers) {
						if (typeof modifier !== "string" || !["shift", "meta", "ctrl", "alt"].includes(modifier)) {
							throw new Error("Unsupported mouse modifier.");
						}
						args.push("--modifiers", modifier);
					}
				}
				args.push("--headed");
			} else {
				const dx = boundedInteger(input.dx, "dx", 0, -20, 20);
				const dy = boundedInteger(input.dy, "dy", -3, -20, 20);
				args.push("mouse-wheel", "--x", String(point.x), "--y", String(point.y), "--dx", String(dx), "--dy", String(dy), "--headed");
			}
			return executeArgs(args, ctx, opts, 15_000);
		},
		options,
	);

	const screenshot = defineTool(
		"ComputerScreenshot",
		"Capture the selected visible app window and return the actual PNG image to the model for visual inspection. Requires macOS Screen Recording permission; the temporary local image is securely removed after attaching it. App and exact windowId are required.",
		{
			app: { type: "string", maxLength: MAX_APP_CHARS, description: "Target application name or bundle id." },
			windowId: { type: "string", description: "Exact window id from ComputerListWindows." },
		},
		["app", "windowId"],
		true,
		(input, ctx, opts) => captureScreenshot(validateApp(input), validateWindowId(input.windowId), ctx, input, opts),
		options,
	);

	const cursorOverlay = defineTool(
		"ComputerCursorOverlay",
		"Enable or disable Agent Desktop's visible per-session cursor overlay with motion path, ripple and focus highlight. Enabling automatically creates the required cursor-enabled session for this Nakata task. Does not control the mouse; pair it with physical ComputerAct, ComputerHover, ComputerDrag or ComputerPointer.",
		{
			action: { type: "string", enum: ["enable", "disable"], description: "Enable or disable the visible cursor overlay." },
			label: { type: "string", maxLength: 100, description: "Optional short intent label shown beside the overlay." },
			maxWords: { type: "number", description: "Limit the cursor label to 1-12 words (default 6)." },
			size: { type: "number", description: "Cursor size multiplier, 0.5-4." },
			fill: { type: "string", description: "Cursor body hex colour, e.g. #FFFFFF." },
			rim: { type: "string", description: "Cursor outline hex colour." },
			accent: { type: "string", description: "Ripple/highlight hex colour." },
			noRipple: { type: "boolean", description: "Disable the click ripple." },
			noHighlight: { type: "boolean", description: "Disable the target outline highlight." },
			imagePath: { type: "string", maxLength: 4096, description: "Existing PNG file used as the cursor image." },
			hotspot: { type: "string", maxLength: 32, description: "Image hotspot as x,y." },
			pointerImagePath: { type: "string", maxLength: 4096, description: "Existing PNG shown over clickable elements." },
			pointerHotspot: { type: "string", maxLength: 32, description: "Pointer-image hotspot as x,y." },
			travelMinMs: { type: "number", description: "Minimum cursor travel duration in ms." },
			travelMaxMs: { type: "number", description: "Maximum cursor travel duration in ms." },
			bow: { type: "number", description: "Motion curvature multiplier, 0-3." },
			overshoot: { type: "number", description: "Overshoot fraction, 0-0.15." },
			tremor: { type: "number", description: "Hand tremor amplitude in points, 0-4." },
			dwellMs: { type: "number", description: "Pause over target before action, 0-300ms." },
			motionSeed: { type: "number", description: "Deterministic motion variation seed." },
			multiAgent: { type: "boolean", description: "Configure a separate cursor for each agent id in this session." },
		},
		["action"],
		false,
		async (input, ctx, opts) => {
			const action = nonEmptyString(input.action, "action", 16);
			if (action !== "enable" && action !== "disable") {
				throw new Error("action must be enable or disable");
			}
			const baseSession = makeSession(ctx, optionalString(input.session, "session", 80));
			let activeSession = overlaySessionByBase.get(baseSession);
			if (action === "enable" && !activeSession) {
				const started = await runRaw(
					["session", "start", "--name", "Nakata Computer Use", "--cursor"],
					ctx,
					opts,
					10_000,
				);
				if (started.code !== 0) return parseCommandResult(started);
				let payload: unknown;
				try {
					payload = JSON.parse(started.stdout);
				} catch {
					throw new Error("Agent Desktop did not return a valid session manifest.");
				}
				const envelope = payload as Record<string, unknown>;
				const data = envelope.data as Record<string, unknown> | undefined;
				if (envelope.ok !== true || typeof data?.session_id !== "string") {
					throw new Error("Agent Desktop session manifest could not be created for the cursor overlay.");
				}
				activeSession = data.session_id;
				overlaySessionByBase.set(baseSession, activeSession);
				overlaySessionByBase.set(activeSession, activeSession);
			}
			if (!activeSession) {
				return { content: "Cursor overlay has no active session. Enable it first.", isError: true };
			}
			const effectiveInput = { ...input, session: activeSession };
			const args = [...commonArgs(ctx, effectiveInput), "cursor-overlay", action, "--headed"];
			if (action === "enable") {
				addFlag(args, "--label", optionalString(input.label, "label", 100));
				if (input.maxWords !== undefined) {
					args.push("--max-words", String(boundedInteger(input.maxWords, "maxWords", 6, 1, 12)));
				}
				if (input.size !== undefined) {
					args.push("--size", String(boundedInteger(Math.round(Number(input.size) * 100), "size", 100, 50, 400) / 100));
				}
				for (const [field, flag] of [
					["fill", "--fill"],
					["rim", "--rim"],
					["accent", "--accent"],
				] as const) {
					const colour = optionalString(input[field], field, 7);
					if (colour && !/^#[0-9a-fA-F]{6}$/.test(colour)) {
						throw new Error(`${field} must be a six-digit hex colour`);
					}
					addFlag(args, flag, colour);
				}
				if (input.noRipple === true) args.push("--no-ripple");
				if (input.noHighlight === true) args.push("--no-highlight");
				for (const [field, flag] of [
					["imagePath", "--image"],
					["pointerImagePath", "--pointer-image"],
				] as const) {
					const path = optionalString(input[field], field, 4096);
					if (path) {
						if (!existsSync(path)) throw new Error(`${field} does not exist`);
						args.push(flag, path);
					}
				}
				for (const [field, flag] of [
					["hotspot", "--hotspot"],
					["pointerHotspot", "--pointer-hotspot"],
				] as const) {
					const point = optionalString(input[field], field, 32);
					if (point && !/^\d{1,5},\d{1,5}$/.test(point)) throw new Error(`${field} must be x,y`);
					addFlag(args, flag, point);
				}
				const travelMin =
					input.travelMinMs === undefined ? undefined : boundedInteger(input.travelMinMs, "travelMinMs", 90, 1, 10_000);
				const travelMax =
					input.travelMaxMs === undefined ? undefined : boundedInteger(input.travelMaxMs, "travelMaxMs", 320, 1, 10_000);
				if (
					(travelMin !== undefined || travelMax !== undefined) &&
					(travelMin === undefined || travelMax === undefined || travelMin > travelMax)
				) {
					throw new Error("travelMinMs and travelMaxMs must be provided together with min <= max");
				}
				if (travelMin !== undefined && travelMax !== undefined) {
					args.push("--travel-ms", `${travelMin},${travelMax}`);
				}
				for (const [field, flag, min, max] of [
					["bow", "--bow", 0, 3],
					["overshoot", "--overshoot", 0, 0.15],
					["tremor", "--tremor", 0, 4],
					["dwellMs", "--dwell-ms", 0, 300],
					["motionSeed", "--motion-seed", 0, 2_147_483_647],
				] as const) {
					if (input[field] !== undefined) {
						const raw = input[field];
						if (typeof raw !== "number" || !Number.isFinite(raw) || raw < min || raw > max) {
							throw new Error(`${field} must be between ${min} and ${max}`);
						}
						args.push(flag, String(raw));
					}
				}
				if (input.multiAgent === true) args.push("--multi-agent");
			}
			const result = await executeArgs(args, ctx, opts);
			if (result.isError) return result;
			if (action === "enable") {
				return {
					...result,
					content: `${result.content}\nComputer Use session: ${activeSession}. All later Computer Use calls in this task automatically reuse this session; take a fresh snapshot because refs are session-scoped.`,
				};
			}
			const end = await executeArgs(["session", "end", activeSession], ctx, opts, 10_000);
			if (!end.isError) {
				for (const [key, value] of overlaySessionByBase) {
					if (value === activeSession) overlaySessionByBase.delete(key);
				}
				return {
					...result,
					content: `${result.content}\nTemporary cursor session ended. Take a fresh snapshot before further desktop actions.`,
				};
			}
			return {
				...result,
				content: `${result.content}\nCursor overlay is disabled, but the temporary session could not be sealed: ${end.content}`,
			};
		},
		options,
	);

	return { hover, drag, pointer, screenshot, cursorOverlay };
}

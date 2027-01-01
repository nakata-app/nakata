import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { encodeKittyImage, removeKittyImage } from "./terminal-image.ts";

const run = promisify(execFile);
const options = { timeout: 5000, maxBuffer: 65536 };
const id = 0x4e4b50; // Dedicated placement, separate from the logo and attachment IDs.

export type PanelImage = { png: string; width: number; height: number; cellAspect: number };

async function cellAspect() {
	const { columns, rows } = process.stdout;
	if (!columns || !rows) return 0.5;
	try {
		const { stdout } = await run("kitten", ["icat", "--print-window-size"], { timeout: 750 });
		const [w, h] = stdout.trim().split("x").map(Number);
		const ratio = (w * rows) / (h * columns);
		if (ratio >= 0.2 && ratio <= 1.5) return ratio;
	} catch { /* Kitty-compatible terminals may not have the kitten utility. */ }
	return 0.5;
}

// Convert a snapshot of the already-open file. Decoder output is never treated as terminal commands.
export async function decodePanelImage(bytes: Buffer): Promise<PanelImage> {
	const dir = await mkdtemp(join(tmpdir(), "nakata-preview-"));
	try {
		const input = join(dir, "input");
		const output = join(dir, "preview.png");
		await writeFile(input, bytes);
		const aspect = cellAspect();
		if (process.platform === "darwin") {
			const { stdout } = await run("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", input], options);
			const size = Array.from(stdout.matchAll(/pixel(?:Width|Height): (\d+)/g), m => Number(m[1]));
			const resize = size.length === 2 && Math.max(...size) <= 1600 ? [] : ["-Z", "1600"];
			await run("/usr/bin/sips", [...resize, "-s", "format", "png", input, "--out", output], options);
		} else {
			await run("magick", [input + "[0]", "-auto-orient", "-thumbnail", "1600x1600>", "-strip", output], options);
		}
		const png = await readFile(output);
		if (png.length > 12 * 1024 * 1024 || png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a")
			throw Error("Invalid preview PNG");
		const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
		if (!width || !height || Math.max(width, height) > 1600) throw Error("Invalid preview bounds");
		return { png: png.toString("base64"), width, height, cellAspect: await aspect };
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

export function createImagePlacement() {
	let visible: PanelImage | undefined;
	let geometry = "";
	function clear() {
		if (!visible) return "";
		visible = undefined;
		return removeKittyImage(id);
	}
	function place(image: PanelImage | undefined, left: number, columns: number, rows: number) {
		if (!image) return clear();
		const ratio = image.width / image.height / image.cellAspect;
		const w = Math.max(1, Math.min(columns, Math.round(rows * ratio)));
		const h = Math.max(1, Math.min(rows, Math.round(columns / ratio)));
		const x = left + 3 + Math.floor((columns - w) / 2);
		const y = 3 + Math.floor((rows - h) / 2);
		const key = [x, y, w, h].join(",");
		if (image === visible && geometry === key) return "";
		const payload = encodeKittyImage(image.png, w, h, id);
		const erase = clear();
		visible = image;
		geometry = key;
		return erase + "\x1b7\x1b[" + y + ";" + x + "H" + payload + "\x1b8";
	}
	return { place, clear };
}

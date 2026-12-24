import { describe, expect, test } from "bun:test";
import { type PreviewRequest, previewTool } from "./preview.ts";
import type { ToolContext } from "./types.ts";

function makeCtx(preview?: ToolContext["preview"]): ToolContext {
	return { cwd: "/tmp", preview } as ToolContext;
}

describe("Preview tool", () => {
	test("validates missing path on open", async () => {
		const res = await previewTool.execute({ action: "open" }, makeCtx());
		expect(res.isError).toBe(true);
		expect(res.content).toContain("path");
	});

	test("degrades gracefully in headless mode without ctx.preview", async () => {
		const openRes = await previewTool.execute({ path: "report.md" }, makeCtx());
		expect(openRes.isError).toBeFalsy();
		expect(openRes.content).toContain("report.md");

		const closeRes = await previewTool.execute({ action: "close" }, makeCtx());
		expect(closeRes.isError).toBeFalsy();
		expect(closeRes.content).toContain("headless");
	});

	test("delegates open with mode and close to ctx.preview", async () => {
		const seen: PreviewRequest[] = [];
		const ctx = makeCtx(async (req) => {
			seen.push(req);
			return req.action === "close" ? "Preview closed." : `Opened ${req.path} (${req.mode ?? "preview"})`;
		});

		const openRes = await previewTool.execute({ path: "SONUC.md", mode: "chart" }, ctx);
		expect(openRes.isError).toBeFalsy();
		expect(openRes.content).toBe("Opened SONUC.md (chart)");

		const closeRes = await previewTool.execute({ action: "close" }, ctx);
		expect(closeRes.isError).toBeFalsy();
		expect(closeRes.content).toBe("Preview closed.");

		expect(seen).toEqual([
			{ action: "open", path: "SONUC.md", mode: "chart" },
			{ action: "close", path: undefined, mode: undefined },
		]);
	});
});

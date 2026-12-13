import { describe, expect, test } from "bun:test";
import { generateImageTool } from "./generate-image.ts";

describe("GenerateImage", () => {
	test("is permission-gated because it performs network, disk, and GUI side effects", () => {
		expect(generateImageTool.readOnly).toBe(false);
	});
});

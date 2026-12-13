import { expect, test } from "bun:test";
import { parseImageArgs } from "./image.ts";

test("plain image prompts default to free Flux", () => {
	const result = parseImageArgs("a red fox in snow");
	expect(result).toMatchObject({ ok: true, value: { model: "flux", mode: "t2i" } });
});

test("an explicit model still overrides the free default", () => {
	const result = parseImageArgs("a red fox --model nakata-pro");
	expect(result).toMatchObject({ ok: true, value: { model: "nakata-pro" } });
});

test("reference attachments become repeated image paths with their role prompt intact", () => {
	const result = parseImageArgs(
		"editorial campaign --model nakata --img ~/.nakata/attachments/1-model.jpg --img ~/.nakata/attachments/2-fabric.png Reference image roles: Image 1 = MODEL (model.jpg); Image 2 = PRODUCT (fabric.png)",
	);
	expect(result).toMatchObject({
		ok: true,
		value: {
			model: "nakata",
			mode: "i2i",
			imagePaths: [
				"~/.nakata/attachments/1-model.jpg",
				"~/.nakata/attachments/2-fabric.png",
			],
		},
	});
	if (result.ok) expect(result.value.prompt).toContain("Reference image roles: Image 1 = MODEL (model.jpg); Image 2 = PRODUCT (fabric.png)");
});

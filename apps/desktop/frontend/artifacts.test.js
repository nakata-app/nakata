import { expect, test } from "bun:test";
import {
	addArtifact,
	addLinks,
	artifactName,
	extractLinks,
	extractToolFilePath,
	filterArtifacts,
	imageMime,
	isImagePath,
	extractSavedImagePaths,
} from "./artifacts.js";

test("extracts file_path from Write, Edit and MultiEdit inputs", () => {
	expect(
		extractToolFilePath("Write", { file_path: "src/a.ts" }),
	).toBe("src/a.ts");
	expect(extractToolFilePath("Edit", { filePath: "src/b.ts" })).toBe(
		"src/b.ts",
	);
	expect(
		extractToolFilePath("MultiEdit", { file_path: "src/c.ts" }),
	).toBe("src/c.ts");
});

test("extracts notebook_path from NotebookEdit inputs", () => {
	expect(
		extractToolFilePath("NotebookEdit", { notebook_path: "notes.ipynb" }),
	).toBe("notes.ipynb");
});

test("returns null for non-file tools and missing paths", () => {
	expect(extractToolFilePath("Bash", { command: "ls" })).toBeNull();
	expect(extractToolFilePath("Read", { file_path: "x" })).toBeNull();
	expect(extractToolFilePath("Edit", {})).toBeNull();
	expect(extractToolFilePath("Edit", { file_path: "  " })).toBeNull();
	expect(extractToolFilePath("Edit", null)).toBeNull();
});

test("addArtifact appends in order and dedupes by exact path", () => {
	let artifacts = addArtifact([], "src/a.ts");
	artifacts = addArtifact(artifacts, "src/b.ts");
	artifacts = addArtifact(artifacts, "src/a.ts");
	artifacts = addArtifact(artifacts, "src/b.ts");

	expect(artifacts).toEqual(["src/a.ts", "src/b.ts"]);
});

test("addArtifact ignores empty paths and returns the same array", () => {
	const artifacts = ["a.ts"];

	expect(addArtifact(artifacts, "")).toBe(artifacts);
	expect(addArtifact(artifacts, null)).toBe(artifacts);
});

test("artifactName returns the basename", () => {
	expect(artifactName("src/deep/main.ts")).toBe("main.ts");
	expect(artifactName("package.json")).toBe("package.json");
});

test("extractLinks parses markdown links with labels", () => {
	const links = extractLinks("See [the docs](https://example.com/docs) and [repo](https://github.com/x/y \"title\").");
	expect(links).toEqual([
		{ url: "https://example.com/docs", label: "the docs" },
		{ url: "https://github.com/x/y", label: "repo" },
	]);
});

test("extractLinks parses bare URLs and trims sentence punctuation", () => {
	const links = extractLinks("Live at https://svelka.dev, see https://example.com/path. Done!");
	expect(links.map((l) => l.url)).toEqual([
		"https://svelka.dev",
		"https://example.com/path",
	]);
	expect(links[1].label).toBe("https://example.com/path");
});

test("extractLinks does not double-add markdown link targets as bare URLs", () => {
	const links = extractLinks("[label](https://example.com) and https://example.org");
	expect(links).toHaveLength(2);
	expect(links[0].url).toBe("https://example.com");
	expect(links[1].url).toBe("https://example.org");
});

test("extractLinks dedupes by url and ignores non-http links", () => {
	const links = extractLinks(
		"a https://x.dev b https://x.dev c mailto:a@b.co d ftp://f.co [e](https://x.dev)",
	);
	expect(links).toHaveLength(1);
	expect(links[0].url).toBe("https://x.dev");
});

test("extractLinks returns empty for prose without links", () => {
	expect(extractLinks("")).toEqual([]);
	expect(extractLinks("no links here at all")).toEqual([]);
	expect(extractLinks(null)).toEqual([]);
});

test("isImagePath recognizes image extensions case-insensitively", () => {
	expect(isImagePath("out/shot.png")).toBe(true);
	expect(isImagePath("out/shot.PNG")).toBe(true);
	expect(isImagePath("out/photo.jpeg")).toBe(true);
	expect(isImagePath("out/art.svg")).toBe(true);
	expect(isImagePath("src/main.ts")).toBe(false);
	expect(isImagePath("README")).toBe(false);
	expect(isImagePath("out/tar.gz")).toBe(false);
});

test("addLinks appends in order and dedupes by url", () => {
	let links = addLinks([], [{ url: "https://a.dev", label: "a" }]);
	links = addLinks(links, [
		{ url: "https://b.dev", label: "b" },
		{ url: "https://a.dev", label: "a again" },
	]);
	links = addLinks(links, [{ url: "https://b.dev", label: "b again" }]);

	expect(links).toEqual([
		{ url: "https://a.dev", label: "a" },
		{ url: "https://b.dev", label: "b" },
	]);
});

test("addLinks ignores empty entries and returns the same array", () => {
	const links = [{ url: "https://a.dev", label: "a" }];

	expect(addLinks(links, [])).toBe(links);
	expect(addLinks(links, null)).toBe(links);
	expect(addLinks(links, [{ url: "", label: "" }])).toBe(links);
	expect(addLinks(links, [{ url: "https://a.dev", label: "dup" }])).toBe(links);
});

test("imageMime maps extensions to mime types", () => {
	expect(imageMime("out/shot.png")).toBe("image/png");
	expect(imageMime("out/photo.JPEG")).toBe("image/jpeg");
	expect(imageMime("out/art.svg")).toBe("image/svg+xml");
	expect(imageMime("out/anim.gif")).toBe("image/gif");
	expect(imageMime("out/unknown.xyz")).toBe("image/png");
	expect(imageMime("README")).toBe("image/png");
});

test("filterArtifacts matches files by name or path and links by url or label", () => {
	const files = ["src/main.ts", "docs/guide.md", "out/shot.png"];
	const links = [
		{ url: "https://example.com/docs", label: "the docs" },
		{ url: "https://svelka.dev", label: "svelka" },
	];
	expect(filterArtifacts(files, links, "main")).toEqual({
		files: ["src/main.ts"],
		links: [],
	});
	expect(filterArtifacts(files, links, "docs")).toEqual({
		files: ["docs/guide.md"],
		links: [{ url: "https://example.com/docs", label: "the docs" }],
	});
	expect(filterArtifacts(files, links, "")).toEqual({ files, links });
	expect(filterArtifacts(files, links, "   ")).toEqual({ files, links });
});


test("extractSavedImagePaths finds generated image output paths", () => {
	const content = "✓ Nakata Pro · studio · t2i · 3:4 4K\n  saved: /Users/me/Desktop/svelka_images/nakata-pro_2026-10-18.jpg";
	expect(extractSavedImagePaths(content)).toEqual(["/Users/me/Desktop/svelka_images/nakata-pro_2026-10-18.jpg"]);
});

test("extractSavedImagePaths finds multiple generated images and dedupes", () => {
	const content = "saved: /tmp/one.png\nsaved: /tmp/two.webp\nsaved: /tmp/one.png";
	expect(extractSavedImagePaths(content)).toEqual(["/tmp/one.png", "/tmp/two.webp"]);
});

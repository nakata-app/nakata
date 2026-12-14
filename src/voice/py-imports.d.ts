// Type declarations for `with { type: "file" }` imports of Python voice scripts.
// Bun embeds these into a standalone binary and resolves them to a path string
// at runtime; in dev mode they resolve to the real scripts/ path. The default
// export is the resolved file path.

declare module "*.py" {
	const path: string;
	export default path;
}

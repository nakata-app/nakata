// Pure file-explorer helpers. Tree rendering lives in the DOM layer; these
// functions keep ordering, expansion and path math deterministic/testable.

export function sortEntries(entries) {
	return [...entries].sort((a, b) => {
		if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
		return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
	});
}

export function createExplorerState(root) {
	return {
		root,
		children: new Map(), // dir path -> entries (only fetched dirs)
		expanded: new Set(), // dir paths currently expanded
		error: null,
	};
}

export function joinPath(base, name) {
	if (!base) return name;
	return `${base.replace(/\/+$/, "")}/${name}`;
}

export function baseName(path) {
	const trimmed = path.replace(/\/+$/, "");
	const parts = trimmed.split("/");
	return parts[parts.length - 1] || trimmed;
}

// Marks a directory as fetched (children cached) and expands or collapses it.
export function toggleDir(state, path, entries) {
	const expanded = new Set(state.expanded);
	const children = new Map(state.children);
	if (expanded.has(path)) {
		expanded.delete(path);
	} else {
		expanded.add(path);
		if (entries) children.set(path, entries);
	}
	return { ...state, expanded, children };
}

// Records fetched children without changing expansion (root listing).
export function setChildren(state, path, entries) {
	const children = new Map(state.children);
	children.set(path, entries);
	return { ...state, children };
}

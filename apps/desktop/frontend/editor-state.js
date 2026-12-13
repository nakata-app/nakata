// Pure editor tab-state reducer. Keeps open tabs, the active tab, and dirty
// (unsaved) tracking separate from DOM/CodeMirror so it is unit-testable.

export function createEditorState() {
	return {
		tabs: [], // { path, name }
		activePath: null,
		dirty: new Set(), // paths with unsaved edits
	};
}

export function reduceEditorEvent(state, event) {
	switch (event.type) {
		case "open": {
			const exists = state.tabs.some((tab) => tab.path === event.path);
			const tabs = exists
				? state.tabs
				: [...state.tabs, { path: event.path, name: event.name }];
			return { ...state, tabs, activePath: event.path };
		}

		case "activate":
			if (!state.tabs.some((tab) => tab.path === event.path)) return state;
			return { ...state, activePath: event.path };

		case "close": {
			const index = state.tabs.findIndex((tab) => tab.path === event.path);
			if (index === -1) return state;
			const tabs = state.tabs.filter((tab) => tab.path !== event.path);
			const dirty = new Set(state.dirty);
			dirty.delete(event.path);
			let activePath = state.activePath;
			if (activePath === event.path) {
				activePath = tabs[index]?.path ?? tabs[index - 1]?.path ?? null;
			}
			return { ...state, tabs, dirty, activePath };
		}

		case "dirty":
			return {
				...state,
				dirty: new Set(state.dirty).add(event.path),
			};

		case "saved": {
			const dirty = new Set(state.dirty);
			dirty.delete(event.path);
			return { ...state, dirty };
		}

		default:
			return state;
	}
}

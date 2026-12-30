import { basicSetup } from "codemirror";
import { EditorView, GutterMarker, gutter } from "@codemirror/view";
import {
	Annotation,
	Compartment,
	RangeSet,
	StateEffect,
	StateField,
} from "@codemirror/state";
import { changedLineSet } from "./changes.js";
import { oneDark } from "@codemirror/theme-one-dark";

const LANG_LOADERS = {
	".js": () => import("@codemirror/lang-javascript").then((m) => m.javascript()),
	".jsx": () => import("@codemirror/lang-javascript").then((m) => m.javascript({ jsx: true })),
	".ts": () => import("@codemirror/lang-javascript").then((m) => m.javascript({ typescript: true })),
	".tsx": () => import("@codemirror/lang-javascript").then((m) => m.javascript({ jsx: true, typescript: true })),
	".mjs": () => import("@codemirror/lang-javascript").then((m) => m.javascript()),
	".cjs": () => import("@codemirror/lang-javascript").then((m) => m.javascript()),
	".json": () => import("@codemirror/lang-json").then((m) => m.json()),
	".html": () => import("@codemirror/lang-html").then((m) => m.html()),
	".htm": () => import("@codemirror/lang-html").then((m) => m.html()),
	".css": () => import("@codemirror/lang-css").then((m) => m.css()),
	".py": () => import("@codemirror/lang-python").then((m) => m.python()),
	".md": () => import("@codemirror/lang-markdown").then((m) => m.markdown()),
	".rs": () => import("@codemirror/lang-rust").then((m) => m.rust()),
	".toml": () =>
		Promise.all([
			import("@codemirror/language"),
			import("@codemirror/legacy-modes/mode/toml"),
		]).then(([lang, mode]) => lang.StreamLanguage.define(mode.toml)),
	".yaml": () => import("@codemirror/lang-yaml").then((m) => m.yaml()),
	".yml": () => import("@codemirror/lang-yaml").then((m) => m.yaml()),
	".xml": () => import("@codemirror/lang-xml").then((m) => m.xml()),
	".svg": () => import("@codemirror/lang-xml").then((m) => m.xml()),
};

export async function languageForPath(path) {
	const lower = path.toLowerCase();
	for (const [ext, loader] of Object.entries(LANG_LOADERS)) {
		if (lower.endsWith(ext)) return loader();
	}
	return [];
}

// Programmatic loads (opening/switching tabs) carry this annotation so the
// update listener never reports them as user edits.
const externalLoad = Annotation.define();
// The on-disk text the changed-line gutter compares the buffer against.
const setBaseline = StateEffect.define();
const baselineField = StateField.define({
	create: () => null,
	update(value, tr) {
		for (const effect of tr.effects) {
			if (effect.is(setBaseline)) return effect.value;
		}
		return value;
	},
});

class ChangedLineMarker extends GutterMarker {
	toDOM() {
		const bar = document.createElement("div");
		bar.className = "cm-changed-marker";
		return bar;
	}
}
const changedMarker = new ChangedLineMarker();

function buildChangeMarkers(state) {
	const baseline = state.field(baselineField);
	if (baseline === null) return RangeSet.empty;
	const lines = [...changedLineSet(state.doc.toString(), baseline)].sort(
		(a, b) => a - b,
	);
	return RangeSet.of(
		lines.map((index) => changedMarker.range(state.doc.line(index + 1).from)),
	);
}

const changesField = StateField.define({
	create: buildChangeMarkers,
	update(markers, tr) {
		const rebased = tr.effects.some((effect) => effect.is(setBaseline));
		return tr.docChanged || rebased ? buildChangeMarkers(tr.state) : markers;
	},
});

const changesGutter = gutter({
	class: "cm-changes-gutter",
	markers: (view) => view.state.field(changesField),
});

/**
 * @param {HTMLElement} parent
 * @param {{ onUserChange?: (content: string) => void }} [options]
 *   onUserChange fires for every user edit (typing, paste, undo...), never
 *   for setEditorDocument loads, so the caller can track unsaved buffers.
 */
export function createEditor(parent, { onUserChange } = {}) {
	const language = new Compartment();
	const view = new EditorView({
		parent,
		extensions: [
			basicSetup,
			oneDark,
			EditorView.lineWrapping,
			language.of([]),
			baselineField,
			changesField,
			changesGutter,
			EditorView.updateListener.of((update) => {
				if (!update.docChanged || !onUserChange) return;
				if (update.transactions.some((tr) => tr.annotation(externalLoad))) {
					return;
				}
				onUserChange(update.state.doc.toString());
			}),
		],
	});
	return { view, language, langSeq: 0 };
}

export async function setEditorLanguage(editor, path) {
	const seq = ++editor.langSeq;
	const language = await languageForPath(path);
	if (editor.langSeq !== seq) return;
	editor.view.dispatch({
		effects: editor.language.reconfigure(language),
	});
}

/**
 * Load `content` into the editor and set the on-disk `baseline` the
 * changed-line gutter compares against (defaults to `content`: no marks).
 * Returns true when the visible text changed.
 */
export function setEditorDocument(editor, content, baseline = content) {
	const view = editor.view;
	const current = view.state.doc.toString();
	const textChanged = current !== content;
	if (!textChanged && view.state.field(baselineField) === baseline) return false;
	view.dispatch({
		changes: textChanged
			? { from: 0, to: current.length, insert: content }
			: undefined,
		effects: setBaseline.of(baseline),
		annotations: externalLoad.of(true),
	});
	return textChanged;
}

export function editorContent(editor) {
	return editor.view.state.doc.toString();
}

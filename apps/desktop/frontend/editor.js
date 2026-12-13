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
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { python } from "@codemirror/lang-python";
import { markdown } from "@codemirror/lang-markdown";
import { rust } from "@codemirror/lang-rust";
import { yaml } from "@codemirror/lang-yaml";
import { xml } from "@codemirror/lang-xml";
import { StreamLanguage } from "@codemirror/language";
import { toml } from "@codemirror/legacy-modes/mode/toml";

const EXTENSIONS = {
	".js": () => javascript(),
	".jsx": () => javascript({ jsx: true }),
	".ts": () => javascript({ typescript: true }),
	".tsx": () => javascript({ jsx: true, typescript: true }),
	".mjs": () => javascript(),
	".cjs": () => javascript(),
	".json": () => json(),
	".html": () => html(),
	".htm": () => html(),
	".css": () => css(),
	".py": () => python(),
	".md": () => markdown(),
	".rs": () => rust(),
	".toml": () => StreamLanguage.define(toml),
	".yaml": () => yaml(),
	".yml": () => yaml(),
	".xml": () => xml(),
	".svg": () => xml(),
};

export function languageForPath(path) {
	const lower = path.toLowerCase();
	for (const [ext, factory] of Object.entries(EXTENSIONS)) {
		if (lower.endsWith(ext)) return factory();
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
	return { view, language };
}

export function setEditorLanguage(editor, path) {
	const language = languageForPath(path);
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

// Jupyter notebook (.ipynb) → readable text rendering for the Read tool (plan §1.5:
// "show .ipynb files with all cells and outputs"). Pure JSON parse, zero new deps.
//
// Renders each cell as a header line + source, followed by its outputs (stream text,
// execute_result/display_data text, and errors with ANSI-stripped tracebacks). Binary
// output payloads (images) are noted, not inlined, the Read tool returns text.

// ── Minimal notebook shape (only the fields we render) ──────────────────────

interface NbOutput {
	output_type?: string;
	name?: string; // stream: "stdout" | "stderr"
	text?: string | string[]; // stream text
	data?: Record<string, unknown>; // execute_result / display_data
	ename?: string; // error
	evalue?: string;
	traceback?: string[];
	execution_count?: number | null;
}

interface NbCell {
	cell_type?: string;
	source?: string | string[];
	execution_count?: number | null;
	outputs?: NbOutput[];
}

interface Nb {
	cells?: NbCell[];
	nbformat?: number;
}

/** Join the nbformat source/text shape (string | string[]) into one string. */
function joinSource(s: string | string[] | undefined): string {
	if (Array.isArray(s)) return s.join("");
	return typeof s === "string" ? s : "";
}

// Strip ANSI escape sequences (tracebacks are colourised).
const ANSI_RE = /\[[0-9;]*m/g;
function stripAnsi(s: string): string {
	return s.replace(ANSI_RE, "");
}

function renderOutput(o: NbOutput): string {
	switch (o.output_type) {
		case "stream": {
			const where = o.name === "stderr" ? "stderr" : "stdout";
			return `    [${where}]\n${indent(joinSource(o.text))}`;
		}
		case "execute_result":
		case "display_data": {
			const data = o.data ?? {};
			const plain = data["text/plain"];
			if (plain !== undefined) {
				return `    [result]\n${indent(joinSource(plain as string | string[]))}`;
			}
			// Non-text payload (image/png, text/html, ...): note the mime types.
			const mimes = Object.keys(data);
			return `    [output: ${mimes.length ? mimes.join(", ") : "empty"} (non-text, omitted)]`;
		}
		case "error": {
			const head = `    [error] ${o.ename ?? "Error"}: ${o.evalue ?? ""}`.trimEnd();
			const tb = Array.isArray(o.traceback)
				? "\n" + indent(stripAnsi(o.traceback.join("\n")))
				: "";
			return head + tb;
		}
		default:
			return `    [output: ${o.output_type ?? "unknown"}]`;
	}
}

function indent(s: string): string {
	return s
		.split("\n")
		.map((l) => (l.length ? `      ${l}` : l))
		.join("\n");
}

export type RenderNotebookResult =
	| { ok: true; content: string; cellCount: number }
	| { ok: false; error: string };

/** Parse and render a notebook JSON string. */
export function renderNotebook(jsonText: string): RenderNotebookResult {
	let nb: Nb;
	try {
		nb = JSON.parse(jsonText) as Nb;
	} catch (err: unknown) {
		return {
			ok: false,
			error: `not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
		};
	}
	if (!nb || !Array.isArray(nb.cells)) {
		return { ok: false, error: "not a valid notebook (no 'cells' array)" };
	}

	const parts: string[] = [];
	nb.cells.forEach((cell, i) => {
		const type = cell.cell_type ?? "unknown";
		const exec =
			type === "code" && cell.execution_count != null
				? ` [exec ${cell.execution_count}]`
				: "";
		parts.push(`<cell ${i} (${type})${exec}>`);
		const src = joinSource(cell.source);
		if (src.length) parts.push(src.replace(/\n+$/, ""));
		if (type === "code" && Array.isArray(cell.outputs)) {
			for (const o of cell.outputs) parts.push(renderOutput(o));
		}
		parts.push(""); // blank line between cells
	});

	return {
		ok: true,
		content: parts.join("\n").replace(/\n+$/, "\n"),
		cellCount: nb.cells.length,
	};
}

// bun scripts/bench-tui-transcript.ts
// Measures the real renderView path with the production scroll-height probe.
// No model, network, timing assertions, or terminal required. Compare identical
// frame hashes and maxScroll alongside timings to catch lost history.
import type { TranscriptRow } from "../src/interactive-core/turn-state.ts";
import { getTheme } from "../src/tui2/shared/theme.ts";
import { createTranscriptCache } from "../src/tui2/transcript-layout.ts";
import { renderTranscriptRow, renderView, type ViewState } from "../src/tui2/view.ts";

for (const count of [200, 2000, 8000]) {
	const rows: TranscriptRow[] = Array.from({ length: count }, (_, i) => ({
		id: `m${i}`,
		kind: "assistant",
		content: `Message ${i}: **result**\n\nA second line with \`code\`.`,
		revision: 0,
		status: "complete",
		collapsed: true,
	}));
	const state = {
		rows, hiddenRows: 0, input: "", cursor: 0, busy: false,
		modelName: "m", cwd: "/tmp", transcriptScroll: 0,
	} as ViewState;
	let maxScroll = 0;
	let rowRenders = 0;
	const transcriptCache = createTranscriptCache((...args) => {
		rowRenders++;
		return renderTranscriptRow(...args);
	});
	const render = () => renderView(state, {
		width: 80, height: 24, theme: getTheme("graphite"),
		transcriptCache,
		onLayout: (info) => { maxScroll = info.maxScroll; },
	});
	const coldStart = performance.now();
	render();
	const coldMs = performance.now() - coldStart;
	for (let i = 0; i < 2; i++) render();
	const rendersBeforeSamples = rowRenders;
	const samples: number[] = [];
	for (let i = 0; i < 10; i++) {
		const start = performance.now();
		render();
		samples.push(performance.now() - start);
	}
	samples.sort((a, b) => a - b);
	console.log(JSON.stringify({
		rows: count,
		median_ms: samples[5],
		cold_ms: coldMs,
		row_renders_per_frame: (rowRenders - rendersBeforeSamples) / samples.length,
		maxScroll,
		frame_sha256: new Bun.CryptoHasher("sha256").update(JSON.stringify(render())).digest("hex"),
	}));
}

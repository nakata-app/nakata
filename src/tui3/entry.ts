import { coreMain } from "../tui2/entry.ts";
import { buildContextToolDiff } from "./diff-engine.ts";
import { tui3InsightsMaxScroll } from "./insights-panel.ts";
import { getTui3Theme, loadTui3ThemeName, saveTui3ThemeName, tui3ThemeNames } from "./theme.ts";
import { renderTui3View, tui3ToolHoverBlockAtScreenRow } from "./view.ts";

/**
 * Launch Nakata's next-generation TUI3 surface over the interactive core engine.
 * Runs at 60 FPS frame scheduling (16ms) with 32ms animated thought-light ticks,
 * Nocturne surface hierarchy, syntax+word-pill split diffs, and two-tier inline/block tools.
 */
export async function tui3Main(): Promise<void> {
	await coreMain({
		renderView: renderTui3View,
		toolHoverBlockAtScreenRow: tui3ToolHoverBlockAtScreenRow,
		insightsPanelMax: (panel, width, height, themeName) =>
			tui3InsightsMaxScroll(panel, width, height, getTui3Theme(themeName)),
		frameIntervalMs: 16,
		inputFrameIntervalMs: 12,
		animationTickMs: 32,
		formatToolDiff: buildContextToolDiff,
		themeResolver: {
			loadThemeName: () => loadTui3ThemeName(),
			getTheme: (name) => getTui3Theme(name).legacyTheme,
			saveThemeName: (name) => saveTui3ThemeName(name),
			themeNames: () => tui3ThemeNames(),
		},
	});
}

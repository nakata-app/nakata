import { expect, test } from "bun:test";
import { extractSessionSummary, filteredSessionPanelItems, selectedSessionPanelItem } from "./session-panel-model.ts";
import * as facade from "./view.ts";
import * as panels from "./view-panels.ts";
import type { SessionPanelView } from "./view-state.ts";
import * as surfaces from "./view-surfaces.ts";
import * as timeline from "./view-timeline.ts";

test("public view facade retains each extracted panel implementation", () => {
 const names=["renderPermission","renderQuestion","renderModelPicker","renderThemePicker","renderEffortPicker","renderHelpPanel","renderSessionPanel","renderSessionPicker","renderImageWizard","renderWhatsAppSetup","renderSwarmInspectorPanel","renderDiffViewer","diffViewerMaxScroll"] as const;
 for (const name of names) expect(facade[name]).toBe(panels[name]);
 expect(facade.selectedSessionPanelItem).toBe(selectedSessionPanelItem);
 expect(facade.extractSessionSummary).toBe(extractSessionSummary);
});

test("public view facade retains each extracted surface and timeline implementation", () => {
 const surfaceNames=["renderInput","renderStatusBar","paintScreenCanvas","renderTurnSummary","renderVerdict","renderQueued","renderMenu","shiftPasteChip","shiftPasteChips","decidePasteChip"] as const;
 for (const name of surfaceNames) expect(facade[name]).toBe(surfaces[name]);
 const timelineNames=["renderTranscriptRow","measureSimpleAssistantRowHeight","renderTimelineToolRow","renderActivity","renderActivityBar","renderShellCommandRail","renderToolOverlay","renderFleetGroup","groupExplorationRows","activityKind"] as const;
 for (const name of timelineNames) expect(facade[name]).toBe(timeline[name]);
});

test("display snapshots contain no runtime imports or initialization", async () => {
 const source=await Bun.file(new URL("./view-state.ts",import.meta.url)).text();
 const scan=new Bun.Transpiler({loader:"ts"}).scan(source);
 expect(scan.imports).toEqual([]); expect(scan.exports).toEqual([]);
});

test("session selection stays independent of rendering and clamps against filtered items", () => {
 const rows=[{id:"a",seq:1,mtimeMs:0,firstUserLine:"Alpha"},{id:"b",seq:2,mtimeMs:0,firstUserLine:"Beta"}];
 const state:Pick<SessionPanelView,"sessions"|"filter"|"index">={sessions:rows,filter:"beta",index:99};
 expect(filteredSessionPanelItems(state)).toEqual([rows[1]!]);
 expect(selectedSessionPanelItem(state)).toBe(rows[1]);
 expect(selectedSessionPanelItem({...state,filter:"missing"})).toBeUndefined();
 expect(state.index).toBe(99); expect(rows).toHaveLength(2);
});

test("session projection decodes display text without loading the renderer", async () => {
 expect(extractSessionSummary(JSON.stringify({content:[{text:"first"},{text:"second"}]}))).toBe("first second");
 expect(extractSessionSummary(undefined)).toBe("(empty)");
 const source=await Bun.file(new URL("./session-panel-model.ts",import.meta.url)).text();
 expect(new Bun.Transpiler({loader:"ts"}).scan(source).imports).toEqual([]);
});

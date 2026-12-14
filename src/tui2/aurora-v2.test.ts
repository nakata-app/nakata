import { describe, expect, test } from "bun:test";
import { colorToAnsi, getTheme, themeNames } from "./shared/theme.ts";
import { renderTranscriptRow } from "./view.ts";

describe("Aurora V2", () => {
  test("is a separate Claude-Code-inspired palette and leaves Aurora V1 intact", () => {
    const v1 = getTheme("aurora");
    const v2 = getTheme("aurora-v2");
    expect(themeNames()).toContain("aurora-v2");
    expect(v1.assistant).toBe("rgb(118,230,208)"); // Sep 30 Aurora v1 model-output teal
    expect(v1.toolRunning).toBe("rgb(122,222,190)");
    expect(v1.toolTarget).toBe("rgb(130,216,196)");
    expect(v2.markdown.codeBg).toBe("rgb(8,8,105)");
    expect(v2.syntaxFunction).toBe("rgb(180,255,55)");
    expect(v2.question).toBe("rgb(102,204,255)");
    expect(v2.thinking).toBe("rgb(241,166,78)");
  });

  test("only a live assistant tail receives the animated glow", () => {
    const theme = getTheme("aurora-v2");
    const base = { id: "a", kind: "assistant" as const, revision: 0, content: "streaming reply" };
    const liveA = renderTranscriptRow({ ...base, status: "live" }, 60, theme, 0, 0).join("\n");
    const liveB = renderTranscriptRow({ ...base, status: "live" }, 60, theme, 0, 360).join("\n");
    const doneA = renderTranscriptRow({ ...base, status: "complete" }, 60, theme, 0, 0).join("\n");
    const doneB = renderTranscriptRow({ ...base, status: "complete" }, 60, theme, 0, 360).join("\n");
    expect(liveA).not.toBe(liveB);
    expect(liveB).toContain(colorToAnsi("rgb(255,255,255)"));
    expect(doneA).toBe(doneB);
  });
});

import { describe, expect, test } from "bun:test";
import { wantsExplicitImageResults } from "./image-intent.js";

describe("explicit image intent", () => {
  for (const text of [
    "Görselleri göster",
    "Fotoğraf referansı bulabilir misin?",
    "Show me pictures of Kalemegdan",
    "Find photos of Istanbul",
    "Görsel referansları bul",
  ]) {
    test(`allows an explicit image request: ${text}`, () => {
      expect(wantsExplicitImageResults(text)).toBe(true);
    });
  }

  for (const text of [
    "İstanbul resimleri",
    "İstanbul fotoğrafları",
    "fotoğraf kalitesi nasıl anlaşılır?",
    "Bu görsel tasarım dilini açıkla",
    "Görsel istemiyorum, sadece metinle anlat",
    "Fotoğrafları gösterme, sadece yazıyla anlat",
  ]) {
    test(`does not infer an image request: ${text}`, () => {
      expect(wantsExplicitImageResults(text)).toBe(false);
    });
  }

  test("uses only the latest user message, not an old image request", () => {
    expect(wantsExplicitImageResults([
      { role: "user", text: "Show me pictures of Istanbul" },
      { role: "assistant", text: "Here are the photos" },
      { role: "user", text: "Now describe the city's history" },
    ])).toBe(false);
  });
});

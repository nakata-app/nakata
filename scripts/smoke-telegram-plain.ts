#!/usr/bin/env bun
// Smoke: agent markdown -> chat-readable plain text.
// Telegram renders no markdown by default, so unconverted output arrives as
// literal ** and | characters (reported live 2026-07-25). parse_mode is not
// used on purpose: Telegram has no tables and rejects a whole message on one
// bad character, turning a cosmetic issue into a delivery failure.
import { markdownToPlainText as f } from "../src/gateway/telegram-poll.ts";

let passed = 0;
let failed = 0;
const check = (n: string, c: boolean, d = ""): void => {
	if (c) { passed++; console.log(`  ok   ${n}`); }
	else { failed++; console.log(`  FAIL ${n}${d ? ` ${d}` : ""}`); }
};

const bold = f("**kalın** yazı");
check("bold markers removed", bold === "kalın yazı", `-> ${bold}`);

const heading = f("## Başlık\n\nmetin");
check("heading flattened", heading.startsWith("Başlık") && !heading.includes("#"), `-> ${heading}`);

const code = f("`kod` içeren");
check("inline code unwrapped", code === "kod içeren", `-> ${code}`);

const link = f("[Kaynak](https://x.co) bak");
check("link keeps text and url", link === "Kaynak (https://x.co) bak", `-> ${link}`);

const table = f("| Kıdem | Süre |\n|---|---|\n| 6 aydan az | **2 hafta** |");
check("2-col table becomes label: value", table.includes("• 6 aydan az: 2 hafta"), `-> ${table}`);

const wide = f("| A | B | C |\n|---|---|---|\n| 1 | 2 | 3 |");
check("wide table labels each cell", wide.includes("A: 1") && wide.includes("C: 3"), `-> ${wide}`);

const bullets = f("- bir\n- iki");
check("bullets normalised", bullets === "• bir\n• iki", `-> ${bullets}`);

const fence = f("```ts\nconst x = 1;\n```");
check("code fence keeps body, drops ticks", fence === "const x = 1;", `-> ${fence}`);

const rule = f("metin\n\n---\n\ndevam");
check("horizontal rule dropped", !rule.includes("---"), `-> ${rule}`);

const blanks = f("a\n\n\n\n\nb");
check("blank runs collapsed", blanks === "a\n\nb", `-> ${JSON.stringify(blanks)}`);

// Turkish text must survive untouched; a naive emphasis regex can eat it.
const tr = f("İşçinin *hakkı* ve şüphesiz ğüıöç");
check("turkish characters intact", tr === "İşçinin hakkı ve şüphesiz ğüıöç", `-> ${tr}`);

// Multiplication and bare asterisks must not be treated as emphasis.
const math = f("2 * 3 = 6");
check("stray asterisk left alone", math === "2 * 3 = 6", `-> ${math}`);

check("empty input is safe", f("") === "");

console.log(`\nsmoke-telegram-plain: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

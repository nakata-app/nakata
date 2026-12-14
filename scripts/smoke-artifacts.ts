import { promoteArtifactsInMessages } from "../src/artifacts/extract.ts";
import type { ArtifactMeta } from "../src/artifacts/store.ts";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

const saved: string[] = [];
const save = (body: string, language: string): ArtifactMeta => {
	saved.push(body);
	return {
		id: "auto-1",
		title: "example.ts",
		language,
		path: "/tmp/example.ts",
		bytes: Buffer.byteLength(body),
		lines: body.split("\n").length,
		createdAt: "2026-07-18T00:00:00.000Z",
	};
};

const code = Array.from(
	{ length: 12 },
	(_, i) => `const line${i} = ${i};`,
).join("\n");
const r = promoteArtifactsInMessages(
	[{ kind: "assistant", text: `Here:\n\n\`\`\`ts\n${code}\n\`\`\`` }],
	{ save },
);
check(
	"meaningful code fence auto-saves without a command",
	r.created.length === 1 && saved.length === 1,
);
check(
	"chat shows an automatic artifact card",
	r.messages[0]?.text?.includes("Auto-saved artifact") === true,
);
const repeated = promoteArtifactsInMessages(r.messages, { save });
check("automatic artifact promotion is idempotent", repeated.created.length === 0);

const short = promoteArtifactsInMessages(
	[{ kind: "assistant", text: "```ts\nconst x = 1;\n```" }],
	{ save },
);
check("tiny snippets stay inline", short.created.length === 0);

console.error(`\nsmoke-artifacts: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

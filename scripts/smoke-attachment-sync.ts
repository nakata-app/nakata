import { syncAttachmentsToPrompt } from "../src/tui2/shared/attachments.ts";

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

const images = [{ name: "a.png" }, { name: "b.png" }, { name: "c.png" }];
const videos = [{ path: "/tmp/a.mp4" }, { path: "/tmp/b.mp4" }];

{
	const r = syncAttachmentsToPrompt(
		"compare [Image #2] with [Image #3] and [Video #1]",
		images,
		videos,
	);
	check(
		"deleted image card is removed",
		r.images.map((x) => x.name).join(",") === "b.png,c.png",
	);
	check(
		"higher image placeholders are renumbered",
		r.value.includes("[Image #1]") && r.value.includes("[Image #2]"),
	);
	check(
		"video numbering is independent from images",
		r.videos.length === 1 && r.videos[0]?.path === "/tmp/a.mp4",
	);
}

{
	const r = syncAttachmentsToPrompt("plain prompt", images, videos);
	check(
		"deleting every placeholder removes every card",
		r.images.length === 0 && r.videos.length === 0,
	);
}

console.error(`\nsmoke-attachment-sync: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

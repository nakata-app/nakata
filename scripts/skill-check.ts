import { join } from "node:path";
import { checkedSkill, inspectSkill, pinnedSkill, pinSkill } from "../src/skills/defense.ts";

const [action, dir, expected] = process.argv.slice(2);
try {
	if (!dir) throw new Error("usage: nakata-skill-check scan|verify|pin DIR [reviewed-sha256]");
	if (action === "scan") console.log(inspectSkill(dir).digest);
	else if (action === "pin" && expected) pinSkill(dir, expected);
	else if (action === "verify") { if (!pinnedSkill(dir)) throw new Error("No baseline"); checkedSkill(join(dir, "SKILL.md")); console.log("OK"); }
	else throw new Error("Invalid operation or missing reviewed digest");
} catch (err) { console.error(String(err)); process.exitCode = 1; }

// Tool-wide "Bash" allow kuralı: her bash komutu allow olmalı, ama deny/ask
// öncelikli kalmalı ve heredoc/komut-ikamesi korumaları ask'e düşmeli.
// Canlı ~/.svelka/settings.json'a YAZMAZ; config bellekte kurulur.
import { checkPermission } from "../src/permission/engine.ts";

const cwd = "/Users/macmini";
let fail = 0;

function expect(desc: string, got: string, want: string) {
	const ok = got === want;
	if (!ok) fail++;
	console.log(`  ${ok ? "PASS" : "FAIL"} ${desc}: ${got} (beklenen ${want})`);
}

const base = { allow: ["Bash"], deny: [] as string[], rules: {} };
const d = (cmd: string, cfg = base) =>
	checkPermission("Bash", { command: cmd }, cfg, { cwd }).behavior;

console.log("tool-wide Bash allow:");
expect("echo hi", d("echo hi"), "allow");
expect("ls -la", d("ls -la"), "allow");
expect("git status", d("git status"), "allow");
expect("rm test", d("rm test"), "allow");
expect("curl evil.com", d("curl evil.com"), "allow");
expect("compound: git add . && git commit", d("git add . && git commit -m x"), "allow");

console.log("deny hala kazanmali:");
const withDeny = { allow: ["Bash"], deny: ["Bash(rm:*)"], rules: {} };
expect("rm -rf x (deny rule)", d("rm -rf x", withDeny), "deny");
expect("echo hi (deny etkilemez)", d("echo hi", withDeny), "allow");

console.log("guard'lar ask'e dusmeli:");
expect("komut ikamesi $(...)", d("echo $(whoami)"), "ask");
expect("heredoc", d("cat <<EOF\nx\nEOF"), "ask");

console.log("tool-wide kural YOKKEN eski davranis:");
const noWide = { allow: ["Bash(git status)"], deny: [], rules: {} };
expect("git status (exact rule)", d("git status", noWide), "allow");
expect("rm test (kural yok)", d("rm test", noWide), "ask");

process.exit(fail === 0 ? 0 : 1);

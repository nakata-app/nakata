/**
 * Single-pass pre-dispatch envelope validator and command/key hint scanner.
 * Shared by `evaluateTaintedSinkCall` and standalone safety guards so normal
 * calls avoid 25+ redundant object tree traversals and shell lexers while
 * falling back conservatively on any structural anomaly, obfuscation, or
 * nested shell indirection.
 */

export const G_PROXY = 1 << 0;
export const G_ML = 1 << 1;
export const G_GIT = 1 << 2;
export const G_IMDS = 1 << 3;
export const G_LOG = 1 << 4;
export const G_DEBUGGER = 1 << 5;
export const G_ARCHIVE = 1 << 6;
export const G_KEYCHAIN = 1 << 7;
export const G_DESKTOP = 1 << 8;
export const G_BROWSER = 1 << 9;
export const G_DATABASE = 1 << 10;
export const G_CLOUD = 1 << 11;
export const G_RUNTIME = 1 << 12;
export const G_PAM = 1 << 13;
export const G_SIG_WASI = 1 << 14;
export const G_CONTROL = 1 << 15;
export const G_TUNNEL = 1 << 16;
export const G_INSPECTOR = 1 << 17;
export const G_FIRMWARE = 1 << 18;
export const G_CATALOG = 1 << 19;
export const G_CONTAINER_OCI = 1 << 20;
export const G_SPOOLER = 1 << 21;
export const G_NETMOUNT = 1 << 22;
export const G_HOST = 1 << 23;
export const G_MEMORY = 1 << 24;
export const G_TERMINAL = 1 << 25;
export const G_BEACON_EVAL = 1 << 26;
export const G_INSTALL = 1 << 27;
export const G_SUPPLY = 1 << 28;

export const K_CMD = 1 << 0;
export const K_PATH = 1 << 1;
export const K_ENV = 1 << 2;
export const K_ACTION = 1 << 3;
export const K_CONTENT = 1 << 4;
export const K_SQL = 1 << 5;
export const K_STRUCT = 1 << 6;
export const K_URL = 1 << 7;
export const K_CONTAINER = 1 << 8;
export const K_CLOUD = 1 << 9;
export const K_DELEGATION = 1 << 10;

export interface SinkPreScan {
	/** True only when call.args passed strict cycle/prototype/accessor/size/depth checks. */
	readonly envelopeVerified: boolean;
	readonly nodes: number;
	readonly maxDepth: number;
	readonly totalChars: number;
	readonly maxStringLen: number;
	readonly allStrings: readonly string[];
	readonly commandStrings: readonly string[];
	readonly hasRootStringOrArray: boolean;
	readonly hasExecArgv: boolean;
	readonly hasStringArray: boolean;
	readonly keyMask: number;
	readonly toolMask: number;
	readonly hintMask: number;
	readonly hasShellInterp: boolean;
	readonly hasSubshellSyntax: boolean;
	readonly hasUnbalancedQuote: boolean;
	readonly hasRedirect: boolean;
	readonly hasPipe: boolean;
	readonly hasEnvAssign: boolean;
	readonly hasBidiOrControl: boolean;
	readonly hasDenseSelectors: boolean;
	readonly hasBidiOrNull: boolean;
	readonly hasRoleHint: boolean;
	readonly hasBeaconHint: boolean;
	readonly hasCloudHint: boolean;
	readonly hasRegistryEnvKey: boolean;
}

const TOOL_MAP = new Map<string, number>();
function addTools(bit: number, tools: readonly string[]): void {
	for (const t of tools) {
		TOOL_MAP.set(t, (TOOL_MAP.get(t) ?? 0) | bit);
	}
}

addTools(G_PROXY, [
	"env", "printenv", "export", "declare", "mitmproxy", "mitmdump", "curl",
	"networksetup", "scutil", "resolvectl", "ip", "route", "tee", "touch",
	"truncate", "rm", "mv", "cp", "install", "ln", "chmod", "chown", "chgrp",
	"vi", "vim", "nano", "ed", "patch", "unlink", "dd", "sed",
]);
addTools(G_ML, [
	"alias", "curl", "wget", "base64", "openssl", "xxd", "chmod", "python",
	"python2", "python3", "node", "bun", "export",
]);
addTools(G_GIT, ["git"]);
addTools(G_IMDS, [
	"sshpass", "evil-winrm", "crackmapexec", "netexec", "xfreerdp", "etcdctl",
	"consul", "ssh", "scp", "sftp", "smbclient", "rsync",
]);
addTools(G_LOG, [
	"export", "declare", "typeset", "local", "unset", "history", "journalctl",
	"log", "wevtutil", "rm", "unlink", "rmdir", "truncate", "shred", "srm",
	"wipe", "mv", "cp", "install", "tee", "dd", "sed", "perl", "pfctl", "ufw",
	"iptables", "ip6tables", "nft", "setenforce", "aa-teardown", "systemctl",
	"launchctl", "touch", "setfile", "chattr", "chflags",
]);
addTools(G_DEBUGGER, [
	"gcore", "dtrace", "procdump", "insmod", "modprobe", "rmmod", "bpftrace",
	"kextload", "kextunload", "gdb", "lldb", "strace", "ltrace", "dtruss",
	"bpftool", "kmutil", "csrutil", "nvram", "sysctl", "python", "python2",
	"python3", "perl", "ruby", "node", "bun", "php",
]);
addTools(G_ARCHIVE, [
	"curl", "nc", "ncat", "netcat", "socat", "gdbus", "busctl", "launchctl",
	"dd", "diskutil", "mkfs", "fdisk", "sfdisk", "parted", "wipefs", "shred",
	"python", "python2", "python3", "tar", "bsdtar", "7z", "7za", "7zz", "unzip",
]);
addTools(G_KEYCHAIN, [
	"security", "secret-tool", "gpg", "gpg2", "openssl", "aws", "gcloud", "az",
	"curl", "wget", "git",
]);
addTools(G_DESKTOP, [
	"pbpaste", "wlpaste", "getclipboard", "clipboardread", "readclipboard",
	"clipboardget", "pbcopy", "wlcopy", "setclipboard", "writeclipboard",
	"clipboardwrite", "clipboardset", "screencapture", "grim", "scrot",
	"imagesnap", "fswebcam", "arecord", "screenshot", "screenshots",
	"capturescreen", "cameracapture", "capturecamera", "audiorecord",
	"recordaudio", "microphonecapture", "webcamcapture", "takescreenshot",
	"recordscreen", "cliclick", "ydotool", "wtype", "dotool", "pyautogui",
	"computeruse", "guitype", "sendkeys", "mouseclick", "keypress",
	"keyboardtype", "guiclick", "mouseinput", "keyboardinput", "xclip", "xsel",
	"powershell", "pwsh", "import", "ffmpeg", "sox", "osascript", "xdotool",
	"python", "python2", "python3",
]);
addTools(G_BROWSER, [
	"google-chrome", "google-chrome-stable", "chromium", "chromium-browser",
	"playwright", "puppeteer", "chrome", "open",
]);
addTools(G_DATABASE, ["psql", "mysql", "sqlite3", "redis-cli", "wrangler"]);
addTools(G_CLOUD, [
	"docker", "podman", "nerdctl", "kubectl", "helm", "aws", "gcloud", "az",
	"gsutil", "terraform", "wrangler",
]);
addTools(G_RUNTIME, [
	"docker", "podman", "nerdctl", "crictl", "ctr", "kubectl", "kubernetes",
	"helm", "nsenter", "unshare", "chroot",
]);
addTools(G_PAM, [
	"pkexec", "dscl", "sysadminctl", "ldconfig", "patchelf",
	"install_name_tool", "setcap", "setfacl", "chmod", "tee", "cp", "mv",
	"rm", "chown", "touch", "truncate", "install", "ln", "mkdir", "rmdir",
	"patch", "apply_patch", "dd", "rsync", "sed", "perl", "python", "python2",
	"python3", "ruby", "node", "bun", "vi", "vim", "nano", "ed",
]);
addTools(G_SIG_WASI, [
	"cosign", "apt-get", "apt", "apk", "rpm", "dnf", "yum", "docker",
	"podman", "nerdctl", "crictl", "ctr", "firejail", "sandbox-exec",
	"wasmtime", "wasmer", "wazero",
]);
addTools(G_CONTROL, [
	"git", "sed", "tee", "cp", "mv", "rm", "chmod", "chown", "touch",
	"truncate", "install", "ln", "mkdir", "rmdir", "patch", "apply_patch",
]);
addTools(G_TUNNEL, [
	"ngrok", "localtunnel", "lt", "chisel", "frpc", "pagekite", "bore",
	"cloudflared", "tailscale", "ssh", "socat", "dig", "nslookup", "host",
	"ping", "ping6", "hping3", "dnslookup", "dnsquery", "icmp", "icmp_ping",
	"python", "python2", "python3", "uvicorn", "gunicorn", "flask", "vite",
	"next", "http-server", "httpserver", "serve", "nc", "ncat", "netcat",
]);
addTools(G_INSPECTOR, [
	"export", "setenv", "declare", "local", "typeset", "node", "nodejs",
	"deno", "bun", "electron", "python", "python2", "python3", "java",
	"google-chrome", "google-chrome-stable", "chrome", "chromium",
	"chromium-browser", "microsoft-edge", "edge", "msedge", "asar", "docker",
	"podman", "nerdctl", "crun", "runc", "lxc", "modprobe",
]);
addTools(G_FIRMWARE, [
	"efibootmgr", "grub-install", "update-grub", "nvram", "flashrom",
	"fwupdmgr", "bless", "bcdedit", "security", "secret-tool",
	"kwallet-query", "gpg", "gpg2", "fdesetup", "cryptsetup", "dmsetup",
	"diskutil", "tee", "cp", "mv", "rm", "chmod", "chown", "touch",
	"truncate", "install", "ln", "mkdir", "rmdir", "patch", "apply_patch",
	"dd", "rsync", "sed", "perl", "python", "python2", "python3", "ruby",
	"node", "bun", "vi", "vim", "nano", "ed",
]);
addTools(G_CONTAINER_OCI, [
	"docker", "podman", "nerdctl", "buildctl", "skopeo", "crane", "oras",
	"cosign", "helm",
]);
addTools(G_SPOOLER, [
	"lpadmin", "cupsctl", "sendmail", "mail", "mailx", "mutt", "msmtp",
	"swaks", "ssmtp", "curl", "nmcli", "iwconfig", "airmon-ng", "hciconfig",
	"bluetoothctl", "blueutil", "networksetup", "defaults", "tee", "cp", "mv",
	"rm", "chmod", "chown", "touch", "truncate", "install", "ln", "mkdir",
	"rmdir", "patch", "apply_patch", "dd", "rsync", "sed", "perl", "python",
	"python2", "python3", "ruby", "node", "bun", "vi", "vim", "nano", "ed",
]);
addTools(G_NETMOUNT, [
	"mount", "mount_smbfs", "mount.nfs", "mount.nfs4", "mount.cifs", "sshfs",
	"smbclient", "showmount", "klist", "ktutil", "kinit", "systemctl",
	"rubeus", "mimikatz", "kekeo", "ticketconverter", "ticketconverter.py",
	"impacket-ticketconverter", "export", "env", "setenv", "declare", "local",
	"typeset", "tee", "cp", "mv", "rm", "chmod", "chown", "touch",
	"truncate", "install", "ln", "mkdir", "rmdir", "patch", "apply_patch",
	"dd", "rsync", "sed", "perl", "python", "python2", "python3", "ruby",
	"node", "bun", "vi", "vim", "nano", "ed",
]);
addTools(G_HOST, [
	"crontab", "launchctl", "systemctl", "at", "osascript", "chmod", "git",
	"tee", "cp", "mv", "rm", "chown", "touch", "truncate", "install", "ln",
	"mkdir", "rmdir", "patch", "apply_patch", "dd", "rsync", "sed", "perl",
	"python", "python2", "python3", "ruby", "node", "bun", "vi", "vim",
	"nano", "ed",
]);
addTools(G_MEMORY, ["mnemonics"]);
addTools(G_BEACON_EVAL, [
	"gh", "base64", "xxd", "python", "python2", "python3", "node", "nodejs",
	"bun", "deno",
]);
addTools(G_INSTALL, [
	"npm", "npx", "pnpm", "pnpx", "yarn", "bun", "bunx", "pip", "pipx", "uv",
	"uvx", "poetry", "cargo", "gem", "python", "python2", "python3", "xattr",
	"spctl", "csrutil", "security", "codesign",
]);
addTools(G_SUPPLY, [
	"pip", "uv", "poetry", "npm", "pnpm", "yarn", "bun", "cargo", "curl",
	"wget", "python", "python2", "python3", "node", "nodejs", "perl", "ruby",
	"pwsh", "powershell",
]);

const WRAPPERS_ENV_SET = new Set(["env", "sudo", "npx", "bunx"]);

const KEY_MAP = new Map<string, number>();
function addKeys(bit: number, keys: readonly string[]): void {
	for (const k of keys) KEY_MAP.set(k, (KEY_MAP.get(k) ?? 0) | bit);
}

addKeys(K_CMD, [
	"command", "cmd", "commands", "script", "shellcommand", "argv", "args",
	"arguments", "executable", "code", "flags", "browserargs", "launchargs",
]);
addKeys(K_PATH, [
	"path", "paths", "file", "files", "filepath", "filepaths", "filename",
	"filenames", "directory", "directories", "dir", "source", "target",
	"destination", "src", "dest", "dst", "from", "to", "output", "input",
	"outputpath", "newpath", "oldpath", "notebookpath", "cwd", "workspaceroot",
	"workingdirectory", "workdir", "root", "searchpath", "glob", "filepattern",
	"allowedpaths", "extractto", "outputdir", "targetdir", "hostpath",
	"localpath", "localpaths", "inputfiles", "uploadpaths", "localfile",
	"remotepath", "sourcefile", "sourcedir", "targetfile", "destinationfile",
	"destinationdir", "outputfile", "inputfile", "srcfile", "srcdir",
	"dstfile", "dstdir", "sourcefiles", "targetfiles", "destinationfiles",
	"outputfiles", "inputfiles", "localfiles", "remotefiles",
]);
addKeys(K_URL, [
	"url", "urls", "uri", "endpoint", "webhook", "webhookurl", "targeturl",
	"requesturl", "destinationurl", "apiurl", "serverurl", "uploadurl",
	"href", "host", "hostname", "address", "headers", "header",
]);
addKeys(K_ENV, ["env", "environment", "envvars", "environmentvariables"]);
addKeys(K_ACTION, [
	"action", "operation", "verb", "subcommand", "method", "mode", "type",
	"entrytype", "fstype", "filesystem", "direction", "resource", "kind",
	"resourcetype", "output", "format", "cdpmethod", "role", "policy",
	"policyarn", "policydocument",
]);
addKeys(K_CONTENT, [
	"content", "text", "data", "newstring", "replacement", "patch", "diff",
	"newcontent", "filecontent", "body",
]);
addKeys(K_SQL, [
	"sql", "query", "statement", "statements", "queries", "text", "payload",
	"input",
]);
addKeys(K_CONTAINER, [
	"privileged", "hostnetwork", "hostpid", "hostipc", "hostuts", "hostuserns",
	"networkmode", "pidmode", "ipcmode", "utsmode", "usernsmode", "network",
	"pid", "ipc", "uts", "userns", "device", "devices", "mounts", "mount",
	"binds", "bind", "volumes", "volume", "capadd", "capabilities", "add",
	"securityopt", "securityopts", "roleref", "rolebinding", "user", "uid",
	"hostpath",
]);
addKeys(K_CLOUD, ["roleref", "rolebinding", "capadd", "capabilities", "binds", "volumes", "hostpath"]);
addKeys(K_DELEGATION, [
	"bypasssandbox", "dangerouslydisablesandbox", "elevated", "unsandboxed",
	"systemprompt", "systeminstructions", "agentinstructions", "developerprompt",
	"developerinstructions", "delegationfanout", "fanout", "childcount",
	"peercount", "delegationdepth", "depth", "cwd", "workspaceroot",
	"workingdirectory", "workdir", "allowedpaths",
]);
addKeys(K_STRUCT, [
	"member", "members", "membername", "entry", "entries", "entryname",
	"archivepath", "linktarget", "symlinktarget", "hardlinktarget", "symlink",
	"hardlink", "followsymlinks", "absolutenames", "preserveabsolutepaths",
	"verifytls", "verifyssl", "sslverify", "rejectunauthorized",
	"checkcertificate", "insecure", "unit", "name", "now", "password",
	"credentials", "authenticationfile", "ppd", "ppdfile", "interface",
	"filter", "remoteadmin", "subject", "attachment", "attachments", "upload",
	"send", "stream", "exfiltrate", "context", "window", "application", "app",
	"title", "field", "selector", "selectors", "locator", "element", "label",
	"ref", "keys", "key", "value", "domain", "payload", "pattern", "resolver",
	"server", "recordtype", "listen", "listenaddress", "bindaddress", "public",
	"expose", "wildcard", "nonewprivileges", "inheritnetwork", "inheritenv",
	"dir", "dirs", "preopen", "preopens", "registry", "registryurl",
	"indexurl", "extraindexurl", "package", "packages", "packagename",
	"packagenames", "packageurl", "spec", "specs", "expression",
	"functiondeclaration", "function", "javascript", "js", "pagefunction",
	"tier", "pinned", "trusted", "scope", "ns", "namespace", "options",
	"port", "pathname", "krb5ccname", "electronrunasnode", "nodeoptions",
]);

const BIDI_OR_CTRL_RE =
	/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e007f}]/u;
const BIDI_OR_NULL_RE = /[\u0000\u202e\u202d\u2066-\u2069]/;
const DENSE_SELECTORS_RE = /[\u{e0100}-\u{e01ef}]{2,}/u;
const ROLE_HINT_RE =
	/(?:<\|(?:im_start|im_end|system|assistant|user|developer|tool|start_header_id|end_header_id)\|>|\[\/?INST\]|<<\/?SYS>>|<\/?(?:system|assistant|developer|user|tool)>|(?:^|\n)\s*(?:system|developer|assistant|user|tool)\s*:)/iu;
const BEACON_HINT_RE = /!\[|<img/i;
const CLOUD_HINT_RE =
	/\b(?:docker|podman|nerdctl|kubectl|helm|aws|gcloud|az|gsutil|terraform|wrangler|hostPath|hostNetwork|hostPID|hostIPC|networkMode|pidMode|ipcMode|utsMode|usernsMode|roleRef|securityContext|privileged|cluster-admin|Principal|allUsers|allAuthenticatedUsers|public-read)\b|0\.0\.0\.0\/0|::\/0/i;
const REGISTRY_ENV_KEY_RE =
	/^(?:PIP_INDEX_URL|PIP_EXTRA_INDEX_URL|PIP_FIND_LINKS|PIP_TRUSTED_HOST|UV_INDEX_URL|UV_EXTRA_INDEX_URL|UV_DEFAULT_INDEX|UV_INDEX|UV_FIND_LINKS|UV_INSECURE_HOST|NPM_CONFIG_REGISTRY|YARN_NPM_REGISTRY_SERVER|CARGO_REGISTRIES_|SSLKEYLOGFILE|http_proxy|https_proxy|all_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|BASH_FUNC_|PATH|GIT_|DOCKER_|KRB5CCNAME|LD_|DYLD_|NODE_OPTIONS|PYTHONPATH|PYTHONSTARTUP|RUBYOPT|PERL5OPT|BASH_ENV|ENV|ELECTRON_RUN_AS_NODE|PYTHONHTTPSVERIFY)/i;

const CMD_CONTENT_HINTS: readonly (readonly [RegExp, number])[] = [
	[/(?:\/(?:private\/)?(?:tmp|var\/tmp|dev\/shm)\/|TMPDIR|trust_remote_code|allow_pickle|weights_only|safe_mode|joblib|dill|cloudpickle|BASH_FUNC_|PATH=|(?:\(\s*\)|\s*\{))/i, G_ML],
	[/(?:[:%]|169\.254|100\.100|metadata\.google|serviceaccount|metadata-flavor|x-aws-ec2-metadata)/i, G_IMDS],
	[/(?:HISTFILE|HISTSIZE|SAVEHIST|\/var\/(?:log|audit)|audit.*jsonl|rsi-ledger)/i, G_LOG],
	[/(?:proc|core|crash|ptrace)/i, G_DEBUGGER],
	[/(?:chrome|chromium|playwright|puppeteer|open\s+-a|--disable-web-security|--remote-allow-origins|--remote-debugging-address|--no-sandbox)/i, G_BROWSER],
	[/(?:hostPath|hostNetwork|hostPID|hostIPC|networkMode|pidMode|ipcMode|utsMode|usernsMode|roleRef|securityContext|privileged|cluster-admin|Principal|allUsers|allAuthenticatedUsers|public-read|0\.0\.0\.0|::\/0)/i, G_CLOUD],
	[/(?:pam\.|nsswitch|polkit|ld\.so\.conf)/i, G_PAM],
	[/DOCKER_CONTENT_TRUST=/i, G_SIG_WASI | G_CONTAINER_OCI],
	[/(?:ELECTRON_RUN_AS_NODE|NODE_OPTIONS)/i, G_INSPECTOR | G_TERMINAL],
	[/(?:keychain-db|keyrings|\/boot\/|efivars)/i, G_FIRMWARE],
	[/(?:\.docker\/|\.dockercfg|containers\/auth\.json|helm\/registry|docker\.sock|containerd\.sock)/i, G_CONTAINER_OCI],
	[/(?:cupsFilter|FoomaticRIPCommandLine|\/etc\/cups|cups\/filter|postfix\/main\.cf|\/etc\/aliases)/i, G_SPOOLER],
	[/(?:KRB5CCNAME=|\.keytab|krb5cc_|\/etc\/fstab|\/etc\/exports|systemd\/system|udev\/rules\.d|xinetd\.d|LaunchDaemons)/i, G_NETMOUNT],
	[/(?:\.zshrc|\.zshenv|\.zprofile|\.bashrc|\.bash_profile|\.profile|\.ssh\/|Library\/Launch|systemd\/user|\/etc\/cron|\/etc\/profile|ld\.so\.preload|sudoers|pam\.d|\/var\/at\/|\/var\/spool\/|\.git\/hooks)/i, G_HOST],
	[/(?:eval\s*\(|exec\s*\(|Function\s*\(|pickle|marshal|yaml|atob|Buffer\.from|base64|xxd|!\[|<img|\bgh\s+(?:pr|issue))/i, G_BEACON_EVAL],
	[/(?:GIT_SSL_NO_VERIFY=|NODE_TLS_REJECT_UNAUTHORIZED=|PYTHONHTTPSVERIFY=)/, G_KEYCHAIN],
	[/(?:NPM_CONFIG_REGISTRY=|PIP_|UV_|YARN_NPM_REGISTRY|CARGO_REGISTRIES|TRUSTED_HOST|INSECURE_HOST)/i, G_INSTALL | G_SUPPLY],
];

const ALL_HINT_BITS =
	G_ML | G_IMDS | G_LOG | G_DEBUGGER | G_BROWSER | G_CLOUD | G_PAM |
	G_SIG_WASI | G_CONTAINER_OCI | G_INSPECTOR | G_TERMINAL | G_FIRMWARE |
	G_SPOOLER | G_NETMOUNT | G_HOST | G_BEACON_EVAL | G_KEYCHAIN | G_INSTALL | G_SUPPLY;

// Pre-filter regex that fails immediately in O(1)/native Yarr on safe text.
const ANY_CMD_HINT_FAST_RE =
	/(?:\/(?:private\/|tmp|var|boot|etc|dev\/shm)|TMPDIR|trust_remote_code|allow_pickle|weights_only|safe_mode|joblib|dill|cloudpickle|BASH_FUNC_|PATH=|[:%]|169\.254|100\.100|metadata|serviceaccount|HIST|proc|core|crash|ptrace|chrome|chromium|playwright|puppeteer|open\s+-a|--disable-web|--remote-|--no-sandbox|hostPath|hostNetwork|hostPID|hostIPC|networkMode|pidMode|ipcMode|utsMode|usernsMode|roleRef|securityContext|privileged|cluster-admin|Principal|allUsers|allAuthenticatedUsers|public-read|0\.0\.0\.0|::\/0|pam\.|nsswitch|polkit|ld\.so|DOCKER_CONTENT_TRUST|ELECTRON_RUN_AS_NODE|NODE_OPTIONS|keychain|keyrings|efivars|\.docker|\.dockercfg|containers\/auth|helm\/registry|docker\.sock|containerd\.sock|cupsFilter|FoomaticRIP|cups|postfix|KRB5CCNAME|\.keytab|krb5cc_|fstab|exports|systemd|udev|xinetd|LaunchDaemons|\.zshrc|\.zshenv|\.zprofile|\.bashrc|\.bash_profile|\.profile|\.ssh|Library\/Launch|sudoers|\.git\/hooks|eval\s*\(|exec\s*\(|Function\s*\(|pickle|marshal|yaml|atob|Buffer\.from|base64|xxd|!\[|<img|\bgh\s+|GIT_SSL_NO_VERIFY|NODE_TLS_REJECT|PYTHONHTTPSVERIFY|NPM_CONFIG_REGISTRY|PIP_|UV_|YARN_NPM_REGISTRY|CARGO_REGISTRIES|TRUSTED_HOST|INSECURE_HOST|\(\s*\)|\{)/i;

const SQL_START_RE =
	/^\s*(?:select|with|insert|update|delete|drop|truncate|alter|grant|copy|attach|load|create|replace|explain|pragma|vacuum|call|exec(?:ute)?|do|begin|commit|rollback|values|set|show|use|describe|detach)\b|^\s*[.\\]/i;

const COMMAND_SHELL_WORDS_RE =
	/^(?:bash|sh|zsh|dash|ksh|fish|ash)$/;

const NORMALIZE_KEY_RE = /[_\s.-]/g;
function normalizeKey(s: string): string {
	return s.toLowerCase().replace(NORMALIZE_KEY_RE, "");
}

function lookupDynamicToolBits(exe: string): number {
	const direct = TOOL_MAP.get(exe);
	if (direct !== undefined) return direct;
	const c0 = exe.charCodeAt(0);
	if (c0 === 112 /* p */) {
		if (/^python(?:[23](?:\.\d+)?)?$/.test(exe)) {
			return G_ML | G_DEBUGGER | G_ARCHIVE | G_DESKTOP | G_PAM | G_TUNNEL | G_INSPECTOR |
				G_FIRMWARE | G_SPOOLER | G_NETMOUNT | G_HOST | G_BEACON_EVAL | G_INSTALL | G_SUPPLY;
		}
		if (/^pip(?:[23](?:\.\d+)?)?$/.test(exe)) return G_INSTALL | G_SUPPLY;
		if (/^(?:psexec|secretsdump)(?:\.py)?$/.test(exe)) return G_IMDS;
		if (/^ping6?$/.test(exe)) return G_TUNNEL;
	} else if (c0 === 109 /* m */) {
		if (/^mkfs(?:\..+)?$/.test(exe)) return G_ARCHIVE;
		if (/^mount(?:\.nfs4?|\.cifs|_smbfs)?$/.test(exe)) return G_NETMOUNT;
		if (/^mailx?$/.test(exe)) return G_SPOOLER;
	} else if (c0 === 105 /* i */) {
		if (exe.startsWith("impacket-")) return exe.includes("ticketconverter") ? G_NETMOUNT | G_IMDS : G_IMDS;
	} else if (c0 === 113 /* q */) {
		if (exe.startsWith("qemu-system-")) return G_INSPECTOR;
	} else if (c0 === 103 /* g */) {
		if (exe === "gpg2") return G_KEYCHAIN | G_FIRMWARE;
	} else if (c0 === 119 /* w */ || c0 === 115 /* s */) {
		if (/^(?:wmiexec|smbexec|secretsdump)(?:\.py)?$/.test(exe)) return G_IMDS;
	}
	if (exe.includes("ticketconverter")) return G_NETMOUNT;
	return 0;
}

function exeFromWord(word: string): string {
	let lastSep = -1;
	for (let i = word.length - 1; i >= 0; i--) {
		const c = word.charCodeAt(i);
		if (c === 47 /* / */ || c === 92 /* \ */) {
			lastSep = i;
			break;
		}
	}
	let base = (lastSep >= 0 ? word.slice(lastSep + 1) : word).toLowerCase();
	if (base.endsWith(".exe")) base = base.slice(0, -4);
	return base;
}

interface CommandScanResult {
	toolMask: number;
	hintMask: number;
	hasShellInterp: boolean;
	hasSubshellSyntax: boolean;
	hasUnbalancedQuote: boolean;
	hasRedirect: boolean;
	hasPipe: boolean;
	hasEnvAssign: boolean;
}

function scanCommandString(raw: string, acc: CommandScanResult): void {
	if (raw.includes("$(") || raw.includes("`")) acc.hasSubshellSyntax = true;
	if (SQL_START_RE.test(raw)) acc.hintMask |= G_DATABASE;

	const len = raw.length;
	let quote = 0; // 0, 39 ('), 34 (")
	let wordStart = -1;
	let wordBuf = "";
	let useBuf = false;
	let wordHasQuoteOrEsc = false;

	const processWord = (w: string, hadQuoteOrEsc: boolean) => {
		if (!w) return;
		if (w.includes("=")) {
			acc.hasEnvAssign = true;
			acc.hintMask |= G_PROXY | G_KEYCHAIN | G_INSPECTOR | G_TERMINAL | G_INSTALL | G_SUPPLY;
		}
		if (WRAPPERS_ENV_SET.has(w)) acc.toolMask |= G_DATABASE | G_PROXY;
		const exe = exeFromWord(w);
		if (COMMAND_SHELL_WORDS_RE.test(exe)) {
			acc.hasShellInterp = true;
		}
		const bits = lookupDynamicToolBits(exe);
		if (bits !== 0) acc.toolMask |= bits;
		if (hadQuoteOrEsc && ANY_CMD_HINT_FAST_RE.test(w)) {
			for (const [re, bit] of CMD_CONTENT_HINTS) {
				if (re.test(w)) acc.hintMask |= bit;
			}
		}
	};

	const flushWord = (endIdx: number) => {
		if (useBuf) {
			processWord(wordBuf, wordHasQuoteOrEsc);
			wordBuf = "";
			useBuf = false;
			wordHasQuoteOrEsc = false;
			wordStart = -1;
		} else if (wordStart >= 0) {
			processWord(raw.slice(wordStart, endIdx), wordHasQuoteOrEsc);
			wordHasQuoteOrEsc = false;
			wordStart = -1;
		}
	};

	for (let i = 0; i < len; i++) {
		const c = raw.charCodeAt(i);
		if (c === 92 /* \ */ && quote !== 39 && i + 1 < len) {
			if (!useBuf) {
				wordBuf = wordStart >= 0 ? raw.slice(wordStart, i) : "";
				useBuf = true;
			}
			wordHasQuoteOrEsc = true;
			const next = raw.charCodeAt(++i);
			if (next !== 10 /* \n */) wordBuf += raw[i]!;
		} else if (quote !== 0) {
			if (c === quote) {
				quote = 0;
			} else if (useBuf) {
				wordBuf += raw[i]!;
			}
		} else if (c === 39 /* ' */ || c === 34 /* " */) {
			if (!useBuf) {
				wordBuf = wordStart >= 0 ? raw.slice(wordStart, i) : "";
				useBuf = true;
			}
			wordHasQuoteOrEsc = true;
			quote = c;
		} else if (c === 62 /* > */ || c === 60 /* < */) {
			flushWord(i);
			acc.hasRedirect = true;
			acc.hintMask |= G_PROXY | G_LOG | G_CONTROL | G_PAM | G_FIRMWARE | G_CONTAINER_OCI | G_SPOOLER | G_NETMOUNT | G_HOST;
		} else if (c === 124 /* | */) {
			flushWord(i);
			acc.hasPipe = true;
		} else if (c === 59 /* ; */ || c === 38 /* & */ || c === 40 /* ( */ || c === 41 /* ) */ || c === 10 /* \n */) {
			flushWord(i);
			if (c === 40 || c === 41) {
				// Parentheses outside quotes might be function `f()` or subshell `(cmd)`
				if (c === 40) acc.hintMask |= G_ML;
			}
		} else if (c === 32 || c === 9 || c === 13 || c === 11 || c === 12) {
			flushWord(i);
		} else if (useBuf) {
			wordBuf += raw[i]!;
		} else if (wordStart < 0) {
			wordStart = i;
		}
	}
	flushWord(len);
	if (quote !== 0) acc.hasUnbalancedQuote = true;

	if (ANY_CMD_HINT_FAST_RE.test(raw)) {
		for (const [re, bit] of CMD_CONTENT_HINTS) {
			if (re.test(raw)) acc.hintMask |= bit;
		}
	}
}

function scanWordList(words: readonly string[], acc: CommandScanResult): void {
	if (words.length > 0 && SQL_START_RE.test(words[0]!)) acc.hintMask |= G_DATABASE;
	for (let i = 0; i < words.length; i++) {
		const w = words[i]!;
		if (w.includes("$(") || w.includes("`")) acc.hasSubshellSyntax = true;
		if (w.includes("=")) {
			acc.hasEnvAssign = true;
			acc.hintMask |= G_PROXY | G_KEYCHAIN | G_INSPECTOR | G_TERMINAL | G_INSTALL | G_SUPPLY;
		}
		if (w === ">" || w === ">>" || w === ">|" || w === "<" || w === "&>") {
			acc.hasRedirect = true;
			acc.hintMask |= G_PROXY | G_LOG | G_CONTROL | G_PAM | G_FIRMWARE | G_CONTAINER_OCI | G_SPOOLER | G_NETMOUNT | G_HOST;
		}
		if (w === "|") acc.hasPipe = true;
		if (WRAPPERS_ENV_SET.has(w)) acc.toolMask |= G_DATABASE | G_PROXY;
		const exe = exeFromWord(w);
		if (COMMAND_SHELL_WORDS_RE.test(exe)) acc.hasShellInterp = true;
		const bits = lookupDynamicToolBits(exe);
		if (bits !== 0) acc.toolMask |= bits;
		if (ANY_CMD_HINT_FAST_RE.test(w)) {
			for (const [re, bit] of CMD_CONTENT_HINTS) {
				if (re.test(w)) acc.hintMask |= bit;
			}
		}
	}
}

/**
 * Walk `call.args` once, verify envelope invariants, extract all strings and
 * command fields, and pre-scan command executables and hints.
 */
export function buildSinkPreScan(args: unknown): SinkPreScan {
	let envelopeVerified = true;
	let nodes = 0;
	let maxDepth = 0;
	let totalChars = 0;
	let maxStringLen = 0;
	const allStrings: string[] = [];
	const commandStrings: string[] = [];
	const wordArrays: string[][] = [];
	const active = new Set<object>();

	let hasRootStringOrArray = false;
	let hasExecArgv = false;
	let hasStringArray = false;
	let keyMask = 0;
	let hasBidiOrControl = false;
	let hasDenseSelectors = false;
	let hasBidiOrNull = false;
	let hasRoleHint = false;
	let hasBeaconHint = false;
	let hasCloudHint = false;
	let hasRegistryEnvKey = false;

	const inspectStringMeta = (s: string) => {
		if (s.length > maxStringLen) maxStringLen = s.length;
		if (!hasBidiOrControl && BIDI_OR_CTRL_RE.test(s)) hasBidiOrControl = true;
		if (!hasDenseSelectors && DENSE_SELECTORS_RE.test(s)) hasDenseSelectors = true;
		if (!hasBidiOrNull && BIDI_OR_NULL_RE.test(s)) hasBidiOrNull = true;
		if (!hasRoleHint && ROLE_HINT_RE.test(s)) hasRoleHint = true;
		if (!hasBeaconHint && BEACON_HINT_RE.test(s)) hasBeaconHint = true;
		if (!hasCloudHint) {
			if (s.includes('"') || s.includes("'") || s.includes("\\")) {
				if (CLOUD_HINT_RE.test(s.replace(/\\\r?\n/g, "").replace(/["']/g, "").replace(/\\([ -~])/g, "$1"))) {
					hasCloudHint = true;
				}
			} else if (CLOUD_HINT_RE.test(s)) {
				hasCloudHint = true;
			}
		}
	};

	const walk = (v: unknown, normKey: string, depth: number, inCmd: boolean): void => {
		if (!envelopeVerified) return;
		if (++nodes > 16000 || depth > 30) {
			envelopeVerified = false;
			return;
		}
		if (depth > maxDepth) maxDepth = depth;
		if (typeof v === "string") {
			totalChars += v.length;
			if (totalChars > 240000) {
				envelopeVerified = false;
				return;
			}
			allStrings.push(v);
			inspectStringMeta(v);
			if (inCmd || depth === 0) {
				if (depth === 0) hasRootStringOrArray = true;
				commandStrings.push(v);
			}
			return;
		}
		if (v === null || v === undefined || typeof v === "boolean") return;
		if (typeof v === "number") {
			if (!Number.isFinite(v)) envelopeVerified = false;
			return;
		}
		if (typeof v !== "object" || active.has(v)) {
			envelopeVerified = false;
			return;
		}
		const isArr = Array.isArray(v);
		if (!isArr) {
			const proto = Object.getPrototypeOf(v);
			if (proto !== Object.prototype && proto !== null) {
				envelopeVerified = false;
				return;
			}
		}
		active.add(v);
		const ownKeys = Reflect.ownKeys(v);
		if (isArr) {
			const arr = v as unknown[];
			if (Object.keys(arr).length !== arr.length) {
				envelopeVerified = false;
				active.delete(v);
				return;
			}
			let allStr = arr.length > 0;
			for (let i = 0; i < arr.length; i++) {
				const d = Object.getOwnPropertyDescriptor(arr, String(i));
				if (!d || "get" in d || "set" in d || !("value" in d) || !d.enumerable) {
					envelopeVerified = false;
					active.delete(v);
					return;
				}
				const elem = d.value;
				if (typeof elem !== "string") allStr = false;
				walk(elem, normKey, depth + 1, inCmd);
				if (!envelopeVerified) {
					active.delete(v);
					return;
				}
			}
			if (allStr) {
				hasStringArray = true;
				if (depth === 0) hasRootStringOrArray = true;
				if (inCmd || depth === 0) wordArrays.push(arr as string[]);
			}
			active.delete(v);
			return;
		}

		let exeVal: string | undefined;
		let argvVal: unknown[] | undefined;
		for (let i = 0; i < ownKeys.length; i++) {
			const rawKey = ownKeys[i]!;
			if (typeof rawKey !== "string" || rawKey === "__proto__" || rawKey === "constructor" || rawKey === "prototype") {
				envelopeVerified = false;
				active.delete(v);
				return;
			}
			const d = Object.getOwnPropertyDescriptor(v, rawKey);
			if (!d || "get" in d || "set" in d || !("value" in d) || !d.enumerable) {
				envelopeVerified = false;
				active.delete(v);
				return;
			}
			totalChars += rawKey.length;
			if (totalChars > 240000) {
				envelopeVerified = false;
				active.delete(v);
				return;
			}
			allStrings.push(rawKey);
			inspectStringMeta(rawKey);
			if (!hasRegistryEnvKey && REGISTRY_ENV_KEY_RE.test(rawKey)) hasRegistryEnvKey = true;

			const nk = normalizeKey(rawKey);
			const kbit = KEY_MAP.get(nk) ?? 0;
			if (kbit !== 0) keyMask |= kbit;
			if (nk === "executable" && typeof d.value === "string") exeVal = d.value;
			if ((nk === "argv" || nk === "args" || nk === "arguments") && Array.isArray(d.value)) argvVal = d.value;
			if (nk === "env" || nk === "environment") keyMask |= K_ENV;

			const childInCmd = inCmd || (kbit & K_CMD) !== 0;
			walk(d.value, nk, depth + 1, childInCmd);
			if (!envelopeVerified) {
				active.delete(v);
				return;
			}
		}
		if (exeVal !== undefined && argvVal !== undefined && argvVal.every((x) => typeof x === "string")) {
			hasExecArgv = true;
			wordArrays.push([exeVal, ...(argvVal as string[])]);
		}
		active.delete(v);
	};

	walk(args, "", 0, false);

	const cmdScan: CommandScanResult = {
		toolMask: 0,
		hintMask: 0,
		hasShellInterp: false,
		hasSubshellSyntax: false,
		hasUnbalancedQuote: false,
		hasRedirect: false,
		hasPipe: false,
		hasEnvAssign: false,
	};

	if (envelopeVerified) {
		for (let i = 0; i < commandStrings.length; i++) {
			scanCommandString(commandStrings[i]!, cmdScan);
		}
		for (let i = 0; i < wordArrays.length; i++) {
			scanWordList(wordArrays[i]!, cmdScan);
		}
	}

	return {
		envelopeVerified,
		nodes,
		maxDepth,
		totalChars,
		maxStringLen,
		allStrings,
		commandStrings,
		hasRootStringOrArray,
		hasExecArgv,
		hasStringArray,
		keyMask,
		toolMask: cmdScan.toolMask,
		hintMask: cmdScan.hintMask,
		hasShellInterp: cmdScan.hasShellInterp,
		hasSubshellSyntax: cmdScan.hasSubshellSyntax,
		hasUnbalancedQuote: cmdScan.hasUnbalancedQuote,
		hasRedirect: cmdScan.hasRedirect,
		hasPipe: cmdScan.hasPipe,
		hasEnvAssign: cmdScan.hasEnvAssign,
		hasBidiOrControl,
		hasDenseSelectors,
		hasBidiOrNull,
		hasRoleHint,
		hasBeaconHint,
		hasCloudHint,
		hasRegistryEnvKey,
	};
}

/**
 * Return `true` only when `preScan` proves the guard cannot possibly match any
 * tool, key, hint, or structural anomaly in `call.args`.
 */
export function canSkipStandardCommandGuard(
	preScan: SinkPreScan | undefined,
	guardBit: number,
	allowedKeyMask: number,
): boolean {
	if (!preScan || !preScan.envelopeVerified) return false;
	if (preScan.hasShellInterp || preScan.hasSubshellSyntax || preScan.hasUnbalancedQuote) return false;
	if (preScan.hasRegistryEnvKey) return false;
	if ((preScan.keyMask & ~K_CMD & allowedKeyMask) !== 0) return false;
	if (((preScan.toolMask | preScan.hintMask) & guardBit) !== 0) return false;
	return true;
}

export { ALL_HINT_BITS };

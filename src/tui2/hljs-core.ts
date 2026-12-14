// Shared highlight.js core instance with curated real-world coding, markup,
// config, and shell languages. Avoids bundling ~145 obscure grammars
// (mathematica 132KB, isbl 106KB, 1c, abnf, coq, inform7, maxima, sqf, etc.)
// that inflated nakata.bin by >1 MiB, and defers loading both core and all 53
// grammars via static-literal require() until the first syntax highlight call
// so TUI startup pays zero highlight.js parse/init cost.

import type hljsDefault from "highlight.js";

type HLJSApi = typeof hljsDefault;
type LanguageFn = Parameters<HLJSApi["registerLanguage"]>[1];

// Static string-literal require() lets Bun bundle every curated grammar into
// the standalone binary as lazy __commonJS factories while keeping startup
// import cost near 0ms.
declare const require: (id: string) => unknown;

function unwrapDefault<T>(mod: unknown): T {
	if (mod && typeof mod === "object" && "default" in mod) {
		return (mod as { default: T }).default;
	}
	return mod as T;
}

let loaded: HLJSApi | undefined;

function loadHljs(): HLJSApi {
	if (loaded) return loaded;
	const core = unwrapDefault<HLJSApi>(require("highlight.js/lib/core"));
	const languages: ReadonlyArray<readonly [string, LanguageFn]> = [
		["awk", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/awk"))],
		["bash", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/bash"))],
		["c", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/c"))],
		["clojure", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/clojure"))],
		["cmake", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/cmake"))],
		["cpp", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/cpp"))],
		["csharp", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/csharp"))],
		["css", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/css"))],
		["dart", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/dart"))],
		["diff", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/diff"))],
		["dns", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/dns"))],
		["dockerfile", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/dockerfile"))],
		["elixir", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/elixir"))],
		["erlang", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/erlang"))],
		["glsl", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/glsl"))],
		["go", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/go"))],
		["gradle", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/gradle"))],
		["groovy", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/groovy"))],
		["haskell", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/haskell"))],
		["http", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/http"))],
		["ini", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/ini"))],
		["java", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/java"))],
		["javascript", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/javascript"))],
		["json", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/json"))],
		["kotlin", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/kotlin"))],
		["less", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/less"))],
		["lisp", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/lisp"))],
		["lua", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/lua"))],
		["makefile", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/makefile"))],
		["markdown", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/markdown"))],
		["nginx", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/nginx"))],
		["nix", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/nix"))],
		["objectivec", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/objectivec"))],
		["ocaml", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/ocaml"))],
		["perl", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/perl"))],
		["php", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/php"))],
		["plaintext", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/plaintext"))],
		["powershell", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/powershell"))],
		["properties", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/properties"))],
		["protobuf", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/protobuf"))],
		["python", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/python"))],
		["r", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/r"))],
		["ruby", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/ruby"))],
		["rust", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/rust"))],
		["scala", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/scala"))],
		["scss", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/scss"))],
		["shell", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/shell"))],
		["sql", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/sql"))],
		["swift", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/swift"))],
		["typescript", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/typescript"))],
		["vim", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/vim"))],
		["xml", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/xml"))],
		["yaml", unwrapDefault<LanguageFn>(require("highlight.js/lib/languages/yaml"))],
	];
	for (const [name, definition] of languages) {
		core.registerLanguage(name, definition);
	}
	loaded = core;
	return core;
}

const lazyHljs: HLJSApi = new Proxy({} as HLJSApi, {
	get(_target, prop) {
		const real = loadHljs();
		const value = Reflect.get(real, prop, real);
		return typeof value === "function" ? value.bind(real) : value;
	},
	has(_target, prop) {
		return Reflect.has(loadHljs(), prop);
	},
	ownKeys() {
		return Reflect.ownKeys(loadHljs());
	},
	getOwnPropertyDescriptor(_target, prop) {
		const real = loadHljs();
		const desc = Reflect.getOwnPropertyDescriptor(real, prop);
		return desc ? { ...desc, configurable: true } : undefined;
	},
});

export default lazyHljs;

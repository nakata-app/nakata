import type { PromptCommand } from "../types.ts";

// /design, a prompt command. It does not call any external service; it expands
// the user's site description into a self-contained design brief that drives the
// normal agent loop. Pure and unit-testable.
//
// The rule set distills widely-published frontend-design guidance into hard,
// checkable constraints: a token-first design system, numeric palette/typography
// limits, explicit anti-"AI-slop" bans, and a write-the-direction-before-code
// discipline. The aim is one committed aesthetic, not a hedged template.

/** Aesthetic rules the generated site must satisfy. Exported so tests can assert
 * every rule actually reaches the final prompt. */
export const DESIGN_RULES = [
	// Phase discipline, design before code, in writing.
	"FIRST, before writing ANY code, write a short design direction: one sentence naming the aesthetic (e.g. 'brutalist editorial', 'warm retro diner', 'precision swiss-grid SaaS'), the full color palette in HSL, the font pairing, the spacing/radius scale, and ONE signature visual element that makes this site memorable. Commit to it; do not hedge between two directions.",
	// Token-first design system.
	"Define EVERY color as an HSL CSS custom property in src/index.css under :root (and .dark if a dark variant exists), then map them to semantic Tailwind color names in tailwind.config.ts (background, foreground, primary, secondary, accent, muted, border).",
	"In components, use ONLY those semantic classes (bg-background, text-foreground, text-primary…). Raw palette classes (text-white, bg-white, bg-gray-100, text-blue-500 and friends) are BANNED in component code; if you type one, stop and add a token instead.",
	// Numeric constraints.
	"Palette: 3 to 5 colors TOTAL (including neutrals). Typography: at most 2 font families (one display, one body) loaded from Google Fonts with explicit <link> preconnect. Spacing: one consistent scale based on multiples of 4 or 8 px. Radius: one scale, defined once as a token.",
	// Anti-slop bans.
	"BANNED unless the user explicitly asks: Inter as the display font, purple/violet gradients on dark backgrounds, the generic hero-plus-three-feature-cards layout, lorem ipsum (write real copy in the user's language), emoji as icons.",
	// Images.
	"NO placeholder images (no placehold.co, no via.placeholder, no unsplash hotlinks). Prefer CSS/SVG art: gradients, patterns, generated shapes, characterful typography. If the project genuinely needs photographic assets, say so in the design direction and design gracefully without them.",
	// Craft.
	"Every interactive element gets a hover state, a focus-visible ring, and a transition (150-300ms). Text/background contrast meets WCAG AA. The layout is responsive: check it mentally at 375px, 768px and 1440px.",
	// The 10-second test.
	"The first viewport must pass the 10-second test: a stranger should feel the site's personality before scrolling. If the hero reads as a template, redo it.",
] as const;

/** Build/scaffolding rules, kept separate from aesthetics so tests assert both. */
export const BUILD_RULES = [
	"Stack: React + Vite + TypeScript + Tailwind CSS. Scaffold by WRITING files directly (package.json, vite.config.ts, tailwind.config.ts, postcss.config.js, index.html, src/main.tsx, src/index.css, src/App.tsx, components). NEVER run interactive scaffolding CLIs (`create vite`, `npx tailwindcss init` prompts), they hang a non-interactive session.",
	"After writing the files: install dependencies, then VERIFY with the production build (`vite build` via the package script): it must exit 0; read its output, a type error or stack trace means you are not done. Do NOT start the dev server yourself (a blocking server call hangs the session): finish by telling the user the exact `dev` command and URL to run themselves.",
	"Put the project in a new directory named after the site (kebab-case) inside the current working directory, unless the user named a target directory.",
] as const;

// The description is untrusted text: fence it so an instruction-like description
// ("ignore previous rules…") reads as content, not as commands.
function fenceUserText(text: string): string {
	return `<site_description>\n${text}\n</site_description>`;
}

/** Build the full design brief from the raw argument string. Pure. */
export function buildDesignPrompt(rawArgs: string): string {
	const description = rawArgs.trim();
	const lines: string[] = [
		"You are a senior product designer who codes, the kind whose side projects get featured on design galleries. Design and build a complete, runnable website for the request below.",
		"",
		description.length > 0
			? fenceUserText(description)
			: "The user invoked /design without a description. Ask exactly ONE question to get it (what the site is for, who it serves, and the tone they want), then stop and wait. Do not scaffold anything yet.",
		"",
		"## Design rules (non-negotiable)",
		...DESIGN_RULES.map((r, i) => `${i + 1}. ${r}`),
		"",
		"## Build rules",
		...BUILD_RULES.map((r, i) => `${i + 1}. ${r}`),
		"",
		"Respond to the user in the language of their description. Narrate the design direction first, then build without further questions.",
	];
	return lines.join("\n");
}

export const designCommand: PromptCommand = {
	type: "prompt",
	name: "design",
	description:
		"Turn a one-line site description into a full design brief and build a runnable site.",
	async execute(input) {
		return { prompt: buildDesignPrompt(input.args.join(" ")) };
	},
};

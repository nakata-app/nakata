#!/usr/bin/env bun

import { isEvolutionEnabled } from "../src/agent/query.ts";

const previous = process.env.SVELKA_EVOLUTION;
try {
	delete process.env.SVELKA_EVOLUTION;
	const defaultChecks = [
		isEvolutionEnabled(undefined) === true,
		isEvolutionEnabled({}) === true,
		isEvolutionEnabled({ enabled: false }) === false,
		isEvolutionEnabled({ enabled: true }) === true,
	];
	if (defaultChecks.some((value) => !value)) {
		throw new Error(`evolution default-on contract failed: ${JSON.stringify(defaultChecks)}`);
	}

	process.env.SVELKA_EVOLUTION = "off";
	const optOutChecks = [
		isEvolutionEnabled(undefined) === false,
		isEvolutionEnabled({}) === false,
		isEvolutionEnabled({ enabled: true }) === false,
	];
	if (optOutChecks.some((value) => !value)) {
		throw new Error(`evolution opt-out contract failed: ${JSON.stringify(optOutChecks)}`);
	}
} finally {
	if (previous === undefined) delete process.env.SVELKA_EVOLUTION;
	else process.env.SVELKA_EVOLUTION = previous;
}

console.error("smoke-evolution-default: 7 passed, 0 failed");

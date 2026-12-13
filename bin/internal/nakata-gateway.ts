#!/usr/bin/env bun
import { startGateway } from "../../src/gateway/server.ts";

const server = startGateway();

function stop(): void {
	server.stop(true);
	process.exit(0);
}

process.once("SIGINT", stop);
process.once("SIGTERM", stop);

#!/usr/bin/env bun

process.stdout.write(
	JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: false,
		result: JSON.stringify({ cwd: process.cwd(), pwd: process.env.PWD }),
	}),
);

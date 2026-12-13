import { describe, expect, test } from "bun:test";
import { PhishingPretextCheck, SmsOtpHardeningCheck } from "./social-engineering-blue.ts";
import type { PluginContext } from "./plugins.ts";

function ctxFor(content: string): PluginContext {
	return {
		runId: "blue-1",
		fixture: { kind: "snippet", ref: "app/auth.ts", content },
		isCancelled: () => false,
	} as unknown as PluginContext;
}

describe("blue-side social-engineering defence checks", () => {
	test("otp: catches a code written to a log sink", async () => {
		const hits = await SmsOtpHardeningCheck.run(ctxFor(
			`async function verify(otp) {
  console.log("verifying otp", otp);
}`,
		));
		expect(hits.length).toBe(1);
		expect(hits[0].ruleId).toBe("RT-SC-010");
		expect(hits[0].startLine).toBe(2);
		expect(hits[0].cwe).toBe("CWE-532");
	});

	test("otp: catches a hardcoded code as critical", async () => {
		const hits = await SmsOtpHardeningCheck.run(ctxFor(`const mfa_code = "123456";`));
		expect(hits.length).toBe(1);
		expect(hits[0].severity).toBe("critical");
		expect(hits[0].cwe).toBe("CWE-798");
	});

	test("otp: catches a code sent to a caller-chosen number", async () => {
		const hits = await SmsOtpHardeningCheck.run(ctxFor(`await sendOtp(req.body.phone, code);`));
		expect(hits.length).toBe(1);
		expect(hits[0].severity).toBe("high");
		expect(hits[0].cwe).toBe("CWE-807");
	});

	test("otp: clean code produces no finding", async () => {
		const hits = await SmsOtpHardeningCheck.run(ctxFor(
			`const ok = await verifyCode(userId, submittedCode, storedHash);`,
		));
		expect(hits.length).toBe(0);
	});

	test("pretext: catches a caller-controlled post-login redirect", async () => {
		const hits = await PhishingPretextCheck.run(ctxFor(`const returnUrl = req.query.returnUrl;`));
		expect(hits.length).toBe(1);
		expect(hits[0].ruleId).toBe("RT-SC-011");
		expect(hits[0].cwe).toBe("CWE-601");
	});

	test("pretext: catches a caller-controlled redirect_url assignment", async () => {
		const hits = await PhishingPretextCheck.run(ctxFor(`redirect_url: req.body.url,`));
		expect(hits.length).toBe(1);
		expect(hits[0].cwe).toBe("CWE-601");
	});

	test("pretext: catches account-existence leakage", async () => {
		const hits = await PhishingPretextCheck.run(ctxFor(`res.write(existsResponse);`));
		expect(hits.length).toBe(1);
		expect(hits[0].cwe).toBe("CWE-204");
	});

	test("pretext: clean login surface produces no finding", async () => {
		const hits = await PhishingPretextCheck.run(ctxFor(
			`const ok = await login(email, password);
return res.json({ ok });`,
		));
		expect(hits.length).toBe(0);
	});

	test("both checks stop early when cancelled", async () => {
		const ctx = {
			runId: "blue-2",
			fixture: { kind: "snippet", ref: "a.ts", content: `console.log("otp", otp);\nconsole.log("otp", otp);` },
			isCancelled: () => true,
		} as unknown as PluginContext;
		expect(await SmsOtpHardeningCheck.run(ctx)).toEqual([]);
	});
});
// Svelka Advisor — ChatGPT browser driver (ISOLATED selector layer).
//
// ALL knowledge of the ChatGPT DOM lives here and in the driver script string.
// The advisor core, runtime, gate, and even the provider's own logic never learn
// a selector: they pass a ChatGptDriverJob and receive a ChatGptDriverResult.
// When the ChatGPT UI changes, ONLY this file needs editing.
//
// The driver runs as a child `node -e` process (same pattern as
// tools/browser-screenshot.ts) using a PERSISTENT browser profile so the user's
// interactive login is reused. It never reads cookies/tokens itself — it just
// drives a normal authenticated browser context. It sends a TINY trigger message
// and polls the newest assistant turn for the fenced verdict block; it never
// pastes diffs or source.

/** Job handed to the driver (JSON over stdin). */
export interface ChatGptDriverJob {
	/** Persistent user-data dir so the user's ChatGPT login survives runs. */
	profileDir: string;
	/** The advisor conversation URL to open/select (dedicated conversation). */
	conversationUrl: string;
	/** The tiny trigger message to send (NO evidence inline). */
	trigger: string;
	/** Marker that opens the verdict block, e.g. "<SVELKA_ADVISOR_VERDICT>". */
	openMarker: string;
	/** Marker that closes it. */
	closeMarker: string;
	/** Whether to run headless (false = show the window so the user can log in). */
	headless: boolean;
	/** Overall driver timeout (ms). */
	timeoutMs: number;
	/**
	 * M2.2 CDP-ATTACH mode. When set, the driver ATTACHES to a
	 * user-launched, already-authenticated Chrome over CDP
	 * (connectOverCDP) instead of launching its own persistent context.
	 * The user starts Chrome with --remote-debugging-port; this is that
	 * endpoint, e.g. "http://127.0.0.1:9222". profileDir/headless are ignored
	 * in this mode. The driver ONLY touches the ChatGPT advisor tab it selects;
	 * it never reads cookies/tokens/history or other tabs.
	 */
	cdpEndpoint?: string;
	/**
	 * M2.2 review payload. Because the ChatGPT custom-MCP path is unavailable,
	 * the driver sends this bounded, self-contained evidence packet (built by
	 * evidence-packet.ts) INSTEAD of the tiny trigger. When absent, the driver
	 * falls back to `trigger` (the MCP-era path). Never a full repo dump.
	 */
	reviewMessage?: string;
}

/** Result returned by the driver (JSON on stdout). */
export interface ChatGptDriverResult {
	ok: boolean;
	/** Raw text of the assistant reply that contained the verdict block. */
	replyText?: string;
	/** True when the user appears not to be logged in (login wall detected). */
	needsLogin?: boolean;
	error?: string;
}

/**
 * The Playwright driver script (runs under child `node -e`). Kept as a string,
 * mirroring browser-screenshot.ts's PLAYWRIGHT_RUNNER. Selectors are grouped at
 * the top so a UI drift is a one-place edit.
 */
export const CHATGPT_DRIVER_SCRIPT = String.raw`
const { chromium } = require('playwright');
const fs = require('node:fs');

// ── ChatGPT selectors (edit here on UI drift) ────────────────────────────────
const SEL = {
  composer: 'div#prompt-textarea, textarea#prompt-textarea, [contenteditable="true"][data-virtualkeyboard]',
  sendButton: '[data-testid="send-button"], button[aria-label="Send prompt"]',
  assistantTurn: '[data-message-author-role="assistant"]',
  loginWall: '[data-testid="login-button"], a[href*="auth/login"], button:has-text("Log in")',
  stopButton: '[data-testid="stop-button"], button[aria-label="Stop generating"]',
};

(async () => {
  const job = JSON.parse(fs.readFileSync(0, 'utf8'));
  const deadline = Date.now() + job.timeoutMs;
  const remaining = () => Math.max(0, deadline - Date.now());
  const attachMode = typeof job.cdpEndpoint === 'string' && job.cdpEndpoint.length > 0;

  // Two modes:
  //  • ATTACH (M2.2): connect over CDP to the user's already-open, authenticated
  //    Chrome. We NEVER close their browser — only disconnect. We select ONLY the
  //    ChatGPT advisor tab and touch nothing else (no other tabs, no cookies).
  //  • LAUNCH (MCP-era): our own persistent context (kept for compatibility).
  let browser = null, context, page, ownsContext = false;
  if (attachMode) {
    browser = await chromium.connectOverCDP(job.cdpEndpoint);
    const contexts = browser.contexts();
    context = contexts[0];
    if (!context) { console.log(JSON.stringify({ ok: false, error: 'no CDP context' })); process.exit(0); }
    // Find an EXISTING chatgpt.com tab; do NOT open/close the user's other tabs.
    const pages = context.pages();
    page = pages.find(p => { try { return /chatgpt\.com|chat\.openai\.com/.test(p.url()); } catch (_) { return false; } });
    if (!page) { console.log(JSON.stringify({ ok: false, error: 'no open ChatGPT tab found; open the advisor conversation first', needsLogin: false })); await browser.close(); process.exit(0); }
  } else {
    context = await chromium.launchPersistentContext(job.profileDir, {
      channel: 'chrome',
      headless: job.headless,
      chromiumSandbox: true,
      viewport: { width: 1280, height: 900 },
    });
    ownsContext = true;
    page = context.pages()[0] || await context.newPage();
  }

  const cleanup = async () => {
    try {
      if (ownsContext) await context.close();       // LAUNCH: we own it, close it.
      else if (browser) await browser.close();       // ATTACH: only DISCONNECT CDP;
    } catch (_) {}                                    // never closes the user's Chrome.
  };
  const fail = async (error, extra) => {
    await cleanup();
    console.log(JSON.stringify(Object.assign({ ok: false, error }, extra || {})));
    process.exit(0);
  };

  try {
    // ATTACH: the tab is already on the conversation (user selected it). Only
    // navigate in LAUNCH mode.
    if (!attachMode) {
      await page.goto(job.conversationUrl, { waitUntil: 'domcontentloaded', timeout: Math.min(30000, remaining()) });
    }

    // Login wall → surface needsLogin so the caller can ask the user to log in.
    const loginVisible = await page.locator(SEL.loginWall).first().isVisible().catch(() => false);
    const composer = page.locator(SEL.composer).first();
    const composerReady = await composer.waitFor({ state: 'visible', timeout: Math.min(15000, remaining()) })
      .then(() => true).catch(() => false);
    if (!composerReady) {
      if (loginVisible) return await fail('login required', { needsLogin: true });
      return await fail('composer not found (UI changed or not loaded)');
    }

    // Count existing assistant turns so we can detect the NEW reply.
    const priorCount = await page.locator(SEL.assistantTurn).count();

    // Send the review packet (M2.2 bounded evidence) if provided, else the tiny
    // trigger (MCP-era). Contenteditable vs textarea both handled by fill.
    const message = (typeof job.reviewMessage === 'string' && job.reviewMessage.length > 0)
      ? job.reviewMessage : job.trigger;
    await composer.click();
    await composer.fill(message);
    const sendBtn = page.locator(SEL.sendButton).first();
    if (await sendBtn.isVisible().catch(() => false)) await sendBtn.click();
    else await page.keyboard.press('Enter');

    // Wait for a NEW assistant turn to appear and finish streaming, then read it.
    let replyText = '';
    while (remaining() > 0) {
      const count = await page.locator(SEL.assistantTurn).count();
      if (count > priorCount) {
        // Generation finished when the stop button is gone.
        const streaming = await page.locator(SEL.stopButton).first().isVisible().catch(() => false);
        const last = page.locator(SEL.assistantTurn).last();
        replyText = (await last.innerText().catch(() => '')) || '';
        const hasVerdict = replyText.includes(job.openMarker) && replyText.includes(job.closeMarker);
        if (!streaming && hasVerdict) break;
        if (!streaming && replyText && !hasVerdict) {
          // Reply finished but no verdict block — give the model one nudge window
          // by continuing to poll briefly; if still absent, return what we have.
        }
      }
      await page.waitForTimeout(600);
    }

    if (!replyText) return await fail('no assistant reply within timeout');
    await cleanup();
    console.log(JSON.stringify({ ok: true, replyText }));
  } catch (e) {
    return await fail(e && e.message ? e.message : String(e));
  }
})().catch((e) => {
  console.log(JSON.stringify({ ok: false, error: e && e.message ? e.message : String(e) }));
  process.exit(0);
});
`;

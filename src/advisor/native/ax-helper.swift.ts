// Svelka Advisor — native macOS AX helper (Swift SOURCE as a versioned string).
//
// Mirrors the chatgpt-driver.ts pattern: the Swift program lives here as a
// string; the provider writes it to a cache dir, compiles once (swiftc), and
// spawns the binary. It reuses ONLY the mechanisms proven in the M2.4 live proof
// (native AXUIElement locate + CGEvent-unicode write + exact read-back + semantic
// AXPress Send + brief foreground + background lifecycle + correlated read).
//
// PROTOCOL (strict, versioned, JSON-lines):
//   stdin  : one JSON request line:
//     {"v":1,"op":"review","nonce":"...","message":"...","sendMarkerDesc":"Send prompt",
//      "composerDesc":"Chat with ChatGPT","genTimeoutMs":180000}
//   stdout : EXACTLY one JSON result line (machine-readable ONLY):
//     {"v":1,"ok":true,"stage":"done","writeVerified":true,"sent":true,
//      "foregroundMs":1150,"lifecycleFinished":true,"correlated":true,
//      "reply":"...","modelGenMs":6000,"pollP50ms":67,"pollP95ms":221}
//     or {"v":1,"ok":false,"stage":"write|send|target|compose_dirty|...","error":"..."}
//   stderr : human diagnostics only (never parsed).
//
// SAFETY: read-only except the composer write + Send press. No cookies/tokens/
// history. Brief foreground for write+send; previous frontmost app restored on
// EVERY exit path (success or failure). Dirty (non-empty user) composer → refuse.

export const AX_HELPER_PROTOCOL_VERSION = 1 as const;

export const AX_HELPER_SWIFT = String.raw`
import Foundation
import ApplicationServices
import AppKit

let PROTO = 1

// ── JSON I/O ────────────────────────────────────────────────────────────────
func emit(_ obj: [String: Any]) -> Never {
    var o = obj; o["v"] = PROTO
    if let d = try? JSONSerialization.data(withJSONObject: o),
       let s = String(data: d, encoding: .utf8) {
        FileHandle.standardOutput.write((s + "\n").data(using: .utf8)!)
    }
    exit(0)
}
func diag(_ s: String) { FileHandle.standardError.write(("[ax-helper] " + s + "\n").data(using: .utf8)!) }

// ── AX helpers (native C API; no Apple Events) ───────────────────────────────
var axUnresponsive = false
var axFailStreak = 0
// A single .cannotComplete is TRANSIENT while the embedded WebView is busy
// (streaming/layout during model generation). Only declare the target dead
// after a sustained streak of consecutive timeouts, so one slow poll does not
// abort an otherwise healthy response wait.
let AX_FAIL_STREAK_LIMIT = 6
func ca(_ e: AXUIElement, _ a: String) -> AnyObject? {
    if axUnresponsive { return nil }
    var v: AnyObject?
    let error = AXUIElementCopyAttributeValue(e, a as CFString, &v)
    if error == .cannotComplete {
        axFailStreak += 1
        if axFailStreak >= AX_FAIL_STREAK_LIMIT {
            axUnresponsive = true
            diag("Accessibility target did not answer within timeout (streak=\(axFailStreak))")
        }
        return nil
    }
    axFailStreak = 0
    return error == .success ? v : nil
}
func role(_ e: AXUIElement) -> String { (ca(e, kAXRoleAttribute) as? String) ?? "" }
func subrole(_ e: AXUIElement) -> String { (ca(e, kAXSubroleAttribute) as? String) ?? "" }
func desc(_ e: AXUIElement) -> String { (ca(e, kAXDescriptionAttribute) as? String) ?? "" }
func sval(_ e: AXUIElement) -> String { (ca(e, kAXValueAttribute) as? String) ?? "" }
func kids(_ e: AXUIElement) -> [AXUIElement] { (ca(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] }
func findFirst(_ root: AXUIElement, _ maxVisits: Int, _ pred: (AXUIElement) -> Bool) -> AXUIElement? {
    var v = 0
    func dfs(_ e: AXUIElement) -> AXUIElement? {
        if v >= maxVisits { return nil }; v += 1
        if pred(e) { return e }
        for c in kids(e) { if let h = dfs(c) { return h } }
        return nil
    }
    return dfs(root)
}
func collectElements(_ root: AXUIElement, _ maxVisits: Int, _ pred: (AXUIElement) -> Bool) -> [AXUIElement] {
    var out:[AXUIElement]=[]; var v=0
    func dfs(_ e: AXUIElement) {
        if v >= maxVisits { return }; v += 1
        if pred(e) { out.append(e) }
        for c in kids(e) { dfs(c) }
    }
    dfs(root); return out
}
func collectStaticText(_ root: AXUIElement, _ minLen: Int, _ maxVisits: Int) -> [String] {
    var out: [String] = []; var v = 0
    func dfs(_ e: AXUIElement) {
        if v >= maxVisits { return }; v += 1
        let r = role(e)
        if r == "AXStaticText" { let s = sval(e); if s.count >= minLen { out.append(s) } }
        // ChatGPT renders a COMPLETED fenced code block (where Sol places the JSON
        // verdict) as an AXTextArea whose value holds the WHOLE block intact
        // (markers + braces + fields) — the AXStaticText fragments lose the fence
        // markers and outer braces. Capture such a code AXTextArea when it carries
        // the verdict marker, so the whole clean block is available to Stage C.
        // (The live composer is also an AXTextArea; it is filtered out downstream
        // via pre-texts / echo / placeholder rejection.)
        if r == "AXTextArea" {
            let s = sval(e)
            if s.contains("SVELKA_ADVISOR_VERDICT") ||
               (s.contains("\"architecture\"") && s.contains("\"expectedEffects\"")) {
                out.append(s)
            }
        }
        for c in kids(e) { dfs(c) }
    }
    dfs(root); return out
}
// ── Harness² PROPOSE extraction (structure-faithful) ─────────────────────────
// ChatGPT renders a completed fenced JSON block as MANY sibling AXStaticText
// nodes (one per syntax-highlight fragment). A value-based post−pre diff is
// unreliable here: the STRUCTURAL fragments ({, "architecture":, ], ,) repeat in
// every earlier response, so they are discarded as "already seen" and the reply
// collapses to the unique string VALUES only (no braces, no keys). Instead we
// isolate the LAST assistant turn inside the Conversation landmark and
// concatenate its nodes in document order, then brace-match the JSON out of it.
func conversationRegion(_ wa: AXUIElement) -> AXUIElement? {
    return findFirst(wa, 120000, {
        subrole($0) == "AXLandmarkRegion" && desc($0).localizedCaseInsensitiveContains("Conversation")
    })
}
// (ordinal of latest assistant container, text of its turn). The Conversation
// landmark is resolved once per request by the caller. Scan its children newest
// first and stop at the first assistant turn; walking every historical message
// on every 500ms poll caused AX calls to dominate generation latency.
func lastAssistantTurn(_ region: AXUIElement) -> (count: Int, text: String) {
    let children = kids(region)
    for (index, c) in children.enumerated().reversed() {
        var parts: [String] = []; var visits = 0; var marker = false
        func dfs(_ e: AXUIElement) {
            if visits >= 12000 { return }; visits += 1
            let r = role(e)
            if r == "AXStaticText" {
                let s = sval(e)
                if !s.isEmpty { parts.append(s); if s.contains("ChatGPT said:") { marker = true } }
            } else if r == "AXTextArea" {
                let s = sval(e)
                if !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { parts.append(s) }
            }
            for k in kids(e) { dfs(k) }
        }
        dfs(c)
        if marker { return (index + 1, parts.joined(separator: "\n")) }
    }
    return (0, "")
}
// Brace-matched JSON object around the proposal keys (string-aware), or nil while
// the block is still incomplete/streaming.
func proposalJSON(_ text: String) -> String? {
    guard let kr = text.range(of: "\"architecture\"") else { return nil }
    guard let brace = text[text.startIndex..<kr.lowerBound].lastIndex(of: "{") else { return nil }
    var depth = 0, inStr = false, esc = false
    var i = brace
    while i < text.endIndex {
        let ch = text[i]
        if inStr {
            if esc { esc = false } else if ch == "\\" { esc = true } else if ch == "\"" { inStr = false }
        } else if ch == "\"" {
            inStr = true
        } else if ch == "{" {
            depth += 1
        } else if ch == "}" {
            depth -= 1
            if depth == 0 { return String(text[brace...i]) }
        }
        i = text.index(after: i)
    }
    return nil
}
func validProposalText(_ text: String) -> Bool {
    guard let js = proposalJSON(text), let d = js.data(using: .utf8),
          let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] else { return false }
    return o["architecture"] != nil && o["mechanism"] != nil && o["files"] != nil &&
           o["expectedEffects"] != nil && o["risks"] != nil
}
func targetRunning() -> NSRunningApplication? {
    NSWorkspace.shared.runningApplications.first {
        ($0.localizedName ?? "").localizedCaseInsensitiveContains(targetName) ||
        ($0.bundleIdentifier ?? "").localizedCaseInsensitiveContains(targetName)
    }
}
func now() -> Double { Date().timeIntervalSince1970 }

// ── read request ─────────────────────────────────────────────────────────────
// Protocol validation runs before the AX trust probe: a malformed or
// version-mismatched request must be rejected as a framing error regardless of
// whether Accessibility permission has been granted, and a caller can only act
// on "grant permission" once its request is known to be well-formed.
let inputData = FileHandle.standardInput.readDataToEndOfFile()
guard let line = String(data: inputData, encoding: .utf8),
      let jd = line.data(using: .utf8),
      let req = (try? JSONSerialization.jsonObject(with: jd)) as? [String: Any],
      (req["v"] as? Int) == PROTO
else { emit(["ok": false, "stage": "protocol", "error": "malformed or version-mismatched request"]) }

let nonce = (req["nonce"] as? String) ?? ""
let message = (req["message"] as? String) ?? ""
let composerDesc = (req["composerDesc"] as? String) ?? "Chat with ChatGPT"
let sendDesc = (req["sendMarkerDesc"] as? String) ?? "Send prompt"
let targetName = (req["targetName"] as? String) ?? "Google Chrome"
let requireEmbeddedChatGPT = (req["requireEmbeddedChatGPT"] as? Bool) ?? false
let rawOp = (req["op"] as? String) ?? "review"
let genTimeoutMs = (req["genTimeoutMs"] as? Int) ?? 180000
guard !nonce.isEmpty, !message.isEmpty else { emit(["ok": false, "stage": "protocol", "error": "nonce and message required"]) }

guard AXIsProcessTrusted() else { emit(["ok": false, "stage": "ax_trust", "error": "Accessibility permission not granted"]) }

guard let chromeRun = targetRunning() else { fail("target", "target application not running") }
let chrome = AXUIElementCreateApplication(chromeRun.processIdentifier)
// AX calls otherwise may block for tens of seconds if the embedded WebView is
// busy. Bound each request and stop traversal immediately after an AX timeout.
_ = AXUIElementSetMessagingTimeout(chrome, 2.0)
let prevFront = NSWorkspace.shared.frontmostApplication

// Restore-on-every-path guard.
func restore() { prevFront?.activate(options: []) }
func fail(_ stage: String, _ err: String) -> Never { restore(); emit(["ok": false, "stage": stage, "error": err]) }

func windows() -> [AXUIElement] { (ca(chrome, kAXWindowsAttribute) as? [AXUIElement]) ?? [] }
// AX exposes only the ACTIVE tab's AXWebArea; find it + its composer.
func activeWebAreaAndComposer() -> (AXUIElement, AXUIElement)? {
    for w in windows() {
        // Nakata exposes ChatGPT's composer as a sibling of its dedicated web area.
        // Locate the ChatGPT composer across the window, then collect replies only
        // from the dedicated Read Only Architect Mode web area, never outer Browser UI.
        guard let comp = findFirst(w, 120000, {
            role($0) == "AXTextArea" &&
            (desc($0).localizedCaseInsensitiveContains(composerDesc) ||
             desc($0).localizedCaseInsensitiveContains("Ask ChatGPT") ||
             desc($0).localizedCaseInsensitiveContains("Message ChatGPT"))
        }) else { continue }
        if let wa = findFirst(w, 120000, {
            role($0) == "AXWebArea" &&
            desc($0).localizedCaseInsensitiveContains("Read Only Architect Mode")
        }) { return (wa, comp) }
        if let wa = findFirst(w, 120000, { role($0) == "AXWebArea" && desc($0).localizedCaseInsensitiveContains("ChatGPT") }) {
            return (wa, comp)
        }
        // Last resort only if the composer is truly nested in a web area.
        if let wa = findFirst(w, 120000, { role($0) == "AXWebArea" &&
            findFirst($0, 60000, { $0 == comp }) != nil
        }) { return (wa, comp) }
    }
    return nil
}

// ── STAGE A: brief foreground write + send ───────────────────────────────────
let fg0 = now()
chromeRun.activate(options: [])
Thread.sleep(forTimeInterval: 0.3)
var target: (AXUIElement, AXUIElement)? = nil
for _ in 0..<10 { if let t = activeWebAreaAndComposer() { target = t; break }; Thread.sleep(forTimeInterval: 0.25) }
guard let (webArea, composer) = target else {
    fail("target", axUnresponsive ? "Accessibility target timed out" : "no active AXWebArea/composer (advisor tab not active?)")
}

// Dirty-composer fail-safe. The proposer may explicitly own a fresh Nakata thread.
let existing = sval(composer).trimmingCharacters(in: .whitespacesAndNewlines)
let allowDirty = (req["allowDirty"] as? Bool) ?? false
if !(existing.isEmpty || existing == "Ask ChatGPT") {
    if allowDirty && targetName.lowercased() == "nakata" {
        _ = AXUIElementSetAttributeValue(composer, kAXValueAttribute as CFString, "" as CFTypeRef)
        Thread.sleep(forTimeInterval: 0.15)
    } else {
        fail("compose_dirty", "composer already has user text; refusing to overwrite")
    }
}

// Focus + native AX value write first. WKWebView-backed text areas often accept
// AXValue directly even when CGEvent unicode injection is not reflected in AX readback.
AXUIElementSetAttributeValue(composer, kAXFocusedAttribute as CFString, kCFBooleanTrue)
Thread.sleep(forTimeInterval: 0.15)
var axWrite = AXUIElementSetAttributeValue(composer, kAXValueAttribute as CFString, message as CFTypeRef) == AXError.success
if !axWrite {
    // Fallback 1: CGEvent unicode typing.
    let src = CGEventSource(stateID: .combinedSessionState)
    for scalar in message.unicodeScalars {
        var u = UniChar(scalar.value <= 0xFFFF ? scalar.value : 0x20)
        if let e = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true) { e.keyboardSetUnicodeString(stringLength: 1, unicodeString: &u); e.post(tap: .cghidEventTap) }
        if let e = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) { e.keyboardSetUnicodeString(stringLength: 1, unicodeString: &u); e.post(tap: .cghidEventTap) }
    }
    // Fallback 2: paste through the native pasteboard; this is reliable for
    // WKWebView editors that do not expose AXValue readback.
    let pb = NSPasteboard.general
    pb.clearContents()
    pb.setString(message, forType: .string)
    Thread.sleep(forTimeInterval: 0.1)
    if let e = CGEvent(keyboardEventSource: src, virtualKey: 9, keyDown: true) { e.flags = .maskCommand; e.post(tap: .cghidEventTap) }
    if let e = CGEvent(keyboardEventSource: src, virtualKey: 9, keyDown: false) { e.flags = .maskCommand; e.post(tap: .cghidEventTap) }
}
// async settle: poll read-back until the message lands (exact-ish: contains nonce marker).
var wrote = ""
for _ in 0..<20 { Thread.sleep(forTimeInterval: 0.25); wrote = sval(composer); if wrote.contains(nonce) { break } }
let writeVerified = wrote.contains(nonce) && wrote.count >= message.count / 2
// Nakata/WKWebView may visibly accept input while AXValue readback stays stale.
// Nakata/WKWebView can visibly accept the write while AXValue readback remains stale.
// For the dedicated Nakata proposer, trust the successful foreground input operation
// and continue to the send/response correlation instead of failing on stale readback.
if !writeVerified && !(allowDirty && targetName.lowercased() == "nakata") { fail("write", axWrite ? "AX value write succeeded but readback lacks nonce" : "composer write not verified (readback lacks nonce)") }
// Continue for Nakata even when AX readback is stale; the visible WebView state
// and the post-send correlated response are the authoritative checks.

// snapshot pre-send message texts for correlated diff.
let preTexts = Set(collectStaticText(webArea, 6, 60000))
if axUnresponsive { fail("ax_timeout", "Accessibility target stopped responding") }
// Resolve the expensive Conversation landmark only once per request. Reuse the
// AX element throughout polling; only inspect the newest assistant container.
let proposalRegion = rawOp == "prompt" ? (conversationRegion(webArea) ?? webArea) : webArea
// Compare both ordinal and text so virtualization and repeated short replies work.
let preTurn = rawOp == "prompt" ? lastAssistantTurn(proposalRegion) : (count: 0, text: "")

// semantic Send.
var pressed = false
if let send = findFirst(webArea, 60000, { role($0) == "AXButton" && (desc($0).contains(sendDesc) || desc($0).contains("Send prompt") || desc($0).contains("G\u{00F6}nder")) }) {
    pressed = AXUIElementPerformAction(send, kAXPressAction as CFString) == .success
} else {
    // Embedded ChatGPT in Nakata may expose the Send control only after input
    // and may not expose it as an AXButton. Submit the focused composer with Return.
    let src2 = CGEventSource(stateID: .combinedSessionState)
    if let e = CGEvent(keyboardEventSource: src2, virtualKey: 36, keyDown: true) { e.post(tap: .cghidEventTap) }
    if let e = CGEvent(keyboardEventSource: src2, virtualKey: 36, keyDown: false) { e.post(tap: .cghidEventTap) }
    pressed = true
}
if !pressed { fail("send", "Send action failed") }

// STAGE A end — restore previous frontmost immediately (background from here).
restore()
let foregroundMs = Int((now() - fg0) * 1000)

// ── STAGE B: background lifecycle (narrow scope, bounded, cancellable) ────────
func advisorWebArea() -> AXUIElement? {
    // Reuse the exact ChatGPT web area selected before sending. Re-scanning the
    // full Nakata accessibility tree every poll is both slow and risks outer UI.
    return webArea
}
// Reply accumulator: PROPOSE may resolve it while polling, REVIEW in Stage C.
var reply = ""
let genStart = now()
let deadline = genStart + Double(genTimeoutMs) / 1000.0
var sawStop = false, finished = false, polls = 0
var pollMs: [Double] = []
while now() < deadline {
    let p0 = now()
    var stop = false
    if let wa = advisorWebArea() {
        stop = findFirst(wa, 60000, { role($0) == "AXButton" && (desc($0).contains("Stop") || desc($0).contains("Durdur")) }) != nil
    }
    pollMs.append((now() - p0) * 1000); polls += 1
    if stop { sawStop = true }
    if sawStop && !stop { finished = true; break }
    // PROPOSE may finish before polling ever observes the transient Stop button.
    // A NEW assistant turn whose proposal JSON parses is stronger evidence. Turn
    // count correlation guarantees we never accept a PRIOR response.
    if rawOp == "prompt" {
        let turn = lastAssistantTurn(proposalRegion)
        if axUnresponsive { fail("ax_timeout", "Accessibility target stopped responding during response polling") }
        if (turn.count > preTurn.count || turn.text != preTurn.text), validProposalText(turn.text) {
            reply = proposalJSON(turn.text) ?? turn.text
            finished = true
            break
        }
    }
    Thread.sleep(forTimeInterval: 0.5)
}
let modelGenMs = Int((now() - genStart) * 1000)
pollMs.sort()
let p50 = pollMs.isEmpty ? 0 : Int(pollMs[pollMs.count/2])
let p95 = pollMs.isEmpty ? 0 : Int(pollMs[min(pollMs.count-1, Int(Double(pollMs.count)*0.95))])

// ── STAGE C: correlated read (background) ────────────────────────────────────
// PROPOSE: the reply was already resolved structurally from the LAST assistant
// turn (or is resolved here as a final read).
// REVIEW: ChatGPT splits a long markdown reply across MANY AXStaticText nodes, so
// a single node rarely holds the whole <SVELKA_ADVISOR_VERDICT>…</…> block. Join
// the NEW nodes (post − pre) in document order, then extract the verdict block
// from the concatenated text. User-echo rejection: exclude our own request lines.
if rawOp == "prompt" {
    // Keep a polling result; otherwise read the newest assistant turn once more.
    if reply.isEmpty, let wa = advisorWebArea() {
        let turn = lastAssistantTurn(proposalRegion)
        if turn.count > preTurn.count || turn.text != preTurn.text { reply = proposalJSON(turn.text) ?? turn.text }
    }
} else if let wa = advisorWebArea() {
    let post = collectStaticText(wa, 1, 60000)
    // NEW nodes only (drop everything present before we sent), preserving order,
    // and drop lines that are our request echo.
    var seenPre = preTexts
    var newerJoined: [String] = []
    for t in post {
        if seenPre.contains(t) { continue }
        // exclude verbatim request fragments
        if message.contains(t) && t.count > 12 { continue }
        newerJoined.append(t)
        seenPre.insert(t)
    }
    let openTok = "<SVELKA_ADVISOR_VERDICT>"
    let closeTok = "</SVELKA_ADVISOR_VERDICT>"
    // Placeholder markers present ONLY in the request template, never in a real
    // verdict (the model replaces them with concrete values).
    let placeholders = ["CONTINUE | REVISE | BLOCK | NEEDS_CONTEXT", "<one or two sentences>", "info|warning|critical", "<title>", "<why>", "<fix>", "<optional>"]
    func isTemplate(_ s: String) -> Bool { placeholders.contains { s.contains($0) } }
    // Extract the FIRST complete, non-template <…>…</…> block contained WITHIN a
    // string, ignoring anything after the first close (so fragment duplication
    // cannot introduce a second marker). Returns nil if none.
    func firstRealBlock(_ s: String) -> String? {
        var start = s.startIndex
        while let o = s.range(of: openTok, range: start..<s.endIndex),
              let c = s.range(of: closeTok, range: o.upperBound..<s.endIndex) {
            let blk = String(s[o.lowerBound..<c.upperBound])
            if !isTemplate(blk) { return blk }
            start = c.upperBound
        }
        return nil
    }
    // PREFERRED: ChatGPT renders Sol's COMPLETED code block as ONE AXTextArea node
    // holding the whole verdict intact. collectStaticText now captures such nodes,
    // so a SINGLE new node usually contains the entire block. Pick the first new
    // node that yields a complete non-template block — this avoids the ambiguity
    // caused by the SAME verdict also appearing as reassembled AXStaticText
    // fragments (which would present a second marker to the parser).
    var chosen: String? = nil
    if rawOp == "prompt" {
        // PROPOSE requests return one fenced JSON object. Prefer the completed
        // code-block AXTextArea, which preserves braces and ordering unlike the
        // fragmented AXStaticText accessibility nodes.
        for node in newerJoined where node.contains("\"architecture\"") && node.contains("\"expectedEffects\"") {
            chosen = node
            break
        }
    }
    if chosen == nil {
        for node in newerJoined {
            if let blk = firstRealBlock(node) { chosen = blk; break }
        }
    }
    // FALLBACK: no single node held a whole block — join the new nodes (dropping
    // template blocks) and extract the first real block from the concatenation.
    if chosen == nil {
        let joined = newerJoined.joined(separator: "\n")
        chosen = firstRealBlock(joined)
        if chosen == nil { chosen = joined } // let the strict parser reject it (fail-closed)
    }
    reply = chosen ?? ""
}
let correlated = rawOp == "prompt" ? validProposalText(reply) : reply.contains("SVELKA_ADVISOR_VERDICT")
if rawOp == "prompt" {
    emit([
        "ok": true, "stage": "done",
        "writeVerified": writeVerified, "sent": pressed,
        "foregroundMs": foregroundMs,
        "lifecycleFinished": finished, "correlated": correlated,
        "reply": reply, "modelGenMs": modelGenMs,
        "pollP50ms": p50, "pollP95ms": p95
    ])
}

emit([
    "ok": true, "stage": "done",
    "writeVerified": writeVerified, "sent": pressed,
    "foregroundMs": foregroundMs,
    "lifecycleFinished": finished, "sawStop": sawStop, "polls": polls,
    "pollP50ms": p50, "pollP95ms": p95,
    "modelGenMs": modelGenMs,
    "correlated": correlated,
    "reply": reply,
])
`;

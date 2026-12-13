# M12 — Isolated native Tauri/WKWebView startup soak

This test actually runs the **installed signed Nakata macOS executable** inside a separately signed app bundle with its own bundle identifier. It leaves the installed application, open workspaces, ZCode process, and ChatGPT conversations alone. `open -gj -n` keeps the isolated test window in the background without taking focus.

```bash
cd ~/Projects/svelka-work
bun test apps/desktop/scripts/native-soak-core.test.mjs
bun apps/desktop/scripts/native-soak-runner.mjs --cycles=10 --max-wall-minutes=10 --dwell-ms=1000
# Opt-in native accessibility tab navigation (no external ChatGPT message sends):
bun apps/desktop/scripts/native-soak-runner.mjs --cycles=10 --max-wall-minutes=10 --dwell-ms=900 --navigation=1
```

The runner refuses unsupported arguments, caps cycles at 20 and wall time at 120 minutes, stops on the **first failure**, and records `~/.cache/nakata/m12-native-isolated-<timestamp>.json`. Every successful cycle requires: exact child executable path; a live native Tauri window; a real `AXWebArea` exposed by Apple's accessibility system; hydrated `Chat` / `Coding` buttons; unchanged foreground application; and graceful termination of only that owned child PID. Tests use a newly signed unique bundle ID and only delete their own `native-tauri-soak-*` temporary bundle. They never copy session data from the installed app or open a ChatGPT URL.

**Coverage limit:** This is a **native startup/shutdown and WKWebView hydration** test, not full app end-to-end automation. With `--navigation=1`, it checks the native Accessibility selection for `Coding → Multi → Web → Multi → Preview` on the isolated app. This verifies the selected tab but **not** the browser's external page content or complete handoff. It does **not** verify persistent swarm localStorage restoration, native WEB send/acknowledgement, ChatGPT authentication, or a 5.5-hour autonomous swarm. These remain separate M12 acceptance gates. A clean native soak is not evidence that those later gates have passed.

Native UI accessibility must be enabled for the controlling automation process. If the foreground changes during a cycle, the runner fails closed rather than forcibly focusing or clicking the user's workspace.

## İlk native ölçüm (2026-10-11)

- **10/10 izole gerçek Tauri/WKWebView döngüsü başarılı; 0 başarısızlık.** Her döngü gerçek native penceresini, AXWebArea varlığını ve `Chat` / `Coding` frontend düğmelerinin yüklendiğini doğruladı.
- Süreler: medyan **3125 ms**, nearest-rank p95 **4540 ms**. Her test örneği kurulu Nakata PID'sine dokunmadan sonlandırıldı; öndeki kullanıcı uygulaması değişmedi.
- Rapor: `~/.cache/nakata/m12-native-isolated-2026-10-11T14-12-52-183Z.json`.
- Ayrı AX denemelerinde arka plandaki `Coding` düğmesini etkinleştirme zamanlaması bazen değişkenlik gösterdi. Bu nedenle **WEB → MULTI geçişini doğrulanmış saymıyoruz**; daha güvenilir, tam oturum tabanlı native gezinme aracı gerekiyor.

## Native AX tab navigation follow-up (2026-10-11)

The background-only test can now activate the actual macOS accessible `Coding` control, then cycle through `Multi → Web → Multi → Preview`, checking that exactly one expected native radio is selected after each transition. No user ChatGPT message is sent and the production Nakata app is never targeted. The first **3/3 native navigation smoke** passed, followed by **10/10 full native navigation cycles (0 failures)** using the isolated app. Each cycle verified `Multi → Web → Multi → Preview` through Apple's accessibility tree. This does not exercise WEB-network contents or pending-send restoration.

### Measured native navigation result

- Native accessibility navigation: **10/10 PASS**, 0 failures; mean runtime is not used as a reliability claim.
- Report: `~/.cache/nakata/m12-native-isolated-2026-10-11T14-34-23-602Z.json`.
- Measured gate: actual tab-selection state (not internal WEB content, ChatGPT delivery, or user Swarm persistence).

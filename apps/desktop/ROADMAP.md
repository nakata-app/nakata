# Nakata Desktop → IDE Yol Haritası

Mevcut `apps/desktop` bir chat shell: CLI'yı `stream-json` ile çalıştırıp
konuşma + activity ledger gösterir. Bu doküman onu bağımsız bir **Nakata
Studio** IDE'sine dönüştürecek milestone'ları tanımlar.

## Hedef: Native desktop agent deneyimi

Kullanıcı kararı (2026-08-15): Nakata Desktop, CLI ile aynı config/keys/sessions/skills/memory
state'ini paylaşan bağımsız bir masaüstü yüzeyi olacak. CLI'ya `stream-json` ile bağlanır,
aynı `~/.nakata` state'ini kullanır ve chat-first agent deneyimini yerel dosya, diff,
terminal ve session geçmişiyle birleştirir.

### Referans desktop agent karşılaştırması (2026-08-15, özellik matrisi)

| Özellik | Referans desktop agent | Nakata Desktop (şu an) |
|---|---|---|
| Chat-first + streaming tool activity | ✅ | ✅ stream-json |
| Sol sidebar navigasyon | ✅ | ✅ nav rail |
| Dosya gezgini + preview | ✅ | ✅ M1 |
| Diff review | ✅ git tabanlı: stage/unstage, revert, commit, PR | 🟡 stage/unstage, revert, commit, worktree review; PR yok |
| Artifacts galerisi | ✅ session çıktıları (görsel/dosya/link), arama + jump | ✅ M6 dosya + link + görsel thumbnail, arama, jump |
| Gerçek session geçmişi | ✅ listele + ara + resume | ❌ M3 |
| Ayarlar/hesap UI | ✅ providers, keys, model, tools, MCP | 🟡 M4 + M7 (model, tema, engine, provider/key durumu; tools/MCP yok) |
| Terminal paneli | ✅ sağ sidebar'da gerçek terminal, "Add to chat" | ❌ |
| Context usage meter | ✅ canlı % + kategori kırılımı | 🟡 sadece token sayısı |
| Repo discovery (Projects) | ✅ home dizinini tarar, git repo bulur | ❌ |
| Sekmeler / çoklu pencere | ✅ | 🟡 M9 sohbet thread tab'leri (çoklu pencere açık) |
| Command palette | ✅ | ✅ |
| Composer history (↑↓ recall) + queue | ✅ | 🟡 M3c recall + M10 queue (run sırasında bekle, bitince otomatik çalış) |
| Agent feed (narration + tool + sonuç) | ✅ | ✅ M11 tek öğe per tool, transient status, resume geçmişi |
| Sohbet zaman çizelgesi rail | ✅ | ✅ M8 sağ rail'de kronolojik harita + mesaja jump |
| Aynı çekirdek, paylaşılan state | ✅ | ✅ aynı yaklaşım |
| Paketleme (3 platform) | ✅ | ❌ M5 |

Hedefler (güncellendi, 2026-08-15):
1. Native desktop agent deneyimi: chat + canlı tool activity + görsel diff
   review + terminal + gerçek session geçmişi
2. Bağımsız ürün olarak satılabilir olmak
3. CLI/TUI kullanıcılarını grafik arayüze çekmek (aynı state, farklı yüzey)

## Mevcut durum (0.1.0 → 0.1.15)

- Tauri 2 + vanilla JS (framework yok), bun build
- `run_svelka` komutu: CLI'ya `--output-format stream-json` ile bağlanır,
  NDJSON olayları `svelka://run-event` ile stream eder; cancel/resume destekli
- Sidebar: workspace input, session arama, new thread, statik "Today/Previous"
- Sağ rail: agent feed — tek satır per tool invocation (pending → result),
  insan-okur fiil + kompakt özet, click ile raw disclosure (M11)
- M1–M11 tamam (aşağıda). Doğrulanmış güncel durum (2026-10-07):
  `bun test frontend/` 225/0, `cargo test` 38/0, headless harness 164/0,
  `bun run tsc` temiz
- **Milestone kayıtlarındaki "7 FAIL aynı baseline" notları tarihseldir, artık
  geçerli değil.** Kök neden iki katmanlıydı ve `84c62169` (2026-10-03) ile
  çözüldü: (1) harness Chrome'un varsayılan 800x600'ünde koşuyordu, responsive
  layout sol paneli katlıyor ve wordmark/resize kontrolleri sahte düşüyordu —
  artık `--window-size=1280,820` ile tauri.conf.json penceresini birebir eşler;
  (2) devralınan iki yarım rename. Fix sonrası harness 134/0, bugün 164/0.

## Eksikler (native desktop agent deneyimi için)

- Çoklu pencere (detached window) — thread tab'leri içeride, ayrı pencere yok
- MCP canlı tool inventory'si yok; Settings yalnız güvenli yapılandırma
  özetini gösterir ve sunucu başlatmaz
- Gerçek Tauri webview soak testi yok (headless Chrome harness var)
- Session arşivleme ✅ 2026-08-20 — CLI tek kaynak: geri alınabilir archive/restore
- PR akışı (branch push, PR oluşturma) yok
- Linux/Windows installer'ları CI'da doğrulanacak

## Milestone'lar

### M1 — Dosya gezgini + editör (temel IDE iskeleti) ✅ 2026-08-14
- Tauri: `list_dir`, `read_file`, `write_file` komutları (workspace sınırı
  içinde, path escape + symlink korumalı) + Rust testleri (13/13)
- Frontend: solda dosya ağacı (lazy load), CodeMirror 6 editör, açık dosya
  sekmeleri (dirty noktası + kaydetme ⌘S), workspace değişince ağaç yenilenir
- 35 frontend test + 13 Rust test yeşil; build bundle doğrulandı
- CSP: `style-src 'unsafe-inline'` eklendi (CodeMirror runtime `<style>`
  enjekte eder); `script-src 'self'` korunuyor
- Görsel doğrulama: `make-harness.mjs` + `harness-head.js` + `harness-driver.js`
  (gerçek bundle'ı headless Chrome'da mock Tauri invoke ile sürer) — 8/8 PASS:
  kök ağaç sıralaması, lazy dizin açma, dosya→sekme→CodeMirror içerik, ikinci
  sekme, konuşma gönderimi, run_svelka çağrısı, verified-exit durumu. macOS
  yerel ağ TCC kısıtı nedeniyle file:// + tamamen inline bundle kullanılır.
  Gerçek Tauri webview soak testi hâlâ açık.

### M2 — Diff review (agent deneyimi) ✅ 2026-08-15
- stream-json içindeki Edit/Write olaylarını dosya bazında topla
  (tool_call geldiğinde — tool henüz çalışmadan — dosyanın "before" içeriği
  diskten okunur; run bitince "after" okunur)
- Değişen dosyalar için unified diff göster; kabul/red/geri al
  (saf `diff.js` Myers/LCS satır diff'i + hunk birleştirme; `review.js`
  reducer: pending/accepted/rejected + undo)
- Kabul: agent çalışması bitince değişen dosyalar rail'de listelenir,
  her biri için diff görünür; Accept agent içeriğini korur, Reject
  run-öncesi içeriği geri yazar, Undo kararı temizleyip agent içeriğini
  geri getirir — üçü de diske yansır ve açık editör sekmeleri senkron kalır
- Testler: `diff.test.js` 11 + `review.test.js` 8 (toplam 73 yeşil);
  headless harness 24/24 PASS (diff render, delta, accept/reject/undo
  diske yazma dahil)

### M3 — Gerçek session geçmişi (Sessions ekranı) ✅ 2026-08-15
- CLI `/sessions --json`: makine-okur session listesi (id, path, mtimeMs,
  firstUserLine özeti, seq, closedAt) — human tablo ile aynı `extractSummary`
- Rust `list_sessions` Tauri komutu: CLI'ya `-p "/sessions --json"` spawn
  edip parse eder (store'a doğrudan dokunmaz, tek kaynak CLI)
- Sidebar: gerçek session listesi Today/Previous gruplu, `#session-search`
  ile filtre, tıklayınca `runner.resume(id)` — sonraki mesaj `--resume` ile
  devam eder; session etiketi + başlık güncellenir
- Testler: `sessions.test.ts` 3 (CLI json modu), harness 32/32 (grup,
  arama, resume); frontend 73 + Rust 15 + commands 33 yeşil, tsc temiz
- Silme eklendi (M3 sonrası): `delete_session` Tauri komutu CLI `/sessions
  delete`'i spawn eder; sidebar'da her session satırında sil butonu; harness
  silme akışını doğrular. Arşivleme: `archivedAt` metadata'sı JSONL ve SQLite
  backend'lerinde korunur; Desktop ayrı ARCHIVED grubunda restore eylemi sunar

### M3b — Terminal paneli (sağ sidebar terminal, "Add to chat") ✅ 2026-08-15
- Sağ rail'e TERMINAL sekmesi: `spawn_terminal` shell başlatır (SHELL /
  /bin/sh), stdout+stderr chunk'ları `svelka://term-output` ile canlı akar
  (satır beklemeyen chunk stream: prompt'lar da görünür); `term_input`
  komut gönderir, `term_kill` temizler (exit'te tüm terminaller reap edilir)
- "Add to chat": seçili terminal çıktısı (seçim yoksa tüm tampon) composer'a
  gider; ⌘K palette'de "Open terminal"
- Testler: harness 40/40 (spawn+stream, komut+echo, add-to-chat, kill)
- **PTY yükseltmesi (2026-08-15):** `portable-pty` — piped stdio yerine
  gerçek master/slave PTY (24x100). Interaktif programlar (vim, htop,
  python REPL) artık çalışır; slave drop edilir, master reader EOF'u
  child exit'te görür. Tek merged reader thread, `term_input` satırı
  `\r` ile gönderir (canonical mode). Rust testi 16/16
  (`pty_runs_a_command_and_reaches_eof_on_exit`), harness 57/57
- Not: PTY çıktısı ANSI escape kodu içerir — ham gösteriliyor, ANSI
  renderer (xterm.js sınıfı) sonraya bırakıldı

### M3c — Composer history + context meter (↑↓ recall, % meter) ✅ 2026-08-15
- Boş composer'da ↑/↓ önceki prompt'ları geri çağırır (run-state
  `promptHistory`, arka arkaya tekrarlar dedup, 50 ile sınırlı); yazı
  yazınca recall konumu sıfırlanır
- Status bar context meter: `ctx 12.3k tokens · 11%` — CLI'nin
  DEFAULT_THRESHOLD_TOKENS (110k) ile aynı yüzde, hover'da tam sayılar
- Testler: run-state 2 yeni recall testi (toplam frontend 75), harness
  42/42 (meter yüzdesi + ↑ recall); tsc + Rust 15/15 yeşil
- Not: kategori kırılımı popover'ı buraya alınmadı (tool
  tanımı/skills/MCP ayrımı stream'de yok, sonrasına bırakıldı)

### M3d — ANSI terminal renderer (PTY çıktısı artık ham değil) ✅ 2026-08-16
- M3b notunda ertelenen iş kapatıldı: `ansi.js` — xterm.js-sınıfı streaming
  ANSI/VT parser + renderer. SGR stil (16/256/truecolor fg+bg, bold/dim/
  italic/underline/reverse/strike), `\r` overwrite, backspace, tab (8 sütun),
  erase-in-line/display, cursor hareketleri (A/B/C/D/G/d, home, save/restore)
  desteklenir; OSC + charset + bilinmeyen CSI/private sekanslar tüketilip
  atılır — ekranda asla ham escape kodu görünmez
- Chunk sınırına bölünen escape'ler state'li parser'da birleştirilir
  (stream güvenli); tüm metin HTML-escape edilir, stil yalnızca SGR'dan gelir
  (güvenlik: PTY çıktısı innerHTML'e asla ham yazılmaz)
- `termAppend` artık textContent yerine render edilmiş innerHTML kullanır;
  scrollback 5000 satırla sınırlı, en eski satırlar düşer
- Testler: `ansi.test.js` 25 test (stil, split-escape, overwrite, erase,
  OSC/CSI drop, escape, tab, cursor, maxLines, char-by-char determinizm);
  harness 8j eklendi (SGR span render, ham escape yok) — frontend toplam
  142, tsc + Rust yeşil

### M4 — Ayar ve hesap ✅ 2026-08-15
- Model seçimi + workspace hatırlama (localStorage, zaten vardı); tema
  Dark/Light eklendi — `body[data-theme]` palette token'larını değiştirir,
  localStorage'da kalıcı
- SVELKA_BIN override: `set_svelka_bin` Tauri komutu + RunRegistry.bin_override
  — UI'dan binary yolu pinlenir, run_svelka/list_sessions aynı executable'ı
  kullanır, process env'ye dokunmaz; boş değer PATH'e döner
- Testler: harness 44/44 (tema geçişi + bin override); frontend 75 + Rust
  15/15, tsc temiz
- Not: gerçek OAuth durumu (auth.json okuma) buraya alınmadı — CLI oturum
  yönetimi, sonrasına bırakıldı (sidebar foot "Signed out" sabit duruyor)
  → M7'de `auth_status` ile eklendi: sidebar foot gerçek durumu gösterir

### M4b — Git review pane (working-tree review, stage/revert/commit) ✅ 2026-08-15
- Sağ rail'e GIT sekmesi: `git status --porcelain=v1` değişen dosyaları
  listeler (staged badge + durum etiketi), tıklayınca `git diff` açar;
  Stage / Revert butonları, commit mesajı input + Commit (Enter ile)
- Rust git komutları: git_status, git_diff, git_stage, git_unstage,
  git_revert (staged içeriği korur), git_commit — libgit2 yok, `git`
  CLI'ya spawn edilir; her komut workspace kökünde çalışır
- Testler: harness 52/52 (liste + staged badge + diff açma + stage +
  commit); frontend 75 + Rust 15/15, tsc temiz
- Worktree seçimi eklendi (2026-08-22): Git paneli aynı repository'nin
  kayıtlı worktree'lerini listeler; seçim yalnız Git review hedefini değiştirir,
  agent/explorer workspace'i değişmez. Her Git eylemi hedefi Git'in güncel
  worktree kayıtlarında yeniden doğrular; bağlı worktree başka bir dizinde
  olabilir ama ilişkisiz/stale yol kabul edilmez. Last turn filtresi yalnız aktif
  workspace worktree'sinde çalışır; başka worktree'de yanlış artifact göstermesi
  engellenir.

### M5 — Paketleme ve pazara ✅ 2026-08-15 (macOS ayağı)
- App ikonu/renk kimliği: Nakata'ya özel ikon üretildi (obsidian kare +
  signal-yeşil terminal motifi) — tüm PNG boyutları + icon.ico + icon.icns
  yeniden üretildi
- Onboarding ekranı: ilk çalıştırmada welcome overlay (workspace + model
  seçimi), `svelka.prefs.onboarded` ile kalıcı; harness boot'ta gizli olduğunu
  doğrular (53/53)
- Sürüm eşitleme: tauri.conf.json + Cargo.toml → 0.1.15 (CLI ile aynı)
- **macOS build doğrulandı**: `tauri build` → Nakata_0.1.15_aarch64.dmg
  (6.1MB) + Nakata.app, Info.plist CFBundleShortVersionString 0.1.15
- Açık: Linux/Windows installer'ları bu macOS makinesinde üretilemedi
  (cross-bundle gerektirir) — CI'da doğrulanacak; gerçek Tauri webview
  soak testi hâlâ açık (M1 notu)

### M6 — Artifacts galerisi (dosya + link + görsel, arama + jump) ✅ 2026-08-16
- Referans desktop agent matrisindeki "session çıktıları (görsel/dosya/link),
  arama + jump" sütunu kapatıldı: galeri artık üç tür artifact gösterir
- **Link**: assistant metni akarken `extractLinks` markdown/bare http(s)
  URL'lerini toplar (`addLinks` url-dedup, sıra korunur); kartta tıklayınca
  `open_url` — Rust tarafı yalnızca http/https kabul eder (file:/javascript:/
  data: reddedilir, `validate_http_url`), geri kalanı default browser açar
- **Görsel**: `.png/.jpg/...` path'leri thumbnail olarak render edilir —
  `read_file_b64` dosyayı base64 okur (workspace sınırı + boyut kapağı,
  dependency-free RFC 4648 encoder), data: URL thumbnail; tıklayınca
  `open_file` OS default app'i açar (editör binary'yi gösteremez)
- **Arama**: `#artifact-search` dosya adı/path + link url/label'i canlı
  filtreler (`filterArtifacts`); boş arama girdiyi olduğu gibi döner
- Rust güvenlik testleri: base64 known-vectors, read_file_b64 escape bloğu,
  open_url scheme reddi (javascript:/file:/data:/mailto:/ftp:); harness 7c/7d/7e
  (link kartı + open_url, görsel thumbnail data: URL + open_file, arama filtresi)
- Testler: `artifacts.test.js` 16 (13 önceki + addLinks/imageMime 3 yeni),
  frontend toplam 153, Rust 24/24, tsc temiz

### M7 — Ayarlar → Providers (key durumu, CLI tek kaynak) ✅ 2026-08-16
- Referans desktop agent matrisindeki "providers, keys" ayağı kapatıldı:
  Settings artık her provider'ın key durumunu CLI'nın gördüğü gibi gösterir
- CLI: `/models --json` eklendi — saf yerel okuma (catalog + env key varlığı,
  ağ yok, model çağrısı yok): provider/label/baseUrl/keyEnv/keySet/models
  listesi; `/sessions --json` ve `/ctx --json` konvansiyonunun aynısı.
  `models.test.ts` (2 test: liste şekli + her model tam bir grupta)
- Rust: `provider_status` komutu — `svelka --output-format json -p
  "/models --json"` spawn eder, result payload'ını parse eder; aynı
  tek-kaynak kuralı (store'a dokunmaz, CLI ne söylüyorsa o)
- Frontend: Settings → PROVIDERS bölümü — her provider için label + KEY
  SET/KEY MISSING rozeti + key env var adı + model sayısı (+ baseUrl
  hover); settings görünümü her açılışta yenilenir, ↻ butonu manuel
- Harness: 8m2 iki kontrol (provider satırları + KEY SET/MISSING rozetleri;
  provider_status çağrısı) — toplam 164, kalan 7 FAIL baseline (wordmark
  0x0 + drag simülasyonu); frontend 153 + Rust 24/24 + CLI 1399/1399,
  tsc temiz; `/models --json` gerçek CLI'dan uçtan uca doğrulandı
  (14 provider, gerçek env key durumu)
- `/models --json` uygulandı; Rust çağrısı `--lean` kullanır, bu yüzden
  ayar ekranını açmak MCP süreci başlatmaz

### M7b — Ayarlar → Tools / MCP (güvenli yapılandırma görünümü) ✅ 2026-08-21
- CLI `/mcp --json`: yalnız `name`, `lazy`, `readOnly` ve allowlist sayısını
  döndürür; command/args/env değerleri taşınmaz. `status`/`test` JSON biçiminde
  reddedilir, yani görünüm yenilemesi sunucu başlatamaz.
- Rust `mcp_status`: `svelka --lean` ile CLI tek kaynağını okur. Frontend
  ayarlarda ON DEMAND/EAGER, READ ONLY/MAY WRITE ve seçili araç sayısını gösterir;
  hata ile boş yapılandırma ayrıdır.
- Canlı tool inventory bu dilime alınmadı: tool şemalarını öğrenmek MCP
  süreçlerini çalıştırmayı gerektirir; güvenli, açık rızalı ayrı bir akış olacak.

### M8 — Sohbet zaman çizelgesi rail (kronolojik harita + jump) ✅ 2026-08-16
- Referans desktop agent matrisindeki "chat timeline rail" sütunu kapatıldı:
  sağ rail'e TIMELINE sekmesi, oturumun kronolojisini tek harita olarak gösterir
- run-state'e saf `timeline` dizisi eklendi: submitted → user, text →
  assistant (stream chunk'ları açık girişe fold edilir — tool_call araya
  girse bile son assistant girişine eklenir), tool_call → tool, verification
  → verify, error/completed → messageIndex'li girişler. `appendTimeline`
  fold mantığı + 4 yeni test (sıra, fold, tool sonrası fold, error/completed)
- Rail: YOU/SVELKA/TOOL/VERIFY/ERROR satırları renk kodlu noktalarla; tool
  satırı `extractToolFilePath` ile dosya/komut detayını gösterir;
  user/assistant/error satırları `data-message-index` taşır ve tıklayınca
  konuşmayı o mesaja kaydırır (`scrollIntoView`); boş oturumda placeholder
- Harness 8r üç kontrol (kronoloji: user + SVELKA + Edit/Write/Bash satırları;
  user girişi messageIndex=0; assistant tıklaması mesaja hedefler) — toplam
  167, kalan 7 FAIL baseline (wordmark 0x0 + drag simülasyonu); frontend 157
  (153 + 4 timeline), Rust 24/24, tsc temiz

### M9 — Sohbet thread tab'leri (çoklu konuşma, swap-pattern) ✅ 2026-08-16
- Matristeki "Sekmeler" sütunu kapatıldı: konuşma alanının üstünde tab şeridi
  — + ile yeni boş thread, tıklayınca geçiş, × ile kapat (run aktifken
  engelli, son sekme kapanınca taze açılır), running ● noktası, ⌘N/palette/
  sidebar butonu yeni tab açar
- `threads.js` (saf): tab listesi — add/activate/remove/update/nextThreadId;
  `threads.test.js` 6 test. app.js **swap-pattern**: global `state/artifacts/
  artifactLinks/review` her zaman AKTİF tab'ın verisi; geçişte save→activate→
  load, mevcut render fonksiyonlarına dokunulmaz
- Run sahipliği: `runningThreadId` — stream event'leri sahip tab'ın slot'una
  yazılır (kullanıcı arada tab değiştirirse arka planda ilerler, o tab
  aktifleşince render olur); tek-slot runner korunur (çift run engelli,
  tab kapatma run sırasında engelli); captureBefore/After thread-scoped
- Düzeltilen gerçek hata: iki async `captureBefore` aynı anda çalışınca
  `await` öncesi yakalanan eski review snapshot'ı ikincinin girişini ezdi —
  await sonrası slot yeniden okunuyor (main.ts before kaybı harness'ta
  yakalandı, diff review tekrar yeşil)
- Harness 8s beş kontrol (tek tab boot, + ile ikinci tab, yeni tab boş,
  geçişte konuşma geri gelir, kapatınca teke döner) — toplam 172, kalan 7
  FAIL baseline (wordmark 0x0 + drag simülasyonu); frontend 163 (157 + 6),
  Rust 24/24, tsc temiz

### M10 — Composer queue (run sırasında sıraya al, bitince otomatik çalış) ✅ 2026-08-16
- Matristeki "Composer history + queue" sütununun queue yarısı kapatıldı:
  run aktifken gönderilen prompt atılmaz, thread'in kuyruğuna girer ve o
  thread'in run'ı bitince **otomatik tetiklenir** (run sırasında ikinci
  çalıştırma yok, tek-slot runner korunur)
- `threads.js` (saf) +5: `queueOf`/`enqueuePrompt`/`dequeuePrompt`/`clearQueue`
  — kuyruk **thread-scoped** (her tab'ın kendi sırası; swap-pattern'e uyar),
  FIFO; `threads.test.js` 5 yeni test (11 toplam)
- `run()` owner-aware oldu: `run(queuedPrompt, queuedThreadId)` — kuyruktan
  gelen prompt arka plandaki thread için tetiklendiğinde aktif tab'ın
  composer/global'lerine dokunmaz (submitted state doğrudan sahip tab'ın
  slot'una yazılır); `finally`'de `dequeuePrompt` → `void run(next, threadId)`
- UI: composer'da amber **queue chip** — sayaç + "runs when the current task
  finishes" + × ile temizle; tab geçişinde aktif thread'in sırasını gösterir
- Harness 8t altı kontrol (run sırasında prompt kuyruğa girer + chip görünür,
  ikinci run hemen başlamaz, kuyruktaki prompt konuşmada görünmez, run
  bitince otomatik çalışır, chip boşalır, prompt konuşmaya düşer) — toplam
  105, kalan 7 FAIL aynı baseline; frontend 168 (163 + 5), tsc temiz

### M11 — Agent feed: tek öğe per tool, transient status, resume geçmişi ✅ 2026-08-16
- **Feed modeli**: `run-state` ledger'ı id-keyed `tools[]` oldu — tool_call tek
  `running` giriş açar, tool_result AYNI girişi `done`/`error`'a çevirir (ayrı
  "TOOL ·" / "RESULT ·" satırları kalktı). `settleToolEntry` id ile eşleşir,
  id yoksa en güncel running girişe düşer (engine sırası korunur)
- **`tool-feed.js`** (yeni saf modül): insan-okur fiil (`toolVerb`: Bash→Run,
  Grep→Search, MultiEdit→Edit), hedef (`toolTarget`: path/command/pattern),
  kompakt sonuç özeti (`toolResultSummary`: "25 tests passed", "file edited",
  "failed: …") ve hata normalizasyonu (`normalizeError`: rate-limit/auth/
  network/timeout → kısa kullanıcı-yüzü kopya, ham metin expand'de)
- **Tek transient status**: `setRunState` artık composer status stack'e
  yazmıyor; proofState tek öğe. Tool/verification `pushStatus` çağrıları
  kaldırıldı — feed zaten gösteriyor; status stack yalnız gerçek kullanıcı
  bildirimleri için (queued prompt vb.)
- **Progressive disclosure**: feed satırına tıklayınca raw input/output
  `pre.feed-detail` ile açılır; error mesajı normalize kopya gösterir,
  tıklayınca ham metin (`.message-detail`)
- **Resume geçmişi**: `resumeSession` artık `read_session` transcript'ini
  conversation'a yüklüyor (narration + tool sonuçları) — boş sohbet yerine
  geçmiş kronoloji görünür; runner aynı session'ı devam ettirir
- Harness: 7. blok feed kontrolleri (tek satır + "Edit · src/main.ts", result
  kendi satırını günceller, click ile raw disclosure, "Run · echo"), 8i2
  status-spam yok, 8r messageIndex gerçek index'e göre, 8u yeni (narration
  sırası, thinking transcript'e girmez, uzun geçmiş erişilebilir, resume
  geçmişi yüklenir) — toplam 113, kalan 7 FAIL aynı baseline; frontend 177
  (168 + 9), tool-feed 7/7, Rust 24/24, tsc temiz

### M12 — Botlar kendi başına çalışır (yerel, onaylı, denetimli) 2026-10-30
Grok Bot benzeri ama yerel-öncelikli: botlar bu Mac'te çalışır, bulut VM yok.
- **Kapsam varsayılan kapalı** (`src/bots/scope.ts`): kendi başına çalışırken
  yalnız `do` + `ask` araçları var; dosya yazımı botun çalışma klasörüyle
  sınırlı (dışı onaya düşer). Dışa dönük aksiyonlar (push, silme, gönderme,
  deploy, hesaba giriş, ödeme, MCP send/delete/…) `do` içinde olsa bile
  **onay kuyruğuna** düşer — motor zorlar (`--bot-policy` → `askPatterns`,
  bypass'ta bile; deny her zaman üstün)
- **Onay kuyruğu** (`src/bots/approvals.ts`): dosya tabanlı, ilk karar
  kazanır, zaman aşımı = ret. Karar: masaüstü "Waiting for you", CLI
  `nakata bot approve|deny <id>`, WhatsApp kendi-sohbetinde `onay <id>` /
  `ret <id>`; isteğe bağlı WhatsApp bildirimi `nakata bot notify whatsapp <jid>`
- **Denetim kaydı** (`src/bots/runs.ts`): her çalıştırma — tetikleyen,
  araç çağrıları (ok/hata), okunan/yazılan dosyalar (git klasöründe kabuk
  değişiklikleri de), sonuç, token, ham olaylar; en yeni 200 kayıt tutulur
- **Rutinler** (`src/bots/scheduler.ts`): bot başına 5 alanlı cron planları,
  tek LaunchAgent (`com.nakata.bots.scheduler`, her dakika + girişte),
  kaçırılan çalıştırma politikası (bir kez telafi / atla, her ikisi kayıtlı),
  aynı anda en çok 2 çalıştırma, bot başına tek çalıştırma, en eski borç önce
- **Botlar arası** (`src/bots/board.ts`, `BotSend`): `talksTo` izniyle görev
  devri; cevap soranın bir sonraki çalıştırmasına bağlam olarak gelir
  (ping-pong yok), zincir 3 adımda durur
- **Masaüstü**: Bots'ta onay kuyruğu + menü rozeti, kartlarda çalışıyor /
  bekliyor / sıradaki; bot başına Etkinlik (şimdi çalıştır, canlı çalıştırma,
  durdur, geçmiş, denetim ayrıntısı); editörde plan (cron + hazır ayarlar),
  klasör, devretme, onay süresi; zamanlayıcı kapalıysa "Turn on"
- Çekirdek-araçlı botlar lean istemle (−%63 giriş token, ölçüldü)
- Doğrulama: gerçek modelle E2E (push onayı → uzak depoya ulaştı; ret →
  dosyalar dokunulmadı; planner→writer devri), gerçek launchd (zamanında +
  telafi + kaçırıldı), harness 339/0 (+14 Bots kontrolü), Rust komutları
  gerçek CLI dosyalarına karşı (ignored test). Gerçek Tauri penceresinde
  elle denenmedi.

## İlkeler

- Her milestone kendi testleriyle biter (`bun test frontend/` + `cargo test`)
- Rust tarafı pahalı işleri spawn_blocking'de yapar; UI asla bloklanmaz
- Path erişimi her zaman seçili workspace köküyle sınırlıdır
- Kanıtsız "tamam" yok: her milestone kabul kriterini testle doğrular
- Native desktop agent yaklaşımı: ayrı ürün değil, aynı `~/.nakata` state'ine bağlanan
  bağımsız bir yüzey — CLI/TUI/Desktop her zaman aynı session'ları görür

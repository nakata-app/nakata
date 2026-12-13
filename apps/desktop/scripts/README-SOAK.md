# M12 — Tekrarlanabilir Desktop Kararlılık Ölçümü (ilk dilim)

ZCode'un Desktop geliştirme planında işaretlediği eksiklerden biri uzun süreli kararlılık / soak doğrulaması. Eski `apps/desktop/ROADMAP.md` dosyasındaki gerçek Tauri WebView soak testi de hâlâ açık. Bu küçük dilim, ZCode'un ana plan dosyasına dokunmadan **headless Chrome frontend harness** için tekrar edilebilir bir başlangıç ölçümü ekler.

```bash
cd ~/Projects/svelka-work
bun test apps/desktop/scripts/soak-core.test.mjs
bun apps/desktop/scripts/soak-runner.mjs --cycles=10 --max-wall-minutes=10 --baseline-pass=215 --report="$HOME/.cache/nakata/m12-soak-report.json"
```

## Koruma ve kabul kriterleri

- Her tekrar gerçek frontend bundle'ını yeniden oluşturur ve izole geçici Chrome profili kullanır.
- Her turda **en az 215 PASS, sıfır FAIL**, 0 çıkış kodu ve tek bir gerçek `harness:` özeti gerekir.
- Eksik/bozuk rapor, bilinmeyen çıkış, timeout veya baseline gerilemesi sonucu **FAIL** yapar; ilk başarısızlıkta döngü durur.
- Döngü 1–40 tekrarla, toplam çalışma 1–120 dakika ve her Chrome oturumu üç dakika ile sınırlıdır.
- Ölçüler: tur bazında süre ve başarılı/başarısız tur sayısı, medyan ile nearest-rank p95. Rapor JSON'dur ve otomatik kod değişikliği/agent çağrısı yapmaz.

**Kapsam sınırlaması:** Bu aşama WKWebView, gerçek Tauri pencere ömrü, native dosya bırakma, ChatGPT oturum yönlendirmesi veya saatlerce agent özerkliğini doğrulamaz. ZCode planındaki gerçek native Tauri soak, çoklu pencere, PR akışı ve paylaşılabilir-state workflow ayrı sonraki dilimler olarak duruyor. Başarı mesajı bu sınırları gizlememelidir.

## Sonraki M12 kabul kriteri

Ayrı ve müdahalesiz native harness, çalışan ZCode oturumunu bölmeden Tauri WebView açılış/kapanışını, WEB → MULTI geçişini, veri kaybı olmadan pause/resume'u ve uygulama yeniden başlatma sonrası bekleyen gönderim kaydını tekrar tekrar doğrulamalı. Bu native testler tamamlanmadan bu dosyanın sonucu "native soak PASS" olarak sunulamaz.

## İlk tekrarlı sonuçlar (2026-10-11)

- Önceki headless harness, görsel dosya bırakma akışında aralıklı olarak `210/214` PASS'a düşüyordu. Dört hata aynı olayın devamıydı: `save_attachment` çağrısına ulaşılmaması, thumbnail eksikliği ve promptta `@path` eksikliği.
- Gerçek `DragEvent` taklit edilirken Chrome'un sanal zamanı File/Blob verisinin hazırlanmasını geçebiliyordu. Olaydan önce oluşturulmuş iki test `File` nesnesi `arrayBuffer()` ve `slice().arrayBuffer()` ile okunup hazırlanıyor; uygulama yine normal `drop` dinleyicisi ve gerçek `File` API'si üzerinden test ediliyor.
- Eski `web_show`/`web_hide` mock'ları eksikti; artık test tarafında karşılanıyor. Ayrı bir `unhandledrejection` kontrolü bu tür eksiklikleri bir test başarısızlığına dönüştürüyor.
- Nihai 40 tekrarlı headless sonuç: **40/40 çevrim × 215/215 test, 0 FAIL**. Rapor: `~/.cache/nakata/m12-prewarmed-blob-40-20261011.json`. Bu native WKWebView soak sonucu değildir.

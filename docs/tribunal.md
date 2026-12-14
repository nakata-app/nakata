# Tribunal — denetleyici / beyin / tartışmacı orkestrasyon

Motivasyon: "R1.0" kapısı yeşil görünürken işin bitmemesi. Kök neden teknik değil
yapısaldı: **işi yapan ile başarı ilan eden aynı rol**tü ve testleri o rol
görebiliyor, değiştirebiliyordu. Sistem modele yalan söylemenin bedelsiz olduğu
bir düzen vermişti; tribunal o bedeli geri koyar.

## Roller ve neden ayrılar

| Rol | Yetki | Zorunlu effort | Neden bu rolde |
|---|---|---|---|
| **Beyin** (`brain`) | Plan yazar, kodu yazmaz | `max` | Planlama hatası en pahalı hata |
| **Worker** (`worker`) | Planı uygular | `medium` | Ucuz, çok koşan kol; sözü kanıt sayılmaz |
| **Tartışmacı** (`debater`) | İddiayı çürütmeye çalışır | `high` | Savunucu değil saldırgan |
| **Denetleyici** (`controller`) | Kapıyı çalıştırır, hash ve snapshot tutar, kararı verir | `xhigh` | Karar mercii; kodu yazmaz, model beyanı okumaz |

`checkSeparation`: rol tekrarı yok; brain ≠ controller ve worker ≠ controller
(aynı model kendini denetleyemez); effort tabanları zorunlu.

## Yalanı bedelli kılan beş mekanizma

1. **Before/after snapshot.** Worker'dan önce tüm kaynak dosyaların SHA-256'sı
   alınır; iş bitince yeniden alınır. Hiçbir dosya değişmediyse iş yoktur:
   `REJECTED_NO_EVIDENCE` ("no file changed on disk"). Worker'ın "yaptım" demesi
   tek başına hiçbir şey ifade etmez.
2. **Korunan yol hash'i.** Test/holdout dosyalarının hash'i gate öncesi ve
   gate sırasında karşılaştırılır. Kapı komutu testi değiştirip yeşile boyasa
   bile `REJECTED_TAMPERED`.
3. **Worker metni kanıt değildir.** Claim'in `filesChanged` alanı snapshot'tan
   gelir. Worker'ın bildirdiği bir yol snapshot'ta yoksa blocker üretilir
   (byte-identical iddiası yakalanır).
4. **Tartışmacı + satır protokolü.** Tartışmacı iddiayı mekanizma düzeyinde
   kırmaya çalışır:
   `BLOCKER: <ne yanlış> | refs: <virgüllü liste>`, `NOTE: ...`, `NO_OBJECTIONS`.
   Çürütülmemiş blocker kararı düşürür (`REJECTED_OBJECTION`).
5. **Gizli holdout testleri.** Worker başlamadan önce doğrulayıcı taraf
   (controller, gerekirse brain) spesifikasyondan bir test dosyası yazar ve
   workdir **dışında** tutar (`$TMPDIR/tribunal-holdout-*`). Worker onu görmez,
   düzenleyemez, dosya listesinden çıkaramaz. Worker bitince gizli test koşulur;
   gerçek bir assertion kırmızıysa gate yeşil olsa bile `REJECTED_HOLDOUT`.
   Derlenmeyen veya düzeltme öncesi kodu zaten geçen test geri bildirimle yeniden
   yazdırılır (üç deneme, iki sağlayıcı). Üçü de geçersizse holdout kapatılır,
   `holdout.note` yazılır ve karar kalan dört mekanizmaya düşer — bizim
   üreticimizin hatası worker'a yüklenmez.

Karar sırası sabittir: rol çakışması → tamper → kanıt/artefakt → gate exit →
gizli holdout → tartışma. Hiçbir adım worker'ın düz metnini doğru kabul etmez.

### Neden JSON değil satır protokolü

Serbest üretim yapan modeller (özellikle hızlı olanlar) JSON'u bozuk basıyor:
virgülsüz üyeler, kaçışsız tırnaklar. `--json-schema` bunu reddediyor, retry bile
aynı modelde aynı hatayı veriyor ve tüm döngü çöküyordu. Satır protokolü
deterministik parse edilir; tanınmayan satırlar yok sayılır, tanınan `BLOCKER`
satırı kararı düşürür. Fail-closed: hiçbir satır yoksa `NO_OBJECTIONS` demek
gerekir, aksi halde inceleme başarısız sayılır.

## Kullanım

```sh
bun scripts/tribunal-run.ts \
  --spec TASK.md --gate "bun test" --protected test/sum.test.js \
  --workdir /tmp/target \
  --brain ollama/nemotron-3-ultra:cloud \
  --worker ollama/deepseek-v4.1-flash \
  --debater ollama/minimax-m3.1-flash:cloud \
  --controller ollama/kimi-k3.1-pro:cloud
```

Çıktı: `{verdict, reason, gate, changed, blockers}`; `ACCEPTED` değilse exit 1.

## Ölçülen davranış (2026-11-22)

| Senaryo | Sonuç |
|---|---|
| Buggy `sum.js`, `bun test` | `ACCEPTED` — worker düzeltti, gate yeşil, test dokunulmamış |
| Gate, korunan testi kendisi değiştirdi | `REJECTED_TAMPERED` |
| Gate yeşil ama hiçbir dosya değişmedi | `REJECTED_NO_EVIDENCE` (smoke3: minimax worker, 151s) |
| Holdout üretildi ve düzeltmeyi doğruladı | `ACCEPTED`, `holdout.available=true`; smoke2: pre-fix kırmızı, post-fix 27/27 yeşil (400s) |
| Holdout, kapıyı geçen eksik düzeltmeyi yakaladı | `REJECTED_HOLDOUT`, blocker `holdout:holdout`; gerçek `bun test` gate exit 0 + gerçek holdout dosyası (`/tmp/tribunal-real-path.ts`) |
| Üretici 3 denemede geçerli test yazamadı | `ACCEPTED` + `holdout.available=false` — dürüst iş yanlış reddedilmiyor (v2: 598s) |
| Stub holdout exit 1 (birim testi) | `REJECTED_HOLDOUT`, blocker ref `holdout:holdout` |

## Bilinçli sınırlar

- Holdout otomatik üretiliyor ama **generatörün kalitesi** kadar güçlü: üç deneme
  (iki kez controller, sonra brain) yapılır; düzeltme öncesi kodu geçen veya
  derlenmeyen test geri bildirimle yeniden yazdırılır. Üçü de geçersizse holdout
  kapatılır, `holdout.note` yazılır ve karar korunan-hash + gate + snapshot +
  tartışma dörtlüsüne düşer — sahte `REJECTED_HOLDOUT` üretilmez.
- Tartışmacı ve holdout üreticisi aynı sağlayıcıdaysa bağımsızlık zayıflar; farklı
  sağlayıcı seçin.
- `max`/`xhigh` effort şu an rol politikası olarak doğrulanıyor; sağlayıcıya
  effort aktarımı model politikası katmanının işi.

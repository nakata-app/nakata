# Nakata Desktop, Kurulum

Nakata Desktop, CLI'nin (sidecar) içine gömülü olduğu bir Tauri 2 masaüstü
uygulamasıdır. Ayrı bir CLI kurulumu gerektirmez: uygulama kendi sürümünü
çalıştırır.

## İndirme

Her sürüm GitHub Releases sayfasından iner. `v*` tag'ı atıldığında
`.github/workflows/desktop-release.yml` şu paketleri üretir (`<sürüm>` ör. `0.1.24`):

| Platform | Paket |
|---|---|
| macOS (Apple Silicon) | `Nakata_<sürüm>_aarch64.dmg` |
| Windows (x64) | `Nakata_<sürüm>_x64_en-US.msi` |
| Linux (Debian/Ubuntu, x64) | `Nakata_<sürüm>_amd64.deb` |

Intel Mac ve AppImage paketi şu an üretilmiyor.

## macOS

1. `.dmg`'yi indir, çift tıkla, `Nakata` uygulamasını `Applications`'a sürükle.
2. Resmi sürümler `APPLE_CERTIFICATE` + `APPLE_ID` + `APPLE_TEAM_ID` gizli anahtarları tanımlandığında Apple Developer ID ile imzalanır ve noter onaylı (notarized) olarak yayınlanır. Yerel/ad-hoc geliştirici derlemelerinde macOS "Apple could not verify..." uyarısı verirse Sistem Ayarları -> Gizlilik ve Güvenlik -> "Yine de Aç" ile bir kez izin ver veya `xattr -dr com.apple.quarantine /Applications/Nakata.app` çalıştır.
3. Uygulamayı aç. İlk çalıştırmada hesap girişi zorunlu değildir: yerel çalışma klasörünü ve modelini seçip kendi API anahtarınla (BYOK, sonsuza kadar ücretsiz tek-ajan çekirdek) veya Ollama ile anında başlayabilirsin.

## Windows

1. `.msi`'yi indir ve çalıştır.
2. Kurulum sihirbazını takip et; uygulama Başlat menüsüne eklenir.

## Linux

1. `.deb`'i indir: `sudo apt install ./Nakata_<sürüm>_amd64.deb`.
2. WebKitGTK bağımlılıkları eksikse dağıtımının paket yöneticisiyle kur:
   `libwebkit2gtk-4.1-0`, `libgtk-3-0`, `libayatana-appindicator3-1`.

## Giriş ve Yerel Çalışma (Local-First)

- **Hesapsız (BYOK / Ollama):** `/key <provider> <apikey>` veya Settings -> Providers üzerinden yerel anahtarını ekleyip (veya yerel Ollama seçip) bulut hesabı açmadan, deneme süresi sınırı olmadan tek-ajan kodlama çekirdeğini kullanabilirsin.
- **Offline Pro Lisans / Hesap (Opsiyonel):** `--best-of-n`, `--super-agent`, çoklu kanal köprüleri ve ücretli medya modelleri için offline Ed25519 lisans (`/activate`) veya isteğe bağlı Nakata hesabı (`/login`) kullanılabilir; oturum CLI ile aynı `~/.nakata/` dizinini paylaşır.

## Güncelleme

Uygulama içi güncelleme şu an kapalı. Yeni sürümü Releases sayfasından indirip
eskisinin üstüne kur; ayarlar ve oturumlar korunur.

## Kaldırma

- **macOS:** `Nakata.app`'i Çöp Kutusu'na sürükle.
- **Windows:** Ayarlar → Uygulamalar → Nakata → Kaldır.
- **Linux:** paket adını `apt list --installed | grep -i nakata` ile bul,
  `sudo apt remove <ad>` ile kaldır.

Not: Desktop, CLI'nin `~/.nakata/` altındaki oturum ve ayar verilerini kullanır
(`~/.svelka` eski kurulumlar için oraya bağlıdır); kaldırma bu verileri silmez.

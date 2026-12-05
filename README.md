# Uzak Masa

**Kendi sunucunda çalışan, birkaç kişisel cihaz için uçtan uca şifreli uzak masaüstü.** Windows ve macOS bilgisayarlarına kendi sinyal sunucun üzerinden bağlanırsın. Görüntü ve girdi doğrudan cihazlar arasında, WebRTC ile şifreli gider.

> **English:** Uzak Masa is a self-hosted remote desktop app for a handful of personal Windows and macOS devices. Each device has its own key pair, your own signaling server only admits devices you approve, and screen and input travel peer-to-peer over encrypted WebRTC. The UI and docs are in Turkish. Quick start: run the server with Docker and Cloudflare Tunnel (`deploy/tunnel`), build the apps with `npm run package:mac` / `npm run package:win`, then approve each device on the admin page.

## Özellikler

- **Cihaz izin listesi:** Sunucu yalnızca senin onayladığın cihazları kabul eder. Cihazları tarayıcıdaki **yönetim sayfasından** eklersin veya kaldırırsın.
- **Onaylı bağlantı:** Karşı taraf isteği görür, reddedebilir ya da yalnızca izlemeye veya kontrole izin verebilir.
- **Gözetimsiz erişim:** İstersen, güvendiğin cihazlar onay beklemeden bağlanabilir. Varsayılan olarak kapalıdır.
- **Pano paylaşımı:** Kontrol izniyle bağlıyken kopyaladığın metin iki yönde de karşıya geçer.
- **Son bağlanılan cihazlar:** Kod yazmadan bağlan, cihazlara ad ver, çevrimiçi olanları gör.
- **Mac ile Windows arasında** Cmd ve Ctrl tuşları otomatik eşleşir.

## Nasıl çalışır?

```
  Cihaz A  ──imzalı mesajlar──▶  Sinyal sunucusu  ◀──imzalı mesajlar──  Cihaz B
     │                       (yalnızca izinli cihazlar)                    │
     └──────────────── ekran + fare/klavye: WebRTC (şifreli) ──────────────┘
```

1. Her cihaz bir Ed25519 anahtar çifti üretir. Gizli anahtar Keychain (macOS) veya DPAPI (Windows) ile korunur. Ekranda görünen **cihaz kodu** açık anahtardan türetilir.
2. Cihazlar sinyal sunucusuna bağlanır. Sunucu yalnızca izin listesindeki cihazları kabul eder ve bağlantı kurulana kadar imzalı mesajları iletir.
3. Bağlantı onaylanınca görüntü ve girdi WebRTC (DTLS-SRTP) ile şifreli aktarılır. Sunucu görüntüyü göremez.

| Klasör | İçerik |
|---|---|
| `src/shared` | Mesaj şemaları, kimlik ve imzalar |
| `src/server` | Sinyal sunucusu ve yönetim sayfası |
| `src/main` | Uygulamanın ana süreci: yetki, oturum, ayarlar, fare/klavye, pano |
| `src/renderer` | Arayüz ve WebRTC |
| `deploy/tunnel` | **Önerilen sunucu kurulumu:** Docker + Cloudflare Tunnel |
| `deploy` | Alternatif: genel IP'li Linux sunucu (Caddy + coturn) |
| `scripts` | Derleme, paketleme, imza ve deneme betikleri |

## Gereksinimler

- **Node.js 26** (uygulamayı derlemek için)
- **Docker** (sunucu için)
- Sunucuyu internete açmak için bir **alan adı** ve ücretsiz bir **Cloudflare** hesabı (Tunnel kurulumu için). Alan adının Cloudflare'de yönetilmesi gerekir.
- Mac paketi için bir **Mac**, Windows paketi için Mac veya Windows

## Kurulum

Kurulum üç adımdan oluşur: sunucuyu çalıştır, uygulamayı derle, cihazları onayla.

### 1. Sunucu (Docker + Cloudflare Tunnel)

Bu yöntemde sunucunun açık bir portu veya sabit IP adresi olması gerekmez. Evdeki bir bilgisayar da olur; yalnızca açık kalmalı.

1. Projeyi indir ve klasöre gir:
   ```bash
   git clone https://github.com/recepkrts/uzak-masa.git
   cd uzak-masa
   ```
2. Cloudflare'de tünel oluştur: **Zero Trust > Networks > Tunnels > Create a tunnel > Cloudflared**. Ortam olarak **Docker**'ı seç. Gösterilen komuttaki `--token` sonrasındaki uzun değeri kopyala.
3. Aynı tünelde **Public Hostname** ekle:

   | Alan | Değer |
   |---|---|
   | Alt alan adı | örneğin `uzak` |
   | Alan adı | senin alan adın |
   | Tür | `HTTP` |
   | Adres | `uzak-masa:8080` |

   Bu adrese **Cloudflare Access giriş ekranı veya tarayıcı doğrulaması ekleme**, uygulama bunları geçemez. Cihazları sunucunun kendi izin listesi korur.
4. Ayar dosyasını oluştur ve tünel anahtarını ekle:
   ```bash
   cp deploy/tunnel/.env.example deploy/tunnel/.env
   ```
   `deploy/tunnel/.env` dosyasını aç ve `TUNNEL_TOKEN=` satırına kopyaladığın değeri yapıştır.
5. Yönetim sayfası parolasını üret:
   ```bash
   node scripts/admin-password.mjs
   ```
   Parola `deploy/tunnel/yonetim-parolasi.txt` dosyasına yazılır, ekrana yazılmaz. Sunucuya parolanın kendisi değil, yalnızca SHA-256 özeti verilir.
6. Sunucuyu başlat:
   ```bash
   docker compose -f deploy/tunnel/docker-compose.yml up -d --build
   ```
7. Tarayıcıda `https://uzak.alanadin.com/health` adresini aç. `ok` yazmalı.

> `.env` ve `yonetim-parolasi.txt` dosyaları `.gitignore` içindedir. **Bunları asla GitHub'a yükleme veya paylaşma.** Tünel anahtarını ele geçiren biri senin alan adın üzerinden trafik yayınlayabilir.

Zaten çalışan bir `cloudflared` konteynerin varsa `docker-compose.yml` içindeki `cloudflared` servisini silebilir, sinyal sunucusunu onun Docker ağına bağlayabilirsin.

### 2. Uygulamayı derle

Her bilgisayarda önce `npm ci` çalıştır. `node_modules` klasörünü Mac ile Windows arasında kopyalama.

**Sunucu adresini uygulamaya göm (isteğe bağlı):** `package.json` içindeki `defaultServerUrl` alanına `wss://uzak.alanadin.com` yazarsan uygulama bu adresle hazır gelir. Boş bırakırsan adresi uygulamanın ayarlarından girersin.

| Komut | Çıktı |
|---|---|
| `npm run package:mac` | `release/mac-arm64/` altında Apple Silicon (M serisi) için `.dmg` |
| `npm run package:mac-intel` | `release/mac-x64/` altında Intel Mac için `.dmg` |
| `npm run package:win` | `release/win-x64/` altında 64 bit Windows için `.exe` |

`.dmg` yalnızca Mac'te oluşturulabilir.

#### Mac için kalıcı imza (bir kez)

macOS, Ekran Kaydı ve Erişilebilirlik izinlerini uygulamanın imzasına bağlar. Her sürümde değişen bir imzayla izinler her güncellemede kaybolur. Bu yüzden Mac paketi **kendi oluşturduğun kalıcı bir sertifikayla** imzalanır:

```bash
node scripts/signing.mjs olustur
```

- Sertifika ve anahtar, oturum açma anahtar zincirine değil, `~/.uzak-masa-imza/` klasöründeki **ayrı bir anahtar zincirine** kaydedilir. Durumu görmek için: `node scripts/signing.mjs`
- Bu klasörü **yedekle ve kimseyle paylaşma.** Bu anahtara sahip olan biri, macOS'un senin Uzak Masa'n sanıp izin vereceği bir uygulama imzalayabilir.
- Kalıcı imza yoksa Mac paketi oluşturulmaz.
- Sertifika Apple onaylı değildir. Bu yüzden ilk açılışta **Yine de Aç** adımı gerekir.

### 3. Cihazları kur ve onayla

**macOS'a kurma**
1. `.dmg` dosyasını aç, Uzak Masa'yı **Uygulamalar** klasörüne sürükle.
2. Uygulamayı aç. macOS engellerse **Sistem Ayarları > Gizlilik ve Güvenlik** bölümünde **Yine de Aç**'ı seç. Bunu yalnızca kendi derlediğin paket için yap; Gatekeeper'ı tamamen kapatma.
3. Bu Mac'e bağlanılacaksa uygulamadaki düğmelerle **Ekran Kaydı** ve **Erişilebilirlik** izinlerini ver, sonra uygulamadan çıkıp yeniden aç.

Ayarlarda izin açık göründüğü halde uygulama **verilmedi** diyorsa: uygulamadan menü çubuğundaki simgeyle tamamen çık, iki izin bölümünde Uzak Masa'yı **−** ile kaldırıp **+** ile yeniden ekle, sonra uygulamayı yeniden aç.

**Windows'a kurma**
1. `.exe` dosyasını çalıştır. Yalnızca geçerli kullanıcı için kurulur.
2. SmartScreen uyarısı çıkarsa dosyanın kendi derlediğin paket olduğundan emin ol, sonra **Ek bilgi > Yine de çalıştır**'ı seç. SmartScreen'i veya antivirüsü kapatma.

**Cihazı onayla (yönetim sayfası)**

Sunucunun çalıştığı bilgisayarda `http://127.0.0.1:8091` adresini aç ve `deploy/tunnel/yonetim-parolasi.txt` içindeki parolayla giriş yap.

1. Yeni cihazda uygulamayı aç. Sunucu cihazı reddeder ve cihaz **İzin bekleyen cihazlar** listesine düşer.
2. Listedeki kodu **cihazın ekranındaki kodla karşılaştır**, sonra **İzin ver**'e bas ve cihaza bir ad ver. Adres internete açık olduğu için listede yabancı cihazlar da görünebilir.
3. Cihaz yaklaşık 30 saniye içinde bağlanır. Sunucuyu yeniden başlatmak gerekmez.

Kod bekleyenlerde görünmüyorsa **Kodla cihaz ekle** ile elle yazabilirsin. **İzni kaldır** cihazın sunucu bağlantısını hemen keser.

Yönetim sayfası yalnızca `127.0.0.1` üzerinden açılır. Tünelde 8091 portu için **adres ekleme**.

## Kullanım

- **Bağlanma:** Karşı cihazın kodunu yazıp bağlan. Karşıdaki kişi isteği reddedebilir, yalnızca izlemeye ya da kontrole izin verebilir. İstekte görünen ad doğrulanmaz, **kodu karşılaştır**.
- **Son bağlandığın cihazlar:** Başarıyla bağlandığın son 10 cihaz burada görünür. **Bağlan** ile kod yazmadan bağlanır, cihazın adını değiştirir veya listeden çıkarırsın. Çevrimiçi durumu pencere açıkken 15 saniyede bir yenilenir. Liste her bilgisayarda ayrı tutulur ve bağlanma izni vermez.
- **Pano paylaşımı:** Kontrol izniyle bağlıyken kopyaladığın **düz metin** iki yönde de geçer. Bağlantı ekranındaki **Pano paylaşımı** düğmesi paylaşımı o bağlantı için kapatır; parola gibi bir şey kopyalayacaksan önce kapat. Metin sunucudan geçmez. Resim, dosya ve 100 KB'tan uzun metin aktarılmaz.
- **Gözetimsiz erişim:** Bağlanılacak bilgisayarda diğer cihazın kodunu güvenilenlere ekle, sonra gözetimsiz erişimi aç. Uygulama çalışmalı, kullanıcı oturumu açık olmalı ve bilgisayar uykuda olmamalıdır.
- **Sunucuyla aynı bilgisayardaki uygulama** `ws://127.0.0.1:8090` adresini kullanabilir. Bu bağlantı bilgisayardan çıkmaz.
- Pencereyi kapatmak uygulamayı kapatmaz. Çıkmak için sistem tepsisi veya menü çubuğu simgesini kullan.

## Sunucuyu takip etme

`docker logs -f uzak-masa` komutuyla kayıtları izle:

| Kayıt | Anlamı |
|---|---|
| `online KOD` / `offline KOD` | Cihaz bağlandı / bağlantısı kesildi |
| `not allowed KOD` | Listede olmayan cihaz reddedildi |
| `allowed KOD` / `removed KOD` | Yönetim sayfasında izin verildi / kaldırıldı |
| `admin login` / `admin login failed` | Yönetim sayfasına giriş / yanlış parola |

- `docker ps` çıktısında `uzak-masa` için `healthy` görünmelidir.
- `node scripts/check-public.mjs wss://uzak.alanadin.com`, sunucuyu internet üzerinden dener ve listede olmayan bir kimliğin reddedildiğini doğrular.
- Parolayı değiştirmek için `node scripts/admin-password.mjs --yenile`, ardından `docker compose -f deploy/tunnel/docker-compose.yml up -d`.
- İzinli cihazlar `uzak-masa-data` Docker biriminde saklanır. `docker compose ... down` komutuna **`-v` ekleme**, cihaz listesini de siler.
- `.env` içindeki `ALLOWED_DEVICES` yalnızca liste **ilk kez oluşturulurken** kullanılır. Sonrasında cihazları yönetim sayfasından yönet.

**Bağlantı notu:** Tünel yalnızca sinyal trafiğini taşır. Görüntü için cihazlar Cloudflare'in STUN sunucusuyla doğrudan bağlanır; bu sunucu cihazların IP adresini görür. Bu kurulumda TURN yoktur, bu yüzden bazı mobil veya kurumsal ağlarda bağlantı kurulamayabilir. TURN gerekiyorsa aşağıdaki Linux kurulumunu kullan.

## Alternatif: genel IP'li Linux sunucu (TURN ile)

Genel IP adresi olan bir Linux sunucu, Docker ve sunucuya yönlendirilmiş bir alan adı gerekir. TURN bu adrese doğrudan ulaşılmasını gerektirdiği için alan adında CDN veya proxy kullanma. Bu kurulumda yönetim sayfası yoktur; cihazlar `ALLOWED_DEVICES` ile tanımlanır.

| Port | Protokol | Amaç |
|---|---|---|
| 80, 443 | TCP | TLS sertifikası ve sinyal sunucusu |
| 3478 | TCP ve UDP | STUN/TURN |
| 49160-49200 | UDP | TURN aktarımı |

1. `deploy/.env.example` dosyasını `deploy/.env` adıyla kopyalayıp doldur.
2. `deploy` klasöründe `docker compose up -d --build` komutunu çalıştır.
3. Her cihazdaki uygulamada `wss://alan-adın` adresini kaydet.
4. Cihaz kodlarını `.env` içindeki `ALLOWED_DEVICES` satırına virgülle ekle ve `docker compose up -d` komutunu yeniden çalıştır.

Sunucuda IPv4 kullan; TURN ayarları yalnızca IPv4 için hazırlandı.

## Geliştirme

| Komut | İşlevi |
|---|---|
| `npm start` | Uygulamayı derler ve açar. Electron eksikse ilk açılışta indirilir. |
| `npm run server` | Yerel sinyal sunucusunu `127.0.0.1:8080` adresinde başlatır. Cihazlar `ALLOWED_DEVICES` ile tanımlanır. |
| `npm test` | Birim ve sunucu testleri |
| `npm run test:e2e` | İki uygulama kopyasını birbirine bağlar. Gerçek ekranı yakalamaz, fareyi ve klavyeyi oynatmaz. |
| `npm run typecheck` | TypeScript tip denetimi |
| `node scripts/admin-preview.mjs` | Yönetim sayfasını sahte cihazlarla açar (parola: `deneme`) |
| `node scripts/check-server.mjs` | Sunucu imajını geçici bir konteynerde dener |

`ALLOW_ANY_DEVICE=1` izin listesini kapatır. **Yalnızca yerel denemede** kullan.

`npm start` ile çalışırken macOS izin listesinde Electron veya komutu başlatan uygulama (örneğin Terminal) görünebilir.

## Güvenlik

- Bağlantı teklifleri ve yanıtları cihaz anahtarlarıyla imzalıdır. Sunucu araya girip görüntüyü çözemez, ama kimlerin ne zaman bağlandığını ve IP adreslerini görebilir.
- Ekran yakalama ve girdi yetkisi uygulamanın ana sürecinde denetlenir. Oturum boyunca bağlantı göstergesi açık kalır ve ayarlar kilitlenir.
- Paketlenmiş uygulama Node olarak çalıştırılamaz, uzaktan hata ayıklama seçenekleriyle açılmaz ve yalnızca kendi paketindeki kodu yükler.
- **Kontrol izni verilen kişi o bilgisayarı kullanıcısı gibi kullanabilir.** Bu izni yalnızca güvendiğin kişilere ver.
- **Cihaz kaybolursa** yönetim sayfasında iznini kaldır ve diğer cihazların güvenilenler listesinden sil. Açık bir ekran bağlantısı varsa uygulamadan kes.
- Yönetim sayfası yalnızca `127.0.0.1` üzerinden açılır ve yaklaşık 99 bitlik rastgele bir parolayla korunur. Ayrıca güvenlik başlıkları ve DNS rebinding koruması vardır.

Bir güvenlik açığı bulursan lütfen herkese açık bir issue yerine depo sahibine özel olarak bildir (GitHub'da **Security > Report a vulnerability**).

## Bilinen sınırlar

- Yalnızca ana ekran paylaşılır. Ses ve dosya aktarımı yoktur. Panoda yalnızca düz metin paylaşılır.
- Aynı anda tek oturum açılabilir. Bağlantı tamamen koparsa yeniden bağlanmak gerekir.
- Windows'ta UAC pencereleri, kilit ekranı ve yönetici olarak çalışan uygulamalar kontrol edilemez.
- Tuşlar fiziksel konumlarına göre iletilir. İki cihazda aynı klavye düzenini kullan.
- Paketlerde Apple/Microsoft geliştirici sertifikası yoktur ve otomatik güncelleme yoktur. Yeni sürüm elle kurulur.
- Arayüz yalnızca Türkçedir.

## Lisans

[MIT](LICENSE)

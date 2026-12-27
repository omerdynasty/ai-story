# perspectives AI API — sertleştirilmiş Express sürümü

Bu klasör, `api.omerdynasty.org` üzerinde çalışan ayrı AI API deposuna aktarılmak üzere hazırlanmış sertleştirilmiş `index.js` örneğidir. Site derlemesine (`dist/`) ve FTP yüklemesine dahil edilmez.

## Uygulanan güvenlik ve sağlamlaştırma değişiklikleri

- **Origin ve CORS:** `origin` ortam değişkeni virgülle ayrılmış liste olarak okunur; `https://perspectives.com.tr` için `www` karşılığı da eklenir. `POST` istekleri izin verilen `Origin` başlığı olmadan reddedilir (403). İzin verilmeyen preflight istekleri de 403 döner.
- **İstek doğrulama:** Yalnızca `application/json` kabul edilir (415). JSON gövde sınırı 32 KB; fazlası 413 döner. Bozuk JSON 400 döner.
- **Hikâye girdisi:** `sentence` metin olmalı, kontrol karakterleri temizlenir, 1–1000 karakter aralığındadır.
- **Sohbet girdisi:** `messages` 1–12 mesaj; her mesaj `role: user|assistant`, `parts` düz metin, en fazla 2000 karakter; toplam en fazla 12000 karakter; son mesaj `user` olmalıdır.
- **Kötüye kullanım sınırları:** Mevcut IP başına 10 istek / 10 dakika hız sınırı korunur (`RATE_LIMIT_MAX`), buna ek olarak eşzamanlı AI isteği sınırı (`MAX_CONCURRENT_REQUESTS`, varsayılan 6) ve toplam süre aşımı (`AI_TIMEOUT_MS`, varsayılan 45 sn) vardır. Aşımda 503/504 ve `Retry-After` döner.
- **Gizlilik:** Kullanıcı istemleri ve model yanıtları artık loglanmaz; yalnızca karakter/mesaj sayısı, token sayısı ve anahtar indeksi loglanır. API anahtarları loglanmaz.
- **API anahtarı rotasyonu:** Her istek tüm anahtarları en fazla bir kez dener; toplam süre bütçesi dolunca durur. 401/403/408/429, kota/anahtar hataları ve 5xx hatalarında sonraki anahtara geçer; doğrulama hatalarında gereksiz rotasyon yapmaz.
- **Model güvenliği:** Okul ortamı için güvenlik filtreleri (`BLOCK_MEDIUM_AND_ABOVE`) ve varsayılan 2048 çıktı tokeni sınırı eklenir. Sistem talimatları korunur.
- **HTTP sağlığı:** `x-powered-by` kapatılır; API yanıtlarına `Cache-Control: no-store`, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy` eklenir. Bilinmeyen yollar JSON 404, beklenmeyen hatalar JSON 500 döner; yığın izi sızmaz.
- **Toparlanma:** `SIGTERM`/`SIGINT` sinyallerinde sunucu düzgün kapatılır.

> Not: CORS ve `Origin` kontrolü tarayıcı dışı istemcileri engellemez; asıl koruma hız sınırı, gövde doğrulaması ve eşzamanlılık sınırıdır. Gerekirse ileride imzalı oturum/Cloudflare Turnstile gibi bir katman eklenebilir.

## Ortam değişkenleri

Zorunlu:

- `origin` — izin verilen site origin'i; virgülle birden fazla değer yazılabilir. Örn. `https://perspectives.com.tr`
- `GEMINI_API_KEY` ve isteğe bağlı `GEMINI_API_KEY_BACKUP1..5`

İsteğe bağlı:

- `PORT` (varsayılan 3000)
- `TRUST_PROXY_HOPS` (varsayılan 1; Render gibi tek proxy arkasında 1 bırakın)
- `RATE_LIMIT_MAX` (varsayılan 10 / 10 dk)
- `MAX_CONCURRENT_REQUESTS` (varsayılan 6)
- `AI_TIMEOUT_MS` (varsayılan 45000)
- `MAX_OUTPUT_TOKENS` (varsayılan 2048, en fazla 8192)
- `GEMINI_MODEL` (varsayılan `gemini-flash-lite-latest`)

`.env` dosyasını repoya eklemeyin; Render ortam değişkenlerini kullanın. `.env.example` yalnızca örnek değerler içerir.

## Bu depoya aktarma

1. Ayrı AI API deposunda yalnızca `index.js` dosyasını bu sürümle değiştirin (mevcut `package.json` bağımlılıkları yeterlidir; yeni paket gerekmez).
2. `origin` değişkeninin canlı sitedeki alan adıyla aynı olduğundan emin olun.
3. Render/benzeri ortamda yeniden deploy edin.
4. Doğrulama:
   - `OPTIONS /ai-agent` + `Origin: https://perspectives.com.tr` → `204` ve `Access-Control-Allow-Origin` başlığı
   - `POST /ai-agent` + izinli origin + geçerli gövde → `200`
   - `POST` originsiz → `403`
   - boş/geçersiz gövde → `400`; aşırı büyük gövde → `413`
   - kısa sürede art arda istekler → `429`
   - canlı sitedeki AI araçlarında hikâye üretme ve sohbet akışı

## Yerel doğrulama

Bu sertleştirilmiş sürüm, gerçek Gemini çağrısı yapılmadan sahte SDK ile test edildi:

- CORS/preflight ve origin zorunluluğu
- JSON/şema/uzunluk/gövde boyutu sınırları
- Anahtar rotasyonu (429 → ikinci anahtar), 5xx eşlemesi
- Hız sınırı 429 yanıtı ve HEAD muafiyeti
- İstem/anahtar loglanmaması

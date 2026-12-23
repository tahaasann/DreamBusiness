# Google Play simülatörü

Yayında uygulaman ya da Play Console hesabın olmadan Google Play akışının tamamını
çalıştırır: anahtar yükleme, uygulama ekleme, yorum çekme, yanıt yayınlama, hata durumları.
Google'ın belgelerindeki kuralları uygular (7 gün, yalnız metinli ve üretim yorumları, 350
karakter, saatte 200 okuma, günde 2000 yanıt, imzalı JWT).

```bash
npx supabase start -x studio,imgproxy,storage-api,realtime,edge-runtime,logflare,vector,postgres-meta,supavisor
pnpm sim        # http://localhost:3100
npx supabase stop
```

1. `http://localhost:3100/login?mode=signup` → uydurma bir hesap aç (yalnız yerel veritabanında).
   Denemelerde kullanılan: `sim@example.test` / `simulator-only`.
2. Google Play'i bağla → `tools/play-simulator/.generated/service-account.json` dosyasını yükle.
3. Paket adı: `com.example.pocketgarden` (yorumlu) ya da `com.example.empty` (boş).

Çalışırken senaryo değiştirme:

```bash
curl -X POST localhost:4010/__sim/review -d '{"packageName":"com.example.pocketgarden","stars":1,"text":"Still broken"}'
curl -X POST localhost:4010/__sim/permission -d '{"packageName":"com.example.pocketgarden","canReply":false}'
curl -X POST localhost:4010/__sim/fault -d '{"status":429,"times":1}'
curl -X POST localhost:4010/__sim/key -d '{"revoked":true}'
curl localhost:4010/__sim/state
```

**Neyi kanıtlamaz:** Google'ın belgelerde yazmayan davranışlarını, yeni verilen iznin
24 saate varan gecikmesini ve birinin bu ürünü isteyip istemediğini.

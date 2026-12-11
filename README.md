# Uludağ Canlı Kameralar

[uludaginfo.com/tr/webcam](https://www.uludaginfo.com/tr/webcam) adresindeki **aktif** canlı Uludağ kameralarını otomatik olarak algılayan ve tümünü aynı anda oynatan çoklu kamera duvarı (multi-view) web uygulaması.

## Özellikler

- **Dinamik Grid Düzeni:**
  - `1–4` aktif kamera → **2×2**
  - `5–9` aktif kamera → **3×3**
  - `10+` aktif kamera → **4×4**
- **Aynı Anda Canlı Yayın:** Tüm aktif `.m3u8` (HLS) kameralar `hls.js` ile sessiz (`muted`) ve eşzamanlı olarak canlı oynatılır; kopmalarda otomatik yeniden bağlanır.
- **Çift Tıklama ile Tam Ekran:** Herhangi bir kameraya çift tıklayarak tek tuşla tam ekrana geçebilir, tekrar çift tıklayarak veya `ESC` ile ızgara görünümüne dönebilirsiniz.
- **Otomatik Durum Güncellemesi:** Sunucu kamera listesini 60 saniyelik önbellekle sunar, istemci ise her 5 dakikada bir aktif kameraları arka planda günceller.

## Kurulum ve Çalıştırma

```bash
npm install
npm start
```

Varsayılan olarak uygulama `http://127.0.0.1:3000` adresinde başlar (`PORT` ve `HOST` ortam değişkenleri ile değiştirilebilir).

## Testler

```bash
npm test
```

# Pardhan jaat — IPA Install Website

BetaDrop-style IPA install website ka standalone clone. Simple page hai:
IPA file upload karo, file ka apna naam dikhta hai, Direct Install link
aur QR code banta hai. Koi pehle se add ki hui app, koi App Store link,
koi Trust step, koi Apple ID field nahi hai.

Page iOS 12 Safari se iOS 27 tak chalne ke liye halki rakhi hai
(ES5 JavaScript, purana CSS, koi external CDN nahi, QR code bhi
`qr.js` mein khud banta hai).

## Kaise kaam karta hai (BetaDrop method)

1. IPA file server par upload hoti hai.
2. Server IPA aur uski `manifest.plist` ko public HTTPS address par deta hai.
3. Install link banta hai:
   `itms-services://?action=download-manifest&url=<https manifest url>`
4. iPhone Safari mein link khulta hai, iOS manifest padhta hai, phir
   manifest ke andar wale HTTPS link se IPA download karke install karta hai.

Isiliye **public HTTPS address zaroori hai**. Bina HTTPS ke Safari
"address is invalid" deta hai aur install nahi hota. Ye coding ki
nahi, Apple ke niyam ki baat hai.

## Files

- `index.html` — upload page (file choose karo ya public HTTPS IPA link paste karo)
- `qr.js` — chhota QR encoder, browser aur server dono mein chalta hai
- `server.js` — bina dependency wala Node server (upload, IPA, manifest, install page)
- `uploads/` — upload ki hui IPA files yahan save hoti hain

## Chalana (local test)

```bash
node server.js
# http://localhost:3000 kholo
```

Local HTTP par upload aur link banega, lekin iPhone par install nahi
hoga, kyunki install ke liye public HTTPS chahiye.

## Public HTTPS par deploy karna

Koi bhi ek tareeka chuno. Teeno mein ant mein website ko ek public
`https://` address milna chahiye.

### Option A: Render / Railway / Fly.io jaisi hosting

1. Is folder ko GitHub repo mein dalo.
2. Hosting par naya Web Service banao, start command: `node server.js`
3. Environment variable set karo:
   - `PUBLIC_BASE_URL=https://tumhari-site.onrender.com` (jo address hosting de)
4. Deploy karo. Hosting khud HTTPS deti hai.
5. Dhyaan rahe: free hosting par `uploads/` ki files restart par mit
   sakti hain. Pakke use ke liye persistent disk/volume lagao.

### Option B: Apna VPS (nginx + Let's Encrypt)

1. Server par Node lagao, ye folder copy karo.
2. Chalao: `PORT=3000 PUBLIC_BASE_URL=https://install.example.com node server.js`
   (pakke liye `pm2` ya systemd service use karo)
3. nginx reverse proxy lagao jo `https://install.example.com` ko
   `http://127.0.0.1:3000` par bheje. Upload size ke liye nginx mein
   `client_max_body_size 300m;` zaroor lagao.
4. Certbot se free HTTPS certificate lagao:
   `sudo certbot --nginx -d install.example.com`

### Option C: Server khud HTTPS chalaye

Agar certificate files hain to:

```bash
TLS_KEY=/path/key.pem TLS_CERT=/path/cert.pem \
PUBLIC_BASE_URL=https://install.example.com PORT=443 node server.js
```

## Environment variables

| Variable | Matlab |
|---|---|
| `PORT` | Server port (default 3000) |
| `PUBLIC_BASE_URL` | Public HTTPS address, jaise `https://install.example.com` |
| `MAX_UPLOAD_MB` | Upload size limit (default 300) |
| `TLS_KEY`, `TLS_CERT` | Dono set hon to server khud HTTPS chalata hai |

## Routes

- `GET /` — upload page
- `POST /upload` — IPA upload (raw body, headers: `X-File-Name`, `X-Title`, `X-Bundle-Id`, `X-Version`)
- `GET /files/<id>.ipa` — upload ki hui IPA
- `GET /m/<id>.plist` — us IPA ki manifest
- `GET /i/<id>` — install page (Direct Install button + QR)
- `GET /manifest.plist?ipa=<https url>&bundle=<id>&title=<naam>&version=<ver>` — bahar ke IPA link ki manifest
- `GET /api/<id>` — upload ki jaankari JSON mein

## Sach wali baatein (honest notes)

- **IPA signed honi chahiye.** Install tabhi hoga jab IPA us iPhone ke
  liye signed ho (sahi provisioning profile ke saath). Bina sign wali,
  expire hui, ya dusre phone ke liye signed file ko iOS rok dega.
  Ye website sign nahi karti, sirf install link banati hai, bilkul
  BetaDrop ki tarah.
- **App ka MinimumOSVersion hi tay karta hai** ki app kis iOS par
  chalegi. Link iOS 12 se iOS 27 tak khul sakta hai, lekin jo app
  iOS 15 se neeche ke liye bani hi nahi hai, wo iOS 12 wale phone par
  nahi chalegi.
- Bundle ID sahi dalo. Galat Bundle ID par iOS install rok sakta hai.
- Upload ki hui file public link se koi bhi download kar sakta hai
  jiske paas link ho. Private file yahan mat dalo.

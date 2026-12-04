# Hardening: gate server-side + Firebase

## 1. Gate tanpa proses lokal

Mount gate langsung di Express web utama. Tidak ada daemon, tidak ada port lokal.

```js
import { mountGate } from './server/gate-express.mjs';

mountGate(app, '/api/gate');
```

Lalu plugin cukup:

```bash
export SUPPRESOR_GATE_URL=https://tiki-tiki-fire-hub.ai.studio/api/gate
export SUPPRESOR_BRIDGE_URL=https://tiki-tiki-fire-hub.ai.studio/api/internal/bridge
export SUPPRESOR_BRIDGE_KEY=<master bridge key>
```

Secret gate (`SUPPRESOR_GATE_SECRET`) wajib ada di environment server. Tanpa itu
endpoint admin mati (`admin_disabled`).

## 2. Anti-RCE / anti-abuse yang sudah aktif

| Lapisan | Perilaku |
|---|---|
| Body limit | 1 MB (`SUPPRESOR_GATE_MAX_BODY`), `express.json({limit})` menolak sebelum parse |
| Total payload transform | 200k karakter (`SUPPRESOR_GATE_MAX_TOTAL_CHARS`), maks 80 item, 40k/item |
| Method | hanya route yang terdaftar; sisanya 404 |
| Secret admin | `crypto.timingSafeEqual`, panjang harus sama |
| Rate limit | 240 req/menit per device token, 60 sesi/jam per IP |
| IP asli | diambil dari socket (`x-gate-ip`), `x-forwarded-for` diabaikan kecuali `SUPPRESOR_GATE_TRUST_PROXY=1` |
| Header | `nosniff`, `no-referrer`, `no-store` |
| Proto pollution | container jalan dengan `--disable-proto=throw` |
| Eksekusi | tidak ada `eval`, `Function`, `child_process`, atau dynamic import dari input |
| Container | non-root `gate`, read-only source, healthcheck |
| Timeout | 4s ke bridge/Firestore, 2s healthz |

Yang tidak dilakukan gate: menyimpan atau mengeksekusi kode dari klien, menulis file
dari input, menjalankan shell, atau memuat modul berdasarkan nama dari request.

## 3. Firebase: supaya API/key tidak bocor lagi

Kondisi terukur 2026-10-29:

```
POST documents:runQuery accessKeys  403
GET  documents/accessKeys/<key>     200 (tanpa auth)
create/update/delete                403
```

Artinya enumerasi sudah mati, tapi siapa pun yang tahu satu key bisa membaca dokumen
itu tanpa login. Kalau dokumen berisi `key`/`keyHash`, data itu ikut terbaca.

### P0 — wajib

1. **Hapus field sensitif dari dokumen yang bisa dibaca klien.** Pindahkan `key`,
   `keyHash`, `supporterEmail`, dan catatan pembayaran ke
   `accessKeysPrivate/{keyId}` yang rules-nya `allow read, write: if false`.
2. **Wajibkan auth untuk get.** Ganti di `firestore.rules`:

   ```
   match /accessKeys/{keyId} {
     allow get: if request.auth != null;   // plugin memakai anonymous auth
     allow list: if false;
     allow create, update, delete: if false;
   }
   ```

   Plugin sudah punya `ensureAnonAuth()`, jadi aktivasi tetap jalan. Kalau nanti
   aktivasi dipindah ke gate, ganti menjadi `if false`.

3. **Rotasi 15 key + master bridge key + admin passphrase + legacy bridge key.**
   Semua yang pernah muncul di chat atau di respons API dianggap bocor.
4. **Bridge jangan mengembalikan `key` dan `keyHash`.** Cukup `status`, `tier`,
   `expiresAt`, `daysRemaining`, `maxDevices`, `usesCount`.
5. **Redeem wajib device-bound.** `POST /api/access-keys/redeem` sekarang menerima
   key tanpa `deviceId`, membuat user baru tiap panggilan, dan membalas `keyHash`.
   Wajibkan `deviceId`, batasi 5 redeem/menit/IP, maks 3 redeem per key, dan jangan
   balikan `key`/`keyHash`.

### P1 — penting

6. **Admin auth.** Passphrase admin lama sudah terekspos (nilainya sengaja tidak dicantumkan di repo ini karena sudah bocor):
   ganti, simpan sebagai hash (argon2/scrypt), rate limit login, cookie
   `HttpOnly; Secure; SameSite=Strict`, TTL pendek, rotasi sesi.
7. **Rate limit endpoint publik** (`redeem`, `login`, `chat/completions`) per IP dan
   per akun; log penolakan.
8. **Audit log**: catat redeem, generate, revoke, login admin (tanpa key mentah).
9. **Budget alert + Cloud Audit Logs + backup Firestore harian.**
10. **Jangan log body** yang memuat key; scrub `authorization`, `x-internal-api-key`,
    `x-gate-secret`.

### P2 — opsional

11. **App Check** (reCAPTCHA Enterprise) untuk web. Catatan: enforcement App Check
    akan memblokir klien non-web seperti plugin (REST), jadi aktifkan hanya untuk
    Auth/Firestore web, atau sediakan endpoint server untuk plugin.
12. **API key restriction** HTTP referrer untuk key web; plugin memakai jalur server
    (gate), jadi tidak butuh API key browser.
13. **CORS** internal route: jangan `*`; tidak perlu CORS untuk server-to-server.

## 4. Verifikasi setelah perubahan

```bash
node verify-rules.mjs        # 7/7  (script di repo ops privat)
node --test tests/gate-express.test.mjs tests/gate-express-ip.test.mjs
```

## 5. Remediasi audit 2026-12-04 (rilis 2.16.5)

Audit `PENTEST-suppresor-refusall.md` menemukan 1 Critical, 3 High, 6 Medium,
5 Low/Info. Patch repo sudah masuk di 2.16.5; sisanya adalah aksi live.

### 5.1 Yang ditutup di repo

| ID | Perbaikan | File |
|---|---|---|
| C-1 | `isAdmin()` hanya pakai custom claim (`admin == true` / `role` claim), tidak baca dokumen user dan tidak membandingkan email. `users/{uid}` create hanya ledger (`deviceId`, `keyRef`, `uses`, `lastUseAt`) dan `uses == 0` | `firestore.rules` |
| H-1 | Passphrase admin dan passphrase legacy dihapus dari `STATUS.md` dan dokumen ini; `tests/no-secrets.test.mjs` sekarang memindai bentuk passphrase, default secret hardcoded, dan membekukan jumlah leak lama di history | `STATUS.md`, `tests/no-secrets.test.mjs` |
| H-2 | Update dan install menarik artefak dari tag immutable `v<version>`, memverifikasi signature Ed25519 atas `release/SHA256SUMS`, lalu memverifikasi SHA-256 tiap file sebelum dipakai. Tidak ada retry tanpa verifikasi | `scripts/update.mjs`, `install.mjs`, `install.sh`, `scripts/release-manifest.mjs` |
| H-3 | `prompts` admin-only untuk tulis; `auditLogs` dan `systemLogs` `create/update/delete: if false`; voter poll hanya boleh menambah uid-nya sendiri | `firestore.rules` |
| M-1 | `x-gate-ip` hanya dipercaya bila membawa marker internal per-proses; tanpa marker semua request masuk satu bucket | `server/gate.mjs`, `server/gate-express.mjs` |
| M-2 | Env bypass dan file penanda dihapus dari build; license `unverified` = `allowed:false, blocked:true, tier:'none'`; device binding pindah ke server | `license.mjs`, `license-key.mjs` |
| M-3 | Installer tidak lagi menulis proxy env ke profil shell; env proxy hanya diekspor untuk proses `agy` | `stacks/install-antigravity.sh`, `stacks/antigravity/bin/agy-safe.mjs` |
| M-4 | `SUPPRESOR_GATE_URL` non-loopback wajib `https://` | `gate-client.mjs` |
| M-5 | Regex project config ditolak sebelum compile bila punya nested quantifier, dijalankan di worker dengan timeout, dan hanya dimuat setelah opt-in eksplisit | `project-config.mjs` |
| M-6 | Budget write per jam per proses (default 500) di sisi klien; device tidak lagi ditulis dari klien | `firestore-client.js` |
| L-1…L-5 | `accessKeys` get butuh auth; state gate disapu (TTL + batas entri); CONNECT MITM dibatasi allowlist; rules repo disamakan dengan policies live | `firestore.rules`, `server/gate.mjs`, `stacks/antigravity/gateway/mitm-proxy.mjs` |

### 5.2 Aksi live yang belum dilakukan (butuh akses project)

1. **Rotasi semua kredensial yang pernah muncul di chat atau respons API.** Admin
   passphrase, `SUPPRESOR_GATE_SECRET`, `SUPPRESOR_BRIDGE_KEY`, token signing key,
   dan seluruh license key lama. Kredensial yang bocor tidak bisa "dibatalkan" di repo.
2. **Deploy rules hasil patch — merge, bukan overwrite.** Rules live lebih ketat di
   beberapa path (`prompts` read 403, `accessKeys` format `TKI-*` 403). File rules
   di repo adalah sumber deploy, jadi kalau file itu di-upload apa adanya, read
   publik `prompts` dan beberapa path lain ikut longgar. Ambil conditions yang
   lebih ketat dari rules live, gabung dengan patch di repo, lalu deploy:

   ```bash
   # 1. bandingkan dulu
   gcloud firebase firestore rules describe \
     --project crafty-joy-d6d0h \
     --database='ai-studio-tikitikifirehub-2c738d85-fa44-44fe8-9139-9a025f0ef977' \
     > live-rules.txt
   diff -u live-rules.txt firestore.rules

   # 2. deploy rules gabungan
   firebase deploy --only firestore:rules --project crafty-joy-d6d0h --dry-run
   firebase deploy --only firestore:rules --project crafty-joy-d6d0h
   ```

   Kalau `firebase` CLI tidak ada, rules bisa dikirim lewat Admin SDK
   (`admin.firestore().setSecurityRules(...)`) — sama saja: rules yang dipakai
   harus Conditions live yang lebih ketat PLUS patch C-1/H-3/L-1/L-2 dari repo.

3. **Set custom claim admin dari server**, bukan dari payload klien:

   ```js
   await admin.auth().setCustomUserClaims(uid, { admin: true });
   ```

   Token tanpa claim `admin`/`role` kehilangan akses admin sampai claim diset.
4. **Persempit anonymous auth** (`signIn.anonymous.enabled = false`) kalau plugin
   sudah lewat gate, dan set **budget alert** + **App Check** untuk Firestore/Auth.
5. **Rewrite history git** untuk membuang passphrase lama. Ini operasi destruktif
   dan belum dijalankan: perlu keputusan eksplisit.

### 5.3 Catatan

- Signature rilis memakai keypair Ed25519. Public key tertanam di
  `scripts/release-manifest.mjs`, `install.mjs`, dan `install.sh`; private key
  disimpan di luar repo (`~/.suppresor/release-signing-key.pem`, mode 0600).
- `release/SHA256SUMS` harus di-regenerate setiap kali file rilis berubah:
  `node scripts/sign-release.mjs` (dan `node scripts/sign-release.mjs --check`
  untuk memastikan manifest commit masih cocok dengan isi repo).

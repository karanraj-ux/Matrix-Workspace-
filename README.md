# DriveShield

> **A zero-database, privacy-first handoff workspace powered by your own Google Drive.**  
> Blind Drop Links · Cross-Network Encrypted Clipboard · Large File Relay Across Your Devices

DriveShield turns your Google Drive into the storage and sync layer for three focused workflows — with **no database server**, **no third-party file custody**, and **zero file bytes passing through our backend**.

---

## Why DriveShield?

| Everyday Problem | How DriveShield Solves It |
| :--- | :--- |
| Collecting files from clients, students, or event guests without forcing them to log in | **Blind Drop Links** stream uploads straight into your Drive folder — senders cannot view, edit, or delete other files |
| Clipboard and LAN transfer apps stop working once you leave the same Wi-Fi | **Live Clipboard** and **My Devices Relay** sync over any internet connection and work asynchronously when the other device is offline |
| File-request SaaS portals charge monthly fees and store copies on their own servers | **Zero-database capability tokens** keep file storage, quotas, and revocation inside your own Google Drive |
| Apps that browse and display your full Drive history hurt privacy | **Aggregate storage meter only** — shows total `used / limit · free` right under the header with zero filenames or file history exposed |

---

## Core Features

### 1. Blind Drop Links (Anonymous Upload-Only Portals)
Create shareable links (`/?d=<token>`) mapped to any folder in your Google Drive. Senders never need to sign in, and uploaded files belong strictly to you.
- **Direct Browser → Drive streaming:** Resumable uploads use single-use, Origin-locked Drive sessions with a Web Worker and crash-safe IndexedDB resume journal.
- **Access controls & limits:** Exact expiry deadlines, optional `scrypt`-hashed passcodes, max file size, upload count limits, cumulative link quota, and blind duplicate detection.
- **Dual-layer file validation:** Preset or custom allowed extensions (e.g., `.pdf,.mp4,.zip`) enforced both client-side and server-side before issuing a Drive session, alongside executable MIME and magic-byte header blocking.
- **Organized intake:** Optional sender name prefix, automatic per-sender date subfolders, optional sender note saved alongside the file, auto-trash scheduling tags, and custom thank-you messages shown after upload or note completion.
- **Privacy-safe arrival alerts:** Optional in-tab toast notification and gentle Web Audio chime triggered strictly by aggregate upload count changes — never displaying filenames.
- **QR poster export:** One-click **Copy link** plus high-contrast **Download PNG** QR code generation inside the QR dialog.
- **Instant revocation:** Revoking a link increments its epoch inside your hidden Drive `appDataFolder`, immediately invalidating previously shared URLs.

### 2. Live Clipboard (Anywhere, Conflict-Free)
Sync live text, clipboard images, pinned snippets, and history across laptops and phones on any network.
- **Hybrid Logical Clock (HLC) sync:** Lock-free CRDT-style merging across per-device JSON registers in Google Drive's hidden `appDataFolder` — no overwrites when two devices edit offline.
- **Monthly archive shards:** Keeps hot history fast while archiving older entries cleanly inside `appDataFolder`.
- **Silent background sync:** Background presence heartbeats and empty change polls run quietly without flashing spinners; the sync indicator spins only on initial connect, manual **Sync now**, or your own edits.
- **Optional zero-knowledge E2EE:** Lock clipboard text in the browser with a passphrase using WebCrypto **AES-256-GCM** (`dse1:` envelope). Your passphrase stays strictly in memory and is never sent to Drive or the server.

### 3. My Devices File Relay
Send large files long-distance between your own phone and laptop using Google Drive Inbox as an offline relay.
- **Burn-after-download limits:** Automatically clean up after **1, 3, or 5 downloads**.
- **Auto-trash schedule:** Tag relayed files to expire in **24h, 7d, or 30d**.
- **Invisible WebRTC P2P fast path:** Attempts direct peer-to-peer delivery when both devices are online and falls back seamlessly to Drive when needed.

### 4. Compact Private Storage Meter & PWA Support
- **Header storage strip:** Fetches only Google Drive's aggregate `storageQuota` (`used / limit · free`) with amber warning at ≥85% and red alert at ≥95%.
- **Installable PWA with OS Share Target:** Share text, images, or files straight from the Android/OS share sheet into Live Clipboard or My Devices.

---

## How It Works (Zero-Database Architecture)

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                             Browser / PWA                               │
│  ┌──────────────┐   ┌─────────────────────────┐   ┌──────────────────┐  │
│  │ Live         │   │ Blind Drop Links        │   │ My Devices Relay │  │
│  │ Clipboard    │   │ + QR PNG + Count Alerts │   │ + Direct WebRTC  │  │
│  └──────┬───────┘   └────────────┬────────────┘   └────────┬─────────┘  │
└─────────┼────────────────────────┼─────────────────────────┼────────────┘
          │                        │                         │
          │                        ▼                         │
          │          Stateless Serverless Broker             │
          │          (/api/auth/* · /api/drop/*)             │
          │          • AES-256-GCM capability sealing        │
          │          • Passcode / PoW / extension checks     │
          │          • Issues Origin-locked upload URI       │
          │          • Zero database · Zero file bytes       │
          │                        │                         │
          ▼                        ▼                         ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                       Your Own Google Drive API                         │
│     • appDataFolder (HLC sync registers, shards, revocation epochs)     │
│     • Target folders (direct resumable uploads, auto-subfolders)        │
└─────────────────────────────────────────────────────────────────────────┘
```

### Serverless Endpoints (`/api`)
- `POST /api/auth/exchange` — Exchanges a Google OAuth authorization code for tokens (optional always-on offline refresh mode).
- `POST /api/auth/refresh` — Silently refreshes expired access tokens server-side so `GOOGLE_CLIENT_SECRET` never reaches the browser.
- `POST /api/drop/create` — Verifies folder access and seals link rules, expiry, allowed extensions, thank-you text, and owner credentials inside an AES-256-GCM capability token.
- `POST /api/drop/meta` — Returns public-safe metadata (label, limits, allowed types, thank-you message, Proof-of-Work challenge) without exposing folder IDs or credentials.
- `POST /api/drop/session` — Enforces rate limits, passcode, Proof-of-Work, extension allowlist, executable header/MIME blocks, quotas, revocation epoch, and duplicate checks before returning a single-use Drive resumable upload URI.
- `POST /api/drop/note` — Saves sender text notes directly into the link's Drive folder or sender subfolder.

---

## Security & Privacy Highlights
- **Scoped Google access:** Uses only `drive.file` and `drive.appdata` (plus `email profile openid`).
- **No database or file custody:** File bytes stream directly from sender browsers to Google Drive.
- **Tamper-proof links:** Capabilities are authenticated with AES-256-GCM using a server-only `DROP_MASTER_KEY`.
- **In-memory secrets:** Optional clipboard encryption passphrases stay only in React memory.
- **Zero Drive history UI:** Neither the storage meter nor upload arrival alerts fetch or display Drive filenames.

---

## Local Development

### Requirements
- Node.js 18+
- A Google Cloud OAuth 2.0 Client ID configured with `drive.file` and `drive.appdata`

### Setup
1. **Install dependencies:**
   ```bash
   npm install
   ```
2. **Configure environment variables:**
   Copy `.env.example` to `.env` and fill in your values:
   - `DROP_MASTER_KEY` — 32+ random bytes (server-only) used to seal/verify Drop Link capability tokens.
   - `GOOGLE_CLIENT_ID` & `GOOGLE_CLIENT_SECRET` — optional, server-only, required for 24/7 offline refresh tokens on Drop Links.
   - `GEMINI_API_KEY` — optional if using server-side Gemini capabilities.
3. **Run the development server:**
   ```bash
   npm run dev
   ```
   Open `http://localhost:3000`.
4. **Type-check & build:**
   ```bash
   npm run lint
   npm run build
   ```

---

## Deployment
Deploy directly to **Vercel** (free tier works out of the box with the included `vercel.json` and `/api/*` serverless functions). Add `DROP_MASTER_KEY`, `GOOGLE_CLIENT_ID`, and `GOOGLE_CLIENT_SECRET` in your Vercel Project Environment Variables and redeploy whenever you update server routes in `api/` or `lib/`.

---

## Tech Stack
- **Frontend:** React 19, TypeScript, Tailwind CSS v4, Vite, Lucide icons, `qrcode`
- **Backend (Stateless):** Node.js serverless functions (`/api/*`), Express (`server.ts` for local dev), `node:crypto` (AES-256-GCM, `scrypt`, HMAC-SHA256)
- **Sync & Storage:** Google Drive REST API v3 (`appDataFolder` + `drive.file`), Hybrid Logical Clocks (HLC), IndexedDB (`idb-keyval`)
- **Transfers & Crypto:** Web Crypto API, Web Workers, WebRTC `RTCDataChannel`, Service Worker PWA Share Target

---

## Roadmap
- Lightweight native **Tauri (Rust)** desktop builds for Windows & macOS (~2–3 MB) with global hotkey handoff.
- **Shared Team Spaces** (multi-account encrypted Drive folder + WebRTC peer sync) for hackathon teams and ongoing collaborators.

---

## License
Licensed under the [MIT License](LICENSE).

# Maridew Sync Worker

Zero-knowledge cloud sync backend for the Maridew Finance web edition,
running on Cloudflare Workers (free tier) + Workers KV.

## Why zero-knowledge

The browser derives two keys from the user's password (PBKDF2-SHA256, 150k
rounds):

- `authKey` (hex) — sent to the server as the login proof
- `encKey` (AES-256) — **never leaves the browser**; all data is AES-GCM
  encrypted with it before upload

The server stores only: `SHA-256(serverSalt | authKey)` plus the ciphertext
blob. A database leak reveals nothing usable: no passwords, no plaintext
data, and even the stored hash cannot be replayed (the server re-hashes it).

## Endpoints

| Route | Auth | Purpose |
|---|---|---|
| `GET /health` | — | liveness |
| `POST /signup` `{username, authHash}` | — | create account, returns bearer token |
| `POST /signin` `{username, authHash}` | — | verify, returns token + latest blob |
| `GET /data` | Bearer | fetch encrypted blob |
| `PUT /data` `{blob}` | Bearer | store encrypted blob (4 MB cap); also writes the tiny `meta:<user>` change stamp |
| `GET /data/meta` | Bearer | cheap change check: `{ ok, updatedAt, bytes }`, no blob |
| `GET /data/wait?since=<iso>&timeout=<s>` | Bearer | long-poll: answers `{ ok, changed, updatedAt }` as soon as another device pushes, or when the timeout lapses (1-25 s, default 20) |
| `POST /password` `{newAuthHash}` | Bearer | change auth hash (bumps token version, revoking all existing tokens) |
| `GET /auth/google/config` | — | `{ ok, enabled }` — is Google sign-in configured? |
| `GET /auth/google/start?redirect=&state=` | — | start Google sign-in (302 to Google) |
| `GET /auth/google/callback` | Google | Google returns here; verifies the account, creates it if new, 302 back to the app with a one-time `google_code` |
| `POST /auth/google/exchange` `{code}` | — | exchange the one-time code for `{ ok, token, username, email, googleSub, created }` |
| `GET /mpesa/config` | Bearer | M-Pesa feature status: `{ ok, configured, env, shortcode }` |
| `POST /mpesa/stkpush` `{phone, amount, description?, reference?}` | Bearer | initiate an M-Pesa STK Push; returns `{ checkoutRequestId, customerMessage }` |
| `GET /mpesa/status?id=<CheckoutRequestID>` | Bearer | poll a payment: `{ ok, status: pending\|success\|failed, receipt?, resultDesc, ... }` |
| `POST /mpesa/callback?key=<secret>` | key param | webhook Daraja calls with the payment result (always answers 200) |

Failed sign-ins are rate-limited per username and per IP (10 failures per
15 minutes → HTTP 429). Sign-in failures return one uniform error — the
server never reveals whether an account exists.

## Change notification (no polling)

`PUT /data` also writes a `meta:<user>` key holding just `{ updatedAt, bytes }`,
so a client never has to download the (up to 4 MB) blob to find out whether
anything changed. `GET /data/wait?since=<updatedAt>&timeout=<s>` holds the
request open until that stamp differs from the caller's — i.e. some other
device pushed — or the timeout lapses, and the client re-opens it immediately
afterwards. The desktop app and the Android service each keep one of these
open, so a change on one device reaches the others in about two seconds
(one KV read every 2 s per waiting client) instead of waiting out a polling
interval. `/data/meta` serves the same stamp for a one-shot check — the
desktop app peeks at it immediately after each upload (**pull-on-save**), so a
reply that crossed its own push is pulled and merged inside that same save
round trip rather than after the next waiter wake-up. The peek costs one tiny
KV read per real upload and is skipped entirely by clients that never upload.
The wake reply itself carries the current stamp, so a client can also tell its
own push apart from a foreign one and re-arm without downloading the blob at
all — the desktop's self-wake now costs zero extra requests.

Records written before the sidecar existed are backfilled from `data:<user>`
on first read, so nothing needs migrating. Note KV is eventually consistent
across Cloudflare locations: a waiter normally learns of a push within a couple
of seconds, and at worst within the usual KV propagation window. Clients that
meet a server without the endpoints (HTTP 404) fall back to plain polling.

## Google sign-in ("Continue with Google")

The worker can broker Google OAuth so the web edition, the Android app and
the desktop app all offer **Continue with Google** when creating an account.
The provider flow lives here; the apps never embed a Google script or webview.

One OAuth client of type **Web application** is shared by every edition.
Get it from the [Google Cloud console](https://console.cloud.google.com/apis/credentials)
(enable the *Google Identity* / OAuth consent screen with the `email` and
`profile` scopes):

1. Authorized redirect URI: `https://maridew-sync.maridew.workers.dev/auth/google/callback`
2. Store the client id/secret on the worker (never commit them):

```bash
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
```

Optional: `GOOGLE_ALLOWED_REDIRECTS` adds comma-separated return-URL prefixes
(the built-in allow-list already covers the GitHub Pages edition, the Android
app origin/deep link and loopback addresses).

How it works:

- The app opens `/auth/google/start?redirect=...&state=...`. Only allow-listed
  return addresses are accepted; the state is signed and expires in 15 min.
- Google returns to `/auth/google/callback`. The worker exchanges the code
  for the ID token, checks issuer, audience, expiry and a verified email, then
  creates the account on first use (username = lower-cased Google email) or
  signs in to the existing one. A password account with the same email is
  never taken over.
- The app receives a one-time `google_code` in the redirect and exchanges it
  at `/auth/google/exchange` for the normal bearer token. Accounts created
  with Google have no password; `/password` refuses them.
- Data keys: the apps derive the AES-256 sync key from the Google account id
  (PBKDF2-SHA256, 150k rounds, salt `enc|<username>`) instead of a password,
  so the same Google account decrypts its data on every device. Password
  accounts keep their password-derived zero-knowledge key. Because the
  Google account id is known to this server, Google accounts do not carry the
  same "server can never guess the key" property as password accounts.

If the secrets are unset, `/auth/google/config` reports `enabled: false` and
the apps hide the Google button.

## M-Pesa (Daraja API)

The worker is also a **server-side proxy for Safaricom's Daraja API**, so the
consumer key/secret and the STK passkey never ship inside the app or touch a
browser. The dashboard's **M-Pesa** tab sends payment requests here; the worker
performs the OAuth + STK Push calls, receives Daraja's webhook, and hands the
result back to the client (which then records the transaction locally).

Secrets are worker-level, configured with wrangler (never commit them):

```bash
npx wrangler secret put MPESA_CONSUMER_KEY
npx wrangler secret put MPESA_CONSUMER_SECRET
npx wrangler secret put MPESA_PASSKEY          # Lipa na M-Pesa Online passkey
npx wrangler secret put MPESA_SHORTCODE        # paybill/till shortcode
npx wrangler secret put MPESA_ENV              # "sandbox" or "production"
# optional:
npx wrangler secret put MPESA_CALLBACK_SECRET  # auto-generated into KV if omitted
npx wrangler secret put MPESA_CALLBACK_BASE    # defaults to this worker's origin
```

Notes:

- Get credentials from the [Safaricom Daraja portal](https://developer.safaricom.co.ke)
  (an app with *Lipa na M-Pesa Online* enabled). Sandbox shortcode `174379`
  with the sandbox test credentials works for development.
- Daraja must be able to reach the callback URL; `*.workers.dev` origins are
  public HTTPS, so the default callback (`<worker-origin>/mpesa/callback?key=…`)
  works out of the box. The key is an unguessable secret (env override or
  auto-generated into KV on first use) because Daraja does not sign callbacks.
- While a payment is pending, `/mpesa/status` also performs an active STK
  query against Daraja as a fallback in case the webhook is delayed.
- STK pushes are rate-limited per user (6 per 15 minutes); each request pings
  a real phone. Amounts are whole KES, 1–1,000,000.
- If the secrets are unset, the M-Pesa endpoints return a clean
  `configured: false` / error response and the dashboard shows the feature as
  disabled — nothing else in the app is affected.

## Deploy

```bash
cd sync-worker
npx wrangler kv namespace create SYNC_KV   # copy the id into wrangler.toml
npx wrangler deploy
```

## Client wiring

`wwwroot/web-bridge.js` reads the sync URL from `SYNC_SERVER` (top of file).
Empty = local-only accounts (IndexedDB). Set = cloud accounts with local
cache; data pushes are debounced after each save, pulls happen at sign-in.

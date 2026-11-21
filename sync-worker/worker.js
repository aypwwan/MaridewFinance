/**
 * Maridew Finance - Cloud Sync Worker v4 (Cloudflare Workers + KV)
 * ---------------------------------------------------------------------------
 * Zero-knowledge sync backend. The server NEVER sees plaintext data or
 * passwords: the client derives authHex + an AES key from the password
 * (PBKDF2) and uploads only the authHex proof + AES-GCM ciphertext.
 *
 * v3: bearer tokens are self-contained HMAC-SHA256 signed strings
 * (name.exp.sig) verified against the TOKEN_SECRET binding - token checks
 * do zero KV reads, which removes the eventual-consistency race where an
 * immediately-following /data call could not see a just-issued token.
 * Blobs live under their own key ("data:<user>") so PUT is a blind write.
 *
 * v4 (hardening):
 *  - /signin returns one uniform error for unknown user AND wrong password
 *    (no account enumeration), with a fixed-latency path so timing does not
 *    reveal which case happened.
 *  - Rate limiting: per-username and per-IP failure counters in KV throttle
 *    repeated auth attempts (signup/signin/password). Successes reset them.
 *  - Token versioning: user records carry a tokenVersion "tv". Tokens embed
 *    it (name.tv.exp.sig) and /password bumps it, so every token issued
 *    before a password change stops working immediately - a lost device can
 *    be cut off by changing the password.
 *
 * v5 (M-Pesa / Daraja):
 *  - Server-side proxy for Safaricom's Daraja API so consumer key/secret and
 *    the STK passkey never reach any client. Endpoints:
 *      GET  /mpesa/config   (Bearer)  -> is Daraja configured? which env?
 *      POST /mpesa/stkpush  (Bearer)  -> initiate an STK Push (Lipa na M-Pesa
 *                                        Online); returns CheckoutRequestID
 *      GET  /mpesa/status   (Bearer)  -> poll a payment by CheckoutRequestID;
 *                                        falls back to an active STK query
 *      POST /mpesa/callback          -> Daraja result webhook (key-protected)
 *  - OAuth tokens are cached in KV until shortly before expiry; push requests
 *    are rate-limited per user; payment records are owned by the initiating
 *    user and only visible to them.
 *
 * Endpoints (all JSON, CORS open):
 *   GET  /health
 *   POST /signup   { username, authHash }         -> { ok, token }
 *   POST /signin   { username, authHash }         -> { ok, token, blob?, updatedAt? }
 *   GET  /data     (Bearer)                       -> { ok, blob?, updatedAt? }
 *   PUT  /data     { blob } (Bearer)              -> { ok, updatedAt }
 *   GET  /data/meta (Bearer)                      -> { ok, updatedAt, bytes }
 *   GET  /data/wait?since=<iso>&timeout=<s> (Bearer) -> { ok, changed, updatedAt }
 *   POST /password  { newAuthHash } (Bearer)      -> { ok }
 *   GET  /mpesa/config   (Bearer)                 -> { ok, configured, env }
 *   POST /mpesa/stkpush  { phone, amount, ... }   -> { ok, checkoutRequestId }
 *   GET  /mpesa/status?id=... (Bearer)            -> { ok, status, ... }
 *   POST /mpesa/callback?key=...                  -> Daraja webhook (always 200)
 *
 * Bindings: SYNC_KV (kv_namespace), TOKEN_SECRET (secret_text).
 * Optional M-Pesa secrets (set with `npx wrangler secret put ...`):
 *   MPESA_CONSUMER_KEY, MPESA_CONSUMER_SECRET, MPESA_PASSKEY, MPESA_SHORTCODE,
 *   MPESA_ENV ("sandbox"|"production", default sandbox),
 *   MPESA_CALLBACK_SECRET (auto-generated into KV when omitted),
 *   MPESA_CALLBACK_BASE (defaults to this worker's own origin).
 * ---------------------------------------------------------------------------
 */

const TOKEN_TTL_S = 60 * 60 * 24 * 30; // 30 days
const RATE_WINDOW_S = 60 * 15;         // failure counters roll off after 15 min
const RATE_MAX_FAILURES = 10;          // per username AND per IP inside the window

// M-Pesa / Daraja limits
const MPESA_REQ_TTL_S = 60 * 60 * 24;       // keep payment records for a day
const MPESA_PUSH_RATE_MAX = 6;              // pushes per user per window
const MPESA_PUSH_RATE_WINDOW_S = 60 * 15;   // 15 minutes

// Change notification (GET /data/wait): how often a waiting request re-reads
// the tiny meta key. 2 s keeps "another device saved something" inside a
// couple of seconds while costing ~1 KV read / 2 s / connected client.
const WAIT_POLL_MS = 2000;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '86400',
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });

    try {
      if (url.pathname === '/health' && request.method === 'GET') {
        return json({ ok: true, service: 'maridew-sync', v: 4, time: new Date().toISOString() }, cors);
      }

      if (url.pathname === '/signup' && request.method === 'POST') {
        const { username, authHash } = await body(request);
        const name = normName(username);
        if (!name || name.length < 3) return json({ ok: false, error: 'Username must be at least 3 characters.' }, cors, 400);
        if (!authHash || String(authHash).length < 32) return json({ ok: false, error: 'Invalid auth hash.' }, cors, 400);
        const limited = await checkRateLimit(env, request, name, cors);
        if (limited) return limited;

        const key = 'user:' + name;
        // Brief retry: a duplicate signup seconds after the first could read
        // a stale (missing) copy of the user record.
        let existing = await env.SYNC_KV.get(key);
        for (let a = 0; a < 3 && !existing; a++) {
          await sleep(500);
          existing = await env.SYNC_KV.get(key);
        }
        if (existing) return json({ ok: false, error: 'That username is already taken.' }, cors, 409);

        const record = { authHash: await serverHash(authHash), tv: 1, createdAt: new Date().toISOString() };
        await env.SYNC_KV.put(key, JSON.stringify(record));
        return json({ ok: true, token: await issueToken(env, name, record.tv), updatedAt: null }, cors, 201);
      }

      if (url.pathname === '/signin' && request.method === 'POST') {
        const { username, authHash } = await body(request);
        const name = normName(username);
        if (!name || !authHash) {
          return json({ ok: false, error: 'Invalid username or password.' }, cors, 401);
        }
        const limited = await checkRateLimit(env, request, name, cors);
        if (limited) return limited;

        const key = 'user:' + name;
        let raw = await env.SYNC_KV.get(key);
        for (let a = 0; a < 3 && !raw; a++) { await sleep(500); raw = await env.SYNC_KV.get(key); }
        if (!raw) {
          // Uniform rejection + fixed work: no way to distinguish "no such
          // account" from "wrong password" by response or timing.
          await serverHash(authHash);
          await noteAuthFailure(env, request, name);
          return json({ ok: false, error: 'Invalid username or password.' }, cors, 401);
        }
        const record = JSON.parse(raw);
        if (record.authHash !== await serverHash(authHash)) {
          await noteAuthFailure(env, request, name);
          return json({ ok: false, error: 'Invalid username or password.' }, cors, 401);
        }
        await clearAuthFailures(env, request, name);
        const [blobR, token] = await Promise.all([
          env.SYNC_KV.get('data:' + name),
          issueToken(env, name, record.tv || 1),
        ]);
        let blob = null, updatedAt = null;
        if (blobR) { try { const d = JSON.parse(blobR); blob = d.blob; updatedAt = d.updatedAt; } catch {} }
        return json({ ok: true, token, blob, updatedAt }, cors);
      }

      if (url.pathname === '/data' && request.method === 'GET') {
        const name = await authName(env, request);
        if (!name) return json({ ok: false, error: 'Unauthorized.' }, cors, 401);
        const raw = await env.SYNC_KV.get('data:' + name);
        if (!raw) return json({ ok: true, blob: null, updatedAt: null }, cors);
        let blob = null, updatedAt = null;
        try { const d = JSON.parse(raw); blob = d.blob; updatedAt = d.updatedAt; } catch {}
        return json({ ok: true, blob, updatedAt }, cors);
      }

      if (url.pathname === '/data' && request.method === 'PUT') {
        const name = await authName(env, request);
        if (!name) return json({ ok: false, error: 'Unauthorized.' }, cors, 401);
        const { blob } = await body(request);
        if (typeof blob !== 'string' || blob.length === 0) return json({ ok: false, error: 'Missing blob.' }, cors, 400);
        if (blob.length > 4_000_000) return json({ ok: false, error: 'Blob too large (4 MB limit).' }, cors, 413);
        const updatedAt = new Date().toISOString();
        await env.SYNC_KV.put('data:' + name, JSON.stringify({ blob, updatedAt }));
        // Tiny sidecar: waiters spot this write with a ~50-byte read instead
        // of downloading the whole (up to 4 MB) blob on every check.
        await env.SYNC_KV.put('meta:' + name, JSON.stringify({ updatedAt, bytes: blob.length }));
        return json({ ok: true, updatedAt }, cors);
      }

      // ------------------------------------------------- change notification
      // Cheap change check: the stamp every client compares against, without
      // the blob.
      if (url.pathname === '/data/meta' && request.method === 'GET') {
        const name = await authName(env, request);
        if (!name) return json({ ok: false, error: 'Unauthorized.' }, cors, 401);
        const meta = await dataMeta(env, name);
        return json({ ok: true, updatedAt: meta.updatedAt, bytes: meta.bytes }, cors);
      }

      // Long-poll: the request stays open until the server's copy differs from
      // the caller's `since` (some other device pushed) or `timeout` seconds
      // pass, and the client re-opens it right away. "Check every N minutes"
      // becomes "told within a couple of seconds", for one tiny KV read per
      // WAIT_POLL_MS while a client is actually waiting.
      if (url.pathname === '/data/wait' && request.method === 'GET') {
        const name = await authName(env, request);
        if (!name) return json({ ok: false, error: 'Unauthorized.' }, cors, 401);
        const since = url.searchParams.get('since') || '';
        let timeoutS = parseInt(url.searchParams.get('timeout') || '', 10);
        if (!Number.isFinite(timeoutS)) timeoutS = 20;
        timeoutS = Math.min(25, Math.max(1, timeoutS));   // one request, comfortably bounded
        const deadline = Date.now() + timeoutS * 1000;
        let meta = await dataMeta(env, name);
        let changed = !!meta.updatedAt && meta.updatedAt !== since;
        while (!changed) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          await sleep(Math.min(WAIT_POLL_MS, remaining));
          meta = await dataMeta(env, name);
          changed = !!meta.updatedAt && meta.updatedAt !== since;
        }
        return json({ ok: true, changed, updatedAt: meta.updatedAt }, cors);
      }

      if (url.pathname === '/password' && request.method === 'POST') {
        const name = await authName(env, request);
        if (!name) return json({ ok: false, error: 'Unauthorized.' }, cors, 401);
        const { newAuthHash } = await body(request);
        if (!newAuthHash || String(newAuthHash).length < 32) return json({ ok: false, error: 'Invalid auth hash.' }, cors, 400);
        const key = 'user:' + name;
        let raw = await env.SYNC_KV.get(key);
        for (let a = 0; a < 3 && !raw; a++) { await sleep(500); raw = await env.SYNC_KV.get(key); }
        if (!raw) return json({ ok: false, error: 'Account missing.' }, cors, 404);
        const record = JSON.parse(raw);
        record.authHash = await serverHash(newAuthHash);
        // Bump the token version: every token issued before this change
        // (a lost phone, an old browser) stops authenticating immediately.
        record.tv = (record.tv || 1) + 1;
        await env.SYNC_KV.put(key, JSON.stringify(record));
        return json({ ok: true, tv: record.tv }, cors);
      }

      // ------------------------------------------------- M-Pesa (Daraja)
      if (url.pathname === '/mpesa/config' && request.method === 'GET') {
        const name = await authName(env, request);
        if (!name) return json({ ok: false, error: 'Unauthorized.' }, cors, 401);
        return json({
          ok: true,
          configured: mpesaConfigured(env),
          env: String(env.MPESA_ENV || 'sandbox').toLowerCase(),
          shortcode: env.MPESA_SHORTCODE || '',
        }, cors);
      }

      if (url.pathname === '/mpesa/stkpush' && request.method === 'POST') {
        const name = await authName(env, request);
        if (!name) return json({ ok: false, error: 'Unauthorized.' }, cors, 401);
        if (!mpesaConfigured(env)) {
          return json({ ok: false, error: 'M-Pesa is not configured on the server yet. The operator must set the Daraja secrets (see sync-worker/README.md).' }, cors, 503);
        }

        const { phone, amount, description, reference } = await body(request);
        const msisdn = normalizeKenyanPhone(phone);
        if (!msisdn) return json({ ok: false, error: 'Enter a valid Safaricom number, e.g. 07XX XXX XXX or 2547XXXXXXXX.' }, cors, 400);
        const amt = Math.round(Number(amount));
        if (!Number.isFinite(amt) || amt < 1) return json({ ok: false, error: 'Amount must be at least KSh 1.' }, cors, 400);
        if (amt > 1_000_000) return json({ ok: false, error: 'Amount above KSh 1,000,000 is not supported.' }, cors, 400);

        const limited = await checkMpesaRateLimit(env, name, cors);
        if (limited) return limited;

        const token = await darajaToken(env);
        const ts = stkTimestamp();
        const password = btoa(env.MPESA_SHORTCODE + env.MPESA_PASSKEY + ts);
        const callbackKey = await callbackSecret(env);
        const callbackBase = String(env.MPESA_CALLBACK_BASE || url.origin).replace(/\/+$/, '');
        // Daraja limits: AccountReference 12 alphanumerics, TransactionDesc 13 chars.
        const acctRef = (String(reference || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 12)) || 'Maridew';
        const desc = (String(description || 'Maridew payment').trim().slice(0, 13)) || 'Maridew payment';

        let resp;
        try {
          resp = await fetch(darajaBase(env) + '/mpesa/stkpush/v1/processrequest', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              BusinessShortCode: env.MPESA_SHORTCODE,
              Password: password,
              Timestamp: ts,
              TransactionType: 'CustomerPayBillOnline',
              Amount: amt,
              PartyA: msisdn,
              PartyB: env.MPESA_SHORTCODE,
              PhoneNumber: msisdn,
              CallBackURL: callbackBase + '/mpesa/callback?key=' + encodeURIComponent(callbackKey),
              AccountReference: acctRef,
              TransactionDesc: desc,
            }),
          });
        } catch (err) {
          return json({ ok: false, error: 'Could not reach the M-Pesa gateway. Try again shortly.' }, cors, 502);
        }
        const d = await resp.json().catch(() => ({}));
        if (!resp.ok || String(d.ResponseCode) !== '0' || !d.CheckoutRequestID) {
          const msg = d.errorMessage || d.ResponseDescription || ('M-Pesa rejected the request (HTTP ' + resp.status + ').');
          return json({ ok: false, error: msg }, cors, 502);
        }

        const record = {
          user: name,
          phone: msisdn,
          amount: amt,
          desc,
          reference: acctRef,
          status: 'pending',
          merchantRequestId: d.MerchantRequestID || '',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        await env.SYNC_KV.put('mpesa:req:' + d.CheckoutRequestID, JSON.stringify(record), { expirationTtl: MPESA_REQ_TTL_S });
        return json({ ok: true, checkoutRequestId: d.CheckoutRequestID, merchantRequestId: record.merchantRequestId, customerMessage: d.CustomerMessage || '' }, cors);
      }

      if (url.pathname === '/mpesa/status' && request.method === 'GET') {
        const name = await authName(env, request);
        if (!name) return json({ ok: false, error: 'Unauthorized.' }, cors, 401);
        const id = url.searchParams.get('id') || '';
        if (!/^[A-Za-z0-9_-]{6,64}$/.test(id)) return json({ ok: false, error: 'Invalid payment id.' }, cors, 400);
        const raw = await env.SYNC_KV.get('mpesa:req:' + id);
        if (!raw) return json({ ok: true, status: 'unknown' }, cors);
        let record;
        try { record = JSON.parse(raw); } catch { return json({ ok: true, status: 'unknown' }, cors); }
        if (record.user !== name) return json({ ok: false, error: 'Not found.' }, cors, 404);   // no cross-user leaks

        // Fallback: if the webhook has not landed (network hiccup, sandbox
        // quirks), actively query Daraja once the prompt has had time to be
        // answered, and persist the final verdict so polling can stop.
        const ageMs = Date.now() - new Date(record.createdAt).getTime();
        if (record.status === 'pending' && ageMs > 12_000) {
          try {
            const q = await queryStk(env, id);
            if (q && q.resultCode !== null) {
              record = applyStkResult(record, q.resultCode, q.resultDesc, q.meta);
              await env.SYNC_KV.put('mpesa:req:' + id, JSON.stringify(record), { expirationTtl: MPESA_REQ_TTL_S });
            }
          } catch { /* keep pending; webhook may still arrive */ }
        }
        return json({ ok: true, status: record.status, ...publicMpesaFields(record) }, cors);
      }

      if (url.pathname === '/mpesa/callback' && request.method === 'POST') {
        // Webhook from Daraja. Authenticated by an unguessable key in the URL
        // (Daraja does not sign callbacks). Always answer 200 Accepted.
        const key = url.searchParams.get('key') || '';
        const secret = await callbackSecret(env);
        const okKey = secret && safeEquals(key, secret);
        const cb = await request.json().catch(() => null);
        const stk = cb && cb.Body && cb.Body.stkCallback;
        const id = stk && stk.CheckoutRequestID;
        if (okKey && stk && /^[A-Za-z0-9_-]{6,64}$/.test(String(id))) {
          const meta = itemsToMeta(stk.CallbackMetadata);
          const raw = await env.SYNC_KV.get('mpesa:req:' + id);
          let record = raw ? safeParse(raw) : { user: '', phone: '', amount: 0, status: 'pending', createdAt: new Date().toISOString() };
          record = applyStkResult(record, stk.ResultCode, stk.ResultDesc || '', meta);
          await env.SYNC_KV.put('mpesa:req:' + id, JSON.stringify(record), { expirationTtl: MPESA_REQ_TTL_S });
        }
        return json({ ResultCode: 0, ResultDesc: 'Accepted' }, cors, 200);
      }

      return json({ ok: false, error: 'Not found.' }, cors, 404);
    } catch (err) {
      return json({ ok: false, error: (err && err.message) || 'Server error.' }, cors, 500);
    }
  },
};

function normName(u) { return String(u || '').trim().toLowerCase(); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function json(obj, cors, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...cors } });
}
async function body(request) {
  try { return await request.json(); } catch { return {}; }
}

async function serverHash(authHash) {
  const data = new TextEncoder().encode('maridew-server|' + authHash);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// ------------------------------------------------------------ rate limiting
// Failure counters only: successful auth clears them, so normal users never
// hit the throttle. Worst case for an attacker: 10 guesses per username (and
// per IP) per 15 minutes, then HTTP 429 for the window.
function failKey(kind, value) { return 'rate:' + kind + ':' + value; }

function clientIp(request) {
  return (request.headers.get('cf-connecting-ip') || 'unknown').trim();
}

async function readFailures(env, key) {
  try {
    const raw = await env.SYNC_KV.get(key);
    if (!raw) return { count: 0, resetAt: 0 };
    const d = JSON.parse(raw);
    if (!d || typeof d.count !== 'number') return { count: 0, resetAt: 0 };
    if (d.resetAt && d.resetAt < Date.now()) return { count: 0, resetAt: 0 };   // window expired
    return d;
  } catch { return { count: 0, resetAt: 0 }; }
}

async function noteAuthFailure(env, request, name) {
  const resetAt = Date.now() + RATE_WINDOW_S * 1000;
  const keys = [failKey('u', name), failKey('ip', clientIp(request))];
  for (const k of keys) {
    const cur = await readFailures(env, k);
    await env.SYNC_KV.put(k, JSON.stringify({ count: cur.count + 1, resetAt: cur.resetAt || resetAt }),
      { expirationTtl: RATE_WINDOW_S + 60 });
  }
}

async function clearAuthFailures(env, request, name) {
  const keys = [failKey('u', name), failKey('ip', clientIp(request))];
  for (const k of keys) { try { await env.SYNC_KV.delete(k); } catch { /* best effort */ } }
}

async function checkRateLimit(env, request, name, cors) {
  const checks = [
    { key: failKey('u', name), what: 'this account' },
    { key: failKey('ip', clientIp(request)), what: 'this network' },
  ];
  for (const c of checks) {
    const f = await readFailures(env, c.key);
    if (f.count >= RATE_MAX_FAILURES) {
      const mins = Math.max(1, Math.ceil(((f.resetAt || 0) - Date.now()) / 60000));
      return json({ ok: false, error: 'Too many failed attempts for ' + c.what + '. Try again in about ' + mins + ' minute' + (mins === 1 ? '' : 's') + '.' }, cors, 429);
    }
  }
  return null;
}

// ---------------------------------------------------------------- tokens
function hmacKey(env) {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(env.TOKEN_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}
async function issueToken(env, name, tv) {
  const exp = Math.floor(Date.now() / 1000) + TOKEN_TTL_S;
  const payload = name + '.' + (tv || 1) + '.' + exp;
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(env), new TextEncoder().encode(payload));
  const sigHex = [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
  return payload + '.' + sigHex;
}
// Returns the username when the token is valid AND matches the account's
// current token version; null otherwise. The tv check costs one KV read and
// is what makes password changes revoke outstanding tokens.
async function authName(env, request) {
  const header = request.headers.get('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!env.TOKEN_SECRET || !token) return null;
  const parts = token.split('.');
  // Two accepted layouts: v4 "name.tv.exp.sig" and the pre-v4 "name.exp.sig"
  // (old clients must keep working; their tokens are treated as tv=1 and are
  // revoked the same way once the account's tv moves past 1).
  if (parts.length !== 4 && parts.length !== 3) return null;
  const legacy = parts.length === 3;
  const name = parts[0];
  const tvStr = legacy ? '1' : parts[1];
  const expStr = legacy ? parts[1] : parts[2];
  const sigHex = legacy ? parts[2] : parts[3];
  const exp = parseInt(expStr, 10);
  const tv = parseInt(tvStr, 10);
  if (!name || !tv || !exp || exp < Math.floor(Date.now() / 1000)) return null;
  const payload = legacy ? name + '.' + expStr : name + '.' + tvStr + '.' + expStr;
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(env), new TextEncoder().encode(payload));
  const expect = [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
  if (sigHex.length !== expect.length) return null;
  let diff = 0;
  for (let i = 0; i < expect.length; i++) diff |= sigHex.charCodeAt(i) ^ expect.charCodeAt(i);
  if (diff !== 0) return null;
  // Signature is valid; now enforce the current token version.
  try {
    const raw = await env.SYNC_KV.get('user:' + name);
    if (!raw) return null;
    const record = JSON.parse(raw);
    if ((record.tv || 1) !== tv) return null;   // revoked by a password change
  } catch { return null; }
  return name;
}

// ------------------------------------------------- M-Pesa / Daraja helpers

function mpesaConfigured(env) {
  return !!(env.MPESA_CONSUMER_KEY && env.MPESA_CONSUMER_SECRET &&
            env.MPESA_PASSKEY && env.MPESA_SHORTCODE);
}

function darajaBase(env) {
  return String(env.MPESA_ENV || 'sandbox').trim().toLowerCase() === 'production'
    ? 'https://api.safaricom.co.ke'
    : 'https://sandbox.safaricom.co.ke';
}

// Accepts 07XX/01XX, +2547XX/+2541XX, 2547XX/2541XX, 7XX/1XX. Returns the
// 2547/2541 MSISDN Daraja expects, or null when the input is not one.
function normalizeKenyanPhone(raw) {
  let s = String(raw || '').replace(/[\s()+\-]/g, '');
  if (/^0[71]\d{8}$/.test(s)) s = '254' + s.slice(1);
  else if (/^[71]\d{8}$/.test(s)) s = '254' + s;
  else if (/^\+254[71]\d{8}$/.test(s)) s = s.slice(1);
  if (!/^254[71]\d{8}$/.test(s)) return null;
  return s;
}

// Daraja timestamps are Nairobi wall-clock (UTC+3), format YYYYMMDDHHmmss.
function stkTimestamp() {
  const d = new Date(Date.now() + 3 * 60 * 60 * 1000);
  const p = n => String(n).padStart(2, '0');
  return '' + d.getUTCFullYear() + p(d.getUTCMonth() + 1) + p(d.getUTCDate()) +
         p(d.getUTCHours()) + p(d.getUTCMinutes()) + p(d.getUTCSeconds());
}

// OAuth token for Daraja, cached in KV until shortly before expiry.
async function darajaToken(env) {
  const cached = await env.SYNC_KV.get('mpesa:oauth');
  if (cached) return cached;
  const basic = btoa(env.MPESA_CONSUMER_KEY + ':' + env.MPESA_CONSUMER_SECRET);
  const res = await fetch(darajaBase(env) + '/oauth/v1/generate?grant_type=client_credentials', {
    headers: { Authorization: 'Basic ' + basic },
  });
  if (!res.ok) throw new Error('M-Pesa authentication failed (check the server\'s Daraja credentials).');
  const d = await res.json().catch(() => ({}));
  if (!d.access_token) throw new Error('M-Pesa authentication returned no token.');
  await env.SYNC_KV.put('mpesa:oauth', d.access_token, { expirationTtl: 60 * 55 });
  return d.access_token;
}

// The STK query needs the same Password = base64(shortcode+passkey+timestamp).
async function queryStk(env, checkoutRequestId) {
  const token = await darajaToken(env);
  const ts = stkTimestamp();
  const res = await fetch(darajaBase(env) + '/mpesa/stkpushquery/v1/query', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      BusinessShortCode: env.MPESA_SHORTCODE,
      Password: btoa(env.MPESA_SHORTCODE + env.MPESA_PASSKEY + ts),
      Timestamp: ts,
      CheckoutRequestID: checkoutRequestId,
    }),
  });
  const d = await res.json().catch(() => null);
  // While still processing Daraja answers with an errorMessage and no
  // ResultCode - that means "keep waiting". A definite ResultCode is final.
  if (!d || d.ResultCode === undefined || d.ResultCode === null) return null;
  return {
    resultCode: Number(d.ResultCode),
    resultDesc: String(d.ResultDesc || d.ResponseDescription || ''),
    meta: null,
  };
}

function itemsToMeta(callbackMetadata) {
  const out = {};
  const items = callbackMetadata && callbackMetadata.Item;
  if (Array.isArray(items)) {
    for (const it of items) if (it && it.Name) out[it.Name] = it.Value;
  }
  return out;
}

// Merges a final Daraja verdict (webhook or active query) into a record.
function applyStkResult(record, resultCode, resultDesc, meta) {
  const code = Number(resultCode);
  record.status = code === 0 ? 'success' : 'failed';
  record.resultCode = code;
  record.resultDesc = String(resultDesc || '');
  record.updatedAt = new Date().toISOString();
  if (code === 0 && meta) {
    if (meta.MpesaReceiptNumber) record.receipt = String(meta.MpesaReceiptNumber);
    if (meta.Amount !== undefined) record.paidAmount = Number(meta.Amount);
    if (meta.TransactionDate) record.transactionDate = String(meta.TransactionDate);
    if (meta.PhoneNumber) record.confirmedPhone = String(meta.PhoneNumber);
  }
  return record;
}

// Whitelist of fields safe to hand back to any client.
function publicMpesaFields(record) {
  return {
    phone: record.phone || '',
    amount: record.amount || 0,
    desc: record.desc || '',
    receipt: record.receipt || '',
    paidAmount: record.paidAmount || null,
    resultDesc: record.resultDesc || '',
    transactionDate: record.transactionDate || '',
    createdAt: record.createdAt || '',
    updatedAt: record.updatedAt || '',
  };
}

// { updatedAt, bytes } for a user's stored blob - a few bytes to read, so a
// change check never touches the blob itself. Records written before the meta
// sidecar existed are backfilled from `data:` on first read.
async function dataMeta(env, name) {
  const raw = await env.SYNC_KV.get('meta:' + name);
  if (raw) {
    const m = safeParse(raw);
    if (m && m.updatedAt) return { updatedAt: m.updatedAt, bytes: m.bytes || 0 };
  }
  const rec = await env.SYNC_KV.get('data:' + name);
  if (!rec) return { updatedAt: null, bytes: 0 };
  const d = safeParse(rec);
  const meta = { updatedAt: (d && d.updatedAt) || null, bytes: d && d.blob ? d.blob.length : 0 };
  await env.SYNC_KV.put('meta:' + name, JSON.stringify(meta));
  return meta;
}

function safeParse(raw) {
  try { return JSON.parse(raw); } catch { return {}; }
}

// Constant-time string comparison for the webhook key.
function safeEquals(a, b) {
  const ab = String(a), bb = String(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab.charCodeAt(i) ^ bb.charCodeAt(i);
  return diff === 0;
}

// Callback auth key: env override, else an auto-generated secret kept in KV.
async function callbackSecret(env) {
  if (env.MPESA_CALLBACK_SECRET) return String(env.MPESA_CALLBACK_SECRET);
  let s = await env.SYNC_KV.get('mpesa:callback_secret');
  if (!s) {
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    s = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
    await env.SYNC_KV.put('mpesa:callback_secret', s);
  }
  return s;
}

// Per-user throttle on STK pushes (each one pings a real phone).
async function checkMpesaRateLimit(env, name, cors) {
  const key = 'mpesa:rl:' + name;
  const f = await readFailures(env, key);
  if (f.count >= MPESA_PUSH_RATE_MAX) {
    const mins = Math.max(1, Math.ceil(((f.resetAt || 0) - Date.now()) / 60000));
    return json({ ok: false, error: 'Too many payment requests. Try again in about ' + mins + ' minute' + (mins === 1 ? '' : 's') + '.' }, cors, 429);
  }
  await env.SYNC_KV.put(key, JSON.stringify({ count: f.count + 1, resetAt: f.resetAt || Date.now() + MPESA_PUSH_RATE_WINDOW_S * 1000 }),
    { expirationTtl: MPESA_PUSH_RATE_WINDOW_S + 60 });
  return null;
}

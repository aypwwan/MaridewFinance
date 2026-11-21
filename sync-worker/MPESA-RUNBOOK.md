# M-Pesa verification runbook

The dashboard's **M-Pesa** tab does not talk to Safaricom directly: it calls
the sync worker (`/mpesa/*`), which holds the Daraja credentials, performs the
STK Push, receives the callback and hands the result back. This runbook is for
verifying that chain before a release, and for the one-time switch to
production.

A green CI build proves nothing about M-Pesa — no test in the repo talks to
Daraja.

## 1. Credentials (worker secrets)

Set once per environment with wrangler from `sync-worker/`:

```bash
npx wrangler secret put MPESA_CONSUMER_KEY      # from the Daraja app
npx wrangler secret put MPESA_CONSUMER_SECRET
npx wrangler secret put MPESA_PASSKEY           # Lipa na M-Pesa Online passkey
npx wrangler secret put MPESA_SHORTCODE         # sandbox 174379, or the paybill/till
npx wrangler secret put MPESA_ENV               # "sandbox" (default) or "production"
# optional, but do it deliberately in production:
npx wrangler secret put MPESA_CALLBACK_SECRET   # auto-generated into KV when omitted
npx wrangler secret put MPESA_CALLBACK_BASE     # defaults to the worker's origin
```

`GET /mpesa/config` (bearer) reports `{ configured, env, shortcode }` without
revealing any secret — use it to confirm the deploy picked the secrets up:

```bash
curl -s -H "Authorization: Bearer <session token>" \
  https://maridew-sync.maridew.workers.dev/mpesa/config
```

`configured: false` means one of the four required secrets is unset; the
dashboard then shows the tab as unavailable, which is what users of an
unconfigured worker should see.

## 2. Sandbox verification (do this for any release that touches payments)

Prerequisites: a Daraja app with *Lipa na M-Pesa Online* enabled, sandbox
credentials, and a signed-in dashboard session against the worker.

1. Open **M-Pesa** in the dashboard (web edition is fastest; the desktop and
   Android editions use the same code).
2. Confirm the tab shows the sandbox environment and the expected shortcode.
3. Send a small amount (e.g. KES 1) to the sandbox test MSISDN documented for
   the Daraja environment — `254708374149` on the sandbox.
4. The response must include a `CheckoutRequestID` and a customer message; the
   dashboard moves to "pending".
5. With the sandbox simulator, confirm or cancel the request.
6. Expect within a few seconds (the callback, or the `/mpesa/status` fallback
   query):
   - **success:** the tab shows the M-Pesa receipt (`Q...`/`S...`), and exactly
     **one** ledger entry exists for it, with the receipt number stored and the
     amount debited once. Reload the app: the entry must still be there, and
     still only once.
   - **cancelled / failed:** no ledger entry is created, the reason
     (`resultDesc`) is shown, and a retry works.
7. Re-send the same callback (or reload during the pending window) and confirm
   the entry is not duplicated.
8. Repeat once from the Android app while it is in the background, to confirm
   the same session token path works there.

Record the outcome (amount, receipt, worker version from `/health`) in the
release issue or commit message.

## 3. Going live

1. Get production credentials (**Lipa na M-Pesa Online** enabled for the
   paybill/till) and set `MPESA_ENV=production` plus the production
   shortcode, passkey, consumer key and secret.
2. Set `MPESA_CALLBACK_SECRET` explicitly rather than relying on the
   auto-generated value, so it is known before Daraja is configured.
   `MPESA_CALLBACK_BASE` must be the public HTTPS origin Daraja can reach —
   the worker's own origin or a custom domain in front of it.
3. Run one live KES 1 payment and verify the same six outcomes as §2,
   including the receipt number matching the M-Pesa SMS.
4. Confirm the rate limit behaviour: 6 pushes per user per 15 minutes
   (`MPESA_PUSH_RATE_MAX`) — a seventh returns a rate-limit error the
   dashboard shows without creating anything.

## 4. Known failure modes

| Symptom | Cause | Action |
|---|---|---|
| Tab says M-Pesa is unavailable | `configured: false` — a required secret is unset | set the secrets, redeploy the worker, re-run §1 |
| Push returns an OAuth/`Invalid Access Token` error | wrong consumer key/secret, or sandbox vs production mismatch | check `MPESA_ENV` and that the app is enabled for Lipa na M-Pesa |
| Payment stays pending, never resolves | Daraja cannot reach the callback URL | verify `MPESA_CALLBACK_BASE` is public HTTPS; `/mpesa/status` should still resolve it via the query fallback |
| Callback rejected (401/403) | callback key mismatch (`MPESA_CALLBACK_SECRET` changed after Daraja was configured) | re-send with the current key or reset the secret and update Daraja |
| Ledger entry without a receipt | payment recorded from a stale/local path rather than the confirmed callback | treat as a bug: capture the `CheckoutRequestID` and the worker's `/health` version |

## 5. What this runbook does not cover

- Storing Daraja credentials anywhere in the repo or an app bundle — they are
  worker secrets only.
- Refunds/reversals: not implemented; the ledger records the payment as it
  happened.
- Multi-currency: amounts are whole KES (1–1,000,000), enforced by the worker.

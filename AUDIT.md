# Maridew Finance — Code Audit (flaws & enhancements)

Scope: `MaridewFinance.App/wwwroot/index.html` (dashboard, ~5.4k lines), `web-bridge.js`,
`sync-core.js`, `sw.js`, C# host (`DbBridge`, `AuthService`, `CloudSyncService`,
`UpdateService`, `MainWindow`, `LoginWindow`), `sync-worker/worker.js`, installer,
tests. Findings are ordered by severity. Line numbers are approximate (current tree).

---

## P0 — Money-correctness bugs

> **Status (2026-10-19): all six P0 bugs are FIXED.** Descriptions below are kept
> as the bug record; see the *Fixed* note on each. Verified by 53 in-browser
> assertions against the live dashboard script (money-flow suite), the shipped
> parse-check on every script, `dotnet build` (0 errors/warnings) and the 34/34
> xunit suite.

### 1. Deleting a vault-linked ledger entry duplicates or destroys money — FIXED
`deleteTransaction()` (index.html ~L3146) removes the transaction row and, for
`savings`, only calls `recomputeTotalSavings()`. For a **single-entry vault deposit**
(created via the vault picker, `to = goal name`) the goal balance and its
`savingsTransactions` row are left untouched while the account-side debit disappears:

- Delete a KSh 1,500 vault deposit → the account gets 1,500 back **and** the vault
  still holds 1,500. Money created from nothing.
- The reverse also breaks: deleting a **vault withdrawal** (transfer with empty
  `method`) removes the account credit while the vault stays decremented → money
  destroyed.
- `deleteAccount(..., mode='delete')` has the same hole (removes matching transactions
  without touching vault ledgers).

`undoGoalActivity()` already does this correctly (removes the paired ledger row).

> **Fixed:** `deleteTransaction` now resolves both sides via
> `findLinkedVaultSide`/`findLinkedLoanSide` and reverses the paired ledger row
> (vault balance + `savingsTransactions` entry, loan principal +
> `loanTransactions` entry) before saving. `confirmDeleteAccount` (delete mode)
> runs the same pairing per removed transaction, so bulk account deletion can no
> longer strand money in vaults or leave loan balances reduced.

### 2. "Loan Repayment" transactions diverge from the loan records — FIXED
`handleNewTransaction` for `type === 'loan'` (~L4083) only decrements the
`state.totalLoans` aggregate — it never reduces any loan's `principal` and never
writes a `loanTransactions` row. Consequences:

- Dashboard "Total Liabilities" drops, but every loan card (which renders
  `loan.principal`) still shows the old balance → contradictory numbers on screen.
- After a restart, `loadPersistedState` recomputes `totalLoans = Σ principal` → the
  repayment silently "comes back".
- `deleteTransaction` on a loan-type entry does `totalLoans += amount`, compounding
  the drift.

> **Fixed:** the transaction modal gains a loan picker (`modal-tx-loan`, shown
> for Loan Repayment, refreshed by `refreshLoanOptions`). A picked loan books
> both sides in one entry — principal reduced + `loanTransactions` history row
> (same pattern as the vault picker) — with the same over-payment guard as Pay
> Extra. `applyTxEdit` moves/undoes the booking on edit (amount, loan switch,
> picker cleared), and `recomputeTotalLoans` keeps untracked legacy repayments
> netting out of the KPI. Verified: booking, edit-amount, loan-move, un-book,
> overpay-guard and delete-reversal all asserted in the browser suite.

### 3. "Total Net Worth" drifts and changes on restart — FIXED
`state.netWorth` is maintained incrementally for income/expense only. Loan and
savings operations (`handleNewSavings`, `handleGoalActivity`, `deleteLoan`,
`undoLoanPayment`, `deleteSavingsGoal`, …) update `totalSavings`/`totalLoans` but not
`netWorth`; `loadPersistedState` (~L1879) then recomputes it from the formula
`income − expenses + savings − loans`. So the headline KPI changes whenever the app
restarts. Additionally the formula ignores account opening balances entirely, so it
is not a real net-worth figure.

> **Fixed:** every aggregate (`monthlyIncome`, `monthlyExpenses`, `totalSavings`,
> `totalLoans`, `netWorth`) is now derived — never incremented — by
> `refreshDerivedTotals()`/`recomputeNetWorth()`, called from
> `updateKPICards`/`updateSummaryMetrics`/`loadPersistedState`. Net worth is
> defined as **Σ account balances (opening included) + vaults/plain savings −
> outstanding loans**, so every mutation path, the KPI card and a fresh restart
> agree. All hand-maintained `+=`/`-=` bookkeeping was removed from the
> transaction create/edit/delete paths.

### 4. Import / restore + cloud sync resurrect old data — FIXED
Cloud sync is a **union merge**. `ImportDatabaseFrom` (desktop) and
`ImportDatabase` (web shim, direct `dbPut`, no tombstones) replace local rows but do
not tombstone the removed ids, and the cloud link stays active — so the next pull
re-merges everything the cloud still holds. "Replaces your current data" therefore
becomes "merges with your old cloud copy" on both platforms.

> **Fixed:** both platforms now diff the pre-replace rows against the incoming
> file and tombstone every removed id, then force a push. Desktop:
> `DbBridge.CaptureIds` + `TombstoneRowsRemovedByReplace` run in
> `ImportDatabaseFrom` (both re-auth and same-user paths) and `RestoreBackup`,
> and re-prime the `_lastSeenIds` deletion baselines from the replacement rows
> (tombstones live in `cloudsync.json`, so the file swap can't erase them).
> Web: `web-bridge.js ImportDatabase` diffs each table via the existing
> tombstone helpers, clears tombstones for re-imported ids (so a true restore
> lands) and calls `scheduleCloudPush()` immediately.

### 5. M-Pesa pending payment is shared across accounts on the same machine — FIXED
`MPESA_PENDING_KEY = 'maridew.mpesa.pending'` is a single global localStorage key
(index.html ~L5099). User A sends an STK push, signs out; user B opens the M-Pesa tab →
`resumeMpesaPending()` resumes A's payment and books the confirmed money into
**B's** ledger (also leaking A's phone number/amount into B's session).

> **Fixed:** the localStorage key is namespaced per signed-in user via
> `mpesaPendingKey()` (`maridew.mpesa.pending.<username>`), computed from
> `window.__maridewUser` (set during `window.onload` before any M-Pesa panel can
> open). User B's session reads/writes its own key, so A's pending push is never
> resumed or booked by B.

### 6. Background sync reloads the page and eats in-progress input — FIXED
`startCloudPoller → pullOnce` calls `window.location.reload()` whenever a remote
change lands (web-bridge.js ~L1302), and the desktop mirrors this via
`pendingReload` in `refreshCloudSyncUI`. Any modal that is open (half-typed
transaction, transfer, M-Pesa form) is discarded the moment the other device saves.

> **Fixed:** reloads are deferred while the user is mid-work. A shared
> `pageBusyForReload()` check (open overlay — any `.fixed.inset-0` that isn't
> hidden, plus the `mw-lock` lock screen by id — or a focused form field)
> gates both the desktop path (`refreshCloudSyncUI` skips the reload and the 5 s
> tick retries, leaving `pendingReload` set) and the web poller
> (`reloadWhenIdle()` in web-bridge.js retries every 3 s until idle). The data
> merge itself still happens immediately; only the re-render reload waits.

---

## P1 — Security

### 7. Unescaped user/synced fields in innerHTML (stored XSS)
`escHtml()` is used well in most places, but several row fields are interpolated raw:
`tx.type` and `tx.date` in both transaction tables (~L3088, ~L3100), `t.date` in the
loan/savings history tables, `t.kind`. Normally these come from `<select>`/`<date>`
inputs, but they also arrive from **cloud sync and imported databases**, which do not
validate row shapes. In the desktop WebView2 the page holds `dbBridge`,
`cloudBridge` (incl. the sync bearer token) and `updateBridge` — an XSS can export
all data, push/overwrite cloud data, or trigger M-Pesa STK pushes. Fix: `escHtml()`
every interpolated field, and validate `type` against the allowed enum
(`income|expense|loan|savings|transfer`) in `loadPersistedState`/merge.

### 8. Password reset requires no proof
The login screen's "Forgot password?" resets any local account's password knowing
only the username (`AuthService.ResetPassword`, LoginWindow reset mode). On a shared
machine that fully bypasses the login gate and the auto-lock privacy feature. The
data is plaintext anyway, but the UX promises protection. Fix: require the current
password (or a recovery key) when the account has data, or at minimum warn that the
reset is unprotected.

### 9. Data at rest is plaintext; hashing below current guidance
`maridew.db` and its daily backups sit unencrypted in `%LOCALAPPDATA%` (password
hashes + every financial record). PBKDF2 is 100k iterations (AuthService) vs
OWASP's ≥600k for PBKDF2-HMAC-SHA256; desktop sign-in has no attempt throttling
(the sync server does). Fix: raise iterations, add a small local lockout/backoff,
consider DPAPI-encrypted DB or SQLCipher for at-rest protection.

### 10. Sync silently dies after the 30-day token TTL
Worker tokens expire after 30 days (`TOKEN_TTL_S`) and the clients never re-auth:
the browser poller treats a 401 as any other failure (`pullOnce → return false`)
and retries forever with no visible message; the desktop shows only a generic
"Cloud push failed". After a month of not opening the web edition, sync stops with
no explanation. Fix: detect 401 explicitly, surface "session expired — enter your
cloud password to resume syncing" in Settings.

### 11. Update authenticity rests on the GitHub account alone
`UpdateService` verifies the SHA-256 checksum from the same `latest.json` feed that
provides the URL — that guards against corruption, not a compromised feed. Whoever
controls `aypwwan/MaridewFinance` releases can ship code to every install. Fix: code
sign installers (build.ps1 already supports it) and pin the signing identity in the
app; treat the checksum as integrity-only. (Minor: `signtool /p` puts the cert
password on the process command line.)

---

## P2 — Product / UX flaws

### 12. Transaction filters are lost on every re-render
`filterTransactions()` (~L3124) only toggles `hidden` on already-rendered rows, but
`renderTransactions()` (called after every save, month change, and edit) rebuilds
all rows visible while the search/type/category inputs still show the old filter.
Fix: call `filterTransactions()` at the end of `renderTransactions()` (or re-render
already-filtered).

### 13. Budget model gaps
- `modal-bg-thresh` ("Alert Notification Threshold (%)") is collected but **never
  stored or used** — alerts hardcode 90% (index.html ~L2357). Either wire `b.threshold` through
  `computeNotifications` or drop the field.
- `handleNewBudget` (~L4138) allows duplicate budget names; two budgets named "Food"
  both match the same category, double-counting `spent` and inflating the
  safe-to-spend figure.
- Budget↔category matching is exact-string and case-sensitive ("housing" budget never
  fills from "Housing" transactions); `findCat` is case-insensitive, so make the
  budget match follow suit.

### 14. Browser import contradicts its own copy
The "Move Data Between Machines" card promises "The import validates the file and
**snapshots your current data first**" — true on desktop (`VACUUM INTO` pre-import
snapshot), but the browser shim overwrites IndexedDB with no snapshot. Implement a
pre-import JSON snapshot or adjust the wording per platform.

### 15. "Today" is UTC, not Nairobi time
`new Date().toISOString().slice(0, 10)` and `valueAsDate = new Date()` (UTC-based)
pre-fill the transaction date. For a KES/Kenya-first app in UTC+3, entries created
between 00:00 and 03:00 EAT default to **yesterday** and can land in the wrong month
bucket. Fix: a local-date helper (`toLocalIso(d)`), used everywhere "today" is
meant.

### 16. Desktop "Sign Out" may not close the window
`confirmSignOut()` (~L5084) sets `App.ReloginRequested` then calls `window.close()`.
WebView2 does not reliably close the host window from script; if it no-ops, the user
sees nothing happen despite the Settings copy promising a return to the login
screen. Fix: expose a `SignOutAndClose()` bridge method that calls
`MainWindow.Close()` on the UI thread. (Verify on-device.)

### 17. Smaller UX inconsistencies
- M-Pesa history lists all-time payments regardless of the selected month, unlike
  every other table.
- `resumeMpesaPending` accepts pending entries up to 150 s old but polling stops at
  120 s — the resumed entry can never complete.
- Notifications: a "payment due" fires for every loan at the start of every month
  until a payment is recorded — noisy; consider a due-date field.
- `updateHeaderDate` only auto-advances when the viewed month is exactly last month;
  a session left open across two month boundaries sticks forever.
- Reports → "Print Report" prints the whole app chrome; add a `@media print`
  stylesheet that shows only the report section.

---

## P3 — Engineering & performance

### 18. `Date.now()` ids are collision-prone across a syncing app
Transactions, budgets, loans, goals, categories and accounts all use `id: Date.now()`
(two saves in the same millisecond collide → the SQLite `INTEGER PRIMARY KEY` insert
throws inside `SaveTable`'s transaction, rolling back the whole table save). Worse,
**two devices creating rows in the same millisecond produce the same id and the
union merge silently keeps only one row** — quiet data loss. `bookGoalActivityOnAccount`
already works around this with `ledgerId + 1`, and `syncRegisteredAccounts` adds a
random offset. Fix: ULIDs (time-sortable, collision-free) generated in one helper.

### 19. Whole-table rewrite per save + full rescans
`DbBridge.SaveTable` DELETEs and re-INSERTs every row of the table on every save,
and `updateCharts`/`sumForMonth` rescan all transactions per bucket
(O(buckets × rows)). Fine for hundreds of rows; sluggish for tens of thousands.
Consider upserts by id, a per-month index built once per change, and virtualizing
the transactions table.

### 20. The 5k-line dashboard script has zero automated tests
`tests/run-tests.js`, `parse-check.js` and `tests.html` cover sync-core and the
worker, but none of the ledger/vault/balance logic in `index.html` — which is where
every P0 bug above lives (and where the earlier hidden-required-field transfer bug
lived). Fix: extract pure logic (balance derivation, vault pairing, aggregates,
month bucketing) into a `ledger-core.js` mirroring the sync-core pattern (plain
script + CommonJS export), and run parse-check + tests in CI (Node isn't installed
on this machine, so nothing runs locally today).

### 21. Dead code
`boostSavings()` (~L3889) has no caller (and would book 250 into a vault with no
account side), and `let nextId = 1` (~L1826) is never used. Remove.

### 22. Worker hardening
- No max length on usernames at `/signup` (only `>= 3`).
- `/data` PUT is unlimited per token — one compromised client can churn 4 MB writes;
  a modest per-user write rate limit would protect the account.
- Otherwise the worker is solid: uniform sign-in errors, per-username+IP failure
  throttling, token versioning that revokes on password change, constant-time sig
  compare, per-user M-Pesa record ownership.

### 23. Accessibility & polish
Modals have no focus trap or `aria-modal`; the toast is not `aria-live`; slate-500
hint text on the dark background is below WCAG AA contrast; icon-only buttons rely
on `title` only. Worth a pass with the frontend-design skill if a visual refresh is
planned.

### 24. Feature-level enhancement ideas
- Recurring transactions / scheduled bills (would also fix the loan-due noise).
- Multi-currency with a KES base (the code already formats `en-KE` everywhere).
- Receipt/note attachments (M-Pesa receipts are captured but only the receipt code
  is kept).
- PWA periodic background sync for the web edition (already has a service worker).
- Biometric unlock on Windows Hello for the desktop lock screen.
- True net-worth statement per the Reports tab (assets − liabilities using real
  account balances, which currently aren't included).

---

## What's already good (keep it)

- `escHtml` discipline in most render paths; CSV exports guard against formula
  injection (`^[=+@\t-]` prefixing).
- Zero-knowledge sync design: PBKDF2 → separate auth proof + AES-GCM key, token
  versioning, uniform auth errors, rate limiting — genuinely better than average.
- Tombstone-based deletion propagation with retention pruning, and the merge code is
  literally the same file the tests exercise (`sync-core.js`).
- Backups via `VACUUM INTO` with pre-restore/pre-import safety snapshots, path
  traversal blocked (`Path.GetFileName`), SQLite header validation on import.
- Parameterized SQL everywhere; `CryptographicOperations.FixedTimeEquals` for hash
  comparisons; per-user scoping enforced at the SQL layer.

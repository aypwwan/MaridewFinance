# Release process

Everything a release needs to know, in one place. The pipeline is
`.github/workflows/release.yml`; it runs on a version tag
(`git push origin v1.2.3`) or a manual dispatch with the version as input.

## 1. Version markers (ALL must match the tag)

| Where | What |
|---|---|
| `MaridewFinance.App/MaridewFinance.App.csproj` | `<Version>1.2.3</Version>` |
| `MaridewFinance.App/UpdateService.cs` | `public const string CurrentVersion = "1.2.3";` |
| `MaridewFinance.App/wwwroot/web-bridge.js` | `var WEB_VERSION = '1.2.3';` |
| `MaridewFinance.App/wwwroot/index.html` | Settings → Updates placeholder (`id="update-current-version"`) |
| `MaridewFinance.App/wwwroot/sw.js` | `const CACHE = 'maridew-shell-v1.2.3';` |
| `MaridewFinance.Android/MaridewFinance.Android.csproj` | `<ApplicationDisplayVersion>1.2.3</ApplicationDisplayVersion>` |
| `MaridewFinance.Android/MaridewFinance.Android.csproj` | `<ApplicationVersion>10203</ApplicationVersion>` (`major*10000 + minor*100 + patch`) |

**Do not edit these by hand.** One command sets every marker (and verifies
them afterwards):

```
powershell -File installer\bump-version.ps1 -Version 1.2.3
powershell -File installer\bump-version.ps1 -Check          # verify only
powershell -File installer\bump-version.ps1 -Preflight      # verify + build + tests
```

The workflow re-checks all seven values against the tag and fails on any
mismatch, so a hand-edited release cannot ship a mixed-version artifact set.

The Android `versionCode` is derived from the version, never hand-typed:
it must move monotonically for installed apps to accept the update. The
script refuses to lower the version.

## 2. Release notes

Release notes come from [CHANGELOG.md](CHANGELOG.md). Add a `## [1.2.3]`
section (newest first) before tagging. The workflow aborts when the section is
missing, then:

- the section becomes the GitHub Release body, and
- its bullet points become the one-line "What's new" text in `latest.json`,
  which the app shows in **Settings → Software Updates**.

Keep entries short and avoid double quotes — the app's dependency-free JSON
reader stops at the first quote.

## 3. Steps

```
# 1. bump every marker
powershell -File installer\bump-version.ps1 -Version 1.2.3

# 2. write the CHANGELOG.md section for 1.2.3

# 3. verify the tree (build + unit tests; needs Node for the web/worker suites)
powershell -File installer\bump-version.ps1 -Preflight

# 4. commit and push main
git commit -am "Bump to 1.2.3 across desktop, web, and Android"
git push origin main

# 5. tag that exact commit and push the tag
git tag v1.2.3
git push origin v1.2.3
```

The `version-guard` job refuses a tag whose commit is not `main`'s HEAD, so a
tag can never point at a half-merged or partially-staged tree. Merge first,
then tag the merged commit.

## 4. What the workflow publishes

- `MaridewFinanceSetup-1.2.3.exe` — Inno Setup installer (optionally
  Authenticode-signed; see §5)
- `MaridewFinance-1.2.3.apk` — signed Android build
- `latest.json` — the auto-update feed (version, installer URL, SHA-256,
  notes) attached to the GitHub Release

The desktop app polls `latest.json` under
`https://github.com/aypwwan/MaridewFinance/releases/latest/download/latest.json`,
verifies the installer's SHA-256 against the feed **and refuses to install
when the feed's hash is missing** — always build the feed with
`installer/publish-update.ps1`, which computes it.

Finally the `verify-release` job re-downloads `latest.json` and the installer
from the public URLs, re-computes the SHA-256 and checks the APK asset, so a
release only goes green when what users actually receive is correct. The web
edition and sync worker checks in that job are advisory (Pages and the worker
deploy on their own schedules).

## 5. Signing

### Windows (Authenticode)

`installer/build.ps1` signs `MaridewFinance.exe` and the setup executable with
`MARIDEW_SIGN_PFX` / `MARIDEW_SIGN_PASSWORD`, or a local certificate under
`installer/signing/private/`. In CI the certificate comes from the
`MARIDEW_SIGN_PFX_B64` and `MARIDEW_SIGN_PASSWORD` secrets.

For a public release, set the repository variable `REQUIRE_SIGNED_RELEASE` to
`true`. The pipeline then fails when the secrets are missing or the produced
setup executable has no signature, instead of quietly shipping an unsigned
installer that trips SmartScreen.

Once a certificate is in use, pin it in the app: set
`UpdateService.InstallerSignerThumbprint` to the certificate's thumbprint and
rebuild. The app then refuses any downloaded installer whose Authenticode
signature is missing or belongs to another publisher — without it, a
compromised release feed can serve a payload whose hash matches its own
manifest. While the thumbprint is empty, the checksum is the only gate.

### Android

The repo commits `MaridewFinance.Android/maridew.keystore` deliberately: its
only job is that installs upgrade in place instead of forcing uninstall
(data loss). The passwords are accordingly not treated as secrets, but builds
can override everything via environment variables:

| Variable | Overrides |
|---|---|
| `MARIDEW_ANDROID_KEYSTORE` | keystore path (use a private keystore) |
| `MARIDEW_ANDROID_KEYPASS` | key password |
| `MARIDEW_ANDROID_STOREPASS` | store password |

If you ever switch to a new keystore, installed users must uninstall first —
avoid it. Keep a backup of the keystore outside the repo.

The APK's `versionName` comes from `<ApplicationDisplayVersion>`;
`ApplicationVersionName` is **not** a .NET Android property and is ignored
silently (that is how an earlier release shipped `versionName 1.0.0`). The CI
build passes `-p:ApplicationDisplayVersion` explicitly as a second guard.

## 6. Sync worker and M-Pesa

The worker at `sync-worker/` (deployed at
`https://maridew-sync.maridew.workers.dev`) is independent of releases.
Deploys are automated: the `Deploy sync worker` workflow
(`.github/workflows/deploy-worker.yml`) runs whenever `sync-worker/**` changes
on `main` (or via *Run workflow*), parse-checks the worker, runs its tests,
deploys with wrangler, and verifies `/health` reports the version parsed from
`worker.js`. It requires two repository secrets: `CLOUDFLARE_API_TOKEN` (the
**Edit Cloudflare Workers** API-token template) and `CLOUDFLARE_ACCOUNT_ID`.
The protocol version lives in the worker's `/health` (`v: 4`).

Before a release that touches payments, run the M-Pesa verification in
[sync-worker/MPESA-RUNBOOK.md](sync-worker/MPESA-RUNBOOK.md). A green build
says nothing about Daraja.

## 7. Rollback (a bad release is already installing itself)

The desktop app installs verified updates when it next closes, so a bad build
reaches every install quickly and there is no "previous version" button.
In order of preference:

1. **Ship a fix forward.** Bump to the next patch and release normally. This
   is the only path that repairs installs that already updated.
2. **Stop the bleed.** On GitHub, open the bad release and choose
   **Edit → uncheck "Set as the latest release"** (or mark a previous release
   as latest). `releases/latest/download/latest.json` then resolves to the
   older release, so installs that have not updated yet stop seeing the bad
   version. Installs already on it are unaffected — feed versions older or
   equal to the installed one are ignored, so this is not a downgrade.
3. **Remove the artifacts** only if the release must disappear entirely
   (delete the release, or replace the assets). Deleting the tag does not
   unpublish anything by itself.

Record what happened in `CHANGELOG.md` so the fix-forward release explains
itself.

## 8. Pre-release checklist

- [ ] `installer\bump-version.ps1 -Version x.y.z` run (all seven markers)
- [ ] `CHANGELOG.md` has a `## [x.y.z]` section with user-facing bullets
- [ ] `installer\bump-version.ps1 -Preflight` passes (build + tests; web/worker
      suites need Node locally — CI always runs them)
- [ ] `versionCode` formula sanity-check for the new tag
- [ ] Desktop smoke test: install → sign-in → add entry → update check shows
      the new version's notes
- [ ] Android emulator smoke test: fresh install → sign-in → add entry →
      background sync tick
- [ ] If the release touches payments: M-Pesa runbook completed (sandbox
      payment recorded with its receipt number)
- [ ] Web edition deployed (automatic on push to `main`)
- [ ] `REQUIRE_SIGNED_RELEASE` reflects the intent (signed or knowingly unsigned)
- [ ] Tag pushed on `main` HEAD, `verify-release` job green

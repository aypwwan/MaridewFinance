# Changelog

Notable, user-facing changes to Maridew Finance. The release workflow copies
the section matching the release version into the GitHub Release and into the
auto-update feed, so:

- write one `## [x.y.z]` section per release, newest first;
- keep entries short and user-facing (one line each);
- avoid double quotes — the app's feed reader has no escape handling.

Earlier releases (1.0.0 – 1.0.11) are documented in their GitHub Releases.

## [1.0.12] - 2026-12-28

### Added

- Continue with Google: create an account or sign in with a Google account in
  the desktop app, the web edition and the Android app. Existing password
  accounts keep working and are never taken over by a Google account.
- M-Pesa tab: send an STK Push payment request from the dashboard and the
  confirmed payment is recorded as a ledger entry with its M-Pesa receipt
  number. Daraja credentials stay on the sync worker and never reach a device.
- Near-instant cross-device sync: the desktop app, the web edition and the
  Android service wait on the sync worker's change notification instead of
  polling, so a save on one device appears on the others in seconds.

### Changed

- The dashboard's M-Pesa screen reports plainly when the worker has no Daraja
  credentials, instead of failing silently.

### Fixed

- Automatic updates now state the version that installed itself when the app
  closed, instead of leaving the restart unexplained.
- The browser edition no longer logs No user is signed in errors while it shows
  the sign-in screen.

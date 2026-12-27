using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;

namespace MaridewFinance.App
{
    /// <summary>
    /// Desktop-side zero-knowledge cloud sync, protocol-compatible with the
    /// browser edition (web-bridge.js) and the Cloudflare sync worker:
    ///
    ///  - PBKDF2-SHA256, 150k rounds, from the account password:
    ///      salt "auth|&lt;lowercase username&gt;" -> authHex (login proof sent to server)
    ///      salt "enc|&lt;lowercase username&gt;"  -> AES-256 key (never leaves this machine)
    ///  - All data AES-GCM encrypted before upload; server stores ciphertext only.
    ///  - Sync model: whole-database encrypted blobs, merged by row id on pull.
    ///      * rows present on only one side are kept (union)
    ///      * rows differing on both sides: the side whose cloud blob changed
    ///        most recently wins (tracked via the server's updatedAt stamp)
    ///      * every sync ends with a push, so the server converges to the union
    ///
    /// The link (token + encryption key + last-sync stamps) is stored in
    /// %LOCALAPPDATA%\MaridewFinance\cloudsync.json, next to the SQLite
    /// database it protects. Pushes are debounced after every save; pulls run
    /// on sign-in, on demand ("Sync Now") and every minute - plus pull-on-save:
    /// each upload that lands is checked against the server's meta stamp, so a
    /// reply from another device that crossed our push is merged in that same
    /// round trip instead of waiting for the next wake-up.
    /// </summary>
    public class CloudSyncService
    {
        private const string SyncServer = "https://maridew-sync.maridew.workers.dev";
        private const int KdfIterations = 150_000;
        private const int PushDebounceMs = 2_500;
        private const int PullIntervalMs = 60 * 1_000;            // every minute

        private static readonly string[] TableNames =
        {
            "transactions", "budgets", "loans", "savings_goals",
            "categories", "savings_transactions", "loan_transactions", "accounts"
        };

        private static readonly HttpClient Http = new()
        {
            Timeout = TimeSpan.FromSeconds(30)
        };

        private readonly string _statePath;
        private readonly object _gate = new();
        private CloudState _state = new();

        // Sync machinery
        private readonly object _pushLock = new();
        private System.Timers.Timer? _pushTimer;
        private System.Timers.Timer? _pullTimer;
        private CancellationTokenSource? _waitCts;
        private volatile bool _waitSupported = true;   // false once the server proves it has no /data/wait
        private int _waitStrikes;                      // consecutive unexpected replies before giving up
        private volatile bool _metaSupported = true;   // false once the server proves it has no /data/meta
        private int _metaStrikes;                      // consecutive failed pull-on-save peeks before giving up
        private volatile bool _busy;
        private volatile bool _syncInProgress;

        // Deletions detected by DbBridge.SaveTable diffs during page-driven
        // saves (outside a pull). Drained into the payload on the next push.
        private readonly object _sessionGate = new();
        private Dictionary<string, Dictionary<long, string>> _sessionTombstones = new();
        private string _tombstonesInFlight = "{}";

        private sealed class CloudState
        {
            public string Username { get; set; } = "";
            public string LinkedDesktopUser { get; set; } = "";
            public string Token { get; set; } = "";
            public string EncKey { get; set; } = "";          // base64, this machine only
            public string LastServerUpdatedAt { get; set; } = "";
            public string LastPushAt { get; set; } = "";
            public string LastPullAt { get; set; } = "";
            public string LastError { get; set; } = "";
            public string LastPushFingerprint { get; set; } = "";   // sha256 of last uploaded payload
            public bool PendingReload { get; set; }                  // pull merged new data; page should reload
            public string TombstonesJson { get; set; } = "{}";       // {"table":{"id":deletedAtIso}} — deletions that must propagate
        }

        public CloudSyncService()
        {
            var dir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "MaridewFinance");
            Directory.CreateDirectory(dir);
            _statePath = Path.Combine(dir, "cloudsync.json");
            LoadState();
        }

        // ------------------------------------------------------------ status

        /// <summary>True when a cloud link exists for the signed-in desktop user.</summary>
        public bool IsEnabledForCurrentUser =>
            !string.IsNullOrEmpty(_state.Token) &&
            string.Equals(_state.LinkedDesktopUser, CurrentDesktopUsername(), StringComparison.OrdinalIgnoreCase);

        private string CurrentDesktopUsername()
        {
            try
            {
                var uid = App.Bridge?.CurrentUserId ?? 0;
                return App.Auth?.GetUsername(uid) ?? "";
            }
            catch
            {
                return "";
            }
        }

        /// <summary>
        /// Status snapshot for the Settings card. Returns JSON:
        /// { enabled, username, server, lastPush, lastPull, lastError, busy }.
        /// </summary>
        public string GetStatus()
        {
            lock (_gate)
            {
                return JsonSerializer.Serialize(new
                {
                    enabled = IsEnabledForCurrentUser,
                    username = _state.Username,
                    server = SyncServer,
                    lastPush = _state.LastPushAt,
                    lastPull = _state.LastPullAt,
                    lastError = _state.LastError,
                    busy = _busy,
                    pendingReload = _state.PendingReload
                });
            }
        }

        /// <summary>
        /// Bearer token for calling sync-server features directly from the
        /// dashboard (e.g. the M-Pesa proxy). Empty when cloud sync is off or
        /// linked to a different desktop user — never leaks across accounts.
        /// </summary>
        public string GetSyncToken()
        {
            lock (_gate)
            {
                return IsEnabledForCurrentUser ? _state.Token : "";
            }
        }

        // ------------------------------------------------------- enable / disable

        /// <summary>
        /// Links the signed-in desktop account to its cloud account (creating
        /// the cloud account on first use) using the cloud password. Merges
        /// any existing cloud data into the desktop database, then pushes the
        /// desktop state up. Returns JSON { ok, error?, created? }.
        /// </summary>
        public async Task<string> Enable(string password)
        {
            var desktopUser = CurrentDesktopUsername();
            if (string.IsNullOrEmpty(desktopUser))
            {
                return Fail("No desktop account is signed in.");
            }
            if (string.IsNullOrEmpty(password) || password.Length < 6)
            {
                return Fail("Password must be at least 6 characters.");
            }

            try
            {
                var nameLower = desktopUser.Trim().ToLowerInvariant();
                var authHex = DeriveAuthHex(nameLower, password);
                var encKey = DeriveEncKey(nameLower, password);

                var signin = await PostJson("/signin", new Dictionary<string, object>
                {
                    ["username"] = desktopUser.Trim(),
                    ["authHash"] = authHex
                });

                bool created = false;
                string token;
                JsonObject? cloudBlobWrapper = null;
                string? serverUpdatedAt = null;

                if (signin != null && signin.TryGetPropertyValue("ok", out var okNode) && okNode is JsonValue v && v.TryGetValue<bool>(out var okVal) && okVal)
                {
                    token = signin["token"]?.GetValue<string>() ?? "";
                    if (signin["blob"] is JsonValue bv && bv.TryGetValue<string>(out var blobStr))
                    {
                        cloudBlobWrapper = DecodeBlob(blobStr, encKey);
                    }
                    if (signin["updatedAt"] is JsonValue uv && uv.TryGetValue<string>(out var upStr))
                    {
                        serverUpdatedAt = upStr;
                    }
                }
                else
                {
                    var error = signin?["error"]?.GetValue<string>() ?? "";
                    var noAccount = error.Contains("No account", StringComparison.OrdinalIgnoreCase);
                    if (!noAccount)
                    {
                        return Fail(string.IsNullOrEmpty(error)
                            ? "Could not reach the sync server."
                            : error);
                    }
                    var signup = await PostJson("/signup", new Dictionary<string, object>
                    {
                        ["username"] = desktopUser.Trim(),
                        ["authHash"] = authHex
                    });
                    if (signup == null || !IsOk(signup))
                    {
                        return Fail(signup?["error"]?.GetValue<string>() ?? "Cloud sign-up failed.");
                    }
                    created = true;
                    token = signup["token"]?.GetValue<string>() ?? "";
                }

                if (string.IsNullOrEmpty(token))
                {
                    return Fail("Sync server did not issue a session token.");
                }

                lock (_gate)
                {
                    _state = new CloudState
                    {
                        Username = nameLower,
                        LinkedDesktopUser = desktopUser,
                        Token = token,
                        EncKey = Convert.ToBase64String(encKey),
                        LastError = "",
                        TombstonesJson = "{}"   // fresh link: the merge below re-derives deletions from the cloud log
                    };
                }
                SaveState();
                StartPullLoop();

                // First merge: whatever is already in the cloud (e.g. pushed
                // from a browser earlier) unions with the desktop database.
                // Desktop rows win on conflicts — it is the data's origin.
                if (cloudBlobWrapper != null)
                {
                    MergeCloudIntoDesktop(cloudBlobWrapper, cloudNewer: false);
                }

                // Stamp the server state we just consumed so the first sync's
                // pull does not re-merge the same blob with "cloud wins" and
                // override the desktop-wins merge above.
                lock (_gate)
                {
                    _state.LastServerUpdatedAt = serverUpdatedAt ?? "";
                    SaveStateLocked();
                }

                await SyncNowAsync();

                return JsonSerializer.Serialize(new { ok = true, created });
            }
            catch (Exception ex)
            {
                return Fail(Friendly(ex));
            }
        }

        /// <summary>
        /// Links the signed-in desktop account to a cloud account created with
        /// Google sign-in. The worker's Google flow (GoogleAuth/LoginWindow)
        /// already created the cloud account and returned its bearer token;
        /// the AES key is derived from the Google account id exactly like the
        /// web edition, so both apps read the same encrypted blob.
        /// </summary>
        public async Task<string> LinkGoogleSessionAsync(string cloudUsername, string token, byte[] encKey)
        {
            var desktopUser = CurrentDesktopUsername();
            if (string.IsNullOrEmpty(desktopUser)) return Fail("No desktop account is signed in.");
            if (string.IsNullOrEmpty(cloudUsername)) return Fail("Google did not share an email address.");
            if (string.IsNullOrEmpty(token)) return Fail("The cloud session is missing.");
            if (encKey == null || encKey.Length != 32) return Fail("Invalid encryption key.");

            try
            {
                var nameLower = cloudUsername.Trim().ToLowerInvariant();
                JsonObject? cloudBlobWrapper = null;
                string? serverUpdatedAt = null;

                var getRes = await CloudApi(HttpMethod.Get, "/data", token);
                if (getRes != null && IsOk(getRes))
                {
                    if (getRes["blob"] is JsonValue bv && bv.TryGetValue<string>(out var blobStr) && !string.IsNullOrEmpty(blobStr))
                    {
                        cloudBlobWrapper = DecodeBlob(blobStr, encKey);
                    }
                    if (getRes["updatedAt"] is JsonValue uv && uv.TryGetValue<string>(out var upStr))
                    {
                        serverUpdatedAt = upStr;
                    }
                }

                lock (_gate)
                {
                    _state = new CloudState
                    {
                        Username = nameLower,
                        LinkedDesktopUser = desktopUser,
                        Token = token,
                        EncKey = Convert.ToBase64String(encKey),
                        LastError = "",
                        TombstonesJson = "{}"
                    };
                }
                SaveState();
                StartPullLoop();

                // First merge: whatever is already in the cloud (e.g. pushed
                // from the browser earlier) unions with the desktop database.
                if (cloudBlobWrapper != null)
                {
                    MergeCloudIntoDesktop(cloudBlobWrapper, cloudNewer: false);
                }

                lock (_gate)
                {
                    _state.LastServerUpdatedAt = serverUpdatedAt ?? "";
                    SaveStateLocked();
                }

                await SyncNowAsync();
                return JsonSerializer.Serialize(new { ok = true });
            }
            catch (Exception ex)
            {
                return Fail(Friendly(ex));
            }
        }

        /// <summary>
        /// Removes the cloud link from this machine. The encrypted copy on the
        /// server is left in place; linking again re-merges it.
        /// </summary>
        public Task<string> Disable()
        {
            lock (_gate)
            {
                _state = new CloudState();
            }
            SaveState();
            StopTimers();
            return Task.FromResult(JsonSerializer.Serialize(new { ok = true }));
        }

        // ------------------------------------------------------------- sync

        /// <summary>Pull → merge → push, once. Returns JSON { ok, error?, note? }.</summary>
        public async Task<string> SyncNowAsync()
        {
            if (_busy)
            {
                return JsonSerializer.Serialize(new { ok = true, note = "Sync already running." });
            }
            if (string.IsNullOrEmpty(_state.Token) || !IsEnabledForCurrentUser)
            {
                return Fail("Cloud sync is not enabled.");
            }

            _busy = true;
            _syncInProgress = true;   // keep SaveTable-triggered pushes quiet
            try
            {
                var getRes = await CloudApi(HttpMethod.Get, "/data", _state.Token);
                if (getRes == null || !IsOk(getRes))
                {
                    var err = getRes?["error"]?.GetValue<string>() ?? "Could not reach the sync server.";
                    SetError(err);
                    return Fail(err);
                }

                string? serverUpdatedAt = getRes["updatedAt"]?.GetValue<string>();
                bool cloudChanged = !string.IsNullOrEmpty(serverUpdatedAt)
                    && serverUpdatedAt != _state.LastServerUpdatedAt;

                // Only decrypt when the server's copy actually moved: an idle
                // tick is just a timestamp comparison, so the pull loop can run
                // every minute without paying AES-GCM + JSON-merge on data this
                // device already holds.
                string? pulledFp = null;
                if (cloudChanged
                    && getRes["blob"] is JsonValue bv && bv.TryGetValue<string>(out var blobStr) && !string.IsNullOrEmpty(blobStr))
                {
                    var mergeErr = MergeServerSnapshot(blobStr, serverUpdatedAt, out pulledFp);
                    if (mergeErr != null)
                    {
                        return Fail(mergeErr);
                    }
                }

                // Always finish with a push so the server converges to the union.
                // (PushAsync persists the in-flight tombstone log on success, so
                // deletions we pushed also guard this device from now on.) When
                // the pull above already produced byte-identical content the
                // upload is skipped - the cloud holds this union already.
                if (await PushAsync(pulledFp))
                {
                    // Pull-on-save: our upload landed, so check whether a reply
                    // from the phone crossed it while we were saving.
                    await PullOnSaveAsync();
                }

                lock (_gate)
                {
                    _state.LastError = "";
                    SaveStateLocked();
                }
                return JsonSerializer.Serialize(new { ok = true });
            }
            catch (Exception ex)
            {
                SetError(Friendly(ex));
                return Fail(Friendly(ex));
            }
            finally
            {
                _busy = false;
                _syncInProgress = false;
            }
        }

        /// <summary>
        /// Decodes one server snapshot and merges it into the desktop database
        /// (union by id, cloud wins conflicts), adopts the payload's tombstones
        /// into the persistent log and remembers the server stamp. Returns null
        /// on success, or the message to surface when the blob cannot be read
        /// with this device's key (the password-change case also records itself
        /// as the service error). <paramref name="payloadFp"/> receives the
        /// fingerprint of the merged plaintext, so a caller can tell whether the
        /// local union still differs from what the server already holds.
        /// </summary>
        private string? MergeServerSnapshot(string blobStr, string? serverUpdatedAt, out string? payloadFp)
        {
            payloadFp = null;
            var encKey = CurrentEncKey();
            if (encKey == null)
            {
                return "Encryption key missing — disable and re-enable sync.";
            }
            var payload = DecodeBlob(blobStr, encKey);
            if (payload == null)
            {
                SetError("Cloud password changed on another device - Disable, then Enable with your current cloud password to re-link.");
                return "Cloud password changed on another device - Disable, then Enable with your current cloud password to re-link.";
            }
            payloadFp = Fingerprint(payload);
            lock (_gate)
            {
                MergeCloudIntoDesktop(payload, cloudNewer: true);
                _state.LastPullAt = Now();
                _state.PendingReload = true;   // dashboard should re-read the DB

                if (!string.IsNullOrEmpty(serverUpdatedAt))
                {
                    _state.LastServerUpdatedAt = serverUpdatedAt;
                }
                // Cloud deletions merge in above; adopt them into the
                // persistent log too so local rows cannot resurrect them.
                var pulled = TombstonesFromPayload(payload);
                if (pulled.Count > 0)
                {
                    var tombs = TombstonesFromJson(_state.TombstonesJson);
                    foreach (var grp in pulled)
                    {
                        foreach (var kv in grp.Value)
                        {
                            RecordTombstone(tombs, grp.Key, kv.Key, kv.Value);
                        }
                    }
                    _state.TombstonesJson = TombstonesToJson(tombs);
                    SaveStateLocked();
                }
            }
            return null;
        }

        /// <summary>
        /// Pull-on-save: runs the moment an upload actually reached the server.
        /// It peeks at the meta sidecar (one ~50-byte read instead of the whole
        /// blob) and, when the stamp is already past our own write - a reply
        /// from another device crossed our push while it was in flight - pulls
        /// that reply and pushes the resulting union, so a desktop save and the
        /// phone's reply converge inside this one round trip instead of after
        /// the next long-poll wake-up. Deliberately bounded to one follow-up
        /// pull+push; later changes stay the parked /data/wait's job. A silent
        /// no-op when nothing moved, when the worker predates /data/meta, or
        /// when offline: a failed peek must never turn a successful save into
        /// an error, and the strictly-newer stamp check keeps a stale edge read
        /// from re-merging older data.
        /// </summary>
        /// <summary>
        /// Reads the meta sidecar's stamp - one tiny read, never the blob - or
        /// null when the worker predates /data/meta, the read fails, or there
        /// is no stamp to report. Three misses in a row disable the peek for
        /// this session, so an older server is not charged for it on every save
        /// or every wake.
        /// </summary>
        private async Task<string?> ReadMetaStampAsync()
        {
            if (!_metaSupported) return null;
            var meta = await CloudApi(HttpMethod.Get, "/data/meta", _state.Token);
            if (meta == null || !IsOk(meta))
            {
                // Older worker (404) or a fault.
                if (Interlocked.Increment(ref _metaStrikes) >= 3) _metaSupported = false;
                return null;
            }
            Interlocked.Exchange(ref _metaStrikes, 0);
            return meta["updatedAt"] is JsonValue mv && mv.TryGetValue<string>(out var stamp) ? stamp : null;
        }

        private async Task PullOnSaveAsync()
        {
            try
            {
                var metaStamp = await ReadMetaStampAsync();
                if (string.IsNullOrEmpty(metaStamp)) return;   // old worker, fault, or no stamp

                string mine;
                lock (_gate) { mine = _state.LastServerUpdatedAt ?? ""; }
                if (!StampIsNewer(metaStamp, mine)) return;   // nobody replied: we are converged

                var getRes = await CloudApi(HttpMethod.Get, "/data", _state.Token);
                if (getRes == null || !IsOk(getRes)) return;
                string? serverUpdatedAt = null;
                if (getRes["updatedAt"] is JsonValue guv && guv.TryGetValue<string>(out var gs)) serverUpdatedAt = gs;
                // Re-check against our own stamp: a slow or stale edge can hand
                // back what we already hold, which must not be re-merged.
                if (!StampIsNewer(serverUpdatedAt, mine)) return;
                if (!(getRes["blob"] is JsonValue pbv && pbv.TryGetValue<string>(out var blobStr) && !string.IsNullOrEmpty(blobStr))) return;

                var mergeErr = MergeServerSnapshot(blobStr, serverUpdatedAt, out var pulledFp);
                if (mergeErr != null) return;   // already surfaced by the merge

                await PushAsync(pulledFp);      // upload the union only if it differs
            }
            catch
            {
                // Best effort only: the parked waiter and the pull timer still
                // deliver anything this peek did not catch.
            }
        }

        /// <summary>
        /// True when <paramref name="candidate"/> is a strictly newer server
        /// stamp than this device's own. Stamps are UTC ISO-8601, so ordinal
        /// comparison is chronological; an equal or older value (a stale edge
        /// read, or our own write coming back) is never somebody else's reply.
        /// </summary>
        internal static bool StampIsNewer(string? candidate, string? ownStamp)
        {
            if (string.IsNullOrEmpty(candidate)) return false;
            if (string.IsNullOrEmpty(ownStamp)) return true;   // no baseline of our own yet
            return string.CompareOrdinal(candidate, ownStamp) > 0;
        }

        /// <summary>
        /// Called by the dashboard after it reloaded in response to PendingReload,
        /// so the flag does not trigger another reload.
        /// </summary>
        public void AcknowledgeReload()
        {
            lock (_gate)
            {
                if (_state.PendingReload)
                {
                    _state.PendingReload = false;
                    SaveStateLocked();
                }
            }
        }

        /// <summary>Debounced push after a local save (called from DbBridge).</summary>
        public void SchedulePush()
        {
            if (string.IsNullOrEmpty(_state.Token) || !IsEnabledForCurrentUser) return;
            if (_syncInProgress) return;

            lock (_pushLock)
            {
                if (_pushTimer == null)
                {
                    _pushTimer = new System.Timers.Timer(PushDebounceMs) { AutoReset = false };
                    _pushTimer.Elapsed += async (_, _) =>
                    {
                        _pushTimer?.Stop();
                        _pushTimer?.Dispose();
                        _pushTimer = null;
                        if (!_busy && !_syncInProgress)
                        {
                            await SyncNowAsync();
                        }
                    };
                    _pushTimer.Start();
                }
                else
                {
                    _pushTimer.Stop();
                    _pushTimer.Start();
                }
            }
        }

        /// <summary>
        /// Starts the periodic pull loop (after enable / sign-in) and runs one
        /// sync shortly after, so web-side edits made while the app was closed
        /// appear without waiting for the first interval tick.
        /// </summary>
        public void StartPullLoop()
        {
            if (!IsEnabledForCurrentUser) return;
            StopTimers();

            // Tombstones older than the retention window expire so a genuinely
            // re-added id can live again (SQLite reuses ids; web uses Date.now).
            lock (_gate)
            {
                var tombs = TombstonesFromJson(_state.TombstonesJson);
                if (PruneTombstones(tombs, TombstoneRetentionDays) > 0)
                {
                    _state.TombstonesJson = TombstonesToJson(tombs);
                    SaveStateLocked();
                }
            }
            _pullTimer = new System.Timers.Timer(PullIntervalMs) { AutoReset = true };
            _pullTimer.Elapsed += async (_, _) =>
            {
                if (!_busy && !_syncInProgress && IsEnabledForCurrentUser)
                {
                    await SyncNowAsync();
                }
            };
            _pullTimer.Start();
            StartWaitLoop();

            // Kick off an initial catch-up sync shortly after startup.
            Task.Run(async () =>
            {
                await Task.Delay(3_000);
                if (!_busy && !_syncInProgress && IsEnabledForCurrentUser)
                {
                    await SyncNowAsync();
                }
            });
        }

        /// <summary>
        /// Long-polls GET /data/wait: the request stays open until the server's
        /// copy differs from what this device last saw (a push from the web
        /// edition or the phone) or ~20 s pass, and is re-opened immediately
        /// after. A change from another device therefore merges within a couple
        /// of seconds instead of waiting out the pull timer, which stays as the
        /// fallback for older servers and for stretches without network. A wake
        /// caused by THIS device's own upload - the parked request was opened
        /// with the pre-save stamp - is recognised by its stamp and skipped, so
        /// a save never costs a full-blob GET just to learn nothing changed.
        /// </summary>
        private void StartWaitLoop()
        {
            if (!_waitSupported) return;
            _waitCts?.Cancel();
            _waitCts?.Dispose();
            var cts = new CancellationTokenSource();
            _waitCts = cts;
            _ = Task.Run(() => WaitLoopAsync(cts.Token));
        }

        private async Task WaitLoopAsync(CancellationToken ct)
        {
            while (!ct.IsCancellationRequested)
            {
                try
                {
                    if (!IsEnabledForCurrentUser || string.IsNullOrEmpty(_state.Token))
                    {
                        await Task.Delay(5_000, ct);
                        continue;
                    }

                    string since;
                    lock (_gate) { since = _state.LastServerUpdatedAt; }

                    var wait = await CloudApi(HttpMethod.Get,
                        "/data/wait?since=" + Uri.EscapeDataString(since ?? "") + "&timeout=20",
                        _state.Token);

                    if (wait == null || !wait.ContainsKey("changed"))
                    {
                        // The server answered but not with a wait result: either
                        // an older worker (404 "Not found.") or a fault. Three
                        // in a row means the endpoint simply does not exist -
                        // stop long-polling and let the pull timer drive sync.
                        if (Interlocked.Increment(ref _waitStrikes) >= 3)
                        {
                            _waitSupported = false;
                            return;
                        }
                        await Task.Delay(5_000, ct);
                        continue;
                    }
                    Interlocked.Exchange(ref _waitStrikes, 0);

                    if (wait["changed"] is JsonValue cv && cv.TryGetValue<bool>(out var changed) && changed
                        && !_busy && !_syncInProgress && IsEnabledForCurrentUser)
                    {
                        // The parked request carries the pre-save stamp, so our
                        // own upload wakes it too. Check the cheap stamp first:
                        // otherwise every save downloads the whole blob (up to
                        // 4 MB) only for the merge to find nothing new.
                        if (await WakeRequiresSyncAsync(wait))
                        {
                            await SyncNowAsync();
                        }
                    }
                }
                catch (OperationCanceledException)
                {
                    return;
                }
                catch
                {
                    // Offline or the server went away: back off, then try again.
                    // The pull timer keeps syncing regardless.
                    try { await Task.Delay(10_000, ct); }
                    catch (OperationCanceledException) { return; }
                }
            }
        }

        /// <summary>
        /// Decides whether a /data/wait wake is worth a full sync.
        /// <paramref name="wakeStamp"/> is the stamp the wake reply itself
        /// carried; <paramref name="metaStamp"/> answers instead when it did
        /// not. A stamp at or below our own <paramref name="ownStamp"/> is our
        /// own upload echoing back through the parked request - there is
        /// nothing to pull, and the full-blob GET would only conclude "no
        /// change". A newer stamp is another device's reply and must sync.
        /// With no evidence at all we sync anyway: skipping on a guess could
        /// hide a real change, while a stale edge read self-corrects - the
        /// loop re-arms with our current stamp and the next poll sees past it.
        /// </summary>
        internal static bool WakeRequiresSync(string? wakeStamp, string? metaStamp, string? ownStamp)
        {
            var stamp = !string.IsNullOrEmpty(wakeStamp) ? wakeStamp : metaStamp;
            if (string.IsNullOrEmpty(stamp)) return true;
            return StampIsNewer(stamp, ownStamp);
        }

        private async Task<bool> WakeRequiresSyncAsync(JsonObject wait)
        {
            string mine;
            lock (_gate) { mine = _state.LastServerUpdatedAt ?? ""; }

            string? wakeStamp = null;
            if (wait["updatedAt"] is JsonValue uv && uv.TryGetValue<string>(out var ws)) wakeStamp = ws;
            if (!string.IsNullOrEmpty(wakeStamp)) return WakeRequiresSync(wakeStamp, null, mine);

            // Wake reply without a stamp of its own: ask the sidecar - one tiny
            // read - rather than downloading the blob to find out.
            var metaStamp = await ReadMetaStampAsync();
            return WakeRequiresSync(null, metaStamp, mine);
        }

        /// <summary>Call after a desktop sign-in: resumes the link if one exists.</summary>
        public void OnSignedIn(string username)
        {
            if (string.Equals(_state.LinkedDesktopUser, username, StringComparison.OrdinalIgnoreCase)
                && !string.IsNullOrEmpty(_state.Token))
            {
                StartPullLoop();
            }
        }

        /// <summary>
        /// Re-keys the cloud account after a desktop password change: re-encrypts
        /// the cloud blob under the new key and updates the stored auth proof.
        /// Fire-and-forget; failures surface in the Settings status line.
        /// Google accounts have no cloud password: they are left unchanged.
        /// </summary>
        public async Task OnPasswordChangedAsync(string currentPassword, string newPassword)
        {
            if (string.IsNullOrEmpty(_state.Token) || !IsEnabledForCurrentUser) return;
            try
            {
                var nameLower = _state.Username;
                var oldAuth = DeriveAuthHex(nameLower, currentPassword);
                var oldEnc = DeriveEncKey(nameLower, currentPassword);
                var newAuth = DeriveAuthHex(nameLower, newPassword);
                var newEnc = DeriveEncKey(nameLower, newPassword);

                // Re-encrypt the current cloud payload under the new key.
                var getRes = await CloudApi(HttpMethod.Get, "/data", _state.Token);
                JsonObject? payload = null;
                if (getRes != null && IsOk(getRes) &&
                    getRes["blob"] is JsonValue bv && bv.TryGetValue<string>(out var blobStr) &&
                    !string.IsNullOrEmpty(blobStr))
                {
                    payload = DecodeBlob(blobStr, oldEnc);
                    if (payload == null)
                    {
                        // The cloud account is keyed to a different password than
                        // the desktop one. NEVER wipe it with a re-encrypt — leave
                        // the cloud account alone and tell the user.
                        SetError("Cloud account uses a different password — it was left unchanged. Change it from the web edition.");
                        return;
                    }
                }
                var blob = EncodeBlob(payload ?? new JsonObject(), newEnc);

                var put = await CloudApi(HttpMethod.Put, "/data", _state.Token,
                    new Dictionary<string, object> { ["blob"] = blob });
                if (put == null || !IsOk(put))
                {
                    SetError("Cloud re-encrypt after password change failed.");
                    return;
                }

                var pw = await CloudApi(HttpMethod.Post, "/password", _state.Token,
                    new Dictionary<string, object> { ["newAuthHash"] = newAuth });
                if (pw == null || !IsOk(pw))
                {
                    SetError("Cloud password update failed — sign in on the web may need the old password.");
                    return;
                }

                // /password bumped the server's token version, which revoked
                // every token - including this machine's. Sign in again with the
                // new password so the desktop keeps a live token.
                var reauth = await PostJson("/signin", new Dictionary<string, object>
                {
                    ["username"] = nameLower,
                    ["authHash"] = newAuth
                });
                if (reauth != null && IsOk(reauth) &&
                    reauth["token"] is JsonValue tk && tk.TryGetValue<string>(out var newToken))
                {
                    lock (_gate)
                    {
                        _state.Token = newToken;
                    }
                }

                lock (_gate)
                {
                    _state.EncKey = Convert.ToBase64String(newEnc);
                    if (put["updatedAt"] is JsonValue uv && uv.TryGetValue<string>(out var upStr))
                    {
                        _state.LastServerUpdatedAt = upStr;
                    }
                    _state.LastPushAt = Now();
                    _state.LastError = "";
                    SaveStateLocked();
                }
            }
            catch (Exception ex)
            {
                SetError(Friendly(ex));
            }
        }

        // ---------------------------------------------------------- plumbing

        /// <summary>
        /// Uploads the local database. Returns true only when a PUT actually
        /// reached the server - that is what gates pull-on-save, since an idle
        /// sync that uploaded nothing has no reply to catch.
        /// <paramref name="serverFingerprint"/> is the fingerprint of the
        /// payload just pulled: an equal hash means the cloud already holds
        /// exactly this union, so the upload is skipped (and the fingerprint
        /// recorded as ours, so idle syncs stop re-sending identical bytes).
        /// </summary>
        private async Task<bool> PushAsync(string? serverFingerprint = null)
        {
            var bridge = App.Bridge;
            if (bridge == null) return false;

            var encKey = CurrentEncKey();
            if (encKey == null) return false;

            var tables = JsonNode.Parse(bridge.LoadAll()) as JsonObject;
            if (tables == null) return false;

            JsonObject settings = new();
            try
            {
                var s = JsonNode.Parse(bridge.LoadSettings()) as JsonObject;
                if (s != null) settings = s;
            }
            catch { /* settings are optional */ }

            var payload = new JsonObject
            {
                ["schema"] = SupportedSchema,               // schema gate on the receiving side
                ["clientVersion"] = UpdateService.CurrentVersion,
                ["tables"] = tables,
                ["settings"] = settings
            };

            // Carry the deletion log inside the encrypted payload: rows removed
            // here must stay deleted on every device (union merges honor it).
            List<KeyValuePair<string, Dictionary<long, string>>> session;
            lock (_sessionGate)
            {
                session = _sessionTombstones.ToList();
                _sessionTombstones = new Dictionary<string, Dictionary<long, string>>();
            }

            lock (_gate)
            {
                var tombs = TombstonesFromJson(_state.TombstonesJson);
                foreach (var grp in session)
                {
                    foreach (var kv in grp.Value)
                    {
                        RecordTombstone(tombs, grp.Key, kv.Key, kv.Value);
                    }
                }
                PruneTombstones(tombs, TombstoneRetentionDays);
                payload["tombstones"] = TombstonesToJson(tombs);
                _tombstonesInFlight = payload["tombstones"]!.GetValue<string>();
            }

            // Skip the upload when the local payload is byte-identical to what
            // we pushed last time — otherwise every sync round-trips a PUT and
            // the other device re-applies + re-pushes forever.
            var fingerprint = Fingerprint(payload);
            lock (_gate)
            {
                if (!string.IsNullOrEmpty(_state.LastPushFingerprint) && fingerprint == _state.LastPushFingerprint)
                {
                    return false;
                }
                if (serverFingerprint != null && fingerprint == serverFingerprint)
                {
                    // The cloud already holds this exact union - we just pulled
                    // it - so there is nothing to upload. Remember it as our
                    // last push so the next idle sync agrees.
                    _state.LastPushFingerprint = fingerprint;
                    SaveStateLocked();
                    return false;
                }
            }

            var blob = EncodeBlob(payload, encKey);

            var put = await CloudApi(HttpMethod.Put, "/data", _state.Token,
                new Dictionary<string, object> { ["blob"] = blob });
            if (put != null && IsOk(put))
            {
                lock (_gate)
                {
                    _state.LastPushAt = Now();
                    _state.LastPushFingerprint = fingerprint;
                    _state.TombstonesJson = _tombstonesInFlight;   // server now holds this deletion log
                    if (put["updatedAt"] is JsonValue uv && uv.TryGetValue<string>(out var upStr))
                    {
                        _state.LastServerUpdatedAt = upStr;
                    }
                    SaveStateLocked();
                }
                return true;
            }
            else
            {
                // Push failed: give the session deletions back so the next
                // push still carries them (they were drained above).
                lock (_sessionGate)
                {
                    var failed = TombstonesFromJson(_tombstonesInFlight);
                    foreach (var grp in session)
                    {
                        foreach (var kv in grp.Value)
                        {
                            RecordTombstone(failed, grp.Key, kv.Key, kv.Value);
                        }
                    }
                    _sessionTombstones = failed;
                }
                SetError(put?["error"]?.GetValue<string>() ?? "Cloud push failed.");
                return false;
            }
        }

        /// <summary>Stable content hash of a sync payload (change detection).</summary>
        internal static string Fingerprint(JsonObject payload)
        {
            return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(payload.ToJsonString()))).ToLowerInvariant();
        }

        /// <summary>
        /// Merges a decrypted cloud payload into the desktop SQLite database,
        /// table by table, unioning rows by id. When <paramref name="cloudNewer"/>
        /// is true, cloud rows win conflicts; otherwise local rows win.
        /// The deletion log guarding the merge is the UNION of this machine's
        /// persistent tombstones and the payload's, so a stale device pushing
        /// an old snapshot (no tombstones) still cannot resurrect deleted rows.
        /// Changed tables are written back through DbBridge.SaveTable.
        /// </summary>
        private void MergeCloudIntoDesktop(JsonObject cloudPayload, bool cloudNewer)
        {
            var bridge = App.Bridge;
            if (bridge == null) return;

            // Refuse payloads written by a newer schema instead of mis-merging
            // them (mirrors checkSchema in sync-core.js on web/Android).
            int schema = cloudPayload["schema"] is JsonValue sv && sv.TryGetValue<int>(out var s) ? s : 1;
            if (schema > SupportedSchema)
            {
                SetError($"This cloud data was written by a newer version of Maridew Finance (schema {schema}). Update this app before syncing.");
                return;
            }

            JsonObject? cloudTables = cloudPayload["tables"] as JsonObject;
            if (cloudTables == null) return;

            Dictionary<string, Dictionary<long, string>> tombstones;
            lock (_gate)
            {
                tombstones = TombstonesFromJson(_state.TombstonesJson);
            }
            foreach (var grp in TombstonesFromPayload(cloudPayload))
            {
                foreach (var kv in grp.Value)
                {
                    RecordTombstone(tombstones, grp.Key, kv.Key, kv.Value);
                }
            }

            var local = JsonNode.Parse(bridge.LoadAll()) as JsonObject;
            if (local == null) return;

            foreach (var table in TableNames)
            {
                if (!cloudTables.TryGetPropertyValue(table, out var cloudNode) || cloudNode is not JsonArray cloudRows)
                {
                    continue;
                }
                var localRows = local[table] as JsonArray ?? new JsonArray();

                // Tombstoned ids are rows another device deleted; they must
                // NOT ride back in via the union merge.
                JsonArray effectiveCloudRows = cloudRows;
                if (tombstones.TryGetValue(table, out var tableTombs) && tableTombs.Count > 0)
                {
                    effectiveCloudRows = new JsonArray();
                    foreach (var row in cloudRows)
                    {
                        if (row == null) continue;
                        var rid = IdOf(row);
                        if (rid is long ridVal && tableTombs.ContainsKey(ridVal)) continue;
                        effectiveCloudRows.Add(row.DeepClone());
                    }
                }

                var merged = MergeRows(localRows, effectiveCloudRows, cloudNewer,
                    tombstones.TryGetValue(table, out var deleted) ? deleted.Keys : null);
                if (merged == null) continue;   // identical on both sides

                // fromSync: merge-driven writes must NOT be read as user
                // re-adds (which clear tombstones) or new deletions.
                bridge.SaveTable(table, merged.ToJsonString(), fromSync: true);
            }

            // Settings ride the payload too (e.g. the sidebar display name set
            // on another device). Merge per key - cloud wins conflicts, but
            // keys that exist only locally are preserved, mirroring the
            // web/Android shim. Settings arriving from the cloud must NOT
            // trigger another push (loop guard).
            if (cloudPayload["settings"] is JsonObject cloudSettings && cloudSettings.Count > 0)
            {
                Dictionary<string, string> localSettings;
                try
                {
                    localSettings = System.Text.Json.JsonSerializer.Deserialize<Dictionary<string, string>>(bridge.LoadSettings())
                                     ?? new Dictionary<string, string>();
                }
                catch { localSettings = new Dictionary<string, string>(); }

                var mergedSettings = new Dictionary<string, string>(localSettings);
                foreach (var kv in cloudSettings)
                {
                    if (kv.Value is JsonValue v && v.TryGetValue<string>(out var sval))
                    {
                        mergedSettings[kv.Key] = sval;
                    }
                }
                foreach (var kv in mergedSettings)
                {
                    if (!localSettings.TryGetValue(kv.Key, out var cur) || cur != kv.Value)
                    {
                        bridge.SaveSettingWithoutPush(kv.Key, kv.Value);
                    }
                }
            }
        }

        /// <summary>
        /// Union of both row sets by "id"; conflicts go to the newer side.
        /// <paramref name="deletedIds"/> (from the tombstone log) filters out
        /// cloud rows that a device deleted, so they never resurrect.
        /// </summary>
        internal static JsonArray? MergeRows(JsonArray localRows, JsonArray cloudRows, bool cloudNewer, IEnumerable<long>? deletedIds = null)
        {
            var deletedSet = deletedIds != null ? new HashSet<long>(deletedIds) : null;
            var localById = new Dictionary<long, JsonNode?>();
            foreach (var row in localRows)
            {
                if (row != null && IdOf(row) is long id) localById[id] = row;
            }
            var cloudById = new Dictionary<long, JsonNode?>();
            foreach (var row in cloudRows)
            {
                if (row != null && IdOf(row) is long id) cloudById[id] = row;
            }

            var result = new JsonArray();
            bool changed = false;

            // Cloud rows keep their order first.
            foreach (var row in cloudRows)
            {
                if (row == null) continue;
                var id = IdOf(row);
                if (deletedSet != null && id is long delVal && deletedSet.Contains(delVal)) continue;   // tombstoned: stays deleted
                if (id is long idVal && localById.TryGetValue(idVal, out var localRow) && localRow != null)
                {
                    if (JsonNode.DeepEquals(localRow, row))
                    {
                        result.Add(localRow.DeepClone());          // identical on both sides
                    }
                    else
                    {
                        result.Add((cloudNewer ? row : localRow).DeepClone());   // conflict: newer side wins
                        changed = true;
                    }
                }
                else
                {
                    result.Add(row.DeepClone());                    // cloud-only row
                    changed = true;
                }
            }
            // Local-only rows appended — except tombstoned ones: another
            // device deleted them, so they go from here too (delete wins).
            foreach (var row in localRows)
            {
                if (row == null) continue;
                var id = IdOf(row);
                if (id is long idVal)
                {
                    if (deletedSet != null && deletedSet.Contains(idVal))
                    {
                        changed = true;
                        continue;
                    }
                    if (!cloudById.ContainsKey(idVal))
                    {
                        result.Add(row.DeepClone());
                        changed = true;
                    }
                }
            }

            if (!changed && result.Count == localRows.Count) return null;   // nothing to do
            return result;
        }

        // --------------------------------------------------------- tombstones

        internal const int TombstoneRetentionDays = 30;

        // Bump alongside sync-core.js's SUPPORTED_SCHEMA when the encrypted
        // payload layout changes in a way older clients cannot safely merge.
        internal const int SupportedSchema = 2;

        internal static Dictionary<string, Dictionary<long, string>> TombstonesFromJson(string? json)
        {
            var result = new Dictionary<string, Dictionary<long, string>>();
            if (string.IsNullOrEmpty(json)) return result;
            try
            {
                if (JsonNode.Parse(json) is not JsonObject root) return result;
                foreach (var tableProp in root)
                {
                    if (tableProp.Value is not JsonObject ids) continue;
                    var perTable = new Dictionary<long, string>();
                    foreach (var idProp in ids)
                    {
                        if (long.TryParse(idProp.Key, out var tid) && idProp.Value is JsonValue tv)
                        {
                            perTable[tid] = tv.GetValue<string>();
                        }
                    }
                    if (perTable.Count > 0) result[tableProp.Key] = perTable;
                }
            }
            catch { /* corrupt log: start empty; worst case is a resurrection */ }
            return result;
        }

        internal static string TombstonesToJson(Dictionary<string, Dictionary<long, string>> tombstones)
        {
            var root = new JsonObject();
            foreach (var table in tombstones.OrderBy(kv => kv.Key, StringComparer.Ordinal))
            {
                if (table.Value.Count == 0) continue;
                var ids = new JsonObject();
                foreach (var id in table.Value.OrderBy(kv => kv.Key))
                {
                    ids[id.Key.ToString()] = id.Value;
                }
                root[table.Key] = ids;
            }
            return root.ToJsonString();
        }

        /// <summary>Extracts {"table":{"id":deletedAt}} from a sync payload (absent = empty).</summary>
        internal static Dictionary<string, Dictionary<long, string>> TombstonesFromPayload(JsonObject payload)
        {
            return payload.TryGetPropertyValue("tombstones", out var t) && t is JsonObject o
                ? TombstonesFromJson(o.ToJsonString())
                : new Dictionary<string, Dictionary<long, string>>();
        }

        internal static void RecordTombstone(Dictionary<string, Dictionary<long, string>> tombstones, string table, long id, string deletedAt)
        {
            if (!tombstones.TryGetValue(table, out var perTable))
            {
                perTable = new Dictionary<long, string>();
                tombstones[table] = perTable;
            }
            if (!perTable.TryGetValue(id, out var existing) || string.CompareOrdinal(existing, deletedAt) < 0)
            {
                perTable[id] = deletedAt;
            }
        }

        /// <summary>Drops tombstones older than the retention window (rows re-added after it win).</summary>
        internal static int PruneTombstones(Dictionary<string, Dictionary<long, string>> tombstones, int maxAgeDays)
        {
            var cutoff = DateTime.UtcNow.AddDays(-maxAgeDays);
            int removed = 0;
            var staleTables = new List<string>();
            foreach (var table in tombstones.Keys.ToList())
            {
                var perTable = tombstones[table];
                foreach (var id in perTable.Keys.ToList())
                {
                    if (DateTime.TryParse(perTable[id], null, System.Globalization.DateTimeStyles.RoundtripKind, out var at) && at < cutoff)
                    {
                        perTable.Remove(id);
                        removed++;
                    }
                }
                if (perTable.Count == 0) staleTables.Add(table);
            }
            foreach (var t in staleTables) tombstones.Remove(t);
            return removed;
        }

        /// <summary>
        /// Called by DbBridge when a page-driven table replacement removed rows:
        /// the ids become tombstones on the next push so deletions propagate.
        /// </summary>
        public void RecordDeletions(string table, IEnumerable<long> ids)
        {
            var at = Now();
            lock (_sessionGate)
            {
                foreach (var id in ids)
                {
                    RecordTombstone(_sessionTombstones, table, id, at);
                }
            }
        }

        /// <summary>
        /// Called by DbBridge when a save re-introduces a previously deleted id:
        /// the re-add is newer than the tombstone, so the deletion is undone
        /// (both in the pending session log and the persisted one).
        /// </summary>
        public void ClearTombstones(string table, IEnumerable<long> ids)
        {
            var idSet = new HashSet<long>(ids);
            if (idSet.Count == 0) return;
            lock (_sessionGate)
            {
                if (_sessionTombstones.TryGetValue(table, out var sessionTable))
                {
                    foreach (var id in idSet) sessionTable.Remove(id);
                    if (sessionTable.Count == 0) _sessionTombstones.Remove(table);
                }
            }
            lock (_gate)
            {
                var tombs = TombstonesFromJson(_state.TombstonesJson);
                if (tombs.TryGetValue(table, out var persisted))
                {
                    foreach (var id in idSet) persisted.Remove(id);
                    if (persisted.Count == 0) tombs.Remove(table);
                    _state.TombstonesJson = TombstonesToJson(tombs);
                    SaveStateLocked();
                }
            }
        }

        /// <summary>True when a row id is currently tombstoned (deleted) for this table.</summary>
        public bool IsTombstoned(string table, long id)
        {
            lock (_sessionGate)
            {
                if (_sessionTombstones.TryGetValue(table, out var s) && s.ContainsKey(id)) return true;
            }
            lock (_gate)
            {
                var tombs = TombstonesFromJson(_state.TombstonesJson);
                return tombs.TryGetValue(table, out var t) && t.ContainsKey(id);
            }
        }

        private static long? IdOf(JsonNode row)
        {
            if (row is JsonObject obj && obj.TryGetPropertyValue("id", out var idNode) && idNode is JsonValue v)
            {
                if (v.TryGetValue<long>(out var l)) return l;
                if (v.TryGetValue<int>(out var i)) return i;
                if (v.TryGetValue<double>(out var d)) return (long)d;
            }
            return null;
        }

        // ------------------------------------------------------------- crypto

        internal static string DeriveAuthHex(string nameLower, string password)
        {
            var bytes = Pbkdf2(password, Encoding.UTF8.GetBytes("auth|" + nameLower));
            return Convert.ToHexString(bytes).ToLowerInvariant();
        }

        internal static byte[] DeriveEncKey(string nameLower, string password)
        {
            return Pbkdf2(password, Encoding.UTF8.GetBytes("enc|" + nameLower));
        }

        private static byte[] Pbkdf2(string password, byte[] salt)
        {
            using var derive = new Rfc2898DeriveBytes(password, salt, KdfIterations, HashAlgorithmName.SHA256);
            return derive.GetBytes(32);
        }

        /// <summary>AES-256-GCM; output "b64(iv):b64(ciphertext+tag)" like the web.</summary>
        internal static string EncodeBlob(JsonObject payload, byte[] key)
        {
            var plain = Encoding.UTF8.GetBytes(payload.ToJsonString());
            var iv = RandomNumberGenerator.GetBytes(12);
            var cipher = new byte[plain.Length];
            var tag = new byte[16];
            using var aes = new AesGcm(key, 16);
            aes.Encrypt(iv, plain, cipher, tag);
            var combined = new byte[cipher.Length + tag.Length];
            Buffer.BlockCopy(cipher, 0, combined, 0, cipher.Length);
            Buffer.BlockCopy(tag, 0, combined, cipher.Length, tag.Length);
            return Convert.ToBase64String(iv) + ":" + Convert.ToBase64String(combined);
        }

        internal static JsonObject? DecodeBlob(string blob, byte[] key)
        {
            try
            {
                var parts = blob.Split(':');
                if (parts.Length != 2) return null;
                var iv = Convert.FromBase64String(parts[0]);
                var combined = Convert.FromBase64String(parts[1]);
                if (combined.Length < 16) return null;
                var cipher = new byte[combined.Length - 16];
                var tag = new byte[16];
                Buffer.BlockCopy(combined, 0, cipher, 0, cipher.Length);
                Buffer.BlockCopy(combined, cipher.Length, tag, 0, tag.Length);
                var plain = new byte[cipher.Length];
                using var aes = new AesGcm(key, 16);
                aes.Decrypt(iv, cipher, tag, plain);
                return JsonNode.Parse(Encoding.UTF8.GetString(plain)) as JsonObject;
            }
            catch
            {
                return null;
            }
        }

        // ------------------------------------------------------------- HTTP

        private static async Task<JsonObject?> PostJson(string path, Dictionary<string, object> body)
        {
            using var content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
            var res = await Http.PostAsync(SyncServer + path, content);
            return await ToJsonObject(res);
        }

        private static async Task<JsonObject?> CloudApi(HttpMethod method, string path, string? token, Dictionary<string, object>? body = null)
        {
            using var req = new HttpRequestMessage(method, SyncServer + path);
            if (!string.IsNullOrEmpty(token))
            {
                req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            }
            if (body != null)
            {
                req.Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
            }
            var res = await Http.SendAsync(req);
            return await ToJsonObject(res);
        }

        private static async Task<JsonObject?> ToJsonObject(HttpResponseMessage res)
        {
            var text = await res.Content.ReadAsStringAsync();
            try
            {
                return JsonNode.Parse(text) as JsonObject;
            }
            catch
            {
                return new JsonObject { ["ok"] = false, ["error"] = "Bad response from sync server." };
            }
        }

        private static bool IsOk(JsonObject res)
        {
            return res.TryGetPropertyValue("ok", out var okNode)
                && okNode is JsonValue v
                && v.TryGetValue<bool>(out var b)
                && b;
        }

        // ------------------------------------------------------------- state

        private byte[]? CurrentEncKey()
        {
            lock (_gate)
            {
                if (string.IsNullOrEmpty(_state.EncKey)) return null;
                try { return Convert.FromBase64String(_state.EncKey); }
                catch { return null; }
            }
        }

        private void LoadState()
        {
            try
            {
                if (File.Exists(_statePath))
                {
                    var loaded = JsonSerializer.Deserialize<CloudState>(File.ReadAllText(_statePath));
                    if (loaded != null) _state = loaded;
                    // cloudsync.json sits in %LOCALAPPDATA% where any process
                    // running as the same Windows user can read it; DPAPI wraps
                    // the one secret inside (the AES sync key) so it is only
                    // recoverable under THIS Windows profile.
                    _state.EncKey = Unprotect(_state.EncKey);
                }
            }
            catch
            {
                // A corrupt state file just means sync starts disabled.
                _state = new CloudState();
            }
        }

        private void SaveState()
        {
            lock (_gate)
            {
                SaveStateLocked();
            }
        }

        private void SaveStateLocked()
        {
            try
            {
                var copy = JsonSerializer.Deserialize<CloudState>(JsonSerializer.Serialize(_state))!;
                copy.EncKey = Protect(_state.EncKey);   // DPAPI on disk, plaintext only in memory
                File.WriteAllText(_statePath, JsonSerializer.Serialize(copy));
            }
            catch
            {
                // Never break the app over state persistence.
            }
        }

        // DPAPI helpers: empty/no-op-friendly so legacy plaintext files and
        // failures degrade to today's behavior rather than breaking sync.
        private static string Protect(string plain)
        {
            if (string.IsNullOrEmpty(plain)) return plain;
            try
            {
                var bytes = System.Text.Encoding.UTF8.GetBytes(plain);
                var encrypted = System.Security.Cryptography.ProtectedData.Protect(bytes, null, System.Security.Cryptography.DataProtectionScope.CurrentUser);
                return "dpapi:" + Convert.ToBase64String(encrypted);
            }
            catch { return plain; }   // degrade to plaintext rather than fail
        }

        private static string Unprotect(string stored)
        {
            if (string.IsNullOrEmpty(stored) || !stored.StartsWith("dpapi:", StringComparison.Ordinal)) return stored;
            try
            {
                var bytes = Convert.FromBase64String(stored.Substring("dpapi:".Length));
                var plain = System.Security.Cryptography.ProtectedData.Unprotect(bytes, null, System.Security.Cryptography.DataProtectionScope.CurrentUser);
                return System.Text.Encoding.UTF8.GetString(plain);
            }
            catch
            {
                return "";   // unreadable under this profile: re-link sync instead of crashing
            }
        }

        private void StopTimers()
        {
            _pullTimer?.Stop();
            _pullTimer?.Dispose();
            _pullTimer = null;

            _waitCts?.Cancel();
            _waitCts?.Dispose();
            _waitCts = null;
        }

        private void SetError(string message)
        {
            lock (_gate)
            {
                _state.LastError = message;
                SaveStateLocked();
            }
        }

        private static string Fail(string error)
        {
            return JsonSerializer.Serialize(new { ok = false, error });
        }

        private static string Now()
        {
            return DateTime.UtcNow.ToString("o");
        }

        private static string Friendly(Exception ex)
        {
            if (ex is HttpRequestException || ex is TaskCanceledException)
            {
                return "Could not reach the sync server (network?).";
            }
            return ex.Message;
        }
    }
}

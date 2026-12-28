/*!
 * Maridew Finance - Web Bridge
 * ---------------------------------------------------------------------------
 * Lets the SAME dashboard (wwwroot/index.html) run in a plain browser with no
 * desktop host. When the page runs inside WebView2 the real C# bridges exist
 * (window.chrome.webview.hostObjects.*) and this file does nothing at all.
 *
 * In a browser it installs:
 *   - window.maridewDbBridge     (mirrors DbBridge.cs surface)
 *   - window.maridewUpdateBridge (mirrors UpdateService.cs surface)
 *   plus sign-in / create-account and lock-screen overlays so the page's own
 *   auth and auto-lock flows keep working unchanged.
 *
 * Storage: IndexedDB ("maridew-web"), per-user, on-device only. Data never
 * leaves the browser; users can back it up with Export (JSON download) in the
 * Settings tab.
 * ---------------------------------------------------------------------------
 */
(function () {
    'use strict';

    // ---- Activation guard: real desktop host present? Then do nothing. ----
    var host = (window.chrome && window.chrome.webview && window.chrome.webview.hostObjects) || null;
    if (host && (host.dbBridge || host.updateBridge)) { return; }

    // Keep in sync with UpdateService.CurrentVersion (v-bump: release day).
    var WEB_VERSION = '1.0.12';

    // ---- Cloud sync (zero-knowledge). Empty = local-only accounts. ----
    // When set, accounts live on the sync Worker and data is AES-GCM
    // encrypted in THIS browser (PBKDF2-derived key) before upload; the
    // server stores only opaque ciphertext + a login-proof hash.
    var SYNC_SERVER = 'https://maridew-sync.maridew.workers.dev';

    var DB_NAME = 'maridew-web';
    var DB_VERSION = 1;
    var STORE_USERS = 'users';
    var STORE_KV = 'kv';        // settings + session
    var STORE_DATA = 'data';    // per-user table rows

    var TABLES = ['transactions', 'budgets', 'loans', 'savings_goals',
                  'categories', 'savings_transactions', 'loan_transactions', 'accounts'];

    var _dbPromise = null;
    var _currentUserId = 0;
    var _pendingAuthError = null;   // Google sign-in error to show on the auth gate

    // ------------------------------------------------------------------ idb
    function openDb() {
        if (_dbPromise) return _dbPromise;
        _dbPromise = new Promise(function (resolve, reject) {
            var req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = function () {
                var d = req.result;
                if (!d.objectStoreNames.contains(STORE_USERS)) {
                    var users = d.createObjectStore(STORE_USERS, { keyPath: 'id', autoIncrement: true });
                    users.createIndex('usernameLower', 'usernameLower', { unique: true });
                }
                if (!d.objectStoreNames.contains(STORE_KV)) d.createObjectStore(STORE_KV, { keyPath: 'k' });
                if (!d.objectStoreNames.contains(STORE_DATA)) d.createObjectStore(STORE_DATA, { keyPath: 'k' });
            };
            req.onsuccess = function () { resolve(req.result); };
            req.onerror = function () { reject(req.error); };
        });
        return _dbPromise;
    }

    function tx(store, mode, fn) {
        return openDb().then(function (d) {
            return new Promise(function (resolve, reject) {
                var t = d.transaction(store, mode);
                var s = t.objectStore(store);
                var out;
                try { out = fn(s); } catch (e) { reject(e); return; }
                t.oncomplete = function () { resolve(out && out._req ? out._req.result : out); };
                t.onerror = function () { reject(t.error); };
                t.onabort = function () { reject(t.error); };
            });
        });
    }
    function req(r) { return { _req: r }; }

    function dbGet(store, key) { return tx(store, 'readonly', function (s) { return req(s.get(key)); }); }
    function dbPut(store, value) { return tx(store, 'readwrite', function (s) { return req(s.put(value)); }); }
    function dbDelete(store, key) { return tx(store, 'readwrite', function (s) { return req(s['delete'](key)); }); }

    function dataKey(uid, table) { return uid + ':' + table; }
    function settingsKey(uid) { return uid + ':settings'; }
    function tombstonesKey(uid) { return uid + ':tombstones'; }   // {"table":{"id":deletedAtIso}}

    function requireUser() {
        if (!_currentUserId) throw new Error('No user is signed in.');
        return _currentUserId;
    }

    // Every entry point that needs the session awaits its restore first.
    function withUser(fn) {
        return sessionReady().then(requireUser).then(fn);
    }

    function fail(msg) { return JSON.stringify({ ok: false, error: msg }); }

    // ------------------------------------------------------------- tombstones
    // Deletion log so removed rows stay removed on every device: union merges
    // skip tombstoned ids, and the log rides inside the encrypted payload.
    var TOMBSTONE_RETENTION_DAYS = 30;

    // Pure merge/tombstone/schema logic lives in sync-core.js so the shipped
    // merge code and the tested merge code are literally the same file.
    var Core = window.MaridewSyncCore;
    var recordTombstones = Core.recordTombstones;
    var mergeTombstones = Core.mergeTombstones;
    var pruneTombstones = Core.pruneTombstones;
    var tombstonedIds = Core.tombstonedIds;
    var mergeRowsById = Core.mergeRowsById;

    function getTombstones(uid) {
        return dbGet(STORE_KV, tombstonesKey(uid)).then(function (row) {
            return (row && row.v) || {};
        });
    }
    function putTombstones(uid, tombs) {
        return dbPut(STORE_KV, { k: tombstonesKey(uid), v: tombs });
    }

    // --------------------------------------------------------------- crypto
    function bytesToHex(b) {
        var s = '';
        for (var i = 0; i < b.length; i++) s += (b[i] >>> 4).toString(16) + (b[i] & 15).toString(16);
        return s;
    }
    function hexToBytes(h) {
        var out = new Uint8Array(h.length / 2);
        for (var i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
        return out;
    }
    function concatBytes(a, b) {
        var out = new Uint8Array(a.length + b.length);
        out.set(a, 0); out.set(b, a.length);
        return out;
    }

    // SHA-256 stretch (8 rounds). Browser edition only; desktop uses
    // Rfc2899/PBKDF2 in AuthService.cs. Requires a secure context (https),
    // which any real host (GitHub Pages) provides; falls back on file://.
    function hashPassword(password, saltHex) {
        var salt = hexToBytes(saltHex);
        var enc = new TextEncoder();
        if (!(window.crypto && window.crypto.subtle)) {
            // file:// fallback: still salted, but not cryptographic. The
            // browser warns loudly enough about local files; data stays local.
            var h = 5381;
            var s = password + '|' + saltHex;
            for (var i = 0; i < s.length; i++) { h = ((h << 5) + h + s.charCodeAt(i)) | 0; }
            return Promise.resolve('fb$' + (h >>> 0).toString(16) + '$' + s.length);
        }
        var p = enc.encode(password);
        function round(input) {
            return window.crypto.subtle.digest('SHA-256', concatBytes(input, salt))
                .then(function (buf) { return new Uint8Array(buf); });
        }
        var chain = round(p);
        for (var r = 1; r < 8; r++) {
            (function () { var prev = chain; chain = prev.then(round); })();
        }
        return chain.then(function (finalBytes) { return bytesToHex(finalBytes); });
    }

    function newSalt() {
        var b = new Uint8Array(16);
        if (window.crypto && window.crypto.getRandomValues) {
            window.crypto.getRandomValues(b);
        } else {
            for (var i = 0; i < b.length; i++) b[i] = Math.floor(Math.random() * 256);
        }
        return bytesToHex(b);
    }

    // ------------------------------------------------- cloud sync helpers
    // Two keys from one password: authHex proves identity to the server;
    // encKey never leaves this browser and encrypts every uploaded byte.
    function deriveCloudKeys(username, password) {
        var enc = new TextEncoder();
        var name = String(username || '').trim().toLowerCase();
        return crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits', 'deriveKey'])
            .then(function (baseKey) {
                return Promise.all([
                    crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('auth|' + name), iterations: 150000 }, baseKey, 256),
                    crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('enc|' + name), iterations: 150000 }, baseKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
                ]);
            }).then(function (res) {
                return { authHex: bytesToHex(new Uint8Array(res[0])), encKey: res[1] };
            });
    }

    function b64(bytes) {
        var s = '';
        new Uint8Array(bytes).forEach(function (b) { s += String.fromCharCode(b); });
        return btoa(s);
    }
    function unb64(str) {
        var s = atob(str), out = new Uint8Array(s.length);
        for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
        return out;
    }
    function encryptPayload(encKey, obj) {
        var iv = crypto.getRandomValues(new Uint8Array(12));
        var data = new TextEncoder().encode(JSON.stringify(obj));
        return crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, encKey, data)
            .then(function (ct) { return b64(iv) + ':' + b64(ct); });
    }
    function decryptPayload(encKey, blob) {
        var parts = String(blob).split(':');
        if (parts.length !== 2) return Promise.reject(new Error('Bad blob.'));
        return crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(parts[0]) }, encKey, unb64(parts[1]))
            .then(function (pt) { return JSON.parse(new TextDecoder().decode(pt)); });
    }

    function cloudApi(path, opts) {
        return fetch(SYNC_SERVER + path, Object.assign({ headers: { 'Content-Type': 'application/json' } }, opts || {}))
            .then(function (r) { return r.json()['catch'](function () { return { ok: false, error: 'Bad response from sync server.' }; }); });
    }
    function getCloudToken(uid) { return dbGet(STORE_KV, 'cloudtoken:' + uid).then(function (row) { return (row && row.token) || null; }); }
    function saveCloudToken(uid, token) { return token ? dbPut(STORE_KV, { k: 'cloudtoken:' + uid, token: token }) : dbDelete(STORE_KV, 'cloudtoken:' + uid); }
    function getCloudEncKey(uid) { return dbGet(STORE_KV, 'cloudenc:' + uid).then(function (row) { return (row && row.key) || null; }); }

    // Local shell user so the app works offline; real validation is the
    // server's. salt='cloud' marks accounts whose password is cloud-checked.
    function getOrCreateLocalUser(username) {
        return findUserByName(username).then(function (u) {
            if (u) return u;
            return openDb().then(function (d) {
                return new Promise(function (resolve, reject) {
                    var t = d.transaction(STORE_USERS, 'readwrite');
                    var r = t.objectStore(STORE_USERS).add({
                        username: username, usernameLower: username.toLowerCase(),
                        salt: 'cloud', hash: 'cloud', createdAt: new Date().toISOString()
                    });
                    r.onsuccess = function () { resolve({ id: r.result, username: username }); };
                    r.onerror = function () { reject(r.error); };
                });
            });
        });
    }

    function markUserCloud(uid, authHex) {
        return openDb().then(function (d) {
            return new Promise(function (resolve, reject) {
                var t = d.transaction(STORE_USERS, 'readwrite');
                var r = t.objectStore(STORE_USERS).get(uid);
                r.onsuccess = function () {
                    var u = r.result;
                    if (u) { u.salt = 'cloud'; u.authHash = authHex; t.objectStore(STORE_USERS).put(u); }
                    resolve();
                };
                r.onerror = function () { reject(r.error); };
            });
        });
    }

    function applyCloudPayload(uid, payload) {
        var schemaErr = Core.checkSchema(payload);
        if (schemaErr) return Promise.reject(new Error(schemaErr));
        var fp = JSON.stringify(payload && payload.tables);
        var incomingTombs = (payload && payload.tombstones) || {};
        var readOps = TABLES.map(function (tb) {
            return dbGet(STORE_DATA, dataKey(uid, tb)).then(function (row) { return { tb: tb, rows: (row && row.rows) || [] }; });
        });
        return Promise.all(readOps).then(function (locals) {
            return getTombstones(uid).then(function (localTombs) {
                var mergedTombs = mergeTombstones(JSON.parse(JSON.stringify(localTombs)), incomingTombs);
                pruneTombstones(mergedTombs, TOMBSTONE_RETENTION_DAYS);
                var changed = false;
                var ops = locals.map(function (t) {
                    var cloudRows = (payload.tables && payload.tables[t.tb]) || [];
                    var merged = mergeRowsById(t.rows, cloudRows, mergedTombs[t.tb] || {});
                    if (JSON.stringify(merged) !== JSON.stringify(t.rows)) changed = true;
                    return dbPut(STORE_DATA, { k: dataKey(uid, t.tb), rows: merged });
                });
                ops.push(putTombstones(uid, mergedTombs));
                if (payload.settings) {
                    ops.push(dbGet(STORE_KV, settingsKey(uid)).then(function (row) {
                        var cur = (row && row.v) || {};
                        // Merge per key: cloud wins conflicts, but keys that
                        // exist only locally (saved between pulls) survive.
                        // Wholesale replacement used to wipe them.
                        var merged = {};
                        var k;
                        for (k in cur) merged[k] = cur[k];
                        for (k in payload.settings) merged[k] = payload.settings[k];
                        if (JSON.stringify(cur) !== JSON.stringify(merged)) {
                            changed = true;
                            return dbPut(STORE_KV, { k: settingsKey(uid), v: merged });
                        }
                    }));
                }
                return Promise.all(ops).then(function () {
                    _lastAppliedFp = fp;    // stop re-processing this exact payload
                    return changed;
                });
            });
        });
    }

    function pullCloudData(uid, encKey) {
        return getCloudToken(uid).then(function (token) {
            if (!token) return;
            return cloudApi('/data', { headers: { Authorization: 'Bearer ' + token } }).then(function (res) {
                if (res && res.ok && res.updatedAt) _lastUpdatedAt = res.updatedAt;
                if (!res.ok || !res.blob) return;
                return decryptPayload(encKey, res.blob).then(function (payload) {
                    return applyCloudPayload(uid, payload);
                });
            });
        })['catch'](function () { /* offline: local cache stands */ });
    }

    var _pushTimer = null;
    var _lastAppliedFp = null;   // payload fingerprint already merged/applied
    var _lastUpdatedAt = null;   // server stamp this client has already absorbed

    // The sync worker rejects uploads above 4 MB; surface a warning well
    // before that so users can archive instead of hitting a hard failure.
    function blobSizeWarning(blob) {
        if (!blob || blob.length <= Core.BLOB_SOFT_LIMIT_BYTES) return null;
        return 'Cloud data is ' + (blob.length / 1000000).toFixed(1) + ' MB — nearing the sync server\'s size limit. Consider archiving old entries.';
    }

    function scheduleCloudPush() {
        if (!SYNC_SERVER) return;
        if (_pushTimer) clearTimeout(_pushTimer);
        _pushTimer = setTimeout(syncAllToCloud, 2500);
    }

    // Change notification: /data/wait holds the request open until the server's
    // copy differs from `since` (another device pushed) or ~20 s pass, and the
    // caller re-opens it right away - so a save elsewhere lands in seconds
    // instead of waiting out a polling interval. Resolves to { ok, changed,
    // updatedAt }; null when there is no session yet, or { ok: false } from a
    // server that predates the endpoint (callers then fall back to polling).
    function waitForCloudChange(uid, since, timeoutSec) {
        if (!SYNC_SERVER) return Promise.resolve(null);
        return getCloudToken(uid).then(function (token) {
            if (!token) return null;
            return cloudApi('/data/wait?since=' + encodeURIComponent(since || '') + '&timeout=' + (timeoutSec || 20),
                { headers: { Authorization: 'Bearer ' + token } });
        })['catch'](function () { return { ok: false, network: true }; });
    }
    // One full cloud round trip for the signed-in user: pull-merge first, then
    // push local tables + settings + tombstones. Only runs when triggered by a
    // save or an explicit sync - use headlessSync() for the timer-driven
    // background path (it skips the upload when nothing changed).
    function syncAllToCloud() {
        if (!SYNC_SERVER || !_currentUserId) return Promise.resolve();
        var uid = _currentUserId;
        return getCloudToken(uid).then(function (token) {
            if (!token) return;
            return dbBridge.LoadAll().then(function (allJson) {
                return dbGet(STORE_KV, settingsKey(uid)).then(function (row) {
                    return getTombstones(uid).then(function (tombs) {
                        var payload = { schema: Core.SUPPORTED_SCHEMA, clientVersion: WEB_VERSION, tables: JSON.parse(allJson), settings: (row && row.v) || {}, tombstones: pruneTombstones(tombs, TOMBSTONE_RETENTION_DAYS) };
                        return getCloudEncKey(uid).then(function (encKey) {
                            if (!encKey) return;
                            // Pull-merge BEFORE pushing: this browser's snapshot may be
                            // stale (rows deleted here can still exist in the cloud from
                            // another device). Merging first prevents resurrecting them.
                            return cloudApi('/data', { headers: { Authorization: 'Bearer ' + token } }).then(function (cur) {
                                if (cur && cur.ok && cur.updatedAt) _lastUpdatedAt = cur.updatedAt;
                                if (cur && cur.ok && cur.blob) {
                                    return decryptPayload(encKey, cur.blob).then(function (cloudPayload) {
                                        return applyCloudPayload(uid, cloudPayload).then(function () {
                                            return Promise.all([dbBridge.LoadAll(), getTombstones(uid)]).then(function (results) {
                                                payload.tables = JSON.parse(results[0]);
                                                payload.tombstones = pruneTombstones(results[1], TOMBSTONE_RETENTION_DAYS);
                                            });
                                        });
                                    });
                                }
                            }).then(function () {
                                return encryptPayload(encKey, payload).then(function (blob) {
                                    var sizeWarn = blobSizeWarning(blob);
                                    if (sizeWarn) console.warn('[maridew] ' + sizeWarn);
                                    return cloudApi('/data', { method: 'PUT', headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify({ blob: blob }) }).then(function (res) {
                                        if (res && res.ok) {
                                            _lastAppliedFp = JSON.stringify(payload.tables);   // server now holds exactly this
                                            _lastUpdatedAt = res.updatedAt || _lastUpdatedAt;  // don't notify ourselves of our own push
                                        }
                                    });
                                });
                            });
                        });
                    });
                });
            });
        })['catch'](function () { /* offline; retried on next save */ });
    }
    // Same round trip as syncAllToCloud, but returns a JSON-able summary and
    // pushes ONLY when the local tables differ from the cloud payload just
    // pulled - so a timer (Android background service) can call it every few
    // minutes without bumping updatedAt for every other device while idle.
    // No SYNC_SERVER/_currentUserId guard: callers resolve the uid themselves.
    function headlessSync(uid, opts) {
        var doPull = !(opts && opts.pull === false);
        return getCloudToken(uid).then(function (token) {
            if (!token) return { ok: false, reason: 'no-token' };
            return getCloudEncKey(uid).then(function (encKey) {
                if (!encKey) return { ok: false, reason: 'no-key' };
                return cloudApi('/data', { headers: { Authorization: 'Bearer ' + token } }).then(function (res) {
                    if (!res.ok) return { ok: false, reason: 'http' };
                    if (res.updatedAt) _lastUpdatedAt = res.updatedAt;
                    var cloudPayload = null;
                    var pullStep = (res.blob && doPull
                        ? decryptPayload(encKey, res.blob).then(function (p) { cloudPayload = p; return applyCloudPayload(uid, p); })
                        : Promise.resolve(false));
                    return pullStep.then(function (pulledChanged) {
                        return dbBridge.LoadAll().then(function (allJson) {
                            // After the merge, local == union(local, cloud); equal
                            // fingerprints mean the cloud already holds exactly
                            // what we have, so there is nothing to upload.
                            var localFp = allJson;
                            if (cloudPayload && localFp === JSON.stringify(cloudPayload.tables)) {
                                return { ok: true, pushed: false, changed: !!pulledChanged, updatedAt: res.updatedAt || null };
                            }
                            return dbGet(STORE_KV, settingsKey(uid)).then(function (row) {
                                return getTombstones(uid).then(function (tombs) {
                                    var payload = { schema: Core.SUPPORTED_SCHEMA, clientVersion: WEB_VERSION, tables: JSON.parse(allJson), settings: (row && row.v) || {}, tombstones: pruneTombstones(tombs, TOMBSTONE_RETENTION_DAYS) };
                                    return encryptPayload(encKey, payload).then(function (blob) {
                                        var sizeWarn = blobSizeWarning(blob);
                                        if (sizeWarn) console.warn('[maridew] ' + sizeWarn);
                                        return cloudApi('/data', { method: 'PUT', headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify({ blob: blob }) }).then(function (put) {
                                            if (!(put && put.ok)) return { ok: false, reason: 'http', updatedAt: res.updatedAt || null };
                                            _lastAppliedFp = localFp;   // server now holds exactly this
                                            _lastUpdatedAt = put.updatedAt || _lastUpdatedAt;   // skip our own push in the wait loop
                                            return { ok: true, pushed: true, changed: !!pulledChanged, updatedAt: put.updatedAt || null, warning: sizeWarn };
                                        });
                                    });
                                });
                            });
                        });
                    });
                });
            });
        })['catch'](function () { return { ok: false, reason: 'error' }; });
    }

    function cloudSignUp(username, pass) {
        return deriveCloudKeys(username, pass).then(function (keys) {
            return cloudApi('/signup', { method: 'POST', body: JSON.stringify({ username: username, authHash: keys.authHex }) })
                .then(function (res) {
                    if (!res.ok) return { ok: false, error: res.error || 'Sign-up failed.' };
                    return getOrCreateLocalUser(username).then(function (u) {
                        return saveCloudToken(u.id, res.token)
                            .then(function () { return dbPut(STORE_KV, { k: 'cloudenc:' + u.id, key: keys.encKey }); })
                            .then(function () { return markUserCloud(u.id, keys.authHex); })
                            .then(function () { return { ok: true, userId: u.id }; });
                    });
                });
        })['catch'](function (e) { return { ok: false, error: (e && e.message) || 'Sync server unreachable.' }; });
    }

    function cloudSignIn(username, pass) {
        return deriveCloudKeys(username, pass).then(function (keys) {
            return cloudApi('/signin', { method: 'POST', body: JSON.stringify({ username: username, authHash: keys.authHex }) })
                .then(function (res) {
                    if (!res.ok) return { ok: false, error: res.error || 'Sign-in failed.' };
                    return getOrCreateLocalUser(username).then(function (u) {
                        return saveCloudToken(u.id, res.token)
                            .then(function () { return dbPut(STORE_KV, { k: 'cloudenc:' + u.id, key: keys.encKey }); })
                            .then(function () { return markUserCloud(u.id, keys.authHex); })
                            .then(function () { return pullCloudData(u.id, keys.encKey); })
                            .then(function () { return { ok: true, userId: u.id }; });
                    });
                });
        });
    }

    function changeCloudPassword(uid, user, currentPassword, newPassword) {
        if (!newPassword || newPassword.length < 6) return Promise.resolve(fail('New password must be at least 6 characters.'));
        if (currentPassword === newPassword) return Promise.resolve(fail('Choose a password different from the current one.'));
        return deriveCloudKeys(user.username, currentPassword || '').then(function (oldKeys) {
            if (oldKeys.authHex !== user.authHash) return fail('Current password is incorrect.');
            return deriveCloudKeys(user.username, newPassword).then(function (newKeys) {
                return getCloudToken(uid).then(function (token) {
                    if (!token) return fail('Not signed in to the sync server.');
                    // SAFE ORDER (mirrors the desktop): re-encrypt the cloud data
                    // under the new key FIRST, swap the local enc key, and update
                    // the server login hash LAST. A failure mid-way leaves the
                    // account consistent with the OLD password instead of
                    // stranding the data under a key nobody can derive.
                    return pullCloudData(uid, oldKeys.encKey).then(function () {
                        return Promise.all([dbBridge.LoadAll(), dbGet(STORE_KV, settingsKey(uid)), getTombstones(uid)]).then(function (results) {
                            var payload = { schema: Core.SUPPORTED_SCHEMA, clientVersion: WEB_VERSION, tables: JSON.parse(results[0]), settings: (results[1] && results[1].v) || {}, tombstones: pruneTombstones(results[2] || {}, TOMBSTONE_RETENTION_DAYS) };
                            return encryptPayload(newKeys.encKey, payload).then(function (blob) {
                                var sizeWarn = blobSizeWarning(blob);
                                if (sizeWarn) console.warn('[maridew] ' + sizeWarn);
                                return cloudApi('/data', { method: 'PUT', headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify({ blob: blob }) });
                            });
                        });
                    }).then(function (put) {
                        if (!put || !put.ok) return fail((put && put.error) || 'Data re-encryption failed - your password was left unchanged.');
                        return dbPut(STORE_KV, { k: 'cloudenc:' + uid, key: newKeys.encKey }).then(function () {
                            return cloudApi('/password', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify({ newAuthHash: newKeys.authHex }) }).then(function (res) {
                                if (!res.ok) return fail(res.error || 'Password update failed - please try again to complete the change.');
                                user.authHash = newKeys.authHex;
                                return dbPut(STORE_USERS, user).then(function () {
                                    // The server bumped its token version, which revoked
                                    // every token - including this device's. Re-auth with
                                    // the new password so sync continues seamlessly.
                                    return cloudApi('/signin', { method: 'POST', body: JSON.stringify({ username: user.username, authHash: newKeys.authHex }) }).then(function (si) {
                                        if (si && si.ok && si.token) {
                                            return saveCloudToken(uid, si.token).then(function () { return JSON.stringify({ ok: true }); });
                                        }
                                        return JSON.stringify({ ok: true, warning: 'Password changed, but this device must sign in again to resume syncing.' });
                                    });
                                });
                            });
                        });
                    });
                });
            });
        })['catch'](function (e) { return fail((e && e.message) || 'Password change failed.'); });
    }

    // ---------------------------------------------------------------- users
    function findUserByName(username) {
        var lower = String(username || '').trim().toLowerCase();
        return openDb().then(function (d) {
            return new Promise(function (resolve, reject) {
                var t = d.transaction(STORE_USERS, 'readonly');
                var idx = t.objectStore(STORE_USERS).index('usernameLower');
                var r = idx.get(lower);
                r.onsuccess = function () { resolve(r.result || null); };
                r.onerror = function () { reject(r.error); };
            });
        });
    }

    function loadSession() {
        return dbGet(STORE_KV, 'session').then(function (row) {
            _currentUserId = (row && row.userId) || 0;
            return _currentUserId;
        });
    }
    function saveSession(userId) {
        _currentUserId = userId || 0;
        return userId ? dbPut(STORE_KV, { k: 'session', userId: userId }) : dbDelete(STORE_KV, 'session');
    }

    // Session-restore promise: started at script load so bridge calls that
    // race the page's window.onload (LoadAll can fire before DOMContentLoaded
    // handlers run) always wait for the persisted session to be re-applied.
    var _sessionReady = null;
    function sessionReady() {
        if (!_sessionReady) { _sessionReady = loadSession(); }
        return _sessionReady;
    }
    sessionReady();   // kick off immediately at script load

    // ------------------------------------------------------------- overlays
    function el(tag, cls, text) {
        var e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text != null) e.textContent = text;
        return e;
    }

    function baseOverlay(titleText, subtitleText) {
        var wrap = el('div');
        wrap.style.cssText = 'position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;' +
            'background:#090D16;font-family:"Plus Jakarta Sans",system-ui,sans-serif;';
        var card = el('div', 'w-96 max-w-[92vw] bg-slate-900 border border-slate-800 rounded-2xl p-8 shadow-2xl');
        var logo = el('div', 'flex items-center gap-3 mb-2');
        var dot = el('div', 'w-10 h-10 rounded-xl bg-indigo-600 flex items-center justify-center text-white font-bold text-lg');
        dot.textContent = 'M';
        logo.appendChild(dot);
        var ttl = el('div');
        var titleEl = el('div', 'text-xl font-bold text-white', titleText);
        var subtitleEl = el('div', 'text-xs text-slate-400', subtitleText);
        ttl.appendChild(titleEl); ttl.appendChild(subtitleEl);
        logo.appendChild(ttl);
        card.appendChild(logo);
        wrap.appendChild(card);
        return { wrap: wrap, card: card, title: titleEl, subtitle: subtitleEl };
    }

    function field(labelText, type, id) {
        var box = el('div', 'mb-3');
        var lab = el('label', 'block text-xs text-slate-400 mb-1', labelText);
        lab.htmlFor = id;
        var inp = el('input');
        inp.id = id; inp.type = type; inp.autocomplete = 'off'; inp.spellcheck = false;
        inp.className = 'w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-indigo-500';
        box.appendChild(lab); box.appendChild(inp);
        return { box: box, input: inp };
    }

    function errLine(card) {
        var e = el('div', 'text-xs text-rose-400 min-h-[16px] mb-2');
        card.appendChild(e);
        return e;
    }

    function busyBtn(text) {
        var b = el('button', 'w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-semibold text-sm transition disabled:opacity-50');
        b.type = 'button'; b.textContent = text;
        return b;
    }

    // ------------------------------------------------------ Google sign-in
    // The sync worker brokers Google OAuth. The browser/Android app only
    // starts the flow and receives a one-time code on return; no Google
    // script, popup or embedded webview is needed (the Android app returns
    // through its own deep link, the desktop app through a loopback URL).
    var GOOGLE_STATE_KEY = 'maridew.googleState';

    function googleErrorText(code) {
        switch (code) {
            case 'not_configured': return 'Google sign-in is not set up on the server yet.';
            case 'cancelled': return 'Google sign-in was cancelled.';
            case 'password_account': return 'An account with that email already exists. Sign in with your password.';
            case 'email_in_use': return 'That email is linked to a different Google account.';
            case 'verify_failed': return 'Google did not confirm your email address.';
            default: return 'Google sign-in failed. Try again.';
        }
    }

    function googleRedirectTarget() {
        if (location.hostname === 'appassets.androidplatform.net') return 'com.maridew.finance://auth';
        return location.origin + location.pathname;
    }

    function startGoogleAuth() {
        if (!SYNC_SERVER) return Promise.resolve({ ok: false, error: 'Google sign-in needs the sync server.' });
        var state = newSalt() + newSalt();
        try { localStorage.setItem(GOOGLE_STATE_KEY, state); } catch (e) { /* private mode */ }
        var url = SYNC_SERVER + '/auth/google/start?redirect=' + encodeURIComponent(googleRedirectTarget()) +
            '&state=' + encodeURIComponent(state);
        window.location.href = url;
        return Promise.resolve({ ok: true, redirecting: true });
    }

    // Same derivation as deriveCloudKeys, keyed by the stable Google account
    // id instead of a password: PBKDF2-SHA256(password=sub, salt="enc|name").
    function deriveGoogleEncKey(googleSub, username) {
        var enc = new TextEncoder();
        var name = String(username || '').trim().toLowerCase();
        return crypto.subtle.importKey('raw', enc.encode(String(googleSub)), 'PBKDF2', false, ['deriveKey'])
            .then(function (baseKey) {
                return crypto.subtle.deriveKey(
                    { name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('enc|' + name), iterations: 150000 },
                    baseKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
            });
    }

    function finishGoogleSignIn(res) {
        var username = res.username;
        var sub = res.googleSub;
        return findUserByName(username).then(function (existing) {
            if (existing) {
                if (existing.salt === 'google' || existing.salt === 'cloud') {
                    if (existing.googleSub && existing.googleSub !== sub) {
                        return { ok: false, error: 'That email belongs to a different account.' };
                    }
                    return dbPut(STORE_USERS, Object.assign(existing, { salt: 'google', googleSub: sub }))
                        .then(function () { return existing; });
                }
                return { ok: false, error: 'An account named "' + username + '" already exists in this browser. Sign in with your password.' };
            }
            return openDb().then(function (d) {
                return new Promise(function (resolve, reject) {
                    var t = d.transaction(STORE_USERS, 'readwrite');
                    var r = t.objectStore(STORE_USERS).add({
                        username: username,
                        usernameLower: username.toLowerCase(),
                        salt: 'google',
                        hash: 'google',
                        googleSub: sub,
                        createdAt: new Date().toISOString()
                    });
                    r.onsuccess = function () { resolve({ id: r.result, username: username }); };
                    r.onerror = function () { reject(r.error); };
                });
            });
        }).then(function (u) {
            if (u && u.ok === false) return u;
            return deriveGoogleEncKey(sub, username).then(function (encKey) {
                return saveCloudToken(u.id, res.token)
                    .then(function () { return dbPut(STORE_KV, { k: 'cloudenc:' + u.id, key: encKey }); })
                    .then(function () { return pullCloudData(u.id, encKey); })
                    .then(function () { return saveSession(u.id); })
                    .then(function () { return { ok: true, userId: u.id }; });
            });
        });
    }

    // Runs on page load when the Google flow redirected back with a code.
    // Resolves null when the page was not a Google return.
    function handleGoogleReturn() {
        var q;
        try { q = new URLSearchParams(location.search); } catch (e) { return Promise.resolve(null); }
        var code = q.get('google_code');
        var gerr = q.get('google_error');
        if (!code && !gerr) return Promise.resolve(null);
        try { history.replaceState(null, '', location.pathname + location.hash); } catch (e) { /* ignore */ }
        var expected = null;
        try { expected = localStorage.getItem(GOOGLE_STATE_KEY); localStorage.removeItem(GOOGLE_STATE_KEY); } catch (e) { /* ignore */ }
        var returned = q.get('state') || '';
        if (!expected || expected !== returned) {
            return Promise.resolve({ ok: false, error: 'Google sign-in could not be verified. Try again.' });
        }
        if (gerr) return Promise.resolve({ ok: false, error: googleErrorText(gerr) });
        return cloudApi('/auth/google/exchange', { method: 'POST', body: JSON.stringify({ code: code }) })
            .then(function (res) {
                if (!res || !res.ok) return { ok: false, error: (res && res.error) || 'Google sign-in failed.' };
                return finishGoogleSignIn(res);
            })['catch'](function () { return { ok: false, error: 'Could not reach the sync server.' }; });
    }

    function showAuthGate() {
        var ui = baseOverlay('Maridew Finance', SYNC_SERVER
            ? 'Browser edition - encrypted sync across your devices.'
            : 'Browser edition - your data stays in this browser.');
        var card = ui.card;

        var tabs = el('div', 'flex gap-2 my-5');
        var tabIn = el('button', 'flex-1 py-2 rounded-lg text-xs font-semibold bg-indigo-600/20 text-indigo-300 border border-indigo-500/30');
        tabIn.textContent = 'Sign In';
        var tabUp = el('button', 'flex-1 py-2 rounded-lg text-xs font-semibold text-slate-400 border border-transparent hover:text-slate-200');
        tabUp.textContent = 'Create Account';
        tabs.appendChild(tabIn); tabs.appendChild(tabUp);
        card.appendChild(tabs);

        var userF = field('Username', 'text', 'mw-gate-user');
        var passF = field('Password', 'password', 'mw-gate-pass');
        var confF = field('Confirm password', 'password', 'mw-gate-confirm');
        confF.box.style.display = 'none';
        card.appendChild(userF.box); card.appendChild(passF.box); card.appendChild(confF.box);

        var err = errLine(card);
        if (_pendingAuthError) { err.textContent = _pendingAuthError; _pendingAuthError = null; }
        var go = busyBtn('Sign In');
        card.appendChild(go);

        // "Continue with Google": shown only when the sync server has it set
        // up. Works in both tabs - the first use creates the account, later
        // uses sign in to the same one.
        var googleWrap = el('div', 'mt-4');
        var googleDivider = el('div', 'flex items-center gap-2 mb-3');
        googleDivider.appendChild(el('div', 'flex-1 h-px bg-slate-800'));
        googleDivider.appendChild(el('span', 'text-[10px] uppercase tracking-wider text-slate-500', 'or'));
        googleDivider.appendChild(el('div', 'flex-1 h-px bg-slate-800'));
        googleWrap.appendChild(googleDivider);
        var googleBtn = el('button', 'w-full py-2.5 rounded-xl bg-white hover:bg-slate-100 text-slate-800 font-semibold text-sm transition flex items-center justify-center gap-2');
        googleBtn.type = 'button';
        googleBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 48 48" aria-hidden="true">' +
            '<path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9 3.6l6.7-6.7C35.6 2.6 30.2 0 24 0 14.6 0 6.5 5.4 2.6 13.2l7.8 6.1C12.3 13.2 17.6 9.5 24 9.5z"/>' +
            '<path fill="#4285F4" d="M46.1 24.5c0-1.6-.1-2.8-.4-4.1H24v8.3h12.6c-.3 2.1-1.6 5.2-4.7 7.3l7.6 5.9c4.5-4.2 6.6-10.3 6.6-17.4z"/>' +
            '<path fill="#FBBC05" d="M10.4 28.7c-.5-1.5-.8-3-.8-4.7s.3-3.2.8-4.7l-7.8-6.1C.9 16.3 0 20 0 24s.9 7.7 2.6 10.8l7.8-6.1z"/>' +
            '<path fill="#34A853" d="M24 48c6.2 0 11.5-2 15.3-5.6l-7.6-5.9c-2.1 1.4-4.8 2.3-7.7 2.3-6.4 0-11.7-3.7-13.6-9.8l-7.8 6.1C6.5 42.6 14.6 48 24 48z"/></svg>' +
            '<span>Continue with Google</span>';
        googleWrap.appendChild(googleBtn);
        googleWrap.style.display = 'none';
        card.appendChild(googleWrap);
        if (SYNC_SERVER) {
            fetch(SYNC_SERVER + '/auth/google/config')
                .then(function (r) { return r.json(); })
                .then(function (cfg) { if (cfg && cfg.enabled) googleWrap.style.display = ''; })
                ['catch'](function () { /* offline or old server: keep Google hidden */ });
        }
        googleBtn.onclick = function () {
            err.textContent = '';
            googleBtn.disabled = true;
            go.disabled = true;
            startGoogleAuth();
        };

        // Forgot password: resets LOCAL passwords in-place (data is not
        // encrypted with them). Cloud accounts get an honest explainer - the
        // sync server cannot verify or reset a password it can never see.
        var forgot = el('button', 'mt-3 text-[11px] text-indigo-300 hover:text-indigo-200 underline underline-offset-2 bg-transparent border-0 cursor-pointer p-0 w-full');
        forgot.type = 'button';
        forgot.textContent = 'Forgot password?';
        card.appendChild(forgot);

        card.appendChild(el('div', 'text-[11px] text-slate-500 mt-4 leading-relaxed',
            SYNC_SERVER
                ? 'Accounts sync securely across devices. Data is encrypted in your browser before upload - the server can never read it.'
                : 'Accounts live in this browser only (IndexedDB) - the same username on another device is a separate account. Use Settings > Export to move data.'));

        var mode = 'in';
        function setMode(m) {
            mode = m;
            confF.box.style.display = m === 'up' ? '' : 'none';
            tabIn.className = m === 'in'
                ? 'flex-1 py-2 rounded-lg text-xs font-semibold bg-indigo-600/20 text-indigo-300 border border-indigo-500/30'
                : 'flex-1 py-2 rounded-lg text-xs font-semibold text-slate-400 border border-transparent hover:text-slate-200';
            tabUp.className = m === 'up'
                ? 'flex-1 py-2 rounded-lg text-xs font-semibold bg-indigo-600/20 text-indigo-300 border border-indigo-500/30'
                : 'flex-1 py-2 rounded-lg text-xs font-semibold text-slate-400 border border-transparent hover:text-slate-200';
            go.textContent = m === 'in' ? 'Sign In' : 'Create Account';
            err.textContent = '';
        }
        tabIn.onclick = function () { setMode('in'); };
        tabUp.onclick = function () { setMode('up'); };

        forgot.onclick = function () {
            err.textContent = '';
            var user = userF.input.value.trim();
            if (!user) {
                err.textContent = 'Type your username above first, then tap Forgot password?.';
                userF.input.focus();
                return;
            }
            findUserByName(user).then(function (u) {
                if (!u) {
                    err.textContent = 'No account named "' + user + '" in THIS browser. Accounts live per-browser: new here? Tap "Create Account" to register.';
                    return;
                }
                if (u.salt === 'cloud') {
                    cloudResetGuidance(u.username);
                    return;
                }
                if (u.salt === 'google') {
                    err.textContent = 'That account signs in with Google. Close this card and choose Continue with Google.';
                    return;
                }
                openResetCard(user);
            })['catch'](function (e) {
                err.textContent = (e && e.message) || 'Something went wrong.';
            });
        };

        // Local reset: username is already known to belong to a local
        // account, so only the new password is asked for. The stored salt+hash
        // are simply replaced; none of the account's data is touched.
        function openResetCard(username) {
            mode = 'reset';
            ui.title.textContent = 'Reset password';
            ui.subtitle.textContent = 'Enter a new password for "' + username + '". Your data stays exactly as it is.';
            tabs.style.display = 'none';
            forgot.style.display = 'none';
            googleWrap.style.display = 'none';
            confF.box.style.display = '';
            go.textContent = 'Reset Password';
            err.textContent = '';
            passF.input.value = '';
            confF.input.value = '';
            passF.input.focus();
        }

        function resetSubmit(username) {
            var p1 = passF.input.value, p2 = confF.input.value;
            if (!p1 || p1.length < 6) return { ok: false, error: 'Password must be at least 6 characters.' };
            if (p1 !== p2) return { ok: false, error: 'Passwords do not match.' };
            return resetLocalPassword(username, p1);
        }

        function submit() {
            var username = userF.input.value.trim();
            var pass = passF.input.value;
            err.textContent = '';
            go.disabled = true;
            var work;
            if (mode === 'reset') {
                work = Promise.resolve(resetSubmit(username));
            } else if (mode === 'up') {
                work = createAccount(username, pass, confF.input.value);
            } else {
                work = signIn(username, pass);
            }
            work.then(function (res) {
                if (res.ok) {
                    return saveSession(res.userId).then(function () { window.location.reload(); });
                }
                err.textContent = res.error || 'That did not work.';
                go.disabled = false;
            })['catch'](function (e) {
                err.textContent = (e && e.message) || 'Unexpected error.';
                go.disabled = false;
            });
        }
        go.onclick = submit;
        card.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') submit(); });

        document.body.appendChild(ui.wrap);
        setTimeout(function () { userF.input.focus(); }, 50);
    }

    // Forgot password for a CLOUD account: the password derives the AES key
    // that encrypts the stored data, so the server can neither verify nor
    // reset it. Say so plainly, with the practical ways back in.
    function cloudResetGuidance(username) {
        var ui = baseOverlay('Cloud accounts cannot be recovered',
            'Signed in as: @' + username);
        var card = ui.card;
        card.appendChild(el('div', 'text-sm text-slate-300 mt-4 leading-relaxed',
            'Your password unlocks this account AND decrypts your data - the sync server never sees either. That is what keeps your finances private, but it also means no one can email you a reset link.'));
        card.appendChild(el('div', 'text-sm text-slate-300 mt-3 leading-relaxed', 'You can still get in if:'));
        card.appendChild(el('div', 'text-sm text-slate-300 mt-1 ml-4 leading-relaxed',
            '\u2022 Another device where you are signed in still works - change the password there under Settings > Cloud Sync.'));
        card.appendChild(el('div', 'text-sm text-slate-300 mt-1 ml-4 leading-relaxed',
            '\u2022 You remember it - just sign in again.'));
        var close = busyBtn('Back to sign in');
        close.onclick = function () { ui.wrap.remove(); };
        card.appendChild(el('div', 'mt-5'));
        card.appendChild(close);
        document.body.appendChild(ui.wrap);
    }

    // Forgot password for a LOCAL (per-browser) account: replace the stored
    // salt+hash. Data rows are keyed separately and were never encrypted
    // with the password, so nothing else changes.
    function resetLocalPassword(username, newPassword) {
        return findUserByName(username).then(function (u) {
            if (!u) return { ok: false, error: 'No account named "' + username + '" in THIS browser.' };
            if (u.salt === 'cloud') return { ok: false, error: 'That is a cloud-synced account - its password cannot be reset locally.' };
            if (u.salt === 'google') return { ok: false, error: 'That account signs in with Google. Its password is managed by Google.' };
            var salt = newSalt();
            return hashPassword(newPassword, salt).then(function (hash) {
                u.salt = salt;
                u.hash = hash;
                return openDb().then(function (d) {
                    return new Promise(function (resolve, reject) {
                        var t = d.transaction(STORE_USERS, 'readwrite');
                        var r = t.objectStore(STORE_USERS).put(u);
                        r.onsuccess = function () { resolve({ ok: true, userId: u.id }); };
                        r.onerror = function () { reject(r.error); };
                    });
                });
            });
        });
    }

    function createAccount(username, pass, confirm) {
        if (!username || username.length < 3) return Promise.resolve({ ok: false, error: 'Username must be at least 3 characters.' });
        if (!pass || pass.length < 6) return Promise.resolve({ ok: false, error: 'Password must be at least 6 characters.' });
        if (pass !== confirm) return Promise.resolve({ ok: false, error: 'Passwords do not match.' });
        if (SYNC_SERVER) return cloudSignUp(username, pass);
        return localCreateAccount(username, pass);
    }

    function localCreateAccount(username, pass) {
        return findUserByName(username).then(function (existing) {
            if (existing) return { ok: false, error: 'That username is already taken.' };
            var salt = newSalt();
            return hashPassword(pass, salt).then(function (hash) {
                var user = {
                    username: username,
                    usernameLower: username.toLowerCase(),
                    salt: salt, hash: hash,
                    createdAt: new Date().toISOString()
                };
                return openDb().then(function (d) {
                    return new Promise(function (resolve, reject) {
                        var t = d.transaction(STORE_USERS, 'readwrite');
                        var r = t.objectStore(STORE_USERS).add(user);
                        r.onsuccess = function () { resolve({ ok: true, userId: r.result }); };
                        r.onerror = function () { reject(r.error); };
                    });
                });
            });
        });
    }

    function signIn(username, pass) {
        if (SYNC_SERVER) {
            return cloudSignIn(username, pass).then(function (res) {
                if (res.ok) return res;
                // The server rejected the credential, but a browser-local
                // account (created offline, or before this browser linked to
                // the cloud) must stay usable: let the local check decide.
                // Local success wins; otherwise the server's uniform error
                // stands, so cloud-only users see exactly what they saw before.
                return localSignIn(username, pass).then(function (local) {
                    return local.ok ? local : res;
                })['catch'](function () { return res; });
            })['catch'](function (e) {
                return localSignIn(username, pass).then(function (res) {
                    if (res.ok) return res;
                    return { ok: false, error: 'Sync server unreachable (' + ((e && e.message) || 'offline') + ') and no matching local account.' };
                });
            });
        }
        return localSignIn(username, pass);
    }

    function localSignIn(username, pass) {
        return findUserByName(username).then(function (u) {
            if (!u) return { ok: false, error: 'No account named "' + username + '" in THIS browser. Accounts live per-browser: new here? Tap "Create Account" to register, or use Settings > Export in the browser where your data lives.' };
            if (u.salt === 'google') return { ok: false, error: 'That account signs in with Google. Choose Continue with Google.' };
            return hashPassword(pass, u.salt).then(function (hash) {
                if (hash !== u.hash) return { ok: false, error: 'Incorrect password.' };
                return { ok: true, userId: u.id };
            });
        });
    }

    function showLockScreen() {
        if (document.getElementById('mw-lock')) return;
        var ui = baseOverlay('Locked', 'Enter your password to unlock.');
        ui.wrap.id = 'mw-lock';
        var card = ui.card;
        document.body.appendChild(ui.wrap);

        function showGoogleUnlock() {
            ui.subtitle.textContent = 'This account signs in with Google.';
            card.appendChild(el('div', 'text-sm text-slate-300 mt-4 mb-4 leading-relaxed',
                'Confirm your Google account to unlock the app.'));
            var gbtn = busyBtn('Unlock with Google');
            gbtn.onclick = function () { gbtn.disabled = true; startGoogleAuth(); };
            card.appendChild(gbtn);
        }

        function showPasswordUnlock() {
            var passF = field('Password', 'password', 'mw-lock-pass');
            passF.box.classList.add('mt-4');
            card.appendChild(passF.box);
            var err = errLine(card);
            var go = busyBtn('Unlock');
            card.appendChild(go);

            function attempt() {
                var u = null;
                openDb().then(function (d) {
                    return new Promise(function (res, rej) {
                        var t = d.transaction(STORE_USERS, 'readonly');
                        var r = t.objectStore(STORE_USERS).get(_currentUserId);
                        r.onsuccess = function () { res(r.result); };
                        r.onerror = function () { rej(r.error); };
                    });
                }).then(function (user) {
                    u = user;
                    if (user.salt === 'cloud') {
                        // Cloud account: verify against the sync server.
                        return cloudSignIn(user.username, passF.input.value).then(function (res) {
                            return res.ok;
                        })['catch'](function () { return false; });
                    }
                    return hashPassword(passF.input.value, user.salt).then(function (hash) {
                        return hash === u.hash;
                    });
                }).then(function (ok) {
                    if (ok) {
                        ui.wrap.remove();
                    } else {
                        err.textContent = 'Incorrect password.';
                        passF.input.value = '';
                        passF.input.focus();
                    }
                })['catch'](function (e) { err.textContent = (e && e.message) || 'Unlock failed.'; });
            }
            go.onclick = attempt;
            card.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') attempt(); });
            setTimeout(function () { passF.input.focus(); }, 50);
        }

        openDb().then(function (d) {
            return new Promise(function (res, rej) {
                var t = d.transaction(STORE_USERS, 'readonly');
                var r = t.objectStore(STORE_USERS).get(_currentUserId);
                r.onsuccess = function () { res(r.result); };
                r.onerror = function () { rej(r.error); };
            });
        }).then(function (user) {
            if (user && user.salt === 'google') showGoogleUnlock();
            else showPasswordUnlock();
        })['catch'](function () { showPasswordUnlock(); });
    }

    // -------------------------------------------------------- dbBridge shim
    function loadSettingsObj() {
        var uid = requireUser();
        return dbGet(STORE_KV, settingsKey(uid)).then(function (row) {
            return (row && row.v) || {};
        });
    }
    function saveSettingsObj(obj) {
        var uid = requireUser();
        return dbPut(STORE_KV, { k: settingsKey(uid), v: obj });
    }

    var dbBridge = {
        LoadAll: function () {
            return withUser(function (uid) {
            var out = {};
            return openDb().then(function (d) {
                return new Promise(function (resolve, reject) {
                    var t = d.transaction(STORE_DATA, 'readonly');
                    var s = t.objectStore(STORE_DATA);
                    var remaining = TABLES.length;
                    TABLES.forEach(function (tb) {
                        var r = s.get(dataKey(uid, tb));
                        r.onsuccess = function () { out[tb] = (r.result && r.result.rows) || []; if (--remaining === 0) resolve(null); };
                        r.onerror = function () { reject(r.error); };
                    });
                });
            }).then(function () { return JSON.stringify(out); });
            });
        },
        SaveTable: function (table, jsonArrayJson) {
            return withUser(function (uid) {
            if (TABLES.indexOf(table) < 0) return Promise.reject(new Error("Unknown table '" + table + "'."));
            var rows = JSON.parse(jsonArrayJson);
            // Diff against the stored rows first: any previously-seen id that
            // is now missing was deleted by the page — tombstone it so the
            // deletion survives union merges on other devices.
            return dbGet(STORE_DATA, dataKey(uid, table)).then(function (prev) {
                var before = (prev && prev.rows) || [];
                var nowIds = {};
                rows.forEach(function (r) { if (r && r.id != null) nowIds[String(r.id)] = true; });
                var removed = [];
                var readded = [];
                before.forEach(function (r) {
                    if (!r || r.id == null) return;
                    var key = String(r.id);
                    if (!nowIds[key]) removed.push(r.id);
                });
                return getTombstones(uid).then(function (tombs) {
                    rows.forEach(function (r) {
                        if (r && r.id != null && tombstonedIds(tombs, table).indexOf(Number(r.id)) >= 0) readded.push(r.id);
                    });
                    var at = new Date().toISOString();
                    if (removed.length) recordTombstones(tombs, table, removed, at);
                    readded.forEach(function (id) { delete (tombs[table] || {})[String(id)]; });
                    return putTombstones(uid, tombs).then(function () {
                        return dbPut(STORE_DATA, { k: dataKey(uid, table), rows: rows }).then(function () {
                            scheduleCloudPush();
                        });
                    });
                });
            });
            });
        },
        // Cloud-sync bearer token for the signed-in user ('' when signed out
        // or cloud sync is off). Exposed so dashboard features that call the
        // sync server directly (e.g. M-Pesa) reuse the existing session.
        GetCloudToken: function () {
            if (!SYNC_SERVER || !_currentUserId) return Promise.resolve('');
            return getCloudToken(_currentUserId)['catch'](function () { return ''; });
        },
        LoadSettings: function () {
            return withUser(loadSettingsObj).then(function (o) { return JSON.stringify(o); });
        },
        SaveSetting: function (key, value) {
            return withUser(loadSettingsObj).then(function (o) {
                o[key] = value;
                return saveSettingsObj(o);
            }).then(function () {
                scheduleCloudPush();   // settings ride the encrypted payload too
                return '';
            });
        },
        GetCurrentUserName: function () {
            return withUser(function (uid) {
                return openDb().then(function (d) {
                    return new Promise(function (resolve, reject) {
                        var t = d.transaction(STORE_USERS, 'readonly');
                        var r = t.objectStore(STORE_USERS).get(uid);
                        r.onsuccess = function () { resolve((r.result && r.result.username) || ''); };
                        r.onerror = function () { reject(r.error); };
                    });
                });
            });
        },
        GetDatabasePath: function () {
            return Promise.resolve('IndexedDB - stored in this browser on this device');
        },
        ChangePassword: function (currentPassword, newPassword) {
            return withUser(function (uid) {
            return openDb().then(function (d) {
                return new Promise(function (resolve, reject) {
                    var t = d.transaction(STORE_USERS, 'readonly');
                    var r = t.objectStore(STORE_USERS).get(_currentUserId);
                    r.onsuccess = function () { resolve(r.result); };
                    r.onerror = function () { reject(r.error); };
                });
            }).then(function (u) {
                if (!u) return fail('Account not found.');
                if (u.salt === 'google') return fail('This account signs in with Google. Your password is managed by Google.');
                if (u.salt === 'cloud') return changeCloudPassword(uid, u, currentPassword, newPassword);
                return hashPassword(currentPassword || '', u.salt).then(function (hash) {
                    if (hash !== u.hash) return fail('Current password is incorrect.');
                    if (!newPassword || newPassword.length < 6) return fail('New password must be at least 6 characters.');
                    if (currentPassword === newPassword) return fail('Choose a password different from the current one.');
                    var salt = newSalt();
                    return hashPassword(newPassword, salt).then(function (newHash) {
                        u.salt = salt; u.hash = newHash;
                        return dbPut(STORE_USERS, u).then(function () {
                            return JSON.stringify({ ok: true });
                        });
                    });
                });
            })['catch'](function (e) { return fail((e && e.message) || 'Change failed.'); });
            });
        },
        ListBackups: function () {
            return Promise.resolve('[]');
        },
        RestoreBackup: function () {
            return Promise.resolve(fail('Automatic backups are not available in the browser. Use Export to save a copy.'));
        },
        OpenBackupFolder: function () { /* no-op in browser */ },
        ExportDatabase: function () {
            return withUser(function () {
            return dbBridge.LoadAll().then(function (allJson) {
                var payload = {
                    meta: 'maridew-web-export',
                    version: 1,
                    exportedAt: new Date().toISOString(),
                    appVersion: WEB_VERSION,
                    tables: JSON.parse(allJson),
                    settings: null
                };
                return loadSettingsObj().then(function (s) {
                    payload.settings = s;
                    var name = 'MaridewFinance-web-' + new Date().toISOString().slice(0, 10) + '.json';
                    var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
                    var a = document.createElement('a');
                    a.href = URL.createObjectURL(blob);
                    a.download = name;
                    document.body.appendChild(a);
                    a.click();
                    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
                    return JSON.stringify({ ok: true, path: name });
                });
            })['catch'](function (e) { return fail((e && e.message) || 'Export failed.'); });
            });
        },
        ImportDatabase: function () {
            return new Promise(function (resolve) {
                var inp = document.createElement('input');
                inp.type = 'file';
                inp.accept = '.json,application/json';
                inp.onchange = function () {
                    var f = inp.files && inp.files[0];
                    if (!f) { resolve(JSON.stringify({ ok: false, cancelled: true })); return; }
                    var fr = new FileReader();
                    fr.onload = function () {
                        var payload;
                        try { payload = JSON.parse(fr.result); } catch (e) { resolve(fail('That file is not valid JSON.')); return; }
                        if (!payload || payload.meta !== 'maridew-web-export' || !payload.tables) {
                            resolve(fail('That file is not a Maridew Finance web export.'));
                            return;
                        }
                        var at = new Date().toISOString();
                        var ops = TABLES.map(function (tb) {
                            return withUser(function (uid) {
                                var incoming = payload.tables[tb] || [];
                                // Diff against what this browser held: rows the
                                // import removes become tombstones, or the next
                                // union merge with the cloud resurrects them —
                                // "replaces your data" used to silently MERGE
                                // with the old cloud copy (old P0). Conversely,
                                // re-importing previously deleted rows clears
                                // their tombstones so the restore actually lands.
                                return getTombstones(uid).then(function (tombs) {
                                    return dbGet(STORE_DATA, dataKey(uid, tb)).then(function (prev) {
                                        var before = (prev && prev.rows) || [];
                                        var have = {};
                                        incoming.forEach(function (r) { if (r && r.id != null) have[String(r.id)] = true; });
                                        var removed = [];
                                        before.forEach(function (r) {
                                            if (r && r.id != null && !have[String(r.id)]) removed.push(r.id);
                                        });
                                        var readded = [];
                                        incoming.forEach(function (r) {
                                            if (r && r.id != null && tombstonedIds(tombs, tb).indexOf(Number(r.id)) >= 0) readded.push(r.id);
                                        });
                                        var changed = removed.length > 0 || readded.length > 0;
                                        if (removed.length) recordTombstones(tombs, tb, removed, at);
                                        readded.forEach(function (id) { delete (tombs[tb] || {})[String(id)]; });
                                        var put = changed ? putTombstones(uid, tombs) : Promise.resolve();
                                        return put.then(function () {
                                            return dbPut(STORE_DATA, { k: dataKey(uid, tb), rows: incoming });
                                        });
                                    });
                                });
                            });
                        });
                        ops.push(withUser(saveSettingsObj));
                        Promise.all(ops).then(function () {
                            scheduleCloudPush();   // ship the removals now; don't wait for a local edit
                            resolve(JSON.stringify({ ok: true }));
                            setTimeout(function () { window.location.reload(); }, 400);
                        })['catch'](function (e) { resolve(fail((e && e.message) || 'Import failed.')); });
                    };
                    fr.onerror = function () { resolve(fail('Could not read that file.')); };
                    fr.readAsText(f);
                };
                document.body.appendChild(inp);
                inp.style.display = 'none';
                inp.click();
                setTimeout(function () { inp.remove(); }, 60000);
            });
        },
        SignOut: function () { saveSession(0); },
        SignOutToLogin: function () {
            saveSession(0).then(function () { window.location.reload(); });
        },
        RequestLock: function () {
            if (!_currentUserId) return;
            showLockScreen();
        }
    };

    // ---------------------------------------------------- updateBridge shim
    var updateState = 'none';
    var updateMessage = 'You are up to date. (Browser edition updates with the app.)';
    var updateBridge = {
        CheckForUpdates: function () {
            updateState = 'none';
            updateMessage = 'You are up to date. (Browser edition updates with the app.)';
            return Promise.resolve('');
        },
        DownloadUpdate: function () { return Promise.resolve(''); },
        InstallUpdate: function () { return Promise.resolve(''); },
        GetAutoUpdateEnabled: function () { return Promise.resolve(false); },
        SetAutoUpdateEnabled: function () { return Promise.resolve(''); },
        GetUpdateStatus: function () {
            return Promise.resolve(JSON.stringify({
                state: updateState,
                latest: '',
                notes: '',
                current: WEB_VERSION,
                message: updateMessage,
                autoUpdate: false
            }));
        }
    };

    // ------------------------------------------------------------- install
    // ------------------------------------------------------ headless sync mode
    // The Android app loads this page in a hidden WebView (SyncService) on a
    // native timer so entries arrive while the app itself is closed. With
    // ?headless=1 there is no visible dashboard to reload: no auth gate, no
    // poller/re-render loop - just an exported window.__maridewSync the host
    // evaluates on each native tick.
    //
    //   pull()  - cloud -> local only
    //   push()  - local -> cloud only, when local tables differ from what the
    //             cloud already holds (pull-merge runs first to avoid clobbering
    //             concurrent edits from another device)
    //   sync()  - one full pull + conditional push; the Android background
    //             service calls this so entries flow both ways while the app
    //             is closed.
    if (/[?&]headless=1/.test(location.search) || /\/sync\.html$/.test(location.pathname)) {
        window.__maridewSync = {
            sync: function () {
                return sessionReady().then(function (uid) {
                    if (!uid) return JSON.stringify({ ok: false, reason: 'no-session' });
                    return headlessSync(uid).then(function (r) { return JSON.stringify(r); });
                })['catch'](function (e) { return JSON.stringify({ ok: false, reason: 'error', error: (e && e.message) || String(e) }); });
            },
            push: function () {
                return sessionReady().then(function (uid) {
                    if (!uid) return JSON.stringify({ ok: false, reason: 'no-session' });
                    return headlessSync(uid, { pull: false }).then(function (r) { return JSON.stringify(r); });
                })['catch'](function (e) { return JSON.stringify({ ok: false, reason: 'error', error: (e && e.message) || String(e) }); });
            },
            pull: function () {
                return sessionReady().then(function (uid) {
                    if (!uid) return JSON.stringify({ ok: false, reason: 'no-session' });
                    return getCloudToken(uid).then(function (token) {
                        if (!token) return JSON.stringify({ ok: false, reason: 'no-token' });
                        return cloudApi('/data', { headers: { Authorization: 'Bearer ' + token } }).then(function (res) {
                            if (!res.ok || !res.blob) return JSON.stringify({ ok: false, reason: 'http', updatedAt: res.updatedAt || null });
                            return getCloudEncKey(uid).then(function (encKey) {
                                if (!encKey) return JSON.stringify({ ok: false, reason: 'no-key' });
                                var before = {};
                                return Promise.all(TABLES.map(function (tb) {
                                    return dbGet(STORE_DATA, dataKey(uid, tb)).then(function (row) {
                                        before[tb] = ((row && row.rows) || []).length;
                                    });
                                })).then(function () {
                                    return decryptPayload(encKey, res.blob).then(function (payload) {
                                        return applyCloudPayload(uid, payload).then(function (changed) {
                                            if (!changed) return JSON.stringify({ ok: true, changed: false, updatedAt: res.updatedAt || null });
                                            return Promise.all(TABLES.map(function (tb) {
                                                return dbGet(STORE_DATA, dataKey(uid, tb)).then(function (row) {
                                                    return { tb: tb, delta: (((row && row.rows) || []).length) - before[tb] };
                                                });
                                            })).then(function (deltas) {
                                                var added = [];
                                                var removed = 0;
                                                deltas.forEach(function (d) {
                                                    if (d.delta > 0) added.push(d.delta + ' ' + d.tb);
                                                    if (d.delta < 0) removed += -d.delta;
                                                });
                                                return JSON.stringify({ ok: true, changed: true, added: added, removed: removed, updatedAt: res.updatedAt || null });
                                            });
                                        });
                                    });
                                });
                            });
                        });
                    });
                })['catch'](function (e) { return JSON.stringify({ ok: false, reason: 'error', error: (e && e.message) || String(e) }); });
            }
        };

        // Seconds-level background sync: park on /data/wait and run one full
        // sync the moment another device pushes. The native 5-minute tick
        // (SyncService) stays as the Doze/reboot backstop - and it reloads this
        // page on every tick, which simply re-creates this loop.
        (function headlessNotifyLoop() {
            var waitStreak = 0, legacyMode = false, inFlight = false, timer = null;
            function next(ms) { if (timer) clearTimeout(timer); timer = setTimeout(loop, ms); }
            function loop() {
                if (inFlight || legacyMode) return;   // legacy: the native tick alone drives sync
                inFlight = true;
                var release = function (ms) { inFlight = false; next(ms); };
                sessionReady().then(function (uid) {
                    if (!uid) { release(60000); return null; }
                    return waitForCloudChange(uid, _lastUpdatedAt, 20).then(function (res) {
                        if (res === null) { release(60000); return; }        // no session yet
                        if (!res.ok || typeof res.changed !== 'boolean') {
                            if (res.network) { release(15000); return; }   // offline: no strikes
                            if (++waitStreak >= 3) { legacyMode = true; release(0); return; }
                            release(5000);
                            return;
                        }
                        waitStreak = 0;
                        if (!res.changed) { release(0); return; }            // full timeout: re-arm
                        return headlessSync(uid).then(function (r) {
                            if (r && r.ok && r.updatedAt) _lastUpdatedAt = r.updatedAt;
                            release(r && r.ok ? 0 : 15000);
                        });
                    });
                })['catch'](function () { release(15000); });
            }
            next(3000);
        })();

        return;
    }

    // --------------------------------------------------- start-up gate
    // The dashboard's window.onload handler loads saved data and settings
    // through the bridge. On a signed-out page load those calls used to run
    // before anyone was signed in, so the bridge rejected them with "No user
    // is signed in." three times. Hold the page's onload handler until a
    // session exists: a signed-in load runs it as usual, and a signed-out
    // load shows the sign-in gate only (sign-in reloads the page).
    var _pageOnload = null;
    var _onloadDone = false;
    var _pageLoaded = false;
    var _sessionSignedIn = false;

    function runPageOnloadIfReady() {
        if (_onloadDone || !_sessionSignedIn || !_pageLoaded) return;
        if (typeof _pageOnload !== 'function') return;
        _onloadDone = true;
        var fn = _pageOnload;
        try { fn.call(window, new Event('load')); }
        catch (e) { setTimeout(function () { throw e; }, 0); }
    }

    try {
        Object.defineProperty(window, 'onload', {
            configurable: true,
            enumerable: true,
            get: function () { return _pageOnload; },
            set: function (fn) {
                _pageOnload = fn;
                runPageOnloadIfReady();
            }
        });
        window.addEventListener('load', function () {
            _pageLoaded = true;
            runPageOnloadIfReady();
        });
    } catch (e) {
        // Locked-down host: keep the browser's native onload behaviour.
        _onloadDone = true;
    }

    window.maridewDbBridge = dbBridge;
    window.maridewUpdateBridge = updateBridge;
    // Bridge the WebView2 namespace lookup so the page's existing
    // `window.chrome?.webview?.hostObjects?.dbBridge` resolves to us.
    try {
        window.chrome = window.chrome || {};
        window.chrome.webview = window.chrome.webview || {};
        window.chrome.webview.hostObjects = window.chrome.webview.hostObjects || {};
        Object.defineProperty(window.chrome.webview.hostObjects, 'dbBridge', {
            get: function () { return dbBridge; }, configurable: true
        });
        Object.defineProperty(window.chrome.webview.hostObjects, 'updateBridge', {
            get: function () { return updateBridge; }, configurable: true
        });
    } catch (e) {
        // Extremely locked-down environments: fall back to the maridew* names
        // and patch the page-level lookups below.
    }

    var _pollerStarted = false;
    var _lastBlobStr = null;

    function boot() {
        handleGoogleReturn().then(function (g) {
            if (g && g.ok) { window.location.replace(location.pathname + location.hash); return; }
            if (g && g.error) _pendingAuthError = g.error;
            return loadSession().then(function (uid) {
                if (uid) {                    // signed in: page loads normally
                    _sessionSignedIn = true;
                    runPageOnloadIfReady();
                    startCloudPoller(uid);
                    return;
                }
                showAuthGate();                  // not signed in: show the gate only
            });
        })['catch'](function () { showAuthGate(); });
    }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }

    // ------------------------------------------------ desktop → web pull loop
    // The desktop app pushes its whole encrypted database after every change;
    // this loop merges new cloud payloads into this browser and nudges the
    // dashboard to re-render when desktop entries actually arrived.
    //
    // It parks on /data/wait (a long-poll) so a save on another device shows
    // up within a couple of seconds, and only falls back to the plain 20 s
    // poll when the sync server predates that endpoint.
    // ---------------------------------------------------- reload-when-idle
    // A remote change merges into IndexedDB immediately, but the visible page
    // only re-renders via reload. Never reload while the user is mid-form
    // (open overlay, lock screen, or a focused field) — it used to discard
    // half-typed transactions the moment another device saved (old P0).
    // The flag stays pending and this timer retries until the user is idle.
    var _reloadTimer = null;
    function pageBusyForReload() {
        if (document.getElementById('mw-lock')) return true;
        var overlays = document.querySelectorAll('.fixed.inset-0');
        for (var i = 0; i < overlays.length; i++) {
            if (!overlays[i].classList.contains('hidden')) return true;
        }
        var ae = document.activeElement;
        return !!(ae && ae !== document.body
            && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA'
                || ae.tagName === 'SELECT' || ae.isContentEditable));
    }
    function reloadWhenIdle() {
        if (_reloadTimer) return;
        _reloadTimer = setInterval(function () {
            if (pageBusyForReload()) return;
            clearInterval(_reloadTimer);
            _reloadTimer = null;
            window.location.reload();
        }, 3000);
    }

    function startCloudPoller(uid) {
        if (_pollerStarted) return;
        _pollerStarted = true;
        var waitStreak = 0;      // consecutive replies without a `changed` field
        var legacyMode = false;  // old server: keep the historical 20 s poll
        var inFlight = false;
        var timer = null;

        function next(ms) {
            if (timer) clearTimeout(timer);
            timer = setTimeout(loop, ms);
        }

        // One GET /data + merge + optional re-render. Resolves true when the
        // server answered, false on any network/apply failure.
        function pullOnce() {
            return getCloudToken(uid).then(function (token) {
                if (!token) return false;
                return cloudApi('/data', { headers: { Authorization: 'Bearer ' + token } }).then(function (res) {
                    if (!res.ok) return false;
                    if (res.updatedAt) _lastUpdatedAt = res.updatedAt;
                    if (!res.blob) return true;
                    var fp = JSON.stringify(res.blob);   // cheap pre-decrypt change check
                    if (fp === _lastBlobStr) return true;
                    return getCloudEncKey(uid).then(function (encKey) {
                        if (!encKey) return true;
                        return decryptPayload(encKey, res.blob).then(function (payload) {
                            return applyCloudPayload(uid, payload).then(function (changed) {
                                _lastBlobStr = fp;       // fingerprint only after a clean apply
                                if (changed) {
                                    reloadWhenIdle();   // re-render from merged cache — but never mid-form
                                }
                                return true;
                            });
                        });
                    });
                });
            })['catch'](function () { return false; });   // offline: caller backs off
        }

        function loop() {
            if (inFlight) return;
            // Hidden tabs do no cloud work at all (as before); the visibility
            // listener below re-arms immediately instead of waiting it out.
            if (document.hidden) { next(10000); return; }
            inFlight = true;
            var release = function (ms) { inFlight = false; next(ms); };

            if (legacyMode) { pullOnce()['then'](function () { release(20000); }); return; }

            waitForCloudChange(uid, _lastUpdatedAt, 20).then(function (res) {
                if (res === null) { release(60000); return; }        // no session yet
                if (!res.ok || typeof res.changed !== 'boolean') {
                    // Old worker (404) or a transient fault. Three strikes and
                    // the long-poll is off for good; the 20 s poll still keeps
                    // this tab in sync either way. Plain network failures are
                    // not strikes - they just back off and retry.
                    if (res.network) { release(10000); return; }
                    if (++waitStreak >= 3) { legacyMode = true; release(20000); return; }
                    release(5000);
                    return;
                }
                waitStreak = 0;
                if (!res.changed) { release(0); return; }            // full timeout: re-arm
                pullOnce()['then'](function (ok) { release(ok ? 0 : 5000); });
            })['catch'](function () { release(10000); });
        }

        document.addEventListener('visibilitychange', function () {
            if (!document.hidden) next(0);
        });
        loop();
    }
})();

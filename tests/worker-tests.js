// Tests for sync-worker/worker.js - the real worker module, driven through its
// fetch() handler against an in-memory KV. Focus: the change-notification path
// (PUT /data writes the meta sidecar; GET /data/meta and GET /data/wait expose
// it) that lets the desktop app and the phone merge another device's changes
// in seconds instead of waiting out a pull timer - plus the pull-on-save
// contract the desktop app leans on: a save's own PUT stamp is echoed by
// /data/meta, and a reply that crossed that PUT reads as a strictly newer one.
// Run with: node tests/worker-tests.js   (no dependencies, no framework)
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const TOKEN_SECRET = 'worker-test-secret-0123456789';

// worker.js is an ES module living in a folder with no package.json, so plain
// node would parse it as CommonJS. Copy it to a .mjs file and import that.
const workerPath = path.join(__dirname, '..', 'sync-worker', 'worker.js');
const tmpPath = path.join(os.tmpdir(), 'maridew-worker-test-' + process.pid + '.mjs');
fs.writeFileSync(tmpPath, fs.readFileSync(workerPath, 'utf8'));

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try { await fn(); passed++; console.log('ok   ' + name); }
    catch (e) { failed++; console.error('FAIL ' + name + '\n  ' + (e && e.stack || e)); }
}

function kvStub() {
    const store = new Map();
    return {
        store,
        async get(k) { return store.has(k) ? store.get(k) : null; },
        async put(k, v) { store.set(k, String(v)); },
    };
}

// Same token shape issueToken() mints: HMAC-SHA256 over "name.tv.exp".
function mintToken(name, tv, expSec) {
    const payload = name + '.' + (tv || 1) + '.' + (expSec || Math.floor(Date.now() / 1000) + 3600);
    const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('hex');
    return payload + '.' + sig;
}

async function main() {
    const worker = (await import(pathToFileURL(tmpPath).href)).default;
    const kv = kvStub();
    const env = { SYNC_KV: kv, TOKEN_SECRET };

    async function call(p, opts) {
        const res = await worker.fetch(new Request('https://maridew-sync.test' + p, opts || {}), env);
        let body = null;
        try { body = await res.json(); } catch (e) { body = null; }
        return { status: res.status, body };
    }
    const get = (p, token) => call(p, token ? { headers: { Authorization: 'Bearer ' + token } } : {});
    const postJson = (p, obj) => call(p, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(obj),
    });
    const putJson = (p, obj, token) => call(p, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(obj),
    });

    // A real account + token, minted by the worker's own /signup.
    const r0 = await postJson('/signup', { username: 'waiter', authHash: 'a'.repeat(64) });
    assert.strictEqual(r0.status, 201, 'signup should succeed: ' + JSON.stringify(r0.body));
    const token = r0.body.token;
    assert.ok(token, 'signup should return a token');

    const blobA = 'iv-1:ciphertext-A';
    let stampA = null;

    await test('PUT /data stores the blob and returns a stamp', async () => {
        const r = await putJson('/data', { blob: blobA }, token);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.ok, true);
        assert.ok(r.body.updatedAt, 'updatedAt expected');
        stampA = r.body.updatedAt;
    });

    await test('PUT /data writes a tiny meta sidecar next to the blob', async () => {
        const raw = kv.store.get('meta:waiter');
        assert.ok(raw, 'meta:waiter key should exist after a push');
        const meta = JSON.parse(raw);
        assert.strictEqual(meta.updatedAt, stampA);
        assert.strictEqual(meta.bytes, blobA.length);
        assert.ok(raw.length < 200, 'meta sidecar must stay tiny, got ' + raw.length + ' bytes');
    });

    await test('GET /data/meta returns the stamp without the blob', async () => {
        const r = await get('/data/meta', token);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.ok, true);
        assert.strictEqual(r.body.updatedAt, stampA);
        assert.strictEqual(r.body.bytes, blobA.length);
        assert.strictEqual(r.body.blob, undefined, 'the blob must not be served here');
        assert.ok(JSON.stringify(r.body).length < 300, 'meta response should stay tiny');
    });

    await test('GET /data/meta backfills a record written before the sidecar', async () => {
        // Legacy layout: data:<name> only, no meta:<name>.
        kv.store.set('user:legacy', JSON.stringify({ authHash: 'x', tv: 1 }));
        kv.store.set('data:legacy', JSON.stringify({ blob: 'old-blob', updatedAt: '2026-01-02T03:04:05.000Z' }));
        const legacyToken = mintToken('legacy');
        const r = await get('/data/meta', legacyToken);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.updatedAt, '2026-01-02T03:04:05.000Z');
        assert.strictEqual(r.body.bytes, 'old-blob'.length);
        assert.ok(kv.store.get('meta:legacy'), 'backfill should persist the sidecar');
    });

    await test('the notification endpoints require a valid bearer token', async () => {
        const anon = await get('/data/wait?since=');
        assert.strictEqual(anon.status, 401);
        const bad = await get('/data/meta', 'waiter.1.9999999999.deadbeef');
        assert.strictEqual(bad.status, 401);
        const bad2 = await get('/data/wait?since=', 'not-a-token');
        assert.strictEqual(bad2.status, 401);
    });

    await test('GET /data/wait times out with changed:false', async () => {
        const t0 = Date.now();
        const r = await get('/data/wait?since=' + encodeURIComponent(stampA) + '&timeout=1', token);
        const ms = Date.now() - t0;
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.ok, true);
        assert.strictEqual(r.body.changed, false, 'nothing changed while waiting');
        assert.strictEqual(r.body.updatedAt, stampA);
        assert.ok(ms >= 800, 'should have held the request open, returned after ' + ms + 'ms');
        assert.ok(ms < 5000, 'should respect the timeout, returned after ' + ms + 'ms');
    });

    await test('GET /data/wait clamps a zero timeout to one second', async () => {
        const t0 = Date.now();
        const r = await get('/data/wait?since=' + encodeURIComponent(stampA) + '&timeout=0', token);
        const ms = Date.now() - t0;
        assert.strictEqual(r.body.changed, false);
        assert.ok(ms >= 800, 'timeout=0 must clamp up, returned after ' + ms + 'ms');
    });

    await test('GET /data/wait answers immediately when since is already stale', async () => {
        const t0 = Date.now();
        const r = await get('/data/wait?since=2020-01-01T00:00:00.000Z&timeout=5', token);
        const ms = Date.now() - t0;
        assert.strictEqual(r.body.changed, true, JSON.stringify(r.body));
        assert.strictEqual(r.body.updatedAt, stampA);
        assert.ok(ms < 1500, 'a known change must not wait, returned after ' + ms + 'ms');
    });

    await test('a push from another device wakes a waiting request', async () => {
        const started = Date.now();
        const waiting = get('/data/wait?since=' + encodeURIComponent(stampA) + '&timeout=8', token);
        await new Promise(r => setTimeout(r, 300));
        const blobB = 'iv-2:ciphertext-B-from-another-device';
        const pushed = await putJson('/data', { blob: blobB }, token);
        assert.strictEqual(pushed.body.ok, true);
        const res = await waiting;
        const ms = Date.now() - started;
        assert.strictEqual(res.body.changed, true, JSON.stringify(res.body));
        assert.strictEqual(res.body.updatedAt, pushed.body.updatedAt);
        assert.ok(ms < 6000, 'notification must beat the 8s timeout, got ' + ms + 'ms');
        console.log('     (waiter woke ' + ms + 'ms after the push; poll interval is 2000ms)');
    });

    await test('the follower can then see the new stamp via /data/meta', async () => {
        const r = await get('/data/meta', token);
        assert.strictEqual(r.body.updatedAt, JSON.parse(kv.store.get('meta:waiter')).updatedAt);
        assert.strictEqual(r.body.bytes, 'iv-2:ciphertext-B-from-another-device'.length);
    });

    await test('a client with no local stamp (since=) is told at once', async () => {
        const t0 = Date.now();
        const r = await get('/data/wait?since=&timeout=5', token);
        assert.strictEqual(r.body.changed, true, JSON.stringify(r.body));
        assert.ok(Date.now() - t0 < 1500, 'first sync must not wait');
    });

    await test('pull-on-save: a reply that crossed our push reads as a newer stamp', async () => {
        // What CloudSyncService.PullOnSaveAsync does after an upload: peek at
        // the sidecar, pull the blob only when the stamp moved past our own
        // write, and do nothing when it still equals it.
        const mine = await putJson('/data', { blob: 'iv-3:desktop-save' }, token);
        assert.strictEqual(mine.body.ok, true, JSON.stringify(mine.body));
        await new Promise(r => setTimeout(r, 5));   // distinct ms: same-ms writes share a stamp

        const idle = await get('/data/meta', token);
        assert.strictEqual(idle.body.updatedAt, mine.body.updatedAt,
            'no reply: the peek equals our own write, so no follow-up pull fires');

        // The phone's reply lands while the desktop is still inside its save.
        const reply = await putJson('/data', { blob: 'iv-4:phone-reply' }, token);
        assert.strictEqual(reply.body.ok, true, JSON.stringify(reply.body));
        const meta = await get('/data/meta', token);
        assert.ok(meta.body.updatedAt > mine.body.updatedAt,
            'a crossed reply must read as strictly newer than our own write');

        const pull = await get('/data', token);
        assert.strictEqual(pull.body.updatedAt, meta.body.updatedAt, 'GET agrees with the peek');
        assert.strictEqual(pull.body.blob, 'iv-4:phone-reply', 'the reply is what gets merged');
    });

    fs.unlinkSync(tmpPath);
    console.log('\nworker-tests: ' + passed + ' passed, ' + failed + ' failed');
    process.exit(failed ? 1 : 0);
}

main().catch(e => {
    try { fs.unlinkSync(tmpPath); } catch (ignored) { /* already gone */ }
    console.error('worker-tests: fatal: ' + (e && e.stack || e));
    process.exit(1);
});

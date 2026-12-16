import { WebSocket } from 'ws';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomBytes, createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const workspace = name => ({
    settings: { generals: {}, notifications: {}, shortcuts: {}, extensions: {} },
    tabGroups: [{ name, shared: false, id: 'work', tabs: [] }],
});
const change = (baseRevision, name) => ({ schemaVersion: 1, changeId: randomUUID(), baseRevision, workspace: workspace(name) });

test('Biscuit Sync API with local Workers, D1 and Durable Objects', { timeout: 50000 }, async t => {
    const output = '.cloudflare/output/v1/workers/default/';
    const config = JSON.parse(await readFile(output + 'worker.config.json', 'utf8'));
    assert.equal(config.workersDev, false);
    assert.equal(config.previewUrls, false);
    assert.equal(config.env.DB.type, 'd1');
    assert.equal(config.env.AUTH_MODE.value, 'device');
    assert.equal(config.env.MAILER, undefined);
    assert.equal(config.exports.Room.storage, 'sqlite');
    const script = await readFile(output + 'bundle/' + config.manifest.mainModule, 'utf8');
    const mf = new Miniflare(convertV4MiniflareOptions({
        modules: true, script, compatibilityDate: config.compatibilityDate,
        bindings: { AUTH_MODE: config.env.AUTH_MODE.value }, d1Databases: ['DB'], durableObjects: { ROOM: { className: 'Room', useSQLite: true } },
        host: '127.0.0.1', port: 0, outboundService: () => { throw Error('Network disabled'); },
    }));
    t.after(async () => mf.dispose());
    const db = await mf.getD1Database('DB');
    for (const file of ['0001', '0002']) {
        for (const sql of (await readFile('migrations/' + file + '.sql', 'utf8')).split(';')) {
            if (sql.trim()) await db.prepare(sql).run();
        }
    }
    async function device(id, status = 'active', ttl = 3600) {
        const token = randomBytes(32).toString('hex');
        const digest = createHash('sha256').update(token).digest('hex');
        await db.prepare('INSERT OR IGNORE INTO owners VALUES(?,?)').bind(id, status).run();
        await db.prepare('INSERT INTO devices(digest,owner,expires) VALUES(?,?,unixepoch()+?)').bind(digest, id, ttl).run();
        return {
            get: () => mf.dispatchFetch('https://local/v1/sync', { headers: { Authorization: 'Bearer ' + token } }),
            put: body => mf.dispatchFetch('https://local/v1/sync', { method: 'PUT',
                headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
            openSocket: async () => {
                const url = new URL('/v1/realtime', await mf.ready);
                assert.equal(url.hostname, '127.0.0.1');
                url.protocol = 'ws:';
                const client = new WebSocket(url, { headers: { Authorization: 'Bearer ' + token } });
                await once(client, 'open');
                return client;
            },
            connect: () => mf.dispatchFetch('https://local/v1/realtime', { headers: { Authorization: 'Bearer ' + token, Upgrade: 'websocket' } }),
            revoke: () => db.prepare('UPDATE devices SET revoked=1 WHERE digest=?').bind(digest).run(),
        };
    }
    const a = await device('alice'), b = await device('alice'), other = await device('bob');
    await t.test('info and no password or signup endpoint', async () => {
        const info = await mf.dispatchFetch('https://local/v1/info');
        assert.equal(info.status, 200);
        assert.deepEqual((await info.json()).auth, ['device']);
        assert.equal((await mf.dispatchFetch('https://local/v1/auth/request', { method: 'POST' })).status, 404);
        for (const path of ['password', 'signup']) {
            assert.equal((await mf.dispatchFetch('https://local/v1/' + path, { method: 'POST' })).status, 401);
        }
    });
    await t.test('no implicit login, isolation, bans and expiry', async () => {
        assert.equal((await mf.dispatchFetch('https://local/v1/sync')).status, 401);
        for (const status of ['blocked','review','unverified']) {
            const d = await device(status, status);
            assert.equal((await d.put(change(0,'x'))).status, 401);
            assert.equal((await d.connect()).status, 401);
        }
        assert.equal((await (await device('old', 'active', -1)).get()).status, 401);
        assert.deepEqual(await (await a.get()).json(), { state: null });
        assert.equal((await a.put({ ...change(0, 'x'), workspace: {} })).status, 422);
        const unsafe = change(0, 'reserved key');
        unsafe.workspace.settings.generals.constructor = {};
        assert.equal((await a.put(unsafe)).status, 422);
        const localFields = change(0, 'x');
        localFields.workspace.settings.downloads = { location: 'local-only' };
        assert.equal((await a.put(localFields)).status, 422);
        const duplicate = change(0, 'x');
        duplicate.workspace.tabGroups.push(duplicate.workspace.tabGroups[0]);
        assert.equal((await a.put(duplicate)).status, 422);
        assert.equal((await a.put(change(0, 'x'.repeat(1500000)))).status, 413);
    });
    await t.test('two concurrent first uploads, retransmission and stale edit', async () => {
        const first = change(0,'A'), second = change(0,'B');
        const results = await Promise.all([a.put(first), b.put(second)]);
        assert.deepEqual(results.map(r => r.status).sort(), [200,409]);
        const accepted = results[0].status === 200 ? first : second;
        assert.equal((await a.put(accepted)).status, 200);
        assert.equal((await b.put({ ...accepted, workspace: workspace('modified') })).status, 409);
        const {state} = await (await b.get()).json();
        assert.equal(state.revision, 1);
        assert.deepEqual(state.workspace, accepted.workspace);
        assert.equal((await other.put({ ...change(1, 'wrong'), owner: 'alice' })).status, 409);
        assert.equal((await (await other.get()).json()).state, null);
    });
    await t.test('revision notification, large payload, update race and device revocation', { timeout: 8000 }, async () => {
        const response = await b.connect();
        assert.equal(response.status, 101);
        const socket = response.webSocket;
        socket.accept();
        try {
            const notified = new Promise(resolve => socket.addEventListener('message', e => resolve(JSON.parse(e.data)), {once:true}));
            const large = change(1, 'a'.repeat(586054));
            assert.equal((await a.put(large)).status, 200);
            assert.deepEqual(await notified, { revision: 2 });
            assert.equal((await (await b.get()).json()).state.workspace.tabGroups[0].name.length,586054);
            const result = await Promise.all([a.put(change(2, 'a')), b.put(change(2,'b'))]);
            assert.deepEqual(result.map(r => r.status).sort(), [200,409]);
            await b.revoke();
            assert.equal((await b.get()).status,401);
            assert.equal((await b.put(change(3, 'x'))).status,401);
            assert.equal((await a.put(change(3, 'continued'))).status,200);
            assert.equal((await (await a.get()).json()).state.revision,4);
        } finally { socket.close(); }
    });
    await t.test('suspension closes existing sockets and prevents reconnection', { timeout: 21000 }, async () => {
        const old = await device('retired'), active = await device('retired');
        const socket = await old.openSocket();
        try {
            const closed = new Promise(resolve => {
                socket.addEventListener('message', () => resolve('unexpected notification'));
                socket.addEventListener('close', event => resolve(event.code));
            });
            await old.revoke();
            assert.equal((await (await active.put(change(0, 'new'))).json()).state.revision, 1);
            // workerd can keep the TCP connection for ~10 s after sending the close frame.
            // Require the socket to leave OPEN promptly, and independently verify its close code.
            for (let i = 0; i < 100 && socket.readyState === WebSocket.OPEN; ++i) await wait(20);
            assert.ok([WebSocket.CLOSING, WebSocket.CLOSED].includes(socket.readyState));
            assert.equal((await old.get()).status, 401);
            assert.equal(await closed, 1008);
            assert.equal((await old.connect()).status, 401);
            await db.prepare("UPDATE owners SET status='blocked' WHERE id='retired'").run();
            assert.equal((await active.get()).status, 401);
            assert.equal((await active.put(change(1, 'no'))).status, 401);
        } finally { socket.terminate(); }
    });
    if (process.env.BISCUIT_SOURCE) await t.test('desktop SyncState round trip with local-only settings', async () => {
        const desktop = (action, state) => JSON.parse(execFileSync(process.execPath, ['test/desktop.cjs', action], {
            input: state && JSON.stringify(state), encoding: 'utf8', timeout: 8000,
        }));
        const left = await device('desktop'), right = await device('desktop');
        const initial = desktop('create');
        assert.equal('downloads' in initial.settings, false);
        assert.equal('sitePermissions' in initial.settings, false);
        assert.equal('muted' in initial.settings.notifications, false);
        assert.equal('childTabs' in initial.tabGroups[0].tabs[0], false);
        assert.equal((await left.put({ ...change(0, ''), workspace: initial })).status, 200);
        const { state } = await (await right.get()).json();
        const updated = desktop('edit', state);
        assert.equal((await right.put({ ...change(state.revision, ''), workspace: updated })).status, 200);
        const back = await (await left.get()).json();
        assert.equal(back.state.revision, 2);
        assert.deepEqual(desktop('verify', back.state), updated);
    });
});

test('device CLI requires exactly one changed device in the D1 response', async t => {
    const { DatabaseSync } = await import('node:sqlite');
    const { spawnSync } = await import('node:child_process');
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    for (const file of ['0001', '0002']) db.exec(await readFile('migrations/' + file + '.sql', 'utf8'));
    db.exec("INSERT INTO owners VALUES('suspended','blocked')");
    const key = randomBytes(32).toString('hex');
    const check = input => spawnSync(process.execPath, ['tools/device.mjs', 'check'], { input }).status;
    const change = (action, owner) => {
        const sql = execFileSync(process.execPath, ['tools/device.mjs', action, owner], { input: key, encoding: 'utf8' });
        const batch = sql.split(';').filter(s => s.trim()).map(s => ({ success: true, results: db.prepare(s).all() }));
        return check(JSON.stringify(batch));
    };
    assert.equal(change('issue', 'suspended'), 1);
    assert.equal(change('issue', 'active'), 0);
    assert.equal(change('revoke', 'wrong'), 1);
    assert.equal(db.prepare('SELECT revoked FROM devices').get().revoked, 0);
    assert.equal(change('revoke', 'active'), 0);
    assert.equal(db.prepare('SELECT revoked FROM devices').get().revoked, 1);
    assert.equal(change('revoke', 'active'), 1);
    assert.equal(check(''), 1);
    assert.equal(check('[{"results":[{"device_changed":1},{"device_changed":1}]}]'), 1);
});

test('partial production settings cannot select the device Worker', async () => {
    const { productionTarget } = await import('../tools/production-target.ts');
    const host = 'sync.example.invalid', id = randomUUID();
    const full = { SYNC_PRODUCTION_HOST: host, SYNC_PRODUCTION_DATABASE_ID: id };
    assert.equal(productionTarget({}), undefined);
    for (const env of [
        { SYNC_PRODUCTION_DATABASE_ID: id }, { SYNC_PRODUCTION_HOST: host }, { SYNC_ALLOW_REGISTRATION: 'true' },
        { ...full, SYNC_PRODUCTION_HOST: '' }, { ...full, SYNC_PRODUCTION_DATABASE_ID: '-'.repeat(36) },
        { ...full, SYNC_ALLOW_REGISTRATION: 'yes' },
    ]) assert.throws(() => productionTarget(env), /production configuration/);
    assert.deepEqual(productionTarget(full), { host, id, registration: false });
    assert.deepEqual(productionTarget({ ...full, SYNC_ALLOW_REGISTRATION: 'true' }), { host, id, registration: true });
});

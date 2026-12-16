import { stageLegacy } from '../tools/stage-legacy.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { Miniflare, convertV4MiniflareOptions, Response } from 'miniflare';
import { addressKey, hash } from '../src/identity.ts';

const random = () => randomBytes(32).toString('hex');
const host = 'verify.example.invalid';
const example = name => name + '@example.invalid';

// Mail goes to a process-local Map. No production bypass, real mail, debug endpoint or secret on disk.
const wrapper = `
import worker from './server.js';
export { Room } from './server.js';
export default {
    async fetch(request, env, ctx) {
        const pending = [];
        const mail = { async send(message) {
            const response = await env.INBOX.fetch('https://mail.invalid/', {
                method: 'POST', body: JSON.stringify(message),
            });
            if (!response.ok) throw Error('delivery unavailable');
            return { messageId: 'test' };
        }};
        let queries = 0;
        let transientFailures = Number(env.MARKER_FAILURES);
        const db = {
            prepare(query) {
                queries++;
                if (query.includes('SET sent=1') && transientFailures-- > 0) {
                    throw Error('temporary marker failure');
                }
                const stmt = env.DB.prepare(query);
                if (env.EXPIRE_ON_WRITE && /^(INSERT INTO|UPDATE) states/.test(query)) {
                    return { bind: (...params) => ({ async first() {
                        await env.DB.prepare('UPDATE devices SET expires=unixepoch()-1').run();
                        return stmt.bind(...params).first();
                    } }) };
                }
                return stmt;
            },
            batch(statements) { return env.DB.batch(statements); },
        };
        const res = await worker.fetch(request, { ...env, DB: db, MAILER: mail }, {
            exports: ctx.exports, waitUntil(p) { pending.push(p); },
        });
        await Promise.all(pending);
        res.headers.set('Test-SQL-Count', String(queries));
        return res;
    }
};`;

async function harness(t, registration = false, { markerFailures = 0, expireOnWrite = false } = {}) {
    const output = '.cloudflare/output/v1/workers/default/';
    const config = JSON.parse(await readFile(output + 'worker.config.json', 'utf8'));
    assert.equal(config.env.AUTH_MODE.value, 'email');
    assert.equal(config.env.MAILER.type, 'send-email');
    assert.equal(config.env.ALLOW_REGISTRATION.value, 'false');
    for (const name of ['ADDRESS_KEY','CODE_KEY','SESSION_KEY','MAIL_FROM','TURNSTILE_SECRET','TURNSTILE_HOST']) {
        assert.equal(config.env[name].type, 'secret');
    }
    const script = await readFile(output + 'bundle/' + config.manifest.mainModule, 'utf8');
    const key = random(), inbox = new Map();
    let checks = 0;
    const ratelimits = {};
    for (const name of ['SEND_LIMIT', 'VERIFY_LIMIT', 'REFRESH_LIMIT']) {
        const binding = config.env[name];
        ratelimits[name] = { namespace_id: binding.namespace, simple: binding.simple };
    }
    const mf = new Miniflare(convertV4MiniflareOptions({
        modules: [
            { type: 'ESModule', path: 'wrapper.js', contents: wrapper },
            { type: 'ESModule', path: 'server.js', contents: script },
        ],
        host: '127.0.0.1', port: 0, compatibilityDate: config.compatibilityDate,
        d1Databases: ['DB'], durableObjects: { ROOM: { className: 'Room', useSQLite: true } }, ratelimits,
        bindings: {
            AUTH_MODE: 'email', ALLOW_REGISTRATION: String(registration),
            MARKER_FAILURES: String(markerFailures), EXPIRE_ON_WRITE: expireOnWrite,
            MAIL_FROM: example('sender'), ADDRESS_KEY: key, CODE_KEY: random(), SESSION_KEY: random(),
            TURNSTILE_HOST: host, TURNSTILE_SITE_KEY: 'example-key', TURNSTILE_SECRET: random(),
        },
        serviceBindings: { INBOX: async req => {
            const { to, text } = await req.json();
            if (to === example('failure')) return new Response(null, { status: 503 });
            if (text.includes('create a Biscuit Sync account')) {
                assert.ok(text.includes('another device') && text.includes('確認後にアカウントを作成'));
            }
            const code = text.match(/^\d{8}$/m)?.[0];
            if (!code || !to.endsWith('@example.invalid')) throw Error('unexpected message');
            inbox.set(to, [...(inbox.get(to) ?? []), code]);
            return new Response('accepted');
        } },
        outboundService: async req => {
            if (req.url !== 'https://challenges.cloudflare.com/turnstile/v0/siteverify') throw Error('Network disabled');
            checks++;
            const proof = new URLSearchParams(await req.text()).get('response');
            return Response.json({
                success: proof !== 'invalid', hostname: proof === 'host' ? 'other.invalid' : host,
                action: proof === 'action' ? 'other' : 'biscuit_sync_email',
            });
        },
    }));
    t.after(() => mf.dispose());
    const db = await mf.getD1Database('DB');
    for (const file of ['0001', '0002']) {
        for (const sql of (await readFile('migrations/' + file + '.sql', 'utf8')).split(';')) {
            if (sql.trim()) await db.prepare(sql).run();
        }
    }
    async function seed(name, status = 'active', verified = 1) {
        const id = randomUUID();
        await db.prepare('INSERT INTO owners VALUES(?,?)').bind(id, status).run();
        await db.prepare('INSERT INTO email_identities VALUES(?,?,?)')
            .bind(await addressKey(key, example(name)), id, verified).run();
        return id;
    }
    let ip = 0;
    const call = (path, data, token, addr, method) => mf.dispatchFetch('https://' + host + '/v1/' + path, {
        method: method ?? (data ? 'POST' : 'GET'),
        headers: { 'CF-Connecting-IP': addr ?? '192.0.2.' + (++ip), 'Content-Type': 'application/json',
            ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: data && JSON.stringify(data),
    });
    const request = async (email, purpose = 'login') => {
        const res = await call('auth/request', { email, purpose, turnstile: random() });
        assert.equal(res.status, 202);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        const json = await res.json();
        assert.deepEqual(Object.keys(json).sort(), ['challengeId', 'expiresIn']);
        return json.challengeId;
    };
    const verify = (challengeId, code) => call('auth/verify', { challengeId, code });
    return { db, lookupKey: key, seed, inbox, call, request, verify, checks: () => checks };
}

test('existing verified identity resumes the same owner once; refresh rotates and logout revokes', async t => {
    const { db, seed, inbox, call, request, verify } = await harness(t);
    const challenge = await call('auth/challenge');
    assert.equal(challenge.status, 200);
    assert.match(challenge.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.match(await challenge.text(), /data-action="biscuit_sync_email"/);
    const info = await (await call('info')).json();
    assert.equal(info.registration, false);
    assert.equal(info.autoRegistration, false);
    const owner = await seed('alice');
    await db.prepare("INSERT INTO states(owner,revision,updated,workspace) VALUES(?,9,'2026-12-10','{}')").bind(owner).run();
    const id = await request(' ALICE@example.invalid ');
    const code = inbox.get(example('alice'))?.[0];
    assert.ok(code);
    const results = await Promise.all([verify(id, code), verify(id, code)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200,401]);
    const session = await results.find(r => r.ok).json();
    assert.equal(session.owner, owner);
    assert.equal((await (await call('sync', null, session.accessToken)).json()).state.revision, 9);
    assert.equal((await call('sync', null, session.refreshToken)).status, 401);
    const forged = random() + '.' + random();
    for (const rejected of [
        await call('sync', null, forged),
        await call('auth/refresh', { refreshToken: forged }),
        await call('auth/refresh', { refreshToken: session.accessToken }),
        await call('sync', null, session.refreshToken),
    ]) {
        assert.equal(rejected.status, 401);
        assert.equal(rejected.headers.get('Test-SQL-Count'), '0');
    }
    const stored = await db.prepare('SELECT * FROM devices').first();
    assert.ok(stored.digest === await hash(session.accessToken) && stored.refresh_digest === await hash(session.refreshToken));
    const refresh = () => call('auth/refresh', { refreshToken: session.refreshToken });
    const refreshed = await Promise.all([refresh(), refresh()]);
    assert.deepEqual(refreshed.map(r => r.status).sort(), [200,401]);
    const next = await refreshed.find(r => r.ok).json();
    assert.equal((await call('sync', null, session.accessToken)).status, 401);
    assert.equal((await call('sync', null, next.accessToken)).status, 200);
    assert.equal((await call('logout', {}, next.accessToken)).status, 204);
    assert.equal((await call('auth/refresh', { refreshToken: next.refreshToken })).status, 401);
    assert.equal((await call('sync', null, next.accessToken)).status, 401);
});

test('uniform receipts, blocked identities, pre-registration and provider failure', async t => {
    const { call, seed, inbox, db, request, verify } = await harness(t);
    for (const status of ['blocked', 'unverified', 'review']) {
        await seed(status, status);
        await request(example(status));
    }
    await seed('pending', 'active', 0);
    await request(example('pending'));
    await request(example('new'));
    await request(example('new'), 'register');
    assert.equal(inbox.size, 0);
    assert.equal((await db.prepare('SELECT count(*) n FROM email_challenges').first()).n, 0);
    await seed('failure');
    const failed = await request(example('failure'));
    assert.equal((await db.prepare('SELECT sent FROM email_challenges WHERE id=?').bind(failed).first()).sent, 0);
    assert.equal((await verify(failed, '00000000')).status, 401);
    for (const route of ['password', 'signup', 'token', 'reset']) {
        const rejected = await call('auth/' + route, {});
        assert.equal(rejected.status, 404);
        assert.equal(rejected.headers.get('Test-SQL-Count'), '0');
    }
    const device = random();
    await db.prepare('INSERT INTO devices(digest,owner,expires) VALUES(?,?,unixepoch()+300)')
        .bind(await hash(device), await seed('former')).run();
    assert.equal((await call('sync', null, device)).status, 401);
});

test('unified requests never enroll suspended or pending owners and only issue one session per code', async t => {
    const { seed, inbox, request, verify, db } = await harness(t, true);
    await seed('pending', 'active', 0);
    for (const status of ['blocked','review','unverified','pending']) {
        if (status !== 'pending') await seed(status, status);
        await request(example(status), 'register');
        await request(example(status), 'login');
    }
    assert.equal(inbox.size, 0);
    const email = example('signup');
    const id = await request(email, 'register');
    assert.equal((await db.prepare('SELECT count(*) n FROM owners').first()).n, 4);
    const code = inbox.get(email)[0];
    const results = await Promise.all([verify(id, code), verify(id, code)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 401]);
    assert.equal((await db.prepare('SELECT count(*) n FROM owners').first()).n, 5);
    const race = await request(example('race'), 'register');
    await seed('race', 'blocked');
    assert.equal((await verify(race, inbox.get(example('race'))[0])).status, 401);
    assert.equal((await db.prepare('SELECT count(*) n FROM devices').first()).n, 1);
});

test('attempt budget, expiry, cross-challenge use and suspension between send and verify', async t => {
    const { db, seed, inbox, request, verify } = await harness(t);
    for (const name of ['tries', 'late', 'banned']) {
        const owner = await seed(name);
        const id = await request(example(name));
        const code = inbox.get(example(name))[0];
        const wrong = code === '00000000' ? '00000001' : '00000000';
        if (name === 'tries') {
            const responses = await Promise.all(Array.from({ length: 6 }, () => verify(id, wrong)));
            assert.ok(responses.every(r => r.status === 401));
            assert.equal((await db.prepare('SELECT attempts FROM email_challenges WHERE id=?').bind(id).first()).attempts, 5);
        } else if (name === 'late') {
            await db.prepare('UPDATE email_challenges SET created=unixepoch()-300 WHERE id=?').bind(id).run();
        } else {
            await db.prepare("UPDATE owners SET status='blocked' WHERE id=?").bind(owner).run();
        }
        assert.equal((await verify(id, code)).status, 401);
        const tampered = id.slice(0, -1) + (id.endsWith('a') ? 'b' : 'a');
        for (const badId of [randomUUID(), tampered]) {
            const rejected = await verify(badId, code);
            assert.equal(rejected.status, 401);
            assert.equal(rejected.headers.get('Test-SQL-Count'), '0');
        }
    }
    assert.equal((await db.prepare('SELECT count(*) n FROM devices').first()).n, 0);
});

test('parallel sends, shared recipient quota and global delivery cap', async t => {
    const { request, inbox, db, seed } = await harness(t);
    await seed('alice');
    const email = example('alice');
    await Promise.all([request(email), request(email.toUpperCase()), request(email)]);
    assert.equal(inbox.get(email).length, 1);
    for (let i = 0; i < 5; i++) {
        await db.prepare('UPDATE email_challenges SET created=created-61').run();
        await request(email);
    }
    assert.equal(inbox.get(email).length, 5);
    await db.prepare(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<100)
        INSERT INTO email_challenges(id,address,purpose,owner,proof,created)
        SELECT 'row'||x,'addr'||x,'login','test','test',unixepoch() FROM n`).run();
    await seed('another');
    await request(example('another'));
    assert.equal(inbox.has(example('another')), false);
});

test('Turnstile host, action, payload bounds and independent request/verify limits', async t => {
    const { call, db, checks, seed, request, inbox } = await harness(t);
    const email = example('limited');
    await seed('limited');
    const id = await request(email);
    const sameIp = '192.0.2.200';
    const body = { email, purpose: 'login', turnstile: 'invalid' };
    for (const turnstile of ['invalid', 'action', 'host']) {
        const rejected = await call('auth/request', { ...body, turnstile });
        assert.equal(rejected.status, 403);
        assert.equal(rejected.headers.get('Test-SQL-Count'), '0');
    }
    assert.equal((await call('auth/request', { ...body, email: 'a\r\nb@example.invalid' })).status, 400);
    assert.equal((await call('auth/request', { ...body, extra: 'x'.repeat(4100) })).status, 413);
    const before = checks();
    for (let i = 0; i < 6; i++) assert.equal((await call('auth/request', body, null, sameIp)).status, 403);
    const limited = await call('auth/request', body, null, sameIp);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '60');
    assert.equal(checks() - before, 6);
    const login = await call('auth/verify', { challengeId: id, code: inbox.get(email)[0] }, null, sameIp);
    assert.equal(login.status, 200);
    const session = await login.json();
    for (let i = 0; i < 29; i++) assert.equal((await call('auth/verify', {}, null, sameIp)).status, 400);
    assert.equal((await call('auth/verify', {}, null, sameIp)).status, 429);
    assert.equal((await call('sync', null, session.accessToken, sameIp)).status, 200);
    assert.equal((await call('auth/refresh', { refreshToken: session.refreshToken }, null, sameIp)).status, 200);
    assert.equal((await db.prepare('SELECT count(*) n FROM email_challenges').first()).n, 1);
});

test('two independent email sessions share edits; expiry, logout and suspension apply separately', async t => {
    const { db, seed, inbox, request, verify, call } = await harness(t);
    const email = example('both');
    const owner = await seed('both');
    const login = async () => {
        const id = await request(email);
        const res = await verify(id, inbox.get(email).at(-1));
        assert.equal(res.status, 200);
        return res.json();
    };
    const a = await login();
    await db.prepare('UPDATE email_challenges SET created=created-61').run();
    const b = await login();
    assert.equal(a.owner, b.owner);
    const workspace = {
        settings: { generals: {}, notifications: {}, shortcuts: {}, extensions: {} },
        tabGroups: [{ name: '仕事', shared: false, id: 'work', tabs: [] }],
    };
    const write = (session, baseRevision) => call('sync', {
        schemaVersion: 1, changeId: randomUUID(), baseRevision, workspace,
    }, session.accessToken, undefined, 'PUT');
    assert.equal((await write(a, 0)).status, 200);
    const read = async session => (await (await call('sync', null, session.accessToken)).json()).state;
    assert.deepEqual((await read(b)).workspace, workspace);
    workspace.tabGroups[0].name = '編集';
    assert.equal((await write(b, 1)).status, 200);
    assert.deepEqual((await read(a)).workspace, workspace);
    await db.prepare('UPDATE devices SET expires=unixepoch()-1 WHERE digest=?').bind(await hash(a.accessToken)).run();
    assert.equal((await call('sync', null, a.accessToken)).status, 401);
    const refreshed = await call('auth/refresh', { refreshToken: a.refreshToken });
    assert.equal(refreshed.status, 200);
    const next = await refreshed.json();
    assert.equal((await call('logout', {}, next.accessToken)).status, 204);
    assert.equal((await read(b)).revision, 2);
    await db.prepare("UPDATE owners SET status='blocked' WHERE id=?").bind(owner).run();
    assert.equal((await call('sync', null, b.accessToken)).status, 401);
    assert.equal((await write(b, 2)).status, 401);
    assert.equal((await call('auth/refresh', { refreshToken: b.refreshToken })).status, 401);
});

test('absolute refresh deadline cannot be extended by rotating credentials', async t => {
    const { db, seed, inbox, request, verify, call } = await harness(t);
    await seed('absolute');
    const email = example('absolute');
    const id = await request(email);
    const session = await (await verify(id, inbox.get(email)[0])).json();
    await db.prepare('UPDATE devices SET refresh_expires=unixepoch()+120').run();
    const response = await call('auth/refresh', { refreshToken: session.refreshToken });
    assert.equal(response.status, 200);
    const next = await response.json();
    assert.ok(next.expiresIn > 0 && next.expiresIn <= 120);
    await db.prepare('UPDATE devices SET refresh_expires=unixepoch()-1').run();
    assert.equal((await call('auth/refresh', { refreshToken: next.refreshToken })).status, 401);
});

test('desktop API restores the migrated owner on two devices and rejects a stale edit',
    { skip: !process.env.BISCUIT_SOURCE }, async t => {
    const { createRequire } = await import('node:module');
    const { resolve } = await import('node:path');
    const { readFileSync } = await import('node:fs');
    const { EventEmitter } = await import('node:events');
    const fromApp = createRequire(resolve(process.env.BISCUIT_SOURCE, 'package.json'));
    const ts = fromApp('typescript');
    const Module = fromApp('node:module');
    const { inbox, call, db, lookupKey } = await harness(t);
    const email = example('existing');
    const owner = randomUUID();
    const workspace = { tabGroups: [{ id: '1', name: '仕事', shared: true, tabs: [] }],
        settings: { generals: {}, shortcuts: {}, notifications: {}, extensions: {} } };
    const source = {
        users: [{ id: owner, email, confirmed: true, blocked: false }],
        states: [{ user_id: owner, revision: 7, schema_version: 1, updated_at: '2026-12-01T00:00:00Z',
            payload_json: { schemaVersion: 1, revision: 7, workspace: structuredClone(workspace) } }],
    };
    const options = { users: 1, states: 1, lookupKey };
    assert.equal((await stageLegacy(db, source, options)).inserted, 1);
    assert.equal((await stageLegacy(db, source, options)).inserted, 0);
    await assert.rejects(stageLegacy(db, source, { ...options, lookupKey: random() }), /differs/);
    const originalFetch = globalThis.fetch;
    const originalLoad = Module._load, originalTS = Module._extensions['.ts'];
    const vault = new Map(), settings = new Map();
    const mocks = {
        './AppProfile': { getProfiledLabel: label => label },
        './SettingsStore': { getStoreValue: k => settings.get(k), setRequiredStoreValue: (k,v) => settings.set(k,v) },
        keytar: { setPassword: (k,a,v) => vault.set(k+a,v), getPassword: (k,a) => vault.get(k+a),
            deletePassword: (k,a) => vault.delete(k+a) },
        ws: class extends EventEmitter { terminate() { this.emit('close'); } },
    };
    Module._extensions['.ts'] = (mod, filename) => mod._compile(ts.transpileModule(readFileSync(filename, 'utf8'), {
        fileName: filename, compilerOptions: { esModuleInterop: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText, filename);
    Module._load = function(name, parent, main) {
        if (parent?.filename.endsWith('.ts') && Object.hasOwn(mocks, name)) return mocks[name];
        return originalLoad.call(this, name, parent, main);
    };
    let ApiSync;
    try {
        fromApp('./ts/main/SyncTransport.ts').runChallenge = async () => random();
        ({ ApiSync } = fromApp('./ts/main/ApiSync.ts'));
    } finally {
        Module._load = originalLoad;
        if (originalTS) Module._extensions['.ts'] = originalTS;
        else delete Module._extensions['.ts'];
    }
    const origin = 'https://' + host;
    const win = { isDestroyed: () => false, webContents: { send() {} } };
    const client = () => new ApiSync(win, { kind: 'official', origin, auth: 'email', route: randomUUID() }, () => {});
    const first = client(), second = client();
    t.after(async () => { globalThis.fetch = originalFetch; await first.dispose(); await second.dispose(); });
    globalThis.fetch = async (address, options) => {
        assert.ok(address.startsWith(origin + '/v1/'));
        return call(new URL(address).pathname.slice(4), options.body && JSON.parse(options.body),
            options.headers.Authorization?.slice(7), undefined, options.method);
    };
    const login = async device => {
        await device.bootstrap();
        const result = await device.requestOtp({ email, purpose: 'login' });
        assert.equal(result.phase, 'idle');
        const token = inbox.get(email).at(-1);
        return device.verifyOtp({ email, token });
    };
    const a = await login(first);
    assert.ok(a.status.loggedIn && a.status.scope);
    assert.equal(a.status.legacyOwner, undefined);
    assert.equal(a.remoteState.revision, 7);
    assert.deepEqual(a.remoteState.workspace, workspace);
    await assert.rejects(stageLegacy(db, source, options), /in use/);
    workspace.tabGroups[0].name = '仕事・端末A';
    const save = (device, status, baseRevision) => device.pushWorkspace({ scope: status.scope, baseRevision, workspace });
    assert.equal((await save(first, a.status, 7)).phase, 'idle');
    assert.equal((await db.prepare('SELECT owner FROM states').first()).owner, owner);
    settings.clear(); vault.clear();
    await db.prepare('UPDATE email_challenges SET created=created-65').run();
    const b = await login(second);
    assert.deepEqual(b.remoteState.workspace, workspace);
    workspace.tabGroups[0].name = '変更';
    assert.equal((await save(second, b.status, 8)).phase, 'idle');
    assert.equal((await save(first, a.status, 8)).phase, 'conflict');
    assert.deepEqual((await first.bootstrap()).remoteState.workspace, workspace);
    assert.equal((await second.logout()).status.loggedIn, false);
    assert.ok((await first.bootstrap()).status.loggedIn);
    await first.logout();
});

test('isolated import reserves blocked and unverified identities and holds unreadable workspaces', async t => {
    const { db, lookupKey, request, inbox } = await harness(t);
    const users = ['blocked', 'pending', 'unknown'].map(name => ({
        id: randomUUID(), email: example(name), confirmed: name !== 'pending', blocked: name === 'blocked',
    }));
    const source = { users, states: [{ user_id: users[2].id, payload_json: { unexpected: true } }] };
    const options = { users: 3, states: 1, lookupKey };
    await assert.rejects(stageLegacy(db, source, { ...options, users: 4 }), /incomplete/);
    assert.deepEqual(await stageLegacy(db, source, options), { users: 3, states: 1, copied: 0, held: 1, inserted: 3 });
    assert.deepEqual((await db.prepare('SELECT status FROM owners ORDER BY status').all()).results.map(r => r.status),
        ['blocked', 'review', 'unverified']);
    const changed = structuredClone(source);
    changed.users[0].blocked = false;
    await assert.rejects(stageLegacy(db, changed, options), /differs/);
    for (const user of users) await request(user.email);
    assert.equal(inbox.size, 0);
});

test('registration quota reserves capacity for logins, then expires', async t => {
    const { request, db, inbox, seed } = await harness(t, true);
    await db.prepare(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<750)
        INSERT INTO email_challenges(id,address,purpose,owner,proof,created)
        SELECT 'reservation'||x,'addr'||x,'register','test','test',unixepoch()-7200 FROM n`).run();
    await request(example('new'), 'register');
    await request(example('new-login'), 'login');
    assert.equal(inbox.size, 0);
    await seed('existing');
    await request(example('existing'), 'register');
    assert.equal(inbox.size, 1);
    await db.prepare('UPDATE email_challenges SET created=created-86401').run();
    await request(example('new'), 'register');
    assert.equal(inbox.size, 2);
});

test('delivery marker retries never resend mail and permanent failure remains closed', async t => {
    for (const markerFailures of [1, 2, 3]) {
        const { seed, request, verify, inbox, db } = await harness(t, false, { markerFailures });
        await seed('marker');
        const email = example('marker');
        const id = await request(email);
        assert.equal(inbox.get(email).length, 1);
        assert.equal((await db.prepare('SELECT count(*) n FROM email_challenges').first()).n, 1);
        const result = await verify(id, inbox.get(email)[0]);
        assert.equal(result.status, markerFailures < 3 ? 200 : 401);
    }
});

test('lost registration response recovers by sign-in after the shared cooldown', async t => {
    const { request, verify, inbox, db, call } = await harness(t, true);
    const email = example('interrupted');
    const id = await request(email, 'register');
    const first = await verify(id, inbox.get(email)[0]);
    assert.equal(first.status, 200);
    await first.body.cancel();
    assert.equal((await verify(id, inbox.get(email)[0])).status, 401);
    await request(email);
    assert.equal(inbox.get(email).length, 1);
    await db.prepare('UPDATE email_challenges SET created=created-61').run();
    const next = await request(email, 'register');
    assert.equal(inbox.get(email).length, 2);
    const login = await verify(next, inbox.get(email)[1]);
    assert.equal(login.status, 200);
    assert.equal((await call('sync', null, (await login.json()).accessToken)).status, 200);
    assert.equal((await db.prepare('SELECT count(*) n FROM owners').first()).n, 1);
});

test('expiry during initial and subsequent saves returns 401 and leaves data unchanged', async t => {
    const { request, verify, inbox, db, call, seed } = await harness(t, false, { expireOnWrite: true });
    const workspace = { settings: { generals: {}, notifications: {}, shortcuts: {}, extensions: {} }, tabGroups: [] };
    for (const baseRevision of [0, 1]) {
        const name = 'expire' + baseRevision;
        const owner = await seed(name);
        if (baseRevision) {
            await db.prepare('INSERT INTO states(owner,revision,updated,workspace) VALUES(?,1,?,?)')
                .bind(owner, new Date().toISOString(), JSON.stringify(workspace)).run();
        }
        const id = await request(example(name));
        const session = await (await verify(id, inbox.get(example(name))[0])).json();
        const write = await call('sync', { schemaVersion: 1, changeId: randomUUID(), baseRevision, workspace },
            session.accessToken, undefined, 'PUT');
        assert.equal(write.status, 401);
        const row = await db.prepare('SELECT revision FROM states WHERE owner=?').bind(owner).first();
        assert.equal(row?.revision ?? 0, baseRevision);
        assert.equal((await call('auth/refresh', { refreshToken: session.refreshToken })).status, 200);
    }
});

test('login creates an owner only after verification and both legacy buttons reuse the same workspace', async t => {
    const { request, verify, inbox, db, call } = await harness(t, true);
    const email = example('unified');
    const info = await (await call('info')).json();
    assert.equal(info.autoRegistration, true);
    const id = await request(email);
    const code = inbox.get(email)[0];
    assert.equal((await db.prepare('SELECT purpose FROM email_challenges').first()).purpose, 'register');
    assert.equal((await verify(id, code === '00000000' ? '00000001' : '00000000')).status, 401);
    assert.equal((await db.prepare('SELECT count(*) n FROM owners').first()).n, 0);
    assert.equal((await db.prepare('SELECT count(*) n FROM email_identities').first()).n, 0);
    const first = await verify(id, code);
    assert.equal(first.status, 200);
    const a = await first.json();
    const workspace = { settings: { generals: {}, notifications: {}, shortcuts: {}, extensions: {} },
        tabGroups: [{ name: 'Keep', id: 'group', shared: false, tabs: [] }] };
    const saved = await call('sync', { schemaVersion: 1, baseRevision: 0, changeId: randomUUID(), workspace },
        a.accessToken, undefined, 'PUT');
    assert.equal(saved.status, 200);
    for (const purpose of ['register', 'login']) {
        await db.prepare('UPDATE email_challenges SET created=created-61').run();
        const next = await request(email.toUpperCase(), purpose);
        const row = await db.prepare('SELECT purpose FROM email_challenges WHERE id=?').bind(next).first();
        assert.equal(row.purpose, 'login');
        const result = await verify(next, inbox.get(email).at(-1));
        assert.equal(result.status, 200);
        const b = await result.json();
        assert.equal(b.owner, a.owner);
        const { state } = await (await call('sync', null, b.accessToken)).json();
        assert.equal(state.revision, 1);
        assert.deepEqual(state.workspace, workspace);
    }
    assert.equal((await db.prepare('SELECT count(*) n FROM owners').first()).n, 1);
});

test('two pending first sign-ins cannot overwrite each other or claim another owner', async t => {
    const { request, verify, inbox, db } = await harness(t, true);
    const email = example('two-pending');
    const first = await request(email);
    await db.prepare('UPDATE email_challenges SET created=created-61').run();
    const second = await request(email, 'register');
    const results = await Promise.all([verify(first, inbox.get(email)[0]), verify(second, inbox.get(email)[1])]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 401]);
    for (const table of ['owners', 'email_identities', 'devices']) {
        assert.equal((await db.prepare('SELECT count(*) n FROM ' + table).first()).n, 1);
    }
});

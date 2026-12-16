import { DurableObject } from 'cloudflare:workers';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { MAX_BYTES, record, validWorkspace } from './workspace.ts';
import { auth, mode, validToken, type Env } from './auth.ts';
import { hash } from './identity.ts';

type Device = { owner: string; digest: string; session_id: string | null };
type Row = { revision: number; updated: string; workspace: string; last_change: string | null; last_hash: string | null };
const app = new Hono<{ Bindings: Env; Variables: { device: Device } }>();
const activeDevice = `SELECT devices.owner, devices.digest, devices.session_id FROM devices JOIN owners ON owners.id=devices.owner
    WHERE digest=? AND kind=? AND revoked=0 AND expires>unixepoch() AND status='active'
    AND (kind='device' OR EXISTS (SELECT 1 FROM email_identities WHERE owner=devices.owner AND verified=1))`;
const sameDevice = activeDevice + ' AND devices.owner=?';
const stateForDevice = `SELECT s.* FROM (${sameDevice}) d LEFT JOIN states s ON s.owner=d.owner`;
function snapshot(row: Row) {
    return { schemaVersion: 1, revision: row.revision, updatedAt: row.updated, workspace: JSON.parse(row.workspace) };
}
function room(ctx: { exports?: unknown }, owner: string) {
    const rooms = (ctx.exports as unknown as { Room: DurableObjectNamespace<Room> }).Room;
    return rooms.getByName(owner);
}

app.onError((_error, c) => c.json({ error: 'unavailable' }, 503));
app.get('/v1/info', c => {
    const authMode = mode(c.env);
    const registration = authMode === 'email' && c.env.ALLOW_REGISTRATION === 'true';
    return c.json({ api: 1, schemaVersion: 1, auth: [authMode], registration, autoRegistration: registration, maxBytes: MAX_BYTES });
});
app.route('/v1/auth', auth);
app.use('/v1/*', async (c, next) => {
    const match = /^Bearer ([a-f0-9.]{64,129})$/.exec(c.req.header('Authorization') ?? '');
    if (!match || !await validToken(c.env, 'access', match[1])) return c.json({ error: 'unauthorized' }, 401);
    const device = await c.env.DB.prepare(activeDevice).bind(await hash(match[1]), mode(c.env)).first<Device>();
    if (!device) return c.json({ error: 'unauthorized' }, 401);
    c.set('device', device);
    c.header('Cache-Control', 'no-store');
    await next();
});

app.post('/v1/logout', async c => {
    const d = c.get('device');
    // A simultaneous token rotation must not undo logout.
    await c.env.DB.prepare('DELETE FROM devices WHERE owner=? AND (digest=? OR session_id=?)')
        .bind(d.owner, d.digest, d.session_id).run();
    return c.body(null, 204);
});

app.get('/v1/sync', async c => {
    const d = c.get('device');
    const row = await c.env.DB.prepare(stateForDevice)
        .bind(d.digest, mode(c.env), d.owner).first<Row>();
    if (!row) return c.json({ error: 'unauthorized' }, 401);
    return c.json({ state: row.revision === null ? null : snapshot(row) });
});

app.put('/v1/sync', bodyLimit({ maxSize: MAX_BYTES, onError: c => c.json({ error: 'too_large' }, 413) }), async c => {
    if (c.req.header('Content-Type')?.split(';')[0].trim() !== 'application/json') {
        return c.json({ error: 'json_required' }, 415);
    }
    const value: unknown = await c.req.json().catch(() => null);
    if (!record(value) || value.schemaVersion !== 1 || typeof value.baseRevision !== 'number'
        || !Number.isSafeInteger(value.baseRevision) || value.baseRevision < 0 || value.baseRevision >= Number.MAX_SAFE_INTEGER
        || typeof value.changeId !== 'string' || !/^[a-zA-Z0-9_-]{16,80}$/.test(value.changeId)
        || !validWorkspace(value.workspace)) return c.json({ error: 'invalid_state' }, 422);
    const { owner, digest } = c.get('device');
    const { baseRevision, changeId } = value;
    const workspace = JSON.stringify(value.workspace);
    const fingerprint = await hash(workspace);
    const updated = new Date().toISOString();
    // 認証の再確認と版番号の照合を同じSQLで行う。新規と更新の競合はどちらも409にする。
    const stmt = baseRevision === 0
        ? c.env.DB.prepare(`INSERT INTO states(owner,revision,updated,workspace,last_change,last_hash)
            SELECT ?,1,?,?,?,? WHERE EXISTS (${sameDevice})
            ON CONFLICT(owner) DO NOTHING RETURNING *`)
            .bind(owner, updated, workspace, changeId, fingerprint, digest, mode(c.env), owner)
        : c.env.DB.prepare(`UPDATE states SET revision=revision+1,updated=?,workspace=?,last_change=?,last_hash=?
            WHERE owner=? AND revision=? AND last_change IS NOT ? AND EXISTS (${sameDevice}) RETURNING *`)
            .bind(updated, workspace, changeId, fingerprint, owner, baseRevision, changeId, digest, mode(c.env), owner);
    const row = await stmt.first<Row>();
    if (!row) {
        // The session can expire between middleware and the conditional write.
        // Distinguish that case from a valid device with no state or a stale revision.
        const current = await c.env.DB.prepare(stateForDevice)
            .bind(digest, mode(c.env), owner).first<Row>();
        if (!current) return c.json({ error: 'unauthorized' }, 401);
        if (current.revision === baseRevision + 1 && current.last_change === changeId
            && current.last_hash === fingerprint) return c.json({ state: snapshot(current) });
        return c.json({ error: 'conflict' }, 409);
    }
    // 通知の失敗で確定済みの保存を失敗扱いにしない。再接続時に必ず再取得する。
    const ctx = c.executionCtx;
    ctx.waitUntil(Promise.resolve().then(() => room(ctx, owner).publish(row.revision)).catch(() => {
        console.warn('sync notification unavailable');
    }));
    return c.json({ state: snapshot(row) });
});

app.get('/v1/realtime', c => {
    if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') return c.json({ error: 'websocket_required' }, 400);
    const device = c.get('device');
    return room(c.executionCtx, device.owner).fetch('https://internal/subscribe', {
        headers: { Upgrade: 'websocket', 'X-Device': device.digest },
    });
});

export class Room extends DurableObject<Env> {
    async fetch(request: Request) {
        const digest = request.headers.get('X-Device');
        if (!digest || request.headers.get('Upgrade') !== 'websocket') return new Response(null, { status: 400 });
        const [client, server] = Object.values(new WebSocketPair());
        this.ctx.acceptWebSocket(server);
        server.serializeAttachment(digest);
        return new Response(null, { status: 101, webSocket: client });
    }
    async publish(revision: number) {
        const devices = new Set((await this.env.DB.prepare(`
            SELECT digest FROM devices JOIN owners ON owners.id=devices.owner
            WHERE owner=? AND kind=? AND revoked=0 AND expires>unixepoch() AND status='active'
            AND (kind='device' OR EXISTS (SELECT 1 FROM email_identities WHERE owner=devices.owner AND verified=1))`)
            .bind(this.ctx.id.name, mode(this.env)).all<{ digest: string }>()).results.map(d => d.digest));
        for (const socket of this.ctx.getWebSockets()) {
            try {
                if (devices.has(socket.deserializeAttachment())) socket.send(JSON.stringify({ revision }));
                else socket.close(1008, 'session expired');
            } catch {
                // A disconnect must not prevent delivery to the other devices.
                console.warn('socket unavailable');
            }
        }
    }
    webSocketClose(socket: WebSocket) { socket.close(); }
    webSocketMessage(socket: WebSocket) { socket.close(1008, 'receive only'); }
}
export default app;

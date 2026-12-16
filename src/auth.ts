import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { addressKey, authentic, hash, hex, mac, normalizeAddress } from './identity.ts';
import { record } from './workspace.ts';

export type Env = {
    DB: D1Database;
    AUTH_MODE: string;
    ALLOW_REGISTRATION?: string;
    ADDRESS_KEY: string;
    CODE_KEY: string;
    SESSION_KEY: string;
    MAILER: SendEmail;
    MAIL_FROM: string;
    TURNSTILE_SECRET: string;
    TURNSTILE_HOST: string;
    TURNSTILE_SITE_KEY: string;
    SEND_LIMIT: RateLimit;
    VERIFY_LIMIT: RateLimit;
    REFRESH_LIMIT: RateLimit;
};
export const mode = (env: Env) => env.AUTH_MODE;
export const auth = new Hono<{ Bindings: Env }>();
// A MAC cheaply rejects invented credentials. D1 still controls expiry and revocation.
type Use = 'access' | 'refresh';
async function token(env: Env, use: Use) {
    const nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
    return nonce + '.' + await mac(env.SESSION_KEY, use + ':' + nonce);
}

export async function validToken(env: Env, use: Use, value: string) {
    if (mode(env) === 'device') return use === 'access' && /^[a-f0-9]{64}$/.test(value);
    if (mode(env) !== 'email' || !/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(value)) return false;
    if (!(env.SESSION_KEY?.length >= 32)) throw Error('session verification unavailable');
    const [nonce, signature] = value.split('.');
    return authentic(env.SESSION_KEY, use + ':' + nonce, signature);
}
const accessSeconds = 3600;
const refreshSeconds = 30 * 86400;
const lifetime = 300;
const now = () => Math.floor(Date.now() / 1000);

async function issueChallenge(secret: string) {
    const message = now() + '.' + crypto.randomUUID();
    return message + '.' + await mac(secret, 'receipt:' + message);
}

async function validChallenge(secret: string, id: string) {
    const [created, uuid, signature, ...extra] = id.split('.');
    const age = now() - Number(created);
    return !extra.length && created.length === 10 && age >= 0 && age < lifetime
        && uuid?.length === 36 && !!signature && authentic(secret, 'receipt:' + created + '.' + uuid, signature);
}

function generateCode() {
    const numbers = new Uint32Array(1);
    // Reject the incomplete interval at the top of uint32 to avoid modulo bias.
    do { crypto.getRandomValues(numbers); } while (numbers[0] >= 4200000000);
    return String(numbers[0] % 100000000).padStart(8, '0');
}

async function challengePassed(env: Env, proof: string, ip: string) {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(5000),
        body: new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: proof, remoteip: ip }),
    });
    if (!res.ok) throw Error('verification unavailable');
    const data: unknown = await res.json();
    return record(data) && data.success === true && data.hostname === env.TURNSTILE_HOST
        && data.action === 'biscuit_sync_email';
}

// The decision and the reservation share a single write. Unconfirmed, suspended and
// review-only identities reserve their address but cannot receive a sign-in code.
// Both legacy buttons use this flow. The identity, never the button, determines
// which owner and quota apply. Only successful verification can create an owner.
async function deliver(env: Env, email: string, id: string) {
    const address = await addressKey(env.ADDRESS_KEY, email);
    const code = generateCode();
    const proof = await mac(env.CODE_KEY, id + ':' + code);
    const db = env.DB;
    const [, , reservation] = await db.batch<{ purpose: 'login' | 'register' }>([
        db.prepare('DELETE FROM devices WHERE digest IN (SELECT digest FROM devices WHERE refresh_expires<=unixepoch() LIMIT 100)'),
        db.prepare('DELETE FROM email_challenges WHERE id IN (SELECT id FROM email_challenges WHERE created<=unixepoch()-86400 LIMIT 100)'),
        db.prepare(`INSERT INTO email_challenges(id,address,purpose,owner,proof,created)
            SELECT ?,r.address,CASE WHEN i.owner IS NULL THEN 'register' ELSE 'login' END,
                COALESCE(i.owner,?),?,unixepoch()
            FROM (SELECT ? AS address) r
            LEFT JOIN email_identities i ON i.address=r.address LEFT JOIN owners o ON o.id=i.owner
            WHERE ((i.verified=1 AND o.status='active')
                OR (i.owner IS NULL AND ?=1
                    AND (SELECT count(*) FROM email_challenges WHERE purpose='register' AND created>unixepoch()-86400)<750))
              AND NOT EXISTS(SELECT 1 FROM email_challenges WHERE address=r.address AND created>unixepoch()-60)
              AND (SELECT count(*) FROM email_challenges WHERE address=r.address AND created>unixepoch()-3600)<5
              AND (SELECT count(*) FROM email_challenges WHERE created>unixepoch()-60)<60
              AND (SELECT count(*) FROM email_challenges WHERE created>unixepoch()-86400)<950
            RETURNING purpose`).bind(id, crypto.randomUUID(), proof, address, env.ALLOW_REGISTRATION === 'true' ? 1 : 0),
    ]);
    const purpose = reservation.results[0]?.purpose;
    if (!purpose) return;
    const action = purpose === 'login' ? 'sign in to Biscuit Sync' : 'create a Biscuit Sync account';
    const setup = purpose === 'register'
        ? '\n\nWait at least a minute after this email before requesting a code on another device.'
            + ' If interrupted, request a new code with the same address.'
            + '\n初回はコードの確認後にアカウントを作成します。別の端末でのコード送信は1分以上お待ちください。'
            + '中断した場合は同じアドレスでコードを再送してください。'
        : '';
    await env.MAILER.send({
        from: env.MAIL_FROM, to: email, subject: 'Biscuit Sync verification code',
        text: 'Use this code to ' + action + '. It expires in 5 minutes.\n\n' + code
            + '\n\nDo not share this code. If you did not request it, ignore this email.'
            + '\n\nBiscuit Syncの確認コードです。有効期限は5分です。誰にも伝えないでください。心当たりがない場合は破棄してください。' + setup,
    });
    // The provider already accepted the message. Retry only the idempotent marker.
    for (const delay of [0, 100, 400]) {
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        try {
            await db.prepare('UPDATE email_challenges SET sent=1 WHERE id=?').bind(id).run();
            return;
        } catch {
            // Never include database errors, codes or recipient details in logs.
        }
    }
    console.warn('email challenge delivery marker unavailable');
}

auth.get('/challenge', c => {
    const env = c.env;
    if (mode(env) !== 'email') return c.notFound();
    if (!env.TURNSTILE_SITE_KEY || !/^[a-zA-Z0-9_-]{5,128}$/.test(env.TURNSTILE_SITE_KEY)
        || new URL(c.req.url).hostname !== env.TURNSTILE_HOST) return c.json({ error: 'unavailable' }, 503);
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; "
        + "script-src https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; "
        + "connect-src 'self' https://challenges.cloudflare.com; style-src 'unsafe-inline'");
    return c.html(`<!doctype html><meta charset="utf-8"><title>Biscuit Sync</title>
        <style>body{font:16px system-ui;text-align:center;color-scheme:light dark}
        main{display:grid;place-items:center;gap:20px;margin-top:32px}</style>
        <main><strong>Biscuit Sync</strong><div class="cf-turnstile" data-theme="auto"
        data-sitekey="${env.TURNSTILE_SITE_KEY}" data-action="biscuit_sync_email"></div></main>
        <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`);
});

auth.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (mode(c.env) !== 'email' || c.req.method !== 'POST') return c.notFound();
    const limits = new Map([
        ['/v1/auth/request', c.env.SEND_LIMIT],
        ['/v1/auth/verify', c.env.VERIFY_LIMIT],
        ['/v1/auth/refresh', c.env.REFRESH_LIMIT],
    ]);
    if (!limits.has(c.req.path)) return c.notFound();
    const ip = c.req.header('CF-Connecting-IP');
    const limiter = limits.get(c.req.path);
    if (!ip || !limiter) return c.json({ error: 'unavailable' }, 503);
    if (!(await limiter.limit({ key: ip })).success) {
        c.header('Retry-After', '60');
        return c.json({ error: 'slow_down' }, 429);
    }
    if (c.req.header('Content-Type')?.split(';')[0].trim() !== 'application/json') {
        return c.json({ error: 'json_required' }, 415);
    }
    await next();
});
auth.use('*', bodyLimit({ maxSize: 4096, onError: c => c.json({ error: 'too_large' }, 413) }));

auth.post('/request', async c => {
    const env = c.env;
    const input: unknown = await c.req.json().catch(() => null);
    const email = record(input) && normalizeAddress(input.email);
    if (!email || !record(input) || (input.purpose !== 'login' && input.purpose !== 'register')
        || typeof input.turnstile !== 'string' || !input.turnstile || input.turnstile.length > 2048) {
        return c.json({ error: 'invalid_request' }, 400);
    }
    if (!env.MAILER || !normalizeAddress(env.MAIL_FROM) || !env.TURNSTILE_SECRET || !env.TURNSTILE_HOST
        || !keysConfigured(env)) {
        return c.json({ error: 'unavailable' }, 503);
    }
    if (!await challengePassed(env, input.turnstile, c.req.header('CF-Connecting-IP')!)) {
        return c.json({ error: 'challenge_failed' }, 403);
    }
    const challengeId = await issueChallenge(env.CODE_KEY);
    // Do not expose eligibility, throttling by address, or provider latency to the caller.
    c.executionCtx.waitUntil(deliver(env, email, challengeId)
        .catch(() => console.warn('email challenge delivery unavailable')));
    return c.json({ challengeId, expiresIn: lifetime }, 202);
});

function keysConfigured(env: Env) {
    const keys = [env.ADDRESS_KEY, env.CODE_KEY, env.SESSION_KEY];
    return keys.every(k => k?.length >= 32) && new Set(keys).size === keys.length;
}

async function credentials(env: Env) {
    const [accessToken, refreshToken] = await Promise.all([token(env, 'access'), token(env, 'refresh')]);
    return {
        access: await hash(accessToken), refresh: await hash(refreshToken),
        response: { accessToken, refreshToken, expiresIn: accessSeconds },
    };
}
const verified = `SELECT owner,address,purpose FROM email_challenges WHERE id=? AND consumed=?`;
auth.post('/verify', async c => {
    const input: unknown = await c.req.json().catch(() => null);
    if (!record(input) || typeof input.challengeId !== 'string' || input.challengeId.length > 128
        || typeof input.code !== 'string' || !/^\d{8}$/.test(input.code)) return c.json({ error: 'invalid_request' }, 400);
    if (!keysConfigured(c.env)) return c.json({ error: 'unavailable' }, 503);
    const id = input.challengeId, claim = crypto.randomUUID();
    // Reject invented receipts before touching the database.
    if (!await validChallenge(c.env.CODE_KEY, id)) return c.json({ error: 'invalid_code' }, 401);
    const proof = await mac(c.env.CODE_KEY, id + ':' + input.code);
    const session = await credentials(c.env);
    const db = c.env.DB;
    // Only the winner of a one-time claim may create an identity or issue a session.
    const result = await db.batch<{ owner: string }>([
        db.prepare(`UPDATE email_challenges SET attempts=attempts+1,
            consumed=CASE WHEN proof=? THEN ? ELSE NULL END
            WHERE id=? AND sent=1 AND consumed IS NULL AND attempts<5 AND created>unixepoch()-?`)
            .bind(proof, claim, id, lifetime),
        db.prepare(`INSERT INTO owners(id,status) SELECT owner,'active' FROM (${verified}) v
            WHERE purpose='register' AND ?=1 AND NOT EXISTS(SELECT 1 FROM email_identities WHERE address=v.address)`)
            .bind(id, claim, c.env.ALLOW_REGISTRATION === 'true' ? 1 : 0),
        db.prepare(`INSERT INTO email_identities(address,owner,verified) SELECT address,owner,1 FROM (${verified}) v
            WHERE purpose='register' AND EXISTS(SELECT 1 FROM owners WHERE id=v.owner)
              AND NOT EXISTS(SELECT 1 FROM email_identities WHERE address=v.address)`).bind(id, claim),
        db.prepare(`INSERT INTO devices(owner,digest,expires,kind,refresh_digest,refresh_expires,session_id)
            SELECT v.owner,?,unixepoch()+?,'email',?,unixepoch()+?,? FROM (${verified}) v
            JOIN email_identities i ON i.owner=v.owner AND i.address=v.address AND i.verified=1
            JOIN owners o ON o.id=i.owner WHERE o.status='active' RETURNING owner`)
            .bind(session.access, accessSeconds, session.refresh, refreshSeconds, crypto.randomUUID(), id, claim),
    ]);
    if (!result[3].results.length) return c.json({ error: 'invalid_code' }, 401);
    return c.json({ ...session.response, owner: result[3].results[0].owner });
});

auth.post('/refresh', async c => {
    const input: unknown = await c.req.json().catch(() => null);
    if (!record(input) || typeof input.refreshToken !== 'string' || input.refreshToken.length > 160) {
        return c.json({ error: 'invalid_request' }, 400);
    }
    if (!await validToken(c.env, 'refresh', input.refreshToken)) return c.json({ error: 'unauthorized' }, 401);
    const session = await credentials(c.env);
    const row = await c.env.DB.prepare(`UPDATE devices SET digest=?,refresh_digest=?,expires=min(unixepoch()+?,refresh_expires)
        WHERE kind='email' AND refresh_digest=? AND revoked=0 AND refresh_expires>unixepoch()
        AND EXISTS (SELECT 1 FROM owners JOIN email_identities i ON i.owner=owners.id
            WHERE owners.id=devices.owner AND owners.status='active' AND i.verified=1)
        RETURNING owner,expires-unixepoch() AS remaining`)
        .bind(session.access, session.refresh, accessSeconds, await hash(input.refreshToken)).first();
    if (!row) return c.json({ error: 'unauthorized' }, 401);
    return c.json({ ...session.response, owner: row.owner, expiresIn: row.remaining });
});

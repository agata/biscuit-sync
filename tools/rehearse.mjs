// このツールの出力先は使い捨てのメモリDBだけ。クライアントや公開Workerには同梱しない。
import { DatabaseSync } from 'node:sqlite';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { record, validWorkspace, MAX_BYTES } from '../src/workspace.ts';

import { normalizeAddress, addressInput } from '../src/identity.ts';

function digest(value) {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// Legacy desktop getPersistId uses a per-tab session when shared is absent.
// Only upgrade missing keys. Explicit invalid values must still be quarantined.
function normalizeLegacyRow(row) {
    const payload = row.payload_json;
    const workspace = payload?.workspace;
    if (row.schema_version !== 1 || payload?.schemaVersion !== 1 || !Array.isArray(workspace?.tabGroups)) return row;
    const missing = group => record(group) && !Object.hasOwn(group, 'shared');
    if (!workspace.tabGroups.some(missing)) return row;
    const tabGroups = workspace.tabGroups.map(group => missing(group) ? { ...group, shared: false } : group);
    return { ...row, payload_json: { ...payload, workspace: { ...workspace, tabGroups } } };
}

export function validate(data) {
    const users = new Map(), emails = new Set(), states = new Map(), identities = new Map();
    for (const user of data.users) {
        if (!record(user) || typeof user.id !== 'string' || !user.id || users.has(user.id)
            || typeof user.confirmed !== 'boolean' || typeof user.blocked !== 'boolean'
            || (user.email !== null && typeof user.email !== 'string')) throw Error('invalid user');
        const email = normalizeAddress(user.email);
        if (user.email && !email) throw Error('address requires manual review');
        if (email && emails.has(email)) throw Error('duplicate email');
        if (user.confirmed && !email) throw Error('missing verified email');
        if (email) emails.add(email);
        identities.set(user.id, { email, confirmed: user.confirmed, blocked: user.blocked });
        users.set(user.id, user.blocked ? 'blocked' : user.confirmed ? 'active' : 'unverified');
    }
    for (const original of data.states) {
        const row = normalizeLegacyRow(original);
        const id = row.user_id;
        if (!users.has(id) || states.has(id)) throw Error('unknown or duplicate owner');
        const payload = row.payload_json;
        const valid = Number.isSafeInteger(row.revision) && row.revision > 0 && row.schema_version === 1
            && typeof row.updated_at === 'string' && Number.isFinite(Date.parse(row.updated_at))
            && record(payload) && payload.schemaVersion === 1 && payload.revision === row.revision
            && validWorkspace(payload.workspace) && Buffer.byteLength(JSON.stringify(payload)) < MAX_BYTES - 512;
        if (!valid && users.get(id) !== 'blocked') users.set(id, 'review');
        states.set(id, { valid, row: valid ? row : original });
    }
    return { users, states, identities };
}

// 全件の再取得結果を比較する。ページング漏れを退会と取り違えないよう、削除は別の確認記録と照合する。
function checkTransition(previous, next, deleted) {
    for (const [id, before] of previous.identities) {
        const after = next.identities.get(id);
        if (!after) {
            if (!deleted.has(id)) throw Error('unconfirmed account removal');
            continue;
        }
        if (before.blocked && !after.blocked) throw Error('unexpected unblock');
        if (before.email !== after.email || before.confirmed !== after.confirmed) throw Error('identity changed');
        const current = previous.states.get(id);
        if (!current) continue;
        const incoming = next.states.get(id);
        if (!incoming) throw Error('missing state');
        if (digest(current.row) === digest(incoming.row)) continue;
        if (!incoming.valid || !current.valid || incoming.row.revision <= current.row.revision) {
            throw Error('ambiguous or stale update');
        }
    }
    for (const id of deleted) {
        if (next.users.has(id)) throw Error('deleted owner restored');
    }
}

export function rehearsal(data, passes = []) {
    const db = new DatabaseSync(':memory:');
    try {
        db.exec(readFileSync(new URL('../migrations/0001.sql', import.meta.url), 'utf8'));
        db.exec(readFileSync(new URL('../migrations/0002.sql', import.meta.url), 'utf8'));
        const lookupKey = randomBytes(32).toString('hex');
        db.exec('PRAGMA foreign_keys=ON');
        db.exec('CREATE TABLE review(owner TEXT PRIMARY KEY REFERENCES owners(id) ON DELETE CASCADE, original TEXT NOT NULL) STRICT');
        let previous = validate(data);
        const deleted = new Set();
        let result = apply(db, previous, deleted, lookupKey);
        for (const pass of passes) {
            const next = validate(pass.data);
            for (const id of pass.deletedIds ?? []) {
                if (!previous.users.has(id) && !deleted.has(id)) throw Error('unknown deletion');
                deleted.add(id);
            }
            checkTransition(previous, next, deleted);
            result = apply(db, next, deleted, lookupKey);
            previous = next;
        }
        return result;
    } finally {
        db.close();
    }
}

function apply(db, { users, states, identities }, deleted, lookupKey) {
    db.exec('BEGIN');
    try {
        const remove = db.prepare('DELETE FROM owners WHERE id=?');
        for (const id of deleted) remove.run(id);

        const owner = db.prepare('INSERT INTO owners(id,status) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status');
        const state = db.prepare('INSERT OR REPLACE INTO states(owner,revision,updated,workspace) VALUES(?,?,?,?)');
        const review = db.prepare('INSERT OR REPLACE INTO review(owner,original) VALUES(?,?)');
        for (const [id,status] of users) owner.run(id, status);
        for (const [id,{valid,row}] of states) {
            if (valid) state.run(id, row.revision, row.updated_at, JSON.stringify(row.payload_json.workspace));
            else review.run(id, JSON.stringify(row));
        }
        const insert = db.prepare('INSERT INTO email_identities(address,owner,verified) VALUES(?,?,?) ON CONFLICT(owner) DO NOTHING');
        const addressOf = email => createHmac('sha256', lookupKey).update(addressInput(email)).digest('hex');
        for (const [id, { email, confirmed }] of identities) {
            if (email) insert.run(addressOf(email), id, Number(confirmed));
        }
        const verify = db.prepare(`SELECT status, revision, updated, workspace, original, address, verified FROM owners
            LEFT JOIN email_identities ON email_identities.owner=owners.id
            LEFT JOIN states ON states.owner=owners.id LEFT JOIN review ON review.owner=owners.id WHERE id=?`);
        const summary = { users: users.size, states: states.size, copied: 0, quarantined: 0, unverified: 0, blocked: 0, needsReview: 0 };
        for (const [id, status] of users) {
            const back = verify.get(id);
            const identity = identities.get(id);
            if (identity.email ? back.address !== addressOf(identity.email) || back.verified !== Number(identity.confirmed)
                : back.address !== null) throw Error('identity mismatch');
            if (back.status !== status) throw Error('status mismatch');
            if (status === 'blocked') summary.blocked++;
            if (status === 'unverified') summary.unverified++;
            if (status === 'review') summary.needsReview++;
            const input = states.get(id);
            if (!input) {
                if (back.workspace !== null || back.original !== null) throw Error('unexpected state');
            } else if (input.valid) {
                if (back.revision !== input.row.revision || back.updated !== input.row.updated_at
                    || digest(JSON.parse(back.workspace)) !== digest(input.row.payload_json.workspace)) throw Error('state mismatch');
                summary.copied++;
            } else {
                if (back.workspace !== null || digest(JSON.parse(back.original)) !== digest(input.row)) throw Error('review mismatch');
                summary.quarantined++;
            }
        }
        if (db.prepare('SELECT count(*) AS n FROM owners').get().n !== users.size
            || db.prepare('SELECT count(*) AS n FROM states').get().n !== summary.copied
            || db.prepare('SELECT count(*) AS n FROM review').get().n !== summary.quarantined
            || db.prepare('PRAGMA foreign_key_check').get()) throw Error('unexpected records');
        db.exec('COMMIT');
        return summary;
    } catch (error) {
        db.exec('ROLLBACK');
        throw error;
    }
}

export function sample() {
    const users = Array.from({ length: 572 }, (_, i) => ({
        id: randomUUID(), email: 'device-' + i + '@example.invalid', confirmed: i < 500, blocked: i < 3,
    }));
    const states = users.slice(0,492).map(({id}, i) => {
        const updated_at = new Date(1700000000000 + i).toISOString();
        const revision = i + 1;
        const payload_json = i < 5 ? { unrecognized: true } : {
            schemaVersion: 1, updatedAt: updated_at, revision,
            workspace: {
                settings: { generals: {}, notifications: {}, extensions: {}, shortcuts: {} },
                tabGroups: [{id: 'g', shared: false, tabs: [], name: i === 5 ? 'A'.repeat(586054) : 'Group ' + i}],
            },
        };
        return {user_id: id, revision, schema_version: 1, updated_at, payload_json};
    });
    return { users, states };
}
if (import.meta.main) console.log(JSON.stringify(rehearsal(sample())));

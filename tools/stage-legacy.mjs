// Operational tooling only. Never mount this in the public Worker.
// Use a separate, offline staging database with the two schema migrations already applied.
import { createHash } from 'node:crypto';
import { addressKey } from '../src/identity.ts';
import { validate } from './rehearse.mjs';

const checksum = text => createHash('sha256').update(text).digest('hex');
const count = async (db, table) => (await db.prepare('SELECT COUNT(*) AS n FROM ' + table).first()).n;

export async function stageLegacy(db, source, { users, states, lookupKey }) {
    if (typeof lookupKey !== 'string' || lookupKey.length < 32) throw Error('missing address key');
    if (!users || users !== source.users.length || states !== source.states.length) throw Error('incomplete snapshot');
    const snapshot = validate(source);
    if (await count(db, 'devices') || await count(db, 'email_challenges')) throw Error('target in use');
    const rows = [];
    for (const [id, status] of snapshot.users) {
        if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) throw Error('unexpected owner ID');
        const identity = snapshot.identities.get(id);
        const address = identity.email ? await addressKey(lookupKey, identity.email) : null;
        const input = snapshot.states.get(id);
        const state = input?.valid ? input.row : undefined;
        rows.push({ id, status, address, verified: address ? Number(identity.confirmed) : null,
            state, workspace: state && JSON.stringify(state.payload_json.workspace) });
    }

    // An interrupted run can be resumed only with the exact same records. Never replace
    // an existing record, reactivate a blocked owner, or import sessions and passwords.
    const read = db.prepare(`SELECT status, address, verified, revision, updated, workspace FROM owners
        LEFT JOIN email_identities ON email_identities.owner=owners.id
        LEFT JOIN states ON states.owner=owners.id WHERE owners.id=?`);
    const inspect = async row => {
        const existing = await read.bind(row.id).first();
        if (!existing) return false;
        if (existing.status !== row.status || existing.address !== row.address || existing.verified !== row.verified
            || existing.revision !== (row.state?.revision ?? null)
            || existing.updated !== (row.state?.updated_at ?? null)
            || (row.state ? checksum(existing.workspace) !== checksum(row.workspace) : existing.workspace !== null)) {
            throw Error('destination differs');
        }
        return true;
    };
    const missing = [];
    for (const row of rows) if (!await inspect(row)) missing.push(row);
    if (await count(db, 'owners') !== users - missing.length) throw Error('unexpected destination owners');
    for (const row of missing) {
        const batch = [db.prepare('INSERT INTO owners(id,status) VALUES(?,?)').bind(row.id, row.status)];
        if (row.address) batch.push(db.prepare('INSERT INTO email_identities(address,owner,verified) VALUES(?,?,?)')
            .bind(row.address, row.id, row.verified));
        if (row.state) batch.push(db.prepare('INSERT INTO states(owner,revision,updated,workspace) VALUES(?,?,?,?)')
            .bind(row.id, row.state.revision, row.state.updated_at, row.workspace));
        await db.batch(batch);
    }
    for (const row of rows) if (!await inspect(row)) throw Error('missing owner');
    const copied = rows.filter(row => row.state).length;
    if (await count(db, 'owners') !== users || await count(db, 'states') !== copied
        || await count(db, 'email_identities') !== rows.filter(row => row.address).length) throw Error('count mismatch');
    // Keep unrecognized rows in the protected source snapshot for manual review.
    return { users, states, copied, held: states - copied, inserted: missing.length };
}

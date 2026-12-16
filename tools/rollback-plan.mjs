// Offline only. Both sides must be frozen. No connections or writes.
// Produce legacy-compatible updates with the expected revision for each owner.
import { isDeepStrictEqual as equal } from 'node:util';
import { validate } from './rehearse.mjs';

export function rollbackPlan(baseline, legacy, target) {
    const start = validate(baseline);
    const old = validate(legacy);
    if (!equal(start, old)) throw Error('legacy changed after cutover');
    const owners = new Map();
    for (const entry of target.owners) {
        if (!start.users.has(entry.id) || owners.has(entry.id) || start.users.get(entry.id) !== entry.status) {
            throw Error('owner change requires review');
        }
        owners.set(entry.id, entry.status);
    }
    if (owners.size !== start.users.size) throw Error('missing owner');

    const states = target.states.map(({ owner, revision, updated, workspace }) => ({
        user_id: owner, revision, schema_version: 1, updated_at: updated,
        payload_json: { schemaVersion: 1, revision, updatedAt: updated, workspace: JSON.parse(workspace) },
    }));
    const current = validate({ users: baseline.users, states });
    const changes = [];
    let held = 0;
    for (const [id, status] of owners) {
        const initial = start.states.get(id);
        const next = current.states.get(id);
        if (initial && !initial.valid) {
            if (next) throw Error('quarantine changed');
            held++;
            continue;
        }
        if (!next) {
            if (initial) throw Error('missing target state');
            continue;
        }
        const expectedRevision = initial?.row.revision ?? 0;
        if (!next.valid || next.row.revision < expectedRevision) throw Error('invalid target revision or state');
        if (next.row.revision === expectedRevision) {
            if (next.row.updated_at !== initial.row.updated_at
                || !equal(next.row.payload_json.workspace, initial.row.payload_json.workspace)) {
                throw Error('same revision diverged');
            }
            continue;
        }
        if (status !== 'active') throw Error('inactive owner changed');
        changes.push({ expectedRevision, row: next.row });
    }
    return { changes, held };
}

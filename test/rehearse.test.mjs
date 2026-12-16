import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sample, rehearsal, validate } from '../tools/rehearse.mjs';

test('dry run preserves owners, revisions, workspace hashes, bans and quarantined rows', () => {
    const source = sample();
    const expected = { users: 572, states: 492, copied: 487, quarantined: 5, blocked: 3, unverified: 72, needsReview: 2 };
    assert.deepEqual(rehearsal(source), expected);
    assert.deepEqual(rehearsal(source), expected);
    source.states[9].revision++;
    source.states[10].schema_version++;
    source.states[11].payload_json.workspace.tabGroups[0].name = 'b'.repeat(1500000);
    assert.equal(rehearsal(source).quarantined, 8);
});
test('ambiguous identities and orphan rows stop the dry run', () => {
    const source = sample();
    source.states.push(source.states[0]);
    assert.throws(() => rehearsal(source), /duplicate owner/);
    source.states.pop();
    source.users[1].email = source.users[0].email.toUpperCase();
    assert.throws(() => rehearsal(source), /duplicate email/);
    source.users.shift();
    assert.throws(() => rehearsal(source), /unknown/);
});

test('final changes keep bans, remove only confirmed deletions and reject stale data', () => {
    const source = sample();
    const data = structuredClone(source);
    const deletedIds = [data.users[8].id];
    data.users[7].blocked = true;
    const state = data.states[6];
    state.payload_json.revision = ++state.revision;
    state.payload_json.workspace.tabGroups[0].name = 'Edited after first copy';
    data.users.splice(8, 1);
    data.states.splice(8, 1);
    const pass = { data, deletedIds };
    assert.deepEqual(rehearsal(source, [pass, pass]), {
        users: 571, states: 491, copied: 486, quarantined: 5, blocked: 4, unverified: 72, needsReview: 2,
    });
    assert.throws(() => rehearsal(source, [{ data }]), /unconfirmed account removal/);
    const stale = structuredClone(data);
    stale.states[6] = source.states[6];
    assert.throws(() => rehearsal(source, [pass, { data: stale }]), /stale/);
    const restored = structuredClone(data);
    restored.users.push(source.users[8]);
    assert.throws(() => rehearsal(source, [pass, { data: restored }]), /deleted owner/);
    data.users[0].blocked = false;
    assert.throws(() => rehearsal(source, [pass]), /unexpected unblock/);
});

test('do not promote unverified owners or silently reassign an existing email', () => {
    const base = sample();
    base.users[550].email = null;
    assert.equal(rehearsal(base).unverified, 72);
    const changed = structuredClone(base);
    changed.users[7].email = 'replacement@example.invalid';
    assert.throws(() => rehearsal(base, [{ data: changed }]), /identity changed/);
    changed.users[7].email = base.users[7].email;
    changed.users[510].confirmed = true;
    assert.throws(() => rehearsal(base, [{ data: changed }]), /identity changed/);
    base.users[2].email = 'a\rb@example.invalid';
    assert.throws(() => rehearsal(base), /manual review/);
});

test('missing legacy sharing flag keeps sessions separate without altering the source', () => {
    const source = sample();
    const row = source.states[6], groups = row.payload_json.workspace.tabGroups;
    delete groups[0].shared;
    groups.push({ ...groups[0], id: 'explicit', shared: true });
    const get = () => validate(source).states.get(row.user_id);
    assert.deepEqual(get().row.payload_json.workspace.tabGroups.map(g => g.shared), [false, true]);
    assert.equal(Object.hasOwn(groups[0], 'shared'), false);
    assert.equal(rehearsal(source).copied, 487);
    for (const invalid of [null, 0, 'false']) {
        groups[0].shared = invalid;
        assert.equal(get().valid, false);
    }
    delete groups[0].shared;
    groups[1].id = groups[0].id;
    assert.equal(get().valid, false);
    assert.equal(get().row, row);
});

test('incompatible URLs are held for review, not removed or rewritten', () => {
    const source = sample();
    const row = source.states[6];
    const tab = { id: 'tab', appId: 'generic', settings: {}, notification: false };
    row.payload_json.workspace.tabGroups[0].tabs.push(tab);
    for (const url of [undefined, 'file:///tmp', 'https://user@example.invalid/', 'javascript:void(0)']) {
        tab.settings.entryPointUrl = url;
        const result = validate(source);
        assert.equal(result.users.get(row.user_id), 'review');
        assert.equal(result.states.get(row.user_id).row, row);
    }
    tab.settings.entryPointUrl = 'https://example.invalid/';
    assert.equal(validate(source).states.get(row.user_id).valid, true);
    tab.settings.url = 'file:///tmp';
    assert.equal(validate(source).states.get(row.user_id).valid, false);
});

test('rollback preserves new edits, first writes and quarantined originals, or stops on divergence', async () => {
    const { rollbackPlan } = await import('../tools/rollback-plan.mjs');
    const source = sample();
    const old = structuredClone(source);
    const snapshot = validate(source);
    const target = {
        owners: [...snapshot.users].map(([id, status]) => ({ id, status })),
        states: [...snapshot.states.values()].filter(s => s.valid).map(({ row }) => ({
            owner: row.user_id, revision: row.revision, updated: row.updated_at,
            workspace: JSON.stringify(row.payload_json.workspace),
        })),
    };
    const plan = () => rollbackPlan(source, old, target);
    assert.deepEqual(plan(), { changes: [], held: 5 });
    const change = target.states[1];
    change.workspace = target.states[2].workspace;
    assert.throws(plan, /diverged/);
    change.revision++;
    target.states.push({ ...change, owner: source.users[493].id, revision: 1 });
    const { changes } = plan();
    assert.deepEqual(changes.map(c => c.expectedRevision), [7, 0]);
    const restored = structuredClone(old);
    for (const { row, expectedRevision } of changes) {
        const index = restored.states.findIndex(s => s.user_id === row.user_id);
        assert.equal(restored.states[index]?.revision ?? 0, expectedRevision);
        if (index < 0) restored.states.push(row);
        else restored.states[index] = row;
    }
    assert.equal(rehearsal(old, [{ data: restored }]).copied, 488);
    assert.equal(JSON.stringify(restored.states[6].payload_json.workspace), change.workspace);
    assert.deepEqual(restored.states.slice(0, 5), old.states.slice(0, 5));
    old.states[6].revision++;
    assert.throws(plan, /legacy changed/);
    old.states[6].revision--;
    target.owners[0].status = 'active';
    assert.throws(plan, /owner change/);
    target.owners[0].status = 'blocked';
    target.states.shift();
    assert.throws(plan, /missing target state/);
});

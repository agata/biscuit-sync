// Read a device secret through a private pipe. Only its hash enters the SQL.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const [action, owner] = process.argv.slice(2);
if (action === 'check') {
    // Validate the device statement, not the preceding owner insert.
    let response;
    try {
        response = JSON.parse(readFileSync(0, 'utf8'));
    } catch {
        throw Error('No valid D1 result. Check the database before retrying.');
    }
    const batch = response?.result ?? response;
    const last = Array.isArray(batch) ? batch.at(-1) : undefined;
    if (!last || batch.some(statement => statement?.success === false)
        || last.results?.length !== 1 || last.results[0]?.device_changed !== 1) {
        throw Error('Device change not confirmed. Check the owner, status and device key.');
    }
    console.log('Device change confirmed.');
    process.exit(0);
}
if (!['issue', 'revoke'].includes(action) || !/^[a-zA-Z0-9_-]{1,64}$/.test(owner || '') || process.stdin.isTTY) {
    throw Error('Usage: pipe one device key to node tools/device.mjs issue|revoke OWNER');
}
const token = readFileSync(0, 'utf8').trim();
if (!/^[a-f0-9]{64}$/.test(token)) throw Error('Expected a 32-byte lowercase hexadecimal device key');
const digest = createHash('sha256').update(token).digest('hex');
if (action === 'issue') {
    console.log(`INSERT INTO owners(id,status) VALUES ('${owner}','active') ON CONFLICT(id) DO NOTHING;
INSERT INTO devices(owner,digest,expires)
SELECT id,'${digest}',unixepoch()+7776000 FROM owners WHERE id='${owner}' AND status='active' RETURNING 1 AS device_changed;`);
} else {
    console.log(`UPDATE devices SET revoked=1 WHERE owner='${owner}' AND digest='${digest}' AND kind='device' AND revoked=0 RETURNING 1 AS device_changed;`);
}

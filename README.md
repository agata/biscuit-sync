# Biscuit Sync

**English** · [日本語](README.ja.md) · [Changelog](CHANGELOG.md)

Biscuit Sync keeps parent tabs, groups and portable settings in sync across devices running Biscuit 2.2.14 or later. You can use the official service with an email code or run the same Worker on your own Cloudflare account with a separate token for each device.

**Choose a server you trust.** The operator can read your workspace, including URLs that may contain sensitive information. Saved passwords, cookies and login sessions stay on your device.

## Moving from the previous service

Accounts and workspaces do not transfer automatically. Back up each device and pause edits on other devices. If your latest setup exists only in the previous cloud, restore it first.

1. On the device with the latest setup, open **Settings → Sync** and change the destination. For the official service, choose **Biscuit Sync (new)**. Enter your email and verify the code. This signs you in or creates your account on first use. In Biscuit 2.2.14, leave **Log in** selected. To use your own server, follow the instructions below.
2. Compare both configurations and copy **from this device**.
3. On each remaining device, sign in to the same new account or use its own token for the same workspace. Restore **from the cloud**. If the cloud is empty, stop and check the first device.

Wait at least one minute between code requests for the same email address, including on other devices. If interrupted, request another code using the same address.

The two services do not exchange updates. If you switch back to the previous service, you can only restore from it. See the [switching guide](https://github.com/agata/dl.biscuit/releases/tag/2.2.14) for details.

## Self-hosting with device tokens

You need Bash, Node.js (tested with 22.24.0), a domain you control and a separate Cloudflare project with Workers, Durable Objects and D1. Keep databases, rate limit namespaces, domains and secrets separate from other deployments. Leave all `SYNC_*` variables unset for device authentication.

### 1. Create the database and deploy the Worker

From the repository root, run `npm ci` and `npm test`. Sign in to your Cloudflare account with `npx cf login`. Check that the Worker and database name `biscuit-sync` are available.

Run `npx cf d1 create biscuit-sync`. Replace `DB_ID` below with the returned ID. Apply each migration once in order. Check the dry run before deploying.

```bash
npx cf d1 query DB_ID --sql "$(cat migrations/0001.sql)"
npx cf d1 query DB_ID --sql "$(cat migrations/0002.sql)"
npx cf deploy --dry-run
npx cf deploy
```

In **Workers & Pages**, select the Worker and open **Settings → Domains & Routes → Add → Custom Domain**. Assign a dedicated hostname. Keep preview URLs and `workers.dev` disabled. Open `https://YOUR_HOST/v1/info` and check for `"api": 1`, `"schemaVersion": 1`, `"auth": ["device"]` and `"registration": false`.

### 2. Issue one token per device

Use a password manager to generate and store a different cryptographically secure 32-byte random key for each device (64 lowercase hexadecimal characters). Use the same random `OWNER_ID` for devices sharing a workspace and a different ID for each user. The ID accepts 1–64 letters (A–Z, a–z), digits, underscores or hyphens.

Replace `OWNER_ID` and `DB_ID` below. Enter the key at the hidden prompt. The helper includes only its digest in the SQL. Keep keys out of shell history, logs and URLs.

```bash
(
  set +x
  set -eo pipefail
  read -rs -p "Device key: " device_key
  sql=$(printf '%s' "$device_key" | node tools/device.mjs issue OWNER_ID)
  npx cf d1 query DB_ID --sql "$sql" | node tools/device.mjs check
)
```

Only `Device change confirmed.` confirms a single device change. If the check fails, verify the database, owner, status and key before retrying. A suspended owner cannot receive a key. Revoking an unknown or already revoked key does not confirm a change.

### 3. Connect Biscuit

In **Settings → Sync**, change the destination to **Self-hosted**. Enter the HTTPS origin without a path, confirm the server and sign in with the device key. Copy from the device with the latest setup first, then restore from the cloud on other devices.

### 4. Revoke access

For a lost device, repeat step 2 with its original key and owner ID, replacing `issue` with `revoke`. Tokens expire after 90 days. Signing out online removes the device token from the server. Generate a fresh key when reconnecting. To suspend all devices for one owner, set that owner's status to `blocked`. Restrict database access to trusted operators, protect backups and test restores separately.

## Development and email deployments

`npm test` runs type checks, both builds, Miniflare tests with synthetic identities and offline compatibility tests. To test against a trusted local Biscuit checkout, install its dependencies and set `BISCUIT_SOURCE` to its path. Never use customer data. The offline tools are separate from the Worker and the official service transition.

For email verification, use a dedicated database and domain. In production mode, set `SYNC_PRODUCTION_HOST` (a `sync.` subdomain) and `SYNC_PRODUCTION_DATABASE_ID`. Supply all seven secrets through a private deployment secrets file and keep the keys stable across deployments. Set `SYNC_ALLOW_REGISTRATION=true` only to accept public registrations. Check the target and authentication mode in a dry run with the same variables.

See [Authentication and limits](AUTH.md) and [Security](SECURITY.md).

## API v1

| Endpoint | Behavior |
|---|---|
| `GET /v1/info` | Returns the API and schema versions, authentication mode, registration status and maximum body size. |
| `GET /v1/auth/challenge` | Displays Turnstile on the API origin in email mode. |
| `POST /v1/auth/request` | Accepts `email`, `purpose` and `turnstile` in email mode. |
| `POST /v1/auth/verify` | Checks `challengeId` and an eight-digit `code` in email mode. |
| `POST /v1/auth/refresh` | Exchanges `refreshToken` for a new token pair and invalidates the old pair in email mode. |
| `POST /v1/logout` | Revokes the authenticated device session. |
| `GET /v1/sync` | Returns `state` with `schemaVersion`, `revision`, `updatedAt` and `workspace`. Before the first write, `state` is `null`. |
| `PUT /v1/sync` | Accepts JSON with `schemaVersion`, `baseRevision`, `changeId` and `workspace`. Returns the updated `state`. |
| `GET /v1/realtime` | Opens a receive-only WebSocket for revision notifications. |

Sync, notifications and logout require Bearer authentication. The server stores token digests and derives the owner from the authenticated device.

- Set `baseRevision` to 0 for the first write, then use the last revision you fetched. Generate a UUID for each change. If a response is lost, retry with the same `changeId` and body. The most recent committed change can be retried without creating another revision.
- On `409`, fetch the latest state and compare it with local edits. Notifications may arrive out of order or be lost. Fetch again on connection and resume.
- Keep local edits and pause writes if a read fails. Errors include `401` for missing or invalid access, `413` for sync bodies over 1,500,000 bytes, `415` for non-JSON bodies, `422` for invalid workspaces and `503` for service errors.

## License

[Apache License 2.0](LICENSE)

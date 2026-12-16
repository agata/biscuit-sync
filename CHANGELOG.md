# Changelog

## [0.2.0](https://github.com/agata/biscuit-sync/tree/v0.2.0) — 2026-12-17

- Email sign-in now creates an account for an unused address only after successful code verification when registration is open. Both buttons in Biscuit 2.2.14 work with the same account.
- The Worker selects the quota from the stored identity. Existing account restrictions, request limits, sessions and workspaces are preserved. No migration or new keys are needed.
- `GET /v1/info` advertises `autoRegistration` for clients that can use a single form. Device-token authentication and the previous sync service are unchanged.

## [0.1.0](https://github.com/agata/biscuit-sync/tree/v0.1.0) — 2026-12-17

First tagged server release. Compatible with Biscuit 2.2.14 and later. Existing deployments can keep their D1 database, keys and active sessions. No database migration is required.

### Sign-in and sync

- Registration emails explain the one-minute wait between code requests across devices and how to sign in if registration was interrupted. Recipient limits and the uniform request response are unchanged.
- After the mail service accepts a message, the Worker retries a transient failure to record delivery up to twice. It sends the message only once. If all writes fail, verification stays disabled for that code.
- A session that expires during a save now returns HTTP 401 so clients can refresh it. Conflicting edits still return HTTP 409.

### Self-hosting

- Pipe D1 results into `node tools/device.mjs check` to confirm that one device was issued or revoked. See the [updated commands](README.md#2-issue-one-token-per-device).
- Production builds reject partial email deployment settings. Leave all production variables unset for a device-token deployment.

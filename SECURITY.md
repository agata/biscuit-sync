# Security

**English** · [日本語](SECURITY.ja.md) · [README](README.md)

## Report a vulnerability

Use GitHub’s [private vulnerability report form](https://github.com/agata/biscuit-sync/security/advisories/new). Keep credentials, tokens, personal settings and backups out of issues and tests. Use synthetic data to demonstrate a problem.

## What server operators can see

Operators can read synced workspaces. URLs may contain sensitive information. Clients should show the destination and scope before switching servers and wait for the user to choose before sending any data. Keep real data, administrative details, block lists and environment-specific settings out of the public repository.

## Controls and operator responsibilities

| Risk | Built-in controls | What to check |
|---|---|---|
| Excess authentication traffic | No password endpoints. Registration defaults to off. Email mode uses Turnstile, separate request, verification and refresh limits, recipient quotas and signature checks. | Review WAF rules, alerts and connection limits. Test sign-ins from shared IPs. |
| Access to another owner's settings | The authenticated device determines ownership. Reads and writes recheck authorization. Notifications carry only the revision. | Independently review enrollment, revocation, account removal and permission changes during active connections. |
| Overwrites and duplicate writes | Writes check the revision, last change ID and workspace digest. | Test comparisons after resuming. Verify backups by restoring them in an isolated environment. |
| Exposure of credentials or settings | Tokens use 32 random bytes. D1 stores SHA-256 token digests. Address and code verification use separate HMAC keys. Application logs omit request bodies and credentials. | Check OS credential storage per destination, HTTPS enforcement, rejection of external redirects, monitoring logs and validation of workspace fields. |

See [Authentication and rate limits](AUTH.md) for session lifetimes, quotas and deployment checks.

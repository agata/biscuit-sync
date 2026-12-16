# Biscuit Sync

The open-source sync service for Biscuit 2.2.14 and later. The official service uses email verification. A private installation can use a separate token for each device. Both run the same Worker. Apache-2.0.

Biscuit 公式版とセルフホスト版で同じコードを使用します。親タブとグループ、端末に依存しない設定を同期します。サーバーは構成を読み取れるので、信頼できる接続先だけを使用してください。URLにも機密情報が含まれる場合があります。従来版のデータは取り込みません。

## Self-hosting with device tokens

Use a dedicated Cloudflare account or a clean project with Workers, Durable Objects, D1 and a domain you control. This example uses Bash and Node.js 22.24.0. Review resource names before deploying. Do not share the official database, rate limit namespaces, email secrets or domain. Leave all SYNC_* environment variables unset for device authentication.

1. Run `npm ci`, then `npm test`. Sign in to your own account with `npx cf login`. Check that the worker and database name `biscuit-sync` are unused.
2. Create a D1 database with `npx cf d1 create biscuit-sync`. Use the returned database ID in place of DB_ID below. Run the migrations once in order.

```bash
npx cf d1 query DB_ID --sql "$(cat migrations/0001.sql)"
npx cf d1 query DB_ID --sql "$(cat migrations/0002.sql)"
npx cf deploy --dry-run
npx cf deploy
```

3. In Workers & Pages, select the new Worker, then Settings → Domains & Routes → Add → Custom Domain. Use a dedicated hostname. Leave preview URLs and workers.dev disabled. Verify that HTTPS GET /v1/info returns API 1, schemaVersion 1, auth ["device"] and registration false.
4. Generate a **different** 32-byte cryptographically random secret for each device with a password manager (64 lowercase hexadecimal characters). Keep it in the password manager. Use one random, opaque owner ID for devices sharing a workspace and separate IDs for different users. Replace OWNER_ID and DB_ID. The helper prints SQL containing a digest only. Never put a token directly in shell history, URLs or logs.

```bash
set +x
read -rs -p "Device key: " device_key
if sql=$(printf '%s' "$device_key" | node tools/device.mjs issue OWNER_ID); then
  npx cf d1 query DB_ID --sql "$sql"
fi
unset device_key sql
```

5. In Biscuit, open Settings → Sync, change the destination to Self-hosted, enter the HTTPS origin (no path), confirm the connection and sign in with the device key. Copy from your most up-to-date device first. Restore from the cloud on subsequent devices. Back up local settings before replacing a workspace.
6. To revoke a lost device, rerun step 4 with `revoke` in place of `issue` and that device's key. Tokens expire after 90 days. Logout removes the token on the server when online. Never reuse an old key. To suspend all devices for one owner, change the owner's status to blocked. Protect backups, test restores separately and restrict database access to trusted operators.

## 端末トークン方式で使う

上記の順に専用の D1 と Worker を用意し、独自ドメインを割り当てます。端末ごとに異なる秘密鍵を用意して、同じ構成を使う端末にだけ同じ所有者 ID を指定します。初回は最新の端末の「設定 → 同期」からセルフホストを選び、接続先を確認して端末トークンを入力します。構成をコピーした後、ほかの端末ではクラウドから復元します。端末の紛失時は上記の revoke 手順を実施してください。

## Development and email deployments

Run `npm test` for type checks, both builds, local Miniflare tests with synthetic identities, and offline compatibility tests. To include tests against a trusted local checkout of Biscuit, set BISCUIT_SOURCE to the path of that checkout with dependencies installed. Never use customer data for tests. The offline tools are not Worker routes and are not part of the official switch.

For an email deployment use a separate database and domain. See [authentication](AUTH.md) and [security](SECURITY.md). A deployment in production mode with SYNC_PRODUCTION_HOST (sync. subdomain) and SYNC_PRODUCTION_DATABASE_ID set creates the email variant. Configure all seven secrets through a private deployment secret file. Set SYNC_ALLOW_REGISTRATION=true only when you intend to accept public registrations. Retain the same keys across deployments. Run the dry run with the same variables and confirm the target and auth mode before deployment.

## API v1

| 経路 | 動作 |
|---|---|
| GET /v1/info | 公開情報。API版、スキーマ、認証方式、本文の最大バイト数 |
| GET /v1/auth/challenge | メールモード専用。同期APIと同じホストでTurnstileを表示 |
| POST /v1/auth/request | メールモード専用。email、purpose、turnstile を受け付ける |
| POST /v1/auth/verify | メールモード専用。challengeId と8桁の code を照合する |
| POST /v1/auth/refresh | メールモード専用。refreshToken を更新し、前の組を失効させる |
| POST /v1/logout | Bearer認証された端末のセッションを削除する |
| GET /v1/sync | state に schemaVersion、revision、updatedAt、workspace を返す。初回は state が null |
| PUT /v1/sync | JSONで schemaVersion、baseRevision、changeId、workspace を送る。更新後の state を返す |
| GET /v1/realtime | WebSocketで更新した版番号だけを受信する。クライアントからの送信は不可 |

同期、通知、ログアウトにはBearer認証が必要。[認証仕様と制限](AUTH.md) を参照。サーバーはダイジェストを保存し、所有者を認証結果で決定する。

初回は baseRevision を0にする。以後は最後に取得した版番号を指定。変更ごとにUUIDを発行し、応答が届かなかった場合に限り同じ changeId と同じ本文を再送する。直近の確定済み変更は二重保存しない。古い版の書き込みは409で中断し、再取得してローカルと比較する。通知は届かない、または順序が変わる可能性がある。接続後と復帰時に再取得する。

401は未認証、失効、利用停止など。413は本文が1,500,000バイトを超過、415はJSON以外、422は形式不明、503は内部処理失敗。取得失敗時は端末の編集を保持して書き込みを保留する。

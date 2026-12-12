# FileGo — デプロイガイド

[English](DEPLOYMENT.md) | [繁體中文](DEPLOYMENT.zh-Hant.md) | [日本語](DEPLOYMENT.ja.md) | [FileGo](README.ja.md)

## 1. クイックデプロイ

3 通りの方法があり、いずれもシークレットの生成や入力は不要です。最初のオーナーパスワードは一度だけ自動生成され、非公開で保管されます（R2 バケットの `auth/initial-owner-password.txt`、または Docker のデータボリューム）。`/portal/` でサインインし、セキュリティ設定で変更すると、保管されたコピーは削除されます。

 [![Deploy with TapDeploy](https://raw.githubusercontent.com/lpyedge/TapDeploy/master/src/web/public/button.svg)](https://tapdeploy.27070.com/?config=https%3A%2F%2Fraw.githubusercontent.com%2Flpyedge%2FFileGo%2Fmain%2Fscripts%2Ftapdeploy.config.json) [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/lpyedge/FileGo)

TapDeploy はブラウザから最新のビルド済みリリース（Worker 1 つと非公開 R2 バケット `filego`）をインストールします。「追加リソース（任意）」では、アカウント内の既存の R2 バケット（自分のもの、または他サービスのもの）を任意の数だけ選べます。FileGo にバインドされるだけで作成も変更もされず、Providers でファイル管理の対象として現れます。オーナーパスワード（8 文字以上、英字と数字を含む）を入力するか、空欄にして生成されたものをバケットから読み取ります。

**Cloudflare・自分のコードコピー（Deploy to Cloudflare）。** ボタンはこのリポジトリを GitHub にコピーし、Workers Builds を設定します。**Build** が `npm run build`、**Deploy** が `npm run deploy:installer` であることを確認してください（`wrangler deploy` だけでは、サイトが `SERVER_MISCONFIGURED` を返します）。インストーラーは必要ならバケットを作成し、非公開を確認し、`JWT_SECRET` を生成して初回セットアップを有効にし、手順を表示します。

**Docker（任意のサーバー）。**

```bash
docker run -d --name filego --restart unless-stopped -p 443:8080 -v filego-data:/data/filego ghcr.io/lpyedge/filego
docker exec filego cat /data/filego/state/auth/initial-owner-password.txt
```

1 行目は HTTPS で 443 番ポートに FileGo を起動します（初回起動時に自己署名証明書を生成します。ブラウザの警告を一度承認するか、事前に独自の証明書を `<data>/tls/cert.pem` と `key.pem` に置いてください）。2 行目は最初のオーナーパスワードを表示します。`-e OWNER_SETUP_PASSWORD='...'` を付けると自分で指定できます。Compose の場合は `docker compose -f docker-compose.example.yml up -d`。詳細は第 5 節。

Cloudflare の 1 つの環境には、TapDeploy、Workers Builds、自分での `npm run deploy` のうち 1 つだけを使い、併用しないでください。

## 2. 手動デプロイ

Node.js 24 推奨。`npm ci`、`npx wrangler login`、`npm run deploy` の順に実行します。インストーラーはビルド、バケット作成、非公開確認、`JWT_SECRET` 生成、`SETUP_ARMED` 設定を行い URL を表示します。最初の `/api/auth/methods` でオーナーを作成します。非公開制御バケットの `auth/initial-owner-password.txt` を取得し、`/portal/` でサインイン、パスワード変更と予備認証登録を行ってください。TOTP はパスワードの第二要素では**ありません**。R2 の r2.dev やバケットのカスタムドメインを公開しないでください。初期設定中断時は以下の復旧手順を参照してください。


## 3. 設定

`PASSKEY_RP_ID` は登録前に最終ホスト名、`JWT_SECRET_PREVIOUS` は制御された鍵ローテーション時のみ、`INSTANCE_ID` は任意の限流スコープです。既定の `R2_STORAGE` は非公開の制御・データバケットです。任意の `R2_FILES` も非公開とします。限流は `AUTH_LIMITER`、`RETRIEVE_LIMITER`、`RETRIEVE_GLOBAL_LIMITER` のみです。Workers Builds はこのソースで build `npm run build`、deploy `npm run deploy:installer` を使用します。

## 4. 初期利用と検証

利用する認証方式、各実 Provider の 21 MiB、101 MiB、1 GiB のアップロードと SHA-256、転送取消、名前衝突、リアルタイム参照、クリーンアップを検証してください。隔離したテスト資源を使い、以下の運用と復旧も参照してください。

## 5. Docker と Compose

イメージ `ghcr.io/lpyedge/filego` はリリースごとに公開されます。`docker build -t filego .` で自分でビルドすることもできます。同じ Worker ハンドラーを Node 上で実行し、HTTPS のみ提供します。事前準備は不要で、初回起動時にルートシークレットが `<data>/secrets/jwt-secret` に、最初のオーナーパスワードが `<data>/state/auth/initial-owner-password.txt` に生成されます。`docker exec filego cat /data/filego/state/auth/initial-owner-password.txt` で読み取り、`https://<host>/portal/` でサインインして変更すると、ファイルは削除されます。`--password <pw>` を渡すか `OWNER_SETUP_PASSWORD`（8 文字以上、英字と数字を含む）を設定すると、それが最初のパスワードになります。同じパラメーターで、後から紛失したパスワードもリセットできます（下記）。データボリューム全体をバックアップしてください。`secrets/` と `state/` は一組です（シークレットがないとキーリングを開けません）。

```bash
docker compose -f docker-compose.example.yml up -d            # 公開済みイメージ
docker compose -f docker-compose.example.yml up -d --build    # このソースからビルド
```

外部から設定するのは次の 2 つだけです。引数が優先され、次に環境変数です（Node 導入、`docker run`、Compose で共通）。

| 引数 | 環境変数 | 内容 |
| --- | --- | --- |
| `--port <n>` | `PORT` | 唯一の HTTPS ポート（既定 8443。イメージは 8080） |
| `--data-dir <dir>` | `FILEGO_DATA_DIR` | システムディレクトリ（既定 `./data`。イメージは `/data/filego`） |

単体の Node：`npm run build && npm run build:server` の後、`node dist-server/main.mjs --port 8443 --data-dir /var/lib/filego` を実行します（初回起動時に自己署名証明書の生成に `openssl` が必要です。独自の `cert.pem` と `key.pem` を先に `<data>/tls` に置いても構いません）。提供するのは HTTPS のみです。

システムディレクトリは初回起動時に自己初期化され、他に準備は不要です。中身は `state/`（アカウント、セッション、Provider）、`shares/`、`myfiles/`、`secrets/jwt-secret`、`tls/`、そして自分で作成した場合のみ存在する `config.json` です。

```json
{ "mountRoots": ["/mnt", "/srv/photos"], "passkeyRpId": "share.example.com", "trustForwardedHeaders": false, "rclone": false, "tlsHost": "share.example.com", "instanceId": "" }
```

キーはすべて任意です。`mountRoots` は Local Provider を置けるホストのディレクトリ（Linux と macOS の既定は `/mnt`）、`passkeyRpId` はパスキーを結び付ける唯一のホスト名、`trustForwardedHeaders` は自前の TLS 終端プロキシの背後でのみ、`rclone` は任意の RC 拡張の許可、`tlsHost` は生成する証明書のホスト名です。任意の追加項目はオーナーパスワード `--password <pw>`（または環境変数 `OWNER_SETUP_PASSWORD`。8 文字以上、英字と数字を含む）だけです。この 1 つの引数ですべてを賄います。初回セットアップでは最初のオーナーパスワードになり（データディレクトリには書き込まれません）、以降の起動ではオーナーパスワードを**リセット**してパスワードログインを強制的に有効にし、既存のセッションを終了します。すでに同じパスワードなら何も変更しないので、通常の再起動で誰もサインアウトされません。そのポートですでに稼働中の環境があれば、パスワードを適用するだけで 2 つ目のサーバーは起動せず終了します。そのため紛失したパスワードは `node dist-server/main.mjs --data-dir <dir> --password '<pw>'`、Docker なら `docker exec filego node dist-server/main.mjs --password '<pw>'` だけで復旧できます。リセット後は起動時のパスワードを削除してください。残すと再起動のたびにそのパスワードに戻ります。常設する場合は環境変数を推奨します。コマンドライン引数はプロセス一覧に見えます。

**Local Provider とシステムディレクトリ。** ホストのファイルを管理するには、ディレクトリを `/mnt` の下にマウントまたはマップし（Docker は `-v /srv/photos:/mnt/photos`）、Providers で追加します。システムディレクトリとその配下のすべて、およびそれを含む上位ディレクトリは Local Provider にできません。Providers が理由を示して拒否します。すべての Node/Docker 導入に適用されます。

システムディレクトリ全体（`secrets/` と `state/` は一組）と、設定済みのリモートデータをバックアップしてください。

## 6. 運用と復旧

- 制御状態、ユーザーファイル、共有データと署名シークレットをまとめてバックアップしてください。`auth/keyring.json` を削除・編集しないでください。対応するシークレットを失うと認証情報を使えなくなる場合があります。
- 独立した予備のサインイン方法を登録してください。パスキーはホスト名に紐付くため、登録前に `PASSKEY_RP_ID` または `passkeyRpId` を設定します。
- Workers では R2 へのアクセスだけでパスワードをオフラインでリセットできません。初期設定が中断した場合は公開サインインを停止し、権限のある Cloudflare アカウントで `node scripts/recover-bootstrap.mjs --bucket filego` を実行します。Owner が存在しない場合に限り中断マーカーを除去します。`wrangler r2 object delete` は条件付き削除ではありません。
- すべてのサインイン方法が使えない場合、まずパスキーのホスト名、認証アプリの時刻、ロックアウトを確認してください。Owner と設定マーカーの削除は破壊的操作です。`auth/owner.json` をバックアップし、メンテナンス時間を設け、`SETUP_ARMED=yes` を確認します。既存セッションと登録済み認証方法は無効になり、ロックされた keyring は復旧しません。
- Node/Docker では上記の `--password` でリセットし、終了後に起動時パスワードを削除します。Owner のパスワード記録は `HMAC-SHA256-KEYED-V1` を使用します。
- Workers の署名シークレットを更新する前に書き込みを停止し、状態とシークレットをバックアップします。現在の値を `JWT_SECRET_PREVIOUS` に設定してから新しい `JWT_SECRET` を設定し、サインインと Provider へのアクセスを確認後に `JWT_SECRET_PREVIOUS` を削除します。keyring がロックされた場合は正しいシークレットを復元し、データキーを置き換えないでください。
- Workers は毎時、Node は定期的に期限切れ・放棄された共有専用データを削除します。参照元ファイルは削除しません。未完了の Multipart は Provider のライフサイクルルールを使用します。
- デプロイと復旧の検証には隔離されたアカウントとデータを使用し、サインイン、Provider 権限、アップロード、ハッシュ、共有、取消、バックアップ復元を確認してください。認証情報をログに残さないでください。

# FileGo

[English](README.md) | [繁體中文](README.zh-Hant.md) | [日本語](README.ja.md)

[![Deploy with TapDeploy](https://raw.githubusercontent.com/lpyedge/TapDeploy/master/src/web/public/button.svg)](https://tapdeploy.27070.com/?config=https%3A%2F%2Fraw.githubusercontent.com%2Flpyedge%2FFileGo%2Fmain%2Fscripts%2Ftapdeploy.config.json)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/lpyedge/FileGo)

## 製品概要

FileGo は、個人の単一オーナー向けの軽量なセルフホスト型ファイル管理・共有ツールです。マイファイル は永続ファイルを管理し、新規共有 はアップロードしたファイル、テキスト、またはリアルタイム参照を共有します。受取人はアカウント不要で、8 桁のコードまたは受取リンクを利用できます。有効期間は 1、3、7、14、30、90 日または無期限で、オーナーは延長・取り消しできます。複数ユーザー向け共同作業、同期デーモン、公開アップロードサービスではありません。

## 画面キャプチャ

<p><img src="docs/screenshots/portal-ja.png" alt="マイファイルと新規共有ウィンドウ" width="49%"> <img src="docs/screenshots/share-records-ja.png" alt="共有の記録" width="49%"></p>
<p><img src="docs/screenshots/security-settings-ja.png" alt="セキュリティ設定" width="49%"> <img src="docs/screenshots/retrieve-ja.png" alt="受取ページ" width="49%"></p>
<p><img src="docs/screenshots/portal-ja-mobile.png" alt="スマートフォンでのマイファイル" width="220"> <img src="docs/screenshots/retrieve-ja-mobile.png" alt="スマートフォンでの受取ページ" width="220"></p>

## 導入

非公開 R2 バケットまたは空の Node データディレクトリに導入してください。Node.js 24 を推奨します。

```bash
npm ci
npx wrangler login
npm run deploy
```

シークレット入力なしのクイックデプロイ：ページ上部のボタン、または Docker のある任意のサーバー：

```bash
docker run -d --name filego --restart unless-stopped -p 443:8080 -v filego-data:/data/filego ghcr.io/lpyedge/filego
docker exec filego cat /data/filego/state/auth/initial-owner-password.txt
```

[導入ガイド](DEPLOYMENT.ja.md)（TapDeploy、Deploy to Cloudflare、Docker、Compose）を参照してください。Cloudflare は不要です。インストーラーは Worker の署名シークレットを生成し、初期オーナーパスワードは `auth/initial-owner-password.txt`（R2 バケットまたは Docker データボリューム）に非公開で保存されます。`/portal/` でサインインした後に変更してください。パスワード、認証アプリ（TOTP）、パスキーは独立した認証方式で、TOTP はパスワード入力後の第二段階では**ありません**。予備の認証方式を用意してください。

## ストレージ

| Provider | ネイティブ実装 | Workers | Node/Docker |
| --- | --- | --- | --- |
| R2 バケット／プレフィックス（バインド済みの任意数のバケット） | R2 Binding | 対応 | S3 エンドポイント経由 |
| S3 互換 | HTTP / SigV4 | 対応 | 対応 |
| WebDAV | HTTP WebDAV | 対応 | 対応 |
| Local | ネイティブファイルシステム | 非対応 | 対応 |
| Rclone RC | 任意の Node RC プロセス | 非対応 | 任意 |

すべてのファイル操作は共通の Driver を使用します。Rclone は既定で無効で、R2、S3、WebDAV、Local は依存しません。任意拡張（`FILEGO_RCLONE=1`）はリモートが許可する読み書き、ネイティブコピー・移動、削除に対応します。Web UI の Rclone 管理ダイアログはインストール済みの承認対象リモート（Drive、OneDrive、Dropbox、S3、WebDAV、SFTP、Azure、B2 など）を表示します。ホストのファイルシステム、ラッパー、コマンド・ファイル指定の設定は制限します。「プロバイダー」でネイティブストレージの追加・接続テストが可能です。組み込み以外のネイティブ Provider は編集・削除でき、設定削除はデータを削除しません。追加 Provider は既定で読み取り専用です。認証情報はサーバー側に保持します。

Workers は既定で非公開 R2 バケット一つを利用し、マイファイル は `files/`、追加 R2 マウントは `mounts/` に保存します。Node は通常のユーザーファイルを `myfiles/`、共有用ファイルと一時アップロードを `shares/`、制御データを `state/` に分離します。制御ディレクトリを Provider に設定しないでください。

## ファイル操作とアップロード

Provider またはフォルダーをシングルクリックで開き、チェックボックスで選択します。閲覧、プレビュー、ダウンロード、フォルダー作成、対応テキストの編集、削除、コピー、移動、共有が可能です。UI は Provider の機能に従います。20 MiB 以下は通常アップロード（1 リクエスト最大 64 MiB）、それを超えるファイルは 20 MiB 分割、最大 3 並列です。R2/S3/Local は対象へ直接 Multipart 書き込みし、WebDAV/RC は R2 またはローカルディスクで一時結合し、全体をストリーミング送信します。Workers の単一 HTTP リクエスト 100 MB 制限、リモート側制限、Worker のクォータは残ります。

複数のファイル・フォルダーを選択し、別の Provider と転送先を指定してコピー・移動できます。データはサーバー間で転送し、可能ならネイティブ操作（同一ファイルシステム内のディレクトリ rename、サーバーが対応している場合の WebDAV MOVE、5 GiB 超の S3 UploadPartCopy）を使用し、大きな Range 転送には署名付き継続カーソルを使用します。それ以外のディレクトリは空フォルダーを含む上限付き順次キューに展開します。パスロックはありません。暗黙の上書きは行いません。明示的な置換はオブジェクト／ファイルシステムのコミット、または一時ファイルからの WebDAV MOVE で行い、対応しない Provider では拒否します。実際の動作はリモートサーバーの仕様に従います。**コピー・移動履歴**で実行中、待機、完了、失敗、未処理、両端のパス、転送済みバイト数を確認できます。停止はリクエストの区切りで反映され、完了項目を繰り返さず個別・一括で未完了項目を再試行できます。Provider 間の移動はコピーと移動元削除を分け、24 時間有効な署名付きカーソルで両端を確認後、削除だけを再試行できます。子項目が完了してから空の移動元フォルダーを削除します。バッチは移動元・転送先の Provider 設定に紐付け、設定の変更時は停止します。履歴はサーバーに保存され（完了済みは直近 30 件）、どのブラウザーでも同じ内容が表示されます。Node/Docker 版ではサーバーがバックグラウンドでバッチを実行するため、ブラウザーを閉じても中断されません。サーバー再起動後は、実行中だった項目が失敗扱いになり再試行を待ちます（自動では再開しません）。Workers 版ではブラウザーがバッチを実行して変更を書き戻します。タブを開いたままにしてください（閉じる前に確認が表示され、バッチは中断されます）。約 45 秒間動きがないと、他のブラウザーでは未完了項目が失敗として表示され、再試行できます。マイファイル と公開共有の ZIP は短期認可 URL から直接ストリーミングします。

## 共有

| 方式 | 動作 | 期限切れ／取消 |
| --- | --- | --- |
| アップロード | 独立したファイルとテキスト | 共有専用データを削除 |
| ファイル／フォルダーのリアルタイム参照 | 選択パスの現在の内容 | アクセスのみ解除 |

編集や同一パスの置換は反映されます。移動・削除したパスは利用不可になり、有効期間内に同じ種類で再作成すると参照が復活します。フォルダーはルートのみを保存し、閲覧・更新時に追加、変更、削除、サブフォルダーを含む最新内容を取得します。ZIP は現在の内容を列挙し、バックグラウンド同期は不要です。空フォルダーも閲覧できます。一つの共有内の参照は同一 Provider に限定され、アップロード項目との混在は可能です。**今後追加するファイルも公開可能なフォルダーのみ共有してください。** 参照ルート外のアクセスは禁止し、Provider の接続先変更時はアクセスを拒否します。共有の取消で元データは削除されません。

## セキュリティと運用

HTTPS、オーナー限定書き込み、CSRF／Origin チェック、重要設定の再認証、パス分離、3 種類のレート制限（ログイン、クライアント単位・全体の取件）を採用します。署名シークレットは独立データキーの再ラップによりローテーションでき、旧セッションは失効しますが、パスワード・TOTP・Provider 認証情報は維持されます。非公開状態データ、ユーザーファイル、シークレットを合わせてバックアップしてください。オフラインでのパスワードリセットはありません。[運用](docs/OPERATIONS.md)、[復旧](docs/RECOVERY.ja.md)を参照してください。

アップロードセッションは 24 時間、共有 ZIP は 1 GiB、ディレクトリ走査は 1,000 項目までです。アップロード共有ファイルと参照ファイルは HEAD と単一 Range のダウンロードに対応します（Provider の機能に依存）。Rclone は Range を転送し、正しい部分応答だけを採用します。バッチは選択ルートごとに最大 10,000 ステップ、履歴はサーバーに保存されます。単一ストリームでは連続的なバイト進捗を取得できず、リクエスト・分割単位で更新します。通常の WebDAV は全体の outbound PUT を受け入れる必要があります。Workers Free の超大容量ファイルは保証しません。失敗・未処理項目は履歴から再試行します。結果が不明で転送先が存在し、有効な削除用カーソルがない場合は両端を確認して手動で競合を解消してください。再試行は既存データを自動上書き・削除しません。カーソルの期限切れ時は手動確認が必要です。未完了 Multipart はバケットのライフサイクルルールを使用します。本番導入前に[実環境検証](docs/REMOTE_ACCEPTANCE.ja.md)を行ってください。

## 開発

```bash
npm ci
npm run setup:local
npm run preview
npm run typecheck
npm test
npm run build
npm run build:server
```

[アーキテクチャ](docs/ARCHITECTURE.md) · [API](docs/API.md) · [運用](docs/OPERATIONS.md) · [開発](docs/DEVELOPMENT.md) · [ライセンス](LICENSE)

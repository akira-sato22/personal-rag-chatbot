# personal-rag-chatbot

自分用の RAG チャットボットです。はてなブログの記事からリンクする公開用リポジトリです。

画面は 2 つです。

- チャット画面（`/`）。質問すると、取り込んだ資料を優先して答え、必要なら Web 検索の結果も使う。回答の下に出典（資料のファイル名、Web の URL）を出す
- アップロード画面（`/upload`）。PDF と Markdown を置き、ナレッジベースへ取り込む

> **注意: 認証はありません。** CloudFront の URL を知っている人は誰でも、質問・アップロード・取り込みができ、置いた資料は誰の検索にも使われます。公開して問題ない資料だけを入れ、試し終わったら削除してください（下の「後片付け」）。URL が漏れると、第三者の利用分も課金されます。

## 構成

![CloudFront から Lambda Web Functions、AgentCore Runtime、AgentCore Gateway を通って Managed Knowledge Base と Web Search につながる構成図](docs/architecture.png)

図の原本は [`docs/architecture.drawio`](docs/architecture.drawio)（draw.io）です。直したら、次のコマンドで PNG に書き出します。

```sh
drawio -x -f png -s 1.5 -o docs/architecture.png docs/architecture.drawio
```

| 役割 | 使うもの |
| --- | --- |
| 入口 | Amazon CloudFront（WAF・認証なし） |
| チャット画面とアップロード画面、API | AWS Lambda Web Functions（Node.js 24、Hono、React） |
| エージェントのコード | Strands Agents |
| エージェントの実行 | Amazon Bedrock AgentCore Runtime |
| ツールの口（MCP） | Amazon Bedrock AgentCore Gateway |
| 資料の取り込みと検索 | Amazon Bedrock Managed Knowledge Base（Gateway の `Retrieve`） |
| Web 検索 | AgentCore Gateway の Web Search |
| モデル | Claude Haiku 5.5（`jp.anthropic.claude-haiku-5-5`、思考は無効） |
| IaC | AWS CDK（TypeScript）。デプロイは [cdkd](https://cdkd.dev/) |

リージョンはアジアパシフィック（東京、`ap-northeast-1`）です。

### 主な決めごと

- **資料を先に探す。** システムプロンプトで、まず `Retrieve`、資料で足りないときだけ `WebSearch` を使うよう指示しています。1 回の質問で、ツールは合計 4 回まで、`WebSearch` は 2 回まで、モデルの呼び出しは 6 回までです（超えたら実行せず、回答をそこで打ち切ります）。Gateway が公開するツールも `Retrieve` と `WebSearch` だけに絞っています
- **出典はツールの戻り値から作る。** モデルが本文に書いた URL は出典にしません
- **アップロードはブラウザから S3 へ直接。** Web Function は置き場所（`docs/<ファイル名>`）と Content-Type と大きさ（50 MB まで）を固定した署名付き POST を払い出すだけです。同じ名前のファイルは上書きされます
- **取り込みは画面から始める。** アップロードのあとに画面が取り込みを始め、始めたジョブだけを追います。取り込みジョブは同時に 1 本までなので、実行中なら「取り込み中」と出ます。終わってから［取り込み］を押してください（［取り込み］はいつでも押せます）
- **会話の履歴は AgentCore Runtime のセッションの中だけ。** 直近 10 往復まで。15 分操作が無いか、2 時間たつと消えます（AgentCore Memory は使いません）
- **費用の歯止め。** Web Function は 100 リクエスト/秒（エンドポイントに指定できる最小値）、実行環境 2 つまで。回答は 2,048 トークンまで

## ディレクトリ

```
infra/      CDK アプリ（TypeScript）。1 スタック（PersonalRagChatbot）
web/        Web Function（Node.js 24 + Hono）。画面のビルド結果を同梱して配る
frontend/   チャット画面とアップロード画面（React + Vite）
agent/      AgentCore Runtime で動かすエージェント（Python 3.12 + Strands Agents、uv）
docs/       構成図（draw.io の原本と、書き出した PNG）
Makefile    setup / build / test / lint / synth / bootstrap / diff / deploy / destroy
```

## 必要なもの

- Node.js 24（`.node-version`）
- Python 3.12 と [uv](https://docs.astral.sh/uv/)
- [pre-commit](https://pre-commit.com/)（コミット時の lint）
- デプロイする場合: AWS の認証情報。cdkd は CloudFormation を使わず、**デプロイする人の権限で** 各リソースを直接作ります。CDK の bootstrap のロールは使いません

## 開発

```sh
make setup   # 依存のインストールと pre-commit の有効化
make test    # infra / web / frontend / agent のテスト
make lint    # pre-commit を全ファイルに
make synth   # ビルドして CloudFormation のテンプレートを合成（AWS には接続しない）
```

## デプロイ

### 1. 前提を確かめる

1. 東京リージョンで Claude Haiku 5.5 を使えるようにしておきます。AWS Marketplace 経由のモデルなので、Marketplace の権限を持つ人が、Bedrock のコンソールのプレイグラウンドで一度呼んでおくと有効になります
2. cdkd が Cloud Control API で作るリソースの型が、Cloud Control に対応しているかを確かめます。`ProvisioningType` が `FULLY_MUTABLE` か `IMMUTABLE` なら対応しています

   ```sh
   for t in AWS::Lambda::WebFunction AWS::Lambda::ResourcePolicy \
            AWS::BedrockAgentCore::Gateway AWS::BedrockAgentCore::GatewayTarget \
            AWS::Bedrock::KnowledgeBase AWS::Bedrock::DataSource; do
     aws cloudformation describe-type --type RESOURCE --type-name "$t" \
       --region ap-northeast-1 --query '[TypeName,ProvisioningType]' --output text
   done
   ```

3. 想定外の課金に気付けるよう、AWS Budgets でアラートを設定しておくことを勧めます

### 2. cdkd でデプロイする

```sh
make setup
make bootstrap   # アカウントに 1 回。cdkd の状態とアセットの置き場を作る
make diff        # 作るもの・変わるものを確かめる（IAM、置き換え、削除）
make deploy      # 出力の AppUrl が画面の URL
```

`make deploy` は `cd infra && AWS_REGION=ap-northeast-1 npx cdkd deploy PersonalRagChatbot` を実行します。

### 3. 動作を確かめる

1. `AppUrl` の `/upload` を開き、PDF と Markdown を 1 つずつアップロードする。取り込みが完了し、失敗が 0 件になる
2. `/` で、資料に書いてあることを聞く。回答の下に、資料のファイル名が出典として出る
3. 資料に無い、最近の出来事を聞く。Web の URL が出典として出る

### 後片付け

```sh
make destroy
```

`make destroy` の前に、手で消すものの名前を控えておきます（cdkd の状態から引けるのは、消す前だけです）。

```sh
cd infra && AWS_REGION=ap-northeast-1 npx cdkd state resources PersonalRagChatbot
```

`make destroy` のあとに、東京リージョン（`ap-northeast-1`）で次を手で消します。名前で前方一致させず、このアプリのものだけを選んでください。

- AgentCore Runtime が実行時に作るロググループ。名前は `/aws/bedrock-agentcore/runtimes/personal_rag_chatbot-` で始まります（Runtime の ID は、Runtime 名 `personal_rag_chatbot` に英数字が続く形）
- S3 の自動削除のカスタムリソースの Lambda が実行時に作るロググループ。`/aws/lambda/<関数名>` で、関数名は上で控えた一覧の `CustomS3AutoDeleteObjectsCustomResourceProviderHandler` の物理名です
- ほかに cdkd を使っていなければ、cdkd の状態とアセットの置き場

  ```sh
  cd infra && AWS_REGION=ap-northeast-1 npx cdkd bootstrap --destroy --include-state-bucket
  ```

### cdkd で通らないとき

同じ CDK アプリを CloudFormation でデプロイできます。cdkd で作ったものは CloudFormation のスタックに入っていないので、先に `make destroy` で消してから、次を実行してください。`<アカウント ID>` はデプロイ先のアカウントです。

```sh
cd infra && npx cdk bootstrap aws://<アカウント ID>/ap-northeast-1 && cd ..
make diff-cfn
make deploy-cfn
```

後片付けは `make destroy-cfn` です。

## 制限

- 資料の一覧は、S3 とナレッジベースのそれぞれで先頭 1,000 件までを読みます。それより多いと、一覧に出ないファイルや、取り込み済みでも「未取り込み」と表示されるファイルが出ます
- 1 つの会話は、AgentCore Runtime のセッションの中だけで続きます。15 分操作が無いか、2 時間たつと、次の質問は新しい会話として扱われます

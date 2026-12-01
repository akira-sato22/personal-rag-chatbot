# personal-rag-chatbot

自分用の RAG チャットボットです。はてなブログの記事からリンクする公開用リポジトリです。

画面は 2 つです。

- チャット画面（`/`）。質問すると、取り込んだ資料を優先して答え、必要なら Web 検索の結果も使う。回答の下に出典（資料のファイル名、Web の URL）を出す
- アップロード画面（`/upload`）。PDF と Markdown を置き、ナレッジベースへ取り込む

> **注意: 認証はありません。** CloudFront の URL を知っている人は誰でも、質問・アップロード・取り込みができ、置いた資料は誰の検索にも使われます。公開して問題ない資料だけを入れ、試し終わったら削除してください（下の「後片付け」）。URL が漏れると、第三者の利用分も課金されます。

## 構成

```mermaid
flowchart LR
  U[ブラウザ] -->|HTTPS| CF[CloudFront]
  CF -->|OAC SigV4| WF[Lambda Web Function<br/>Node.js 24 + Hono<br/>画面と API]
  U -->|署名付き POST| S3[(S3<br/>docs/)]
  WF -->|InvokeAgentRuntime SSE| RT[AgentCore Runtime<br/>Python + Strands Agents]
  WF -->|StartIngestionJob など| KB
  S3 -->|取り込み| KB[Managed Knowledge Base]
  RT -->|ConverseStream| BR[Bedrock<br/>Claude Haiku 5.5 jp.]
  RT -->|MCP SigV4| GW[AgentCore Gateway]
  GW -->|Retrieve| KB
  GW -->|WebSearch| WS[Web Search]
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

- **資料を先に探す。** システムプロンプトで、まず `Retrieve`、資料で足りないときだけ `WebSearch` を使うよう指示しています。1 回の質問で、ツールは合計 4 回まで、`WebSearch` は 2 回までです（超えた呼び出しは実行せず、モデルに上限だと返します）
- **出典はツールの戻り値から作る。** モデルが本文に書いた URL は出典にしません
- **アップロードはブラウザから S3 へ直接。** Web Function は置き場所（`docs/<ファイル名>`）と Content-Type と大きさ（50 MB まで）を固定した署名付き POST を払い出すだけです。同じ名前のファイルは上書きされます
- **取り込みは手動で始める。** アップロードのあとに画面が取り込みを始めます。取り込みジョブは同時に 1 本までなので、実行中なら「取り込み中」と出ます。終わってから［取り込み］を押してください
- **会話の履歴は AgentCore Runtime のセッションの中だけ。** 直近 10 往復まで。15 分操作が無いか、2 時間たつと消えます（AgentCore Memory は使いません）
- **費用の歯止め。** Web Function は 5 リクエスト/秒、実行環境 2 つまで。回答は 2,048 トークンまで

## ディレクトリ

```
infra/      CDK アプリ（TypeScript）。1 スタック（PersonalRagChatbot）
web/        Web Function（Node.js 24 + Hono）。画面のビルド結果を同梱して配る
frontend/   チャット画面とアップロード画面（React + Vite）
agent/      AgentCore Runtime で動かすエージェント（Python 3.12 + Strands Agents、uv）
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

`make destroy` のあとに、次を手で消します。

- AgentCore Runtime が実行時に作るロググループ（`/aws/bedrock-agentcore/runtimes/` で始まるもの）
- S3 の自動削除のカスタムリソースの Lambda が実行時に作るロググループ（`/aws/lambda/` 配下で、名前に `CustomS3AutoDeleteObjects` を含むもの）
- ほかに cdkd を使っていなければ、cdkd の状態とアセットの置き場（`cdkd bootstrap --destroy` と、`cdkd-state-<アカウント ID>` バケット）

### cdkd で通らないとき

同じ CDK アプリを CloudFormation でデプロイできます。cdkd で作ったものは CloudFormation のスタックに入っていないので、先に `make destroy` で消してから、`npx cdk bootstrap` と `make deploy-cfn` を実行してください。

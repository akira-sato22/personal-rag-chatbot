# 開発・デプロイのコマンド。手順は README.md。
# デプロイは cdkd（CloudFormation を使わず API で直接作る）。CloudFormation で入れるときは *-cfn を使う。

REGION ?= ap-northeast-1
STACK := PersonalRagChatbot
NODE_DIRS := infra web frontend
AGENT_DIR := agent

.PHONY: setup build build-frontend build-web build-agent test lint format synth \
	bootstrap diff deploy destroy diff-cfn deploy-cfn destroy-cfn clean

setup:
	for d in $(NODE_DIRS); do npm ci --prefix $$d; done
	cd $(AGENT_DIR) && uv sync --frozen
	pre-commit install

build: build-web build-agent

build-frontend:
	npm run build --prefix frontend

# 画面のビルド結果を Web Function のコードに同梱し、同じ Web Function から配る。
build-web: build-frontend
	npm run build --prefix web
	rm -rf web/dist/public && cp -R frontend/dist web/dist/public

# AgentCore Runtime の直接コード配置は Linux arm64 で動くため、依存はそのプラットフォーム向けに入れる。
build-agent:
	rm -rf $(AGENT_DIR)/dist
	cd $(AGENT_DIR) && uv export --frozen --no-dev --no-hashes --no-emit-project > dist-requirements.txt \
		&& uv pip install --quiet --python-platform aarch64-manylinux2014 --python-version 3.12 \
			--only-binary=:all: --target dist -r dist-requirements.txt \
		&& rm dist-requirements.txt \
		&& cp main.py dist/ && cp -R rag_agent dist/

test:
	for d in $(NODE_DIRS); do npm test --prefix $$d || exit 1; done
	cd $(AGENT_DIR) && uv run pytest -q

lint:
	pre-commit run --all-files

format:
	for d in $(NODE_DIRS); do (cd $$d && npx prettier --write .) || exit 1; done
	cd $(AGENT_DIR) && uv run ruff check --fix . && uv run ruff format .

# AWS に接続しない。合成したテンプレートは infra/cdk.out に出る。
synth: build
	cd infra && npx cdk synth --quiet

# ---- cdkd（既定）----
bootstrap:
	cd infra && AWS_REGION=$(REGION) npx cdkd bootstrap

diff: build
	cd infra && AWS_REGION=$(REGION) npx cdkd diff $(STACK)

deploy: build
	cd infra && AWS_REGION=$(REGION) npx cdkd deploy $(STACK)

destroy:
	cd infra && AWS_REGION=$(REGION) npx cdkd destroy $(STACK)

# ---- CloudFormation（比べるとき・cdkd で通らないとき。cdkd で作ったものは先に消す）----
diff-cfn: build
	cd infra && npx cdk diff $(STACK)

deploy-cfn: build
	cd infra && npx cdk deploy $(STACK)

destroy-cfn:
	cd infra && npx cdk destroy $(STACK)

clean:
	rm -rf infra/cdk.out web/dist frontend/dist $(AGENT_DIR)/dist

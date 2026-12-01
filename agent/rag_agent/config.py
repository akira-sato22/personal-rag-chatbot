from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

from mcp_proxy_for_aws.client import aws_iam_streamablehttp_client
from strands.models.bedrock import BedrockModel

MAX_TOKENS = 2048
HISTORY_TURNS = 10
MAX_PROMPT_CHARS = 4000
MAX_TOOL_CALLS = 4
MAX_WEB_SEARCHES = 2
# ツール 4 回と、最初の判断・最後の回答の分。超えたらモデル呼び出しを打ち切る。
MAX_MODEL_CALLS = MAX_TOOL_CALLS + 2

SYSTEM_PROMPT = """\
あなたは、利用者がアップロードした資料をもとに質問へ答えるアシスタントです。

- まず Retrieve ツールで資料を検索してください。
- 資料で答えられないとき、または最新の情報が必要なときだけ、WebSearch ツールを使ってください。
- 資料と Web の内容が食い違うときは、資料を優先し、食い違いがあることを書いてください。
- 資料にも Web にも根拠が無いことは、推測で断定せず、分からないと伝えてください。
- 出典の一覧は画面が別に表示するので、回答の本文に URL やファイルの一覧を並べなくてよいです。
- 日本語で、簡潔に答えてください。
"""


class ConfigError(RuntimeError):
    pass


@dataclass(frozen=True)
class AgentSettings:
    model_id: str
    region: str | None
    gateway_url: str


def load_settings(env: Mapping[str, str]) -> AgentSettings:
    def required(name: str) -> str:
        value = env.get(name, "").strip()
        if not value:
            raise ConfigError(f"{name} is required")
        return value

    return AgentSettings(
        model_id=required("MODEL_ID"),
        region=env.get("BEDROCK_REGION") or env.get("AWS_REGION") or None,
        gateway_url=required("GATEWAY_URL"),
    )


def build_model(settings: AgentSettings) -> BedrockModel:
    # Haiku 5.5 は既定で adaptive thinking が有効。思考ブロックは会話の先頭部分に結び付くため、
    # 履歴を切り詰めると 400 になりうる。
    return BedrockModel(
        model_id=settings.model_id,
        region_name=settings.region,
        max_tokens=MAX_TOKENS,
        additional_request_fields={"thinking": {"type": "disabled"}},
    )


def gateway_transport(
    settings: AgentSettings,
    factory: Callable[..., Any] = aws_iam_streamablehttp_client,
) -> Callable[[], Any]:
    """Runtime の実行ロールで SigV4 署名して Gateway の MCP につなぐ transport を返す。"""
    return lambda: factory(
        endpoint=settings.gateway_url,
        aws_service="bedrock-agentcore",
        aws_region=settings.region,
    )

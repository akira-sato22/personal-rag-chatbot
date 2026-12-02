"""Strands の Model を差し替えるテスト用のモデルとツール。Bedrock と Gateway には接続しない。"""

from __future__ import annotations

import asyncio
import copy
import json
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from typing import Any

from strands import tool
from strands.models.model import Model


@dataclass
class Reply:
    """モデルが返す文章。fail_after 番目のチャンクの前で例外にする。"""

    chunks: list[str]
    fail_after: int | None = None
    gate: asyncio.Event | None = None


@dataclass
class ToolCall:
    """モデルがツールを 1 つ呼ぶ応答。"""

    name: str
    input: dict[str, Any]
    tool_use_id: str = "tool-1"


@dataclass
class Call:
    messages: list[dict[str, Any]]
    system_prompt: str | None


class ModelFailure(RuntimeError):
    pass


@dataclass
class FakeModel(Model):
    replies: list[Reply | ToolCall] = field(default_factory=list)
    calls: list[Call] = field(default_factory=list)

    def update_config(self, **model_config: Any) -> None:
        return None

    def get_config(self) -> Any:
        return {}

    def structured_output(self, *args: Any, **kwargs: Any) -> Any:
        raise NotImplementedError

    async def stream(
        self, messages: Any, tool_specs: Any = None, system_prompt: str | None = None, **kwargs: Any
    ) -> AsyncIterator[dict[str, Any]]:
        self.calls.append(Call(messages=copy.deepcopy(messages), system_prompt=system_prompt))
        reply = self.replies.pop(0)
        yield {"messageStart": {"role": "assistant"}}
        if isinstance(reply, ToolCall):
            yield {
                "contentBlockStart": {
                    "start": {"toolUse": {"name": reply.name, "toolUseId": reply.tool_use_id}}
                }
            }
            yield {"contentBlockDelta": {"delta": {"toolUse": {"input": json.dumps(reply.input)}}}}
            yield {"contentBlockStop": {}}
            yield {"messageStop": {"stopReason": "tool_use"}}
            return
        yield {"contentBlockStart": {"start": {}}}
        for index, chunk in enumerate(reply.chunks):
            if reply.fail_after is not None and index == reply.fail_after:
                raise ModelFailure("upstream secret detail")
            yield {"contentBlockDelta": {"delta": {"text": chunk}}}
            if reply.gate is not None and index == 0:
                await reply.gate.wait()
        if reply.fail_after is not None and reply.fail_after >= len(reply.chunks):
            raise ModelFailure("upstream secret detail")
        yield {"contentBlockStop": {}}
        yield {"messageStop": {"stopReason": "end_turn"}}


def texts_in(call: Call) -> list[str]:
    return [
        block["text"]
        for message in call.messages
        for block in message.get("content", [])
        if "text" in block
    ]


def tool_results_in(call: Call) -> list[dict[str, Any]]:
    return [
        block["toolResult"]
        for message in call.messages
        for block in message.get("content", [])
        if "toolResult" in block
    ]


def retrieve_payload(*uris: str) -> str:
    return json.dumps(
        {
            "retrievalResults": [
                {
                    "content": {"type": "TEXT", "text": f"本文 {i}"},
                    "location": {"type": "S3", "s3Location": {"uri": uri}},
                    "score": 0.5,
                }
                for i, uri in enumerate(uris)
            ]
        },
        ensure_ascii=False,
    )


def web_payload(*items: dict[str, Any]) -> str:
    return json.dumps({"id": "search-1", "results": list(items)}, ensure_ascii=False)


@dataclass
class FakeGatewayTools:
    """Gateway の 2 つのツールを、同じ名前の Python のツールで置き換える。"""

    retrieve_text: str = field(default_factory=lambda: retrieve_payload())
    web_text: str = field(default_factory=lambda: web_payload())
    retrieve_calls: list[dict[str, Any]] = field(default_factory=list)
    web_calls: list[str] = field(default_factory=list)
    fail_retrieve: bool = False

    def tools(self) -> list[Any]:
        @tool(name="kb___Retrieve")
        def retrieve(retrievalQuery: dict) -> dict:  # noqa: N803 - Gateway のスキーマと同じ名前
            """資料を検索する。"""
            self.retrieve_calls.append(retrievalQuery)
            if self.fail_retrieve:
                raise RuntimeError("gateway secret detail")
            return {"status": "success", "content": [{"text": self.retrieve_text}]}

        @tool(name="web___WebSearch")
        def web_search(query: str) -> dict:
            """Web を検索する。"""
            self.web_calls.append(query)
            return {"status": "success", "content": [{"text": self.web_text}]}

        return [retrieve, web_search]

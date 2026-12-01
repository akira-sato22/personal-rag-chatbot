from __future__ import annotations

import asyncio
import contextlib
import copy
import logging
import time
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass
from typing import Any

from strands import Agent
from strands.agent.conversation_manager import SlidingWindowConversationManager
from strands.hooks import AfterToolCallEvent, BeforeToolCallEvent, HookRegistry
from strands.models.model import Model

from rag_agent.config import (
    HISTORY_TURNS,
    MAX_PROMPT_CHARS,
    MAX_TOOL_CALLS,
    MAX_WEB_SEARCHES,
    SYSTEM_PROMPT,
)
from rag_agent.sources import Source, ToolKind, extract_sources, tool_kind

logger = logging.getLogger(__name__)

Event = dict[str, Any]

STATUS_CODES = {ToolKind.DOCS: "searching_docs", ToolKind.WEB: "searching_web"}
BUDGET_MESSAGE = "このターンの検索回数の上限に達しました。ここまでの結果で回答してください。"


@dataclass(frozen=True)
class ChatRequest:
    prompt: str


def parse_request(payload: object) -> ChatRequest | None:
    if not isinstance(payload, dict) or payload.get("version") != 1:
        return None
    prompt = payload.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > MAX_PROMPT_CHARS:
        return None
    return ChatRequest(prompt=prompt)


class TurnTracker:
    """1 ターンのツール呼び出しを数えて上限を守らせ、戻り値から出典を集める。"""

    def __init__(self) -> None:
        self.reset()

    def reset(self) -> None:
        self.tool_calls = 0
        self.web_searches = 0
        self.sources: list[Source] = []

    def register_hooks(self, registry: HookRegistry, **kwargs: Any) -> None:
        registry.add_callback(BeforeToolCallEvent, self._before_tool_call)
        registry.add_callback(AfterToolCallEvent, self._after_tool_call)

    def _before_tool_call(self, event: BeforeToolCallEvent) -> None:
        is_web = tool_kind(event.tool_use["name"]) is ToolKind.WEB
        if self.tool_calls >= MAX_TOOL_CALLS or (is_web and self.web_searches >= MAX_WEB_SEARCHES):
            event.cancel_tool = BUDGET_MESSAGE
            return
        self.tool_calls += 1
        if is_web:
            self.web_searches += 1

    def _after_tool_call(self, event: AfterToolCallEvent) -> None:
        for source in extract_sources(tool_kind(event.tool_use["name"]), event.result):
            if source not in self.sources:
                self.sources.append(source)


class ChatSession:
    """1 つの AgentCore セッション（= 1 つの microVM）の会話を持つ。"""

    def __init__(self, model: Model, tools_factory: Callable[[], list[Any]]) -> None:
        self._model = model
        self._tools_factory = tools_factory
        self._agent: Agent | None = None
        self._tracker = TurnTracker()
        self._lock = asyncio.Lock()

    def _get_agent(self) -> Agent:
        # Agent の生成時に Gateway のツール一覧を読むため、届かなければここで失敗する。
        # 失敗したときは作らずにおき、次の質問でもう一度試す。
        if self._agent is None:
            self._agent = Agent(
                model=self._model,
                tools=self._tools_factory(),
                system_prompt=SYSTEM_PROMPT,
                conversation_manager=SlidingWindowConversationManager(
                    window_size=HISTORY_TURNS * 2
                ),
                hooks=[self._tracker],
                # 既定の PrintingCallbackHandler は回答本文を標準出力に書き、
                # CloudWatch Logs に残るため外す。
                callback_handler=None,
            )
        return self._agent

    async def handle(self, payload: object) -> AsyncIterator[Event]:
        parsed = parse_request(payload)
        if parsed is None:
            yield {"type": "error", "code": "invalid_request"}
            return
        if self._lock.locked():
            yield {"type": "error", "code": "busy"}
            return
        async with self._lock, contextlib.aclosing(self._run_turn(parsed)) as turn:
            async for event in turn:
                yield event

    async def _run_turn(self, request: ChatRequest) -> AsyncIterator[Event]:
        started = time.monotonic()
        try:
            agent = self._get_agent()
        # Strands はツールの読み込みの失敗を ValueError に包むので、型では絞れない。
        except Exception as error:
            logger.warning("tools unavailable error_type=%s", type(error).__name__)
            yield {"type": "error", "code": "tool_error"}
            return

        self._tracker.reset()
        snapshot = copy.deepcopy(agent.messages)
        announced: set[str] = set()
        completed = False
        output_chars = 0
        try:
            async with contextlib.aclosing(agent.stream_async(request.prompt)) as stream:
                async for event in stream:
                    status = _status_of(event, announced)
                    if status:
                        yield {"type": "status", "code": status}
                    text = event.get("data") if isinstance(event, dict) else None
                    if isinstance(text, str) and text:
                        output_chars += len(text)
                        yield {"type": "delta", "text": text}
            completed = True
        except Exception as error:
            logger.warning("turn failed error_type=%s", type(error).__name__)
            yield {"type": "error", "code": "model_error"}
        finally:
            if not completed:
                agent.messages = snapshot
        if completed:
            logger.info(
                "turn completed input_chars=%d output_chars=%d tool_calls=%d elapsed_ms=%d",
                len(request.prompt),
                output_chars,
                self._tracker.tool_calls,
                (time.monotonic() - started) * 1000,
            )
            if self._tracker.sources:
                yield {"type": "sources", "items": list(self._tracker.sources)}
            yield {"type": "done"}


def _status_of(event: Any, announced: set[str]) -> str | None:
    """モデルがツールの呼び出しを書き始めたら、ツールが動く前に 1 度だけ知らせる。"""
    tool_use = event.get("current_tool_use") if isinstance(event, dict) else None
    if not isinstance(tool_use, dict):
        return None
    tool_use_id, name = tool_use.get("toolUseId"), tool_use.get("name")
    if not isinstance(tool_use_id, str) or not isinstance(name, str) or tool_use_id in announced:
        return None
    announced.add(tool_use_id)
    return STATUS_CODES.get(tool_kind(name))

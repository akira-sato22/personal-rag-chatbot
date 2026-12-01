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
from strands.hooks import (
    AfterToolCallEvent,
    BeforeModelCallEvent,
    BeforeToolCallEvent,
    HookRegistry,
)
from strands.models.model import Model

from rag_agent.config import (
    HISTORY_TURNS,
    MAX_MODEL_CALLS,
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
UNAVAILABLE_TOOL_MESSAGE = "このツールは使えません。Retrieve か WebSearch を使ってください。"
TOOL_ERROR_MESSAGE = "ツールの呼び出しに失敗しました。ここまでの結果で回答してください。"
STOPPED_NOTICE = "\n\n（検索の上限に達したため、ここで回答を打ち切りました。）"
# Strands の窓はメッセージ数で数える。1 往復にツールの要求と結果が最大で入っても、
# 質問の数で切り詰める前に古い往復を落とさない大きさにする。
WINDOW_MESSAGES = HISTORY_TURNS * 2 * (MAX_MODEL_CALLS + 1)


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


def _is_question(message: dict[str, Any]) -> bool:
    """ツールの結果ではなく、利用者が書いた質問のメッセージか。"""
    content = message.get("content", [])
    return message.get("role") == "user" and any("text" in block for block in content)


def trim_to_latest_questions(messages: list[dict[str, Any]], turns: int) -> list[dict[str, Any]]:
    """直近 turns 個の質問から後ろだけを残す。ツールの要求と結果は、その往復と一緒に残る。"""
    starts = [i for i, message in enumerate(messages) if _is_question(message)]
    if len(starts) <= turns:
        return messages
    return messages[starts[-turns] :]


class TurnTracker:
    """1 ターンのツールとモデルの呼び出しを数えて上限を守らせ、戻り値から出典を集める。"""

    def __init__(self) -> None:
        self.reset()

    def reset(self) -> None:
        self.tool_calls = 0
        self.web_searches = 0
        self.model_calls = 0
        self.stopped = False
        self.sources: list[Source] = []

    def register_hooks(self, registry: HookRegistry, **kwargs: Any) -> None:
        registry.add_callback(BeforeModelCallEvent, self._before_model_call)
        registry.add_callback(BeforeToolCallEvent, self._before_tool_call)
        registry.add_callback(AfterToolCallEvent, self._after_tool_call)

    def _before_model_call(self, event: BeforeModelCallEvent) -> None:
        # ツールを止めても、モデルがツールを頼み続ける限りループは回るので、モデル側でも打ち切る。
        if self.model_calls >= MAX_MODEL_CALLS:
            event.cancel = BUDGET_MESSAGE
            self.stopped = True
            return
        self.model_calls += 1

    def _before_tool_call(self, event: BeforeToolCallEvent) -> None:
        kind = tool_kind(event.tool_use["name"])
        if kind is ToolKind.OTHER:
            event.cancel_tool = UNAVAILABLE_TOOL_MESSAGE
            return
        is_web = kind is ToolKind.WEB
        if self.tool_calls >= MAX_TOOL_CALLS or (is_web and self.web_searches >= MAX_WEB_SEARCHES):
            event.cancel_tool = BUDGET_MESSAGE
            return
        self.tool_calls += 1
        if is_web:
            self.web_searches += 1

    def _after_tool_call(self, event: AfterToolCallEvent) -> None:
        result = event.result
        is_error = isinstance(result, dict) and result.get("status") == "error"
        if event.cancel_message is None and is_error:
            # 例外の文面（Gateway の内部の情報を含みうる）をモデルに渡さない。
            event.result = {
                "toolUseId": result.get("toolUseId", event.tool_use["toolUseId"]),
                "status": "error",
                "content": [{"text": TOOL_ERROR_MESSAGE}],
            }
            return
        for source in extract_sources(tool_kind(event.tool_use["name"]), result):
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
                conversation_manager=SlidingWindowConversationManager(window_size=WINDOW_MESSAGES),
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
        await self._lock.acquire()
        # AgentCore SDK は、呼び出し側が切断しても、このジェネレーターを閉じないことがある。
        # ターンを別のタスクで走らせ、ロックはターンの終わりで外す。
        # 閉じられたときはターンを取り消す。
        queue: asyncio.Queue[Event | None] = asyncio.Queue()
        task = asyncio.create_task(self._produce(parsed, queue))
        try:
            while (event := await queue.get()) is not None:
                yield event
        finally:
            if not task.done():
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task

    async def _produce(self, request: ChatRequest, queue: asyncio.Queue[Event | None]) -> None:
        try:
            async with contextlib.aclosing(self._run_turn(request)) as turn:
                async for event in turn:
                    queue.put_nowait(event)
        finally:
            queue.put_nowait(None)
            self._lock.release()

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
        agent.messages = trim_to_latest_questions(agent.messages, HISTORY_TURNS)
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
                "turn completed input_chars=%d output_chars=%d tool_calls=%d model_calls=%d "
                "stopped=%s elapsed_ms=%d",
                len(request.prompt),
                output_chars,
                self._tracker.tool_calls,
                self._tracker.model_calls,
                self._tracker.stopped,
                (time.monotonic() - started) * 1000,
            )
            if self._tracker.stopped:
                yield {"type": "delta", "text": STOPPED_NOTICE}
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

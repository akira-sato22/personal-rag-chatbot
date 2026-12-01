"""Gateway のツールの戻り値から、画面に出す出典を取り出す。

出典はツールの戻り値だけから作り、モデルが書いた本文からは拾わない。
"""

from __future__ import annotations

import json
from enum import Enum
from typing import Any
from urllib.parse import unquote

Source = dict[str, str]


class ToolKind(Enum):
    DOCS = "docs"
    WEB = "web"
    OTHER = "other"


def tool_kind(tool_name: str) -> ToolKind:
    # Gateway はツール名を「<ターゲット名>___<ツール名>」にする。
    if tool_name.endswith("___Retrieve"):
        return ToolKind.DOCS
    if tool_name.endswith("___WebSearch"):
        return ToolKind.WEB
    return ToolKind.OTHER


def extract_sources(kind: ToolKind, result: Any) -> list[Source]:
    if kind is ToolKind.OTHER or not isinstance(result, dict) or result.get("status") != "success":
        return []
    sources: list[Source] = []
    for payload in _payloads(result.get("content")):
        if kind is ToolKind.DOCS:
            sources.extend(_doc_sources(payload))
        else:
            sources.extend(_web_sources(payload))
    return sources


def _payloads(content: Any) -> list[dict[str, Any]]:
    payloads: list[dict[str, Any]] = []
    for block in content if isinstance(content, list) else []:
        if not isinstance(block, dict):
            continue
        value = block.get("json")
        if value is None and isinstance(block.get("text"), str):
            try:
                value = json.loads(block["text"])
            except ValueError:
                continue
        if isinstance(value, dict):
            payloads.append(value)
    return payloads


def _doc_sources(payload: dict[str, Any]) -> list[Source]:
    sources: list[Source] = []
    results = payload.get("retrievalResults")
    for item in results if isinstance(results, list) else []:
        location = item.get("location") if isinstance(item, dict) else None
        s3 = location.get("s3Location") if isinstance(location, dict) else None
        uri = s3.get("uri") if isinstance(s3, dict) else None
        if not isinstance(uri, str) or not uri.startswith("s3://"):
            continue
        # バケット名と接頭辞は画面に出さない。
        name = unquote(uri.rsplit("/", 1)[-1])
        if name:
            sources.append({"kind": "doc", "name": name})
    return sources


def _web_sources(payload: dict[str, Any]) -> list[Source]:
    sources: list[Source] = []
    results = payload.get("results")
    for item in results if isinstance(results, list) else []:
        if not isinstance(item, dict):
            continue
        url = item.get("url")
        if not isinstance(url, str) or not url.startswith(("https://", "http://")):
            continue
        title = item.get("title")
        sources.append(
            {"kind": "web", "url": url, "title": title if isinstance(title, str) and title else url}
        )
    return sources

import json

from rag_agent.sources import ToolKind, extract_sources, tool_kind
from tests.fakes import retrieve_payload, web_payload


def text_result(text: str) -> dict:
    return {"toolUseId": "t", "status": "success", "content": [{"text": text}]}


def test_tool_kind_is_decided_by_gateway_tool_suffix():
    assert tool_kind("kb___Retrieve") is ToolKind.DOCS
    assert tool_kind("any-target___WebSearch") is ToolKind.WEB
    assert tool_kind("kb___AgenticRetrieveStream") is ToolKind.OTHER
    assert tool_kind("Retrieve") is ToolKind.OTHER


def test_doc_sources_are_file_names_without_bucket_or_prefix():
    result = text_result(
        retrieve_payload("s3://secret-bucket/docs/手順書.pdf", "s3://secret-bucket/docs/memo.md")
    )

    assert extract_sources(ToolKind.DOCS, result) == [
        {"kind": "doc", "name": "手順書.pdf"},
        {"kind": "doc", "name": "memo.md"},
    ]


def test_doc_source_names_are_percent_decoded():
    result = text_result(retrieve_payload("s3://b/docs/%E6%89%8B%E9%A0%86%20v2.pdf"))

    assert extract_sources(ToolKind.DOCS, result) == [{"kind": "doc", "name": "手順 v2.pdf"}]


def test_web_sources_keep_http_urls_with_title_and_drop_others():
    result = text_result(
        web_payload(
            {"title": "記事", "url": "https://example.com/a", "text": "x"},
            {"title": None, "url": None, "text": "知識グラフの事実"},
            {"title": "危険", "url": "javascript:alert(1)", "text": "x"},
            {"title": None, "url": "http://example.org/b", "text": "x"},
        )
    )

    assert extract_sources(ToolKind.WEB, result) == [
        {"kind": "web", "url": "https://example.com/a", "title": "記事"},
        {"kind": "web", "url": "http://example.org/b", "title": "http://example.org/b"},
    ]


def test_json_content_blocks_are_read_as_well_as_text():
    result = {
        "toolUseId": "t",
        "status": "success",
        "content": [{"json": json.loads(retrieve_payload("s3://b/docs/a.pdf"))}],
    }

    assert extract_sources(ToolKind.DOCS, result) == [{"kind": "doc", "name": "a.pdf"}]


def test_broken_or_error_results_yield_no_sources():
    assert extract_sources(ToolKind.DOCS, text_result("not json")) == []
    assert extract_sources(ToolKind.WEB, text_result('{"results": "x"}')) == []
    error = {
        "toolUseId": "t",
        "status": "error",
        "content": [{"text": retrieve_payload("s3://b/a")}],
    }
    assert extract_sources(ToolKind.DOCS, error) == []
    assert extract_sources(ToolKind.OTHER, text_result(retrieve_payload("s3://b/a"))) == []

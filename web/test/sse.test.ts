import { describe, expect, it } from "vitest";
import { SseDecoder } from "../src/sse";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("SseDecoder", () => {
  it("空行で区切った data: を取り出し、コメント行は捨てる", () => {
    const decoder = new SseDecoder();
    expect(decoder.push(bytes(': ping\n\ndata: {"a":1}\n\ndata: {"b"'))).toEqual(['{"a":1}']);
    expect(decoder.push(bytes(":2}\n\n"))).toEqual(['{"b":2}']);
  });

  it("CRLF も区切りとして扱う", () => {
    expect(new SseDecoder().push(bytes('data: {"a":1}\r\n\r\n'))).toEqual(['{"a":1}']);
  });

  it("CRLF の \\r と \\n が別のチャンクに分かれても、1 つのイベントとして取り出す", () => {
    const decoder = new SseDecoder();
    expect(decoder.push(bytes('data: {"a":1}\r\n\r'))).toEqual([]);
    expect(decoder.push(bytes("\n"))).toEqual(['{"a":1}']);
  });

  it("終端に空行が無い最後のフレームも end で返す", () => {
    const decoder = new SseDecoder();
    decoder.push(bytes('data: {"a":1}'));
    expect(decoder.end()).toEqual(['{"a":1}']);
  });

  it("data: の無いフレームは中身をそのまま返し、呼び出し側で壊れたフレームとして扱う", () => {
    expect(new SseDecoder().push(bytes("oops\n\n"))).toEqual(["oops"]);
  });
});

import { describe, expect, it } from "vitest";
import { readEvents } from "../src/sse";

const encoder = new TextEncoder();

function bodyOf(...chunks: string[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

async function collect(body: ReadableStream<Uint8Array>) {
  const events = [];
  for await (const event of readEvents(body)) events.push(event);
  return events;
}

describe("readEvents", () => {
  it("event と data の組を取り出し、コメント行は捨てる", async () => {
    expect(await collect(bodyOf(': ping\n\nevent: delta\ndata: {"text":"a"}\n\n'))).toEqual([
      { event: "delta", data: { text: "a" } },
    ]);
  });

  it("CRLF の \\r と \\n が別のチャンクに分かれても、1 つのイベントとして取り出す", async () => {
    expect(await collect(bodyOf("event: done\r\ndata: {}\r\n\r", "\n"))).toEqual([
      { event: "done", data: {} },
    ]);
  });
});

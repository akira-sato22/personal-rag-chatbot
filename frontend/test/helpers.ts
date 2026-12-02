import { vi } from "vitest";

const encoder = new TextEncoder();

export function frame(event: string, data: unknown) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function sseResponse(...frames: string[]) {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const f of frames) controller.enqueue(encoder.encode(f));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

/** push で 1 フレームずつ流し、close で閉じる応答。 */
export function controlledResponse() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(
    new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
  return {
    response,
    push: (f: string) => controller.enqueue(encoder.encode(f)),
    close: () => controller.close(),
  };
}

export const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export interface FetchCall {
  url: string;
  init: RequestInit | undefined;
}

/** 呼ばれた順に応答を返す fetch。呼び出しを記録する。 */
export function stubFetch(
  handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>,
) {
  const calls: FetchCall[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    return handler(url, init);
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

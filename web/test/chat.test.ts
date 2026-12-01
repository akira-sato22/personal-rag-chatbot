import { describe, expect, it, vi } from "vitest";
import { LIMITS } from "../src/limits";
import {
  StubInvoker,
  chunksOf,
  frame,
  heldStream,
  makeApp,
  namedError,
  postJson,
  readClientEvents,
} from "./helpers";

const CONVERSATION = "7f1c2b9e-0d4a-4c1e-9f3b-2a6d8e5c4b10";
const ok =
  (...events: unknown[]) =>
  () =>
    chunksOf(...events.map(frame));

describe("POST /api/chat の入力", () => {
  it.each([
    ["text/plain", 415],
    ["", 415],
  ])("Content-Type %j は %i", async (contentType, status) => {
    const { app, deps } = makeApp();
    const res = await app.request(
      new Request("http://localhost/api/chat", {
        method: "POST",
        headers: contentType ? { "content-type": contentType } : {},
        body: JSON.stringify({ message: "q" }),
      }),
    );
    expect(res.status).toBe(status);
    expect((deps.invoker as StubInvoker).calls).toHaveLength(0);
  });

  it("16 KiB を超える本文は JSON として読む前に 413", async () => {
    const { app } = makeApp();
    const res = await app.request(postJson("/api/chat", "x".repeat(LIMITS.maxBodyBytes + 1)));
    expect(res.status).toBe(413);
  });

  it.each([
    ["JSON でない", "{"],
    ["message が無い", {}],
    ["message が空白だけ", { message: "   " }],
    ["message が 4,001 文字", { message: "あ".repeat(4001) }],
    ["conversationId が UUID でない", { message: "q", conversationId: "abc" }],
  ])("%s は 400 で、エージェントを呼ばない", async (_, body) => {
    const { app, deps } = makeApp();
    const res = await app.request(postJson("/api/chat", body));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "invalid_request" } });
    expect((deps.invoker as StubInvoker).calls).toHaveLength(0);
  });

  it("4,000 文字ちょうどは通り、余分なフィールドはエージェントに渡らない", async () => {
    const invoker = new StubInvoker(ok({ type: "delta", text: "a" }, { type: "done" }));
    const { app } = makeApp({ invoker });
    const res = await app.request(
      postJson("/api/chat", { message: "あ".repeat(4000), systemPrompt: "x", model: "y" }),
    );
    expect(res.status).toBe(200);
    expect(invoker.calls[0]?.payload).toEqual({ version: 1, prompt: "あ".repeat(4000) });
  });
});

describe("POST /api/chat のセッション", () => {
  it("会話 ID が無ければ作って session で返し、Runtime のセッション ID は prc- + 会話 ID", async () => {
    const invoker = new StubInvoker(ok({ type: "delta", text: "a" }, { type: "done" }));
    const { app } = makeApp({ invoker });
    const events = await readClientEvents(
      await app.request(postJson("/api/chat", { message: "q" })),
    );

    const session = events[0];
    expect(session?.event).toBe("session");
    const { conversationId } = session?.data as { conversationId: string };
    expect(conversationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(invoker.calls[0]?.runtimeSessionId).toBe(`prc-${conversationId}`);
    expect(invoker.calls[0]?.runtimeSessionId.length).toBeGreaterThanOrEqual(33);
  });

  it("会話 ID を渡せば同じ Runtime セッションを使う（大文字は小文字にそろえる）", async () => {
    const invoker = new StubInvoker(ok({ type: "done" }));
    const { app } = makeApp({ invoker });
    await app.request(
      postJson("/api/chat", { message: "q", conversationId: CONVERSATION.toUpperCase() }),
    );
    expect(invoker.calls[0]?.runtimeSessionId).toBe(`prc-${CONVERSATION}`);
  });
});

describe("POST /api/chat の中継", () => {
  it("status・delta・sources・done を順に返す", async () => {
    const sources = [
      { kind: "doc", name: "手順書.pdf" },
      { kind: "web", url: "https://example.com/a", title: "記事" },
    ];
    const invoker = new StubInvoker(
      ok(
        { type: "status", code: "searching_docs" },
        { type: "delta", text: "資料" },
        { type: "delta", text: "によると" },
        { type: "sources", items: sources },
        { type: "done" },
      ),
    );
    const { app } = makeApp({ invoker });
    const res = await app.request(postJson("/api/chat", { message: "q" }));

    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const events = (await readClientEvents(res)).slice(1);
    expect(events).toEqual([
      { event: "status", data: { code: "searching_docs" } },
      { event: "delta", data: { text: "資料" } },
      { event: "delta", data: { text: "によると" } },
      { event: "sources", data: { items: sources } },
      { event: "done", data: {} },
    ]);
  });

  it("sources の中の形の崩れた項目と http(s) 以外の URL を落とす", async () => {
    const invoker = new StubInvoker(
      ok(
        { type: "delta", text: "a" },
        {
          type: "sources",
          items: [
            { kind: "web", url: "javascript:alert(1)", title: "x" },
            { kind: "doc" },
            "bad",
            { kind: "doc", name: "ok.md" },
          ],
        },
        { type: "done" },
      ),
    );
    const { app } = makeApp({ invoker });
    const events = await readClientEvents(
      await app.request(postJson("/api/chat", { message: "q" })),
    );
    expect(events.find((e) => e.event === "sources")?.data).toEqual({
      items: [{ kind: "doc", name: "ok.md" }],
    });
  });

  it("UTF-8 の文字がチャンクの境界で割れても壊さない", async () => {
    const bytes = new TextEncoder().encode(frame({ type: "delta", text: "日本語" }));
    const invoker = new StubInvoker(() =>
      (async function* () {
        yield bytes.slice(0, 15);
        yield bytes.slice(15);
        yield new TextEncoder().encode(frame({ type: "done" }));
      })(),
    );
    const { app } = makeApp({ invoker });
    const events = await readClientEvents(
      await app.request(postJson("/api/chat", { message: "q" })),
    );
    expect(events[1]).toEqual({ event: "delta", data: { text: "日本語" } });
  });
});

describe("POST /api/chat のエラー（応答の開始前）", () => {
  it.each([
    ["エージェントの error", [{ type: "error", code: "model_error" }], 502, "upstream_error"],
    ["フレームワークのエラー", [{ error: "secret", error_type: "X" }], 502, "upstream_error"],
    ["何も来ない", [], 502, "upstream_error"],
    ["最初が done", [{ type: "done" }], 502, "upstream_error"],
    ["busy", [{ type: "error", code: "busy" }], 409, "busy"],
    ["tool_error", [{ type: "error", code: "tool_error" }], 502, "upstream_error"],
  ])("%s → %i", async (_, events, status, code) => {
    const invoker = new StubInvoker(ok(...events));
    const { app } = makeApp({ invoker });
    const res = await app.request(postJson("/api/chat", { message: "q" }));
    expect(res.status).toBe(status);
    const body = await res.json();
    expect(body).toMatchObject({ error: { code } });
    expect(JSON.stringify(body)).not.toContain("secret");
  });

  it("壊れたフレームは 502", async () => {
    const invoker = new StubInvoker(() => chunksOf("data: {broken\n\n"));
    const { app } = makeApp({ invoker });
    expect((await app.request(postJson("/api/chat", { message: "q" }))).status).toBe(502);
  });

  it("RetryableConflictException は 3 回まで再試行し、それでも失敗なら 503", async () => {
    const invoker = new StubInvoker(() => {
      throw namedError("RetryableConflictException");
    });
    const { app } = makeApp({ invoker });
    const res = await app.request(postJson("/api/chat", { message: "q" }));
    expect(res.status).toBe(503);
    expect(invoker.calls).toHaveLength(LIMITS.conflictAttempts);
  });

  it("RetryableConflictException のあと成功すれば 200", async () => {
    const invoker = new StubInvoker((_, call) => {
      if (call === 1) throw namedError("RetryableConflictException");
      return chunksOf(frame({ type: "delta", text: "a" }), frame({ type: "done" }));
    });
    const { app } = makeApp({ invoker });
    expect((await app.request(postJson("/api/chat", { message: "q" }))).status).toBe(200);
  });

  it("そのほかの例外は 502 で、文面を返さない", async () => {
    const invoker = new StubInvoker(() => {
      throw namedError("AccessDeniedException");
    });
    const { app } = makeApp({ invoker });
    const res = await app.request(postJson("/api/chat", { message: "q" }));
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("secret");
  });

  it("最初のイベントが 45 秒来なければ 504 で、上流を中断する", async () => {
    vi.useFakeTimers();
    try {
      const held = heldStream();
      let signal: AbortSignal | undefined;
      const invoker = new StubInvoker((args) => {
        signal = args.signal;
        return held.stream;
      });
      const { app } = makeApp({ invoker });
      const pending = app.request(postJson("/api/chat", { message: "q" }));
      await vi.advanceTimersByTimeAsync(LIMITS.firstEventTimeoutMs);
      const res = await pending;
      expect(res.status).toBe(504);
      expect(signal?.aborted).toBe(true);
      held.release();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("POST /api/chat のエラー（応答の開始後）", () => {
  it.each([
    [
      "error",
      [
        { type: "delta", text: "a" },
        { type: "error", code: "model_error" },
      ],
      "model_error",
    ],
    ["done の前に切れた", [{ type: "delta", text: "a" }], "incomplete"],
    ["壊れたフレーム", [{ type: "delta", text: "a" }, { nope: 1 }], "upstream_error"],
  ])("%s は event: error で閉じる", async (_, events, code) => {
    const { app } = makeApp({ invoker: new StubInvoker(ok(...events)) });
    const received = await readClientEvents(
      await app.request(postJson("/api/chat", { message: "q" })),
    );
    expect(received.at(-1)).toMatchObject({ event: "error", data: { code } });
    expect(received.some((e) => e.event === "done")).toBe(false);
  });

  it("15 秒データが無ければ : ping を送る", async () => {
    vi.useFakeTimers();
    try {
      const held = heldStream(frame({ type: "delta", text: "a" }));
      const { app } = makeApp({ invoker: new StubInvoker(() => held.stream) });
      const res = await app.request(postJson("/api/chat", { message: "q" }));
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      const before =
        decoder.decode((await reader.read()).value) + decoder.decode((await reader.read()).value);
      expect(before).toContain("event: delta");
      await vi.advanceTimersByTimeAsync(LIMITS.keepaliveMs);
      expect(decoder.decode((await reader.read()).value)).toBe(": ping\n\n");
      await reader.cancel();
      held.release();
    } finally {
      vi.useRealTimers();
    }
  });

  it("最初のイベントを待っている間に利用者が切断したら、上流を中断する", async () => {
    const held = heldStream();
    let signal: AbortSignal | undefined;
    const invoker = new StubInvoker((args) => {
      signal = args.signal;
      return held.stream;
    });
    const { app } = makeApp({ invoker });
    const client = new AbortController();
    const request = new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "q" }),
      signal: client.signal,
    });
    const pending = app.request(request);
    await new Promise((resolve) => setTimeout(resolve, 10));
    client.abort();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(signal?.aborted).toBe(true);
    held.release();
    await Promise.resolve(pending).catch(() => undefined);
  });

  it("利用者が切断したら上流を中断する", async () => {
    const held = heldStream(frame({ type: "delta", text: "a" }));
    let signal: AbortSignal | undefined;
    const invoker = new StubInvoker((args) => {
      signal = args.signal;
      return held.stream;
    });
    const { app } = makeApp({ invoker });
    const res = await app.request(postJson("/api/chat", { message: "q" }));
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(signal?.aborted).toBe(true);
    held.release();
  });
});

describe("POST /api/chat のログ", () => {
  it("質問・回答の本文と上流の例外メッセージを出さない", async () => {
    const secretQuestion = "社外秘の質問";
    const cases = [
      new StubInvoker(ok({ type: "delta", text: "社外秘の回答" }, { type: "done" })),
      new StubInvoker(() => {
        throw namedError("AccessDeniedException", "secret upstream message");
      }),
    ];
    for (const invoker of cases) {
      const { app, logs } = makeApp({ invoker });
      const res = await app.request(postJson("/api/chat", { message: secretQuestion }));
      await res.text();
      const dumped = JSON.stringify(logs);
      expect(dumped).not.toContain("社外秘");
      expect(dumped).not.toContain("secret upstream message");
      expect(logs.length).toBeGreaterThan(0);
    }
  });
});

import { randomUUID } from "node:crypto";
import type { Context } from "hono";
import { LIMITS } from "./limits";
import type { Logger, LogRecord } from "./log";
import { runtimeEvents, type RuntimeEvent, type RuntimeInvoker } from "./runtime";
import { fail } from "./errors";

export interface ChatDeps {
  invoker: RuntimeInvoker;
  log: Logger;
  sleep: (ms: number) => Promise<void>;
}

interface ChatInput {
  message: string;
  conversationId: string | undefined;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const STREAM_MESSAGES = {
  model_error: "回答の途中でエラーが発生しました。",
  upstream_error: "回答を作成できませんでした。時間をおいて再度お試しください。",
  incomplete: "回答が途中で途切れました。",
} as const;

class FirstEventTimeout extends Error {}

export function parseChatInput(value: unknown): ChatInput | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { message, conversationId } = value as Record<string, unknown>;
  if (typeof message !== "string") return null;
  const trimmed = message.trim();
  if (trimmed.length < 1 || trimmed.length > LIMITS.maxMessageChars) return null;
  if (
    conversationId !== undefined &&
    (typeof conversationId !== "string" || !UUID.test(conversationId))
  ) {
    return null;
  }
  return { message: trimmed, conversationId: conversationId?.toLowerCase() };
}

/** 認証が無いので、会話 ID をそのまま Runtime のセッションに使う（33 文字以上という制約を満たす）。 */
export const runtimeSessionIdFor = (conversationId: string) => `prc-${conversationId}`;

export function chatHandler({ invoker, log, sleep }: ChatDeps) {
  return async (c: Context) => {
    const requestId = randomUUID();
    const started = Date.now();
    const finish = (status: number, extra: Partial<LogRecord> = {}) =>
      log({
        level: status >= 500 ? "error" : status >= 400 ? "warn" : "info",
        msg: status < 400 ? "chat completed" : "chat rejected",
        route: "chat",
        requestId,
        status,
        durationMs: Date.now() - started,
        ...extra,
      });

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      finish(400, { errorType: "invalid_json" });
      return fail(c, 400, "invalid_request");
    }
    const input = parseChatInput(body);
    if (!input) {
      finish(400, { errorType: "invalid_request" });
      return fail(c, 400, "invalid_request");
    }

    const conversationId = input.conversationId ?? randomUUID();
    const runtimeSessionId = runtimeSessionIdFor(conversationId);
    const session = conversationId.slice(0, 8);
    const inputChars = input.message.length;
    const upstream = new AbortController();
    // 最初のイベントを待っている間（まだ応答のストリームが無い間）の切断も、上流に伝える。
    const client = c.req.raw.signal;
    if (client.aborted) upstream.abort();
    else client.addEventListener("abort", () => upstream.abort(), { once: true });
    const payload = { version: 1 as const, prompt: input.message };

    let events: AsyncIterator<RuntimeEvent>;
    let first: IteratorResult<RuntimeEvent>;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new FirstEventTimeout()), LIMITS.firstEventTimeoutMs);
    });
    deadline.catch(() => {});
    let attempts = 0;
    try {
      const opened = (async () => {
        for (;;) {
          attempts += 1;
          try {
            return await invoker.invoke({ runtimeSessionId, payload, signal: upstream.signal });
          } catch (error) {
            const retryable = error instanceof Error && error.name === "RetryableConflictException";
            if (!retryable || attempts >= LIMITS.conflictAttempts || upstream.signal.aborted) {
              throw error;
            }
            await sleep(LIMITS.conflictBackoffMs * 2 ** (attempts - 1));
          }
        }
      })();
      const chunks = await Promise.race([opened, deadline]);
      events = runtimeEvents(chunks)[Symbol.asyncIterator]();
      first = await Promise.race([events.next(), deadline]);
    } catch (error) {
      upstream.abort();
      const errorType = error instanceof Error ? error.name : "unknown";
      if (error instanceof FirstEventTimeout) {
        finish(504, { session, inputChars, errorType: "first_event_timeout", attempts });
        return fail(c, 504, "upstream_timeout");
      }
      if (errorType === "RetryableConflictException") {
        finish(503, { session, inputChars, errorType, attempts });
        return fail(c, 503, "upstream_unavailable");
      }
      finish(502, { session, inputChars, errorType, attempts });
      return fail(c, 502, "upstream_error");
    } finally {
      clearTimeout(timer);
    }

    // 最初のイベントを読んでからヘッダーを返すので、ここまでの失敗はステータスで返せる。
    const head = first.done ? undefined : first.value;
    if (
      !head ||
      head.kind === "done" ||
      head.kind === "framework_error" ||
      head.kind === "malformed"
    ) {
      upstream.abort();
      finish(502, { session, inputChars, errorType: head ? head.kind : "empty_stream", attempts });
      return fail(c, 502, "upstream_error");
    }
    if (head.kind === "error") {
      upstream.abort();
      if (head.code === "busy") {
        finish(409, { session, inputChars, errorType: "busy", attempts });
        return fail(c, 409, "busy");
      }
      finish(502, { session, inputChars, errorType: `agent_${head.code}`, attempts });
      return fail(c, 502, "upstream_error");
    }

    const encoder = new TextEncoder();
    let keepalive: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    let outputChars = 0;

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const write = (text: string) => {
          if (closed) return;
          controller.enqueue(encoder.encode(text));
          clearTimeout(keepalive);
          keepalive = setTimeout(() => write(": ping\n\n"), LIMITS.keepaliveMs);
        };
        const send = (event: string, data: unknown) =>
          write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        const sendError = (code: keyof typeof STREAM_MESSAGES) =>
          send("error", { code, message: STREAM_MESSAGES[code] });
        const close = () => {
          if (closed) return;
          closed = true;
          clearTimeout(keepalive);
          controller.close();
        };
        const forward = (event: RuntimeEvent): "continue" | "done" | "error" => {
          switch (event.kind) {
            case "status":
              send("status", { code: event.code });
              return "continue";
            case "delta":
              outputChars += event.text.length;
              send("delta", { text: event.text });
              return "continue";
            case "sources":
              send("sources", { items: event.items });
              return "continue";
            case "done":
              send("done", {});
              return "done";
            case "error":
              sendError(event.code === "model_error" ? "model_error" : "upstream_error");
              return "error";
            default:
              sendError("upstream_error");
              return "error";
          }
        };

        void (async () => {
          send("session", { conversationId });
          let outcome = forward(head);
          try {
            while (outcome === "continue") {
              const next = await events.next();
              if (next.done) {
                sendError("incomplete");
                outcome = "error";
                break;
              }
              outcome = forward(next.value);
            }
          } catch (error) {
            outcome = "error";
            if (!closed) {
              sendError("upstream_error");
              log({
                level: "error",
                msg: "chat stream failed",
                route: "chat",
                requestId,
                session,
                errorType: error instanceof Error ? error.name : "unknown",
              });
            }
          }
          const disconnected = closed;
          upstream.abort();
          close();
          log({
            level: outcome === "done" ? "info" : "warn",
            msg: outcome === "done" ? "chat completed" : "chat stream ended",
            route: "chat",
            requestId,
            session,
            status: 200,
            durationMs: Date.now() - started,
            inputChars,
            outputChars,
            attempts,
            ...(outcome === "done"
              ? {}
              : { errorType: disconnected ? "client_disconnected" : "stream_error" }),
          });
        })();
      },
      cancel: () => {
        closed = true;
        clearTimeout(keepalive);
        upstream.abort();
        void events.return?.();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-store",
        "x-accel-buffering": "no",
      },
    });
  };
}

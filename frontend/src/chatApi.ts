import { readEvents } from "./sse";

export interface ChatRequest {
  message: string;
  conversationId?: string;
}

export type Source = { kind: "doc"; name: string } | { kind: "web"; url: string; title: string };

export type ChatEvent =
  | { type: "session"; conversationId: string }
  | { type: "status"; code: string }
  | { type: "delta"; text: string }
  | { type: "sources"; items: Source[] };

export class ApiError extends Error {}

export const FALLBACK = "処理できませんでした。時間をおいて再度お試しください。";
const INCOMPLETE = "回答が途中で途切れました。";

/** 回答が done で終われば正常に戻り、それ以外は ApiError を投げる。 */
export async function streamChat(
  request: ChatRequest,
  onEvent: (event: ChatEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
    signal,
  });
  if (!res.ok || !res.body) {
    throw new ApiError(await errorMessageOf(res));
  }
  for await (const { event, data } of readEvents(res.body)) {
    const value = (data ?? {}) as Record<string, unknown>;
    switch (event) {
      case "session":
        if (typeof value.conversationId === "string") {
          onEvent({ type: "session", conversationId: value.conversationId });
        }
        break;
      case "status":
        if (typeof value.code === "string") onEvent({ type: "status", code: value.code });
        break;
      case "delta":
        if (typeof value.text === "string") onEvent({ type: "delta", text: value.text });
        break;
      case "sources":
        if (Array.isArray(value.items)) {
          onEvent({ type: "sources", items: value.items as Source[] });
        }
        break;
      case "done":
        return;
      case "error":
        throw new ApiError(typeof value.message === "string" ? value.message : FALLBACK);
    }
  }
  throw new ApiError(INCOMPLETE);
}

export async function errorMessageOf(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: { message?: unknown } };
    return typeof body.error?.message === "string" ? body.error.message : FALLBACK;
  } catch {
    return FALLBACK;
  }
}

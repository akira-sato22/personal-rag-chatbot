import {
  BedrockAgentCoreClient,
  InvokeAgentRuntimeCommand,
} from "@aws-sdk/client-bedrock-agentcore";
import { SseDecoder } from "./sse";

export interface InvokeArgs {
  runtimeSessionId: string;
  payload: { version: 1; prompt: string };
  signal: AbortSignal;
}

export interface RuntimeInvoker {
  invoke(args: InvokeArgs): Promise<AsyncIterable<Uint8Array>>;
}

export type Source = { kind: "doc"; name: string } | { kind: "web"; url: string; title: string };

export type RuntimeEvent =
  | { kind: "status"; code: string }
  | { kind: "delta"; text: string }
  | { kind: "sources"; items: Source[] }
  | { kind: "done" }
  | { kind: "error"; code: string }
  | { kind: "framework_error" }
  | { kind: "malformed" };

export function parseRuntimeEvent(data: string): RuntimeEvent {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return { kind: "malformed" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { kind: "malformed" };
  }
  const event = value as Record<string, unknown>;
  if ("error_type" in event || ("error" in event && !("type" in event))) {
    return { kind: "framework_error" };
  }
  switch (event.type) {
    case "status":
      return typeof event.code === "string"
        ? { kind: "status", code: event.code }
        : { kind: "malformed" };
    case "delta":
      return typeof event.text === "string"
        ? { kind: "delta", text: event.text }
        : { kind: "malformed" };
    case "sources":
      return Array.isArray(event.items)
        ? { kind: "sources", items: event.items.flatMap(toSource) }
        : { kind: "malformed" };
    case "done":
      return { kind: "done" };
    case "error":
      return { kind: "error", code: typeof event.code === "string" ? event.code : "unknown" };
    default:
      return { kind: "malformed" };
  }
}

/** エージェントの側でも絞っているが、画面に出す前にもう一度形と URL の種類を確かめる。 */
function toSource(item: unknown): Source[] {
  if (typeof item !== "object" || item === null) return [];
  const { kind, name, url, title } = item as Record<string, unknown>;
  if (kind === "doc" && typeof name === "string" && name) return [{ kind, name }];
  if (
    kind === "web" &&
    typeof url === "string" &&
    /^https?:\/\//.test(url) &&
    typeof title === "string"
  ) {
    return [{ kind, url, title }];
  }
  return [];
}

export async function* runtimeEvents(
  chunks: AsyncIterable<Uint8Array>,
): AsyncGenerator<RuntimeEvent> {
  const decoder = new SseDecoder();
  for await (const chunk of chunks) {
    for (const data of decoder.push(chunk)) yield parseRuntimeEvent(data);
  }
  for (const data of decoder.end()) yield parseRuntimeEvent(data);
}

export class AgentCoreInvoker implements RuntimeInvoker {
  constructor(
    private readonly client: BedrockAgentCoreClient,
    private readonly agentRuntimeArn: string,
  ) {}

  async invoke({
    runtimeSessionId,
    payload,
    signal,
  }: InvokeArgs): Promise<AsyncIterable<Uint8Array>> {
    const output = await this.client.send(
      new InvokeAgentRuntimeCommand({
        agentRuntimeArn: this.agentRuntimeArn,
        qualifier: "DEFAULT",
        runtimeSessionId,
        contentType: "application/json",
        accept: "text/event-stream",
        payload: new TextEncoder().encode(JSON.stringify(payload)),
      }),
      { abortSignal: signal },
    );
    const body = output.response;
    if (!body) return (async function* () {})();
    return body as unknown as AsyncIterable<Uint8Array>;
  }
}

import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, type AppDeps } from "../src/app";
import { FileAssets } from "../src/assets";
import type { IngestionJob, KnowledgeBase } from "../src/knowledge";
import type { LogRecord } from "../src/log";
import type { InvokeArgs, RuntimeInvoker } from "../src/runtime";
import type { DocumentStorage, PresignArgs, StoredObject } from "../src/storage";

const encoder = new TextEncoder();

/** Runtime が返す `data:` 付きの SSE の 1 フレーム。 */
export const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;

export function chunksOf(...parts: string[]): AsyncIterable<Uint8Array> {
  return (async function* () {
    for (const part of parts) yield encoder.encode(part);
  })();
}

/** 最初の数フレームを返したあと、release() まで止まるストリーム。 */
export function heldStream(...parts: string[]) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let closed = false;
  const stream = (async function* () {
    try {
      for (const part of parts) yield encoder.encode(part);
      await gate;
    } finally {
      closed = true;
    }
  })();
  return { stream, release, isClosed: () => closed };
}

export class StubInvoker implements RuntimeInvoker {
  calls: InvokeArgs[] = [];
  constructor(private readonly respond: (args: InvokeArgs, call: number) => unknown) {}

  async invoke(args: InvokeArgs): Promise<AsyncIterable<Uint8Array>> {
    this.calls.push(args);
    const result = await this.respond(args, this.calls.length);
    return result as AsyncIterable<Uint8Array>;
  }
}

export const namedError = (name: string, message = "upstream secret detail") => {
  const error = new Error(message);
  error.name = name;
  return error;
};

export class StubKnowledgeBase implements KnowledgeBase {
  started = 0;
  start: () => Promise<{ id: string; status: string }> = async () => ({
    id: "job-1",
    status: "STARTING",
  });
  job: (id: string) => Promise<IngestionJob> = async (id) => ({
    id,
    status: "COMPLETE",
    stats: { scanned: 1, indexed: 1, deleted: 0, failed: 0 },
  });
  statuses: () => Promise<Map<string, string>> = async () => new Map();

  startIngestion() {
    this.started += 1;
    return this.start();
  }
  getIngestion(id: string) {
    return this.job(id);
  }
  documentStatuses() {
    return this.statuses();
  }
}

export class StubStorage implements DocumentStorage {
  readonly bucket = "docs-bucket";
  objects: () => Promise<StoredObject[]> = async () => [];
  presigned: PresignArgs[] = [];

  list() {
    return this.objects();
  }
  async presignUpload(args: PresignArgs) {
    this.presigned.push(args);
    return { url: "https://docs-bucket.s3.example/", fields: { key: args.key, policy: "p" } };
  }
}

export function makeAssetsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "assets-"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>app</title>");
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "assets", "index-Ab12.js"), "console.log(1)");
  writeFileSync(join(dir, "assets", "index-Cd34.css"), "body{}");
  return dir;
}

export function makeApp(overrides: Partial<AppDeps> = {}) {
  const logs: LogRecord[] = [];
  const deps: AppDeps = {
    invoker: new StubInvoker(() => chunksOf(frame({ type: "done" }))),
    knowledge: new StubKnowledgeBase(),
    storage: new StubStorage(),
    assets: new FileAssets(makeAssetsDir()),
    log: (record) => logs.push(record),
    sleep: async () => {},
    ...overrides,
  };
  return { app: createApp(deps), deps, logs };
}

export function postJson(path: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

export interface ClientEvent {
  event: string;
  data: unknown;
}

/** 画面に返した SSE を、イベント名と JSON の組に戻す。`: ping` は event "ping" として残す。 */
export async function readClientEvents(res: Response): Promise<ClientEvent[]> {
  const text = await res.text();
  return text
    .split("\n\n")
    .filter((block) => block.trim() !== "")
    .map((block) => {
      if (block.startsWith(": ping")) return { event: "ping", data: null };
      const event = /^event: (.*)$/m.exec(block)?.[1] ?? "message";
      const data = /^data: (.*)$/m.exec(block)?.[1];
      return { event, data: data === undefined ? null : JSON.parse(data) };
    });
}

import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AssetSource } from "./assets";
import { chatHandler } from "./chat";
import { fail } from "./errors";
import type { KnowledgeBase } from "./knowledge";
import { LIMITS } from "./limits";
import type { Logger, LogRecord } from "./log";
import type { RuntimeInvoker } from "./runtime";
import type { DocumentStorage } from "./storage";
import { DOCS_PREFIX, MAX_UPLOAD_BYTES, sanitizeFileName, uploadTarget } from "./uploads";

export interface AppDeps {
  invoker: RuntimeInvoker;
  knowledge: KnowledgeBase;
  storage: DocumentStorage;
  assets: AssetSource;
  log: Logger;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const ASSET_PATH = /^\/assets\/[A-Za-z0-9._-]+$/;
// GetIngestionJob の ingestionJobId の形式（API リファレンス）。
const JOB_ID = /^[0-9A-Za-z]{10}$/;

/** JSON 以外は 415、上限を超える本文は読む前に 413 にする。 */
function jsonBody(maxSize: number): MiddlewareHandler {
  const limit = bodyLimit({ maxSize, onError: (c) => fail(c, 413, "payload_too_large") });
  return async (c, next) => {
    const contentType = c.req.header("content-type") ?? "";
    if (!/^application\/json(\s*;|$)/i.test(contentType)) {
      return fail(c, 415, "unsupported_media_type");
    }
    return limit(c, next);
  };
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : "unknown");

export function createApp({
  invoker,
  knowledge,
  storage,
  assets,
  log,
  sleep = defaultSleep,
}: AppDeps) {
  const app = new Hono();

  const record = (route: string, started: number, status: number, extra: Partial<LogRecord> = {}) =>
    log({
      level: status >= 500 ? "error" : status >= 400 ? "warn" : "info",
      msg: `${route} ${status < 400 ? "completed" : "rejected"}`,
      route,
      status,
      durationMs: Date.now() - started,
      ...extra,
    });

  app.get("/api/health", (c) => c.json({ status: "ok" }));

  app.post("/api/chat", jsonBody(LIMITS.maxBodyBytes), chatHandler({ invoker, log, sleep }));

  app.post("/api/uploads", jsonBody(LIMITS.maxUploadRequestBytes), async (c) => {
    const started = Date.now();
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      record("uploads", started, 400, { errorType: "invalid_json" });
      return fail(c, 400, "invalid_request");
    }
    const { fileName, size } = (body ?? {}) as Record<string, unknown>;
    if (typeof fileName !== "string") {
      record("uploads", started, 400, { errorType: "invalid_request" });
      return fail(c, 400, "invalid_request");
    }
    const name = sanitizeFileName(fileName);
    if (!name) {
      record("uploads", started, 400, { errorType: "invalid_file_name" });
      return fail(c, 400, "invalid_file_name");
    }
    const target = uploadTarget(name, typeof size === "number" ? size : Number.NaN);
    if (!target.ok) {
      record("uploads", started, 400, { errorType: target.code });
      return fail(c, 400, target.code);
    }
    try {
      const upload = await storage.presignUpload({
        key: target.key,
        contentType: target.contentType,
        maxBytes: MAX_UPLOAD_BYTES,
      });
      record("uploads", started, 200);
      return c.json({ name: target.name, upload });
    } catch (error) {
      record("uploads", started, 502, { errorType: errorName(error) });
      return fail(c, 502, "upstream_error");
    }
  });

  app.post("/api/ingestions", async (c) => {
    const started = Date.now();
    try {
      const job = await knowledge.startIngestion();
      record("ingestions", started, 202);
      return c.json({ job }, 202);
    } catch (error) {
      const name = errorName(error);
      // 実行中のジョブとぶつかると Conflict、同時に動かせる数を超えると ServiceQuotaExceeded になる。
      if (name === "ConflictException" || name === "ServiceQuotaExceededException") {
        record("ingestions", started, 409, { errorType: name });
        return fail(c, 409, "ingestion_running");
      }
      if (name === "ThrottlingException") {
        record("ingestions", started, 429, { errorType: name });
        return fail(c, 429, "throttled");
      }
      record("ingestions", started, 502, { errorType: name });
      return fail(c, 502, "upstream_error");
    }
  });

  // 利用者は共有なので、直近のジョブではなく、画面が始めたジョブを ID で追う。
  app.get("/api/ingestions/:id", async (c) => {
    const started = Date.now();
    const id = c.req.param("id");
    if (!JOB_ID.test(id)) {
      record("ingestions-get", started, 400, { errorType: "invalid_job_id" });
      return fail(c, 400, "invalid_request");
    }
    try {
      const job = await knowledge.getIngestion(id);
      c.header("cache-control", "no-store");
      return c.json({ job });
    } catch (error) {
      const name = errorName(error);
      if (name === "ResourceNotFoundException") {
        record("ingestions-get", started, 404, { errorType: name });
        return fail(c, 404, "not_found");
      }
      record("ingestions-get", started, 502, { errorType: name });
      return fail(c, 502, "upstream_error");
    }
  });

  app.get("/api/documents", async (c) => {
    const started = Date.now();
    let objects;
    try {
      objects = await storage.list();
    } catch (error) {
      record("documents", started, 502, { errorType: errorName(error) });
      return fail(c, 502, "upstream_error");
    }
    // KB の状態が取れなくても、置いたファイルの一覧は見せる。
    let statuses: Map<string, string> | null;
    try {
      statuses = await knowledge.documentStatuses();
    } catch (error) {
      statuses = null;
      record("documents", started, 200, { level: "warn", errorType: errorName(error) });
    }
    const documents = objects
      .filter(
        ({ key }) => key.startsWith(DOCS_PREFIX) && !key.slice(DOCS_PREFIX.length).includes("/"),
      )
      .filter(({ key }) => key !== DOCS_PREFIX)
      .map(({ key, size, lastModified }) => {
        const status = statuses
          ? (statuses.get(`s3://${storage.bucket}/${key}`)?.toLowerCase() ?? "not_ingested")
          : "unknown";
        return {
          name: key.slice(DOCS_PREFIX.length),
          size,
          ...(lastModified ? { lastModified } : {}),
          status,
        };
      });
    c.header("cache-control", "no-store");
    return c.json({ documents });
  });

  app.all("/api/*", (c) => fail(c, 404, "not_found"));

  const page = async (c: Context) => {
    const index = await assets.read("index.html");
    if (!index) return c.text("Not Found", 404);
    return c.body(index.body as Uint8Array<ArrayBuffer>, 200, {
      "content-type": index.contentType,
      "cache-control": "no-cache",
    });
  };
  app.get("/", page);
  app.get("/upload", page);

  app.get("/assets/*", async (c) => {
    if (!ASSET_PATH.test(c.req.path)) return c.text("Not Found", 404);
    const asset = await assets.read(c.req.path.slice(1));
    if (!asset) return c.text("Not Found", 404);
    return c.body(asset.body as Uint8Array<ArrayBuffer>, 200, {
      "content-type": asset.contentType,
      "cache-control": "public, max-age=31536000, immutable",
    });
  });

  app.notFound((c) => c.text("Not Found", 404));

  return app;
}

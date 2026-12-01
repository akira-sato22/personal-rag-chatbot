import { describe, expect, it } from "vitest";
import { toIngestionJob } from "../src/knowledge";
import { StubKnowledgeBase, StubStorage, makeApp, namedError } from "./helpers";

const post = (path: string) => new Request(`http://localhost${path}`, { method: "POST" });

describe("POST /api/ingestions", () => {
  it("取り込みを始めて 202 とジョブ ID を返す", async () => {
    const knowledge = new StubKnowledgeBase();
    const { app } = makeApp({ knowledge });
    const res = await app.request(post("/api/ingestions"));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ job: { id: "job-1", status: "STARTING" } });
    expect(knowledge.started).toBe(1);
  });

  it.each([
    ["ConflictException", 409, "ingestion_running"],
    ["ThrottlingException", 429, "throttled"],
    ["AccessDeniedException", 502, "upstream_error"],
  ])("%s → %i %s（文面を返さない）", async (name, status, code) => {
    const knowledge = new StubKnowledgeBase();
    knowledge.start = async () => {
      throw namedError(name);
    };
    const { app } = makeApp({ knowledge });
    const res = await app.request(post("/api/ingestions"));
    expect(res.status).toBe(status);
    const body = await res.json();
    expect(body).toMatchObject({ error: { code } });
    expect(JSON.stringify(body)).not.toContain("secret");
  });
});

describe("GET /api/ingestions/latest", () => {
  it("ジョブが無ければ job: null", async () => {
    const { app } = makeApp();
    const res = await app.request("/api/ingestions/latest");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ job: null });
  });

  it("直近のジョブを返す", async () => {
    const knowledge = new StubKnowledgeBase();
    const job = {
      id: "job-2",
      status: "COMPLETE",
      startedAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:01:00.000Z",
      stats: { scanned: 2, indexed: 2, deleted: 0, failed: 0 },
    };
    knowledge.latest = async () => job;
    const { app } = makeApp({ knowledge });
    expect(await (await app.request("/api/ingestions/latest")).json()).toEqual({ job });
  });

  it("上流の失敗は 502", async () => {
    const knowledge = new StubKnowledgeBase();
    knowledge.latest = async () => {
      throw namedError("AccessDeniedException");
    };
    const { app } = makeApp({ knowledge });
    expect((await app.request("/api/ingestions/latest")).status).toBe(502);
  });
});

describe("toIngestionJob", () => {
  it("新規と更新を合わせて indexed にし、日時を ISO 文字列にする", () => {
    expect(
      toIngestionJob({
        ingestionJobId: "j",
        status: "COMPLETE",
        startedAt: new Date("2026-12-01T00:00:00Z"),
        updatedAt: new Date("2026-12-01T00:01:00Z"),
        statistics: {
          numberOfDocumentsScanned: 3,
          numberOfNewDocumentsIndexed: 1,
          numberOfModifiedDocumentsIndexed: 1,
          numberOfDocumentsDeleted: 0,
          numberOfDocumentsFailed: 1,
        },
      }),
    ).toEqual({
      id: "j",
      status: "COMPLETE",
      startedAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:01:00.000Z",
      stats: { scanned: 3, indexed: 2, deleted: 0, failed: 1 },
    });
  });

  it("件数が欠けたら 0 にせず null にする", () => {
    expect(toIngestionJob({ ingestionJobId: "j", status: "IN_PROGRESS" }).stats).toEqual({
      scanned: null,
      indexed: null,
      deleted: null,
      failed: null,
    });
    expect(
      toIngestionJob({
        ingestionJobId: "j",
        status: "IN_PROGRESS",
        statistics: { numberOfNewDocumentsIndexed: 1 },
      }).stats.indexed,
    ).toBeNull();
  });
});

describe("GET /api/documents", () => {
  it("S3 の docs/ 直下と KB の状態を、S3 の URI で突き合わせる", async () => {
    const storage = new StubStorage();
    storage.objects = async () => [
      { key: "docs/", size: 0 },
      { key: "docs/a.pdf", size: 10, lastModified: "2026-12-01T00:00:00.000Z" },
      { key: "docs/b.md", size: 20 },
      { key: "docs/sub/c.md", size: 30 },
      { key: "other/d.md", size: 40 },
    ];
    const knowledge = new StubKnowledgeBase();
    knowledge.statuses = async () => new Map([["s3://docs-bucket/docs/a.pdf", "INDEXED"]]);
    const { app } = makeApp({ storage, knowledge });

    const res = await app.request("/api/documents");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      documents: [
        { name: "a.pdf", size: 10, lastModified: "2026-12-01T00:00:00.000Z", status: "indexed" },
        { name: "b.md", size: 20, status: "not_ingested" },
      ],
    });
  });

  it("KB の状態が取れなければ unknown にして一覧は返す", async () => {
    const storage = new StubStorage();
    storage.objects = async () => [{ key: "docs/a.pdf", size: 10 }];
    const knowledge = new StubKnowledgeBase();
    knowledge.statuses = async () => {
      throw namedError("ValidationException");
    };
    const { app, logs } = makeApp({ storage, knowledge });
    const body = await (await app.request("/api/documents")).json();
    expect(body).toEqual({ documents: [{ name: "a.pdf", size: 10, status: "unknown" }] });
    expect(logs.some((l) => l.errorType === "ValidationException")).toBe(true);
  });

  it("S3 の一覧が取れなければ 502", async () => {
    const storage = new StubStorage();
    storage.objects = async () => {
      throw namedError("AccessDenied");
    };
    const { app } = makeApp({ storage });
    expect((await app.request("/api/documents")).status).toBe(502);
  });
});

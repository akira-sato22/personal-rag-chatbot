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
    ["ServiceQuotaExceededException", 409, "ingestion_running"],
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

describe("GET /api/ingestions/:id", () => {
  const job = {
    id: "JOB123ABCD",
    status: "COMPLETE",
    startedAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:01:00.000Z",
    stats: { scanned: 2, indexed: 2, deleted: 0, failed: 0 },
  };

  it("指定した ID のジョブだけを返す（直近の別のジョブではない）", async () => {
    const knowledge = new StubKnowledgeBase();
    const asked: string[] = [];
    knowledge.job = async (id) => {
      asked.push(id);
      return { ...job, id };
    };
    const { app } = makeApp({ knowledge });
    const res = await app.request("/api/ingestions/JOB123ABCD");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ job });
    expect(asked).toEqual(["JOB123ABCD"]);
  });

  it.each(["a-b-c-d-e-f", "short", "x".repeat(11), "latest"])(
    "ID の形（英数字 10 文字）が違う %j は 400 で、上流を呼ばない",
    async (id) => {
      const knowledge = new StubKnowledgeBase();
      let called = false;
      knowledge.job = async () => {
        called = true;
        return job;
      };
      const { app } = makeApp({ knowledge });
      const res = await app.request(`/api/ingestions/${encodeURIComponent(id)}`);
      expect(res.status).toBe(400);
      expect(called).toBe(false);
    },
  );

  it.each([
    ["ResourceNotFoundException", 404, "not_found"],
    ["AccessDeniedException", 502, "upstream_error"],
  ])("%s → %i", async (name, status, code) => {
    const knowledge = new StubKnowledgeBase();
    knowledge.job = async () => {
      throw namedError(name);
    };
    const { app } = makeApp({ knowledge });
    const res = await app.request("/api/ingestions/JOB123ABCD");
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ error: { code } });
  });

  it("/api/ingestions/latest はもう無い", async () => {
    const { app } = makeApp();
    expect((await app.request("/api/ingestions/latest")).status).toBe(400);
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

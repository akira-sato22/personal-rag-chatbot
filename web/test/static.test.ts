import { describe, expect, it } from "vitest";
import { makeApp } from "./helpers";

describe("画面の配信", () => {
  it.each(["/", "/upload"])("%s は index.html をキャッシュさせずに返す", async (path) => {
    const { app } = makeApp();
    const res = await app.request(path);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(await res.text()).toContain("<title>app</title>");
  });

  it.each([
    ["/assets/index-Ab12.js", "text/javascript"],
    ["/assets/index-Cd34.css", "text/css"],
  ])("%s は長期キャッシュで返す", async (path, type) => {
    const { app } = makeApp();
    const res = await app.request(path);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain(type);
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  });

  it.each([
    "/assets/missing.js",
    "/assets/../index.html",
    "/assets/%2e%2e/index.html",
    "/assets/sub/x.js",
    "/other",
  ])("%s は 404", async (path) => {
    const { app } = makeApp();
    expect((await app.request(path)).status).toBe(404);
  });

  it("存在しない /api/* は JSON の 404", async () => {
    const { app } = makeApp();
    const res = await app.request("/api/nothing");
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "not_found" } });
  });

  it("GET /api/health は 200", async () => {
    const { app } = makeApp();
    expect((await app.request("/api/health")).status).toBe(200);
  });
});

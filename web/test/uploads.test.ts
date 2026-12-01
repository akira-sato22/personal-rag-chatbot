import { describe, expect, it } from "vitest";
import { MAX_UPLOAD_BYTES, sanitizeFileName, uploadTarget } from "../src/uploads";
import { presignedPostInput } from "../src/storage";
import { StubStorage, makeApp, postJson } from "./helpers";

describe("sanitizeFileName", () => {
  it.each([
    ["../a.pdf", "a.pdf"],
    ["a/b.pdf", "b.pdf"],
    ["a\\b.pdf", "b.pdf"],
    ["..secret.md", "secret.md"],
    ["ta\u0000b\u001f.md", "tab.md"],
    ["  手順書 v2.pdf  ", "手順書 v2.pdf"],
  ])("%j → %j", (input, expected) => {
    expect(sanitizeFileName(input)).toBe(expected);
  });

  it("macOS の濁点が分かれた名前（NFD）を NFC にそろえる", () => {
    const nfd = "が.md".normalize("NFD");
    expect(sanitizeFileName(nfd)).toBe("が.md".normalize("NFC"));
  });

  it.each(["", "...", "/", "\u0000"])("空になる %j は null", (input) => {
    expect(sanitizeFileName(input)).toBeNull();
  });

  it("UTF-8 で 200 バイトを超えると null、ちょうどなら通る", () => {
    expect(sanitizeFileName("a".repeat(196) + ".pdf")).toBe("a".repeat(196) + ".pdf");
    expect(sanitizeFileName("a".repeat(197) + ".pdf")).toBeNull();
  });
});

describe("uploadTarget", () => {
  it.each([
    ["a.pdf", "application/pdf"],
    ["A.PDF", "application/pdf"],
    ["note.md", "text/markdown"],
    ["Note.MD", "text/markdown"],
  ])("%j は Content-Type %j で docs/ の直下", (name, contentType) => {
    expect(uploadTarget(name, 10)).toEqual({ ok: true, key: `docs/${name}`, name, contentType });
  });

  it.each(["a.txt", "a", "a.pdf.exe", ".pdf", "a.markdown"])("%j は形式の誤り", (name) => {
    expect(uploadTarget(name, 10)).toEqual({ ok: false, code: "unsupported_file_type" });
  });

  it.each([0, -1, 1.5, MAX_UPLOAD_BYTES + 1, Number.NaN])("size %d は大きさの誤り", (size) => {
    expect(uploadTarget("a.pdf", size)).toEqual({ ok: false, code: "invalid_file_size" });
  });

  it("50 MB ちょうどは通る", () => {
    expect(MAX_UPLOAD_BYTES).toBe(52_428_800);
    expect(uploadTarget("a.pdf", MAX_UPLOAD_BYTES)).toMatchObject({ ok: true });
  });
});

describe("presignedPostInput", () => {
  it("キー・Content-Type・大きさの範囲・期限 5 分を条件に入れる", () => {
    expect(presignedPostInput("bucket", "docs/a.pdf", "application/pdf", 100)).toEqual({
      Bucket: "bucket",
      Key: "docs/a.pdf",
      Conditions: [
        ["content-length-range", 1, 100],
        ["eq", "$Content-Type", "application/pdf"],
      ],
      Fields: { "Content-Type": "application/pdf" },
      Expires: 300,
    });
  });
});

describe("POST /api/uploads", () => {
  it("検査を通れば署名付き POST を返す。Content-Type は拡張子から決め、画面の値は使わない", async () => {
    const storage = new StubStorage();
    const { app } = makeApp({ storage });
    const res = await app.request(
      postJson("/api/uploads", { fileName: "../手順書.PDF", size: 1234, contentType: "text/html" }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      name: "手順書.PDF",
      upload: {
        url: "https://docs-bucket.s3.example/",
        fields: { key: "docs/手順書.PDF", policy: "p" },
      },
    });
    expect(storage.presigned).toEqual([
      { key: "docs/手順書.PDF", contentType: "application/pdf", maxBytes: MAX_UPLOAD_BYTES },
    ]);
  });

  it.each([
    [{ fileName: "a.txt", size: 1 }, "unsupported_file_type"],
    [{ fileName: "a.pdf", size: MAX_UPLOAD_BYTES + 1 }, "invalid_file_size"],
    [{ fileName: "...", size: 1 }, "invalid_file_name"],
    [{ fileName: 1, size: 1 }, "invalid_request"],
    [{ fileName: "a.pdf" }, "invalid_file_size"],
  ])("%j は 400 %s で、署名を作らない", async (body, code) => {
    const storage = new StubStorage();
    const { app } = makeApp({ storage });
    const res = await app.request(postJson("/api/uploads", body));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code } });
    expect(storage.presigned).toHaveLength(0);
  });

  it("JSON 以外は 415、大きすぎる本文は 413", async () => {
    const { app } = makeApp();
    const plain = new Request("http://localhost/api/uploads", { method: "POST", body: "{}" });
    expect((await app.request(plain)).status).toBe(415);
    expect((await app.request(postJson("/api/uploads", "x".repeat(5000)))).status).toBe(413);
  });

  it("ログにファイル名を出さない", async () => {
    const { app, logs } = makeApp();
    await app.request(postJson("/api/uploads", { fileName: "社外秘.pdf", size: 1 }));
    await app.request(postJson("/api/uploads", { fileName: "社外秘.txt", size: 1 }));
    expect(JSON.stringify(logs)).not.toContain("社外秘");
    expect(logs.length).toBe(2);
  });
});

import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UploadPage } from "../src/UploadPage";
import { jsonResponse, stubFetch, type FetchCall } from "./helpers";

const MB = 1024 * 1024;
const S3_URL = "https://docs-bucket.s3.example/";

function fileOf(name: string, size: number, type = "application/pdf") {
  const file = new File(["x"], name, { type });
  Object.defineProperty(file, "size", { value: size });
  return file;
}

const job = (status: string, stats = { scanned: 1, indexed: 1, deleted: 0, failed: 0 }) => ({
  job: { id: "JOB0000001", status, stats },
});

interface Backend {
  documents?: unknown;
  ingestion?: () => Response;
  status?: (url: string) => Response;
  s3?: () => Response;
}

function backend({ documents = { documents: [] }, ingestion, status, s3 }: Backend = {}) {
  return stubFetch((url, init) => {
    const method = init?.method ?? "GET";
    if (url === "/api/documents") return jsonResponse(200, documents);
    if (url === "/api/uploads" && method === "POST") {
      const { fileName } = JSON.parse(String(init?.body));
      return jsonResponse(200, {
        name: fileName,
        upload: {
          url: S3_URL,
          fields: { key: `docs/${fileName}`, policy: "p", "Content-Type": "x" },
        },
      });
    }
    if (url === S3_URL) return s3 ? s3() : new Response(null, { status: 204 });
    if (url === "/api/ingestions" && method === "POST") {
      return ingestion
        ? ingestion()
        : jsonResponse(202, { job: { id: "JOB0000001", status: "STARTING" } });
    }
    if (url.startsWith("/api/ingestions/") && method === "GET")
      return status ? status(url) : jsonResponse(200, job("COMPLETE"));
    throw new Error(`unexpected ${method} ${url}`);
  });
}

const callsTo = (calls: FetchCall[], url: string, method = "GET") =>
  calls.filter((c) => c.url === url && (c.init?.method ?? "GET") === method);

async function choose(...files: File[]) {
  const user = userEvent.setup({ applyAccept: false });
  await user.upload(screen.getByLabelText("ファイル"), files);
  await user.click(screen.getByRole("button", { name: "アップロード" }));
  return user;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("アップロード画面", () => {
  it("一覧に、取り込み済みと未取り込みを出す", async () => {
    backend({
      documents: {
        documents: [
          { name: "a.pdf", size: 10, status: "indexed" },
          { name: "b.md", size: 20, status: "not_ingested" },
          { name: "c.md", size: 30, status: "failed" },
        ],
      },
    });
    render(<UploadPage />);

    const table = await screen.findByRole("table", { name: "資料の一覧" });
    expect(within(table).getByText("a.pdf").closest("tr")).toHaveTextContent("取り込み済み");
    expect(within(table).getByText("b.md").closest("tr")).toHaveTextContent("未取り込み");
    expect(within(table).getByText("c.md").closest("tr")).toHaveTextContent("失敗");
  });

  it.each([
    [fileOf("memo.txt", 10, "text/plain"), "PDF（.pdf）と Markdown（.md）"],
    [fileOf("big.pdf", 50 * MB + 1), "50 MB"],
  ])("%s は API を呼ぶ前に弾く", async (file, message) => {
    const calls = backend();
    render(<UploadPage />);
    await choose(file);

    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(callsTo(calls, "/api/uploads", "POST")).toHaveLength(0);
  });

  it("署名付き POST はフィールドを先、ファイルを最後に入れ、そのあと取り込みを始める", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls = backend();
    render(<UploadPage />);
    await choose(fileOf("手順書.pdf", 2 * MB));

    await waitFor(() => expect(callsTo(calls, "/api/ingestions", "POST")).toHaveLength(1));
    const [uploadRequest] = callsTo(calls, "/api/uploads", "POST");
    expect(JSON.parse(String(uploadRequest?.init?.body))).toEqual({
      fileName: "手順書.pdf",
      size: 2 * MB,
    });
    const [s3] = callsTo(calls, S3_URL, "POST");
    const form = s3?.init?.body as FormData;
    expect([...form.keys()]).toEqual(["key", "policy", "Content-Type", "file"]);
    expect((form.get("file") as File).name).toBe("手順書.pdf");
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(await screen.findByText(/取り込みが完了しました/)).toBeInTheDocument();
  });

  it("S3 への送信が失敗したら表示し、取り込みは始めない", async () => {
    const calls = backend({ s3: () => new Response("<Error/>", { status: 403 }) });
    render(<UploadPage />);
    await choose(fileOf("a.pdf", 10));

    expect(await screen.findByRole("alert")).toHaveTextContent("アップロードに失敗しました");
    expect(callsTo(calls, "/api/ingestions", "POST")).toHaveLength(0);
  });

  it("取り込みが実行中（409）なら文言と［取り込み］ボタンを出し、押すとやり直す", async () => {
    let conflict = true;
    const calls = backend({
      ingestion: () =>
        conflict
          ? jsonResponse(409, { error: { code: "ingestion_running", message: "取り込み中です。" } })
          : jsonResponse(202, { job: { id: "JOB0000002", status: "STARTING" } }),
    });
    render(<UploadPage />);
    const user = await choose(fileOf("a.pdf", 10));

    expect(await screen.findByRole("alert")).toHaveTextContent("取り込み中です。");
    conflict = false;
    await user.click(screen.getByRole("button", { name: "取り込み" }));
    await waitFor(() => expect(callsTo(calls, "/api/ingestions", "POST")).toHaveLength(2));
  });

  it("状態を 5 秒ごとに読み、完了したら止めて件数を出す", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let polls = 0;
    const calls = backend({
      status: () => {
        polls += 1;
        return jsonResponse(
          200,
          polls < 3
            ? job("IN_PROGRESS")
            : job("COMPLETE", { scanned: 2, indexed: 2, deleted: 0, failed: 0 }),
        );
      },
    });
    render(<UploadPage />);
    await choose(fileOf("a.pdf", 10));
    await waitFor(() => expect(callsTo(calls, "/api/ingestions", "POST")).toHaveLength(1));

    for (let i = 0; i < 4; i += 1) {
      await act(() => vi.advanceTimersByTimeAsync(5_000));
    }

    expect(await screen.findByText(/取り込みが完了しました/)).toHaveTextContent("索引 2 件");
    expect(polls).toBe(3);
  });

  it("失敗したジョブは失敗として表示する", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls = backend({
      status: () =>
        jsonResponse(200, job("FAILED", { scanned: 1, indexed: 0, deleted: 0, failed: 1 })),
    });
    render(<UploadPage />);
    await choose(fileOf("a.pdf", 10));
    await waitFor(() => expect(callsTo(calls, "/api/ingestions", "POST")).toHaveLength(1));
    await act(() => vi.advanceTimersByTimeAsync(5_000));

    expect(await screen.findByRole("alert")).toHaveTextContent("取り込みに失敗しました");
  });

  it("15 分たっても終わらなければ読むのをやめる", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let polls = 0;
    backend({
      status: () => {
        polls += 1;
        return jsonResponse(200, job("IN_PROGRESS"));
      },
    });
    render(<UploadPage />);
    await choose(fileOf("a.pdf", 10));

    await act(() => vi.advanceTimersByTimeAsync(16 * 60 * 1000));
    const stopped = polls;
    await act(() => vi.advanceTimersByTimeAsync(60 * 1000));

    expect(polls).toBe(stopped);
    expect(screen.getByRole("alert")).toHaveTextContent("時間がかかっています");
  });
});

describe("アップロード画面（レビュー反映）", () => {
  it("取り込みの状態は、自分が始めたジョブの ID で読む", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls = backend();
    render(<UploadPage />);
    await choose(fileOf("a.pdf", 10));
    await waitFor(() => expect(callsTo(calls, "/api/ingestions", "POST")).toHaveLength(1));
    await act(() => vi.advanceTimersByTimeAsync(5_000));

    const polled = calls.filter((c) => c.url.startsWith("/api/ingestions/")).map((c) => c.url);
    expect(polled.length).toBeGreaterThan(0);
    expect(new Set(polled)).toEqual(new Set(["/api/ingestions/JOB0000001"]));
  });

  it("アップロードしなくても［取り込み］で開始できる", async () => {
    const calls = backend();
    render(<UploadPage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "取り込み" }));

    await waitFor(() => expect(callsTo(calls, "/api/ingestions", "POST")).toHaveLength(1));
  });

  it("2 つ目のファイルの送信が失敗したら、そのファイル名を出し、［取り込み］は押せる", async () => {
    let s3Calls = 0;
    const calls = backend({
      s3: () => {
        s3Calls += 1;
        return s3Calls === 1
          ? new Response(null, { status: 204 })
          : new Response("", { status: 403 });
      },
    });
    render(<UploadPage />);
    await choose(fileOf("one.pdf", 10), fileOf("two.md", 10, "text/markdown"));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("two.md");
    expect(alert).not.toHaveTextContent("one.pdf");
    expect(callsTo(calls, "/api/ingestions", "POST")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "取り込み" })).toBeEnabled();
  });
});

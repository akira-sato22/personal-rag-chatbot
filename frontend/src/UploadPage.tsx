import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, FALLBACK } from "./chatApi";
import {
  checkFile,
  latestIngestion,
  listDocuments,
  startIngestion,
  uploadFile,
  type DocumentItem,
  type IngestionJob,
} from "./uploadApi";

const POLL_INTERVAL_MS = 5_000;
const POLL_LIMIT_MS = 15 * 60 * 1000;

const STATUS_LABELS: Record<string, string> = {
  indexed: "取り込み済み",
  not_ingested: "未取り込み",
  failed: "失敗",
  unknown: "不明",
};

const statusLabel = (status: string) => STATUS_LABELS[status] ?? "処理中";
const count = (value: number | null | undefined) => (typeof value === "number" ? value : "不明");
const messageOf = (error: unknown) => (error instanceof ApiError ? error.message : FALLBACK);

export function UploadPage() {
  const [documents, setDocuments] = useState<DocumentItem[]>([]);
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [canRetry, setCanRetry] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const refresh = useCallback(async () => {
    try {
      setDocuments(await listDocuments());
    } catch (e) {
      setError(messageOf(e));
    }
  }, []);

  useEffect(() => {
    let active = true;
    listDocuments().then(
      (docs) => active && setDocuments(docs),
      (e: unknown) => active && setError(messageOf(e)),
    );
    return () => {
      active = false;
      clearTimeout(timer.current);
    };
  }, []);

  const watch = (startedAt: number) => {
    timer.current = setTimeout(async () => {
      let job: IngestionJob | null;
      try {
        job = await latestIngestion();
      } catch (e) {
        setError(messageOf(e));
        setBusy(false);
        return;
      }
      if (job?.status === "COMPLETE") {
        setProgress(
          `取り込みが完了しました（読み取り ${count(job.stats?.scanned)} 件、索引 ${count(job.stats?.indexed)} 件、失敗 ${count(job.stats?.failed)} 件）。`,
        );
        setBusy(false);
        void refresh();
      } else if (job?.status === "FAILED" || job?.status === "STOPPED") {
        setProgress(null);
        setError("取り込みに失敗しました。ファイルを確かめて、もう一度お試しください。");
        setBusy(false);
        void refresh();
      } else if (Date.now() - startedAt >= POLL_LIMIT_MS) {
        setProgress(null);
        setError("取り込みに時間がかかっています。しばらくしてから一覧を確かめてください。");
        setBusy(false);
      } else {
        watch(startedAt);
      }
    }, POLL_INTERVAL_MS);
  };

  const ingest = async () => {
    setError(null);
    setCanRetry(false);
    setBusy(true);
    try {
      await startIngestion();
    } catch (e) {
      setError(messageOf(e));
      setCanRetry(true);
      setBusy(false);
      return;
    }
    setProgress("取り込み中です…");
    watch(Date.now());
  };

  const upload = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    setProgress(null);
    if (files.length === 0) return;
    for (const file of files) {
      const problem = checkFile(file);
      if (problem) {
        setError(`${file.name}: ${problem}`);
        return;
      }
    }
    setBusy(true);
    try {
      for (const file of files) {
        setProgress(`${file.name} をアップロードしています…`);
        await uploadFile(file);
      }
    } catch (e) {
      setProgress(null);
      setError(messageOf(e));
      setBusy(false);
      void refresh();
      return;
    }
    setFiles([]);
    void refresh();
    await ingest();
  };

  return (
    <section className="page">
      <h1>資料のアップロード</h1>
      <p className="hint">
        PDF と Markdown
        を置き、ナレッジベースに取り込みます。取り込みが終わると、チャットの検索対象になります。
        置いた資料は、この画面を開ける人なら誰でも検索に使えます。
      </p>
      <form onSubmit={upload} className="uploader">
        <label>
          ファイル
          <input
            type="file"
            accept=".pdf,.md"
            multiple
            disabled={busy}
            onChange={(e) => setFiles(Array.from(e.target.files ?? []))}
          />
        </label>
        <button type="submit" disabled={busy || files.length === 0}>
          アップロード
        </button>
        {canRetry && (
          <button type="button" onClick={() => void ingest()} disabled={busy}>
            取り込み
          </button>
        )}
      </form>
      {progress && <p className="status">{progress}</p>}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <table aria-label="資料の一覧">
        <thead>
          <tr>
            <th>ファイル</th>
            <th>大きさ</th>
            <th>状態</th>
          </tr>
        </thead>
        <tbody>
          {documents.map((doc) => (
            <tr key={doc.name}>
              <td>{doc.name}</td>
              <td>{Math.max(1, Math.round(doc.size / 1024))} KB</td>
              <td>{statusLabel(doc.status)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

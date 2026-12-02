import { ApiError, errorMessageOf } from "./chatApi";

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const ALLOWED = /\.(pdf|md)$/i;

export interface DocumentItem {
  name: string;
  size: number;
  lastModified?: string;
  status: string;
}

export interface IngestionJob {
  id: string;
  status: string;
  stats?: {
    scanned: number | null;
    indexed: number | null;
    deleted: number | null;
    failed: number | null;
  };
}

/** API を呼ぶ前に、形式と大きさを確かめる。問題があれば文言を返す。 */
export function checkFile(file: File): string | null {
  if (!ALLOWED.test(file.name)) {
    return "アップロードできるのは PDF（.pdf）と Markdown（.md）だけです。";
  }
  if (file.size < 1 || file.size > MAX_UPLOAD_BYTES) {
    return "ファイルの大きさは 1 バイト以上 50 MB 以下にしてください。";
  }
  return null;
}

async function getJson<T>(url: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(url, init);
  if (!res.ok) throw Object.assign(new ApiError(await errorMessageOf(res)), { status: res.status });
  return { status: res.status, body: (await res.json()) as T };
}

export async function listDocuments(): Promise<DocumentItem[]> {
  return (await getJson<{ documents: DocumentItem[] }>("/api/documents")).body.documents;
}

/** 置き場所を払い出してもらい、ブラウザから S3 へ直接送る。 */
export async function uploadFile(file: File): Promise<void> {
  const { body } = await getJson<{ upload: { url: string; fields: Record<string, string> } }>(
    "/api/uploads",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fileName: file.name, size: file.size }),
    },
  );
  const form = new FormData();
  // S3 の POST はファイルを最後に置く決まりなので、フィールドを先に入れる。
  for (const [key, value] of Object.entries(body.upload.fields)) form.append(key, value);
  form.append("file", file);
  const res = await fetch(body.upload.url, { method: "POST", body: form });
  if (!res.ok) throw new ApiError(`アップロードに失敗しました（${file.name}）。`);
}

export async function startIngestion(): Promise<IngestionJob> {
  return (await getJson<{ job: IngestionJob }>("/api/ingestions", { method: "POST" })).body.job;
}

/** 利用者は共有なので、直近のジョブではなく、自分が始めたジョブを ID で読む。 */
export async function getIngestion(id: string): Promise<IngestionJob> {
  const path = `/api/ingestions/${encodeURIComponent(id)}`;
  return (await getJson<{ job: IngestionJob }>(path)).body.job;
}

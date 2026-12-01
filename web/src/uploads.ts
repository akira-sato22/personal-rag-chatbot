export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
export const DOCS_PREFIX = "docs/";
const MAX_NAME_BYTES = 200;

const CONTENT_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  md: "text/markdown",
};

export type UploadTarget =
  | { ok: true; key: string; name: string; contentType: string }
  | { ok: false; code: "unsupported_file_type" | "invalid_file_size" };

/**
 * ブラウザが送ったファイル名を、S3 のキーに使える名前に整える。
 * ディレクトリの部分は捨て、制御文字と先頭のドットを外す。空になるか長すぎれば null。
 */
export function sanitizeFileName(raw: string): string | null {
  const base = raw.split(/[/\\]/).at(-1) ?? "";
  const cleaned = base
    .normalize("NFC")
    // eslint-disable-next-line no-control-regex -- 制御文字を取り除くための指定
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .replace(/^\.+/, "");
  if (!cleaned) return null;
  if (new TextEncoder().encode(cleaned).length > MAX_NAME_BYTES) return null;
  return cleaned;
}

/** 整えた名前と大きさから、置き場所と Content-Type を決める。Content-Type は拡張子だけで決める。 */
export function uploadTarget(name: string, size: number): UploadTarget {
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  const contentType = CONTENT_TYPES[ext];
  if (!contentType) return { ok: false, code: "unsupported_file_type" };
  if (!Number.isInteger(size) || size < 1 || size > MAX_UPLOAD_BYTES) {
    return { ok: false, code: "invalid_file_size" };
  }
  return { ok: true, key: `${DOCS_PREFIX}${name}`, name, contentType };
}

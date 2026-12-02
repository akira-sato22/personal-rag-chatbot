import type { Context } from "hono";

export const MESSAGES = {
  invalid_request: "リクエストの内容が正しくありません。",
  payload_too_large: "送信内容が大きすぎます。",
  unsupported_media_type: "Content-Type は application/json にしてください。",
  not_found: "見つかりません。",
  busy: "前の回答がまだ終わっていません。終わってから送信してください。",
  upstream_error: "処理できませんでした。時間をおいて再度お試しください。",
  upstream_unavailable: "混み合っています。時間をおいて再度お試しください。",
  upstream_timeout: "応答に時間がかかりすぎたため中断しました。",
  throttled: "操作が続いたため受け付けられませんでした。少し待ってから再度お試しください。",
  invalid_file_name: "ファイル名を読み取れませんでした。名前を変えてお試しください。",
  unsupported_file_type: "アップロードできるのは PDF（.pdf）と Markdown（.md）だけです。",
  invalid_file_size: "ファイルの大きさは 1 バイト以上 50 MB 以下にしてください。",
  ingestion_running: "取り込み中です。終わってから、もう一度［取り込み］を押してください。",
} as const;

export type ErrorCode = keyof typeof MESSAGES;

export function fail(
  c: Context,
  status: 400 | 404 | 409 | 413 | 415 | 429 | 502 | 503 | 504,
  code: ErrorCode,
) {
  c.header("cache-control", "no-store");
  return c.json({ error: { code, message: MESSAGES[code] } }, status);
}

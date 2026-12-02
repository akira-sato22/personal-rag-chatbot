import { readFile } from "node:fs/promises";
import { join } from "node:path";

export interface Asset {
  body: Uint8Array;
  contentType: string;
}

export interface AssetSource {
  /** `index.html` か `assets/<ファイル名>` を読む。無ければ null。 */
  read(path: string): Promise<Asset | null>;
}

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  ico: "image/x-icon",
  woff2: "font/woff2",
};

/** Vite のビルド結果（Web Function のコードに同梱したもの）を読む。 */
export class FileAssets implements AssetSource {
  constructor(private readonly dir: string) {}

  async read(path: string): Promise<Asset | null> {
    // 呼び出し側でファイル名を英数字・ドット・ハイフン・下線に絞っているので、ディレクトリの外には出ない。
    const ext = path.slice(path.lastIndexOf(".") + 1);
    const contentType = TYPES[ext];
    if (!contentType) return null;
    try {
      return { body: await readFile(join(this.dir, path)), contentType };
    } catch {
      return null;
    }
  }
}

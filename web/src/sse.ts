/** `data:` 行の SSE をバイト列から取り出す。チャンクの境界で UTF-8 の文字や行が割れても壊さない。 */
export class SseDecoder {
  private readonly decoder = new TextDecoder("utf-8");
  private buffer = "";

  push(chunk: Uint8Array): string[] {
    // CRLF の \r と \n が別のチャンクに分かれることがあるので、つないでから行末をそろえる。
    this.buffer = (this.buffer + this.decoder.decode(chunk, { stream: true })).replace(
      /\r\n/g,
      "\n",
    );
    return this.drain();
  }

  end(): string[] {
    this.buffer = (this.buffer + this.decoder.decode()).replace(/\r\n/g, "\n");
    const frames = this.drain();
    const rest = this.buffer;
    this.buffer = "";
    const last = rest.trim() ? dataOf(rest) : null;
    return last === null ? frames : [...frames, last];
  }

  private drain(): string[] {
    const frames: string[] = [];
    let index: number;
    while ((index = this.buffer.indexOf("\n\n")) !== -1) {
      const raw = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 2);
      const data = dataOf(raw);
      if (data !== null) frames.push(data);
    }
    return frames;
  }
}

function dataOf(frame: string): string | null {
  const lines = frame.split("\n").filter((line) => !line.startsWith(":") && line !== "");
  if (lines.length === 0) return null;
  const data = lines
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, ""));
  // data: の無いフレームは壊れたフレームとして呼び出し側に渡す
  return data.length > 0 ? data.join("\n") : frame;
}

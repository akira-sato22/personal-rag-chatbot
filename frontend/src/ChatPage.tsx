import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, FALLBACK, streamChat, type Source } from "./chatApi";
import { Sources } from "./Sources";

interface Turn {
  question: string;
  answer: string;
  sources: Source[];
}

const STATUS_TEXT: Record<string, string> = {
  searching_docs: "資料を検索しています…",
  searching_web: "Web を検索しています…",
};

export function ChatPage() {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const conversationId = useRef<string | undefined>(undefined);
  const inFlight = useRef<AbortController | null>(null);

  // 画面を離れたら、回答の生成を続けさせない（費用がかかり、会話も busy のままになる）。
  useEffect(() => () => inFlight.current?.abort(), []);

  const updateLast = (change: (turn: Turn) => Turn) =>
    setTurns((current) => [...current.slice(0, -1), change(current.at(-1)!)]);

  const send = async (event: FormEvent) => {
    event.preventDefault();
    const message = input.trim();
    if (!message || busy) return;
    setInput("");
    setError(null);
    setBusy(true);
    setTurns((current) => [...current, { question: message, answer: "", sources: [] }]);
    const controller = new AbortController();
    inFlight.current = controller;
    try {
      await streamChat(
        conversationId.current ? { message, conversationId: conversationId.current } : { message },
        (e) => {
          switch (e.type) {
            case "session":
              conversationId.current = e.conversationId;
              break;
            case "status":
              setStatus(STATUS_TEXT[e.code] ?? null);
              break;
            case "delta":
              setStatus(null);
              updateLast((turn) => ({ ...turn, answer: turn.answer + e.text }));
              break;
            case "sources":
              updateLast((turn) => ({ ...turn, sources: e.items }));
              break;
          }
        },
        controller.signal,
      );
    } catch (e) {
      if (controller.signal.aborted) return;
      setError(e instanceof ApiError ? e.message : FALLBACK);
    } finally {
      inFlight.current = null;
      setStatus(null);
      setBusy(false);
    }
  };

  const reset = () => {
    conversationId.current = undefined;
    setTurns([]);
    setError(null);
  };

  return (
    <section className="page">
      <div className="page-header">
        <h1>チャット</h1>
        <button type="button" onClick={reset} disabled={busy}>
          新しい会話
        </button>
      </div>
      <p className="hint">
        アップロードした資料を先に探し、足りないときだけ Web を検索して答えます。
      </p>
      <ol className="turns">
        {turns.map((turn, index) => (
          <li key={index} className="turn">
            <p className="question">{turn.question}</p>
            {turn.answer && <p className="answer">{turn.answer}</p>}
            <Sources items={turn.sources} />
          </li>
        ))}
      </ol>
      {status && <p className="status">{status}</p>}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <form onSubmit={send} className="composer">
        <textarea
          aria-label="質問"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          maxLength={4000}
          rows={3}
          disabled={busy}
        />
        <button type="submit" disabled={busy || !input.trim()}>
          送信
        </button>
      </form>
    </section>
  );
}

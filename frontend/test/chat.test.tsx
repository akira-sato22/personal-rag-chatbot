import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { ChatPage } from "../src/ChatPage";
import { controlledResponse, frame, jsonResponse, sseResponse, stubFetch } from "./helpers";

const CONVERSATION = "7f1c2b9e-0d4a-4c1e-9f3b-2a6d8e5c4b10";

async function ask(text: string) {
  const user = userEvent.setup();
  await user.type(screen.getByRole("textbox", { name: "質問" }), text);
  await user.click(screen.getByRole("button", { name: "送信" }));
  return user;
}

describe("チャット画面", () => {
  it("delta を順に表示し、質問と回答が並ぶ", async () => {
    stubFetch(() =>
      sseResponse(
        frame("session", { conversationId: CONVERSATION }),
        frame("delta", { text: "こん" }),
        frame("delta", { text: "にちは" }),
        frame("done", {}),
      ),
    );
    render(<ChatPage />);
    await ask("挨拶して");

    expect(await screen.findByText("こんにちは")).toBeInTheDocument();
    expect(screen.getByText("挨拶して")).toBeInTheDocument();
  });

  it("status の文言を出し、回答が始まると消す", async () => {
    const stream = controlledResponse();
    stubFetch(() => stream.response);
    render(<ChatPage />);
    await ask("q");

    stream.push(frame("session", { conversationId: CONVERSATION }));
    stream.push(frame("status", { code: "searching_docs" }));
    expect(await screen.findByText("資料を検索しています…")).toBeInTheDocument();
    stream.push(frame("status", { code: "searching_web" }));
    expect(await screen.findByText("Web を検索しています…")).toBeInTheDocument();
    stream.push(frame("delta", { text: "答え" }));
    await screen.findByText("答え");
    expect(screen.queryByText("Web を検索しています…")).not.toBeInTheDocument();
    stream.push(frame("done", {}));
    stream.close();
  });

  it("出典を回答の下に出す。資料はファイル名、Web は安全なリンク、http(s) 以外はリンクにしない", async () => {
    stubFetch(() =>
      sseResponse(
        frame("session", { conversationId: CONVERSATION }),
        frame("delta", { text: "答え" }),
        frame("sources", {
          items: [
            { kind: "doc", name: "手順書.pdf" },
            { kind: "web", url: "https://example.com/a", title: "記事 A" },
            { kind: "web", url: "javascript:alert(1)", title: "危険" },
          ],
        }),
        frame("done", {}),
      ),
    );
    render(<ChatPage />);
    await ask("q");

    const list = await screen.findByRole("list", { name: "出典" });
    expect(within(list).getByText("手順書.pdf")).toBeInTheDocument();
    const link = within(list).getByRole("link", { name: "記事 A" });
    expect(link).toHaveAttribute("href", "https://example.com/a");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(within(list).queryByRole("link", { name: "危険" })).not.toBeInTheDocument();
  });

  it("回答中は送信できない", async () => {
    const stream = controlledResponse();
    stubFetch(() => stream.response);
    render(<ChatPage />);
    await ask("q");

    expect(screen.getByRole("button", { name: "送信" })).toBeDisabled();
    stream.push(frame("session", { conversationId: CONVERSATION }));
    stream.push(frame("delta", { text: "a" }));
    stream.push(frame("done", {}));
    stream.close();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "質問" })).toBeEnabled());
  });

  it("done が来ないまま終わったらエラーを表示する", async () => {
    stubFetch(() =>
      sseResponse(
        frame("session", { conversationId: CONVERSATION }),
        frame("delta", { text: "途中" }),
      ),
    );
    render(<ChatPage />);
    await ask("q");

    expect(await screen.findByRole("alert")).toHaveTextContent("回答が途中で途切れました。");
  });

  it("event: error の文言を表示する", async () => {
    stubFetch(() =>
      sseResponse(
        frame("session", { conversationId: CONVERSATION }),
        frame("error", { code: "model_error", message: "回答の途中でエラーが発生しました。" }),
      ),
    );
    render(<ChatPage />);
    await ask("q");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "回答の途中でエラーが発生しました。",
    );
  });

  it.each([409, 503, 504])("%i のときはサーバーの文言を表示する", async (status) => {
    stubFetch(() => jsonResponse(status, { error: { code: "x", message: `文言 ${status}` } }));
    render(<ChatPage />);
    await ask("q");

    expect(await screen.findByRole("alert")).toHaveTextContent(`文言 ${status}`);
  });

  it("2 問目は会話 ID を付けて送り、［新しい会話］のあとは付けない", async () => {
    const calls = stubFetch(() =>
      sseResponse(
        frame("session", { conversationId: CONVERSATION }),
        frame("delta", { text: "a" }),
        frame("done", {}),
      ),
    );
    render(<ChatPage />);
    const user = await ask("一つ目");
    await waitFor(() => expect(screen.getByRole("textbox", { name: "質問" })).toBeEnabled());
    await ask("二つ目");
    await waitFor(() => expect(calls).toHaveLength(2));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "質問" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "新しい会話" }));
    await ask("三つ目");
    await waitFor(() => expect(calls).toHaveLength(3));

    const bodies = calls.map((c) => JSON.parse(String(c.init?.body)));
    expect(bodies[0]).toEqual({ message: "一つ目" });
    expect(bodies[1]).toEqual({ message: "二つ目", conversationId: CONVERSATION });
    expect(bodies[2]).toEqual({ message: "三つ目" });
    expect(screen.queryByText("一つ目")).not.toBeInTheDocument();
  });
});

describe("チャット画面（レビュー反映）", () => {
  it("画面を離れたら、回答中の fetch を中断する", async () => {
    const stream = controlledResponse();
    const calls = stubFetch(() => stream.response);
    const { unmount } = render(<ChatPage />);
    await ask("q");
    await waitFor(() => expect(calls).toHaveLength(1));

    unmount();

    expect(calls[0]?.init?.signal?.aborted).toBe(true);
  });
});

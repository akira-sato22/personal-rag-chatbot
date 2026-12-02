import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { App } from "../src/App";
import { jsonResponse, stubFetch } from "./helpers";

describe("画面の切り替え", () => {
  it("/ はチャット、/upload はアップロード。ナビゲーションで行き来できる", async () => {
    stubFetch(() => jsonResponse(200, { documents: [] }));
    window.history.pushState({}, "", "/");
    render(<App />);
    expect(screen.getByRole("heading", { name: "チャット" })).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole("link", { name: "資料のアップロード" }));
    expect(window.location.pathname).toBe("/upload");
    expect(await screen.findByRole("heading", { name: "資料のアップロード" })).toBeInTheDocument();

    await user.click(screen.getByRole("link", { name: "チャット" }));
    expect(window.location.pathname).toBe("/");
  });
});

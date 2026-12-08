import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { CommitAssistant } from "./CommitAssistant.js";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const suggestion = { draft: { type: "fix" as const, scope: "", summary: "ajusta entrega", details: [] }, provider: "fake" };

it("leaves an editable empty message on failure and accepts a manual commit", async () => {
  const onReview = vi.fn();
  render(<CommitAssistant branch="main" disabled={false} onSuggest={vi.fn().mockRejectedValue(new Error())} onReview={onReview} onCancel={vi.fn()} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Sugestão indisponível");
  const title = screen.getByLabelText("Título");
  expect(title).toHaveValue("");
  await userEvent.type(title, "Mensagem manual");
  await userEvent.click(screen.getByRole("button", { name: "Fazer commit" }));
  expect(onReview).toHaveBeenCalledWith({ kind: "commit", title: "Mensagem manual", body: "" });
});

it("keeps edits made while loading and requires confirmation to replace them on retry", async () => {
  const user = userEvent.setup();
  let finish!: (value: typeof suggestion) => void;
  const onSuggest = vi.fn().mockReturnValueOnce(new Promise((resolve) => { finish = resolve; })).mockResolvedValue(suggestion);
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  render(<CommitAssistant branch="main" disabled={false} onSuggest={onSuggest} onReview={vi.fn()} onCancel={vi.fn()} />);
  expect(screen.getByRole("status")).toHaveTextContent("Gerando");
  const title = screen.getByLabelText("Título");
  await user.type(title, "Minha mensagem");
  await act(async () => finish(suggestion));
  expect(title).toHaveValue("Minha mensagem");
  expect(confirm).not.toHaveBeenCalled();
  const retry = screen.getByRole("button", { name: "Sugerir novamente" });
  await user.click(retry);
  expect(title).toHaveValue("Minha mensagem");
  await user.click(retry);
  expect(title).toHaveValue("🐛 fix: ajusta entrega");
});

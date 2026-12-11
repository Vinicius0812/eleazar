import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { AntigravityLogin } from "./AntigravityLogin.js";

afterEach(cleanup);

it("opens the official flow only after a click, and supports cancellation", async () => {
  const request = vi.fn(async (action?: "start" | "cancel") => ({
    state: action === "start" ? "waiting" as const : action === "cancel" ? "cancelled" as const : "idle" as const
  }));
  const user = userEvent.setup();
  render(<AntigravityLogin request={request} onConfirmed={vi.fn()} disabled={false} needsLogin />);
  const open = await screen.findByRole("button", { name: "Abrir login oficial" });
  expect(request).not.toHaveBeenCalledWith("start");
  await user.click(open);
  expect(await screen.findByText(/Não cole códigos/)).toBeInTheDocument();
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Cancelar login" }));
  expect(await screen.findByText(/Tentativa cancelada/)).toBeInTheDocument();
  expect(request).toHaveBeenCalledWith("cancel");
});

it("refreshes the card only after the host confirms the account", async () => {
  let opened = false;
  const request = vi.fn(async (action?: "start" | "cancel") => {
    if (action === "start") { opened = true; return { state: "waiting" as const }; }
    return { state: opened ? "confirmed" as const : "idle" as const };
  });
  const onConfirmed = vi.fn();
  const user = userEvent.setup();
  render(<AntigravityLogin request={request} onConfirmed={onConfirmed} disabled={false} needsLogin />);
  await user.click(await screen.findByRole("button", { name: "Abrir login oficial" }));
  expect(await screen.findByText(/Conclua o login/)).toBeInTheDocument();
  expect(onConfirmed).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(onConfirmed).toHaveBeenCalledOnce(), { timeout: 3000 });
});

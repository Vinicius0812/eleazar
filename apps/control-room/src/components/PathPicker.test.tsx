import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { PathPicker } from "./PathPicker.js";

it("preserva o caminho ao cancelar e permite seleção e edição manual", async () => {
  const pickPath = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce("/nova").mockRejectedValueOnce(new Error());
  const change = vi.fn();
  render(<PathPicker label="Pasta" mode="folder" value="/atual" onChange={change} pickPath={pickPath} />);
  const button = screen.getByRole("button");
  fireEvent.click(button);
  await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
  expect(pickPath).toHaveBeenCalledWith({ mode: "folder", initial: "/atual", title: "Selecionar pasta" });
  expect(change).not.toHaveBeenCalled();
  fireEvent.click(button);
  await waitFor(() => expect(change).toHaveBeenCalledWith("/nova"));
  fireEvent.click(button);
  await screen.findByRole("alert");
  fireEvent.change(screen.getByLabelText("Pasta"), { target: { value: "/manual" } });
  expect(change).toHaveBeenLastCalledWith("/manual");
});

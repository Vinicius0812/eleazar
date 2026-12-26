import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import { AreaMaintenance } from "./AreaMaintenance.js";
import { SentChatImages } from "./ChatImages.js";
import type { ControlRoomClient, Project, ProjectAreaStatus } from "../services/contracts.js";

const project: Project = { id: "p1", name: "Loja", path: "C:\\loja", isolation: "worktree", createdAt: "2026-01-01",
  directories: [{ id: "d1", name: "base", path: "C:\\loja", createdAt: "2026-01-01", isGitRepository: true }] };

it("religa uma Área indisponível à pasta confirmada e arquiva outra sem oferecer religar a que está disponível", async () => {
  const user = userEvent.setup();
  const areas: ProjectAreaStatus[] = [
    { id: "a1", projectId: "p1", directoryId: "d1", name: "Interface", path: "web", state: "unavailable" },
    { id: "a2", projectId: "p1", directoryId: "d1", name: "API", path: "api", state: "active" }
  ];
  const list = vi.fn(async () => areas.map((area) => ({ ...area })));
  const relink = vi.fn(async () => { areas[0] = { ...areas[0]!, path: "site", state: "active" }; return areas[0]; });
  const archive = vi.fn(async () => { areas[1] = { ...areas[1]!, state: "archived" }; return areas[1]; });
  const changed = vi.fn();
  render(<AreaMaintenance client={{ listProjectAreaStatus: list, relinkProjectArea: relink, archiveProjectArea: archive } as unknown as ControlRoomClient}
    project={project} onChanged={changed} />);

  const path = await screen.findByRole("textbox", { name: "Subpasta de Interface" });
  expect(screen.queryByRole("button", { name: "Religar API" })).toBeNull();
  await user.clear(path);
  await user.type(path, "site");
  await user.click(screen.getByRole("button", { name: "Religar Interface" }));
  expect(relink).toHaveBeenCalledWith({ projectId: "p1", areaId: "a1" }, { path: "site", directoryId: "d1" });
  await waitFor(() => expect(screen.queryByRole("button", { name: "Religar Interface" })).toBeNull());

  await user.click(screen.getByRole("button", { name: "Arquivar API" }));
  expect(archive).toHaveBeenCalledWith({ projectId: "p1", areaId: "a2" });
  expect(await screen.findByRole("button", { name: "Religar API" })).toBeInTheDocument();
  expect(changed).toHaveBeenCalledTimes(2);
});

it("amplia uma imagem enviada dentro do app, sem abrir outra janela", async () => {
  const user = userEvent.setup();
  render(<SentChatImages images={[{ id: "i1", name: "tela.png", mimeType: "image/png", size: 10 }]} url={(id) => `http://127.0.0.1:4317/${id}`} />);
  expect(screen.queryByRole("link")).toBeNull();
  const dialog = screen.getByRole("dialog", { hidden: true });
  expect(dialog).not.toHaveAttribute("open");
  await user.click(screen.getByRole("button", { name: "Ampliar tela.png" }));
  expect(dialog).toHaveAttribute("open");
  await user.click(screen.getByRole("button", { name: "Fechar" }));
  expect(dialog).not.toHaveAttribute("open");
});

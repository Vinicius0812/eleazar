import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import type { ControlRoomClient, ProjectBrief, ProjectBriefInput, Task } from "../services/contracts.js";
import { ProjectBriefEditor, ProjectBriefPicker, type ProjectBriefSelection } from "./ProjectBrief.js";
import { projectHash, projectRoute } from "./ProjectPage.js";
import { chooseOption, selectValue } from "../test-utils/chooseOption.js";

const projectId = "project-1";
const saved: ProjectBrief = {
  projectId, revision: "rev-1", updatedAt: "2026-12-02T00:00:00Z", objective: "Interface clara",
  decisions: "Manter aprovação", nextSteps: "Testar o fluxo", sourceTaskIds: ["task-1"],
};
const ownedTask = { id: "task-1", title: "Implementar telas" } as Task;

describe("Memória do projeto", () => {
  it("accepts the project memory route but not extra path segments", () => {
    expect(projectRoute(projectHash(projectId, "brief"))).toEqual({ projectId, section: "brief" });
    expect(projectRoute(projectHash(projectId, "files", { areaId: "a1", directoryId: "d1", path: "src/index.ts" }))).toEqual({
      projectId, section: "files", areaId: "a1", directoryId: "d1", path: "src/index.ts"
    });
    expect(projectRoute("#/projects/project-1/brief/extra")).toBeNull();
  });

  it("can write project memory and link a task without sending to an agent", async () => {
    const user = userEvent.setup();
    const getProjectBrief = vi.fn(async () => null);
    const saveProjectBrief = vi.fn(async (_id: string, input: ProjectBriefInput) => ({
      ...saved, ...input,
    }));
    const client = { getProjectBrief, saveProjectBrief } as unknown as ControlRoomClient;
    render(<ProjectBriefEditor client={client} projectId={projectId} tasks={[ownedTask]} />);
    await user.type(await screen.findByRole("textbox", { name: "Objetivo" }), saved.objective);
    await user.type(screen.getByRole("textbox", { name: "Decisões confirmadas" }), saved.decisions);
    await user.type(screen.getByRole("textbox", { name: "Próximos passos" }), saved.nextSteps);
    await chooseOption(user, screen.getByRole("combobox", { name: "Escolha uma tarefa para vincular" }), ownedTask.id);
    await user.click(screen.getByRole("button", { name: "Vincular" }));
    expect(screen.getByRole("link", { name: ownedTask.title })).toHaveAttribute("href", "#/tasks/task-1");
    await user.click(screen.getByRole("button", { name: "Salvar memória" }));
    expect(await screen.findByText("Memória salva.")).toBeInTheDocument();
    expect(saveProjectBrief).toHaveBeenCalledWith(projectId, {
      objective: saved.objective, decisions: saved.decisions, nextSteps: saved.nextSteps, expectedRevision: null, sourceTaskIds: [ownedTask.id],
    });
  });

  it("requires previewing and choosing the exact project brief before including it", async () => {
    const user = userEvent.setup();
    const getProjectBrief = vi.fn(async () => saved);
    const client = { getProjectBrief } as unknown as ControlRoomClient;
    const chosen = vi.fn();
    function Harness() {
      const [selection, select] = useState<ProjectBriefSelection | null>(null);
      return <ProjectBriefPicker client={client} projectId={projectId} selection={selection} onSelectionChange={(value) => { select(value); chosen(value); }} />;
    }
    render(<Harness />);
    expect(getProjectBrief).not.toHaveBeenCalled();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Revisar memória do projeto" }));
    expect(await screen.findByText(saved.objective)).toBeInTheDocument();
    expect(screen.queryByText(ownedTask.id)).not.toBeInTheDocument();
    const checkbox = screen.getByRole("checkbox", { name: "Usar nesta mensagem" });
    expect(checkbox).not.toBeChecked();
    expect(chosen).not.toHaveBeenCalled();
    await user.click(checkbox);
    expect(chosen).toHaveBeenLastCalledWith({ projectId, revision: saved.revision });
    expect(checkbox).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Remover memória" }));
    await waitFor(() => expect(checkbox).not.toBeChecked());
    expect(chosen).toHaveBeenLastCalledWith(null);
  });
});

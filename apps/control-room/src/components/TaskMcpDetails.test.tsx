import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TaskMcpDetails } from "./TaskMcpDetails.js";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("TaskMcpDetails", () => {
  it("keeps the setup collapsed and copies the selected IDs with an installation path placeholder", async () => {
    const user = userEvent.setup();
    const copy = vi.spyOn(navigator.clipboard, "writeText");
    render(<TaskMcpDetails projectId="project-one" taskId="task-one" />);
    const summary = screen.getByText("Consulta via MCP");
    expect(summary.closest("details")).not.toHaveAttribute("open");
    expect(copy).not.toHaveBeenCalled();
    await user.click(summary);
    expect(summary.closest("details")).toHaveAttribute("open");
    await user.click(screen.getByRole("button", { name: "Copiar argumentos MCP" }));
    expect(copy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(copy.mock.calls[0]![0])).toEqual([
      "<CAMINHO_ABSOLUTO_DO_ELEAZAR>/dist/src/mcp/cli.js",
      "--control-room-dir", "<CAMINHO_ABSOLUTO_DO_ELEAZAR>",
      "--project-id", "project-one",
      "--task-id", "task-one"
    ]);
    expect(await screen.findByRole("status")).toHaveTextContent("Argumentos copiados.");
  });

  it("shows the IDs for manual copying if the clipboard is unavailable", async () => {
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("clipboard denied"));
    render(<TaskMcpDetails projectId="project-two" taskId="task-two" />);
    await user.click(screen.getByText("Consulta via MCP"));
    await user.click(screen.getByRole("button", { name: "Copiar argumentos MCP" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("copiados manualmente");
    expect(screen.getByText("project-two")).toBeVisible();
    expect(screen.getByText("task-two")).toBeVisible();
  });
});

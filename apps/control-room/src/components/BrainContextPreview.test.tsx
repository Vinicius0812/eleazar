import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { ChatReference } from "../services/chat-reference-types.js";
import type { BrainContextPreviewData, ControlRoomClient, ProjectArea } from "../services/contracts.js";
import { BrainContextPreview } from "./BrainContextPreview.js";

const area: ProjectArea = { id: "a", projectId: "p", directoryId: "d", name: "Aurora", path: "aurora" };
const note: ChatReference = { kind: "file", projectId: "p", directoryId: "d", areaId: "a", path: "Inicio.md", revision: "a".repeat(64) };
const result: BrainContextPreviewData = { projectId: "p", areaId: "a", mode: "preview-only", items: [{ path: "Inicio.md", kind: "note", revision: "a".repeat(64), bytes: 15, content: "<script>bad</script>" }], bytes: 99, context: "dados", digest: "b".repeat(64) };
it("only requests a preview when clicked and discards it after the selected revision changes", async () => {
  const previewBrainContext = vi.fn(async () => result);
  const client = { previewBrainContext } as unknown as ControlRoomClient;
  const { rerender } = render(<BrainContextPreview client={client} area={area} references={[note]} />);
  expect(previewBrainContext).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Revisar pacote de contexto" }));
  await waitFor(() => expect(screen.getByLabelText("Pacote revisado")).toBeInTheDocument());
  expect(previewBrainContext).toHaveBeenCalledWith({ projectId: "p", areaId: "a" }, [note]);
  expect(screen.getByText("<script>bad</script>")).toBeInTheDocument();
  expect(document.querySelector(".brain-context-preview script")).toBeNull();
  rerender(<BrainContextPreview client={client} area={area} references={[{ ...note, revision: "c".repeat(64) }]} />);
  expect(screen.queryByLabelText("Pacote revisado")).not.toBeInTheDocument();
  expect(previewBrainContext).toHaveBeenCalledTimes(1);
});
it("invalidates an old preview when an Area is relinked under the same id", async () => {
  const previewBrainContext = vi.fn(async () => result);
  const client = { previewBrainContext } as unknown as ControlRoomClient;
  const { rerender } = render(<BrainContextPreview client={client} area={area} references={[note]} />);
  await userEvent.click(screen.getByRole("button", { name: "Revisar pacote de contexto" }));
  await waitFor(() => expect(screen.getByLabelText("Pacote revisado")).toBeInTheDocument());
  rerender(<BrainContextPreview client={client} area={{ ...area, path: "aurora-relinked" }} references={[note]} />);
  expect(screen.queryByLabelText("Pacote revisado")).not.toBeInTheDocument();
  expect(previewBrainContext).toHaveBeenCalledTimes(1);
});
it("does not request a cross-area or non-Markdown reference and limits selection", async () => {
  const previewBrainContext = vi.fn(async () => result);
  const client = { previewBrainContext } as unknown as ControlRoomClient;
  const { rerender } = render(<BrainContextPreview client={client} area={area} references={[{ ...note, areaId: "b" }]} />);
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
  rerender(<BrainContextPreview client={client} area={area} references={Array.from({ length: 4 }, (_, i) => ({ ...note, path: i + ".md" }))} />);
  expect(screen.getByRole("button", { name: "Revisar pacote de contexto" })).toBeDisabled();
  expect(previewBrainContext).not.toHaveBeenCalled();
});

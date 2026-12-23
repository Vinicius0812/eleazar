import { act, cleanup, render, renderHook, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditPolicyFields } from "./EditPolicyFields.js";
import { AutomaticEditHistory, groupAutomaticEdits } from "./AutomaticEditHistory.js";
import { TaskFollowUp } from "./TaskFollowUp.js";
import { useExecutionLaunch } from "./useExecutionLaunch.js";
import type { ControlRoomClient, ExecutionEvent } from "../services/contracts.js";
import { chooseOption, openOptions, selectValue } from "../test-utils/chooseOption.js";

afterEach(cleanup);
const event = (id: number, path: string, decision = "approved"): ExecutionEvent => ({ id: `event-${id}`, executionId: "run", sequence: id, createdAt: "2026-12-01T12:00:00Z", kind: "permission_auto_decision", payload: { locations: [path], decision, toolName: "Write", toolCallId: `tool-${id}`, reason: "Verificado no escopo", mode: "scope" } });

describe("Edit policy controls", () => {
  it("explains in plain words who approves edits, for how long and in which folders", async () => {
    const onChange = vi.fn(); const user = userEvent.setup();
    const view = render(<EditPolicyFields value="scope" onChange={onChange} busy={false} supportsScope roots={[{ name: "API", path: "C:\\P\\API" }, { name: "Web", path: "C:\\P\\Web" }]} worktree />);
    expect(selectValue(screen.getByRole("combobox", { name: "Aprovar edições" }))).toBe("scope");
    expect((await openOptions(user, screen.getByRole("combobox"))).map((option) => option.textContent)).toEqual(["Automático (padrão)", "Uma a uma"]);
    await user.keyboard("{Escape}");
    expect(screen.getByText(/O Eleazar aprova sozinho/)).toHaveTextContent("Vale só para esta rodada");
    expect(screen.queryByText(/Ampliação por caminho externo/)).not.toBeInTheDocument();
    expect(screen.queryByText(/ACP|raízes|allow_once|worktree/)).not.toBeInTheDocument();
    await user.click(screen.getByText("Pastas desta tarefa (2)")); expect(screen.getByText("C:\\P\\API")).toBeInTheDocument(); expect(screen.getByText(/cópia separada/)).toBeInTheDocument();
    await chooseOption(user, screen.getByRole("combobox"), "review"); expect(onChange).toHaveBeenCalledWith("review");
    view.rerender(<EditPolicyFields value="scope" onChange={onChange} busy={false} supportsScope="auto" />);
    expect(screen.getByText(/Se o Automático escolher o Claude/)).toHaveTextContent("os outros provedores seguem o próprio jeito");
  });

  it("resets the execution dialog to in-scope edits for a new turn", () => {
    const { result } = renderHook(() => useExecutionLaunch({} as ControlRoomClient, [], [], null, []));
    expect(result.current.editPolicy).toBe("scope"); expect(result.current.options()).toEqual({});
    act(() => result.current.setEditPolicy("review")); expect(result.current.options()).toEqual({ editPolicy: "review" });
    act(() => result.current.reset()); expect(result.current.editPolicy).toBe("scope"); expect(result.current.options()).toEqual({});
  });

  it("sends review for a follow-up, and a new round starts at the default", async () => {
    const onSend = vi.fn(); const user = userEvent.setup();
    const view = render(<TaskFollowUp key="turn-1" busy={false} resumesSession onSend={onSend} supportsScope />);
    await chooseOption(user, screen.getByRole("combobox"), "review");
    await user.type(screen.getByLabelText("Nova mensagem para o agente"), "Ajuste"); await user.click(screen.getByRole("button", { name: "Enviar" }));
    expect(onSend).toHaveBeenCalledWith("Ajuste", "review");
    view.rerender(<TaskFollowUp key="turn-2" busy={false} resumesSession onSend={onSend} supportsScope />);
    expect(selectValue(screen.getByRole("combobox"))).toBe("scope");
  });

  it("explains that a profile starts a fresh follow-up session and still controls edits", async () => {
    const user = userEvent.setup();
    render(<TaskFollowUp busy={false} resumesSession onSend={vi.fn()} policy={{ profile: "automatic", rules: { read: "allow", create: "allow", edit: "allow" }, paths: [] }} />);
    expect(screen.getByText(/sessão nova, com as permissões atuais/)).toBeInTheDocument();
    expect(screen.getByText(/As regras do perfil definem quando pedir aprovação/)).toBeInTheDocument();
    await chooseOption(user, screen.getByRole("combobox", { name: "Aprovar edições" }), "review");
    expect(screen.getByText(/Criações e edições permitidas também exigem aprovação/)).toBeInTheDocument();
  });

  it("groups automatic decisions by file with replay deduplication and leaves manual events separate", async () => {
    const repeated = event(1, "C:\\P\\a.ts");
    const events = [repeated, repeated, event(2, "c:/p/a.ts"), event(3, "C:\\P\\a.ts", "denied"), event(4, "C:\\P\\b.ts"), { ...event(5, "C:\\P\\a.ts"), kind: "permission_resolved" }];
    expect(groupAutomaticEdits(events).map((group) => [group.approved, group.denied])).toEqual([[2, 1], [1, 0]]);
    render(<AutomaticEditHistory events={events} />);
    const section = screen.getByRole("region", { name: "Decisões automáticas por arquivo" });
    expect(within(section).getByText("2 aprovada(s) uma vez · 1 negada(s)")).toBeInTheDocument();
    expect(within(section).getAllByText(/Auditoria/)).toHaveLength(2);
    await userEvent.click(within(section).getByText("Auditoria (3 pedido(s))"));
    expect(within(section).getAllByText("Aprovada automaticamente, uma vez", { exact: false })).toHaveLength(3);
  });
});

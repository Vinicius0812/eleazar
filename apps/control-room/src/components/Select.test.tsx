import { useState } from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { Select, type SelectOption } from "./Select.js";
import { chooseOption, selectValue } from "../test-utils/chooseOption.js";

const fruits: SelectOption[] = [
  { value: "apple", label: "Maçã" },
  { value: "banana", label: "Banana", description: "Amarela" },
  { value: "blueberry", label: "Blueberry", disabled: true },
  { value: "cherry", label: "Cereja" },
  { value: "coconut", label: "Coco" },
];

function Controlled({ onChange = () => undefined, ...rest }: { onChange?(value: string): void; searchable?: boolean; disabled?: boolean }) {
  const [value, setValue] = useState("banana");
  return <label>Fruta <Select options={fruits} value={value} onChange={(next) => { setValue(next); onChange(next); }} {...rest} /></label>;
}

describe("Select", () => {
  it("is a named, collapsed combobox showing the selected label", () => {
    render(<Controlled />);
    const trigger = screen.getByRole("combobox", { name: "Fruta" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveAttribute("aria-haspopup", "listbox");
    expect(trigger).toHaveTextContent("Banana");
    expect(screen.getByLabelText("Fruta")).toBe(trigger);
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("opens a listbox wired to the trigger, with the selected option marked", async () => {
    const user = userEvent.setup();
    render(<Controlled />);
    const trigger = screen.getByRole("combobox", { name: "Fruta" });
    await user.click(trigger);
    const listbox = screen.getByRole("listbox", { name: "Fruta" });
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(trigger).toHaveAttribute("aria-controls", listbox.id);
    const selected = within(listbox).getByRole("option", { selected: true });
    expect(selected).toHaveTextContent("Banana");
    expect(trigger).toHaveAttribute("aria-activedescendant", selected.id);
    expect(within(listbox).getByRole("option", { name: "Blueberry" })).toHaveAttribute("aria-disabled", "true");
  });

  it("selects with the mouse and closes", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Controlled onChange={onChange} />);
    await chooseOption(user, "Fruta", "Cereja");
    expect(onChange).toHaveBeenCalledWith("cherry");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(selectValue(screen.getByRole("combobox", { name: "Fruta" }))).toBe("cherry");
  });

  it("ignores clicks on disabled options", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Controlled onChange={onChange} />);
    await user.click(screen.getByRole("combobox", { name: "Fruta" }));
    await user.click(screen.getByRole("option", { name: "Blueberry" }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("listbox")).toBeInTheDocument();
  });

  it("moves with arrows (skipping disabled), Home and End, and selects with Enter", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Controlled onChange={onChange} />);
    const trigger = screen.getByRole("combobox", { name: "Fruta" });
    trigger.focus();
    await user.keyboard("{ArrowDown}");
    const active = () => document.getElementById(trigger.getAttribute("aria-activedescendant") ?? "");
    expect(active()).toHaveTextContent("Banana");
    await user.keyboard("{ArrowDown}");
    expect(active()).toHaveTextContent("Cereja");
    await user.keyboard("{ArrowUp}");
    expect(active()).toHaveTextContent("Banana");
    await user.keyboard("{End}");
    expect(active()).toHaveTextContent("Coco");
    await user.keyboard("{Home}");
    expect(active()).toHaveTextContent("Maçã");
    await user.keyboard("{Enter}");
    expect(onChange).toHaveBeenCalledWith("apple");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveFocus();
  });

  it("selects with Space and finds options by typing", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Controlled onChange={onChange} />);
    const trigger = screen.getByRole("combobox", { name: "Fruta" });
    trigger.focus();
    await user.keyboard(" ");
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    await user.keyboard("co");
    expect(document.getElementById(trigger.getAttribute("aria-activedescendant") ?? "")).toHaveTextContent("Coco");
    await new Promise((resolve) => setTimeout(resolve, 650));
    await user.keyboard(" ");
    expect(onChange).toHaveBeenCalledWith("coconut");
  });

  it("type-ahead ignores accents", async () => {
    const user = userEvent.setup();
    render(<Controlled />);
    const trigger = screen.getByRole("combobox", { name: "Fruta" });
    trigger.focus();
    await user.keyboard("{ArrowDown}");
    await user.keyboard("maca");
    expect(document.getElementById(trigger.getAttribute("aria-activedescendant") ?? "")).toHaveTextContent("Maçã");
  });

  it("closes on Escape without changing the value and returns focus to the trigger", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Controlled onChange={onChange} />);
    const trigger = screen.getByRole("combobox", { name: "Fruta" });
    await user.click(trigger);
    await user.keyboard("{ArrowDown}{Escape}");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("closes on Tab and on a click outside", async () => {
    const user = userEvent.setup();
    render(<><Controlled /><button type="button">Fora</button></>);
    const trigger = screen.getByRole("combobox", { name: "Fruta" });
    await user.click(trigger);
    await user.tab();
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    await user.click(trigger);
    await user.click(screen.getByRole("button", { name: "Fora" }));
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("does not open when disabled", async () => {
    const user = userEvent.setup();
    render(<Controlled disabled />);
    const trigger = screen.getByRole("combobox", { name: "Fruta" });
    expect(trigger).toBeDisabled();
    await user.click(trigger);
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("filters with the search field and keeps keyboard selection", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Controlled searchable onChange={onChange} />);
    await user.click(screen.getByRole("combobox", { name: "Fruta" }));
    const search = screen.getByRole("searchbox", { name: "Filtrar opções" });
    expect(search).toHaveFocus();
    await user.type(search, "ce");
    expect(screen.getAllByRole("option").map((item) => item.textContent)).toEqual(["Cereja"]);
    await user.keyboard("{Enter}");
    expect(onChange).toHaveBeenCalledWith("cherry");
    await user.click(screen.getByRole("combobox", { name: "Fruta" }));
    await user.type(screen.getByRole("searchbox"), "zzz");
    expect(screen.getByText("Nada encontrado.")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.getByRole("combobox", { name: "Fruta" })).toHaveFocus();
  });

  it("sends its value through FormData with name and defaultValue", async () => {
    const user = userEvent.setup();
    let data: FormData | null = null;
    render(<form aria-label="Pedido" onSubmit={(event) => { event.preventDefault(); data = new FormData(event.currentTarget); }}>
      <label>Prioridade <Select name="priority" defaultValue="normal" options={[{ value: "high", label: "Alta" }, { value: "normal", label: "Normal" }]} /></label>
      <button>Enviar</button>
    </form>);
    await user.click(screen.getByRole("button", { name: "Enviar" }));
    expect(data!.get("priority")).toBe("normal");
    await chooseOption(user, "Prioridade", "high");
    await user.click(screen.getByRole("button", { name: "Enviar" }));
    expect(data!.get("priority")).toBe("high");
  });

  it("defaults to the first enabled option like a native select, or shows the placeholder", () => {
    render(<>
      <Select aria-label="Sem padrão" options={fruits} />
      <Select aria-label="Vazio" value={"" as string} placeholder="Escolha" options={fruits} />
    </>);
    expect(screen.getByRole("combobox", { name: "Sem padrão" })).toHaveTextContent("Maçã");
    expect(screen.getByRole("combobox", { name: "Vazio" })).toHaveTextContent("Escolha");
  });

  it("groups options and renders a custom chip trigger", async () => {
    const user = userEvent.setup();
    render(<Select aria-label="Projeto" variant="chip" value="a" renderTrigger={(selected) => <span>Chip {selected?.label}</span>}
      options={[{ value: "a", label: "Alfa", group: "Recentes" }, { value: "b", label: "Beta", group: "Todos" }]} />);
    const trigger = screen.getByRole("combobox", { name: "Projeto" });
    expect(trigger).toHaveTextContent("Chip Alfa");
    await user.click(trigger);
    expect(screen.getByRole("group", { name: "Recentes" })).toHaveTextContent("Alfa");
    expect(screen.getByRole("group", { name: "Todos" })).toHaveTextContent("Beta");
  });

  it("opens inside an open dialog so the list is not hidden behind the top layer", async () => {
    const user = userEvent.setup();
    render(<dialog open><Select aria-label="Dentro" options={fruits} /></dialog>);
    await user.click(screen.getByRole("combobox", { name: "Dentro" }));
    expect(screen.getByRole("listbox").closest("dialog")).not.toBeNull();
  });
});

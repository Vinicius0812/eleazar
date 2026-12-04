import { screen, within } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";

/**
 * Opens a combobox from components/Select and clicks one of its options: the replacement for
 * `userEvent.selectOptions` on the native selects the app used before.
 *
 * `combobox` is the trigger element or its accessible name; `option` is the option's value or its
 * visible label.
 */
export async function chooseOption(user: Pick<UserEvent, "click">, combobox: HTMLElement | string | RegExp, option: string | RegExp) {
  const trigger = typeof combobox === "string" || combobox instanceof RegExp
    ? await screen.findByRole("combobox", { name: combobox })
    : combobox;
  if (trigger.getAttribute("aria-expanded") !== "true") await user.click(trigger);
  const listbox = document.getElementById(trigger.getAttribute("aria-controls") ?? "");
  if (!listbox) throw new Error(`The list of ${trigger.getAttribute("aria-label") ?? "the combobox"} did not open.`);
  const options = within(listbox).getAllByRole("option");
  const match = options.find((item) => typeof option === "string"
    ? item.dataset.value === option || item.textContent?.trim() === option || within(item).queryByText(option, { exact: true }) !== null
    : option.test(item.textContent ?? ""));
  if (!match) throw new Error(`No option ${String(option)} in [${options.map((item) => item.dataset.value).join(", ")}].`);
  await user.click(match);
}

/** The value of a Select trigger, as `toHaveValue` gave for a native select. */
export const selectValue = (trigger: HTMLElement) => trigger.getAttribute("data-value");

/** Opens a Select (if closed) and returns its options, for checking what it offers. */
export async function openOptions(user: Pick<UserEvent, "click">, trigger: HTMLElement): Promise<HTMLElement[]> {
  if (trigger.getAttribute("aria-expanded") !== "true") await user.click(trigger);
  const listbox = document.getElementById(trigger.getAttribute("aria-controls") ?? "");
  return listbox ? within(listbox).queryAllByRole("option") : [];
}

import type { QuotaWindow } from "./automations.js";

/** The last windows an account reported. */
export interface AccountReading { at: number; windows: readonly QuotaWindow[] }
export interface AccountQuota {
  /** Of the tightest window still in force. Null when none is. */
  usedPercent: number | null;
  resetAt: string | null;
  /** The windows still in force. */
  windows: QuotaWindow[];
  /** An exhausted window should have renewed, but no later reading confirmed it. */
  unconfirmed: boolean;
}

/** How long a window without a known renewal is trusted, and how often a reading is refreshed. */
export const quotaFreshMs = 10 * 60_000;

/** The windows every call spends. Limits of one specific model do not block the others. */
export function accountReading(windows: readonly QuotaWindow[], at: number): AccountReading {
  const named = (name: string) => windows.filter((item) => item.name === name || item.name.startsWith(`${name}, `));
  const general = [named("conta"), named("codex"), windows].find((items) => items.length) ?? [];
  // A renewal that had already passed when it was read says nothing.
  return { at, windows: general.map((item) => ({ ...item, resetAt: item.resetAt !== null && Date.parse(item.resetAt) > at ? item.resetAt : null })) };
}

const passed = ({ resetAt }: QuotaWindow, now: number) => resetAt !== null && Date.parse(resetAt) <= now;

/**
 * Until a window renews, its use can only grow, so an old reading is still a minimum. After that it is unknown: the
 * balance is never presumed to be back.
 */
export function currentQuota({ at, windows }: AccountReading, now: number): AccountQuota {
  const inForce = windows.filter((item) => item.resetAt === null ? now - at < quotaFreshMs : !passed(item, now));
  // Between two exhausted windows, the one that renews last is the one that holds the account.
  const tightest = inForce.reduce<QuotaWindow | null>((worst, item) => {
    if (!worst) return item;
    const [left, right] = [Math.min(100, item.usedPercent), Math.min(100, worst.usedPercent)];
    return left > right || (left === right && (item.resetAt ?? "") > (worst.resetAt ?? "")) ? item : worst;
  }, null);
  return { usedPercent: tightest?.usedPercent ?? null, resetAt: tightest?.resetAt ?? null, windows: [...inForce],
    unconfirmed: windows.some((item) => item.usedPercent >= 100 && !inForce.includes(item)) };
}

/** Whether a new reading could change what is known. */
export function needsReading(reading: AccountReading | null, now: number): boolean {
  return !reading || now - reading.at >= quotaFreshMs || reading.windows.some((item) => item.usedPercent >= 100 || passed(item, now));
}

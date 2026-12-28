/** Schedules are wall-clock times in an IANA time zone. No Node APIs here: the interface can preview them with the same code. */
export type AutomationSchedule =
  | { type: "once"; date: string; time: string; timeZone: string }
  | { type: "daily"; time: string; timeZone: string }
  /** ISO weekday: 1 is Monday, 7 is Sunday. */
  | { type: "weekly"; weekday: number; time: string; timeZone: string }
  | { type: "custom"; weekdays: number[]; times: string[]; timeZone: string };

export const maxCustomTimes = 24;
const dayMs = 86_400_000;
const fields: Record<AutomationSchedule["type"], readonly string[]> = {
  once: ["date", "time"], daily: ["time"], weekly: ["weekday", "time"], custom: ["weekdays", "times"]
};

const isTime = (value: unknown): value is string => typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
const isWeekday = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 7;
const isDate = (value: unknown): value is string => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const at = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === value;
};

/** Fixed offsets such as "-03:00" are refused: they would ignore daylight saving time. */
export function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 64 || !/^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(value)) return false;
  try { formatter(value); return true; } catch { return false; }
}

/** Strict: an unknown field could be a rule this version does not follow. */
export function parseSchedule(input: unknown): AutomationSchedule {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Informe o horário da automação.");
  const value = input as Record<string, unknown>;
  const { type, timeZone } = value;
  if (type !== "once" && type !== "daily" && type !== "weekly" && type !== "custom") throw new Error("Tipo de horário inválido. Use once, daily, weekly ou custom.");
  if (Object.keys(value).some((key) => key !== "type" && key !== "timeZone" && !fields[type].includes(key))) throw new Error("O horário contém campos desconhecidos.");
  if (!isTimeZone(timeZone)) throw new Error("Informe um fuso IANA válido, como America/Sao_Paulo.");
  if (type === "custom") {
    const { weekdays, times } = value;
    if (!Array.isArray(weekdays) || !weekdays.length || !weekdays.every(isWeekday)) throw new Error("Informe ao menos um dia da semana, de 1 (segunda) a 7 (domingo).");
    if (!Array.isArray(times) || !times.length || times.length > maxCustomTimes || !times.every(isTime)) throw new Error(`Informe de 1 a ${maxCustomTimes} horários no formato HH:MM.`);
    return { type, weekdays: [...new Set(weekdays)].sort((a, b) => a - b), times: [...new Set(times)].sort(), timeZone };
  }
  const { time } = value;
  if (!isTime(time)) throw new Error("Informe o horário no formato HH:MM.");
  if (type === "daily") return { type, time, timeZone };
  if (type === "weekly") {
    if (!isWeekday(value.weekday)) throw new Error("Informe o dia da semana, de 1 (segunda) a 7 (domingo).");
    return { type, weekday: value.weekday, time, timeZone };
  }
  if (!isDate(value.date)) throw new Error("Informe uma data válida no formato AAAA-MM-DD.");
  return { type, date: value.date, time, timeZone };
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let found = formatters.get(timeZone);
  if (!found) {
    found = new Intl.DateTimeFormat("en-US", { timeZone, calendar: "gregory", numberingSystem: "latn", hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    formatters.set(timeZone, found);
  }
  return found;
}

/** The wall clock of the zone at this instant, written as if it were UTC. */
function wallAt(instant: number, timeZone: string): number {
  const parts: Record<string, number> = {};
  for (const { type, value } of formatter(timeZone).formatToParts(instant)) if (type !== "literal") parts[type] = Number(value);
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
}

/**
 * The single instant of a wall-clock time. When clocks go back and the time happens twice, the first one counts.
 * When they go forward and it does not exist, it moves by the size of the gap (02:30 becomes 03:30).
 */
export function resolveWallTime(date: string, time: string, timeZone: string): Date {
  const wall = Date.parse(`${date}T${time}:00.000Z`);
  const offset = (instant: number) => wallAt(instant, timeZone) - instant;
  const before = wall - offset(wall - dayMs);
  const after = wall - offset(wall + dayMs);
  const valid = [before, after].filter((instant) => wallAt(instant, timeZone) === wall);
  return new Date(valid.length ? Math.min(...valid) : before);
}

export function localDate(at: Date, timeZone: string): string {
  return new Date(wallAt(Math.floor(at.getTime() / 1_000) * 1_000, timeZone)).toISOString().slice(0, 10);
}

/** First instant of the day of `at` in the zone. */
export function startOfLocalDay(at: Date, timeZone: string): Date {
  return resolveWallTime(localDate(at, timeZone), "00:00", timeZone);
}

/** Instants in (after, until], in order and without repetition. Stops near `limit`, so a long absence stays cheap. */
export function occurrences(schedule: AutomationSchedule, after: Date, until: Date, limit = 1_000): Date[] {
  const inside = (at: number) => at > after.getTime() && at <= until.getTime();
  if (schedule.type === "once") {
    const at = resolveWallTime(schedule.date, schedule.time, schedule.timeZone);
    return inside(at.getTime()) ? [at] : [];
  }
  const { timeZone } = schedule;
  const times = schedule.type === "custom" ? schedule.times : [schedule.time];
  const weekdays = schedule.type === "custom" ? schedule.weekdays : schedule.type === "weekly" ? [schedule.weekday] : null;
  const found = new Set<number>();
  const last = Date.parse(`${localDate(until, timeZone)}T00:00:00.000Z`) + dayMs;
  // One day of margin on each side: a time inside a clock change can land on the next day.
  for (let day = Date.parse(`${localDate(after, timeZone)}T00:00:00.000Z`) - dayMs; day <= last && found.size <= limit; day += dayMs) {
    if (weekdays && !weekdays.includes(new Date(day).getUTCDay() || 7)) continue;
    const date = new Date(day).toISOString().slice(0, 10);
    for (const time of times) {
      const at = resolveWallTime(date, time, timeZone).getTime();
      if (inside(at)) found.add(at);
    }
  }
  return [...found].sort((a, b) => a - b).slice(0, limit).map((at) => new Date(at));
}

/** The first instant after `after`; null when a single run has already passed. */
export function nextOccurrence(schedule: AutomationSchedule, after: Date): Date | null {
  const until = schedule.type === "once" ? new Date(8.64e15) : new Date(after.getTime() + 9 * dayMs);
  return occurrences(schedule, after, until)[0] ?? null;
}

import { describe, expect, it } from "vitest";

import { nextOccurrence, occurrences, parseSchedule, startOfLocalDay, type AutomationSchedule } from "../src/core/automation-schedule.js";
import { assessQuota, defaultAutomationLimits, parseAutomation } from "../src/core/automations.js";
import { codexQuotaWindows } from "../src/control-room/provider-status.js";

const newYork = "America/New_York";
const next = (schedule: AutomationSchedule, after: string) => nextOccurrence(schedule, new Date(after))?.toISOString() ?? null;
const between = (schedule: AutomationSchedule, after: string, until: string, limit?: number) =>
  occurrences(schedule, new Date(after), new Date(until), limit).map((at) => at.toISOString());

describe("horários das automações", () => {
  it("calcula cada tipo no fuso escolhido, sempre depois do instante dado", () => {
    const daily: AutomationSchedule = { type: "daily", time: "09:00", timeZone: "America/Sao_Paulo" };
    expect(next(daily, "2026-03-10T11:59:59.000Z")).toBe("2026-03-10T12:00:00.000Z");
    expect(next(daily, "2026-03-10T12:00:00.000Z")).toBe("2026-03-11T12:00:00.000Z");
    // 2026-03-10 is a Tuesday.
    const weekly: AutomationSchedule = { type: "weekly", weekday: 2, time: "09:00", timeZone: "UTC" };
    expect(next(weekly, "2026-03-10T08:00:00.000Z")).toBe("2026-03-10T09:00:00.000Z");
    expect(next(weekly, "2026-03-10T09:00:00.000Z")).toBe("2026-03-17T09:00:00.000Z");
    const custom: AutomationSchedule = { type: "custom", weekdays: [1, 7], times: ["08:00", "20:00"], timeZone: "UTC" };
    expect(between(custom, "2026-03-10T00:00:00.000Z", "2026-03-16T12:00:00.000Z"))
      .toEqual(["2026-03-15T08:00:00.000Z", "2026-03-15T20:00:00.000Z", "2026-03-16T08:00:00.000Z"]);
    const once: AutomationSchedule = { type: "once", date: "2026-12-31", time: "23:30", timeZone: "Asia/Tokyo" };
    expect(next(once, "2026-01-01T00:00:00.000Z")).toBe("2026-12-31T14:30:00.000Z");
    expect(next(once, "2026-12-31T14:30:00.000Z")).toBeNull();
  });

  it("um horário inexistente na mudança de relógio avança pelo tamanho do salto", () => {
    const daily: AutomationSchedule = { type: "daily", time: "02:30", timeZone: newYork };
    expect(between(daily, "2026-03-07T12:00:00.000Z", "2026-03-09T12:00:00.000Z")).toEqual(["2026-03-08T07:30:00.000Z", "2026-03-09T06:30:00.000Z"]);
    // 02:30 lands on 03:30: the two times are the same instant, so there is one run.
    const both: AutomationSchedule = { type: "custom", weekdays: [7], times: ["02:30", "03:30"], timeZone: newYork };
    expect(between(both, "2026-03-08T00:00:00.000Z", "2026-03-09T00:00:00.000Z")).toEqual(["2026-03-08T07:30:00.000Z"]);
  });

  it("um horário repetido na volta do relógio conta só a primeira vez", () => {
    const daily: AutomationSchedule = { type: "daily", time: "01:30", timeZone: newYork };
    expect(between(daily, "2026-11-01T00:00:00.000Z", "2026-11-02T12:00:00.000Z")).toEqual(["2026-11-01T05:30:00.000Z", "2026-11-02T06:30:00.000Z"]);
    expect(next(daily, "2026-11-01T05:30:00.000Z")).toBe("2026-11-02T06:30:00.000Z");
  });

  it("limita a contagem de uma ausência longa e acha o começo do dia local", () => {
    expect(between({ type: "daily", time: "09:00", timeZone: "UTC" }, "2000-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", 50)).toHaveLength(50);
    expect(startOfLocalDay(new Date("2026-03-10T02:00:00.000Z"), "America/Sao_Paulo").toISOString()).toBe("2026-03-09T03:00:00.000Z");
  });

  it("normaliza e recusa entradas inválidas", () => {
    expect(parseSchedule({ type: "custom", weekdays: [5, 1, 5], times: ["18:00", "08:00", "18:00"], timeZone: "UTC" }))
      .toEqual({ type: "custom", weekdays: [1, 5], times: ["08:00", "18:00"], timeZone: "UTC" });
    for (const input of [null, [], {}, { type: "hourly", timeZone: "UTC" }, { type: "daily", time: "24:00", timeZone: "UTC" }, { type: "daily", time: "9:00", timeZone: "UTC" },
      { type: "daily", time: "09:00" }, { type: "daily", time: "09:00", timeZone: "Marte/Base" }, { type: "daily", time: "09:00", timeZone: "-03:00" },
      { type: "daily", time: "09:00", timeZone: "UTC", weekday: 1 }, { type: "weekly", weekday: 0, time: "09:00", timeZone: "UTC" },
      { type: "once", date: "2026-02-30", time: "09:00", timeZone: "UTC" }, { type: "custom", weekdays: [], times: ["09:00"], timeZone: "UTC" },
      { type: "custom", weekdays: [1], times: [], timeZone: "UTC" }]) expect(() => parseSchedule(input)).toThrow();
  });
});

describe("definição e cota", () => {
  const base = { name: "Análise", projectId: "p", directoryId: "d", prompt: "Analise", provider: "codex", model: "m", schedule: { type: "daily", time: "09:00", timeZone: "UTC" } };

  it("aplica os padrões, edita por partes e não leva o modelo para outro provedor", () => {
    const created = parseAutomation(base);
    expect(created).toMatchObject({ description: "", limits: { maxRunsPerDay: 5, maxConsecutiveFailures: 3, minQuotaPercent: 15, permissionTimeoutMinutes: 5, allowUnverifiedQuota: false } });
    expect(parseAutomation({ limits: { maxRunsPerDay: 2 } }, created)).toEqual({ ...created, limits: { ...defaultAutomationLimits, maxRunsPerDay: 2 } });
    expect(parseAutomation({ provider: "claude" }, created)).toMatchObject({ provider: "claude", model: null });
    expect(() => parseAutomation({ projectId: "outro" }, created)).toThrow("não pode mudar");
  });

  it("deixa o contexto reduzido desligado, mantém a escolha em edições parciais e não a leva para outro provedor", () => {
    expect(parseAutomation(base).lean).toBe(false);
    const lean = parseAutomation({ ...base, lean: true });
    expect(parseAutomation({ name: "Outra" }, lean).lean).toBe(true);
    expect(parseAutomation({ lean: false }, lean).lean).toBe(false);
    expect(parseAutomation({ provider: "claude" }, lean).lean).toBe(false);
    for (const value of ["sim", 1, null]) expect(() => parseAutomation({ ...base, lean: value })).toThrow("lean");
  });

  it("recusa campos que ampliariam a execução e limites fora da faixa", () => {
    for (const extra of [{ areaId: "a" }, { editPolicy: "scope" }, { mode: "standard" }, { skillIds: [] }, { status: "active" }]) expect(() => parseAutomation({ ...base, ...extra })).toThrow("Campo não aceito");
    for (const limits of [{ maxRunsPerDay: 0 }, { maxRunsPerDay: 1.5 }, { minQuotaPercent: 100 }, { permissionTimeoutMinutes: 0 }, { allowUnverifiedQuota: "sim" }, { outro: 1 }]) {
      expect(() => parseAutomation({ ...base, limits })).toThrow();
    }
    expect(() => parseAutomation({ ...base, provider: "auto" })).toThrow("não aceita modelo fixo");
    expect(() => parseAutomation({ ...base, prompt: " " })).toThrow("prompt");
  });

  it("exige a reserva em todas as janelas e não confia em leitura ausente", () => {
    const window = (usedPercent: number) => ({ name: "janela", usedPercent, resetAt: null, durationMinutes: null });
    const limits = defaultAutomationLimits;
    expect(assessQuota("X", { windows: [window(85), window(10)], budgetUsedPercent: null }, limits)).toBeNull();
    expect(assessQuota("X", { windows: [window(10), window(85.1)], budgetUsedPercent: null }, limits)?.code).toBe("quota");
    expect(assessQuota("X", { windows: [window(10)], budgetUsedPercent: 90 }, limits)?.code).toBe("quota");
    expect(assessQuota("X", { windows: null, budgetUsedPercent: 1 }, limits)?.code).toBe("quota_unverified");
    expect(assessQuota("X", { windows: null, budgetUsedPercent: null }, { ...limits, allowUnverifiedQuota: true })).toBeNull();
    expect(assessQuota("X", { windows: null, budgetUsedPercent: 90 }, { ...limits, allowUnverifiedQuota: true })?.code).toBe("quota");
  });

  it("lê as janelas curta e longa de todos os limites do Codex; uma ilegível invalida a leitura", () => {
    const primary = { usedPercent: 10, windowDurationMins: 300, resetsAt: 1_800_000_000 };
    expect(codexQuotaWindows({ rateLimits: { primary, secondary: { usedPercent: 92 } }, rateLimitsByLimitId: { outro: { primary, secondary: null } } })?.map(({ usedPercent }) => usedPercent).sort())
      .toEqual([10, 10, 92]);
    expect(codexQuotaWindows({ rateLimits: { primary, secondary: { usedPercent: "?" } } })).toBeNull();
    expect(codexQuotaWindows({ rateLimits: {} })).toBeNull();
    expect(codexQuotaWindows(null)).toBeNull();
  });
});

import { consumptionCenter } from "./consumption-center.js";
import {
  centerDimensions, type CenterBucket, type CenterDimension, type CenterFigures, type CenterFilter, type CenterGroup, type CenterPeriod, type CenterRange, type CenterUnit,
  type ConsumptionCenter
} from "./consumption-center-types.js";
import { consumptionTokenFields } from "./consumption.js";

export const exportFormats = ["csv", "json"] as const;
export type ExportFormat = (typeof exportFormats)[number];

/** Stable contract: a field is only added. Renaming or removing one, or changing its meaning, needs another `formatVersion`. */
export interface ConsumptionExport {
  format: "eleazar.consumption";
  formatVersion: 1;
  exportedAt: string;
  reading: ConsumptionCenter["reading"];
  period: CenterPeriod;
  /** `until` is not included. Null for the whole history. */
  range: CenterRange | null;
  previousRange: CenterRange | null;
  /** Only the ones in use, in the order of `centerDimensions`. */
  filters: Partial<Record<CenterDimension, string>>;
  groupBy: CenterDimension;
  totals: CenterFigures;
  previous: CenterFigures | null;
  timeline: { unit: CenterUnit; undated: number; buckets: CenterBucket[] };
  /** Every group of the period, without the limit of the page. A group that only existed in the previous period is not one. */
  groups: CenterGroup[];
}

/** What the page shows under the same filters, with every group. Costs and budgets are left out. */
export function consumptionExport(store: Parameters<typeof consumptionCenter>[0], filter: CenterFilter, now = new Date()): ConsumptionExport {
  // Without `consumptionPlan`, the insights are not calculated.
  const source: Parameters<typeof consumptionCenter>[0] = { readConsumptionFacts: (limits) => store.readConsumptionFacts(limits), consumptionNames: (dimension, ids) => store.consumptionNames(dimension, ids),
    getProject: (id) => store.getProject(id), getArea: (id) => store.getArea(id), getAgentProfile: (id) => store.getAgentProfile(id) };
  const { readAt, reading, period, range, previousRange, totals, previous, timeline, group } = consumptionCenter(source, filter, now, Number.POSITIVE_INFINITY);
  return {
    format: "eleazar.consumption", formatVersion: 1, exportedAt: readAt, reading, period, range, previousRange,
    filters: Object.fromEntries(centerDimensions.flatMap((name) => filter[name] === undefined ? [] : [[name, filter[name]]])) as ConsumptionExport["filters"],
    groupBy: group.by, totals, previous, timeline: { unit: timeline.unit, undated: timeline.undated, buckets: timeline.buckets }, groups: group.items
  };
}

export const consumptionJson = (data: ConsumptionExport): string => `${JSON.stringify(data, null, 2)}\n`;

/**
 * A text that a spreadsheet can only read as text. Names and models come from outside, so a formula could be typed in
 * them. The apostrophe also goes after separators and quotes: a program that splits the line in another way would
 * otherwise start a cell there.
 */
export function csvText(value: string): string {
  const safe = value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/(^|[,;|"'])([\s\u200b-\u200f\u2060]*)(?=[=+\-@＝＋－＠])/g, "$1'$2");
  return `"${safe.replaceAll('"', '""')}"`;
}

const figureColumns = (figures: CenterFigures | null) => [figures?.calls, figures?.notStarted, figures?.pending, figures?.withoutTotal,
  ...consumptionTokenFields.flatMap((field) => [figures?.tokens[field].total, figures?.tokens[field].reported])];
const figureNames = ["calls", "notStarted", "pending", "withoutTotal", ...consumptionTokenFields.flatMap((field) => [field, `${field}Reported`])];
export const csvColumns: readonly string[] = ["groupBy", "key", "label", "reading", "period", "since", "until", "filters", ...figureNames,
  ...figureNames.map((name) => `previous${name[0]!.toUpperCase()}${name.slice(1)}`)];

/**
 * One line per group. An empty cell was not reported, and zero is a reported zero. There is no line of totals, so adding
 * up a column never counts twice. BOM and semicolon because that is what Excel in Portuguese opens without an import.
 */
export function consumptionCsv(data: ConsumptionExport): string {
  const shared = [data.reading, data.period, data.range?.since ?? "", data.range?.until ?? "", new URLSearchParams(data.filters).toString()];
  const lines = data.groups.map(({ key, label, figures, previous }) => [
    ...[data.groupBy, key, label ?? "", ...shared].map(csvText), ...[...figureColumns(figures), ...figureColumns(previous)].map((value) => value ?? "")
  ].join(";"));
  return `\ufeff${[csvColumns.map(csvText).join(";"), ...lines].join("\r\n")}\r\n`;
}

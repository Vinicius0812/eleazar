import { consumptionTokenFields, consumptionTokens, hasTokens, type ConsumptionRecord } from "../src/core/consumption.js";
import type { TokenUsage } from "../src/core/contracts.js";

/** `not_reported`: the provider informed nothing, and the record says so instead of showing zero. */
export type UsageComparison = "matches" | "not_reported" | "differs";

/** One prompt must leave exactly one closed record, with the same figures the provider informed. */
export function compareUsage(usage: TokenUsage | null, records: readonly Pick<ConsumptionRecord, "tokens" | "coverage" | "state">[]): UsageComparison {
  const [record] = records;
  if (records.length !== 1 || !record || record.state === "running") return "differs";
  const informed = consumptionTokens(usage);
  if (consumptionTokenFields.some((field) => informed[field] !== record.tokens[field])) return "differs";
  if (hasTokens(informed)) return "matches";
  return record.coverage === "unavailable" ? "not_reported" : "differs";
}

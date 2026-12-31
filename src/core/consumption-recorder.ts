import { randomUUID } from "node:crypto";

import { callConsumption, startedCallConsumption, type ConsumptionCall, type ConsumptionRecord, type ConsumptionSink } from "./consumption.js";
import type { AgentAdapter, AgentRunRequest, AgentRunResult, AgentUpdate, ProviderName } from "./contracts.js";
import type { Orchestrator, OrchestratorRun } from "./orchestrator.js";
import { describeError } from "./pending-writes.js";

export type RecordedCall = Pick<ConsumptionCall, "origin" | "projectId" | "areaId" | "links"> & {
  /** Only when the caller already has a unique id for this attempt, such as its reservation. Never reuse one. */
  callId?: string;
};
type Warn = (message: string) => void;

/** Model the session announced as active. Null when it has no model selector. */
function announcedModel({ kind, payload }: AgentUpdate): string | null {
  if (kind !== "session_ready" || !Array.isArray(payload.configOptions)) return null;
  const options = (payload.configOptions as Array<Record<string, unknown> | null>).filter((item) => item?.type === "select");
  const model = options.find((item) => item?.id === "model") ?? options.find((item) => item?.category === "model");
  return typeof model?.currentValue === "string" ? model.currentValue : null;
}

/**
 * Consumption of one call that has no other record: written as running right before it is sent and closed with the same
 * id. A refusal before sending records nothing. Failing to write warns once and never changes the call.
 */
class CallRecorder {
  readonly #callId: string;
  #sent: { provider: ProviderName; at: string } | null = null;
  #warned = false;

  constructor(private readonly sink: ConsumptionSink, private readonly call: RecordedCall, private model: string | null, private readonly warn: Warn) {
    this.#callId = call.callId ?? randomUUID();
  }

  sending(provider: ProviderName): void {
    if (this.#sent) return;
    this.#sent = { provider, at: new Date().toISOString() };
    this.#write(startedCallConsumption({ ...this.call, callId: this.#callId, model: this.model, startedAt: this.#sent.at }, provider));
  }

  observe(update: AgentUpdate): void { this.model = announcedModel(update) ?? this.model; }

  finished(result: Pick<AgentRunResult, "provider" | "status" | "durationMs" | "usage">, aborted: boolean): void {
    const finishedAt = new Date().toISOString();
    this.#write(callConsumption({ ...this.call, callId: this.#callId, model: this.model, startedAt: this.#sent?.at ?? finishedAt, finishedAt,
      cancelled: aborted && result.status !== "success" }, result));
  }

  /** The call ended with an exception. Nothing to record when it was never sent. */
  threw(aborted: boolean): void {
    if (this.#sent) this.finished({ provider: this.#sent.provider, status: "error", durationMs: Date.now() - Date.parse(this.#sent.at) }, aborted);
  }

  #write(record: ConsumptionRecord): void {
    try { this.sink.record([record]); }
    catch (error) {
      if (!this.#warned) this.warn(`O consumo desta chamada não foi gravado: ${describeError(error)}`);
      this.#warned = true;
    }
  }
}

/** Nothing was sent yet, so a refusal here leaves no record. */
function assertBudget(sink: ConsumptionSink, provider: ProviderName, call: RecordedCall): void {
  const refusal = sink.refusal?.({ provider, projectId: call.projectId ?? null });
  if (refusal) throw new Error(refusal);
}

/** Routes and runs one turn, recording its consumption when there is a sink. */
export async function runRecorded(orchestrator: Pick<Orchestrator, "run">, request: AgentRunRequest, provider: ProviderName | undefined,
  call: RecordedCall, sink: ConsumptionSink | undefined, warn: Warn = console.warn): Promise<OrchestratorRun> {
  if (!sink) return orchestrator.run(request, provider);
  const recorder = new CallRecorder(sink, call, request.model ?? null, warn);
  const { onUpdate, onDispatch } = request;
  try {
    const outcome = await orchestrator.run({ ...request,
      onDispatch: (selected) => { assertBudget(sink, selected, call); recorder.sending(selected); onDispatch?.(selected); },
      onUpdate: (update) => { recorder.observe(update); onUpdate?.(update); }
    }, provider);
    recorder.finished(outcome.result, request.signal?.aborted === true);
    return outcome;
  } catch (error) {
    recorder.threw(request.signal?.aborted === true);
    throw error;
  }
}

/** The same for a caller that already chose the adapter. `cancel` is the operator's signal, when the request carries a wider one. */
export async function runAdapterRecorded(adapter: Pick<AgentAdapter, "provider" | "run">, request: AgentRunRequest,
  call: RecordedCall, sink: ConsumptionSink | undefined, cancel: AbortSignal | undefined = request.signal, warn: Warn = console.warn): Promise<AgentRunResult> {
  if (!sink) return adapter.run(request);
  assertBudget(sink, adapter.provider, call);
  const recorder = new CallRecorder(sink, call, request.model ?? null, warn);
  const { onUpdate } = request;
  recorder.sending(adapter.provider);
  try {
    const result = await adapter.run({ ...request, onUpdate: (update) => { recorder.observe(update); onUpdate?.(update); } });
    recorder.finished(result, cancel?.aborted === true);
    return result;
  } catch (error) {
    recorder.threw(cancel?.aborted === true);
    throw error;
  }
}

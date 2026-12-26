import { useState } from "react";

import { Select } from "./Select.js";
import { hostReadError } from "./UsageHistory.js";
import { feedbackRatings } from "../../../../src/core/routing-intelligence-types.js";
import type { ControlRoomClient, ExecutionFeedback, FeedbackRating } from "../services/contracts.js";

export const ratingLabel: Record<FeedbackRating, string> = { excellent: "Excelente", good: "Boa", regular: "Regular", poor: "Ruim", rework: "Precisou de retrabalho" };

/** The operator's opinion of one finished execution. Use a key by execution: the first value comes from the reading. */
export function ExecutionRating({ client, executionId, feedback, label, onSaved }: {
  client: ControlRoomClient; executionId: string; feedback: ExecutionFeedback | null; label: string; onSaved?(): void;
}) {
  const [rating, setRating] = useState<FeedbackRating | "">(feedback?.rating ?? "");
  const [state, setState] = useState<"idle" | "saving" | "saved">("idle");
  const [error, setError] = useState("");
  if (!client.rateExecution) return null;

  async function save(next: FeedbackRating | "") {
    setState("saving");
    setError("");
    try {
      const saved = await client.rateExecution!(executionId, next || null);
      setRating(saved.feedback?.rating ?? "");
      setState("saved");
      onSaved?.();
    } catch (reason) {
      setError(hostReadError(reason, "Não foi possível salvar a avaliação."));
      setState("idle");
    }
  }
  return <div className="execution-rating">
    <Select aria-label={label} size="compact" value={rating} disabled={state === "saving"}
      options={[{ value: "", label: "Sem avaliação" }, ...feedbackRatings.map((value) => ({ value, label: ratingLabel[value] }))]}
      onChange={(next) => void save(next)} />
    {state === "saved" && <span role="status">Avaliação salva.</span>}
    {error && <span role="alert">{error}</span>}
  </div>;
}

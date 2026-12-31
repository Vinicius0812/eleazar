import { statusError } from "../../core/errors.js";
import { streamEvents } from "../event-stream.js";
import { json, readBody } from "../http.js";
import type { RouteContext } from "./context.js";

const address = /^\/api\/control-room\/goals\/([^/]+)\/execution(?:\/(events|start|resume|retry|pause|cancel|replan|review)|\/answers\/([^/]+))?$/;
const bodyLimit = 65_536;

/** Supervised execution of an approved goal. Only `start`, `resume` and `retry` may send something to a provider, one step at a time. */
export async function routeGoalExecution({ goalExecution, request, response, method, url }: RouteContext): Promise<boolean> {
  const match = address.exec(url.pathname);
  if (!match) return false;
  const [, encoded, action, encodedAttempt] = match;
  const reads = action === undefined || action === "events";
  if (method !== (reads ? "GET" : "POST")) return false;
  if (!goalExecution) throw new Error("Execução de metas não configurada neste host local.");
  const { controls } = goalExecution;
  const id = decodeURIComponent(encoded!);
  // Progress, evidence and the text of an agent belong only to this screen.
  response.setHeader("cache-control", "no-store");

  if (action === "events") {
    streamEvents(request, response, safely(() => goalExecution.events(id)));
    return true;
  }
  if (encodedAttempt !== undefined) {
    const attemptId = decodeURIComponent(encodedAttempt);
    return json(response, 200, safely(() => controls.answer(id, attemptId)));
  }
  if (action === undefined) return json(response, 200, safely(() => controls.view(id)));

  const body = await readBody(request, bodyLimit);
  switch (action) {
    case "start": return json(response, 202, safely(() => controls.start(id, body)));
    case "resume":
      if (body.retryAttemptId !== undefined) throw statusError("Para repetir uma tentativa, use a rota retry.", 400);
      return json(response, 202, safely(() => controls.resume(id, body)));
    case "retry":
      if (typeof body.retryAttemptId !== "string") throw statusError("Informe em retryAttemptId a tentativa que será repetida.", 400);
      return json(response, 202, safely(() => controls.resume(id, body)));
    case "pause":
      if (Object.keys(body).length) throw statusError("Esta ação não aceita outros campos.", 400);
      return json(response, 200, safely(() => controls.pause(id)));
    case "cancel": return json(response, 200, safely(() => controls.cancel(id, body)));
    case "replan": return json(response, 200, safely(() => controls.replan(id, body)));
    default: return json(response, 200, safely(() => controls.review(id, body)));
  }
}

/** Only refusals with a status were written for the operator. Anything else may quote a path or the database. */
function safely<T>(work: () => T): T {
  try { return work(); }
  catch (error) {
    if (error instanceof Error && "statusCode" in error) throw error;
    throw statusError("O pedido falhou por um erro interno. Recarregue antes de continuar.", 500);
  }
}

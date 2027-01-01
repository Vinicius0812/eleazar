import { statusError } from "../../core/errors.js";
import { goalActionDecisions, type GoalActionQuery } from "../../core/goal-isolation-types.js";
import { streamEvents } from "../event-stream.js";
import { json, readBody } from "../http.js";
import type { RouteContext } from "./context.js";

const address = /^\/api\/control-room\/goals\/([^/]+)\/execution(?:\/(events|approvals|actions|checkpoints|start|resume|retry|pause|cancel|replan|review|quota-resume\/revoke|quota-resume)|\/answers\/([^/]+))?$/;
const decision = /^\/api\/control-room\/goals\/([^/]+)\/execution\/approvals\/([^/]+)$/;
const compatibility = "/api/control-room/goals/execution/compatibility";
const bodyLimit = 65_536;

/**
 * Supervised execution of an approved goal. Only `start`, `resume` and `retry` may send something to a provider, one step at
 * a time. `quota-resume` authorizes the host to do one `resume` later.
 */
export async function routeGoalExecution({ goalExecution, request, response, method, url }: RouteContext): Promise<boolean> {
  if (method === "GET" && url.pathname === compatibility) {
    if (!goalExecution) throw new Error("Execução de metas não configurada neste host local.");
    return json(response, 200, goalExecution.compatibility());
  }
  const decided = method === "POST" ? decision.exec(url.pathname) : null;
  if (decided) {
    const approvals = approvalsOf(goalExecution);
    const [goalId, approvalId] = [decodeURIComponent(decided[1]!), decodeURIComponent(decided[2]!)];
    const body = await readBody(request, bodyLimit);
    response.setHeader("cache-control", "no-store");
    return json(response, 200, safely(() => approvals.respond(goalId, approvalId, body)));
  }
  const match = address.exec(url.pathname);
  if (!match) return false;
  const [, encoded, action, encodedAttempt] = match;
  const reads = action === undefined || action === "events" || action === "approvals" || action === "actions" || action === "checkpoints"
    || (action === "quota-resume" && method === "GET");
  if (method !== (reads ? "GET" : "POST")) return false;
  if (!goalExecution) throw new Error("Execução de metas não configurada neste host local.");
  const { controls, quotaResume } = goalExecution;
  const id = decodeURIComponent(encoded!);
  // Progress, evidence and the text of an agent belong only to this screen.
  response.setHeader("cache-control", "no-store");

  if (action === "events") {
    streamEvents(request, response, safely(() => goalExecution.events(id)));
    return true;
  }
  if (action === "approvals") {
    const approvals = approvalsOf(goalExecution);
    return json(response, 200, safely(() => approvals.list(id)));
  }
  if (action === "actions") {
    const { actions } = goalExecution;
    if (!actions) throw new Error("Auditoria de metas não configurada neste host local.");
    return json(response, 200, safely(() => actions(id, actionQuery(url.searchParams))));
  }
  if (action === "checkpoints") {
    const { after, limit } = pageQuery(url.searchParams, []);
    return json(response, 200, safely(() => controls.checkpoints(id, after, limit)));
  }
  if (encodedAttempt !== undefined) {
    const attemptId = decodeURIComponent(encodedAttempt);
    return json(response, 200, safely(() => controls.answer(id, attemptId)));
  }
  if (action === undefined) return json(response, 200, safely(() => controls.view(id)));
  if (action === "quota-resume" && reads) return json(response, 200, safely(() => quotaResume.view(id)));

  const body = await readBody(request, bodyLimit);
  switch (action) {
    case "start": return json(response, 202, safely(() => controls.start(id, body)));
    case "resume":
      if (body.retryAttemptId !== undefined) throw statusError("Para repetir uma tentativa, use a rota retry.", 400);
      return json(response, 202, safely(() => controls.resume(id, body)));
    case "retry":
      if (typeof body.retryAttemptId !== "string") throw statusError("Informe em retryAttemptId a tentativa que será repetida.", 400);
      return json(response, 202, safely(() => controls.resume(id, body)));
    case "quota-resume": {
      const outcome = await quotaResume.grant(id, body).then((view) => () => view, (error: unknown) => () => { throw error; });
      return json(response, 202, safely(outcome));
    }
    case "quota-resume/revoke":
      if (Object.keys(body).length) throw statusError("Esta ação não aceita outros campos.", 400);
      return json(response, 200, safely(() => quotaResume.revoke(id)));
    case "pause":
      if (Object.keys(body).length) throw statusError("Esta ação não aceita outros campos.", 400);
      return json(response, 200, safely(() => controls.pause(id)));
    case "cancel": return json(response, 200, safely(() => controls.cancel(id, body)));
    case "replan": return json(response, 200, safely(() => controls.replan(id, body)));
    default: return json(response, 200, safely(() => controls.review(id, body)));
  }
}

function approvalsOf(goalExecution: RouteContext["goalExecution"]) {
  if (!goalExecution?.approvals) throw new Error("Aprovações de metas não configuradas neste host local.");
  return goalExecution.approvals;
}

/** `others`: names the caller reads by itself. */
function pageQuery(params: URLSearchParams, others: readonly string[]): { after: number; limit: number } {
  const names = [...params.keys()];
  if (new Set(names).size !== names.length || names.some((name) => !["after", "limit", ...others].includes(name))) throw statusError("Filtro do histórico inválido.", 400);
  const number = (name: string, fallback: number, min: number, max: number) => {
    const text = params.get(name);
    if (text === null) return fallback;
    const value = /^\d{1,15}$/.test(text) ? Number(text) : -1;
    if (value < min || value > max) throw statusError(`O filtro ${name} deve ficar entre ${min} e ${max}.`, 400);
    return value;
  };
  return { after: number("after", 0, 0, 999_999_999_999_999), limit: number("limit", 100, 1, 500) };
}

function actionQuery(params: URLSearchParams): GoalActionQuery {
  const page = pageQuery(params, ["decision", "attemptId"]);
  const asked = params.get("decision");
  const decision = goalActionDecisions.find((item) => item === asked) ?? null;
  const attemptId = params.get("attemptId");
  if ((asked !== null && decision === null) || attemptId === "") throw statusError("Filtro da auditoria inválido.", 400);
  return { ...page, decision, attemptId };
}

/** Only refusals with a status were written for the operator. Anything else may quote a path or the database. */
function safely<T>(work: () => T): T {
  try { return work(); }
  catch (error) {
    if (error instanceof Error && "statusCode" in error) throw error;
    throw statusError("O pedido falhou por um erro interno. Recarregue antes de continuar.", 500);
  }
}

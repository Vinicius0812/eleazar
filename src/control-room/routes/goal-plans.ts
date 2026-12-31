import { json, readBody } from "../http.js";
import type { RouteContext } from "./context.js";

const root = "/api/control-room/goals";
/** Up to 30 steps with their instructions. */
const bodyLimit = 1_048_576;

/** Review of the plans of a goal. Only `plans/generate` calls a model, and no address here runs a step. */
export async function routeGoalPlans({ goalPlans, request, response, method, url }: RouteContext): Promise<boolean> {
  if (!url.pathname.startsWith(`${root}/`)) return false;
  const match = /^\/([^/]+)\/(planning|draft|plans)(?:\/(generate|cancel|decision|history|[1-9]\d{0,8}))?$/.exec(url.pathname.slice(root.length));
  if (!match) return false;
  const [, encoded, section, action] = match;
  if (section !== "plans" && (action !== undefined || method !== "POST")) return false;
  const reads = section === "plans" && (action === undefined || action === "history" || /^\d/.test(action));
  if (method === "GET" ? !reads : method !== "POST" || action === "history" || /^\d/.test(action ?? "")) return false;
  if (!goalPlans) throw new Error("Planos de metas não configurados neste host local.");
  const id = decodeURIComponent(encoded!);
  if (method === "GET") {
    if (action === undefined) return json(response, 200, goalPlans.view(id));
    return json(response, 200, action === "history" ? goalPlans.history(id) : goalPlans.get(id, Number(action)));
  }
  const body = await readBody(request, bodyLimit);
  if (section === "planning" || section === "draft") return json(response, 200, goalPlans.move(id, section, body));
  if (action === "cancel") return json(response, 200, { cancelled: goalPlans.cancelPlanning(id) });
  if (action === "decision") return json(response, 200, goalPlans.decide(id, body));
  return json(response, 201, action === "generate" ? await goalPlans.generate(id, body) : goalPlans.save(id, body));
}

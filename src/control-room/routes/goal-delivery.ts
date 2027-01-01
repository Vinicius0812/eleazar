import { statusError } from "../../core/errors.js";
import { json, readBody } from "../http.js";
import type { RouteContext } from "./context.js";

const root = "/api/control-room/goals";
const address = /^\/api\/control-room\/goals\/([^/]+)\/delivery(?:\/(diff|preview|confirm))?$/;
const bodyLimit = 262_144;

/** Delivery of a goal. Only `confirm` writes, and only what its preview showed. No address removes a worktree, opens a pull request or merges. */
export async function routeGoalDelivery({ goalExecution, request, response, method, url }: RouteContext): Promise<boolean> {
  const attention = url.pathname === `${root}/delivery/attention`;
  const match = attention ? null : address.exec(url.pathname);
  if (!attention && !match) return false;
  const action = match?.[2];
  if (method !== (action === "preview" || action === "confirm" ? "POST" : "GET")) return false;
  const delivery = goalExecution?.delivery;
  if (!delivery) throw new Error("Entrega de metas não configurada neste host local.");
  response.setHeader("cache-control", "no-store");
  try {
    if (!match) return json(response, 200, delivery.attention());
    const id = decodeURIComponent(match[1]!);
    if (action === "preview") return json(response, 201, await delivery.preview(id, await readBody(request, bodyLimit)));
    if (action === "confirm") return json(response, 200, await delivery.confirm(id, await readBody(request, bodyLimit)));
    if (action === undefined) return json(response, 200, await delivery.report(id));
    const names = [...url.searchParams.keys()].sort().join();
    const [directoryId, path, scope] = ["directoryId", "path", "scope"].map((name) => url.searchParams.get(name));
    if (names !== "directoryId,path,scope" || !directoryId || !path || (scope !== "pending" && scope !== "committed")) throw statusError("Informe directoryId, path e scope.", 400);
    return json(response, 200, await delivery.diff(id, directoryId, path, scope));
  } catch (error) {
    // Anything without a status may quote a path or the database.
    if (error instanceof Error && "statusCode" in error) throw error;
    throw statusError("O pedido falhou. Recarregue e confira a worktree antes de continuar.", 500);
  }
}

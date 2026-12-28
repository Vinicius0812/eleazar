import type { ProviderPreferencesPatch } from "../../core/control-room.js";
import { json, readBody, type JsonBody } from "../http.js";
import { isStableRelease } from "../provider-releases.js";
import type { RouteContext } from "./context.js";

/** Status, login, catalog and preferences of the registered providers. */
export async function routeProviders({ executor, providers, request, response, method, url }: RouteContext): Promise<boolean> {
  if (method === "GET" && url.pathname === "/api/control-room/providers/status") {
    if (!providers) return json(response, 200, []);
    const force = url.searchParams.get("refresh") === "true";
    return json(response, 200, await (url.searchParams.get("setup") === "true" ? providers.listForSetup(force) : providers.list(force)));
  }
  if (url.pathname === "/api/control-room/providers/antigravity/login") {
    if (!providers) return json(response, 404, { error: "Login local não disponível." });
    if (method === "GET") return json(response, 200, { state: providers.login.state });
    if (method === "POST") {
      if (!request.headers.origin) return json(response, 403, { error: "Abra o Control Room local para entrar na conta." });
      const body = await readBody(request, 256);
      if (Object.keys(body).length !== 1 || (body.action !== "start" && body.action !== "cancel")) {
        return json(response, 400, { error: "Selecione iniciar ou cancelar o login." });
      }
      if (body.action === "start") await providers.startAntigravityLogin();
      else providers.login.cancel();
      return json(response, 200, { state: providers.login.state });
    }
  }
  const configMatch = /^\/api\/control-room\/providers\/([a-z][a-z0-9-]{0,31})\/config$/.exec(url.pathname);
  if (method === "GET" && configMatch?.[1]) {
    if (!executor) throw new Error("Executor ACP nao configurado.");
    const directoryId = url.searchParams.get("directoryId");
    if (!directoryId) throw new Error("Informe directoryId para o catalogo ACP.");
    return json(response, 200, await executor.providerConfig(configMatch[1], directoryId));
  }
  const actionMatch = /^\/api\/control-room\/providers\/([a-z][a-z0-9-]{0,31})\/(settings|verify|update-cli)$/.exec(url.pathname);
  if (method !== "POST" || !actionMatch?.[1]) return false;
  if (!providers) throw new Error("Provedores nao configurados neste host local.");
  const body = await readBody(request);
  if (actionMatch[2] === "update-cli") {
    if (!request.headers.origin) return json(response, 403, { error: "Abra o Control Room local para atualizar o CLI." });
    if (Object.keys(body).length !== 2 || typeof body.expectedVersion !== "string" || body.expectedVersion.length > 128 ||
        !/^(?:codex(?:-cli)? )?\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(body.expectedVersion) || !isStableRelease(body.expectedRelease)) {
      return json(response, 400, { error: "Confirme a versão atual e a atualização disponível." });
    }
    return json(response, 200, await providers.updateCli(actionMatch[1], body.expectedVersion, body.expectedRelease));
  }
  return json(response, 200, actionMatch[2] === "verify"
    ? await providers.verify(actionMatch[1])
    : await providers.updatePreferences(actionMatch[1], preferencesPatch(body)));
}

function preferencesPatch(body: JsonBody): ProviderPreferencesPatch {
  const patch: ProviderPreferencesPatch = {};
  for (const name of ["enabled", "automatic"] as const) {
    const value = body[name];
    if (value === undefined) continue;
    if (typeof value !== "boolean") throw new Error(`Campo invalido: ${name}`);
    patch[name] = value;
  }
  if (body.dailyTokenBudget !== undefined) {
    const value = body.dailyTokenBudget;
    if (value !== null && (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)) throw new Error("Campo invalido: dailyTokenBudget");
    patch.dailyTokenBudget = value;
  }
  for (const name of ["executablePath", "defaultModel"] as const) {
    const value = body[name];
    if (value === undefined) continue;
    if (value !== null && (typeof value !== "string" || value.length > 500)) throw new Error(`Campo invalido: ${name}`);
    patch[name] = value?.trim() || null;
  }
  return patch;
}

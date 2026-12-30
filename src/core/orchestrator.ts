import { supportsAreaExecution, type AgentHealth, type AgentRunRequest, type AgentRunResult, type ProviderName, type RouteDecision } from "./contracts.js";
import { NotStartedError } from "./errors.js";
import type { ProviderRegistry } from "./provider-registry.js";
import { Router } from "./router.js";

export interface OrchestratorRun {
  route: RouteDecision;
  result: AgentRunResult;
}

export class Orchestrator {
  readonly #router: Router;

  constructor(readonly registry: ProviderRegistry) {
    this.#router = new Router(registry);
  }

  get router(): Router {
    return this.#router;
  }

  /** Read-only provider diagnostics for local operator interfaces. */
  async health(): Promise<AgentHealth[]> {
    return await Promise.all(this.registry.list().map(({ adapter }) => adapter.health()));
  }

  async run(request: AgentRunRequest, preferredProvider?: ProviderName): Promise<OrchestratorRun> {
    const route = await this.#router.route({
      prompt: request.prompt,
      ...(request.tools === "deny" ? { requireToolDenial: true } : {}),
      ...(request.autonomy ? { requireAutonomy: true } : {}),
      // With an explicit provider the adapter itself refuses, naming the reason.
      ...(request.restricted && !preferredProvider ? { requireRestricted: true } : {}),
      ...(preferredProvider ? { preferredProvider } : {}),
      ...(request.taskKind ? { taskKind: request.taskKind } : {})
    });

    if (!route.selected) {
      const detail = preferredProvider ? route.candidates[0]?.health.detail : undefined;
      throw new NotStartedError(`Nenhum provedor apto para esta tarefa. Consulte \`eleazar doctor\` e \`eleazar plan\`.${detail ? ` ${detail}` : ""}`);
    }

    if (request.assertAreaScope && !supportsAreaExecution(this.registry.get(route.selected)?.descriptor)) {
      throw new Error("O provedor não oferece o escopo exigido pela Área.");
    }
    request.assertCurrentPolicy?.();
    request.onDispatch?.(route.selected);
    return {
      route,
      result: await this.registry.get(route.selected)!.adapter.run({ ...request, taskKind: route.taskKind })
    };
  }
}

import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";

import { DirectGitPublisher } from "../adapters/direct-git-publisher.js";
import type { ControlRoomStore, OutboundActionTarget, ProjectGitPreview } from "../core/control-room.js";
import type { CommitSuggestionService } from "./commit-suggestion.js";
import type { PurposeChoice } from "../core/purpose-defaults.js";
import type { TaskFileExplorer } from "./file-explorer.js";

interface Pending {
  projectId: string;
  target: OutboundActionTarget;
  preview: ProjectGitPreview;
  tip: string | null;
  expires: number;
}

function destination(url: string | null): string | null {
  if (!url) return null;
  const address = url.split(/[?#]/)[0]!.replace(/^([a-z][\w+.-]*:\/\/)?[^/]*@/i, "$1");
  return `origin · ${address}`;
}

/** Approval IDs and Git snapshots live only for this local server's lifetime. */
export class ProjectGit {
  readonly #pending = new Map<string, Pending>();
  readonly #publisher = new DirectGitPublisher();

  constructor(private readonly store: ControlRoomStore, private readonly explorer: TaskFileExplorer,
    private readonly suggestions?: CommitSuggestionService) {}

  private root(projectId: string, directoryId: string) {
    const root = this.explorer.projectRoots(projectId).find((item) => item.directoryId === directoryId);
    if (!root) throw Object.assign(new Error("Diretório fora do projeto."), { statusCode: 404 });
    if (!root.isGitRepository) throw new Error("Selecione um repositório Git.");
    return root;
  }

  private async selection(projectId: string, directoryId: string, files: string[]) {
    const selected = new Set(files);
    this.explorer.clearChanges();
    const { changes } = await this.explorer.changes({ projectId }, directoryId);
    const entries = changes.filter((change) => selected.has(change.path));
    const required = entries.flatMap((change) => change.previousPath ? [change.path, change.previousPath] : [change.path]);
    if (!files.length || files.length !== selected.size || required.length !== files.length || required.some((file) => !selected.has(file))) {
      throw new Error("Revise a seleção de alterações. Renomeações exigem os dois caminhos.");
    }
    return entries;
  }

  async suggest(projectId: string, directoryId: string, files: string[], context?: string, explicit?: PurposeChoice) {
    if (!this.suggestions) throw new Error("Sugestões não configuradas neste host. Continue manualmente.");
    this.root(projectId, directoryId);
    const changes = await this.selection(projectId, directoryId, files);
    return this.suggestions.suggestSelection(projectId, changes, context, explicit);
  }

  async preview(projectId: string, directoryId: string, kind: "commit" | "push", files: string[], title = "", body = "") {
    const root = this.root(projectId, directoryId);
    return this.store.withProjectPublication(directoryId, async () => {
      if (kind === "commit") {
        if (!title || title.length > 300 || /[\r\n\0]/.test(title) || body.length > 10_000 || body.includes("\0")) {
          throw new Error("Informe um título de até 300 caracteres em uma linha e um corpo de até 10.000 caracteres.");
        }
        await this.selection(projectId, directoryId, files);
      } else if (files.length || title || body) {
        throw new Error("O push envia commits já criados, sem seleção de arquivos ou mensagem.");
      }
      const state = await this.#publisher.inspect(root.path, kind === "commit" ? files : undefined);
      const target: OutboundActionTarget = { directoryId, directoryName: root.name, branch: state.branch,
        remote: destination(state.remote), files, changedFiles: files.length, direct: state.snapshot, commitsAhead: 0 };
      const plan = kind === "push" ? await this.#publisher.projectPushPlan(target) : null;
      const preview: ProjectGitPreview = { id: randomUUID(), kind, branch: state.branch, head: state.snapshot.head,
        remote: target.remote, files, title, body, commits: plan?.commits ?? 1, ...(plan && !plan.tip ? { newBranch: true } : {}) };
      for (const [id, pending] of this.#pending) {
        if (pending.expires <= Date.now() || pending.target.directoryId === directoryId) this.#pending.delete(id);
      }
      this.#pending.set(preview.id, { projectId, target, preview, tip: plan?.tip ?? null, expires: Date.now() + 300_000 });
      return preview;
    });
  }

  async confirm(projectId: string, directoryId: string, id: string) {
    const item = this.#pending.get(id);
    if (!item || item.projectId !== projectId || item.target.directoryId !== directoryId || item.expires <= Date.now()) {
      throw Object.assign(new Error("Prévia inválida ou expirada. Revise uma nova prévia."), { statusCode: 409 });
    }
    this.#pending.delete(id);
    const root = this.root(projectId, directoryId);
    const { target, preview } = item;
    return this.store.withProjectPublication(directoryId, async () => {
      if (await realpath(root.path) !== target.direct!.root) throw new Error("A pasta cadastrada mudou. Revise novamente.");
      if (preview.kind === "push") return { result: await this.#publisher.pushProject(target, item.tip) };
      try {
        const hash = await this.#publisher.commit(target, [preview.title, preview.body].filter(Boolean).join("\n\n"));
        return { result: `Commit ${hash} criado em ${target.branch}` };
      } finally { this.explorer.clearChanges(); }
    });
  }
}

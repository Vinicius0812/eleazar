import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { existsSync } from "node:fs";
import type { DirectGitSnapshot, OutboundActionTarget } from "../core/control-room.js";
import { gitEnvironment } from "../core/git-environment.js";
import { runProcess } from "./process-runner.js";

const clean = (value: string) => value.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, "$1");
const fingerprint = (value: string) => createHash("sha256").update(value).digest("hex");

/** Direct checkouts share the index: only explicitly selected literal paths may enter a commit. */
export class DirectGitPublisher {
  async inspect(path: string, selected?: readonly string[]) {
    const root = await realpath(path);
    if (await realpath((await this.git(root, ["rev-parse", "--show-toplevel"])).trim()) !== root) throw new Error("Selecione a raiz do repositorio Git.");
    const reference = (await this.git(root, ["symbolic-ref", "HEAD"]).catch(() => { throw new Error("HEAD destacado: selecione uma branch antes de publicar."); })).trim();
    if (!reference.startsWith("refs/heads/")) throw new Error("HEAD deve apontar para uma branch local.");
    const branch = reference.slice("refs/heads/".length);
    const head = (await this.git(root, ["rev-parse", "--verify", "HEAD"]).catch(() => {
      throw new Error("Crie o primeiro commit localmente antes de publicar pela Central Git.");
    })).trim();
    const gitDirectory = (await this.git(root, ["rev-parse", "--absolute-git-dir"])).trim();
    if (["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"].some((state) => existsSync(join(gitDirectory, state)))) throw new Error("Conclua ou cancele o merge, rebase ou cherry-pick antes de publicar.");
    const status = await this.git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
    const entries = status.split("\0").filter(Boolean);
    if (entries.some((entry) => /^(?:UU|AA|DD|AU|UA|DU|UD)/.test(entry))) throw new Error("Resolva os conflitos do indice antes de publicar.");
    const files = entries.map((entry) => entry.slice(3));
    const urls = await this.remote(root);
    let tree: string | null = null;
    if (selected) {
      if (!selected.length || new Set(selected).size !== selected.length || selected.some((file) => !files.includes(file) || file.includes("\0") || resolve(root, file) === root)) throw new Error("Selecione arquivos alterados validos e revise novamente.");
      const temporary = await mkdtemp(join(tmpdir(), "eleazar-commit-index-"));
      try {
        const env = { GIT_INDEX_FILE: join(temporary, "index") };
        await this.git(root, ["read-tree", head], undefined, env);
        await this.git(root, ["add", "--all", "--pathspec-from-file=-", "--pathspec-file-nul"], selected.join("\0") + "\0", env);
        tree = (await this.git(root, ["write-tree"], undefined, env)).trim();
        if (tree === (await this.git(root, ["rev-parse", `${head}^{tree}`])).trim()) throw new Error("Os arquivos selecionados nao alteram o commit atual.");
      } finally { await rm(temporary, { recursive: true, force: true }); }
    }
    const snapshot: DirectGitSnapshot = { root, head, tree, remoteFingerprint: urls ? fingerprint(urls) : null };
    return { directoryId: "", directoryName: "", path: root, branch, remote: urls ? clean(urls) : null, files, snapshot };
  }

  async commit(target: OutboundActionTarget, message: string, assertArea?: () => Promise<void>): Promise<string> {
    const approved = target.direct!;
    await this.validate(target, target.files);
    // --only preserves unrelated staged entries; intent-to-add makes new literal paths eligible.
    const untracked = (await this.git(approved.root, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0").filter((file) => file && target.files.includes(file));
    try {
      if (untracked.length) await this.git(approved.root, ["add", "--intent-to-add", "--pathspec-from-file=-", "--pathspec-file-nul"], untracked.join("\0") + "\0");
      await assertArea?.();
      const options = assertArea ? ["--no-replace-objects", "-c", "core.hooksPath=/dev/null"] : [];
      await this.git(approved.root, [...options, "commit", "--only", "--message", message, "--pathspec-from-file=-", "--pathspec-file-nul"], target.files.join("\0") + "\0");
    } catch (error) {
      if (untracked.length) await this.git(approved.root, ["reset", "--quiet", "HEAD", "--pathspec-from-file=-", "--pathspec-file-nul"], untracked.join("\0") + "\0");
      throw error;
    }
    const commit = (await this.git(approved.root, ["rev-parse", "HEAD"])).trim();
    const actual = (await this.git(approved.root, ["show", "--no-patch", "--format=%P%n%T", commit])).trim().split("\n");
    if (actual[0]?.trim() !== approved.head || actual[1]?.trim() !== approved.tree) throw new Error(`Commit ${commit} foi criado, mas hooks ou outro processo alteraram a arvore aprovada. Confira o repositorio; o push automatico foi bloqueado.`);
    return commit;
  }

  async push(target: OutboundActionTarget): Promise<string> {
    const approved = target.direct!;
    await this.validate(target);
    if (!approved.commit || approved.head !== approved.commit) throw new Error("Push direto exige o commit criado e aprovado nesta tarefa, sem commits posteriores.");
    const parent = (await this.git(approved.root, ["rev-parse", `${approved.commit}^`])).trim();
    const remote = await this.remote(approved.root);
    if (!remote) throw new Error("Configure um unico push URL no remoto origin.");
    const ref = `refs/heads/${target.branch}`;
    const remoteHead = (await this.git(approved.root, ["ls-remote", "--heads", "--", remote, ref])).trim().split(/\s/)[0];
    if (remoteHead !== parent) throw new Error("Push bloqueado: a branch remota deve existir e apontar exatamente para o pai deste commit. Envie os commits anteriores manualmente.");
    await this.git(approved.root, ["push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no", `--force-with-lease=${ref}:${parent}`, "--", remote, `${approved.commit}:${ref}`]);
    return `commit ${approved.commit} enviado para ${target.remote} · ${target.branch}`;
  }

  /** Independent project pushes do not relax the one-commit policy of task pushes. */
  async projectPushPlan(target: OutboundActionTarget) {
    const { root, remoteFingerprint } = target.direct!;
    const url = await this.remote(root);
    if (!url || fingerprint(url) !== remoteFingerprint) throw new Error("Configure e revise um único destino de push no origin.");
    return this.inspectPushDestination(target, url);
  }

  private async inspectPushDestination(target: OutboundActionTarget, url: string) {
    const { root, head } = target.direct!;
    const ref = `refs/heads/${target.branch}`;
    const output = await this.git(root, ["ls-remote", "--heads", "--", url, ref]).catch(() => {
      throw new Error("Não foi possível consultar o destino de push do origin. Confira o remoto e sua autenticação.");
    });
    const tip = output.split(/\r?\n/).find((line) => line.endsWith(`\t${ref}`))?.split("\t")[0] ?? null;
    if (tip === head) throw new Error("A branch remota já está atualizada.");
    if (tip) {
      await this.git(root, ["merge-base", "--is-ancestor", tip, head]).catch(() => {
        throw new Error("A branch remota divergiu ou tem commits desconhecidos. Sincronize a pasta antes de enviar.");
      });
    }
    const commits = Number(await this.git(root, ["rev-list", "--count", tip ? `${tip}..${head}` : head]));
    return { tip, commits };
  }

  async pushProject(target: OutboundActionTarget, expectedTip: string | null, assertArea?: () => Promise<void>): Promise<string> {
    await this.validate(target);
    const { root, head, remoteFingerprint } = target.direct!;
    const url = await this.remote(root);
    if (!url || fingerprint(url) !== remoteFingerprint) throw new Error("O destino de push mudou. Revise novamente.");
    const { tip } = await this.inspectPushDestination(target, url);
    if (tip !== expectedTip) throw new Error("A branch remota mudou. Revise uma nova prévia.");
    await assertArea?.();
    // The Area already verified a linear fast-forward. Pin both ends against concurrent ref changes.
    const options = assertArea ? ["--no-replace-objects", "-c", "core.hooksPath=/dev/null"] : [];
    const lease = assertArea && tip ? [`--force-with-lease=refs/heads/${target.branch}:${tip}`] : [];
    await this.git(root, [...options, "push", ...lease, "--porcelain", "--no-follow-tags",
      "--recurse-submodules=no", "--", url, `${head}:refs/heads/${target.branch}`]).catch(() => {
      throw new Error("Push recusado ou interrompido. Confira a branch remota antes de tentar novamente.");
    });
    return `Commit ${head} enviado para origin · ${target.branch}`;
  }

  private async validate(target: OutboundActionTarget, files?: readonly string[]) {
    const expected = target.direct!;
    const current = await this.inspect(expected.root, files);
    if (current.branch !== target.branch || current.snapshot.head !== expected.head || current.snapshot.root !== expected.root || current.snapshot.remoteFingerprint !== expected.remoteFingerprint || (files && current.snapshot.tree !== expected.tree)) throw new Error("Repositorio, branch, HEAD, remoto ou arquivos mudaram. Rejeite e revise uma nova acao.");
  }

  private async remote(root: string): Promise<string | null> {
    const result = await runProcess("git", ["remote", "get-url", "--push", "--all", "origin"], { cwd: root, env: gitEnvironment(), timeoutMs: 10_000, maxOutputBytes: 1_000_000 });
    if (result.exitCode !== 0) return null;
    const urls = result.stdout.trim().split(/\r?\n/).filter(Boolean);
    if (urls.length !== 1) throw new Error("Publicacao direta exige um unico push URL no origin.");
    return urls[0]!;
  }

  private async git(cwd: string, args: readonly string[], stdin?: string, extraEnv?: NodeJS.ProcessEnv): Promise<string> {
    const result = await runProcess("git", ["--literal-pathspecs", ...args], { cwd, timeoutMs: 180_000, maxOutputBytes: 1_000_000, ...(stdin !== undefined ? { stdin } : {}), env: { ...gitEnvironment(), ...extraEnv, GIT_TERMINAL_PROMPT: "0" } });
    if (result.exitCode !== 0 || result.timedOut) throw new Error(clean(result.stderr.trim() || "Git falhou ou excedeu o tempo limite."));
    return result.stdout;
  }
}

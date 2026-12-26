import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runProcess } from "../src/adapters/process-runner.js";
import { GitChangeCollector } from "../src/control-room/git-change-collector.js";
import { parseNumstat, parseStatus } from "../src/control-room/git-output.js";

const temporaryDirectories: string[] = [];
afterEach(async () => { await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

describe("Git change collector", () => {
  it("atribui arquivos novos e alterados, mas preserva mudancas preexistentes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "eleazar-git-changes-")); temporaryDirectories.push(directory);
    await git(directory, ["init"]); await git(directory, ["config", "user.email", "test@example.invalid"]); await git(directory, ["config", "user.name", "Eleazar Test"]);
    await writeFile(join(directory, "modified.txt"), "antes\n"); await writeFile(join(directory, "deleted.txt"), "remover\n"); await writeFile(join(directory, "preexisting.txt"), "original\n");
    await git(directory, ["add", "."]); await git(directory, ["commit", "-m", "initial"]);
    await writeFile(join(directory, "preexisting.txt"), "mudanca do usuario\n");
    const snapshot = await new GitChangeCollector().capture([{ id: "directory-1", name: "Temporário", path: directory, isGitRepository: true, createdAt: "now" }]);
    await writeFile(join(directory, "modified.txt"), "depois\nmais uma linha\n"); await unlink(join(directory, "deleted.txt"));
    await writeFile(join(directory, "added.txt"), "novo\n"); await git(directory, ["add", "added.txt"]);
    await writeFile(join(directory, "untracked.txt"), "sem stage\nmais\n");

    const collected = await snapshot.collect("execution-1");
    expect(collected.warnings).toEqual([]);
    expect(collected.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "modified.txt", kind: "modified", additions: 2, deletions: 1 }),
      expect.objectContaining({ path: "deleted.txt", kind: "deleted", additions: 0, deletions: 1 }),
      expect.objectContaining({ path: "added.txt", kind: "added", additions: 1, deletions: 0 }),
      expect.objectContaining({ path: "untracked.txt", kind: "untracked", additions: 2, deletions: 0 }),
      expect.objectContaining({ path: "preexisting.txt", kind: "preexisting", additions: null, deletions: null })
    ]));
  });

  it("usa o mesmo nome no status e no diff para acentos, espacos e renomeacoes no indice", async () => {
    const directory = await repository();
    for (const name of ["ação.ts", "com espaço.ts", "agente é.ts", "antigo ã.ts", "do usuário.ts"]) await writeFile(join(directory, name), `${name}\nlinha\n`);
    await git(directory, ["add", "."]); await git(directory, ["commit", "-m", "initial"]);
    // The operator's own work: an edit and a staged rename.
    await writeFile(join(directory, "ação.ts"), "mudança do usuário\n");
    await git(directory, ["mv", "do usuário.ts", "renomeado pelo usuário.ts"]);
    const snapshot = await new GitChangeCollector().capture([local(directory)]);
    await writeFile(join(directory, "agente é.ts"), "agente é.ts\nlinha\nnova\n");
    await writeFile(join(directory, "com espaço.ts"), "outra\n");
    await git(directory, ["mv", "antigo ã.ts", "novo ç.ts"]);

    const { files, warnings } = await snapshot.collect("execution-1");
    expect(warnings).toEqual([]);
    expect(files.map(({ path, kind, additions, deletions }) => [path, kind, additions, deletions]).sort()).toEqual([
      ["agente é.ts", "modified", 1, 0],
      ["antigo ã.ts", "deleted", 0, 2],
      ["ação.ts", "preexisting", null, null],
      ["com espaço.ts", "modified", 1, 2],
      ["do usuário.ts", "preexisting", null, null],
      ["novo ç.ts", "added", 2, 0],
      ["renomeado pelo usuário.ts", "preexisting", null, null]
    ].sort());
  });

  it("atribui arquivos em um repositorio sem commits", async () => {
    const directory = await repository();
    await writeFile(join(directory, "do usuário.ts"), "antes\n"); await git(directory, ["add", "."]);
    const snapshot = await new GitChangeCollector().capture([local(directory)]);
    await writeFile(join(directory, "índice.ts"), "um\ndois\n"); await git(directory, ["add", "índice.ts"]);
    await writeFile(join(directory, "solto.ts"), "um\n");

    const { files, warnings } = await snapshot.collect("execution-1");
    expect(warnings).toEqual([]);
    expect(files).toHaveLength(3);
    expect(files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "do usuário.ts", kind: "preexisting" }),
      expect.objectContaining({ path: "índice.ts", kind: "added", additions: 2, deletions: 0 }),
      expect.objectContaining({ path: "solto.ts", kind: "untracked", additions: 1, deletions: 0 })
    ]));
  });

  it("le renomeacoes e nomes com tabulacao na saida -z", () => {
    expect([...parseStatus("R  novo.ts\0antigo.ts\0 M ação.ts\0?? com espaço.ts\0")]).toEqual([["novo.ts", "R "], ["antigo.ts", "D "], ["ação.ts", " M"], ["com espaço.ts", "??"]]);
    expect([...parseNumstat("1\t2\ta\tb.ts\0" + "3\t0\t\0antigo.ts\0novo.ts\0-\t-\tfoto.png\0")]).toEqual([
      ["a\tb.ts", { additions: 1, deletions: 2 }], ["novo.ts", { additions: 3, deletions: 0 }], ["foto.png", { additions: null, deletions: null }]
    ]);
  });

  it("registra aviso quando o diretorio nao oferece Git", async () => {
    const directory = await mkdtemp(join(tmpdir(), "eleazar-no-git-")); temporaryDirectories.push(directory);
    const snapshot = await new GitChangeCollector().capture([{ id: "directory-1", name: "Sem Git", path: directory, isGitRepository: false, createdAt: "now" }]);
    const collected = await snapshot.collect("execution-1");
    expect(collected.files).toEqual([]);
    expect(collected.warnings[0]).toContain("nao e um repositorio Git");
  });
});

const local = (path: string) => ({ id: "directory-1", name: "Temporário", path, isGitRepository: true, createdAt: "now" });
async function repository(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "eleazar-git-changes-")); temporaryDirectories.push(directory);
  await git(directory, ["init"]);
  // Line endings are not what these tests measure.
  for (const [name, value] of [["user.email", "test@example.invalid"], ["user.name", "Eleazar Test"], ["core.autocrlf", "false"], ["commit.gpgSign", "false"]]) await git(directory, ["config", name!, value!]);
  return directory;
}

async function git(cwd: string, args: string[]): Promise<void> {
  const result = await runProcess("git", args, { cwd, timeoutMs: 10_000 });
  if (result.exitCode !== 0) throw new Error(result.stderr || `git ${args.join(" ")} falhou`);
}

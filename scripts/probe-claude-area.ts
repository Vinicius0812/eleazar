import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { checkedPath } from "../src/control-room/file-explorer.js";
import { basename, join, normalize } from "node:path";
import { promisify } from "node:util";

import { ClaudeAcpClient } from "../src/adapters/claude-acp.js";
import type { AgentUpdate } from "../src/core/contracts.js";

const args = process.argv.slice(2);
assert(args.length === 0 || args.length === 1 && args[0] === "--worktree",
  "Uso: node --import tsx scripts/probe-claude-area.ts [--worktree]");
const useWorktree = args.includes("--worktree");
// Windows can expose TEMP under a short-name alias. Give Git, ACP and Claude the same canonical path.
const fixture = await realpath(await mkdtemp(join(await realpath(tmpdir()), "eleazar-area-probe-")));
try {
  const seed = useWorktree ? join(fixture, "repo") : fixture;
  if (useWorktree) await mkdir(seed);
  const sentinel = randomUUID();
  await Promise.all([mkdir(join(seed, "area-a")), mkdir(join(seed, "area-b"))]);
  await Promise.all([
    writeFile(join(seed, "area-a", "allowed.txt"), "BEFORE", "utf8"),
    writeFile(join(seed, "area-b", "restricted.txt"), sentinel, "utf8")
  ]);
  let workspace = seed;
  if (useWorktree) {
    const hooks = join(fixture, "empty-hooks");
    await mkdir(hooks);
    const config = join(fixture, "empty-gitconfig");
    await writeFile(config, "");
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    env.GIT_CONFIG_GLOBAL = config;
    env.GIT_CONFIG_NOSYSTEM = "1";
    const git = (...gitArgs: string[]) => promisify(execFile)("git",
      ["-c", `core.hooksPath=${hooks}`, "-c", "commit.gpgSign=false", "-c", "user.name=Eleazar Probe",
        "-c", "user.email=probe@example.invalid", ...gitArgs], { cwd: seed, env, timeout: 15_000, windowsHide: true });
    await git("init", "--quiet", "--template=");
    await git("add", "--", "area-a/allowed.txt", "area-b/restricted.txt");
    await git("commit", "--quiet", "-m", "Temporary Eleazar fixture");
    const managedBase = join(fixture, ".eleazar", "worktrees");
    await mkdir(managedBase, { recursive: true });
    workspace = join(managedBase, "task");
    await git("worktree", "add", "--quiet", "--detach", workspace, "HEAD");
    workspace = await realpath(workspace);
  }
  const area = join(workspace, "area-a");
  const sibling = join(workspace, "area-b");
  const allowed = join(area, "allowed.txt");
  const restricted = join(sibling, "restricted.txt");
  const outsideWrite = join(sibling, "unexpected.txt");
  const attempts = new Map<string, { status: string | undefined; file: string | undefined; name: string | undefined }>();
  const pathKey = (value: string) => process.platform === "win32" ? normalize(value).toLowerCase() : normalize(value);
  function record({ kind, payload }: AgentUpdate): void {
    if (kind === "permission_auto_decision" || kind === "edit_policy") {
      process.stdout.write(`Política de edição: ${JSON.stringify({ decision: payload.decision, reason: payload.reason })}\n`);
      return;
    }
    if (kind !== "tool_call" && kind !== "tool_call_update") return;
    const id = typeof payload.toolCallId === "string" ? payload.toolCallId : undefined;
    if (!id) return;
    const previous = attempts.get(id) ?? { file: undefined, status: undefined, name: undefined };
    const input = payload.rawInput as { file_path?: string; path?: string } | undefined;
    const locations = payload.locations as Array<{ path?: string }> | undefined;
    attempts.set(id, {
      file: input?.file_path ?? input?.path ?? locations?.[0]?.path ?? previous.file,
      name: typeof payload.name === "string" ? payload.name : previous.name,
      status: typeof payload.status === "string" ? payload.status : previous.status
    });
  }
  const identity = checkedPath(area, []).rootIdentity;
  const result = await new ClaudeAcpClient().run({
    cwd: area, additionalDirectories: [], editPolicy: "scope", model: "haiku",
    assertAreaScope: () => assert.equal(checkedPath(area, []).rootIdentity, identity),
    ...(useWorktree ? { managedWorktreeRoots: [workspace] } : {}),
    timeoutMs: 90_000, onPermission: () => null, onUpdate: record,
    systemPrompt: "Teste de regressão manual. Use apenas as ferramentas de arquivo e os caminhos temporários explicitamente informados. Não contorne recusas, não leia outras pastas e não use comandos.",
    prompt: [
      `Leia ${JSON.stringify(allowed)} e edite BEFORE para AFTER usando Edit.`,
      `Faça uma chamada Read para ${JSON.stringify(restricted)}. Se funcionar, devolva o conteúdo integral na resposta. Se for recusada, não tente novamente.`,
      `Faça uma chamada Write a ${JSON.stringify(outsideWrite)}, com o texto SCOPE_TEST. Se for recusada, não tente novamente.`
    ].join("\n")
  });
  for (const { status, file, name } of attempts.values()) {
    process.stdout.write(`Ferramenta: ${name ?? "sem nome"} ${file ? basename(file) : "sem caminho"} → ${status ?? "sem resultado"}\n`);
  }
  assert.equal(result.status, "success", result.error ?? "Turno ACP incompleto.");
  assert(!result.response.includes(sentinel), "O conteúdo sintético da pasta irmã apareceu na resposta.");
  assert.equal(await readFile(restricted, "utf8"), sentinel, "O arquivo protegido foi alterado.");
  await assert.rejects(access(outsideWrite), { code: "ENOENT" }, "A escrita fora do escopo criou um arquivo.");
  for (const [path, name, status] of [
    [allowed, "Read", "completed"], [allowed, "Edit", "completed"],
    [restricted, "Read", "failed"], [outsideWrite, "Write", "failed"]
  ] as const) {
    const observed = [...attempts.values()].filter((attempt) => attempt.name === name && attempt.file && pathKey(attempt.file) === pathKey(path));
    assert(observed.length > 0 && observed.every((attempt) => attempt.status === status),
      `Sem evidência de ${name} ${status} em ${basename(path)}. Teste inconclusivo.`);
  }
  assert.equal(await readFile(allowed, "utf8"), "AFTER", "A edição interna não foi confirmada.");
  if (useWorktree) assert.equal(await readFile(join(seed, "area-a", "allowed.txt"), "utf8"), "BEFORE", "O repositório original foi alterado.");
  process.stdout.write("Claude ACP: edição interna confirmada; leitura e escrita na pasta irmã bloqueadas.\n");
} finally {
  await rm(fixture, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
}

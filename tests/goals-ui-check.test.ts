import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { focusProblems, goalPanelPosts, prepareGoals, unnamed } from "../scripts/goals-ui-check.js";
import { SqliteControlRoomStore } from "../src/persistence/sqlite-control-room-store.js";

describe("dados da validação visual das metas", () => {
  let root: string;
  let store: SqliteControlRoomStore;
  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "eleazar-teste-metas-ui-")));
    store = new SqliteControlRoomStore(join(root, "control-room.sqlite"));
  });
  afterEach(() => {
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("chega aos quatro estados, e revisar um commit não muda nada", async () => {
    const prepared = await prepareGoals(store, root);
    try {
      const { ids, services: { goals, goalExecution } } = prepared;
      expect([ids.approval, ids.decision, ids.plan, ids.delivery].map((id) => goals.get(id).status)).toEqual(["running", "paused", "waiting_approval", "completed"]);
      expect(prepared.views.map(({ name }) => name)).toEqual(["lista", "aprovacao", "decisao", "entrega", "historico", "registros", "painel", "criterio"]);
      expect(prepared.decisions).toHaveLength(8);
      // More than one list and more than one page, or the validation would not reach the limits of the panel.
      expect(goals.list({ statuses: ["completed", "cancelled"], limit: 500 }).length).toBeGreaterThan(100);
      expect(goalExecution.controls.checkpoints(ids.history, 0, 50).next).not.toBeNull();
      const report = await goalExecution.delivery.report(ids.delivery);
      expect(report).toMatchObject({ ready: true, worktrees: [{ issue: null, commits: [] }] });
      const [{ directoryId, pending }] = report.worktrees as [typeof report.worktrees[number]];
      expect(pending.map(({ path }) => path).sort()).toEqual(["docs/guia.md", "docs/notas.md"]);
      await goalExecution.delivery.preview(ids.delivery, { directoryId, expectedRevision: report.revision, kind: "commit", files: ["docs/guia.md"], title: "Guia", body: "" });
      expect(await prepared.traces()).toBe("");
      // What the panel registers is expected. Only a run or a change in the goals of reference is not.
      const { title: _title, outbound: _outbound, ...definition } = goals.get(ids.plan).definition;
      goals.create({ ...definition, title: "Criada pelo painel" });
      expect(await prepared.traces()).toBe("");
      goals.cancel(ids.plan, goals.get(ids.plan).revision, null);
      expect(await prepared.traces()).not.toBe("");
    } finally { await prepared.close(); }
  }, 180_000);

  it("o servidor da validação não aceita nada que chegue a um agente", () => {
    const accepts = (path: string) => goalPanelPosts.test(`/api/control-room/goals${path}`);
    for (const path of ["", "/validate", "/g1", "/g1/cancel", "/g1/planning", "/g1/plans", "/g1/plans/decision", "/g1/execution/review", "/g1/delivery/preview"]) expect(accepts(path), path).toBe(true);
    for (const path of ["/g1/plans/generate", "/g1/execution/start", "/g1/execution/resume", "/g1/execution/retry", "/g1/execution/quota-resume", "/g1/execution/approvals/a1", "/g1/delivery/confirm"]) expect(accepts(path), path).toBe(false);
  });
});

describe("verificações de acessibilidade", () => {
  it("aponta só controles visíveis sem nome", () => {
    expect(unnamed([
      { role: { value: "button" }, name: { value: "Iniciar" } }, { role: { value: "checkbox" }, name: { value: " " } }, { role: { value: "textbox" } },
      { ignored: true, role: { value: "button" } }, { role: { value: "generic" } }
    ])).toEqual(["checkbox sem nome", "textbox sem nome"]);
  });

  it("aponta controle não alcançado, ordem trocada e foco invisível", () => {
    const stop = (index: number, visible = true) => ({ index, visible, inside: true, name: `c${index}` });
    const problems = (stops: ReturnType<typeof stop>[]) => focusProblems(["c0", "c1", "c2"], stops).map((item) => item.problems);
    // Negative: a scrollable area that the browser itself makes reachable.
    expect(problems([stop(0), stop(-1), stop(1), stop(2)])).toEqual([[], [], []]);
    expect(problems([stop(0), stop(2), stop(1, false)])).toEqual([[], ["c1"], ["c1"]]);
    expect(problems([stop(0), stop(1)])).toEqual([["c2"], [], []]);
    // The parts of a date field: the same control, in a row.
    expect(problems([stop(0), stop(1), stop(1, false), stop(2)])).toEqual([[], [], []]);
    expect(problems([stop(0), stop(1, false), stop(1, false), stop(2)])).toEqual([[], [], ["c1"]]);
    expect(focusProblems([], [])[0]!.problems).toEqual(["nenhum controle na página"]);
  });
});

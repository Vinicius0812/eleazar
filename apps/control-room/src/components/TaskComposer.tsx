import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { BookmarkPlus, FolderGit2, Play, Trash2, X } from "lucide-react";

import { isTaskPurpose, operationChoice, supportsPurpose, taskDefaultLabel, taskPurposes, usePurposeDefaults } from "../services/purpose-defaults.js";
import { autonomyConflict, useAutonomy } from "../services/autonomy.js";
import type { ControlRoomClient, AgentProfile, CreateTaskInput, Priority, Project, ProviderStatus, Skill, TaskExecuteRequest, TaskTemplate, TaskTemplateInput } from "../services/contracts.js";
import { executionConflict, executionSummary, useExecutionSettings } from "../services/execution-settings.js";
import { AutonomySummary } from "./AutonomySummary.js";
import { ExecutionSettingsNotice } from "./ExecutionSettingsNotice.js";
import { Select } from "./Select.js";

export function TaskComposer({ client, projects, initialProjectId, busy, error, onSubmit, onRegisterProject, agents = [], onCompare, templates = [], onSaveTemplate, onDeleteTemplate, agentProfiles = [], skills = [], providers = [], loadModels, draft }: {
  projects: Project[];
  /** A coordinator proposal opened with Ajustar: the form starts from it. */
  draft?: { projectId: string; targetDirectoryId: string; directoryIds: string[]; title: string; prompt: string; agent: string } | undefined;
  /** Agents the operator can pick for "Criar e executar"; Automático is always offered. */
  client?: ControlRoomClient;
  providers?: ProviderStatus[];
  /** Models one agent announces for a folder; omitted, the agent's default model is used. */
  loadModels?(provider: string, directoryId: string): Promise<Array<{ id: string; name: string }>>;
  /** Eleazar agents and skills, sent with the request to whichever provider runs it. */
  agentProfiles?: AgentProfile[];
  skills?: Skill[];
  /** Saved requests the operator can start from. */
  templates?: TaskTemplate[];
  onSaveTemplate?(input: TaskTemplateInput): void;
  onDeleteTemplate?(template: TaskTemplate): void;
  /** Agents that can take part in a comparison: enabled and not signed out. */
  agents?: Array<{ id: string; label: string }>;
  /** Runs the request with several agents at once, each in its own worktree. */
  onCompare?(input: CreateTaskInput, providers: string[]): void;
  initialProjectId: string;
  busy: boolean;
  error: string;
  /** `execute` null: only saved in the queue; otherwise created and started in one step. */
  onSubmit(input: CreateTaskInput, execute: TaskExecuteRequest | null): void;
  onRegisterProject(): void;
}) {
  const initialProject = projects.find((project) => project.id === (draft?.projectId ?? initialProjectId)) ?? projects[0];
  const draftFits = Boolean(draft && initialProject?.id === draft.projectId && initialProject.directories.some((directory) => directory.id === draft.targetDirectoryId));
  const initialDirectoryId = draftFits ? draft!.targetDirectoryId : initialProject?.directories[0]?.id ?? "";
  const [projectId, setProjectId] = useState(initialProject?.id ?? "");
  const [targetDirectoryId, setTargetDirectoryId] = useState(initialDirectoryId);
  const [directoryIds, setDirectoryIds] = useState(draftFits ? draft!.directoryIds : initialDirectoryId ? [initialDirectoryId] : []);
  const project = projects.find((item) => item.id === projectId) ?? initialProject;
  const target = project?.directories.find((directory) => directory.id === targetDirectoryId) ?? project?.directories[0];
  const additional = project?.directories.filter((directory) => directory.id !== target?.id) ?? [];
  const [compare, setCompare] = useState(false);
  const defaults = usePurposeDefaults(client, project?.id);
  const autonomy = useAutonomy(client, project?.id);
  const policy = autonomy?.data?.effective;
  const [taskKind, setTaskKind] = useState("auto");
  const [templateId, setTemplateId] = useState("");
  const [agentProfileId, setAgentProfileId] = useState("");
  const [skillIds, setSkillIds] = useState<string[]>([]);
  const [skillFilter, setSkillFilter] = useState("");
  const skillSearch = useRef<HTMLInputElement>(null);
  const chosenAgent = agentProfiles.find((agent) => agent.id === agentProfileId);
  const profileSkillIds = new Set(chosenAgent?.skillIds);
  const selectedSkillIds = new Set([...profileSkillIds, ...skillIds]);
  const skillsById = new Map(skills.map((skill) => [skill.id, skill]));
  const selectedSkills = [...selectedSkillIds].map((id) => skillsById.get(id)).filter((skill) => skill !== undefined);
  const skillQuery = skillFilter.trim().toLocaleLowerCase();
  const visibleSkills = skills.filter((skill) => skill.name.toLocaleLowerCase().includes(skillQuery));
  const [naming, setNaming] = useState(false);
  const [templateName, setTemplateName] = useState("");
  const form = useRef<HTMLFormElement>(null);
  const template = templates.find((item) => item.id === templateId);
  const available = templates.filter((item) => !item.projectId || projects.some((candidate) => candidate.id === item.projectId));

  function chooseProject(nextId: string) {
    const next = projects.find((item) => item.id === nextId);
    const directoryId = next?.directories[0]?.id ?? "";
    setProjectId(nextId);
    setTargetDirectoryId(directoryId);
    setDirectoryIds(directoryId ? [directoryId] : []);
  }
  function chooseTemplate(id: string) {
    setTemplateId(id);
    const chosen = templates.find((item) => item.id === id);
    setRunProvider(""); setRunModel("");
    setTaskKind(isTaskPurpose(chosen?.kind) ? chosen.kind : "auto");
    if (chosen?.projectId && chosen.projectId !== project?.id && projects.some((item) => item.id === chosen.projectId)) chooseProject(chosen.projectId);
  }
  function removeSkill(id: string) {
    setSkillIds((current) => current.filter((item) => item !== id));
  }
  function handleSkillKey(event: KeyboardEvent<HTMLFieldSetElement>) {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || event.nativeEvent.isComposing) return;
    const fromSearch = input === skillSearch.current;

    if (event.key === "Backspace" && fromSearch && !input.value && !event.repeat) {
      const last = skillIds.filter((id) => !profileSkillIds.has(id)).at(-1);
      if (last !== undefined) removeSkill(last);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (!fromSearch) input.click();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const options = Array.from(event.currentTarget.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:enabled'));
      const down = event.key === "ArrowDown";
      const next = fromSearch ? (down ? options[0] : options.at(-1)) : options[options.indexOf(input) + (down ? 1 : -1)];
      if (next) next.focus();
      else if (!down && !fromSearch) skillSearch.current?.focus();
    }
  }
  function saveTemplate() {
    if (!form.current || !onSaveTemplate || !templateName.trim()) return;
    const fields = new FormData(form.current);
    const prompt = String(fields.get("prompt") ?? "").trim();
    const title = String(fields.get("title") ?? "").trim();
    const kind = fields.get("kind");
    onSaveTemplate({ name: templateName.trim(), prompt, priority: String(fields.get("priority")) as Priority,
      ...(title ? { title } : {}), ...(isTaskPurpose(kind) ? { kind } : {}), ...(project ? { projectId: project.id } : {}) });
    setNaming(false); setTemplateName("");
  }
  const [picked, setRivals] = useState<[string, string]>(["", ""]);
  // The agents arrive after the first render; until the operator picks, the first two are used.
  const rivals: [string, string] = [picked[0] || agents[0]?.id || "", picked[1] || agents[1]?.id || ""];
  const comparable = Boolean(onCompare) && agents.length >= 2 && project?.isolation !== "direct" && Boolean(target?.isGitRepository);
  const comparing = compare && comparable;
  const inherited = taskDefaultLabel(taskKind, providers, chosenAgent, defaults);
  const runnable = providers.filter((item) => isTaskPurpose(taskKind) ? supportsPurpose(item, taskKind) : item.preferences.enabled && item.roles.implementer);
  const [runProvider, setRunProvider] = useState(draft?.agent && draft.agent !== "auto" ? draft.agent : "");
  const [runModel, setRunModel] = useState("");
  const [models, setModels] = useState<{ key: string; items: Array<{ id: string; name: string }> } | null>(null);
  const chosenProvider = runnable.find((item) => item.provider === runProvider);
  const inheritedProvider = chosenAgent?.provider ?? (isTaskPurpose(taskKind) ? (defaults?.data?.project[taskKind] ?? defaults?.data?.global[taskKind])?.provider : undefined);
  const runConflict = policy ? autonomyConflict(providers, runProvider || inheritedProvider) : "";
  const compareConflict = policy && comparing && rivals.some((id) => !providers.some((item) => item.provider === id && item.supportsAutonomy))
    ? "A comparação exige dois provedores compatíveis com o perfil." : "";
  const execution = useExecutionSettings(client, project?.id);
  const targets: Array<string | undefined> = comparing ? rivals : [runProvider || inheritedProvider];
  const executionIssue = targets.map((id) => executionConflict(execution?.data, id, { area: false, autonomy: Boolean(policy) })).find(Boolean) ?? "";
  const exhausted = providers.filter((item) => item.usage?.quota?.state === "exhausted" && (comparing ? rivals.includes(item.provider) : item.provider === (!runProvider ? chosenAgent?.provider : runProvider)));
  const modelKey = chosenProvider?.transport === "acp" && target ? `${chosenProvider.provider}:${target.id}` : "";
  useEffect(() => {
    if (!modelKey || !loadModels || !chosenProvider || !target) return;
    let alive = true;
    loadModels(chosenProvider.provider, target.id).then((items) => { if (alive) setModels({ key: modelKey, items }); }, () => { if (alive) setModels({ key: modelKey, items: [] }); });
    return () => { alive = false; };
    // The key names the provider and folder the models belong to.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelKey]);
  const modelChoices = models && models.key === modelKey ? models.items : [];
  // Set by "Só salvar na fila" right before the form submits; any other submit creates and runs.
  const queueOnly = useRef(false);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!project || !target || busy) return;
    const fields = new FormData(event.currentTarget);
    const kind = fields.get("kind");
    const input: CreateTaskInput = {
      projectId: project.id,
      targetDirectoryId: target.id,
      directoryIds: [target.id, ...directoryIds.filter((id) => id !== target.id && project.directories.some((directory) => directory.id === id))],
      title: String(fields.get("title") ?? "").trim() || titleFrom(String(fields.get("prompt") ?? "")),
      prompt: String(fields.get("prompt")),
      priority: String(fields.get("priority")) as Priority,
      ...(isTaskPurpose(kind) ? { kind } : {}),
      ...(chosenAgent ? { agentProfileId: chosenAgent.id } : {}),
      ...(skillIds.length ? { skillIds } : {}),
    };
    // Folders checked here are the operator's own choice: no second approval for several of them.
    if (input.directoryIds.length > 1) input.scopeConfirmed = true;
    const saveOnly = queueOnly.current;
    queueOnly.current = false;
    if (!saveOnly && (runConflict || compareConflict || executionIssue)) return;
    if (comparing && onCompare) onCompare({ ...input, directoryIds: [target.id] }, rivals);
    else onSubmit(input, saveOnly ? null : { ...operationChoice(runProvider), ...(runModel && modelChoices.some((item) => item.id === runModel) ? { model: runModel } : {}) });
  }

  if (!project) return (
    <div className="composer-empty">
      <p>Cadastre um projeto local para indicar onde a tarefa será executada.</p>
      <button className="primary" type="button" disabled={busy} onClick={onRegisterProject}><FolderGit2 size={17} /> Cadastrar projeto</button>
    </div>
  );

  return (
    // Choosing a template remounts the fields so they start from its text.
    <form className="task-composer" onSubmit={submit} ref={form} key={templateId || "blank"}>
      {available.length > 0 && (
        <div className="composer-template">
          <label>
            Começar de um modelo
            <Select value={templateId} onChange={chooseTemplate} searchable={available.length > 8}
              options={[{ value: "", label: "Em branco" }, ...available.map((item) => ({ value: item.id, label: item.name }))]} />
          </label>
          {template && onDeleteTemplate && <button type="button" className="text-button danger" disabled={busy} onClick={() => { onDeleteTemplate(template); setTemplateId(""); }}><Trash2 size={14} aria-hidden="true" /> Excluir modelo</button>}
        </div>
      )}
      <label className="composer-prompt">
        Solicitação
        <textarea name="prompt" required maxLength={20000} rows={6} autoFocus onKeyDown={submitOnShortcut} defaultValue={template?.prompt ?? draft?.prompt}
          placeholder="Descreva o que o agente deve fazer: o objetivo, o contexto e como saber que ficou pronto." />
      </label>
      <label>
        Título
        <input name="title" maxLength={160} defaultValue={template?.title ?? draft?.title} placeholder="Opcional: usamos a primeira linha da solicitação" />
      </label>
      <div className="composer-target">
        <label>
          Projeto
          <Select value={project.id} onChange={chooseProject} searchable={projects.length > 8} searchLabel="Filtrar projetos"
            options={projects.map((item) => ({ value: item.id, label: item.name }))} />
        </label>
        <label>
          Pasta principal
          <Select value={target?.id ?? ""} onChange={(directoryId) => {
            setTargetDirectoryId(directoryId);
            setDirectoryIds((current) => [directoryId, ...current.filter((item) => item !== directoryId)]);
          }} options={project.directories.map((directory) => ({ value: directory.id, label: directory.name, description: directory.path }))} />
        </label>
      </div>
      {(agentProfiles.length > 0 || skills.length > 0) && (
        <details className="composer-options" open={Boolean(chosenAgent) || skillIds.length > 0}>
          <summary>Agente e skills{chosenAgent || selectedSkillIds.size ? ` · ${[chosenAgent?.name, selectedSkillIds.size ? `${selectedSkillIds.size} skill${selectedSkillIds.size === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ")}` : ""}</summary>
          {agentProfiles.length > 0 && <label>
            Agente
            <Select value={agentProfileId} onChange={setAgentProfileId} searchable={agentProfiles.length > 8}
              options={[{ value: "", label: "Nenhum (só o pedido)" }, ...agentProfiles.map((agent) => ({ value: agent.id, label: agent.name, description: agent.role || undefined }))]} />
            <small>{chosenAgent ? `Envia a função, as instruções e ${chosenAgent.skillIds.length} skill(s) do agente${chosenAgent.provider ? `. Prefere ${chosenAgent.provider}${chosenAgent.model ? ` (${chosenAgent.model})` : ""} quando você usar o padrão` : ""}.` : "A função, as instruções e as skills do agente acompanham o pedido em qualquer provedor."}</small>
          </label>}
          {skills.length > 0 && <fieldset className="task-scope catalog-skills" onKeyDown={handleSkillKey}>
            <legend>Skills desta tarefa ({selectedSkillIds.size})</legend>
            {selectedSkills.length > 0 && <ul className="task-side-skills catalog-skill-chips" aria-label="Skills selecionadas">
              {selectedSkills.map((skill) => <li key={skill.id} title={skill.name}>
                <span className="catalog-skill-name">{skill.name}</span>
                {profileSkillIds.has(skill.id) ? <span className="catalog-skill-origin">Do agente</span>
                  : <button type="button" aria-label={`Remover ${skill.name}`} onClick={() => {
                    removeSkill(skill.id);
                    skillSearch.current?.focus();
                  }}><X size={14} aria-hidden="true" /></button>}
              </li>)}
            </ul>}
            <input ref={skillSearch} className="explorer-filter" type="search" value={skillFilter} placeholder="Filtrar skills…" aria-label="Filtrar skills"
              onChange={(event) => setSkillFilter(event.target.value)} />
            <div className="catalog-skill-options">
              {visibleSkills.length === 0 && <p className="catalog-skill-empty">Nenhuma skill encontrada.</p>}
              {visibleSkills.map((skill) => {
                const fromProfile = profileSkillIds.has(skill.id);
                return <label key={skill.id} className="scope-option" title={skill.description ? `${skill.name} — ${skill.description}` : skill.name}>
                  <input type="checkbox" checked={selectedSkillIds.has(skill.id)} disabled={fromProfile}
                    aria-description={[fromProfile ? "Do agente" : "", skill.description].filter(Boolean).join(". ") || undefined}
                    onChange={(event) => {
                      if (event.target.checked) setSkillIds((current) => [...current, skill.id]);
                      else removeSkill(skill.id);
                    }} />
                  <span className="catalog-skill-name">{skill.name}</span>
                  {fromProfile && <span className="catalog-skill-origin" aria-hidden="true">Do agente</span>}
                </label>;
              })}
            </div>
          </fieldset>}
        </details>
      )}
      <details className="composer-options">
        <summary>Tipo, prioridade e pastas</summary>
        <label>
          Tipo de tarefa
          <Select name="kind" value={taskKind} onChange={(kind) => { setTaskKind(kind); setRunProvider(""); setRunModel(""); }}
            options={[{ value: "auto", label: "Classificar pela solicitação" }, ...Object.entries(taskPurposes).map(([value, label]) => ({ value, label }))]} />
          <small>Revisão e planejamento usam só o texto do pedido.</small>
        </label>
        {additional.length > 0 && (
          <fieldset className="task-scope">
            <legend>Outras pastas que a tarefa usa</legend>
            {additional.map((directory) => (
              <label key={directory.id} className="scope-option">
                <input type="checkbox" checked={directoryIds.includes(directory.id)} onChange={(event) => {
                  const checked = event.target.checked;
                  setDirectoryIds((current) => checked ? [...current, directory.id] : current.filter((id) => id !== directory.id));
                }} />
                {directory.name}
              </label>
            ))}
            <small>{policy ? "As pastas marcadas definem o escopo da tarefa. O perfil ainda controla o acesso a cada arquivo." : "As pastas marcadas aqui já valem como a sua confirmação: o agente pode alterar todas."}</small>
          </fieldset>
        )}
        {comparable && (
          <fieldset className="task-scope composer-compare">
            <legend>Comparar provedores</legend>
            <label className="scope-option">
              <input type="checkbox" checked={compare} onChange={(event) => setCompare(event.target.checked)} />
              Rodar com dois provedores ao mesmo tempo e comparar as alterações
            </label>
            {compare && <div className="composer-target">
              {([0, 1] as const).map((index) => (
                <label key={index}>
                  {index === 0 ? "Primeiro provedor" : "Segundo provedor"}
                  <Select value={rivals[index]} onChange={(value) => setRivals(index === 0 ? [value, rivals[1]] : [rivals[0], value])}
                    options={agents.map((agent) => ({ value: agent.id, label: agent.label }))} />
                </label>
              ))}
            </div>}
            <small>Cada provedor trabalha na própria cópia separada, com branch própria. Você escolhe qual versão manter depois das execuções.</small>
            {compare && rivals[0] === rivals[1] && <small className="error-text">Escolha dois provedores diferentes.</small>}
          </fieldset>
        )}
        <label>
          Prioridade
          <Select<Priority> name="priority" defaultValue={template?.priority ?? "normal"}
            options={[{ value: "critical", label: "Crítica" }, { value: "high", label: "Alta" }, { value: "normal", label: "Normal" }, { value: "low", label: "Baixa" }]} />
        </label>
      </details>
      {error && <div className="error" role="alert">{error}</div>}
      {onSaveTemplate && (naming ? (
        <div className="composer-save-template">
          <label>
            Nome do modelo
            <input value={templateName} maxLength={100} autoFocus placeholder="Ex.: Revisar pull request" onChange={(event) => setTemplateName(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); saveTemplate(); } }} />
          </label>
          <button type="button" className="secondary" disabled={busy || !templateName.trim()} onClick={saveTemplate}>Salvar modelo</button>
          <button type="button" className="text-button" onClick={() => setNaming(false)}>Cancelar</button>
        </div>
      ) : (
        <button type="button" className="text-button composer-save-trigger" disabled={busy} onClick={() => { setNaming(true); setTemplateName(template?.name ? `${template.name} (cópia)` : ""); }}>
          <BookmarkPlus size={14} aria-hidden="true" /> Salvar como modelo
        </button>
      ))}
      <div className="composer-footer">
        <AutonomySummary policy={policy} providers={runnable} error={autonomy?.error} conflict={comparing ? compareConflict : runConflict} />
        <ExecutionSettingsNotice summary={executionSummary(execution?.data, comparing ? undefined : targets[0])} conflict={executionIssue} error={execution?.error} />
        {exhausted.length > 0 && <small role="alert">{exhausted.map((item) => item.label).join(", ")}: cota esgotada. A execução será recusada enquanto a cota estiver esgotada.</small>}
        <small><kbd>Ctrl</kbd> + <kbd>Enter</kbd> {comparing ? "cria" : "cria e executa"}.</small>
        {!comparing && <div className="composer-run" role="group" aria-label="Quem executa">
          <Select aria-label="Provedor que executa" size="compact" value={runProvider} disabled={busy} onChange={(value) => { setRunProvider(value); setRunModel(""); }}
            options={[{ value: "", label: "Usar padrão", description: inherited }, { value: "auto", label: "Automático" }, ...runnable.map((item) => ({ value: item.provider, label: `${item.label}${policy && !item.supportsAutonomy ? " (incompatível)" : !item.available ? " (não encontrado)" : item.authenticated === false ? " (falta entrar)" : ""}`, disabled: (Boolean(policy) && !item.supportsAutonomy) || !item.available || item.authenticated === false }))]} />
          {!runProvider && <small>{inherited}</small>}
          {modelChoices.length > 0 && <Select aria-label="Modelo" size="compact" value={runModel} disabled={busy} onChange={setRunModel} searchable={modelChoices.length > 8}
            options={[{ value: "", label: "Modelo padrão" }, ...modelChoices.map((model) => ({ value: model.id, label: model.name }))]} />}
        </div>}
        {!comparing && <button type="submit" className="secondary" disabled={busy || !target} onClick={() => { queueOnly.current = true; window.setTimeout(() => { queueOnly.current = false; }, 0); }}>Só salvar na fila</button>}
        <button className="primary" disabled={busy || !target || Boolean(runConflict || compareConflict || executionIssue) || (comparing && rivals[0] === rivals[1])}><Play size={16} aria-hidden="true" /> {busy ? "Criando…" : comparing ? "Criar e comparar" : "Criar e executar"}</button>
      </div>
    </form>
  );
}

/** Ctrl+Enter (or Cmd+Enter) submits the form, as in a chat composer. */
export function submitOnShortcut(event: KeyboardEvent<HTMLTextAreaElement>): void {
  if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
  event.preventDefault();
  event.currentTarget.form?.requestSubmit();
}

/** A title from the first meaningful line of the request, without Markdown marks, up to 80 characters. */
export function titleFrom(prompt: string): string {
  const line = prompt.split(/\r?\n/).map((item) => item.replace(/^[\s#>*\-\d.)]+/, "").replace(/[*_`]/g, "").trim()).find(Boolean) ?? "Nova tarefa";
  return line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line;
}

import { useEffect, useId, useState } from "react";
import { ArrowRight, Check, Compass, FolderPlus, PlugZap } from "lucide-react";

import type { Project, ProviderStatus } from "../services/contracts.js";
import { providerState } from "./ProvidersPage.js";
import "./interface-profile.css";

export type InterfaceMode = "guided" | "technical";
type Familiarity = "" | "new" | "some" | "regular";
type Answers = { worksInIT: "" | "yes" | "no"; ai: Familiarity; git: Familiarity };
export type InterfacePreference = { mode: InterfaceMode; answers: Answers; skipped: boolean };

const emptyAnswers: Answers = { worksInIT: "", ai: "", git: "" };
const key = "eleazar.interfaceProfile.v1";
const familiar = (value: unknown): value is Familiarity => value === "" || value === "new" || value === "some" || value === "regular";

function readPreference(): InterfacePreference | null {
  try {
    const saved = JSON.parse(window.localStorage.getItem(key) ?? "null");
    if ((saved?.mode !== "guided" && saved?.mode !== "technical") || typeof saved.skipped !== "boolean") return null;
    const answers = saved.answers;
    if (!answers || (answers.worksInIT !== "" && answers.worksInIT !== "yes" && answers.worksInIT !== "no") || !familiar(answers.ai) || !familiar(answers.git)) return null;
    return { mode: saved.mode, answers, skipped: saved.skipped };
  } catch { return null; }
}

export function useInterfacePreference() {
  const [preference, setPreference] = useState(readPreference);
  useEffect(() => {
    if (!preference) return;
    try { window.localStorage.setItem(key, JSON.stringify(preference)); }
    catch { /* The current tab can still use the selected presentation. */ }
  }, [preference]);
  return [preference, setPreference] as const;
}

export function recommendInterface(answers: Answers): InterfaceMode {
  return answers.worksInIT === "yes" &&
    (answers.ai === "some" || answers.ai === "regular") &&
    (answers.git === "some" || answers.git === "regular") ? "technical" : "guided";
}

export function InterfaceQuestionnaire({ current, onSave }: {
  current: InterfacePreference | null;
  onSave(value: InterfacePreference): void;
}) {
  const [answers, setAnswers] = useState<Answers>(current?.answers ?? emptyAnswers);
  const [mode, setMode] = useState<InterfaceMode | null>(current && !current.skipped ? current.mode : null);
  const [saved, setSaved] = useState(false);
  const recommendation = recommendInterface(answers);
  const modeGroup = useId();

  function update<K extends keyof Answers>(question: K, value: Answers[K]) {
    setAnswers((previous) => ({ ...previous, [question]: value }));
    setSaved(false);
  }

  return (
    <form className="interface-questionnaire" onSubmit={(event) => {
      event.preventDefault();
      onSave({ mode: mode ?? recommendation, answers, skipped: false });
      setSaved(true);
    }}>
      <p>As respostas são opcionais e ficam neste navegador. Elas só mudam as explicações da interface, nunca o acesso aos arquivos ou as aprovações.</p>
      <div className="interface-questions">
        <label>Você trabalha com TI?
          <select value={answers.worksInIT} onChange={(event) => update("worksInIT", event.target.value as Answers["worksInIT"])}>
            <option value="">Prefiro não responder</option><option value="yes">Sim</option><option value="no">Não</option>
          </select>
        </label>
        <label>Quanto você já usou ferramentas de IA?
          <FamiliarityPicker value={answers.ai} onChange={(value) => update("ai", value)} />
        </label>
        <label>Quanto você já usou Git?
          <FamiliarityPicker value={answers.git} onChange={(value) => update("git", value)} />
        </label>
      </div>
      <fieldset className="interface-modes">
        <legend>Como você quer usar o Eleazar?</legend>
        <label>
          <input type="radio" name={modeGroup} checked={(mode ?? recommendation) === "guided"} onChange={() => { setMode("guided"); setSaved(false); }} />
          <span><strong>Guiada{recommendation === "guided" ? " · sugerida" : ""}</strong><small>Explicações e orientações nos primeiros passos.</small></span>
        </label>
        <label>
          <input type="radio" name={modeGroup} checked={(mode ?? recommendation) === "technical"} onChange={() => { setMode("technical"); setSaved(false); }} />
          <span><strong>Técnica{recommendation === "technical" ? " · sugerida" : ""}</strong><small>Interface mais enxuta, com as mesmas ferramentas.</small></span>
        </label>
      </fieldset>
      <div className="interface-profile-actions">
        <button className="primary" type="submit">Salvar interface</button>
        {saved && <span role="status">Preferências aplicadas.</span>}
      </div>
    </form>
  );
}

function FamiliarityPicker({ value, onChange }: { value: Familiarity; onChange(value: Familiarity): void }) {
  return <select value={value} onChange={(event) => onChange(event.target.value as Familiarity)}>
    <option value="">Prefiro não responder</option><option value="new">Nunca usei</option><option value="some">Já usei algumas vezes</option><option value="regular">Uso com frequência</option>
  </select>;
}

export function InterfaceWelcome({ onSave, onSkip }: {
  onSave(value: InterfacePreference): void;
  onSkip(value: InterfacePreference): void;
}) {
  return <section className="interface-first-run" aria-label="Configuração inicial">
    <details>
      <summary><Compass size={17} aria-hidden="true" /> Personalize o Eleazar</summary>
      <InterfaceQuestionnaire current={null} onSave={onSave} />
    </details>
    <button className="text-button" type="button" onClick={() => onSkip({ mode: "technical", answers: emptyAnswers, skipped: true })}>Pular personalização</button>
  </section>;
}

export function WorkspaceGuide({ projects, providers, providersLoading, providersError, onAddProject }: {
  projects: Project[];
  providers: ProviderStatus[];
  providersLoading: boolean;
  providersError: string;
  onAddProject(): void;
}) {
  const folderReady = projects.some((project) => project.directories.length > 0);
  const agent = providers.find((provider) => providerState(provider).tone === "completed");
  const agentState = agent
    ? `${agent.label} conectado.`
    : providersLoading ? "Verificando os agentes…"
    : providersError ? "Não foi possível verificar os agentes."
    : providers.some((provider) => providerState(provider).tone === "waiting_approval") ? "Há agente disponível, mas a conta ainda não foi confirmada."
    : "Conecte a conta de um agente para enviar pedidos.";
  return <details className="interface-guide" open={!folderReady || (!agent && !providersLoading)}>
    <summary><Compass size={17} aria-hidden="true" /> Primeiros passos</summary>
    <ol>
      <li>
        <strong>{folderReady ? <Check size={16} aria-hidden="true" /> : <FolderPlus size={16} aria-hidden="true" />} Cadastre uma pasta</strong>
        <p>{folderReady ? "Você já tem uma pasta cadastrada." : "Escolha a pasta local de um projeto para indicar onde o Eleazar pode trabalhar."}</p>
        {!folderReady && <button type="button" className="secondary" onClick={onAddProject}><FolderPlus size={15} aria-hidden="true" /> Cadastrar projeto</button>}
      </li>
      <li>
        <strong>{agent ? <Check size={16} aria-hidden="true" /> : <PlugZap size={16} aria-hidden="true" />} Confira a conta de um agente</strong>
        <p>{agentState}</p>
        {!agent && <a className="secondary" href="#/providers">Ver agentes <ArrowRight size={15} aria-hidden="true" /></a>}
      </li>
    </ol>
    <p>Git guarda versões no computador. GitHub é um serviço separado para hospedar e compartilhar projetos. Nenhum dos dois é exigido para cadastrar uma pasta, mas, sem Git, o agente trabalha nos arquivos originais e o Eleazar não pode desfazer automaticamente. Faça uma cópia antes.</p>
  </details>;
}

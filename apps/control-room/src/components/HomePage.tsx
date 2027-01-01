import { useEffect, useState } from "react";
import { Activity, ArrowRight, CheckCircle2, Clock3, FolderGit2, Inbox, ListTodo, MessageSquare, PlugZap, Plus } from "lucide-react";
import { chatHash } from "./ChatPage.js";
import { projectHash } from "./ProjectPage.js";
import { providerState } from "./ProvidersPage.js";
import { AgentGlyph } from "./AgentGlyph.js";
import { taskStatusLabel } from "../services/labels.js";
import { lastChatHash } from "../services/startup.js";
import { budgetName } from "../../../../src/core/consumption-budget.js";
import type { Conversation, ControlRoomClient, ControlRoomSnapshot, ProviderStatus } from "../services/contracts.js";
import type { InboxItem } from "../services/inbox.js";

export function HomePage({ client, snapshot, inbox, goalsWaiting = 0, providers, providersLoading, providersError, newChat }: {
  client: ControlRoomClient;
  snapshot: ControlRoomSnapshot;
  inbox: InboxItem[];
  goalsWaiting?: number;
  providers: ProviderStatus[];
  providersLoading: boolean;
  providersError: string;
  newChat: string;
}) {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [conversationStatus, setConversationStatus] = useState<"loading" | "ready" | "error">("loading");
  useEffect(() => {
    let current = true;
    void client.listConversations().then((items) => {
      if (!current) return;
      setConversations(items);
      setConversationStatus("ready");
    }).catch(() => { if (current) setConversationStatus("error"); });
    return () => { current = false; };
  }, [client]);

  const { projects, tasks, runs } = snapshot;
  const today = new Date().toDateString();
  const completed = tasks.filter((task) => task.status === "completed" && new Date(
    runs.find((run) => run.taskId === task.id && run.status === "completed")?.finishedAt ?? task.updatedAt,
  ).toDateString() === today).length;
  const running = tasks.filter((task) => task.status === "running" || task.status === "planning").length;
  const metrics = [
    { label: "Em execução", value: running, icon: Activity, href: "#/tasks", tone: "accent" },
    { label: "Aguardando você", value: inbox.length + goalsWaiting, icon: Inbox, href: "#/inbox", tone: "warning" },
    { label: "Tarefas concluídas hoje", value: completed, icon: CheckCircle2, href: "#/tasks", tone: "success" },
    { label: "Provedores prontos", value: providers.length ? `${providers.filter((provider) => providerState(provider).tone === "completed").length}/${providers.length}` : "—", icon: PlugZap, href: "#/providers", tone: "neutral" },
  ];
  const taskItems = tasks.map((task) => ({
    title: task.title, href: inbox.find((item) => item.task.id === task.id)?.href ?? `#/tasks/${encodeURIComponent(task.id)}`,
    at: task.updatedAt, projectId: task.projectId, label: taskStatusLabel[task.status], status: task.status, icon: ListTodo,
  }));
  const chatItems = conversations.map((conversation) => ({
    title: conversation.title, href: chatHash(conversation.id, conversation.projectId), at: conversation.updatedAt,
    projectId: conversation.projectId, label: conversation.space === "code" ? "Code" : "Chat", icon: MessageSquare,
  }));
  const activity = [...taskItems, ...chatItems].sort((a, b) => b.at.localeCompare(a.at));
  const recentProjects = projects.map((project) => ({ project, at: activity.find((item) => item.projectId === project.id)?.at ?? project.createdAt }))
    .sort((a, b) => b.at.localeCompare(a.at)).slice(0, 4);
  const lastChat = lastChatHash();

  return <div className="home-page">
    <header className="home-hero">
      <div><h1>Início</h1><p>Acompanhe seu trabalho e retome de onde parou.</p></div>
      <a className="primary" href={newChat}><Plus size={17} aria-hidden="true" /> Nova conversa</a>
    </header>
    <section className="home-metrics" aria-label="Visão geral">
      {metrics.map(({ label, value, icon: Icon, href, tone }) => <a className="home-metric" href={href} key={label}>
        <span className={`home-metric-icon ${tone}`}><Icon size={19} aria-hidden="true" /></span>
        <strong>{value}</strong><span>{label}</span>
      </a>)}
    </section>
    <div className="home-grid">
      <section className="home-panel home-activity" aria-labelledby="home-activity-title">
        <header><h2 id="home-activity-title"><Clock3 size={18} aria-hidden="true" /> Continue de onde parou</h2>
          {lastChat && <a className="text-button" href={lastChat}>Última conversa <ArrowRight size={15} aria-hidden="true" /></a>}
        </header>
        {activity.length ? <ul className="home-list">
          {activity.slice(0, 6).map(({ title, href, at, projectId, label, icon: Icon, ...item }) => <li key={href}>
            <a href={href}><span className="home-row-icon"><Icon size={17} aria-hidden="true" /></span>
              <span className="home-row-main"><strong>{title}</strong><small>{projects.find((project) => project.id === projectId)?.name ?? "Workspace"} · {new Date(at).toLocaleDateString("pt-BR")}</small></span>
              <span className={"status" in item ? `status ${item.status}` : "home-chat-label"}>{label}</span>
              <ArrowRight size={15} className="home-row-arrow" aria-hidden="true" />
            </a>
          </li>)}
        </ul> : conversationStatus === "ready" && <p>Aqui aparecem as tarefas e conversas recentes.</p>}
        {conversationStatus !== "ready" && <p role="status">{conversationStatus === "loading" ? "Carregando conversas recentes…" : "Não foi possível carregar as conversas recentes."}</p>}
      </section>
      <section className="home-panel" aria-labelledby="home-projects-title">
        <header><h2 id="home-projects-title"><FolderGit2 size={18} aria-hidden="true" /> Projetos recentes</h2><a className="text-button" href="#/projects">Ver projetos <ArrowRight size={15} aria-hidden="true" /></a></header>
        {recentProjects.length ? <ul className="home-list">
          {recentProjects.map(({ project }) => <li key={project.id}><a href={projectHash(project.id)}>
            <span className="home-row-icon"><FolderGit2 size={17} aria-hidden="true" /></span>
            <span className="home-row-main"><strong>{project.name}</strong><small>{project.directories.map((directory) => directory.name).join(" · ") || project.path}</small></span>
            <ArrowRight size={15} className="home-row-arrow" aria-hidden="true" />
          </a></li>)}
        </ul> : <p>Cadastre um projeto para acessar suas pastas e tarefas.</p>}
      </section>
      <section className="home-panel" aria-labelledby="home-usage-title">
        <header><h2 id="home-usage-title"><PlugZap size={18} aria-hidden="true" /> Consumo dos provedores</h2><a className="text-button" href="#/providers">Ver provedores <ArrowRight size={15} aria-hidden="true" /></a></header>
        {providersError ? <p role="status">Consumo indisponível. {providersError}</p> : providers.length ? <ul className="home-usage-list">
          {providers.map(({ label, provider, usage }) => {
            const percent = usage.quota?.usedPercent ?? usage.usedPercent;
            const source = usage.quota?.source === "budget" ? usage.quota.budget ? `do ${budgetName(usage.quota.budget)}` : "do orçamento diário" :"do limite da conta";
            return <li key={provider}>
              <AgentGlyph provider={provider} size={20} />
              <div><strong>{label}</strong>
                {percent !== null ? <><progress aria-label={`Consumo de ${label}`} value={percent} max={100} /><small>{percent.toLocaleString("pt-BR")}% {source}</small></>
                  : usage.todayTokens !== null ? <small>{usage.todayTokens.toLocaleString("pt-BR")} tokens hoje no Eleazar</small> : <small>Consumo indisponível</small>}
              </div>
            </li>;
          })}
        </ul> : <p role="status">{providersLoading ? "Consultando provedores…" : "Nenhum provedor encontrado."}</p>}
      </section>
    </div>
  </div>;
}

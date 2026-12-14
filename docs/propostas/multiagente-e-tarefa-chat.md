# Proposta: múltiplos agentes por requisição e unificação de tarefa/chat

Status: análise e proposta (nenhum código de produção alterado).
Base: `main` em `9f723b3`. As referências `arquivo:linha` apontam para esse estado.

## Resumo

- **Multiagente já é viável hoje, em parte.** O modo *fan-out* existe como "Comparar provedores": cria N tarefas com o mesmo `comparisonId`, cada uma na própria branch e worktree, e as mostra lado a lado em `#/comparisons/:id`. Hoje ele aceita de 2 a 3 agentes pela API, 2 pela UI, só no formulário de tarefa e só com uma pasta Git. Generalizar esse modo (chat, N agentes, cancelamento em grupo e limite de concorrência) leva **cerca de 3 a 4 dias**.
- O modo *pipeline* (um executa, outro revisa) já pode ser feito **manualmente**: uma continuação da tarefa aceita outro provedor e roda na mesma worktree. Ainda falta encadear os passos automaticamente e dar ao revisor um modo só leitura. Esforço: **cerca de 4 a 6 dias**.
- O modo *subtarefas* já existe sem dependências: o coordenador propõe até 8 tarefas, cada uma com seu agente. Faltam dependências entre tarefas, integração das branches e uma visão de grupo. Esforço: **cerca de 2 semanas**. Recomendo deixá-lo por último.
- **Recomendação para tarefa/chat:** unificar, mas sem trocar a tabela de tarefas. A **conversa** passa a ser o contêiner do pedido e a **tarefa** continua como a unidade de execução (worktree, branch, turnos, publicação). Cada mensagem pode gerar 0..N tarefas, e essa ligação passa a ter uma coluna própria. A migração é aditiva e não altera dados existentes.

---

## Parte 1. Viabilidade de múltiplos agentes por requisição

### 1.1 Como funciona hoje

#### Tarefa

| Etapa | Onde | Como |
|---|---|---|
| Modelo | `src/core/control-room.ts:49-78` (`ControlRoomTask`) | `projectId`, `title`, `prompt`, `priority`, `status`, `kind`, `targetDirectoryId`, `directoryIds`, `usesWorktree`, `branch`, `dispatchLease`, `comparisonId`, `agentProfileId`, `profileGuidanceOnly`, `skillIds`. **A tarefa não tem campo de agente.** O agente é escolhido a cada turno e fica gravado na execução. |
| Execução (turno) | `src/core/control-room.ts:175-193` (`TaskExecution`) | `provider`, `status`, `prompt` (mensagem de continuação), `output`, `usage`, `transport`, `model`, `sessionId`. Uma tarefa tem N execuções: `architecture.md:66`. |
| Persistência | `src/persistence/sqlite-control-room-store.ts:584-614` | `tasks`, `task_directory_scopes`, `executions`, `execution_events`, `execution_logs`, `execution_permissions`, `execution_file_changes`, `delegation_decisions`, `task_transitions`, `task_worktrees`, `task_outbound_actions`. Colunas acrescentadas depois em `:641-649` (`comparison_id`, `agent_profile_id`, `skill_ids_json`…). |
| Criação | `ControlRoomService.createTask`, `src/core/control-room-service.ts:164-202` | Valida o escopo. O status inicial é `queued`, ou `waiting_approval` quando há mais de uma pasta e o escopo não foi confirmado (`:192`). |
| "Fila" | — | **Não existe worker de fila.** `queued` é só um estado: nada inicia sozinho. O executor "Starts only user-requested tasks" (`src/control-room/task-executor.ts:40`). Uma tarefa começa por "Criar e executar" (`createAndStart`, `:113`), por "Executar", pela delegação automática do chat ou por uma comparação. |
| Seleção de agente | `task-executor.ts:198-211` e `src/core/router.ts:50-54, 96-102` | Ordem: imagem aprovada para um provedor, depois provedor explícito, depois provedor do perfil e por fim o Automático. Uma escolha explícita nunca é trocada (`router.ts:52`). O Automático só considera provedores `enabled && automatic && implementer` e penaliza ou exclui por cota (`router.ts:96-102`). |
| Claim/lease | `ControlRoomService.dispatch`, `control-room-service.ts:314-367`; `SqliteControlRoomStore.claimDispatch`, `sqlite-control-room-store.ts:234-251` | Uma transação SQLite move `queued/completed/failed` para `planning`, grava o lease e cria a execução. Uma pasta direta fica bloqueada por interseção de escopo (`:240`, `hasActiveDispatchForDirectories` `:141-151`). **Uma tarefa em worktree não ocupa esse lock.** |
| Worktree | `src/core/git-worktree-provisioner.ts:10-75` | Uma branch por **tarefa** (`eleazar/<titulo>-<id>`, `:73-75`) e uma worktree por pasta do escopo. Os turnos seguintes a reutilizam (`control-room-service.ts:342-348`). |
| Processo | `task-executor.ts:252-270`, `runAndPersist` `:274-302` | Um `AbortController` por execução em `active: Map<executionId, …>` (`:42`). O processo ACP roda em segundo plano (`void this.runAndPersist`, `:270`). **Não há limite de concorrência.** |
| Streaming | `task-executor.ts:261` (`onUpdate` → `recordAgentUpdate`) e `local-api.ts:528-593` (SSE) | Os eventos ficam em `execution_events` com sequência e podem ser repetidos por Last-Event-ID. Na UI, `ExecutionSession` mostra **uma execução** por vez (`TaskWorkspace.tsx:95`). |
| Cancelamento | `task-executor.ts:70-74` | Funciona por execução: `service.cancelExecution`, depois `abort()` e por fim a liberação das permissões pendentes. |
| Recuperação | `src/control-room/serve.ts:23` | Ao reiniciar o host, as execuções que estavam rodando viram `failed`, e "Retomar" reaproveita a sessão ACP (`task-executor.ts:161-170`). |

#### Chat

| Etapa | Onde | Como |
|---|---|---|
| Modelo | `src/core/conversations.ts:14-63` | `Conversation { id, title, projectId }`. `ConversationMessage { role, mode: "chat"/"coordinator", kind: "text"/"proposals"/"redirect", content, proposals[], status }`. `TaskProposal { projectId, targetDirectoryId, directoryIds, title, prompt, agent, status: proposed/executed/dismissed, taskId }`. |
| Persistência | `sqlite-control-room-store.ts:625-635` | `conversations`, `conversation_messages` (as **propostas ficam como JSON** em `proposals_json`), `conversation_images`, `conversation_events`. |
| Envio | `ConversationService.send`, `src/core/conversation-service.ts:81-107` | Só aceita **uma resposta ativa por conversa** (`:87`, `#active: Map<conversationId, …>`). |
| Agente | `src/control-room/serve.ts:45-47`; `src/adapters/acp-conversation-agent.ts:12-35` | **Sempre Claude**, com o modelo padrão do Claude. No modo chat usa `tools: "read"` nas pastas do projeto. O coordenador usa `tools: "deny"` numa pasta temporária. Nenhuma permissão é concedida (`onPermission: () => null`). |
| Coordenador | `conversations.ts:164-231` | O prompt pede um JSON `{reply, proposals[]}`. `parseCoordinatorReply` valida os ids contra o catálogo e aceita no máximo **8 propostas** (`:190`). Cada proposta aceita **um** `agent` (`"auto"` ou um id, `:228-229`). |
| Proposta → tarefa | `local-api.ts:472-507` (Executar), `src/control-room/conversations.ts:25-34` (auto-delegar) | Executar chama `executor.createAndStart` e grava `proposal.taskId`. Um projeto com `autoDelegate` faz isso sozinho. A ligação tarefa→mensagem **existe só dentro do JSON da mensagem**: a tarefa não sabe de onde veio. |
| Streaming | `conversation-service.ts:212-216, 260-263` | Eventos `message/chunk/updated` em `conversation_events`. Só o modo chat transmite texto parcial. |

### 1.2 Os três modos

#### (a) Fan-out: mesmo prompt para N agentes

**O que já existe:**
- O núcleo: `ControlRoomService.createComparison` (`control-room-service.ts:260-276`) cria uma tarefa por agente com um `comparisonId` compartilhado. `chooseComparisonAttempt` (`:278-286`) cancela as outras e preserva as branches.
- O executor: `startComparison` (`task-executor.ts:91-105`).
- A API: `POST /api/control-room/comparisons` e `GET|POST /comparisons/:id[/choose]` (`local-api.ts:325-346`).
- A UI: um checkbox "Comparar provedores" em `TaskComposer.tsx:261-312`. `ComparisonPage.tsx` mostra os cartões e os diffs em uma grade `repeat(N)` (`:86, :139`). `TaskSidePanel.tsx:45, 90` liga cada tentativa à comparação.
- O isolamento de escrita **já é obrigatório**: a comparação exige Git com worktree (`control-room-service.ts:271-272`). Como cada tarefa tem a própria branch e worktree, as tentativas não entram em conflito de escrita.

**O que falta:**
1. **Pelo chat:** `TaskProposal.agent` aceita um único agente (`conversations.ts:36-37`). Não há como o coordenador propor ou o operador pedir "rodar com Codex e Claude".
2. **Mais de dois agentes na UI:** o estado é uma tupla `[string, string]` (`TaskComposer.tsx:106-108`). A API aceita até 3 (`local-api.ts:331`).
3. **O mesmo agente com modelos diferentes:** os rótulos precisam ser únicos (`control-room-service.ts:266`), e `startComparison` não repassa `model` nem `editPolicy` (`task-executor.ts:101`).
4. **Paralelismo real no início:** as tentativas iniciam **em série**, porque cada uma espera `start`, e `start` espera a preparação da worktree (`task-executor.ts:93, 99-103`). A execução dos agentes corre em paralelo; a preparação não.
5. **Cancelamento em grupo:** não há rota para cancelar uma comparação inteira, e `choose` recusa enquanto algum agente roda (`control-room-service.ts:283`).
6. **Escopo com várias pastas:** é bloqueado (`:269`).

**Riscos:**
- **Concorrência sem teto:** cada tentativa abre um processo CLI/ACP e nada limita o total (`task-executor.ts:42, 270`). Com N agentes vezes M comparações, a máquina e as contas ficam saturadas.
- **Custo:** multiplica os tokens por N. O Automático lê a cota (`router.ts:96-102`), mas a comparação usa provedores explícitos, e a escolha explícita **ignora a cota** (`router.ts:96`, `explicit ? null : …`).
- **Disco:** cada tentativa cria uma worktree completa em `.eleazar/worktrees`. O operador tem de removê-las uma a uma (`removeTaskWorktrees`, `control-room-service.ts:386-399`).
- **Permissões:** N agentes pedindo aprovação ao mesmo tempo. A caixa "Precisa de você" já agrega por tarefa (`NeedsYouInbox.tsx`), o que reduz o problema mas não o elimina.

#### (b) Pipeline: um executa, outro revisa

**O que já existe:**
- **Pipeline manual:** `continueTask(taskId, message, preferredProvider)` (`task-executor.ts:150-155`, rota em `local-api.ts:320-323`) aceita outro provedor e roda **na mesma worktree** da tarefa. O painel já mostra "Continuou a tarefa" quando o provedor muda (`TaskSidePanel.tsx:45`). Como os turnos são sequenciais (`requireStartableTask` exige `completed/failed`, `:332-334`), não há conflito de escrita.
- **Revisão cruzada automatizada, só no CLI:** `runCrossReview` (`src/core/cross-review.ts:56`) tem o par fixo Codex → Claude (`:10-11`), no máximo 2 rodadas e aprovação do diff pelo operador. Ela não está ligada ao Control Room (só `src/cli.ts:160-185` a usa).
- **Revisor só leitura:** `AgentRunRequest.tools: "deny" | "read"` (`contracts.ts:101`) já é usado pelo chat (`acp-conversation-agent.ts:19-20`). `EditPolicy "review"` (`contracts.ts:4`) pede aprovação para cada edição.

**O que falta:**
1. Um conceito de "etapa" com papel (executor ou revisor) e um gatilho automático para iniciar a etapa seguinte quando a anterior chega a `completed`.
2. Um turno de revisão com `tools: "read"`. Hoje `start` não repassa `tools` (`task-executor.ts:255-266`).
3. Um prompt de revisão com o diff da etapa anterior. A coleta já existe (`GitChangeCollector`, `task-executor.ts:277-286`, e `execution_file_changes`).
4. Um veredito estruturado (aprovado ou mudanças pedidas, com achados). O contrato já está pronto em `cross-review.ts:13-44` e pode ser reaproveitado.
5. Um limite de rodadas e um ponto de aprovação do operador entre as etapas, seguindo a política de `cross-review.ts:4, 27-28`.

**Riscos:**
- **Laço de correção infinito ou caro:** é preciso um teto de rodadas (o CLI já usa 2).
- **Revisor com acesso de escrita** se o adaptador não respeitar `tools: "read"`. O descritor precisa declarar o suporte, e o host deve recusar provedores que não declaram.
- **Sessão ACP:** o revisor de outro provedor não retoma a sessão do executor (`resumableSession` filtra por provedor, `task-executor.ts:177-184`). O prompt tem de levar o pedido original, o que `makeRunRequest` já faz sem sessão (`:394`).

#### (c) Subtarefas: o coordenador divide e atribui agentes

**O que já existe:**
- O coordenador gera até 8 propostas independentes, inclusive em projetos diferentes, cada uma com seu `agent` (`conversations.ts:168-170, 190`).
- "Executar" em cada cartão, ou execução automática com `autoDelegate` (`src/control-room/conversations.ts:25-34`).
- Cada tarefa tem a própria worktree. Tarefas diretas na mesma pasta se excluem pelo lock de escopo (`sqlite-control-room-store.ts:240`).

**O que falta:**
1. **Dependências** ("B só começa quando A terminar"). As propostas e as tarefas não têm `dependsOn`, e não há worker que inicie uma tarefa quando outra termina.
2. **Integração:** cada subtarefa fica numa branch própria. Não há merge entre elas, e `merge` é proibido por política (`control-room.ts:564-566`, `AGENTS.md:30`). Subtarefas do mesmo repositório que precisem uma da outra exigem uma branch base comum ou uma integração aprovada.
3. **Visão de grupo:** o status agregado só aparece nos cartões da mensagem. A tarefa não aponta de volta para a mensagem (ver 1.1).
4. **Escolha de agente consciente de custo:** o coordenador recebe só `{id, label}` dos agentes (`conversations.ts:99, 142`), sem cota nem especialidade.

**Riscos:** conflitos de merge entre branches irmãs; decomposição ruim do modelo; o maior custo entre os três modos; falhas parciais (2 de 4 subtarefas concluídas) sem um estado de grupo claro.

### 1.3 Questões transversais

| Tema | Situação | Proposta |
|---|---|---|
| Conflito de escrita | Tarefas em worktree têm isolamento total. Tarefas diretas usam lock por escopo (`sqlite-control-room-store.ts:141-151, 240`). | Fan-out e subtarefas em paralelo **exigem worktree**. A regra já existe para comparação (`control-room-service.ts:271`). O pipeline é sequencial e pode rodar direto. |
| Concorrência | Sem limite (`task-executor.ts:42, 270`). | Um semáforo no executor (global e por provedor), configurável em Configurações. As execuções acima do teto ficam em `planning` com o log "aguardando vaga". |
| Custo | A escolha explícita ignora a cota (`router.ts:96`). | Mostrar a estimativa "N agentes" e a cota de cada um antes de confirmar. Bloquear um provedor com cota `exhausted` também no modo explícito, ou pelo menos avisar. |
| Cancelamento | Apenas por execução (`task-executor.ts:70-74`). | `POST /comparisons/:id/cancel` (e, mais tarde, `/groups/:id/cancel`) cancela todas as execuções ativas do grupo. |
| N saídas na UI | `ComparisonPage` já faz uma grade de N colunas com resumo, totais e diff por arquivo (`ComparisonPage.tsx:86-150`). A sessão ao vivo continua sendo de uma execução por vez. | Abas por agente com o `ExecutionSession` de cada tentativa (o componente já aceita `executionId`). A grade fica para o resultado e as abas para o ao vivo. |

### 1.4 Recomendação

**Implementar primeiro o fan-out generalizado.** É o modo com mais coisa pronta: modelo, isolamento, API e tela de comparação. Também é o único que não exige um novo motor de estados. Ele precisa de:
1. Limite de concorrência no executor, que é pré-requisito de qualquer multiagente.
2. Preparação paralela das tentativas e repasse de `model`/`editPolicy`.
3. Cancelamento em grupo.
4. N agentes (até 3) na UI e no chat, com `agents: string[]` na proposta.
5. Abas ao vivo na página de comparação.

Esforço estimado: **3 a 4 dias** de um executor, com testes. O pipeline vem em seguida (4 a 6 dias), reaproveitando `cross-review.ts`. As subtarefas com dependências ficam por último (cerca de 2 semanas) e dependem da unificação da Parte 2 para ter uma visão de grupo.

---

## Parte 2. Tarefa × chat

### 2.1 Diferenças reais

| Dimensão | Tarefa | Chat (conversa) |
|---|---|---|
| **Dados** | `tasks` mais as execuções, eventos, arquivos, worktrees e ações de publicação. Prompt único na criação; os turnos seguintes ficam em `executions.prompt`. | `conversations` mais `conversation_messages`, com propostas em JSON. Não guarda arquivos alterados, branch nem uso de tokens. |
| **Ciclo de vida** | 7 estados com transições validadas (`control-room.ts:6-15, 541-551`), lease, recuperação e retomada de sessão. | Apenas a mensagem tem estado (`streaming/done/failed/cancelled`, `conversations.ts:25`). A conversa não tem estado. A proposta tem `proposed/executed/dismissed`. |
| **Agente** | Qualquer provedor `implementer`, escolhido por turno (explícito, perfil ou Automático). Modelo selecionável. | Sempre Claude, com o modelo padrão (`serve.ts:45-47`). |
| **Permissões** | Escreve na worktree ou na pasta, com `EditPolicy` (`scope`/`review`) e permissões ACP aprovadas pelo operador. Publicação só via `OutboundActionService`. | Só leitura (`tools: "read"`) ou sem ferramentas (`"deny"`). Nunca concede permissão (`acp-conversation-agent.ts:29`). |
| **Contexto** | Pasta-alvo, escopo, perfil e skills (briefing em `task-executor.ts:204`), além de imagens aprovadas para um provedor. | Histórico das últimas 12 mensagens (`conversations.ts:123-135`), catálogo de projetos, referências, memória do projeto e imagens. |
| **Concorrência** | Várias tarefas em paralelo. | Uma resposta ativa por conversa (`conversation-service.ts:87`). |
| **UI** | Quadro/fila, `TaskComposer`, `TaskWorkspace` (abas de conversa, resultado e publicação), `TaskFollowUp`, `ComparisonPage`. | `ChatPage` com os modos "Propor tarefas" e "Perguntar sobre o projeto" (`ChatPage.tsx:303-305`) e `ProposalCard`, que acompanha a tarefa ao vivo (`:421-479`). |

**Por que parecem iguais:** há **duas camadas de conversa aninhadas**. A conversa do chat tem mensagens que geram propostas, e cada proposta vira uma tarefa. Só que a tarefa é, ela mesma, uma conversa: tem turnos com mensagens de continuação (`continueTask`), sessão ACP e `TaskFollowUp`. O usuário fala com um agente nos dois lugares, por caixas de texto parecidas, e decide onde escrever sem um critério claro.

### 2.2 Modelo proposto

**Conversa como contêiner; tarefa como execução.** A tabela `tasks` não é renomeada nem fundida.

```text
Conversa (projeto fixado opcional, padrões)
 └─ Mensagem do usuário
     ├─ resposta do assistente (só leitura)            → modo "perguntar"
     ├─ resposta do coordenador → propostas → tarefas   → modo "propor"
     └─ tarefa(s) criadas direto                        → modo "executar"
             └─ turnos (executions) da tarefa: continuações, revisões
```

Regras:
1. Toda tarefa nova tem `conversation_id` e `origin_message_id`, que podem ser nulos para as tarefas legadas e as criadas pela API sem conversa. A ligação deixa de existir só no JSON da proposta.
2. O composer do chat ganha um terceiro modo, **"Executar"**, que cria a tarefa sem passar pelo coordenador. É o mesmo `createAndStart` usado pelo formulário. O formulário `TaskComposer` passa a ser a versão detalhada desse modo ("Ajustar").
3. **Continuações continuam na tarefa.** Uma mensagem que conversa com o agente que está trabalhando, como "agora corrija o teste", é um turno da tarefa. Uma mensagem que faz um pedido novo é uma mensagem da conversa. A UI da conversa mostra o cartão da tarefa e um link "continuar nesta tarefa". Não é preciso repetir o histórico da tarefa na conversa.
4. **Multiagente se encaixa naturalmente:** uma mensagem pode gerar N tarefas, seja em fan-out (mesmo `comparisonId`), em subtarefas ou em pipeline (turnos da mesma tarefa).

**Por que não fundir tudo numa entidade só:** a tarefa carrega invariantes que o chat não tem e não deve ter, como lease, worktree, branch, permissões de escrita, publicação e o lock de escopo. Misturar isso com mensagens só leitura enfraqueceria a separação de segurança (`AGENTS.md:30`; `acp-conversation-agent.ts:8-10`). Unificar o **contêiner e a navegação** resolve a confusão percebida sem mexer nesses invariantes.

### 2.3 Onde ficam os atributos

| Atributo | Fica em | Justificativa |
|---|---|---|
| Projeto | **Conversa** (padrão, já é `Conversation.projectId`) e **tarefa** (efetivo) | O coordenador pode propor tarefas em outros projetos (`conversations.ts:169`). |
| Pastas (`targetDirectoryId`, `directoryIds`) | **Tarefa** | Definem o lock, a worktree e a branch (`control-room-service.ts:170-180`). Cada execução paralela precisa do seu escopo. |
| Agente/provedor e modelo | **Execução (turno)** | Já é assim (`TaskExecution.provider/model`). O pipeline e a comparação dependem disso. A conversa só guarda o padrão para novas tarefas. |
| Perfil (`agentProfileId`) | **Tarefa**, com padrão na conversa | Hoje o perfil define o briefing e o provedor padrão da tarefa (`task-executor.ts:198-204`). Na conversa ele funciona como "agente padrão desta conversa", e cada tarefa copia o valor. |
| Skills | **Tarefa**, com padrão na conversa | Mesmo raciocínio: viajam no prompt de cada tarefa (`SkillCatalog.briefing`). |
| Tipo (`kind`) | **Tarefa** | Classificado pelo prompt de cada tarefa (`classifyTask`, `control-room-service.ts:188`) e usado pelo roteador. |
| Prioridade | **Tarefa** | Só ordena a fila e o quadro. Sem worker não tem efeito de agendamento. Quando houver limite de concorrência (Parte 1), a prioridade decide quem pega a vaga. |

### 2.4 Impacto

**Migração de dados (aditiva e idempotente, no padrão `#addColumnIfMissing`, `sqlite-control-room-store.ts:637-649`):**
- `tasks.conversation_id TEXT NULL REFERENCES conversations(id) ON DELETE SET NULL` e `tasks.origin_message_id TEXT NULL`.
- Backfill: percorrer `conversation_messages.proposals_json` e, para cada proposta com `taskId`, preencher as duas colunas. As tarefas sem proposta ficam com `NULL` e **não** ganham conversa sintética: a UI as trata como "tarefa avulsa".
- `conversations` ganha `default_agent_profile_id`, `default_skill_ids_json` e `default_provider`, todos nulos.
- `TaskProposal.agent` → `agents: string[]`, com leitura retrocompatível: um `agent` string vira `[agent]` no parse.
- Nenhuma tabela é apagada e nenhum dado é reescrito além do backfill.

**Telas afetadas:**
- `ChatPage.tsx`: terceiro modo "Executar", cartão com N agentes e cabeçalho com os padrões da conversa.
- `TaskComposer.tsx`: deixa de ser a porta principal e vira o "Ajustar" detalhado. Ganha N agentes na comparação.
- `TaskWorkspace.tsx` / `TaskSidePanel.tsx`: um link "Conversa de origem".
- `ComparisonPage.tsx`: abas ao vivo e cancelamento em grupo.
- Quadro/fila (`TaskBoard.tsx`, `board.ts`): agrupar por conversa é opcional e pode ficar para depois.

**Compatibilidade:**
- As rotas atuais (`POST /tasks`, `/comparisons`, `/conversations/...`) continuam funcionando. As novas são aditivas.
- O DTO da UI (`apps/control-room/src/services/contracts.ts:18`) ganha campos opcionais.
- O CLI e o `Orchestrator` não mudam.

---

## Parte 3. Plano de implementação

Todas as etapas são no repositório `C:\Projetos\eleazar`, com **um executor Claude Code nessa raiz**. Elas estão em ordem. Cada uma é entregável e revisável isoladamente, e quando depende de outra isso está indicado. O check obrigatório de todas é `npm run check` (`AGENTS.md:9-13`), sem chamadas reais de modelos nos testes.

### Fase A: base para multiagente

**A1. Limite de concorrência de execuções**
- Escopo: `src/control-room/task-executor.ts`, preferências do host (`provider_settings` ou uma configuração global) e uma tela simples em Configurações.
- Pronto quando: existir um teto global e um por provedor. Uma execução acima do teto fica em `planning` com o log "aguardando vaga" e começa quando outra termina, e o cancelamento funciona também enquanto espera. Os testes cobrem teto, liberação e cancelamento na espera.

**A2. Cota também em escolhas explícitas e em comparações**
- Escopo: `src/core/router.ts:96`, `task-executor.ts` e o aviso no composer.
- Pronto quando: um provedor com cota `exhausted` é recusado (ou exige confirmação) também no modo explícito, com uma mensagem clara, e existem testes do roteador para os dois casos.

### Fase B: fan-out generalizado (recomendado primeiro)

**B1. Comparação: preparo paralelo, modelo e política de edição**
- Escopo: `startComparison` (`task-executor.ts:95-105`), a rota `local-api.ts:325-336` e `createComparison` (`control-room-service.ts:264-276`).
- Pronto quando: as tentativas iniciam com `Promise.allSettled`, respeitando A1. Cada tentativa aceita `{provider, model?}`, e o mesmo provedor com modelos diferentes é permitido (rótulo `Provedor · modelo`). `editPolicy` é repassado. Os testes cobrem uma falha parcial em `errors`.

**B2. Cancelamento em grupo da comparação**
- Escopo: `POST /comparisons/:id/cancel`, o serviço e o botão na `ComparisonPage`.
- Pronto quando: a ação cancela todas as execuções ativas e as tarefas ainda em `queued`/`planning` do grupo. A ação é idempotente e tem teste.

**B3. N agentes na UI e abas ao vivo**
- Escopo: `TaskComposer.tsx` (trocar a tupla da `:106` por uma lista de 2 a 3 itens) e `ComparisonPage.tsx` (abas com `ExecutionSession` de cada tentativa).
- Pronto quando: é possível escolher 3 agentes, cada aba transmite sua execução ao vivo e a grade de resultado continua funcionando. Os testes de componente estão atualizados.

**B4. Comparação a partir do chat**
- Escopo: `TaskProposal.agents: string[]` com parse retrocompatível (`conversations.ts:36-37, 228-230`), o prompt do coordenador, o `ProposalCard` (multisseleção) e a rota de Executar (`local-api.ts:481-507`), que chama `startComparison` quando há 2 ou mais agentes.
- Pronto quando: uma proposta pode ser executada com N agentes e o cartão leva à página de comparação. Uma proposta antiga com `agent` string continua funcionando. As regras de Git/worktree e de pasta única viram mensagens no cartão.
- Depende de B1.

### Fase C: unificação tarefa/chat

**C1. Ligar tarefa à conversa de origem**
- Escopo: as colunas `tasks.conversation_id` e `tasks.origin_message_id`, o backfill a partir de `proposals_json`, `NewTask`/`ControlRoomTask` e os DTOs.
- Pronto quando: as tarefas criadas por proposta ou por auto-delegação gravam as duas colunas, o backfill é idempotente e tem teste com banco legado, e excluir uma conversa não apaga tarefas (`ON DELETE SET NULL`).

**C2. Link de volta na tarefa**
- Escopo: `TaskSidePanel.tsx` e `TaskWorkspace.tsx`.
- Pronto quando: uma tarefa com origem mostra "Conversa de origem" com link para a mensagem, e uma tarefa avulsa não mostra nada.
- Depende de C1.

**C3. Modo "Executar" no chat**
- Escopo: `ChatPage.tsx` (terceiro botão de modo) e uma rota `POST /conversations/:id/tasks` que reutiliza `createAndStart` e grava a mensagem do usuário com um cartão da tarefa criada.
- Pronto quando: a partir do chat é possível criar e executar uma tarefa sem passar pelo coordenador. O cartão acompanha a tarefa como `ProposalCard` já faz, e o projeto fixado é obrigatório nesse modo.
- Depende de C1.

**C4. Padrões da conversa (perfil, skills, agente)**
- Escopo: as colunas em `conversations`, um cabeçalho de configuração no chat e a aplicação dos padrões em C3, B4 e em Executar.
- Pronto quando: os padrões preenchem as novas tarefas da conversa, a tarefa grava os valores copiados (mudar o padrão depois não altera tarefas existentes) e os testes do serviço cobrem isso.

**C5. Composer único (opcional, só UX)**
- Escopo: o formulário `TaskComposer` passa a abrir como "Ajustar" a partir do chat, e a entrada "Nova tarefa" leva ao chat no modo "Executar".
- Pronto quando: a navegação tem uma porta principal só e o formulário detalhado continua acessível. Exige validação visual com screenshots, como nos commits `3ef453c` e `14e582d`.

### Fase D: pipeline executor → revisor

**D1. Turno de revisão só leitura**
- Escopo: `start`/`continueTask` aceitam `role: "review"` e repassam `tools: "read"`. O host recusa provedores que não declaram suporte. O prompt de revisão leva o diff da execução anterior (`execution_file_changes` e o diff da worktree).
- Pronto quando: o operador pede "Revisar com X" numa tarefa concluída e o revisor não consegue escrever. Os testes usam um adaptador fake.

**D2. Veredito estruturado e laço com teto**
- Escopo: reaproveitar os tipos e limites de `src/core/cross-review.ts` (`ReviewFinding`, `MAX_REVIEW_ROUNDS`) e mostrar o veredito no `TaskWorkspace`.
- Pronto quando: a revisão grava `approved`/`changes_requested` com os achados. "Corrigir" cria um turno do executor com os achados, e o fluxo para em 2 rodadas.
- Depende de D1.

**D3. Pipeline automático opcional**
- Escopo: uma configuração por tarefa ou conversa ("revisar automaticamente com X") e um gatilho em `finishProviderRun`.
- Pronto quando: ao concluir, o revisor inicia sozinho, respeitando A1 e a cota. O operador aprova antes de cada correção, seguindo a política de `cross-review.ts:27-28`.
- Depende de D2.

### Fase E: subtarefas com dependências (por último)

**E1. Grupo de tarefas e dependências**
- Escopo: as colunas `tasks.group_id` e `depends_on_json`, o contrato do coordenador com `dependsOn` (por índice da proposta) e a validação de ciclos.
- Pronto quando: o coordenador propõe um grafo válido e as propostas dependentes aparecem como "aguardando A".

**E2. Disparo por dependência**
- Escopo: um worker leve no host que, quando uma tarefa vira `completed`, inicia as dependentes já aprovadas, respeitando A1.
- Pronto quando: B só inicia após A concluir. Uma falha de A bloqueia B com uma mensagem clara, e reiniciar o host não perde o estado.

**E3. Base comum para subtarefas no mesmo repositório**
- Escopo: a dependente cria a worktree a partir da branch da tarefa da qual depende, e não do HEAD.
- Pronto quando: B enxerga as mudanças de A sem merge. O merge continua proibido e a publicação segue por `OutboundActionService`.
- Exige decisão de produto (ver abaixo).

### Decisões pendentes do operador

1. **Teto de concorrência padrão** (A1): sugiro 3 no total e 2 por provedor.
2. **Cota esgotada em escolha explícita** (A2): bloquear ou só avisar?
3. **Subtarefas no mesmo repositório** (E3): basear a dependente na branch da tarefa anterior, ou exigir publicação e integração antes?
4. **C5**: o chat passa a ser a porta principal para criar tarefas?

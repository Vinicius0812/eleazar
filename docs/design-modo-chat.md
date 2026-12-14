# Design: modo "Chat" geral com modelos econômicos, separado do modo "Code"

Status: análise e proposta. Nenhum código de produção foi alterado.
Base: `main` em `253b162`. As referências `arquivo:linha` apontam para esse estado.

## Resumo

- **O ponto de partida difere do enunciado.** O chat principal já tem dois modos por mensagem: `"coordinator"` (**Propor tarefas**, saída em JSON com catálogo) e `"chat"` (**Perguntar sobre o projeto**, somente leitura e com catálogo). Os dois ficam na **mesma conversa** e no **mesmo histórico** (`src/core/conversations.ts:10-12`, `ChatPage.tsx:303-305`). O valor `"chat"` já está gravado no SQLite com o sentido de "pergunta só leitura sobre o projeto".
- **Não existe chamada HTTP direta a LLM.** Todo modelo roda por um CLI oficial via ACP, com a conta que o operador já conectou. O chat usa sempre o Claude Code com o modelo padrão do provedor (`src/control-room/serve.ts:46-47`). Não há chave de API, tabela de preços nem registro de tokens por mensagem.
- **Decisão central:** "Code" e "Chat" passam a ser **espaços de conversa**. Cada conversa pertence a um espaço desde a criação (`conversations.space`), e isso separa os históricos. O espaço Code reúne os dois modos atuais, sem mudar os valores gravados. O espaço Chat ganha um modo de mensagem novo, `"general"`: sem ferramentas, sem catálogo, sem JSON e sem propostas.
- **Abstração de provedor:** generalizar o `ConversationAgent`, que já existe, para receber `provider` e `model` por turno e devolver `usage`. Não criar uma camada paralela. O padrão do Chat é o Claude com um modelo econômico (Haiku), escolhido entre os modelos que a sessão ACP **anuncia**.
- **Custo:** gravar `usage`, `provider` e `model` em cada resposta, mostrar tokens e um custo **estimado** (tabela de preços editável, sem valores embutidos), limitar o histórico por orçamento e resumir as mensagens antigas. O cache de prompt não é controlável via ACP. O design mantém um prefixo estável para favorecer o cache automático do Claude Code e mede o resultado por `cacheRead`.

---

## 1. Arquitetura atual

### 1.1 UI do coordenador

| Item | Onde | Observação |
|---|---|---|
| Página | `apps/control-room/src/components/ChatPage.tsx` | Rotas `#/`, `#/chat` e `#/chat/:id` (`chatRoute`, `:20-27`), e também `#/projects/:id/chat`. A lista lateral mostra todas as conversas, filtradas por projeto quando há projeto fixado (`:105`). |
| Seletor de modo | `ChatPage.tsx:80, 303-305` | Um `useState<ConversationMode>("coordinator")` local. O modo vale **por mensagem**, e não por conversa. |
| Mensagens | `ChatMessage`, `ChatPage.tsx:365-419` | O rótulo é "Assistente" ou "Coordenador" (`:389`). O conteúdo é renderizado por `AgentMarkdown`. O cartão **Levar ao coordenador** aparece para `kind: "redirect"` (`:402-411`). |
| Propostas | `ProposalCard`, `ChatPage.tsx:421+` | **Executar**, **Ajustar** e **Descartar**. Depois de executado, o cartão acompanha a tarefa ao vivo. |
| Estado e streaming | `components/useConversation.ts`, `services/http-client.ts` | SSE com replay por `Last-Event-ID`. |
| Contratos da UI | `apps/control-room/src/services/contracts.ts:126-158` | Espelho manual de `src/core/conversations.ts`. |
| Ajustar e Executar | `App.tsx:575` (Ajustar abre `TaskComposer`), `App.tsx:901-904` (Delegar sem perguntar) | |

### 1.2 Montagem do prompt

Tudo fica em `src/core/conversations.ts`:

- `history()` (`:123-135`) envia as **últimas 12 mensagens**, cada uma cortada em **1.500 caracteres**. Mensagens com `contextRequiresReview` (imagens ou contexto opcional) ficam de fora. As propostas viram uma linha `[propostas: título (status)]`.
- `catalogText()` (`:137-143`) monta o JSON de projetos, pastas (com caminho absoluto) e agentes habilitados.
- `chatPrompt()` (`:146-161`) é o modo só leitura. Recebe instruções, catálogo, histórico e a mensagem. Se o pedido exigir escrita, o modelo termina com `[[ELEAZAR:COORDENADOR]]` (`:121`).
- `coordinatorPrompt()` (`:164-181`) exige o contrato JSON `{reply, proposals[]}` e recebe catálogo, histórico e pedido.
- `parseCoordinatorReply()` (`:196-231`) valida os ids contra o catálogo e aceita no máximo 8 propostas.
- `ConversationService.#answer` (`src/core/conversation-service.ts:203-244`) escolhe o prompt pelo modo (`:210`), acrescenta o aviso de imagens e o contexto (referências e memória do projeto), chama o agente e transmite os chunks **só no modo chat** (`:213`).

**Observação de custo:** cada turno abre um processo e uma sessão ACP novos e reenvia instruções, catálogo e histórico inteiros. O catálogo cresce com o número de projetos e pastas.

### 1.3 Modelos e provedores

| Camada | Onde | Como |
|---|---|---|
| Contrato | `src/core/contracts.ts:91-156` | `AgentAdapter.run(AgentRunRequest)` com `model?`, `tools?: "deny" \| "read"`, `images?`, `signal` e `onUpdate`. `AgentRunResult` traz `usage?: TokenUsage` (`input`, `output`, `thinking`, `cacheRead`, `total`, `:26-32`). |
| Registro | `src/core/provider-registry.ts`, `src/adapters/built-in-providers.ts` | `codex`, `claude` e `antigravity`, mais agentes ACP de `.eleazar/providers.json` (`custom-providers.ts`). |
| ACP | `src/adapters/acp-client.ts:92-171` | Um processo por turno. O modelo é escolhido por `session/setConfigOption`, e **só um modelo anunciado pela sessão é aceito** (`:118-130`). `usage` vem de `PromptResponse.usage` (`:146, :417-424`). |
| Ferramentas | `acp-client.ts:93-98`; `src/adapters/claude-acp.ts:17, 29-31` | `tools: "deny"/"read"` exige `supportsToolDenial`. **Só o Claude o declara hoje.** No Claude, `deny` resulta em `tools: []` e `read` em `Read`, `Glob` e `Grep`. |
| Agente do chat | `src/adapters/acp-conversation-agent.ts:12-35` | `AcpConversationAgent(adapter, model)`. No modo chat com workspace usa `tools: "read"` nas pastas. Caso contrário, `tools: "deny"` numa pasta temporária. **Descarta `usage`, `sessionId` e o modelo efetivo** (`:34`). |
| Ligação no host | `src/control-room/serve.ts:46-47` | Sempre `registry.get("claude")`, com o modelo `preferences("claude").defaultModel`, que é o **mesmo modelo padrão usado nas tarefas** do Claude. |
| Preferências | `ProviderPreferences` (`contracts.ts:53-60`), tabela `provider_settings` (`sqlite-control-room-store.ts:623, 640`) | `enabled`, `automatic`, `executablePath`, `defaultModel` e `dailyTokenBudget`. Não há configuração por modo de conversa. |
| Cota | `src/control-room/provider-status.ts:138-151` | `todayTokens` soma só as **execuções de tarefas** (`executions.usage_json`). O chat não entra na conta. |

### 1.4 Histórico de conversa

- Tabelas (`sqlite-control-room-store.ts:625-638`): `conversations(id, title, project_id, created_at, updated_at)`, `conversation_messages(..., mode, kind, content, proposals_json, status, error, context_json)`, `conversation_images` e `conversation_events` (SSE com replay).
- `ConversationStore` (`conversations.ts:76-94`) é implementado pelo `SqliteControlRoomStore`.
- Só uma resposta ativa por conversa (`conversation-service.ts:87`). Respostas interrompidas viram `failed` quando o host reinicia (`serve.ts:24`).
- O histórico não guarda resumo, uso de tokens nem modelo.

### 1.5 Propostas: exibição e confirmação

1. `#answer` converte as propostas validadas em `TaskProposal` (`status: "proposed"`) e grava `kind: "proposals"` (`conversation-service.ts:224-231`).
2. Com **Delegar sem perguntar**, `autoDelegate` executa direto, exceto quando há contexto que exige revisão (`:232-238`; `src/control-room/conversations.ts:25-34`).
3. Rotas: `POST /conversations/:id/proposals/:pid/execute|dismiss|link` (`local-api.ts:472-507`). **Executar** chama `executor.createAndStart` e grava `taskId`.
4. Redirecionamento: `POST .../messages/:mid/redirect` reenvia ao coordenador a mensagem anterior ao cartão (`conversation-service.ts:113-131`).

---

## 2. Design proposto

### 2.1 Vocabulário e modelo de dados

Para não conflitar com o valor `"chat"` já gravado:

| Conceito | Valor interno | Rótulo na UI |
|---|---|---|
| Espaço da conversa | `ConversationSpace = "code" \| "chat"` (novo) | **Code** / **Chat** |
| Modo da mensagem no espaço Code | `"coordinator"` (inalterado) | Propor tarefas |
| Modo da mensagem no espaço Code | `"chat"` (inalterado) | Perguntar sobre o projeto |
| Modo da mensagem no espaço Chat | `"general"` (novo) | (implícito) |

Regras:
- `conversations.space TEXT NOT NULL DEFAULT 'code'`: as conversas existentes viram Code sem backfill. O espaço é fixado na criação e **não muda**.
- `ConversationService.send` recusa (400) um modo incompatível com o espaço: `general` só em Chat; `coordinator` e `chat` só em Code.
- **Não renomear** os valores gravados. Renomear `"chat"` para algo como `"ask"` exigiria migrar `conversation_messages.mode` e quebraria clientes e testes sem ganho real. A confusão de nomes fica resolvida nos rótulos e num comentário no tipo.

Recomendação: **Perguntar sobre o projeto continua no espaço Code.** Esse modo depende do catálogo e das pastas do projeto, que o Chat não deve ter (ver Dúvidas).

### 2.2 Seletor Code / Chat na interface

- Um controle segmentado **Code | Chat** no topo da coluna de conversas (`ChatPage`). Ele filtra a lista lateral pelo espaço e define o espaço da próxima conversa nova. A última escolha fica em `localStorage` (`eleazar.chatSpace`), como o alternador Quadro/Lista.
- Uma conversa aberta por `#/chat/:id` define o espaço pela própria conversa, e o seletor apenas o reflete.
- Rotas: mantêm-se `#/`, `#/chat` e `#/chat/:id`, sem quebrar links. Para conversa nova no Chat, `#/chat?space=chat`. A tela do projeto (`#/projects/:id/chat`) continua só Code, porque o Chat não tem projeto.
- No espaço Chat o composer **não mostra** os botões *Propor tarefas/Perguntar*, o chip de projeto, as referências `@`, a memória do projeto nem o aviso de "Delegar sem perguntar". As imagens podem continuar (o Claude Haiku aceita imagens quando a sessão anuncia `promptCapabilities.image`; o fluxo atual já falha de forma segura quando não aceita, `acp-client.ts:109-111`).
- O cabeçalho do Chat mostra o seletor de modelo (2.4) e o contador de custo (2.6).
- O atalho `N` respeita o espaço atual. A paleta de comandos ganha "Nova conversa (Chat)".

### 2.3 Modo Chat: conversa livre

Um prompt novo em `src/core/conversations.ts`:

```ts
export function generalChatPrompt(text: string, context: ChatHistoryContext): string
// [instruções fixas curtas]  ← prefixo estável
// [resumo acumulado, se houver]
// [mensagens recentes dentro do orçamento]
// [nova mensagem]
```

- As instruções dizem: "Você é um assistente de conversa geral. Responda em português do Brasil, em texto ou Markdown. Você não tem acesso a arquivos, comandos nem internet". **Não há** catálogo, contrato JSON nem marcador de redirecionamento.
- A execução usa `tools: "deny"` numa pasta temporária, como o coordenador. Nenhuma permissão é concedida, e a fronteira de segurança atual (`acp-conversation-agent.ts:8-10`) continua valendo.
- O texto é transmitido em chunks, como no modo chat atual (`conversation-service.ts:213` passa a aceitar `general`).
- O resultado é sempre `kind: "text"`, sem `parseCoordinatorReply`, sem propostas e sem `autoDelegate`.
- O texto do operador entra só como dado do prompt e nunca vai para linha de comando (`AGENTS.md:29`).

### 2.4 Provedor e modelo por espaço

**Configuração** em uma tabela nova, `conversation_space_settings`:

| coluna | tipo | padrão | uso |
|---|---|---|---|
| `space` | TEXT PK | — | `code` \| `chat` |
| `provider_id` | TEXT | `claude` | provedor ACP que responde |
| `model` | TEXT NULL | Chat: o modelo econômico detectado; Code: `NULL` (= `defaultModel` do provedor, como hoje) | modelo padrão do espaço |
| `history_token_budget` | INTEGER | Chat: 6.000; Code: `NULL` (mantém as 12 mensagens atuais) | 2.6 |
| `updated_at` | TEXT | | |

E uma sobrescrita por conversa: `conversations.model_override TEXT NULL`, usada para **"usar um modelo mais forte nesta conversa"**.

Resolução por turno: `conversation.model_override ?? settings[space].model ?? preferences(provider).defaultModel ?? (modelo padrão da sessão)`.

**Modelo econômico padrão:** o ACP só aceita ids anunciados pela sessão (`acp-client.ts:118-121`). O id `claude-haiku-5-5` pode não ser o id anunciado pelo `claude-agent-acp`, que costuma anunciar aliases. Por isso:
- O padrão não é gravado às cegas. Na primeira abertura do espaço Chat, ou em **Configurações → Chat**, o host consulta `adapter.catalog(cwd)` (`contracts.ts:155`) e escolhe o primeiro modelo anunciado cujo id ou nome contenha `haiku`. O id escolhido é gravado e mostrado.
- Se nenhum for encontrado, o padrão é `NULL` (modelo padrão da conta) e a UI avisa "Nenhum modelo econômico anunciado pelo Claude Code".
- Trocar de modelo no cabeçalho do Chat lista os modelos do `catalog()`, com o rótulo "econômico" para o padrão. A opção **"Usar modelo mais forte nesta conversa"** grava `model_override`.

**Provedores elegíveis no Chat:** só provedores com sessão sem ferramentas. Hoje só o Claude tem `supportsToolDenial`. O descritor ganha `capabilities.textOnlySession: boolean` (ou o host deriva isso do cliente ACP), e a configuração recusa provedores sem esse suporte, em vez de falhar no primeiro turno.

**Endpoints novos:** `GET /conversation-spaces/settings`, `POST /conversation-spaces/:space/settings` e `POST /conversations/:id/model` (`{ model: string | null }`).

### 2.5 Abstração de provedor de LLM

O `ConversationAgent` (`conversations.ts:105-118`) já é a abstração certa: o núcleo não conhece provedor, e os testes usam um agente falso. Falta torná-lo parametrizável e devolver métricas:

```ts
export interface ConversationTurn {
  mode: ConversationMode;              // + "general"
  prompt: string;
  provider: ProviderName;              // novo: resolvido pelo serviço a partir do espaço
  model: string | null;                // novo
  tools: "deny" | "read";              // novo: explícito, deixa de ser inferido do modo
  workspace: ConversationWorkspace | null;
  images?: readonly AgentImage[];
  signal: AbortSignal;
  onText(text: string): void;
}

export interface ConversationReply {
  text: string;
  error?: string;
  usage?: TokenUsage;                  // novo: repassado de AgentRunResult
  provider?: ProviderName;
  model?: string | null;               // modelo efetivamente confirmado pela sessão
  durationMs?: number;
}

export interface ConversationAgent { respond(turn: ConversationTurn): Promise<ConversationReply>; }
```

- `AcpConversationAgent` passa a receber `(id) => registry.get(id)?.adapter` em vez de um adaptador fixo, e repassa `usage`, `durationMs` e o modelo.
- Um `ConversationModelResolver` (núcleo, sem SDK) junta `conversation_space_settings`, `model_override` e `ProviderPreferences` e devolve `{ provider, model }`. O roteador não é usado: no chat a escolha é sempre explícita.
- Um provedor HTTP direto (por exemplo, a API da Anthropic com `cache_control`) **cabe nessa interface** como outro `ConversationAgent`, sem mudar o serviço. Ele **não faz parte deste plano**: exigiria chave de API, e o projeto declara que não guarda credenciais (`AGENTS.md:26`, `docs/architecture.md:41-43`). Ver Dúvidas.

### 2.6 Controle de custo

**a) Registro e exibição de tokens**
- `conversation_messages` ganha `usage_json`, `provider` e `model` (colunas nulas, via `#addColumnIfMissing`; é preciso incluir `"conversations"` no tipo aceito, `sqlite-control-room-store.ts:817`).
- Cada resposta mostra um rodapé discreto: `Haiku · 1.234 entrada (980 do cache) · 210 saída · ~US$ 0,0012`. O cabeçalho da conversa mostra o total acumulado.
- Os tokens do chat também entram em `todayTokens` do provedor (`provider-status.ts`), para o orçamento diário refletir o consumo real (ver Dúvidas).

**b) Custo estimado**
- Não há tabela de preços no repositório, e preço muda. Proposta: `.eleazar/model-prices.json`, editável pelo operador, com `{ "<provider>/<model>": { inputPerMTok, outputPerMTok, cacheReadPerMTok } }`. **Não embutir valores no código.** Sem entrada para o modelo, a UI mostra só os tokens.
- O rótulo é sempre "estimado (preço de API)": com conta de assinatura (Claude Pro/Max via CLI), o custo real é a cota do plano, não o valor em dólar.

**c) Limite e resumo do histórico (espaço Chat)**
- `buildChatHistory(messages, { tokenBudget, summary })` em `src/core/chat-history.ts`, função pura e testável:
  1. Estima tokens por caracteres (`ceil(chars / 4)`), sem dependência nova.
  2. Inclui as mensagens mais recentes inteiras até o orçamento (padrão 6.000), sempre com a última troca completa.
  3. O que sobra fica coberto pelo **resumo acumulado** (`conversations.summary`, `summary_through_message_id`).
- Resumo incremental: quando o volume fora da janela passar de um limiar (por exemplo, 4.000 tokens), o serviço faz **um turno extra com o modelo econômico** ("resuma em até 300 palavras, preservando decisões, nomes e pendências") **depois** de concluir a resposta, para não atrasá-la. O custo desse turno é gravado como mensagem de sistema oculta ou somado ao total da conversa.
- O espaço Code mantém o comportamento atual (12 mensagens × 1.500 caracteres). Aplicar o orçamento no Code também é uma etapa opcional.

**d) Cache de prompt**
- Via ACP **não há controle de `cache_control`**. O Claude Code aplica cache automático ao próprio prompt de sistema e aos prefixos repetidos, e o `cachedReadTokens` já chega em `usage.cacheRead` (`acp-client.ts:421`).
- O design favorece o cache sem depender dele:
  1. Ordem estável: instruções fixas, resumo, histórico antigo, histórico recente e mensagem nova. Nada variável (data, ids) no início.
  2. O resumo só muda em saltos (limiar), e não a cada turno.
- Variante opcional (etapa 9): **retomar a sessão ACP** da conversa (`sessionId` + `loadSession`) para o CLI guardar o histórico em vez de reenviá-lo. Exige uma pasta de trabalho fixa e privada por conversa (`.eleazar/chat-sessions/<id>`), porque as sessões do Claude Code são indexadas pelo `cwd`, e a pasta temporária atual muda a cada turno. Fica condicionada a medir ganho real com `cacheRead`.
- Se um provedor HTTP direto for aceito no futuro, ele marcaria `cache_control` no prefixo estável.

### 2.7 Ação "Transformar em tarefa"

Fluxo (sempre com confirmação do operador):

1. No espaço Chat, o botão **Transformar em tarefa** fica no cabeçalho da conversa (e, por mensagem, em "a partir daqui").
2. `POST /conversations/:id/handoff/preview`. O serviço faz um turno com o modelo econômico, sem ferramentas: "Escreva um pedido autossuficiente para agentes de programação a partir desta conversa: objetivo, contexto, decisões, critérios de aceite, o que está fora de escopo". A resposta é **texto**, não propostas.
3. A UI mostra o texto **editável**, um seletor de projeto (opcional, fixa o projeto na nova conversa) e as imagens da conversa, **desmarcadas por padrão** (mesma política das propostas).
4. `POST /conversations/:id/handoff` com `{ text, projectId?, imageIds? }`:
   - cria uma conversa **Code** com `origin_conversation_id = <chat>` e título "Da conversa: …";
   - envia `text` em modo `coordinator`. A partir daí, o fluxo atual de propostas, Executar e Delegar sem perguntar é o mesmo;
   - marca o contexto como `contextRequiresReview`, para o handoff **nunca** delegar automaticamente sem o cartão;
   - grava na conversa de Chat uma mensagem `kind: "handoff"` com link para a conversa Code.
5. A conversa Code mostra "Criada a partir da conversa X", com link de volta.

O resumo é intermediário e editável. Assim o operador vê exatamente o que o coordenador recebe, e o histórico longo e barato do Chat não vira contexto caro no modelo do Code.

Opcional: o prompt geral pode sugerir "isso parece uma tarefa, use Transformar em tarefa" sem marcador técnico. O cartão `redirect` atual continua só no espaço Code.

---

## 3. Arquivos

### 3.1 Núcleo (`src/core`)

| Arquivo | Mudança |
|---|---|
| `src/core/conversations.ts` | `ConversationSpace`; `"general"` em `ConversationMode`/`conversationModes`; `space`, `modelOverride`, `summary`, `originConversationId` em `Conversation`; `usage`, `provider` e `model` em `ConversationMessage`; `kind: "handoff"`; `generalChatPrompt`, `handoffPrompt` e `summaryPrompt`; `ConversationTurn`/`ConversationReply` ampliados; novos métodos em `ConversationStore`. |
| `src/core/chat-history.ts` (novo) | `estimateTokens`, `buildChatHistory` e a regra de quando resumir. Funções puras. |
| `src/core/conversation-models.ts` (novo) | `ConversationSpaceSettings` e `resolveConversationModel()`. |
| `src/core/model-pricing.ts` (novo) | Tipo da tabela de preços e `estimateCost(usage, price)`. Puro, sem I/O. |
| `src/core/conversation-service.ts` | `create({ space })`; validação modo × espaço; `#answer` com ramo `general`; repasse e gravação de `usage`; resumo em segundo plano; `handoffPreview` e `handoff`; `setModelOverride`. |
| `src/core/contracts.ts` | (opcional) `ProviderDescriptor.capabilities.textOnlySession`. |

### 3.2 Adaptadores e host

| Arquivo | Mudança |
|---|---|
| `src/adapters/acp-conversation-agent.ts` | Adaptador por id de provedor, `tools` explícito e retorno de `usage`, `model` e `durationMs`. |
| `src/adapters/model-prices.ts` (novo) | Lê `.eleazar/model-prices.json` (ausente = vazio) e valida o formato. |
| `src/persistence/sqlite-control-room-store.ts` | Colunas `conversations.space/model_override/summary/summary_through_message_id/origin_conversation_id`, `conversation_messages.usage_json/provider/model`, tabela `conversation_space_settings`, `listConversations(space?)` e o mapeamento. Ampliar o tipo de `#addColumnIfMissing` para `"conversations"`. |
| `src/control-room/conversations.ts` | Injeta resolvedor de modelo, tabela de preços e detecção do modelo econômico via `catalog()`. |
| `src/control-room/serve.ts` | `AcpConversationAgent` com resolução por id de provedor. |
| `src/control-room/local-api.ts` | `space` em `POST /conversations` e filtro `?space=`; `handoff/preview`, `handoff`, `model`; rotas de configurações por espaço; validação modo × espaço. |
| `src/control-room/provider-status.ts` | (opcional) somar os tokens do chat em `todayTokens`. |

### 3.3 UI (`apps/control-room/src`)

| Arquivo | Mudança |
|---|---|
| `services/contracts.ts`, `services/http-client.ts` | Espelho dos tipos e métodos novos. |
| `components/ChatPage.tsx` | Seletor Code/Chat, lista filtrada, composer reduzido no Chat, rodapé de uso, botão Transformar em tarefa e mensagem `handoff`. |
| `components/ChatSpaceSwitch.tsx` (novo) | Controle segmentado. |
| `components/ChatModelPicker.tsx` (novo) | Modelo da conversa (econômico / mais forte). |
| `components/HandoffDialog.tsx` (novo) | Prévia editável, projeto e imagens. |
| `components/MessageUsage.tsx` (novo) | Tokens e custo estimado. |
| `components/useConversation.ts` | Repassa `space` e totais. |
| `components/SettingsPage.tsx` | Seção **Chat**: provedor, modelo padrão e orçamento de histórico. |
| `App.tsx` | `?space=chat` na rota, atalho e paleta. |
| Testes: `App.test.tsx`, novos `ChatSpaceSwitch.test.tsx` e `HandoffDialog.test.tsx` | |

### 3.4 Testes e documentação

- `tests/conversations.test.ts` (ampliar), novos `tests/chat-history.test.ts`, `tests/conversation-models.test.ts` e `tests/model-pricing.test.ts`. Sempre com `ConversationAgent` falso, sem chamadas reais (`AGENTS.md:27`).
- `docs/control-room.md` (seção Chat principal), `docs/architecture.md`.

---

## 4. Riscos

| Risco | Impacto | Mitigação |
|---|---|---|
| **Confusão de nomes** entre `"chat"` (pergunta só leitura, já gravado) e o novo espaço Chat | Bugs sutis e testes ambíguos | `space` separado de `mode`; o modo novo se chama `general`; documentar no tipo; testes de validação modo × espaço. |
| **Id do modelo econômico não anunciado** (ex.: `claude-haiku-5-5` vs. alias `haiku`) | O turno falha com "Modelo nao anunciado" | Detectar pelo `catalog()` e gravar o id anunciado; mensagem clara e opção de voltar ao padrão. |
| **Sobrecarga do Claude Code**: mesmo com `tools: []`, a sessão traz o prompt de sistema do Claude Code | Parte da economia do Haiku se perde em tokens de entrada | Medir com `usage` (input vs. cacheRead) na etapa 3, antes de otimizar; o provedor HTTP direto fica como alternativa documentada. |
| **Latência**: um processo ACP por turno | Chat "econômico" lento para perguntas curtas | Medir; a retomada de sessão (etapa 9) e um processo persistente ficam como otimizações posteriores. |
| **Custo estimado enganoso** em contas de assinatura | O operador tira conclusões erradas | Rótulo "estimado (preço de API)"; sem preço configurado, não mostrar valor. |
| **Resumo perde informação** ou sofre injeção de instruções vindas da conversa | Respostas piores; um pedido de tarefa distorcido | Resumo incremental com limiar, mensagens recentes sempre inteiras, prévia **editável** no handoff e handoff sempre por cartão, sem autoDelegate. |
| **Vazamento de contexto entre espaços** (catálogo e caminhos no Chat) | Exposição de caminhos locais ao modelo do Chat sem necessidade | `generalChatPrompt` não recebe catálogo; teste que garante que o prompt geral não contém caminhos nem ids de projeto. |
| **Provedores sem sessão sem ferramentas** escolhidos para o Chat | O Chat roda com ferramentas ou falha | Recusar na configuração (capacidade declarada), além do fail-closed que já existe em `acp-client.ts:93-98`. |
| **Migração** do SQLite | Banco legado não abre | Só colunas com `DEFAULT`/`NULL` e tabela nova com `IF NOT EXISTS`; teste com banco legado. |
| **Orçamento diário** passando a contar o chat | O Automático passa a evitar um provedor antes | Decisão explícita (Dúvidas); se for aceita, mostrar "chat" e "tarefas" separados na tela Provedores. |

---

## 5. Etapas de implementação

Cada etapa é entregável e revisável isoladamente e termina com `npm run check` verde (`AGENTS.md:9-13`), sem chamadas reais a modelos. As dependências estão indicadas.

**1. Espaço da conversa no núcleo e no banco**
- Escopo: `ConversationSpace`, `conversations.space` (padrão `code`), `create({ space })`, `listConversations(space?)`, `GET /conversations?space=` e `POST /conversations { space }`.
- Aceite: conversas legadas aparecem como `code`; criar com `space: "chat"` persiste; o filtro funciona; teste com banco legado; nenhuma mudança visível na UI.

**2. Modo `general` e prompt do Chat**
- Escopo: `"general"` em `conversationModes`, `generalChatPrompt` (sem catálogo, sem JSON), ramo em `#answer` com `tools: "deny"` e streaming, validação modo × espaço (400).
- Aceite: com agente falso, uma conversa Chat recebe resposta em texto com chunks; o prompt não contém catálogo, caminhos nem `[[ELEAZAR:`; `coordinator` em conversa Chat e `general` em conversa Code são recusados; `kind` é sempre `text`.
- Depende de 1.

**3. Agente por provedor/modelo e registro de uso**
- Escopo: `ConversationTurn`/`ConversationReply` ampliados, `AcpConversationAgent` por id e repassando `usage`, colunas `usage_json/provider/model` em `conversation_messages`, eventos `updated` com uso.
- Aceite: uma resposta guarda `usage`, `provider` e `model` vindos do agente falso; o comportamento do Code não muda (mesmo provedor e modelo de hoje); testes do `AcpConversationAgent` verificam o repasse de `model`, `tools` e `usage`.

**4. Configuração por espaço e modelo econômico padrão**
- Escopo: `conversation_space_settings`, `resolveConversationModel`, detecção do modelo econômico via `catalog()`, `conversations.model_override`, rotas de configuração e de modelo da conversa.
- Aceite: sem configuração, o Code usa `defaultModel` do Claude (como hoje) e o Chat usa o modelo `haiku` anunciado; sem `haiku` anunciado, cai no padrão da conta com aviso; `model_override` vence; provedor sem sessão sem ferramentas é recusado para o Chat; testes unitários do resolvedor.
- Depende de 3.

**5. UI: seletor Code/Chat e composer do Chat**
- Escopo: `ChatSpaceSwitch`, lista filtrada, `?space=chat`, composer sem modos, projeto, referências e memória no Chat, rótulo "Assistente", atalho e paleta.
- Aceite: alternar o espaço troca a lista sem misturar conversas; nova conversa no Chat envia `mode: "general"`; links `#/chat/:id` antigos abrem no espaço certo; testes de componente; validação visual com screenshots.
- Depende de 2 (e de 1 para a lista).

**6. UI: modelo e uso por mensagem**
- Escopo: `ChatModelPicker` (econômico / mais forte nesta conversa), `MessageUsage` e total no cabeçalho, seção Chat em Configurações.
- Aceite: trocar o modelo vale a partir da próxima mensagem e aparece no rodapé dela; tokens exibidos com `pt-BR`; sem dados de uso, nada é exibido.
- Depende de 3, 4 e 5.

**7. Custo estimado**
- Escopo: `model-pricing.ts`, leitura de `.eleazar/model-prices.json`, custo por mensagem e por conversa.
- Aceite: com preço configurado, o custo aparece com o rótulo "estimado"; sem preço ou com arquivo inválido, só tokens e um aviso no log do host; cálculo coberto por testes (entrada, saída e cache).
- Depende de 6.

**8. Orçamento e resumo do histórico no Chat**
- Escopo: `chat-history.ts`, `conversations.summary`, `summary_through_message_id`, turno de resumo assíncrono com o modelo econômico, prefixo estável no prompt.
- Aceite: com histórico grande, o prompt fica abaixo do orçamento configurado, a última troca vai inteira e as mensagens antigas aparecem só no resumo; o resumo é gerado uma vez por limiar (não a cada turno); uma falha do resumo não falha a resposta; testes puros de `buildChatHistory`.
- Depende de 2 e 4.

**9. (Opcional) Reuso de sessão ACP no Chat**
- Escopo: pasta privada fixa por conversa, `sessionId` gravado e `loadSession` quando anunciado; histórico reenviado só como fallback.
- Aceite: com `loadSession`, o segundo turno não reenvia o histórico (verificável pelo prompt do agente falso), e `cacheRead` é registrado; sem a capacidade, o comportamento é o da etapa 8. Fazer só se a medição da etapa 3 mostrar ganho.
- Depende de 8.

**10. Transformar em tarefa**
- Escopo: `handoffPrompt`, `handoffPreview`/`handoff` no serviço, `origin_conversation_id`, `kind: "handoff"`, `HandoffDialog`, link de volta na conversa Code.
- Aceite: a prévia é texto editável; confirmar cria uma conversa Code com o texto editado em modo `coordinator`, e as propostas seguem o fluxo atual; o handoff **nunca** dispara `autoDelegate`; as imagens só seguem se marcadas; as duas conversas têm links recíprocos; testes de serviço e de componente.
- Depende de 2 e 5.

**11. Documentação**
- Escopo: `docs/control-room.md` (Chat principal, rotas novas, configuração, preços), `docs/architecture.md`.
- Aceite: as rotas e tabelas novas estão documentadas, e a diferença entre o espaço Chat e o modo "Perguntar sobre o projeto" está explicada.

Ordem sugerida: 1 → 2 → 3 → 4 → 5 → 6 → 10 → 8 → 7 → 11, com a 9 por último e opcional. As etapas 7 e 8 podem andar em paralelo depois da 6.

---

## 6. Dúvidas em aberto

1. **"Perguntar sobre o projeto" fica no Code ou vai para o Chat?** Recomendo o Code: ele usa catálogo e ferramentas de leitura, o que contraria "Chat sem catálogo".
2. **Provedor HTTP direto (API da Anthropic) com chave:** traria cache de prompt controlável e sem a sobrecarga do Claude Code, mas exige credencial, contra a política atual. Manter só ACP por enquanto?
3. **Id do modelo padrão:** aceitar a detecção automática do Haiku anunciado pelo Claude Code, ou o operador quer fixar um id específico?
4. **Os tokens do Chat contam no orçamento diário do Automático** (`dailyTokenBudget`)?
5. **Espaço padrão ao abrir o Control Room:** Code (como hoje) ou o último usado?
6. **Valores iniciais** do orçamento de histórico (6.000 tokens) e do limiar de resumo (4.000 tokens).
7. **Handoff:** a conversa Code nova deve ser sempre separada (recomendado), ou o operador pode escolher uma conversa Code existente?

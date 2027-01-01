# Eleazar Control Room

O Control Room e uma interface React + Vite que consome o estado autoritativo do nucleo Eleazar por HTTP local. Ela nao contem banco, acesso a arquivos, SDK de provedor ou codigo Node no bundle do navegador.

## Inicializacao

Use Node.js 22 ou superior. Na raiz do repositorio:

```powershell
npm ci
npm ci --prefix apps/control-room
npm run control-room
```

O comando inicia a API em `127.0.0.1:4317` e o Vite em `127.0.0.1:5173`. A porta da API pode ser alterada somente no host local por `ELEAZAR_CONTROL_ROOM_PORT`; quando ela for alterada, ajuste a configuracao do cliente antes de abrir a UI.

O launcher (`scripts/control-room-dev.ts`) executa a API (via `tsx`) e o Vite como processos Node comuns, sem shell nem `npm`, com argumentos fixos; o Vite usa `--strictPort` (já configurado em `vite.config.ts`), então uma 5173 ocupada falha em vez de mudar de porta. Ctrl+C, SIGTERM, falha de inicialização ou a saída inesperada de qualquer um dos dois param ambos. Para a API, o launcher fecha o canal IPC e espera até 8 s pelo [encerramento do host](#encerramento-do-host); só depois desse limite encerra a árvore dela à força. O Vite é encerrado à força desde o início. O launcher só termina depois de tratar os dois. Cada encerramento forçado espera até 3 s pela confirmação; se o filho não sair, o PID é registrado. Nesse caso, ou se a API sair com erro ao encerrar, o código de saída é diferente de zero. Só processos criados pelo próprio launcher são encerrados: não há encerramento por nome ou porta, então uma API que já estivesse rodando antes não é tocada (e a nova API falhará por porta ocupada). Limite: os descendentes de um filho que já havia saído sozinho não são rastreados nem encerrados, e a confirmação vale para cada filho direto, não para cada descendente. O encerramento forçado usa `taskkill /T /F` no Windows e, no POSIX, `SIGKILL` (grupo de processos isolado, caminho não exercitado pelos testes feitos no Windows). O mesmo helper encerra as pontes ACP.

### Um host por pasta de dados

Antes de abrir, migrar ou recuperar o banco, a API obtém a posse exclusiva da pasta de dados e confere se a porta está livre. A posse é uma transação mantida aberta em `host.lock`, um SQLite vazio ao lado de `control-room.sqlite`. O sistema operacional a libera quando o processo termina, mesmo em uma queda, então não há arquivo para apagar. Um segundo host com os mesmos dados, ou com a porta ocupada, sai com código 1 e uma mensagem, sem alterar o banco. Um host de versão anterior não usa essa trava e só é detectado pela porta: não abra versões diferentes com a mesma pasta de dados em portas diferentes.

### Encerramento do host

Com SIGINT ou SIGTERM, a API recusa trabalho novo, registra a interrupção de tarefas, respostas e coordenações e encerra os agentes com os processos que eles iniciaram. São até 3 s para as atividades pararem e até 1,5 s por etapa de encerramento dos processos restantes. Se algum processo não confirmar a saída, o PID aparece no log e o código de saída é 1. As tarefas ficam como falhas, com transição de autor `shutdown`, e podem ser retomadas. A lista de arquivos alterados do turno interrompido não é coletada.

O Windows não entrega SIGTERM. Por isso, o launcher de `npm run control-room` e o aplicativo desktop pedem o mesmo encerramento fechando o canal IPC, que também se fecha se um deles cair. O launcher espera até 8 s antes de encerrar a árvore à força; no desktop, a própria API se encerra após 8 s, e o aplicativo a encerra à força após 10 s. Em um encerramento forçado ou em uma queda da API, a interrupção só é registrada na próxima abertura. Processos deixados por um agente que já havia saído sozinho não são alcançados.

## Contratos e fluxo

`src/core/control-room.ts` e a fonte dos contratos de dominio. `apps/control-room/src/services/contracts.ts` e um espelho de transporte JSON: preserva estados (`queued`, `planning`, `running`, `waiting_approval`, `completed`, `failed`, `cancelled`) e prioridades (`low`, `normal`, `high`, `critical`), sem importar codigo do host no navegador.

O cliente HTTP usa um snapshot consistente para leitura e mutacoes confirmadas pelo servidor:

- `GET /api/control-room/snapshot` retorna projetos, tarefas, execucoes e logs persistidos. As execuções vêm sem `output`, e o número de consultas ao banco não depende do tamanho do histórico. O tamanho da resposta ainda cresce com ele.
- `GET /api/control-room/executions?taskId=&before=&limit=` retorna uma página do histórico, da rodada mais nova para a mais antiga: `{ items: [{ execution, taskTitle, projectId, lastLog }], nextCursor }`. Repita com `before=<nextCursor>` até `nextCursor` ser `null`. `limit` vai de 1 a 200 (padrão 50), e rodadas criadas entre duas leituras não deslocam as páginas. As execuções vêm sem `output`, e as de tarefas de Área ficam de fora. **Histórico → Rodadas** usa essa rota; com um host anterior, que responde `404`, a tela usa o snapshot.
- `GET /api/control-room/providers/status` consulta, sob demanda, saúde e capacidade dos provedores. A leitura do Codex usa somente métodos de conta de leitura do App Server; tokens de Antigravity são apenas os reportados por execuções locais.
- `GET /api/control-room/executions/:id` retorna a execução completa sob demanda: saída do agente, logs, arquivos atribuídos e histórico da tarefa. A tela usa a rota local `#/executions/:id` para esse detalhe.
- `POST /projects` e `POST /tasks` registram estado no nucleo. `POST /projects` aceita `isolation` (`worktree`, o padrão, ou `direct`).
- `POST /tasks` aceita `execute` opcional ("Criar e executar"): `true` ou `{ "provider": "auto" | "<id>", "model"?: string, "editPolicy"?: "scope" | "review" }`. O host cria a tarefa e a inicia com `ControlRoomTaskExecutor.createAndStart`, respondendo `201` assim que a tarefa sai de `queued` (a preparação da worktree não segura a requisição). Se o agente não puder começar (nenhum provedor, login ausente), a tarefa fica em `queued` e a resposta traz `executionError`. Tarefas com mais de um diretório são criadas em `waiting_approval` e não iniciam. Sem `execute`, o comportamento é o anterior.
- `POST /projects/:id/settings` recebe `{ "isolation": "worktree" | "direct" }` e vale para as próximas execuções. Uma tarefa que já tem worktree continua nela.
- `POST /tasks/:id/transition` aplica uma transicao valida.
- `POST /tasks/:id/execute` é uma ação explícita do operador. Aceita `{ "provider": "auto" | "<id registrado>" }`. `auto` compara os provedores ativos que participam do Automático e só escolhe quem tem autenticação confirmada; um id explícito nunca é trocado por outro provedor. Campos opcionais `model` e `sessionId` valem para provedores ACP. A resposta `202` confirma que a execução foi registrada; a conclusão chega pelo próximo snapshot.
- Tarefas em `waiting_approval` sem rodada ativa aparecem em **Precisa de você** como "Pastas da tarefa", com **Aprovar pastas** (vai para `queued`) e **Recusar** (vai para `cancelled`). Permissões pendentes de rodadas ativas também são respondidas ali; a antiga rota `#/approvals` redireciona para `#/inbox`.

A interface não inicia provedores sozinha: o operador clica em **Criar e executar** no formulário (Automático por padrão, com provedor e modelo ao lado; **Só salvar na fila** é a ação secundária) ou em **Executar** numa tarefa da fila. O executor registra a decisão, inicia uma única execução em segundo plano e encerra a tarefa como `completed` ou `failed` na mesma transação que atualiza a execução, a saída completa (a resposta do agente, preservada mesmo em falha, com uma linha em branco entre mensagens ACP distintas, e limitada a 100.000 caracteres incluindo o marcador de truncamento; o resumo, de até 4.000 caracteres, traz o motivo legível da falha), uso de tokens quando devolvido pelo provedor, o log e os arquivos atribuídos. Para Codex, Claude e Antigravity, o executor coleta o estado Git do escopo autorizado antes e depois da execução. A execução comum do Claude usa ACP; somente a revisão cruzada no terminal usa o modo textual restrito do `ClaudeAdapter`, sem acesso aos arquivos do checkout. Mudanças que já existiam são marcadas como preexistentes e falhas de coleta ficam como aviso no log. O endpoint de dispatch continua sujeito aos limites do domínio: `push`, `merge` e `deploy` são bloqueados.

**Fila de execução.** Uma tarefa sem vaga (teto global ou do provedor) fica em `planning` com `waitingForSlot`. A cada vaga ou pasta liberada, o host percorre a fila da mais antiga para a mais nova e inicia todas as que podem rodar. Uma tarefa bloqueada pelo provedor ou pela pasta não segura as outras, mas mantém o lugar: nenhuma tarefa mais nova usa antes dela a mesma pasta direta, e ela é a primeira considerada quando o provedor ou a pasta libera. Com o teto global cheio, a próxima vaga vai para a mais antiga que puder rodar. A ordem é a de chegada; a prioridade da tarefa não altera a fila, então uma prioridade baixa não é ultrapassada indefinidamente. Tarefas em worktree não disputam pasta. As dependências entre subtarefas de uma coordenação são resolvidas antes de elas entrarem na fila.

**Falha ao gravar.** Rodar e gravar são etapas separadas. Se o banco recusar o resultado de uma rodada, o host tenta de novo, depois sem a lista de arquivos e, por fim, registra a tarefa como falha com o motivo. Se nada for aceito, a vaga é liberada, o erro aparece no log do host e uma nova tentativa ocorre a cada 5 s. Até lá, a tarefa continua como `running` e uma pasta direta continua reservada. Se o host for encerrado antes, a rodada vira interrompida na próxima abertura. As respostas do chat seguem a mesma regra: enquanto não são gravadas, a conversa reaberta mostra o texto com o motivo da falha. Um erro depois do início de um SSE encerra só aquela conexão, e o cliente retoma pelo último evento.

**Eventos (SSE).** Conversas, execuções e terminais usam o mesmo emissor (`src/control-room/event-stream.ts`). Quando o cliente lê devagar, o host para de escrever, espera o `drain` da conexão e continua do último evento enviado, sem fechar o fluxo nem acumular a saída em memória. Eventos de conversas e execuções são relidos do banco, então nada se perde. A saída do terminal existe só em memória: se um cliente lento ficar para trás do limite do buffer, um aviso na tela informa quantos trechos foram descartados. A interface aplica cada evento uma vez, sem reconstruir a sessão.

**Reserva de pastas.** Os caminhos reais das pastas são resolvidos antes da transação que reserva a tarefa. Dentro dela, o host confere se as pastas cadastradas continuam as mesmas e se nenhuma foi ocupada. Se mudarem repetidamente durante a tentativa, a API responde `409` e nada é iniciado.

Projetos usam `directories[]` no transporte. Cada item contém `name` opcional e `path` absoluto; o servidor devolve o ID, a ordem e a detecção de Git (incluindo metadata `.git` como arquivo de worktree). A UI permite adicionar, remover e reordenar entradas, e exige `targetDirectoryId` e `directoryIds` ao criar uma tarefa. O alvo precisa estar no escopo; diretórios repetidos ou de outro projeto são rejeitados. Escopos com mais de um diretório aparecem em `waiting_approval` até que o operador os mova para `queued`, exceto quando a própria pessoa escolheu as pastas: o formulário (e o card do coordenador) envia `scopeConfirmed: true` e a tarefa entra direto na fila.

Onde o agente trabalha é decidido num lugar só, a página do projeto (`POST /projects/:id/settings` com `isolation`). O padrão é automático: pastas Git ganham uma **cópia separada** (branch e worktree) por tarefa e pastas comuns são alteradas **na própria pasta**. O cadastro e a edição do projeto não perguntam. Na mesma página fica **Delegar sem perguntar** (`autoDelegate`, coluna `projects.auto_delegate`, desligado por padrão): ligado, as propostas do coordenador para aquele projeto começam sem esperar o **Executar** do card. A página do projeto também tem a aba **Chat** (`#/projects/:id/chat[/:conversa]`), uma conversa com o projeto fixado no contexto.

O host de produção cria o serviço com `createLocalControlRoomService(store, { worktreeRoot })`, apontando para `.eleazar/worktrees`. O executor pede `create_worktree` somente quando `isolatesTask` é verdadeiro: todo o escopo é Git e a tarefa ainda não rodou direto na pasta. A worktree pertence à tarefa, não à tentativa: `task_worktrees` guarda caminho, branch e commit base por diretório, e os turnos seguintes a reutilizam. Pastas comuns, ou o host iniciado com `ELEAZAR_CONTROL_ROOM_WORKTREES=off`, rodam no lugar com exclusão mútua persistida para qualquer interseção de `directoryIds`; nesse último caso `create_worktree` é recusada.

### Perfis de autonomia

`GET /api/control-room/autonomy` consulta o perfil global; com `?projectId=<id>`, retorna também o perfil do projeto e o resultado efetivo. `POST` na mesma rota recebe `{ "policy": { "profile": "supervised" | "automatic" | "advanced", "rules": {}, "paths": [] } }`. Envie `{ "policy": null }` para remover a configuração daquele escopo. A política fica no SQLite e é aplicada às próximas rodadas; não altera tarefas já em execução. Por enquanto, **somente tarefas executadas pelo Claude ACP** aceitam um perfil ativo. O Automático filtra provedores incompatíveis, e a escolha explícita de outro provedor é recusada.

- **Supervisionado** permite leitura e pede aprovação por criação e alteração. **Automático** permite as três ações verificadas. **Avançado** aceita `rules.read`, `rules.create` e `rules.edit` com `allow`, `ask` ou `deny`, além de regras de caminho. `deny` sempre bloqueia; `ask` apresenta uma permissão por chamada; `allow` vale apenas para ferramentas e caminhos que o host conseguiu verificar.
- Sem perfil do projeto, vale o global. Um perfil **Avançado** no projeto herda regras e caminhos do global e sobrescreve as ações que especificar; para o mesmo caminho prevalece a restrição maior. Um perfil **Supervisionado** ou **Automático** no projeto substitui integralmente o global. Remover o perfil do projeto restaura a herança.
- Caminhos são relativos às pastas da tarefa, separados por `/`, com segmentos completos. `review` pede aprovação para criar ou alterar; `read-only` bloqueia criação e alteração; `deny` também bloqueia leitura. Restrições em ancestrais se somam. Caminhos absolutos, `..`, links e nomes ambíguos ou protegidos são recusados. Se as pastas da tarefa se sobrepõem, restrições por caminho impedem a execução.
- O host restringe o turno do Claude a `Read`, `Edit` e `Write`, verifica arquivo, operação e pasta antes de cada permissão e repete a verificação após a decisão manual. A interface oferece **Permitir uma vez** e **Recusar**, inclusive quando o provedor não fornece uma opção própria de recusa. O log registra a política efetiva e decisões automáticas sem conteúdo dos arquivos.
- Cada turno com perfil ativo usa uma sessão ACP nova, inclusive **Pedir ajuste** e **Tentar de novo**. A opção **Uma a uma** de edição também exige revisão de criação e alteração, mesmo se o perfil permitir essas ações.

Áreas herdam o resultado global/do projeto, com caminhos rebatidos para a raiz da Área. Uma regra em pasta ancestral limita toda a Área; regras de descendentes continuam relativas a ela. `GET/POST /api/control-room/autonomy?projectId=<id>&areaId=<id>` consulta ou grava uma política adicional da Área no mesmo formato. A resposta inclui `global`, `project`, `area` e `effective`. O perfil da Área só pode manter ou apertar permissões herdadas, inclusive quando é **Automático** ou uma regra avançada pede `allow`. Caminhos negados e leituras que exigem aprovação ficam fora do inventário criado pelo host e das referências enviadas ao agente. A política é revalidada antes da rodada e durante a verificação do escopo; mudança durante uma preparação ou aprovação interrompe o turno. A auditoria registra o perfil efetivo.

Uma tarefa de Área exige um provedor ACP que declare `areaExecution`; com perfil efetivo, também exige `supportsAutonomy`. O núcleo confere o descritor registrado do provedor escolhido, nunca o nome dele, e recusa com `409` quando falta a capacidade. Entre os provedores integrados, apenas Claude atende a esses requisitos hoje. Agentes de `.eleazar/providers.json` não podem declarar `areaExecution`. O chat do Code, inclusive nas Áreas, continua respondido pelo Claude; os cards propostos por ele oferecem os provedores compatíveis. O turno sempre usa sessão nova e as ferramentas ficam restritas ao escopo da Área. Codex e Antigravity ainda não garantem uma sessão consultiva sem ferramentas, por isso não são elegíveis nesse modo.

Sem perfil configurado, o fluxo de tarefas mantém o comportamento anterior. Terminal, explorador, chat do projeto e revisão cruzada não recebem permissões novas desse perfil; uma tarefa criada por outro fluxo ainda passa pelo executor e recebe a política efetiva. Os perfis não concedem acesso a shell, rede, publicação, merge ou ações fora das pastas da tarefa.

### Turnos, worktrees e ações de saída

- `POST /tasks/:id/messages` recebe `{ "prompt": "...", "provider"?, "model"? }` e inicia outro turno em uma tarefa `completed` ou `failed`. O claim é atômico a partir desse status, o turno grava a mensagem em `executions.prompt` e retoma a sessão ACP anterior do mesmo provedor quando `capabilities.loadSession` é verdadeiro. Sem provedor informado, usa o do turno anterior.
- `POST /tasks/:id/worktrees/remove` recebe `{}`, remove as worktrees da tarefa com `git worktree remove` (sem `--force`) e mantém a branch. Branch e commit base ficam registrados em `task_isolations`. No turno seguinte, o host recria a worktree na mesma branch, com a mesma base de comparação. Se isso não for seguro (por exemplo, a branch não existe mais, está em uso em outra cópia ou a tarefa antiga não tem esse registro), o turno é recusado com o motivo e nunca passa para a pasta original. Tarefas de Área cuja worktree foi removida continuam recusadas; crie outra tarefa.
- Em tarefas com várias pastas, a remoção verifica todas antes da primeira: trabalho sem commit ou worktree travada em qualquer uma recusa o pedido inteiro. O registro sai pasta a pasta, então uma falha no meio deixa registradas só as que ainda não foram concluídas. Repita a remoção para terminar, ou envie um novo turno para recriar as que faltam. Arquivos ignorados pelo Git (por exemplo, `.env` ou `node_modules`) também recusam a remoção, porque seriam perdidos: guarde o que precisar e apague-os antes.
- No preparo, uma falha em qualquer pasta, um cancelamento ou uma recusa do banco desfaz as worktrees e branches criadas naquela tentativa. Antes de apagar, o host confere o registro da worktree, a branch, o commit e o conteúdo, inclusive ignorados. Se algo não veio do checkout, a pasta é mantida e a execução registra que ela precisa de recuperação manual. Uma worktree bloqueada ou incompleta não é reaproveitada. O preparo tem três etapas: registrar a worktree travada e sem arquivos (`git worktree add --no-checkout --lock`), gravar os arquivos (`git read-tree HEAD`, que só cria o índice, e `git checkout-index --all --index`, sem `--force`) e destravar. Se outro programa criar um arquivo no lugar de um do commit, mesmo durante a gravação, o Git recusa em vez de sobrescrever, e a pasta é mantida para recuperação manual. Um arquivo externo que não colide com o commit, criado durante a gravação, permanece na worktree como arquivo novo. Antes de gravar e antes de destravar, o host confere se a pasta e o registro da worktree apontam um para o outro neste repositório; um `.git` trocado interrompe o preparo. Em repositórios com sparse checkout, a worktree recebe a árvore completa, porque essas etapas não aplicam os padrões de `sparse-checkout`. O cancelamento espera o registro, que é curto, e só interrompe a gravação dos arquivos. Assim, o Git não apaga o registro no meio do cancelamento, e o host sempre tem o que conferir antes de limpar. Se a interrupção cortar um arquivo ao meio, ou se um filtro do repositório impedir a conferência, a pasta é mantida para recuperação manual. Só quando o próprio registro falha o Git limpa o que criou antes dessa conferência; nesse ponto ele ainda não gravou arquivos do projeto. Uma worktree válida deixada por uma tentativa anterior é reaproveitada, com o commit base calculado a partir da branch dela, e não do `HEAD` atual. Preparo, desfazimento e remoção da mesma tarefa nunca rodam ao mesmo tempo.
- `GET /tasks/:id/actions` lista as ações da tarefa; `POST /tasks/:id/actions` recebe `{ "kind": "commit" | "push" | "pull_request", "title"?, "body"?, "confirmed"? }`. Sem `confirmed`, só registra a ação como `pending`, com os alvos inspecionados (arquivos alterados, commits à frente do commit base, remoto sem credenciais). Com `confirmed: true`, enviado pela tela de revisão da aba **Entregar** (arquivos, mensagem, branch e remoto já à vista), `OutboundActionService.requestAndRun` registra e aprova no mesmo passo, com o mesmo registro de auditoria. O fluxo **Commit, enviar e abrir PR** faz as três etapas depois de uma revisão, e cada uma só roda se a anterior deu certo. O assistente de commit abre direto na mensagem sugerida e editável. O agente continua sem push, merge ou deploy, e o app nunca faz merge.
- `POST /actions/:id/decision` recebe `{ "decision": "approve" | "reject" }`. A aprovação executa a ação no núcleo e grava `completed` ou `failed` com o resultado. Uma ação por tarefa pode estar pendente, nenhuma roda enquanto a tarefa tem `dispatchLease`, e ações `running` encontradas ao reiniciar o host viram `failed`.
- O snapshot inclui `actions` e cada tarefa traz `branch` (nulo no modo direto).

### Pull requests

O host lê o pull request da branch de cada tarefa com `gh pr view <branch> --json number,url,title,state,isDraft,reviewDecision,mergeable,statusCheckRollup` e guarda o último estado em `task_pull_requests`: estado, rascunho, decisão de revisão, conflito e a contagem de checks (com os nomes dos que falharam). A leitura nunca escreve no GitHub.

- `POST /tasks/:id/pull-requests/refresh` e `POST /pull-requests/refresh` recebem `{}` e devolvem `{ pullRequests, warnings }`. Falha de consulta (gh ausente, sem login, sem rede) vira aviso e preserva o último estado conhecido.
- A varredura geral só consulta tarefas com push ou pull request concluído pelo painel e ainda não mescladas nem fechadas. Ela roda a cada 60 s no host; `ELEAZAR_CONTROL_ROOM_PR_POLL_SECONDS` muda o intervalo (mínimo 15) e `0` desliga.
- A falha de um repositório (remoto desconhecido, tempo esgotado, pasta ausente) vira um aviso com o nome da pasta, e a varredura segue para o próximo. Ela só para quando o próprio `gh` não pode responder: executável ausente ou bloqueado, ou código de saída 4 (sem login).
- A varredura periódica não conta como requisição em andamento, então não impede backup nem reinício. Ela não começa durante uma manutenção e para antes da próxima consulta quando uma se inicia. A atualização pedida pelo painel continua contando como requisição.
- Depois de um push ou pull request aprovado, o host relê o pull request da tarefa na mesma requisição.
- O botão **Atualizar** do painel também pede a varredura. O snapshot traz `pullRequests`, e a interface o relê a cada 15 s enquanto houver pull request aberto. Com tarefa em preparo ou em execução, inclusive parada em um pedido de permissão do agente, a releitura é a cada 2 s. Uma tarefa que só espera a aprovação das pastas não liga essa atualização.

`PullRequestService` (`src/core/pull-requests.ts`) depende da porta `PullRequestInspector`; `GhPullRequestInspector` (`src/adapters/gh-pull-requests.ts`) é o adaptador do GitHub CLI.

`OutboundActionService` (`src/core/outbound-actions.ts`) é a camada de aprovação; `GitRepositoryPublisher` (`src/adapters/git-publisher.ts`) executa `git` e `gh` sem shell, com `GIT_TERMINAL_PROMPT=0`. O commit usa `git add --all` na worktree, portanto a lista de arquivos da prévia é o que entra no commit.

A execução comum do Codex usa o transporte ACP por stdio. `ELEAZAR_CODEX_PATH` pode apontar para um executável nativo do Codex; sem override, o adaptador usa o Codex do `PATH` (o mesmo do terminal), depois a instalação desktop compatível e por fim o binário da dependência ACP. Sem callback, o pedido de permissão é negado. O backend persiste eventos e permissões por execução, e a interface os apresenta por sessão.

A execução comum do Antigravity também usa ACP por stdio, com o servidor nativo `agy acp --sandbox` (sem ponte; `agy` 1.5 ou superior, verificado com a 1.5.9). O adaptador procura o `PATH` e depois a instalação padrão do usuário, exige o modo `default` e, quando o `agy` pede permissão, nega edições fora do escopo ou sem localização informada. **Limitação conhecida:** em testes reais com a 1.5.9, o `agy` pediu permissão para editar dentro de `.eleazar` (onde ficam as worktrees das tarefas), mas editou sem pedir em pastas dentro do diretório temporário do sistema, com e sem `--sandbox`. As configurações do próprio `agy` não são sobrescritas. O turno segue os mesmos limites dos demais provedores ACP (veja **Limite de tempo do turno**). O diagnóstico não abre sessão. O login Google é confirmado por **Verificar conexão** ou pelo roteador: a resposta de `session/new` do agy 1.5.9 traz o plano da conta em `_meta.antigravity.tier`, e só a presença desse campo conta como prova de login.

Ao retomar uma sessão com `session/load`, o protocolo manda o agente reemitir a conversa anterior antes de responder ao load ([session-setup, protocolo v1](https://github.com/agentclientprotocol/agent-client-protocol/blob/main/docs/protocol/v1/session-setup.mdx)). O cliente ACP compartilhado (Codex e Claude) só considera "da execução atual" o que chega durante a janela do turno: ela abre imediatamente antes do `session/prompt` e fecha quando ele termina (com sucesso ou erro), ou antes do cancelamento e da limpeza em caso de timeout, abort ou saída do processo. Fora da janela, mensagens, ferramentas e `usage_update` não entram na resposta nem nos eventos persistidos, e qualquer pedido de permissão é cancelado sem acionar o executor; o agente mantém o contexto anterior no servidor. Atualizações de configuração continuam alimentando a confirmação do modo em qualquer fase. O texto recebido antes de uma falha do turno continua como saída parcial. O `usage` informado no fim do turno não é alterado.

### Limite de tempo do turno

O cliente ACP compartilhado encerra o turno por dois limites, lidos do ambiente do host: o teto total (`ELEAZAR_AGENT_TURN_TIMEOUT_MINUTES`, padrão 60) e a inatividade (`ELEAZAR_AGENT_IDLE_TIMEOUT_MINUTES`, padrão 10); `0` desliga cada um, sem outro teto no lugar. Com os dois em `0`, o turno só termina pelo agente, por cancelamento ou com o host. As respostas do chat têm limite próprio, que essas variáveis não alteram. Conta como atividade qualquer notificação ACP e qualquer saída de erro do processo do agente. A inatividade fica pausada enquanto há uma chamada de ferramenta iniciada e não concluída (um comando longo não reporta nada até terminar) e enquanto uma permissão espera o operador. O motivo do encerramento informa qual limite estourou. A verificação de conexão continua com 45 s. Antes, todo turno tinha um limite fixo de 5 minutos (16 no Antigravity), que estourava em repositórios grandes. A coleta Git em volta da execução também passou de 5 s para 60 s por comando.

Se o processo do agente não confirmar a saída no fim do turno, a resposta, os tokens e o motivo original são preservados, os canais são fechados e o log da execução recebe um `[aviso]` com o PID. O host tenta encerrá-lo de novo ao fechar.

Os comandos auxiliares (Git, `gh`, diagnóstico dos CLIs) encerram a árvore inteira ao passar do limite de tempo ou de saída. A chamada retorna em até cerca de 6 s depois do limite, mesmo que um descendente ainda segure a saída. Um descendente que ficou depois de o comando já ter saído não é encerrado, só deixa de prender o host. Um comando chamado sem limite de tempo continua sem prazo.

### Interface de sessão ACP

`#/tasks/:id` e `#/executions/:id` compartilham o componente de sessão: a conversa com o agente em ordem cronológica (mensagens em Markdown conforme chegam, intercaladas com as chamadas de ferramenta), o plano mais recente quando o agente publica um, estado da conexão (com reconexão pelo último `Last-Event-ID`, sem duplicar texto), botões de permissão com título e caminhos, e cancelamento enquanto a execução está ativa. Durante o turno, a conversa acompanha o texto novo até o operador rolar para cima; **Ir para o fim** volta a acompanhar. Em `#/tasks/:id`, **Turnos anteriores** lista os turnos já encerrados e carrega a conversa de cada um quando aberta. Do texto do agente, só `payload.text` é exibido; pensamento do agente não é gravado nem exibido. O evento `plan` guarda até 50 itens de 500 caracteres, só com texto e estado. Execuções legadas sem eventos mostram `output` ou `summary`. Uma permissão ACP pendente aparece em `#/inbox` (**Precisa de você**), onde pode ser respondida ou aberta na tarefa, separada da aprovação de escopo (execução em andamento com `dispatchLease` ativo).

No diálogo **Executar**, a lista vem dos provedores registrados e ativos, e todos usam o mesmo fluxo: a UI consulta o catálogo do diretório-alvo da tarefa, mostra o modelo padrão anunciado e a versão e origem do runtime, e só envia um `model` presente no catálogo. Falha de catálogo fica visível e a execução segue com o padrão do provedor. Trocar o provedor descarta o modelo escolhido, e respostas de catálogo atrasadas são ignoradas. A retomada de sessão é opcional, vem desmarcada e só é oferecida quando há uma execução anterior do mesmo provedor ACP, projeto e escopo **e** o catálogo carregado declara `capabilities.loadSession: true`. Se o campo faltar, for `false` ou o catálogo falhar, a opção não aparece. Mesmo oferecida, a API ainda valida a sessão e pode recusar a retomada; a recusa aparece no diálogo.

O Claude usa a ponte ACP `@agentclientprotocol/claude-agent-acp` `0.107.0` e o CLI autenticado que o `PATH` resolve, o mesmo do terminal; `~/.local/bin/claude` (`claude.exe` no Windows) só é usado quando o `PATH` não tem nenhum. Um lançador `.cmd` do npm é trocado pelo programa que ele inicia. A ponte exige Node.js 22 ou superior. O cliente força o modo manual `default`, desativa a herança de configurações de ferramentas do usuário e do projeto e recusa bypass. Expõe somente `Read`, `Glob`, `Grep`, `Edit` e `Write`; não expõe `Bash`, terminal, ferramentas web ou MCP. As regras de arquivos do SDK bloqueiam leituras e escritas fora dos diretórios de trabalho em todos os modos, independentemente do sandbox de shell. O padrão **Editar no escopo** é aplicado pelo Eleazar somente neste turno: Edit/Write com nome, entrada e localização coerentes recebem apenas `allow_once` depois de validar as raízes efetivas, caminhos canônicos e ausência de links/junctions/hardlinks. Caminhos protegidos, ambíguos, externos ou sem localização são negados; remoções de conteúdo exigem revisão. **Revisar edições** mantém a confirmação individual para edições válidas. Os demais provedores mantêm seu fluxo atual. O sandbox de shell não é exigido neste modo de arquivos; esses limites não equivalem ao sandbox `workspace-write` do Codex.

`GET /api/control-room/providers/:provider/config?directoryId=...` (qualquer provedor ACP registrado) consulta o catálogo de modelos e configurações sem enviar prompt, com cache breve por diretório. A resposta contém `runtime.path/version/source`, `protocolVersion`, `settings`, `models`, `defaultModel` e `capabilities.loadSession` booleano. O cliente usa `getProviderConfig(provider, directoryId)`; `getCodexConfig` e a rota `/providers/codex/config` continuam compatíveis. `POST /tasks/:id/execute` aceita `model` e `sessionId` opcionais para provedores ACP; o modelo deve estar anunciado e a sessão anterior deve pertencer ao mesmo provedor, projeto e escopo. `GET /executions/:id/events` transmite SSE ordenado com replay por `Last-Event-ID`. `POST /executions/:id/permissions/:permissionId` recebe `{ "optionId": "..." }`; `POST /executions/:id/cancel` recebe `{}`. Permissões manuais ACP pausam a execução no mesmo lease e são distintas da aprovação inicial de escopo. Reiniciar o host marca execuções em andamento como falhas e invalida permissões pendentes; a tarefa pode ser retomada com `POST /tasks/:id/resume`.

O adaptador força `workspace-write`, `on-request` e rede de ferramentas desabilitada, sem expor modo full access. `allow_always` e pedidos com indicação explícita de ampliação de raiz, rede ou sandbox são recusados; `allow_once` exige resposta do operador. O sandbox do Codex é o limite efetivo para ações de ferramenta: metadados ACP podem não descrever todos os efeitos de um comando, então o bloqueio de push, merge, deploy e publicação no texto da tarefa e na decisão de despacho não substitui inspeção de cada comando executado.

As rotas de executar, enviar mensagem e retomar aceitam `editPolicy: "scope" | "review"`; a ausência volta a `scope` em cada turno, sem alterar o escopo da tarefa. O evento local `edit_policy` registra uma vez as raízes e a política do turno. Decisões automáticas são eventos `permission_auto_decision`, agrupados por arquivo na interface; a auditoria preserva ferramenta, decisão, motivo, opção de uso único e horário, nunca `rawInput` ou conteúdo de arquivo. Decisões manuais continuam individuais.

A ampliação de escopo por caminho externo segue **pendente**, e campos de raízes externas são recusados pela API. A ponte negocia diretórios adicionais, mas os locks, a atribuição de arquivos e a autorização de sessões só representam as pastas já aprovadas da tarefa; tarefas com múltiplas pastas são a alternativa atual. Uma sessão Claude antiga sem registro de raízes, ou com raízes diferentes, exige sessão nova. Follow-up e retomada preservam o contexto disponível sem reaproveitar permissões persistentes.

### Provedores

Na tela **Provedores**, cada cartão mostra o estado, o comando oficial de login quando falta entrar, **Ativo** e **Verificar conexão**. Participação no Automático, uso e orçamento, modelo padrão, executável e detalhes técnicos ficam em **Ajustes**, recolhido.

`ProviderRegistry` (`src/core/provider-registry.ts`) é a única lista de provedores. Cada registro junta um descritor (id, rótulo, transporte, papéis, afinidade, comando de login) e um `AgentAdapter`. Roteador, executor, rotas e interface leem o registro. Codex, Claude e Antigravity estão em `src/adapters/built-in-providers.ts`; `AcpAgentAdapter` dá a qualquer um deles a verificação de conexão e o catálogo.

- `GET /providers/status` devolve, por provedor, saúde, executável e origem, instalações encontradas, login, última verificação, preferências e uso. Com `setup=true` (tela de Provedores) a detecção é sempre refeita; sem ele vale um cache de 60 segundos.
- `installations` lista cada cópia do CLI (`path`, `method`, `version`, `active`): as do `PATH`, na ordem do terminal, e as das pastas conhecidas (npm, instalador nativo, WinGet, Scoop, Homebrew e aplicativo desktop do Codex). O mesmo arquivo aparece uma vez só, e `node_modules/.bin` é ignorado porque o `npm run` o coloca no `PATH`. Com mais de uma, a tela mostra um aviso. O Eleazar nunca remove instalações.
- `POST /providers/:id/verify` recebe `{}`, abre e fecha uma sessão em uma pasta temporária vazia, sem prompt, e devolve a lista atualizada com os modelos anunciados. Login confirmado vale por 10 minutos para o mesmo executável e versão; qualquer outro resultado é refeito depois de 30 segundos, e um turno que falha descarta a confirmação.
- `POST /providers/:id/settings` recebe `enabled`, `automatic`, `executablePath` e `defaultModel` (os dois últimos aceitam `null`). O executável precisa ser um caminho local absoluto, existir e ter o nome do programa do provedor. O modelo precisa ter sido anunciado na última verificação. As escolhas ficam em `provider_settings`, sem segredos.
- O modelo padrão só vale para sessões novas e enquanto o provedor o anunciar.
- `POST /tasks/:id/dispatch` não aceita provedor: só `execute` confirma o login.

A CLI (`plan`, `run`, `doctor`) lê as mesmas preferências e o mesmo `.eleazar/providers.json` da pasta atual. `run`, `probe --send-prompt` e `cross-review` gravam só o [consumo](contrato-consumo.md#pasta-de-dados-da-cli); `plan` e `doctor` não gravam no banco.

Campos de `.eleazar/providers.json`: `id`, `label`, `executable` (comando do PATH ou caminho absoluto), `requiredMode`, `loginCommand` e `loginHint` são obrigatórios. Opcionais: `args`, `versionArgs` (padrão `["--version"]`), `minimumVersion`, `affinity` (0 a 100 por tipo de tarefa), `roles` e `sessionConfirmsLogin`. Use `sessionConfirmsLogin: true` somente para agentes que recusam `session/new` sem login; sem ele o login fica não confirmado e o agente só roda por escolha explícita. Entradas inválidas são ignoradas com aviso no terminal do host.

### Provedor e modelo por finalidade

`GET /api/control-room/purpose-defaults` devolve `{ global, project }` com o segundo objeto vazio. Acrescente `?projectId=…` para consultar também as escolhas daquele projeto. Na mesma URL, `POST` com `{ "defaults": { "review": { "provider": "claude", "model": null } } }` substitui **todas** as escolhas de um único escopo e devolve os dois objetos atualizados. Sem parâmetro, substitui o global. Com o parâmetro, substitui somente o projeto indicado. Os valores ficam no SQLite local. Para limpar um escopo, envie `{ "defaults": {} }`.

As finalidades aceitas são `conversation`, `implementation`, `review`, `planning`, `research`, `testing`, `documentation`, `editor` e `commit`. Cada escolha combina um provedor e um modelo. A ausência da chave herda o próximo nível. Para ignorar uma escolha global, defina `{ "provider": "auto", "model": null }` no projeto. Com provedor específico, `model: null` usa o padrão desse provedor. Um modelo fixo exige um provedor específico e a sessão ACP precisa anunciar o modelo.

Em uma operação, omita `provider` e `model` para herdar. A escolha explícita tem prioridade sobre o projeto, depois vêm a configuração global e o comportamento original da operação. Enviar `provider: "auto"` sem modelo ignora as escolhas salvas daquela finalidade.

- **Tarefas** usam o tipo informado ou classificado a partir do pedido, inclusive na execução de um item da fila. O tipo `unknown` mantém o roteamento original. Um perfil de agente escolhido para executar tem precedência sobre as escolhas herdadas. Uma menção de perfil na conversa só fornece instruções. A retomada preserva o provedor da sessão. As autorizações de imagens e o escopo das Áreas continuam obrigatórios.
- **Conversa** vale para cada turno no Code fora de Áreas, incluindo o coordenador. Em `POST /conversations/:id/messages` e `/messages/context`, a escolha vale apenas para o turno enviado. O Code usa Claude. O Automático conserva o modelo do espaço e, na falta dele, o padrão do provedor. O Chat geral mantém a configuração econômica Haiku separada. Grupos e Áreas não recebem essas escolhas.
- **Edição e commit** aceitam a escolha explícita nas rotas de sugestão do editor, da Central Git e de tarefas. Somente provedores com sessões sem ferramentas podem fazer sugestões. A escolha do provedor não altera as permissões nem confirma uma publicação.

### Modo restrito e nível de raciocínio

Em **Configurações → Modo e raciocínio** (`#/settings/execution`), escolha o modo de execução e o nível de raciocínio de cada provedor para as próximas rodadas de tarefas. O escopo **Global** vale para todos os projetos, e cada projeto pode ter o próprio ajuste.

- **Herança.** O modo e o nível de cada provedor herdam separadamente. **Herdar do global** remove só aquela escolha. **Padrão do provedor** é uma escolha explícita que ignora o nível global. **Restaurar herança** limpa o projeto e **Restaurar padrões** limpa o global. As duas ações só valem depois de salvar.
- **Modo restrito.** Usa a política mais restrita do provedor e recusa todas as permissões. A garantia muda conforme o provedor; veja a [tabela de políticas](validacao-provedores.md#modo-restrito-e-nível-de-raciocínio). No Automático, só concorrem provedores que declaram essa política.
- **Capacidades.** Cada item aparece como **Disponível**, **Indisponível** ou **Desconhecido**, com o motivo. A tela lê a última sessão aberta e não abre outra sozinha. **Verificar conexão** abre e fecha uma sessão, sem prompt. O resultado pode ser anterior a uma troca do executável, por isso a data aparece junto. Uma rodada que falha descarta a verificação, e o item volta a **Desconhecido**. Em Áreas e no chat em grupo, o texto informa quem aplica o limite. Nenhum deles é um [sandbox do sistema operacional](isolamento-agentes.md#o-que-estes-controles-não-garantem).
- **Níveis.** São os anunciados com o modelo padrão, e outro modelo pode ter níveis diferentes. Um nível salvo que deixou de ser anunciado continua visível, com aviso.

A tarefa é recusada, sem enviar o prompt, quando:

- o provedor não oferece modo restrito, ou a sessão não anuncia o modo ou o nível escolhido. Se o catálogo não responder, ou se o modelo não for o padrão, a sessão da rodada confere e falha antes do prompt;
- o modo restrito está ativo e a tarefa é de Área, inclusive uma subtarefa de escrita de uma coordenação. Áreas usam uma política própria por arquivo;
- o modo restrito está ativo junto com um perfil de autonomia. Remova o perfil ou use o modo padrão no projeto;
- as configurações mudaram enquanto a tarefa esperava uma vaga. Uma rodada em andamento mantém as dela.

O nível de raciocínio sozinho vale também para Áreas e perfis de autonomia, porque não altera permissões. O chat, os turnos de texto das coordenações e as sugestões de edição e commit não usam estas configurações.

`GET /api/control-room/execution-settings` devolve `{ global, project, effective, autonomyActive, providers }`; acrescente `?projectId=<id>` para um projeto. `POST` na mesma rota recebe `{ "settings": { "mode"?: "standard" | "restricted", "thoughtLevels"?: { "<provedor>": "<nível>" | null } } }` e substitui o escopo inteiro. Uma chave ausente herda, e `null` em um provedor escolhe o padrão dele. Envie `{ "settings": null }` para restaurar a herança. Campos desconhecidos e provedores não registrados respondem `400`; um projeto inexistente, `404`. Quando há uma escolha diferente do padrão, a rodada grava o evento `execution_settings` com o modo e o nível pedidos, e a sessão os mostra.

### Central Git

Em `#/git`, escolha o projeto e a pasta para consultar alterações e os últimos 30 commits alcançáveis a partir de `HEAD`. A leitura de histórico e alterações usa apenas a pasta cadastrada. Commit e push são ações independentes e cada uma exige confirmação. A publicação por tarefa mantém as regras próprias.

`GET /api/control-room/projects/:id/git-history?directoryId=…` retorna `{ branch, commits }`. Cada commit traz o hash completo (`hash`), o título (`subject`), o nome do autor (`author`) e a data de autoria em ISO 8601 (`date`). Com `HEAD` destacado, `branch` é `null`. Antes do primeiro commit, a lista é vazia. A API rejeita pastas sem Git e diretórios de outros projetos.

Os três endpoints abaixo recebem JSON por `POST` em `/api/control-room/projects/:id/git/`.

- `suggest` recebe `{ directoryId, files, context?, provider?, model? }`. O provedor recebe contagens por tipo de alteração, totais de linhas disponíveis e o contexto opcional de até 280 caracteres. A sugestão não inclui caminhos da seleção, conteúdo de arquivos ou diffs. Evite dados privados no contexto, mesmo com a filtragem de credenciais. A resposta contém `draft` e `provider`.
- `preview` recebe `{ directoryId, kind: "commit", files, title, body? }` ou `{ directoryId, kind: "push" }`. A prévia contém `id`, `kind`, `branch`, `head`, `remote`, `files`, `title`, `body` e `commits`. A seleção usa caminhos literais relativos e inclui os dois nomes em uma renomeação. O commit usa a versão atual dos arquivos selecionados e preserva as outras entradas do índice.
- `confirm` recebe `{ directoryId, id }` e retorna `{ result }`. A prévia vale por cinco minutos no servidor atual, é substituída pela próxima da mesma pasta e se esgota na primeira tentativa de confirmação. A aplicação revalida a pasta, a branch, o HEAD, o destino e a árvore selecionada. Tarefas diretas ou publicações simultâneas em pastas sobrepostas bloqueiam a operação.

Use uma branch local com pelo menos um commit. A prévia de push consulta o único destino de envio do `origin`. Se a branch de mesmo nome não existir, a prévia indica `newBranch: true` e conta todo o histórico alcançável. Se existir, seu último commit precisa ser um ancestral conhecido do HEAD local. A confirmação consulta novamente a branch remota e envia o hash aprovado sem forçar a atualização. Em caso de divergência, sincronize a pasta antes de gerar outra prévia.

#### Central Git por Área

O editor de arquivos da Área usa as rotas existentes `/api/control-room/projects/:id/files/roots`, `/files`, `/files/search`, `/files/content`, `/changes` e `/edit-suggestion` com `?areaId=<id>`. Envie o `directoryId` da pasta cadastrada; caminhos e resultados são relativos à raiz da Área, e `files/roots` retorna somente essa raiz. A busca usa `q`, e a leitura direta aceita `reviewed=true` após confirmação explícita quando `read=ask`. Listas, busca, mudanças e diff omitem caminhos negados; caminhos protegidos, links e escopo alterado são recusados.

Para salvar, `POST /files/content?areaId=...` recebe `{ directoryId, path, content, revision, reviewed? }`. Use o hash da leitura para editar ou `revision: null` para criar, sem sobrescrever arquivo existente. Quando criação ou edição exige revisão, confirme na interface e envie `reviewed: true`. Revisão obsoleta e bloqueios da política retornam 409. A sugestão de edição usa a mesma query e seleção salva; envia ao provedor somente o trecho autorizado, nunca o restante do arquivo, e não grava a resposta. O editor bloqueia escrita em caminhos somente de leitura. Tarefas em andamento ou publicação sobreposta também impedem salvar.

Para trabalhar em uma Área, informe `?areaId=…` nas rotas de histórico, alterações, diff, sugestão, prévia e confirmação. Mantenha o `directoryId` da pasta cadastrada e use caminhos relativos à raiz da Área. A sugestão por IA conserva o formato agregado descrito acima. O histórico examina os 30 commits mais recentes sem merge que tocam a Área e omite qualquer commit que inclua um caminho externo ou sem autorização de leitura.

A prévia vale apenas para a mesma Área e política. Selecione os dois caminhos de uma renomeação. Movimentos que cruzam a raiz devem ser revisados na Central Git do projeto. O commit mantém as mudanças preparadas fora da seleção. O push exige uma branch existente no `origin` e uma sequência linear de até 100 commits. Cada commit precisa conter apenas mudanças autorizadas na Área, mesmo que alterações externas tenham sido desfeitas depois. A confirmação revalida o destino e exige que a referência remota ainda seja a aprovada. Se houver hooks locais ativos para a operação, a Área bloqueia a ação. Use o fluxo do projeto para executar as verificações obrigatórias.

Para consultar o PR da **branch inteira**, use `POST /api/control-room/projects/:id/git/pr?areaId=…` com `{ directoryId }`. A consulta sob demanda usa o GitHub CLI e retorna `{ branch, pullRequest }`. O campo `pullRequest` é nulo quando não há PR e contém apenas `number`, `url`, `state` e `isDraft` quando encontrado. O link abre a página da branch no GitHub, que pode conter informações de outras Áreas.

### Situação das Áreas

Uma Área fica **indisponível** quando sua pasta sai do lugar, é recriada ou deixa de ser reconhecida. Tarefas, conversas e arquivos dessa Área continuam bloqueados até uma decisão, e as outras Áreas do projeto seguem funcionando. Em **Gerenciar Áreas**, na página do projeto:

- **Religar** confirma em qual subpasta a Área trabalha. Precisa ser do mesmo diretório cadastrado, salvo se ele já saiu do projeto, e não pode se sobrepor a outra Área.
- **Arquivar** tira a Área das opções. Religar traz de volta.

As duas ações preservam tarefas, conversas e memórias, e são recusadas durante uma tarefa, conversa ou coordenação da Área. Tarefas que já rodaram em uma pasta não continuam em outra. Remover do projeto um diretório que contém Áreas não arquivadas retorna 409.

- `GET /projects/:id/areas-status` lista todas as Áreas com `state`: `active`, `unavailable` ou `archived`. `GET /projects/:id/areas` omite as arquivadas.
- `POST /projects/:id/areas/:areaId/relink` recebe `{ path?, directoryId? }`; sem campos, confirma a pasta já cadastrada.
- `POST /projects/:id/areas/:areaId/archive` recebe `{}`.

### Orquestração

`#/orchestration?project=<id>&area=<id>` reúne as coordenações de todas as conversas. Os dois filtros são opcionais. Veja [uso e limites](coordenacao-de-modelos.md#painel-de-orquestração).

`GET /api/control-room/coordinations` retorna `{ items, more }` e só lê dados. Parâmetros:

- `state`: `active` (padrão; em planejamento, aguardando aprovação ou em execução) ou `history` (encerradas).
- `projectId` e `areaId`: filtros opcionais. `areaId` exige o `projectId` da mesma Área; caso contrário, a resposta é 404.
- `limit`: de 1 a 100, com padrão 20. `more` indica que há itens além do limite.

Cada item traz o plano pendente e a última execução, com estados, dependências, contagem de arquivos e conflitos, permissões pendentes, estado do parecer e `usage`. O campo `usage` é nulo quando o provedor não informou o consumo. O índice não inclui o pedido completo, objetivos, respostas, achados, notas de decisão nem diffs. O painel usa as rotas existentes para cancelar e para responder a permissões. A aprovação e as decisões continuam na conversa, aberta por `#/chat/<conversa>?coordination=<id>`.

`#/orchestration?view=usage` abre [Execuções e consumo](coordenacao-de-modelos.md#execuções-e-consumo) e aceita os mesmos `project` e `area`. A visão usa `GET /api/control-room/usage-history`, que só lê dados e retorna `{ period, since, readAt, totals, options, group, items, count }`. Todos os parâmetros são opcionais:

- `period`: `24h`, `7d` (padrão), `30d`, `90d` ou `all`.
- `projectId` e `areaId`: `areaId` exige o `projectId` da mesma Área; caso contrário, a resposta é 404.
- `provider` e `model`: o valor `~` seleciona execuções sem esse registro.
- `group`: o total a detalhar em `items`, como `all`, `failed`, `cancelled`, `reported`, `unavailable` ou `tokens:output`.
- `limit`: de 1 a 1.000, com padrão 50. `count` é o tamanho do grupo inteiro.

`totals` e `items` vêm da mesma leitura. Em `totals.tokens`, `total` é nulo quando nenhuma execução informou o campo. As tarefas vêm de `executions`; os turnos de texto, dos registros da coordenação. Esta leitura não usa contadores nem a tabela `consumption_records`, então dados anteriores são lidos como estão.

Depois da [ativação das leituras unificadas](contrato-consumo.md#leituras-unificadas-e-orçamentos), a mesma rota lê `consumption_records` e acrescenta `reading: "unified"`, o campo `cacheWrite`, o grupo `tokens:cacheWrite` e os itens de chat, grupo, sugestão e CLI. Os filtros não mudam.

`#/orchestration?view=budgets` abre os orçamentos locais. `GET /api/control-room/consumption` retorna `{ stage, changedAt, budget, budgets }`, e `POST /api/control-room/consumption/budget` recebe `{ budget: { alerts, blockPercent, rules } }` e substitui a configuração inteira. Nenhuma rota ativa ou desativa as leituras.

`#/orchestration?view=routing` abre a [Inteligência de roteamento](#inteligência-de-roteamento).

### Central de Consumo

`#/consumption`, no menu **Consumo**, reúne os tokens registrados pelo Eleazar e, em uma seção à parte, as cotas informadas pelas contas. Os filtros ficam no endereço da página. As telas de Orquestração continuam nos mesmos endereços.

A página usa `GET /api/control-room/consumption/center`, que só lê dados. Todos os parâmetros são opcionais:

- `period`: `today`, `week`, `month`, `7d` (padrão), `30d`, `90d`, `all` ou `custom`. O último exige `from` e `to`, dias locais `AAAA-MM-DD` incluídos no período.
- `projectId`, `areaId`, `provider`, `model`, `agentId`, `purpose`, `origin`, `taskId`, `executionId`, `automationId` e `coordinationId`: filtros combináveis. O valor `~` seleciona as chamadas sem esse vínculo.
- `groupBy`: qualquer um desses campos, com padrão `projectId`.

Regras da leitura:

- **Fonte:** é a mesma de Execuções e consumo. Antes da [ativação](contrato-consumo.md#leituras-unificadas-e-orçamentos), `reading` é `legacy`; depois, `unified`. As duas fontes nunca se somam.
- **Data:** cada chamada conta quando começou, no fuso do computador. Os orçamentos contam pelo fim, então os totais do dia podem diferir.
- **Comparação:** o período anterior tem a mesma duração e é cortado no mesmo ponto enquanto o atual está aberto.
- **Dados ausentes:** `total` nulo significa não informado. `withoutTotal` conta as chamadas sem total, e o valor exibido passa a ser um mínimo. Os campos não são somados entre si.
- **Agente e finalidade:** vêm da tarefa como ela está hoje. Chat, planejamento, revisão e sugestões têm a finalidade da própria origem.
- **Limites:** até 50 grupos, com o restante somado em `rest`, e as 200 opções mais recentes por filtro.

Todas as visões são calculadas a partir de `ConsumptionFact`, em `src/core/consumption-center-types.ts`.

#### Exportação

**Exportar CSV** e **Exportar JSON** salvam a leitura com o período, os filtros e o agrupamento da página. A rota é `GET /api/control-room/consumption/export`, com os mesmos parâmetros da central e `format` obrigatório (`csv` ou `json`).

- **Grupos:** todos, sem o limite de 50 e sem a linha "Demais". Um grupo que só existiu no período anterior não aparece, então a soma das colunas `previous*` pode ser menor que o total anterior do JSON.
- **CSV:** uma linha por grupo, em UTF-8 com BOM e ponto e vírgula, para abrir no Excel em português. Célula vazia é "não informado"; zero é um valor informado. Não há linha de total.
- **Fórmulas:** textos que uma planilha leria como fórmula recebem um apóstrofo, também depois de separadores e aspas. Caracteres de controle viram espaço. O JSON mantém o texto original.
- **JSON:** `format: "eleazar.consumption"` e `formatVersion: 1`, com `range`, `filters`, `totals`, `previous`, `timeline` e `groups`. Campos novos podem ser acrescentados; remover, renomear ou mudar o sentido de um exige outra versão.
- **Privacidade:** o arquivo inclui nomes de projetos, tarefas e modelos. Prompts, respostas, caminhos, custos e orçamentos ficam de fora.

#### Benchmark e validação visual

Os dois usam só dados sintéticos em pastas temporárias, sem banco real, provedor ou rede externa:

```powershell
npm run benchmark:consumption-center -- --calls 10000,100000 --iterations 5
npm run validate:consumption-ui
```

- **Benchmark:** mede a leitura e as duas exportações em seis cenários e refaz os indicadores com SQL puro. Uma diferença termina com código 1. Não há limite de tempo que reprove. Agente, finalidade e origem, que o produto deriva, ficam só nos testes unitários, e só um modelo tem preço.
- **Validação visual, só no Windows:** compila a interface em uma pasta temporária e abre `#/consumption` no Edge (ou Chrome) headless e no Electron de `apps/desktop/node_modules`, em claro e escuro, com 1440 e 390 px. Confere números, tabela, gráfico, exportação pelos botões, transbordo, sobreposição, contraste, erros de JavaScript e pedidos externos.
- **Opções:** `--browser edge` ou `chrome`, `--skip-browser`, `--skip-electron` e `--json`.
- **Resultado:** capturas e `relatorio.json` em `docs/telas/auditoria/consumo-<data>`, ignorado pelo Git.
- **Limites:** a janela do Electron aparece por alguns segundos, sem tomar o foco, e não é o aplicativo empacotado. As cotas das contas ficam vazias, porque nenhum provedor é consultado. As capturas ainda precisam de conferência visual.

#### Custos, eficiência e previsões

A mesma resposta traz `insights`, calculado em `src/core/consumption-insights.ts`.

**Preços.** São informados por você, por provedor, modelo e canal (agente ou API), em valor por milhão de tokens. O Eleazar não presume preço, moeda, conversão nem a cobrança da CLI: você escolhe entre API, assinatura e créditos adicionais.

- Cada chamada usa o preço em vigor quando começou. Versões só são acrescentadas.
- Uma mudança vale de agora em diante. Uma data passada só é aceita antes do primeiro preço do modelo e passa a calcular chamadas que estavam sem custo.
- Um preço futuro é corrigido com outro na mesma data. Um preço em vigor pode ser encerrado, mas não apagado.

**Estimados e reais.** O custo por token é sempre uma estimativa. Na assinatura, é só um valor equivalente. Os custos reais são as cobranças que você registra; não são divididos entre projetos nem somados às estimativas. Moedas e formas de cobrança diferentes também não se somam.

**Cache e raciocínio.** O cache é calculado à parte da entrada, e o raciocínio já está na saída, como confirmado no [contrato](contrato-consumo.md#o-que-cada-provedor-informa) para Codex e Claude. Nos demais provedores, uma chamada com cache ou raciocínio fica sem custo, porque os campos podem se sobrepor.

**Dados ausentes.** Chamadas sem modelo, data, preço, entrada ou saída aparecem fora do cálculo, com o motivo. Se só o cache estiver sem preço ou medida, o valor é um mínimo.

**Eficiência.** Cada indicador mostra a própria base, e `null` significa sem base:

- **Tarefa concluída:** vale o estado de hoje, com as chamadas do período.
- **Taxa de sucesso:** concluídas sobre concluídas e com falha. Canceladas e interrompidas ficam à parte.
- **Retrabalho:** tarefas com mais de uma execução no período, o que inclui continuações pedidas.
- **Cache:** cache lido sobre entrada, cache lido e cache gravado, só em Codex e Claude.

**Orçamentos.** As barras usam os [orçamentos da 9.3](contrato-consumo.md#leituras-unificadas-e-orçamentos), sem mudar limites, decisões ou envios.

- **Projeção:** ritmo médio desde o início do período até o percentual de bloqueio, sempre como estimativa. Exige 5 chamadas medidas em 3 horas diferentes (diário) ou 3 dias diferentes (semanal e mensal).
- **Histórico:** primeira vez de cada alerta, bloqueio ou recusa por período, sem preencher o passado. No estágio `history`, aparece como prévia. Uma falha ao gravar o histórico não muda a decisão. A CLI consulta o orçamento em modo somente leitura, então as recusas dela não entram.
- **Alto consumo:** projeto com 40% ou mais dos tokens conhecidos dos projetos, com ao menos dois projetos e cinco chamadas com total.

**Gravação.** `POST /api/control-room/consumption/prices` recebe `{ "price": … }`, e `POST /api/control-room/consumption/charges` recebe `{ "charge": … }` ou `{ "remove": <id> }`. As tabelas `consumption_prices`, `consumption_charges` e `consumption_budget_events` são criadas na primeira gravação, sem mudar a versão do esquema.

### Sugestão de edição por seleção

No explorador do projeto ou da tarefa, selecione um trecho já salvo e descreva a edição. O Eleazar envia ao provedor somente o trecho e o pedido, além das instruções de formato. Selecione apenas texto que possa compartilhar. O caminho, o restante do arquivo, a revisão e a conversa da tarefa ficam de fora. A sugestão não altera o arquivo. Revise a substituição no rascunho e use **Salvar** para gravar.

`POST /api/control-room/projects/:id/edit-suggestion` e `POST /api/control-room/tasks/:id/edit-suggestion` recebem `{ directoryId, path, revision, selection, instruction, provider?, model? }`. A seleção aceita até 16.000 caracteres, o pedido até 2.000 e o identificador de modelo até 160. O servidor verifica o escopo do explorador, a possibilidade de editar o arquivo e a presença do trecho na revisão antes e depois da consulta. A comparação aceita seleções com LF em arquivos CRLF. Conflitos de revisão ou seleção retornam 409. A rota de tarefas continua indisponível para tarefas de Área; use a rota de projeto com `?areaId=`.

Com `provider` ausente, a sugestão herda a finalidade `editor`. Tanto o Automático quanto a escolha explícita exigem `supportsToolDenial: true` em `GET /api/control-room/providers/status`. A consulta usa uma pasta temporária vazia e uma sessão nova, com permissões negadas. O Eleazar não grava o pedido ou a resposta no histórico da tarefa. A API retorna `{ replacement, provider }`. A substituição aceita até 32.000 caracteres e uma string vazia representa remoção. Respostas sem esse campo são recusadas.

### Explorador de arquivos

`#/tasks/:id/files` abre o explorador da tarefa (botão **Explorar arquivos** na tarefa e no resultado da execução; cada arquivo afetado no resultado abre direto o seu diff). Ele mostra a pasta em que o agente trabalha: a worktree da tarefa ou, no modo **Direto na pasta**, a própria pasta do projeto. A aba **Alterações** lista o que mudou com contagem de linhas; **Todos os arquivos** navega a árvore completa sob demanda (uma pasta por vez, até 2.000 itens por pasta, sem `.git`). O arquivo abre em **Diff** (com números de linha antigos e novos) ou **Conteúdo**. Enquanto a tarefa roda, a lista e o arquivo aberto são relidos a cada 5 s.

A comparação é feita contra o commit em que a branch da tarefa começou (`task_worktrees.baseCommit`), então continua visível depois do commit pelo painel; no modo direto, contra o `HEAD`, o que inclui alterações que já existiam antes da tarefa; essas aparecem marcadas como "já alterado antes da tarefa", a partir do que a primeira execução registrou como preexistente. Arquivos novos não rastreados aparecem como **U**, e arquivos removidos continuam na árvore para que o diff possa ser aberto. Pastas sem Git são exploradas normalmente, sem diff. Leitura e edição são locais (Git, Gogs ou qualquer remoto: nada é consultado fora da máquina). **Editar arquivo** permite salvar texto UTF-8 existente de até 512 KB, preservando BOM e CRLF. O salvamento compara a revisão original e a identidade da pasta, substitui o arquivo atomicamente e é bloqueado enquanto um agente ocupa um diretório sobreposto. Arquivos binários, codificação diferente, quebras mistas, links e metadados Git ficam somente para leitura. Rascunhos não salvos são mantidos em memória ao navegar; em conflito, use **Copiar rascunho**. O conteúdo tem realce lexical por extensão e fallback para texto simples.

- `GET /tasks/:id/files/roots` devolve, por diretório do escopo, o caminho efetivo, o modo (`worktree` ou `direct`), a branch e a base.
- `GET /tasks/:id/files?directoryId=…&path=…` lista uma pasta, com a alteração de cada arquivo e quantos arquivos mudaram abaixo de cada subpasta.
- `GET /tasks/:id/changes?directoryId=…` devolve as alterações (`added`, `modified`, `deleted`, `renamed`, `untracked`) com linhas adicionadas e removidas.
- `GET /tasks/:id/files/search?directoryId=…&q=…` procura pelo nome ou trecho do caminho no projeto inteiro (arquivos do Git mais os não rastreados e não ignorados; em pastas sem Git, uma varredura que pula `node_modules`, `dist`, `build` e similares), com até 200 resultados, nomes que contêm o termo primeiro.
- `GET /tasks/:id/files/content?directoryId=…&path=…` devolve o texto (até 512 KB; binários não são enviados) e o diff unificado (até 400.000 caracteres).
- `POST /tasks/:id/files/content` e `POST /projects/:id/files/content` recebem `{ directoryId, path, content, revision }` e retornam o arquivo atualizado. A leitura fornece `revision` e `editUnavailable`; revisão antiga ou diretório ocupado retornam conflito (409). O salvamento exige JSON e as mesmas proteções de origem local da API.

O caminho é sempre relativo à pasta da tarefa, aceita `/` ou `\`, e é recusado se tiver `..`, for absoluto, apontar para `.git` ou, por link simbólico ou junção, sair da pasta. O Git roda sem shell, com `core.longpaths` no Windows e limite de 60 s por comando, e o estado é guardado por 2 s para que expandir várias pastas seguidas não repita o `git status` em repositórios grandes.

### Quadro de tarefas

Em `#/tasks`, o alternador **Quadro | Lista** (lembrado em `localStorage`, padrão Quadro) troca a tabela por um quadro de seis raias. Ninguém move cartões: `placeTask` (`apps/control-room/src/services/board.ts`) decide a raia a partir do snapshot.

- **Na fila**: tarefa `queued`.
- **Trabalhando**: `planning` ou `running`.
- **Precisa de você**: permissão ACP ou aprovação de escopo pendente, execução com falha, e commit, push ou pull request aguardando aprovação ou que falhou.
- **Pronta para revisar**: rodada concluída sem pull request, ou pull request fechado sem merge.
- **Em revisão**: pull request aberto em rascunho, com checks em execução ou com revisão pendente.
- **Pronto para merge**: pull request aprovado com os checks verdes; em repositórios sem revisão obrigatória, bastam os checks verdes.

Com pull request aberto, CI com falha, conflito de merge e alterações solicitadas levam o cartão para **Precisa de você**. Pull request mesclado vai para o Arquivo. Quando a tarefa tem pull requests em vários repositórios, vale o mais urgente. O merge continua manual: o cartão e o painel Publicação abrem o pull request no GitHub.

Tarefas canceladas ficam no **Arquivo**, recolhido abaixo do quadro. Cada cartão mostra o agente, o título, a branch da tarefa (ou a pasta, no modo direto), o fato que definiu a raia e há quanto tempo. A barra lateral lista os projetos com as tarefas ativas de cada um, marcadas com a cor da raia.

Os ícones em `apps/control-room/src/assets/icons` (marca do Eleazar e glifos dos agentes) são SVGs próprios; os glifos são genéricos e não reproduzem logotipos dos provedores.

### Chat principal

O Control Room tem dois espaços com históricos separados. **Code** reúne perguntas sobre projetos e propostas de tarefas. **Chat** usa uma sessão Claude ACP sem ferramentas, com prompt de sistema próprio e apenas modelos Haiku anunciados pela sessão. Se nenhum Haiku estiver disponível, o envio fica bloqueado. O modelo confirmado aparece nas respostas.

O seletor **Code / Chat** define o espaço de novas conversas. O atalho **N** respeita o último espaço aberto, e `#/chat?space=chat` abre um novo Chat. Links `#/chat/:id` abrem no espaço salvo. Conversas antigas e conversas abertas a partir de um projeto pertencem ao Code.

O cabeçalho salva a escolha do modelo e, no Code, o modo padrão. A tabela `conversation_space_settings` mantém essas preferências por espaço. A API oferece `GET /conversation-spaces/settings?space=chat` e `POST /conversation-spaces/:space/settings` com `{ model?, defaultMode? }`.

- **Propor tarefas** (padrão): recebe o pedido, a conversa recente e o catálogo de projetos, pastas e provedores habilitados numa sessão **sem ferramentas** (`tools: "deny"`). `parseCoordinatorReply` valida cada proposta. O campo avisa se algum projeto pode delegar sem perguntar; pedidos com imagens, referências ou memória selecionada sempre passam pela revisão manual. Propostas com arquivos, pastas ou memória ficam no projeto fixado.
- **Perguntar sobre o projeto**: sessão **somente leitura** (`tools: "read"`: Read, Glob e Grep; Edit, Write, Bash, web e MCP bloqueados; nenhuma permissão é concedida) nas pastas registradas do contexto. Não cria tarefas. Se o pedido exige alterações ou comandos, o card **Levar ao coordenador** reenvia explicitamente o pedido, seus anexos e suas referências revalidadas, mas não reutiliza automaticamente a memória do projeto.
- Cole um print com **Ctrl+V** ou escolha **+ → Anexar imagem**. A miniatura pode ser ampliada ou removida antes do envio. Aceita PNG, JPEG e WebP, até quatro imagens de 4 MiB cada e 12 MiB no total. Texto fica em rascunho por conversa na sessão do navegador; imagens só vão para a API no envio. O chat exige suporte a imagens anunciado na sessão ACP: não reenvia só texto se o provedor não puder receber o anexo. Um envio recusado mantém o rascunho; depois de uma falha do agente, a última mensagem com imagem pode ser recuperada para edição.
- Digite **@** ou use **+** para escolher arquivos, pastas, skills ou um agente. Arquivos/pastas exigem projeto fixado e não são incorporados nem ampliam o escopo. Na proposta, **Agente** aplica orientações e skills; **Provedor** identifica quem executa. Caminhos e itens do catálogo são revalidados antes da execução.
- **Executar** usa `createAndStart` após confirmar as pastas exibidas. Para enviar imagens à tarefa, selecione as imagens na proposta e escolha o provedor ACP destinatário; por padrão, nenhuma segue para a tarefa. Uma tarefa com imagens mantém esse provedor nas novas rodadas. **Ajustar** abre a Tarefa detalhada preenchida quando não há referências estruturadas ou imagens selecionadas; para ajustes que precisam manter esse contexto, peça uma nova proposta no chat.
- Cada card executado acompanha a tarefa (estado e fato do quadro, link para a tarefa) e mostra as permissões pendentes da rodada para responder ali mesmo.
- Persistência: tabelas `conversations`, `conversation_messages` (propostas e metadados), `conversation_events`, `conversation_images` e `task_input_images`. Os bytes ficam em pastas privadas ao lado do SQLite, não nos eventos; arquivos órfãos são limpos na inicialização. Mensagens antigas não precisam de novos campos. Durante a resposta, `GET /conversations/:id` traz o texto já recebido até `lastEventId`, então reabrir a conversa não perde nem repete trechos. Esse texto parcial é gravado cerca de uma vez por segundo. Respostas interrompidas ao fechar o host ficam como falha, com o texto recebido; após uma queda, são marcadas no próximo início.
- Rotas de conversa via loopback. `GET /conversations?space=chat` filtra pelo espaço e `POST /conversations` aceita `{ space }`. `GET /conversations/:id` retorna mensagens e `lastEventId`. `POST /conversations/:id/messages` aceita `{ text, mode }`, com `general` no Chat e `chat` ou `coordinator` no Code. `GET /conversations/:id/events` entrega SSE com retomada por `Last-Event-ID`. As ações existentes continuam em `POST .../cancel`, `.../delete`, `.../messages/:messageId/redirect` e `.../proposals/:proposalId/execute|dismiss|link`.

### Início e navegação

**Início** (`#/overview`) mostra tarefas em execução, decisões pendentes, tarefas concluídas no dia, provedores prontos, atividade recente e o consumo disponível. **Configurações → Interface → Ao abrir o Control Room** oferece **Nova conversa** (padrão), **Início** e **Última conversa**. Links diretos abrem a tela indicada mesmo com uma preferência salva. Se a última conversa foi excluída, a abertura volta para uma nova conversa.

No desktop, arraste a divisória da navegação, da lista **Conversas** ou do painel **Contexto** da tarefa para ajustar a largura. Pelo teclado, foque a divisória com Tab e use as setas, Home ou End. O navegador salva larguras e preferências dos painéis. Em telas compactas, abra a lista e o contexto pelos respectivos botões. **Precisa de você** fica abaixo de **Nova conversa**, com a contagem. O formulário completo fica em **Tarefa detalhada** (`#/tasks/new`).

Em um workspace novo, **Configurações → Interface → Personalizar interface** oferece os modos **Guiada** ou **Técnica**. No modo guiado, os primeiros passos mostram pasta, agente e a diferença entre revisar alterações e publicar. A preferência fica no navegador.

### Diagnóstico e reinício local

Em **Configurações → Sistema → Diagnóstico**, consulte a versão do protocolo usada pelo painel e pela API, a versão do Node e os bloqueios para manutenção. Uma API anterior pode responder `404` à consulta. O painel preserva as leituras disponíveis e bloqueia mutações até confirmar uma API compatível. **Consultar novamente** atualiza esse diagnóstico.

O botão **Reiniciar servidor local** fica disponível ao iniciar a API com `npm run control-room`. Ele pede confirmação e o servidor verifica novamente se há tarefas, respostas de chat, terminais, operações de login ou requisições em andamento. Com o servidor ocioso, a API encerra o HTTP e o SQLite e o launcher inicia apenas a API novamente. O Vite permanece em execução. Em um host que não oferece esse recurso, aguarde o término das atividades e reinicie pelo terminal.

O endpoint `GET /api/control-room/host/status` é independente da sessão do navegador. Ele responde com `protocolVersion`, `instanceId`, `nodeVersion`, `capabilities`, `busy` e `automaticBackupHours`. Mutações do painel enviam `X-Eleazar-Protocol` e `X-Eleazar-Instance`. Uma instância diferente exige nova consulta. Use a versão do protocolo para mudanças incompatíveis e anuncie funcionalidades opcionais em `capabilities`.

### Metas

A API local cadastra metas com critérios, limites e histórico, e planeja, revisa e aprova as etapas, sem tela e sem execução. Veja as [rotas, os limites e o ensaio da migração](metas.md).

### Erros da API local

Toda falha responde `{ "error": "..." }` com o motivo em português.

- `409`: o pedido conflita com um registro ou com uma operação em andamento. Cadastrar uma pasta principal que já pertence a outro projeto informa o nome desse projeto. Outra restrição do SQLite também responde `409`, sem expor o SQL.
- `413`: o corpo passou do limite da rota, informado na mensagem. O limite padrão é 1 MB. O servidor descarta o excedente sem guardá-lo e mantém a conexão para que o cliente receba a resposta.

### Dados e armazenamento

Use **Configurações → Sistema → Dados e backup → Criar backup local** quando o servidor estiver ocioso. A cópia fica em `.eleazar/backups` por padrão. Para automatizar a cópia enquanto o Control Room está aberto, defina `ELEAZAR_CONTROL_ROOM_BACKUP_HOURS` antes de iniciar o Eleazar. Use de `1` a `168` horas, ou `0` para desativar. Se o horário coincidir com tarefas, sessões ou outras operações ativas, a cópia é adiada: o servidor verifica a cada 15 segundos e copia quando ficar ocioso. O próximo intervalo conta a partir do fim da cópia, então cópias atrasadas não se acumulam. Uma falha é registrada no terminal e a próxima tentativa ocorre no intervalo seguinte. Fechar o Eleazar descarta a cópia pendente. Cada cópia permanece disponível para o operador gerenciar.

A cópia usa a API de backup do SQLite e inclui os anexos referenciados pelo banco. Ela preserva projetos cadastrados, histórico, conversas, agentes, skills, preferências e memórias. O formato tem um manifesto versionado com checksum do banco, verificação de integridade do SQLite e validação individual dos anexos. Guarde a pasta em local privado. Conversas, prompts e arquivos anexados podem conter dados sensíveis digitados pelo operador.

Para criar, verificar e restaurar por terminal, rode na instalação do Eleazar:

```powershell
npm run data -- backup
npm run data -- verify "C:\backups\backup-2026-12-14-..."
npm run data -- restore "C:\backups\backup-2026-12-14-..." "C:\Recuperacao\Eleazar"
```

O comando de backup por terminal pode ser usado com a API fechada. A restauração é offline e exige que a pasta de destino ainda não exista. O comando cria apenas a nova cópia em `<pasta-nova>/.eleazar`. Acrescente `--json` a qualquer comando para obter saída estruturada.

A cópia tem como escopo apenas o banco e os anexos. Arquivos de autenticação dos provedores, variáveis de ambiente, credenciais Git, repositórios e conteúdos de worktrees ficam fora. Caminhos absolutos de projetos e worktrees são preservados como referências do histórico. Se a recuperação ocorrer em outra máquina, confira os diretórios antes de usar uma tarefa e ajuste ou recadastre os projetos conforme necessário.

Para inspecionar os dados recuperados no Control Room, encerre a instância original e aponte uma nova execução para a pasta `.eleazar` restaurada:

```powershell
$env:ELEAZAR_CONTROL_ROOM_DATA_DIR = "C:\Recuperacao\Eleazar\.eleazar"
npm run control-room
```

`ELEAZAR_CONTROL_ROOM_DATA_DIR` seleciona dados, backups e worktrees novas do host do Control Room e é respeitada pelo comando `data backup`. O CLI principal também a usa, mas só para gravar o [consumo](contrato-consumo.md#pasta-de-dados-da-cli). No restante, o CLI principal, a configuração de provedores da instalação e o MCP continuam usando suas próprias raízes. Remova a variável ao voltar para o banco habitual.

**Versão do banco.** O esquema tem um número de versão no próprio arquivo (`PRAGMA user_version`). Ao abrir, o host aplica as migrações que faltam em uma única transação: se uma falhar, tudo é desfeito e a API não inicia. Um banco sem número é tratado como legado e migrado uma vez. Um banco de versão mais nova é recusado antes de qualquer alteração, com uma mensagem que pede a atualização do Eleazar. Essa recusa existe a partir desta versão: um Eleazar anterior não confere o número e abre o banco novo. Faça um backup antes de atualizar e não volte a usar uma versão anterior com os mesmos dados. Novas migrações entram em `src/persistence/control-room-migrations.ts`; as já publicadas não mudam.

### Navegação da tarefa e "Precisa de você"

- A rota `#/tasks/:id` abre **Resultado** para tarefas concluídas e **Conversa** para as demais. A aba **Conversa** também tem rota explícita (`#/tasks/:id/conversation`), assim como **Arquivos** (`#/tasks/:id/files`) e **Entregar** (`#/tasks/:id/publish`, commit, push e pull request). Em **Resultado**, as alterações abrem no explorador existente, os detalhes técnicos ficam em **Contexto** e **Preparar entrega** leva à revisão. O painel distingue trabalho concluído de envio e não verifica se o projeto está no ar.
- Cada estado tem uma ação principal: na fila, **Executar**; parou com erro, **Tentar de novo** (retoma com o mesmo agente via `POST /tasks/:id/resume` quando a rodada chegou a um; senão volta à fila e executa no Automático); pronta para conferir, **Revisar alterações** se houver diff. **Pedir ajuste** leva ao campo de nova mensagem na conversa da tarefa. As opções de reenfileirar sem executar, criar tarefa relacionada e comparar provedores continuam na conversa.
- Política de edição, pastas da tarefa, retomada da conversa anterior e versão do agente ficam em **Opções avançadas**, fechado, no diálogo Executar e no campo de nova mensagem.
- `#/inbox` reúne tudo o que espera o operador em todos os projetos (permissão do agente, entrega, pastas, erro, pull request), a partir dos mesmos fatos da raia **Precisa de você**. Permissões e pastas são decididas ali mesmo; o link de uma permissão abre a tarefa.
- Vocabulário da interface (`apps/control-room/src/services/labels.ts`): estados Na fila, Preparando, Trabalhando, Aguardando aprovação, Pronta para revisar, Parou com erro, Cancelada; "rodada" é cada vez que um agente trabalha numa tarefa (execução/turno na API); "Provedores" são os CLIs que executam o pedido e "Agentes" reúnem função, instruções e skills; "Cópia separada" é a worktree por tarefa e "Na própria pasta" o modo direto; aprovação de edições **Automático** (`scope`) ou **Uma a uma** (`review`). Contratos, rotas e campos da API não mudaram.
- Atalhos (`?` lista todos): `N` nova conversa, `/` ou `Ctrl K` busca, `G` + `C/I/T/P/E/S/V` para as telas (chat, Precisa de você, tarefas, projetos, histórico, configurações, provedores), `1`/`2`/`3` para as abas da tarefa. Teclas simples não agem dentro de campos de texto.
- Notificações do navegador são opcionais (botão na barra lateral ou na paleta). Com a aba em segundo plano, avisam quando algo novo passa a precisar do operador ou quando um turno termina.

### Comparação entre provedores

- `POST /comparisons` recebe os campos de `POST /tasks` mais `providers` (dois ou três ids) e responde `202` com `{ comparisonId, tasks, errors }`. Cria uma tarefa por agente com o mesmo `comparisonId`, cada uma na própria branch e worktree, e inicia uma depois da outra. Exige repositório Git com worktree por tarefa e um único diretório; uma tentativa que não começa fica na fila e aparece em `errors`.
- `GET /comparisons/:id` lista as tentativas; `POST /comparisons/:id/choose` recebe `{ "taskId": "..." }` e cancela as outras tentativas já encerradas, mantendo as branches. Por isso uma tarefa `completed` pode passar a `cancelled`.
- A tela `#/comparisons/:id` mostra o resumo de cada agente, a tabela de arquivos alterados por tentativa e, para o arquivo escolhido, os diffs lado a lado.

### Cota e Automático

- `POST /providers/:id/settings` também aceita `dailyTokenBudget` (inteiro positivo ou `null`), salvo em `provider_settings.daily_token_budget`.
- `usage.quota` em `GET /providers/status` traz `{ usedPercent, source, dailyTokenBudget, todayTokens, state }`: o limite da conta quando o provedor o informa (Codex), ou os tokens das execuções encerradas hoje contra o orçamento, valendo o mais apertado. Com as [leituras unificadas](contrato-consumo.md#leituras-unificadas-e-orçamentos) ativas, `usage` também traz `local` e `credits` e, no estágio `budget`, `budgets`; o orçamento passa a incluir o chat e a bloquear qualquer novo envio no percentual configurado, 90% por padrão.
- Só o Codex informa a conta. Vale a janela geral mais apertada, principal ou secundária; limites de um modelo específico não bloqueiam os outros. Antes de escolher, o host relê a conta, no máximo uma vez por minuto e sem prompt, se a leitura tiver 10 minutos, estiver esgotada ou passar da renovação.
- Uma cota esgotada continua esgotada até a hora de renovar. Depois disso, o Automático só volta ao provedor quando uma nova leitura confirma o saldo; a escolha explícita pode tentar. Créditos extras nunca entram na conta.
- Sem nenhum provedor apto por causa de cota ou orçamento, o Automático fica suspenso: a resposta explica cada bloqueio, nada é enviado e a tarefa permanece na fila, sem retomada automática. Uma automação nessa situação é ignorada (`skipped`) e não conta como falha.
- O roteador consulta o sinal guardado: a partir de 80% o provedor perde 40 pontos e, com 100%, o Automático deixa de escolhê-lo. A escolha explícita também é bloqueada com a cota esgotada: o pedido é recusado com o motivo, sem trocar de provedor. A cota é conferida de novo ao sair da fila e antes de chamar o agente; se tiver acabado, a execução falha com a mesma mensagem, ou passa a outro provedor quando a escolha foi do [Automático](#inteligência-de-roteamento). Aguarde a renovação ou revise o orçamento diário. Entre 80% e 99%, a escolha explícita continua valendo.

### Reservas de consumo

Em **Orquestração → Orçamentos**, confira as chamadas em andamento e os tokens estimados em cada limite. Se faltar histórico, o painel indica quando novos envios simultâneos precisam aguardar. A aprovação de um plano confere o custo previsto em tokens, incluindo revisões e consolidação. Cada turno volta a conferir o saldo disponível. Uma automação sem margem registra o motivo no histórico. Veja [como funcionam as reservas](contrato-consumo.md#reservas-por-turno).

### Inteligência de roteamento

Em **Orquestração → Inteligência de roteamento**, veja quem o Automático escolheria agora, por quê, e as escolhas já feitas. A decisão é local: usa o SQLite e nunca envia prompts. Se for preciso confirmar os modelos anunciados, o host abre uma sessão sem prompt.

Quando vale:

- Só em tarefas sem provedor definido. Escolha explícita, agente, padrão por finalidade, imagens, continuação e retomada têm prioridade, e as políticas, permissões e limites continuam iguais.
- Cada participante é um provedor ACP com um modelo. Ele precisa estar apto no Automático e o modelo precisa ser anunciado. Fora de Áreas, um modelo padrão salvo em Provedores é o único participante daquele provedor.
- São comparadas execuções do mesmo projeto, da mesma Área (ou de nenhuma) e da mesma finalidade, dentro do período. Ficam fora as interrompidas, as canceladas, as escritas de coordenações e as que não registraram provedor ou modelo.
- São necessários ao menos dois participantes com a amostra mínima. Sem isso, vale a afinidade de sempre, e o motivo fica registrado.

Como a nota é calculada, de 0 a 100:

| Critério | Peso inicial | Medida |
|---|---|---|
| Sucesso | 25 | Execuções concluídas sobre concluídas e falhas |
| Qualidade | 15 | Suas avaliações: excelente 100%, boa 75%, regular 50%, ruim 25%, retrabalho 0% |
| Consumo | 10 | Mediana dos tokens informados nas concluídas; o menor recebe a maior nota |
| Duração | 10 | Mediana das concluídas, sem as que pediram permissão a você |
| Disponibilidade | 10 | O menor entre a folga da cota e as vagas livres do provedor. Com cota desconhecida ao lado de uma conhecida, vale a metade das vagas livres |
| Custo | 10 | Mediana das concluídas, pelos [preços informados](#custos-eficiência-e-previsões); o menor recebe a maior nota |
| Renovação da cota | 5 | Tempo até renovar, ponderado pelo uso da cota; 7 dias ou mais é o pior caso |
| Afinidade | 5 | A que o provedor declara para a finalidade, de 0 a 100 |
| Retrabalho | 10 | Execuções repetidas depois na mesma tarefa, inclusive continuações, ou avaliadas como retrabalho |

- Só entram custos completos. Moedas e formas de cobrança diferentes não são convertidas: nesse caso, o critério sai da conta.
- Sucesso, qualidade e retrabalho são puxados para o meio quando a amostra é pequena. Um participante sem dado em um critério recebe 50 pontos nele; se ninguém tiver o dado, o critério sai e os outros assumem o peso.
- Os orçamentos que valem para a tarefa são projetados com o que já foi gasto, as execuções em andamento ou na fila e a próxima; conta o mais apertado. A partir de 80% de cota, a nota perde 40 pontos.
- Se as execuções em andamento ou na fila do provedor já devem levar um orçamento ao bloqueio, o Automático passa ao próximo provedor apto, inclusive quando a escolha é por afinidade. A projeção exige histórico de tokens e, sozinha, não suspende o único provedor restante. Na estratégia Manual ela não desvia a escolha.
- Empates seguem afinidade, tamanho da amostra, provedor e modelo, nesta ordem.
- **Equilibrada** usa os pesos base. **Econômica** triplica consumo e custo, **Velocidade** triplica duração, **Qualidade máxima** multiplica sucesso por 1,5 e qualidade e retrabalho por 2, e **Preservação de cotas** quadruplica disponibilidade e renovação. **Personalizada** usa só os seus pesos. **Manual** mantém a comparação na tela, mas o Automático volta a usar só a afinidade.

Vale a primeira configuração encontrada, sempre por inteiro: finalidade no projeto, projeto, finalidade global, global e valores iniciais. As salvas antes da versão 2 do algoritmo mantêm a estratégia e os pesos, com peso zero nos critérios novos; quem nunca salvou passa a usar os novos valores iniciais. Avalie uma execução na página da rodada ou no histórico de escolhas. Cada escolha guarda a versão do algoritmo, a configuração, os pesos, os indicadores e as execuções usadas; mudanças posteriores não a alteram. Decisões anteriores a esta versão não têm esse registro e não aparecem no histórico.

**Estimativa antes de executar:** a comparação atual mostra o provedor e o modelo recomendados, uma alternativa, os motivos, as cotas e faixas de tokens e duração, do percentil 10 ao 90. Só entram execuções concluídas do mesmo escopo, provedor e modelo. É preciso a amostra mínima configurada, nunca menos de 3; sem ela, ou sem saber o modelo padrão do provedor, a faixa fica indisponível. A confiança é alta com 20 ou mais execuções e faixa de até 1× a mediana, média com 8 ou mais e até 2×, e baixa nos outros casos.

**Simulador:** com um projeto selecionado, **Abrir simulador** compara a situação atual com uma tarefa hipotética.

- Você pode mudar estratégia, pesos, amostra, período e, por provedor, indisponibilidade, cota usada, renovação e execuções em andamento. A descrição da tarefa só serve para reconhecer a finalidade.
- O resultado traz a escolha, a posição e a nota antes e depois, os critérios que mais mudaram, os motivos e o ranking completo, calculados pelo mesmo roteador e pelo mesmo motor sobre o histórico real.
- Nada é salvo ou enviado, e nenhum provedor é consultado, nem para reler cota. Por isso, os dois lados presumem login confirmado e modelos anunciados, e podem diferir da comparação atual.
- A cota digitada substitui a da conta, mas não libera um orçamento local. Uma cota em 100% continua bloqueada mesmo com renovação próxima.
- API: `POST /routing/simulation?projectId=&areaId=&kind=` com `{ prompt, settings, providers }`. É `POST` só por causa do corpo. Um provedor repetido é recusado.

**Benchmark e validação visual do simulador:** usam banco e perfis temporários, dados sintéticos e adaptadores falsos.

```powershell
npm run benchmark:routing -- --executions 1000,10000 --iterations 10
npm run validate:routing-ui
```

- O benchmark mede três hipóteses e falha se o resultado variar, divergir do ranking do painel ou das amostras em SQL, gravar no banco ou consultar um provedor. Não há limite de tempo que reprove.
- A validação reutiliza a da [Central de Consumo](#benchmark-e-validação-visual), com as mesmas opções, temas e larguras. Ela preenche o simulador pelos campos reais e confere escolha, comparativo, motivos, layout e contraste. As capturas ficam em `docs/telas/auditoria/roteamento-<data>`.

**Troca automática de provedor:** quando ninguém escolheu o provedor, uma falha antes do envio passa a tarefa ao próximo, com o mesmo roteador e a mesma comparação.

- Acontece em três momentos: antes de reservar a tarefa, na fila e já reservada, antes de enviar o pedido. Os motivos são cota ou orçamento, modelo não anunciado, falta de login, provedor indisponível ou configuração que ele não aceita. A cada troca, o host relê cota, orçamento, saúde, login, vagas, permissões e, em automações, a admissão.
- Só há troca com prova de que o pedido não saiu e de que o processo do agente terminou (`notStarted`). Resposta parcial, consumo informado, conexão perdida depois do envio ou qualquer erro sem essa prova encerra a execução, sem repetir.
- Nunca troca escolha explícita, agente com provedor, padrão por finalidade, imagens, sessão retomada, comparação ou coordenação. Um orçamento global, do projeto ou da automação também não é contornado, nem uma mudança de política durante a preparação.
- Tarefa, reserva, pastas, worktree, pedido e política continuam os mesmos, na mesma execução. Cada provedor tem uma chance por execução. Na fila, a tarefa mantém o lugar; já reservada, só vai para um provedor com vaga livre.
- Cada passo fica em `fallbacks`, na escolha, e no evento `provider_fallback`, na execução: momento, origem, destino, motivo e descartados. Se ninguém assumir, `to` é `null` e a execução falha com os motivos. Antes da reserva, sem alternativa, a tarefa só volta à fila com o erro. A duração de uma execução com troca não entra na comparação.

**Por que este agente?** aparece na comparação atual e em cada escolha do histórico, com pesos, nota por critério, provedores considerados (cota, vagas e motivo do descarte) e trocas automáticas. A página da rodada também mostra as trocas. Escolhas antigas não têm `candidates` nem `fallbacks`.

Limites: combinações sem amostra não são testadas automaticamente; para incluí-las, execute-as por escolha explícita. Provedores podem contar tokens de formas diferentes. Excluir uma tarefa remove as execuções, avaliações e escolhas dela.

Rotas em `/api/control-room`:

- `GET /routing/settings?projectId=&kind=` devolve `{ global, project, effective, source }` e, com `kind`, também `purpose`. `POST` com `{ "settings": { strategy, weights, minSamples, periodDays } }` substitui o escopo; `null` remove. Os cinco pesos da versão 1 continuam aceitos.
- `GET /routing/ranking?projectId=&kind=` aceita `areaId` e devolve a comparação atual e `estimate` (`{ suspended, recommended, alternative, quotas }`), sem iniciar, registrar nem enviar prompts. `estimate` não é guardado nas escolhas.
- `GET /routing/decisions` aceita `projectId`, `areaId`, `kind` e `limit` (1 a 200, padrão 20). Em `record`, `selected` é o provedor da reserva e o último `to` de `fallbacks` é quem executou.
- `POST /executions/:id/feedback` recebe `{ "rating": "excellent" | "good" | "regular" | "poor" | "rework" | null }`. A execução precisa ter começado e terminado.

### Tela do projeto e terminal

- `#/projects/:id` mostra as pastas do projeto e as tarefas dele; `#/projects/:id/files` abre o explorador com leitura e edição sobre as pastas do próprio projeto (rotas `GET /projects/:id/files/roots`, `/files`, `/changes`, `/files/search` e `/files/content`, comparando com o HEAD); `#/projects/:id/terminal` abre o terminal.
- `POST /projects/:id/terminals` recebe `{ "directoryId": "..." }` e inicia um bash na pasta (Git for Windows no Windows, nunca o lançador do WSL; `ELEAZAR_BASH` define outro caminho). `GET /projects/:id/terminals` lista os abertos, `POST /terminals/:id/input` recebe `{ "command": "..." }` (uma linha, até 10.000 caracteres), `POST /terminals/:id/close` encerra a árvore de processos e `GET /terminals/:id/events` transmite `input`, `stdout`, `stderr`, `done` (código de saída e diretório atual) e `exit` por SSE, com replay por `Last-Event-ID`.
- O comando é escrito na entrada do bash como o operador digitou, nunca montado dentro de outra linha de comando. Não há pseudo terminal: programas que pedem interação pelo teclado não funcionam, e o diretório é mantido entre comandos. Nada é gravado no banco; no máximo seis terminais ficam abertos e todos terminam com o host.

### Memória do projeto

- Em **Projetos → Memória** (`#/projects/:id/brief`), registre objetivo, decisões confirmadas e próximos passos. Vincule tarefas do próprio projeto como fontes para consulta. O SQLite salva as notas e a revisão localmente, independentemente de sessões ou provedores. Abrir uma memória não a modifica; salvar contra uma versão desatualizada retorna conflito, evitando sobrescrever a edição de outra janela.
- No **Chat** do projeto, **Revisar memória do projeto** mostra o texto salvo. Marque **Usar nesta mensagem** para incluir essa versão no pedido atual. O envio não inclui o conteúdo das tarefas vinculadas, e uma memória alterada após a revisão volta a pedir confirmação. Se o pedido gerar propostas, elas ficam no projeto e esperam revisão, mesmo que o projeto normalmente delegue sem perguntar. Por padrão, o chat funciona sem anexar a memória.
- `GET /projects/:id/brief` retorna a revisão salva (ou `null`). `POST /projects/:id/brief` recebe `{ objective, decisions, nextSteps, sourceTaskIds, expectedRevision }`; para a primeira gravação, use `expectedRevision: null`.
- A mesma tela revisa as [memórias sugeridas pelas coordenações](coordenacao-de-modelos.md#memória-revisável), guardadas à parte em `project_memories` e `project_memory_versions`. `GET /projects/:id/memories` lista todas; `?usable=true[&areaId=]` lista só as aprovadas daquele escopo; `GET /projects/:id/memories/:memoryId` traz as versões. `POST /projects/:id/memories/:memoryId` recebe `{ expectedVersion, kind, text, areaId, status }` e só aceita a interface local direta. `POST /conversations/:id/coordinations/:coordinationId/memories` com `{ runId }` registra as sugestões.

### Skills e agentes

- **Impacto:** em **Configurações > Skills**, cada skill mostra quantos agentes a usam. Ao abri-la, a tela lista esses agentes, com links, e as tarefas em aberto que a escolheram diretamente. Voltar do agente reabre a skill.
- **Filtros:** a busca aceita nome, descrição, origem ou nome do agente. **Filtrar por uso** separa as usadas por agentes das sem agentes. Se os vínculos não puderem ser lidos, a tela mostra **Uso não verificado**.
- **Avisos:** o impacto aparece antes de salvar, na confirmação da exclusão e na importação com **Substituir pelos importados**. A mudança vale para as novas rodadas e não apaga o histórico.
- **Cancelamento:** cancelar a exclusão mantém o editor e o rascunho. Trocar de skill ou agente, sair pelo menu, por atalho ou por **Voltar**, e fechar a janela com mudanças não salvas pedem confirmação. O rascunho fica só na memória. Se uma importação trocar o item aberto, o editor avisa antes que você salve por cima.
- **Importação:** a prévia compara, linha a linha, o item atual com o importado. A escolha geral vale para todos os conflitos, e cada um aceita **Ignorar**, **Substituir** ou **Duplicar**. O resumo mostra os efeitos antes de confirmar.
  - **Vínculos:** o agente importado usa a skill correspondente dos arquivos. Se ela for duplicada, usa a cópia. Um agente igual ou ignorado mantém os vínculos atuais.
  - **Prévia obsoleta:** se os arquivos ou o catálogo mudarem, a API responde 409 e nada é gravado. **Atualizar prévia** refaz a comparação e descarta as decisões.
  - **Tudo ou nada:** a gravação usa uma única transação. Dois itens dos arquivos não podem substituir o mesmo item atual.
  - **Segredos:** trechos que parecem segredos são omitidos da comparação. A detecção é heurística, e a importação grava o texto original.
- **Desfazer última importação:** a prévia mostra o que seria restaurado e removido. Nada muda antes da confirmação, e a gravação é tudo ou nada.
  - **Prazo:** só a última importação com efeito, por 30 minutos. Os originais ficam apenas na memória do host e somem ao reiniciar, ao desfazer ou no fim do prazo.
  - **Bloqueios:** qualquer mudança posterior no catálogo, mesmo em outro item; tarefa criada depois ou em andamento que use um item afetado, inclusive por um agente ligado a ele; e mensagem ou proposta nova do chat que o cite. Uma tarefa parada que já usava o item não bloqueia.
  - **Rascunho:** mudanças não salvas em um item que seria removido impedem a confirmação.
  - **API:** `GET /catalog/import/undo` devolve `{ available: false }` ou a prévia, com `revision`, `expiresAt` e `blocked`. `POST /catalog/import/undo` exige `{ revision }` e responde 409 se houver bloqueio, outra importação ou prazo vencido.
- **Endereços:** `#/skills/<id>` e `#/agents/<id>` abrem o item. Nada disso exige migração.
- **Validação visual:** `npm run validate:catalog-ui -- --json` usa um catálogo sintético em banco temporário, no Edge e no Electron local, em claro e escuro, com 1440 e 390 px. O servidor só aceita leitura e a prévia da importação; a confirmação é respondida dentro da página, como prévia obsoleta, e não chega ao servidor. As capturas ficam em `docs/telas/auditoria/catalogo-<data>`.
- `GET /skills`, `POST /skills` (`{ name, description?, content }`), `POST /skills/:id/update` e `POST /skills/:id/delete` mantem o catalogo de skills (formato SKILL.md) na tabela `skills`.
- `GET /catalog/export` devolve um .zip com `eleazar.json`, `skills/<nome>/SKILL.md` (cabecalho `name`, `description`, `origin`) e `agents/<nome>.json` (`name`, `role`, `instructions`, `skills` por nome, `provider`, `model`). `POST /catalog/import/preview` recebe `{ files: [{ path, text }] }` (pasta ou arquivos) ou `{ zipBase64 }` e diz o que seria novo, igual ou conflito; `POST /catalog/import` aplica com `conflicts`: `skip` (mantem os atuais), `replace` ou `duplicate` (o importado ganha "(importada)"). A previa tambem devolve `revision` e, por item, `id`, `changes` e `duplicateName`; a importacao aceita `revision` e `decisions` (`{ [id]: skip | replace | duplicate }`), e `decisions` exige `revision`. Sem os dois campos, vale o formato anterior, sem a verificacao de previa obsoleta. Qualquer `SKILL.md` conta como skill, entao uma pasta de skills do Claude ou do Codex entra como esta; o resto e ignorado e nada e executado. Limite de 40 MB por requisicao.
- O comando `eleazar skills import` ainda copia `~/.claude/skills` e `~/.codex/skills` direto pelo terminal; skills excluidas no Eleazar nao voltam (tabela `skill_import_exclusions`).
- `GET /agents`, `POST /agents` (`{ name, role?, instructions?, skillIds?, provider?, model? }`), `POST /agents/:id/update` e `POST /agents/:id/delete` mantem os agentes na tabela `agent_profiles`.
- `POST /tasks` e `POST /comparisons` aceitam `agentProfileId` e `skillIds`. Ao executar, as instruções, a função e as skills do agente vao no prompt, antes do pedido, para qualquer provedor; sem provedor escolhido pelo operador, vale o provedor (e o modelo) preferido do agente. Uma sessao ACP retomada nao recebe o bloco de novo.

### Retomada e modelos

- `POST /tasks/:id/resume` recebe `{}` e continua uma tarefa `failed` (inclusive a interrompida por reinício do host) com o mesmo provedor. Com `capabilities.loadSession`, a sessão ACP anterior é recarregada e a mensagem é curta; sem ela, a mensagem leva o pedido original e o que foi gravado do turno perdido: a mensagem que o iniciou, o plano, as últimas ferramentas e as últimas falas do agente.
- `GET /templates`, `POST /templates` (`{ name, prompt, title?, kind?, priority?, projectId? }`) e `POST /templates/:id/delete` mantêm os modelos de tarefa em `task_templates`. No editor, "Começar de um modelo" preenche os campos e "Salvar como modelo" guarda o pedido atual.

### Publicação direta

- A aba Publicação também atende tarefas concluídas no modo Direto na pasta. `GET /tasks/:id/direct-publishing` retorna apenas a pasta principal da tarefa (`targetDirectoryId`, ou o principal cadastrado para legados), caminho, branch atual, push URL do origin sem credenciais e arquivos alterados. O servidor resolve a raiz; não há seletor de pasta e outros checkouts de projetos compostos não são publicados implicitamente. Nenhum arquivo é selecionado inicialmente. O assistente manual usa o mesmo `formatCommitMessage`; a sugestão por modelo continua restrita ao fluxo em worktree.
- `POST /tasks/:id/actions` recebe `expectedBranch` e `files` para commit direto, sem exigir `directoryId`; um ID alternativo é recusado. A revisão grava root real, HEAD, árvore dos arquivos escolhidos e identidade do remoto; a decisão recusa alterações nesse estado. Caminhos são literais e separados por NUL, incluindo arquivos novos e excluídos. `git commit --only` preserva staged alheio e mantém hooks/assinatura; se hooks alterarem pai ou árvore, o resultado registra que o commit foi criado mas divergiu, sem habilitar push.
- Aprovações pendentes/ativas bloqueiam novos despachos diretos em pastas sobrepostas (inclusive aliases), e tarefas em execução bloqueiam publicação. Rejeitar libera a pasta. Processos externos ao Eleazar não participam desse bloqueio: confira o resultado se editar o checkout durante a operação.
- O layout da aba **Entregar** é o mesmo na própria pasta e na cópia separada; as diferenças aparecem como aviso. Push direto: somente o hash do commit direto concluído, com HEAD inalterado e remoto origin com um único push URL. A branch remota deve existir no pai desse commit; um lease desse ref impede mudanças remotas entre verificação e envio. Branch ausente ou commits anteriores não enviados exigem publicação manual. Não há PR direto.
- No desenvolvimento, o Vite atualiza a interface por HMR; o host `tsx` da API não reinicia automaticamente para preservar tarefas e terminais. Se a rota nova retornar 404, o painel informa que a API está desatualizada e oferece **Tentar novamente**. Quando não houver tarefas, publicações ou terminais ativos, encerre o launcher e execute novamente `npm run control-room`; depois use o botão para consultar a raiz. Não é necessário cadastrar ou escolher outra pasta.

## Limite de rede

A API escuta exclusivamente em `127.0.0.1`. Ela exige conexão e Host loopback. Quando o navegador envia `Origin`, a API aceita a origem do próprio endpoint ou a interface em `http://127.0.0.1:5173` e `http://localhost:5173`. A prévia do Vite usa os mesmos hosts na porta `4173`. Clientes locais podem fazer requisições sem `Origin`. Mutações exigem `Content-Type: application/json`.

## Verificacao

```powershell
npm run check
npm run check --prefix apps/control-room
```

O CI repete essas verificações e, em outro job no Windows, empacota o aplicativo desktop e roda o `smoke`.

### Benchmark das leituras

`npm run benchmark:control-room` mede as leituras do banco com dados sintéticos (1.000 tarefas e 5.000 execuções) em uma pasta temporária. Ele não abre o banco do operador nem chama provedores. Para comparar com outra versão sem trocar o checkout, extraia o código dela em uma pasta nova. No PowerShell, na raiz do repositório:

```powershell
$repo = (Get-Location).Path
$bench = Join-Path $env:TEMP ("eleazar-bench-" + [guid]::NewGuid())
New-Item -ItemType Directory $bench | Out-Null
git archive --format=zip -o "$bench\antes.zip" 4712e4c
Expand-Archive "$bench\antes.zip" "$bench\antes"
New-Item -ItemType Junction -Path "$bench\antes\node_modules" -Target "$repo\node_modules" | Out-Null

npm run benchmark:control-room -- --source "$bench\antes" --output "$bench\antes.json"
npm run benchmark:control-room -- --output "$bench\depois.json"
npm run benchmark:control-room -- --compare "$bench\antes.json" "$bench\depois.json" --max-p95-ms 250

# Remova primeiro o atalho: apagar a pasta com ele poderia alcançar o node_modules do repositório.
(Get-Item "$bench\antes\node_modules").Delete()
Remove-Item $bench -Recurse
```

O atalho serve quando as duas versões têm as mesmas dependências; se o `package-lock.json` mudou, rode `npm ci` na pasta extraída. A comparação mostra o número de consultas SQL, a latência (p50 e p95), a memória e o tamanho da resposta. Ela termina com código 1 se o número de consultas depender da quantidade de registros, se o snapshot não fizer menos consultas que antes ou se o p95 passar do limite. Os 250 ms são uma meta inicial, não um requisito medido: ajuste com `--max-p95-ms`.

Resultado medido de `4712e4c` para `a52d815`, com 1.000 tarefas, 5.000 execuções e 10.000 logs sintéticos:

| Snapshot JSON | `4712e4c` | `a52d815` |
|---|---|---|
| Consultas SQL | 8.014 | 9 |
| Latência p50 | 1.733,36 ms | 55,18 ms |
| Latência p95 | 1.748,94 ms | 59,21 ms |
| RSS máximo | 327,71 MB | 283,57 MB |
| Tamanho da resposta | 3,9 MB | 3,9 MB |

O p95 caiu cerca de 97%. O tamanho da resposta não mudou e ainda cresce com o histórico. Os números são de uma máquina e servem para comparar as duas versões, não como garantia de latência.

As fixtures existentes ficam apenas nos testes. A aplicacao de producao usa `createHttpControlRoomClient`; nao ha dados, textos ou cliente de demonstracao em memoria.

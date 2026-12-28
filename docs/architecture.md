# Arquitetura

## Fluxo

```text
CLI / Control Room
        |
        v
   Orchestrator
        |
        v
      Router ----> diagnostico e pontuacao
        |
  ProviderRegistry ----> descritor + AgentAdapter de cada provedor
        |
        +-------> Codex, Claude Code, Antigravity -> ACP
        |
        +-------> agentes de .eleazar/providers.json -> ACP, politica generica
```

## Responsabilidades

### Orchestrator

Coordena uma execucao e mantem a interface publica independente dos provedores. Cada chamada a `run` executa um unico agente. Fila, turnos, comparacoes e coordenacoes ficam nos servicos do Control Room, que fazem uma chamada por execucao.

### Router

Classifica a tarefa com regras deterministicas e pontua cada provedor. A afinidade vem do descritor de cada provedor. O Automatico so escolhe provedores ativos com autenticacao confirmada, e uma escolha explicita nunca e trocada por outro provedor. Cota esgotada bloqueia os dois casos.

O roteamento deterministico e intencional no inicio: ele e barato, auditavel e pode ser testado sem consumir creditos. No Control Room, `RoutingSelector` escolhe entre os candidatos que o Router aceitou, usando o historico do SQLite, tambem sem chamar modelos. Veja [Inteligencia de roteamento](control-room.md#inteligência-de-roteamento).

### Adapters

Traduzem o contrato interno para a interface oficial de cada agente:

- Codex: ponte ACP oficial sobre o Codex nativo; o SDK fica restrito a revisao cruzada.
- Claude Code: ponte ACP sobre o CLI nativo, so com ferramentas de arquivo.
- Antigravity: servidor ACP nativo do CLI (`agy acp`), com sandbox habilitado e modo `default`.

`AgentRunRequest.restricted` pede a politica mais restrita do adaptador e nunca concede permissoes. Ele nao substitui `tools: "deny"`, que so existe em adaptadores com sessao sem ferramentas. No Control Room, `src/core/execution-settings.ts` resolve a heranca entre global e projeto e descreve as capacidades a partir do descritor e da ultima verificacao; o executor aplica o resultado no despacho. `src/provider-probe.ts` usa os mesmos adaptadores para a [validacao dos provedores reais](validacao-provedores.md).

### Credenciais

Eleazar nao possui um cofre de senhas. Cada adaptador depende da autenticacao oficial do seu CLI/SDK e retorna somente o estado necessario para diagnostico.

## Control Room e projetos compostos

```text
React (DTO JSON sem Node/SQLite)
        |
        | POST /projects { name, directories[] }
        | POST /tasks { projectId, targetDirectoryId, directoryIds, ... }
        v
API loopback
        v
ControlRoomService (validação, seleção e política)
        v
SQLite: projects -> project_directories <- tasks.target_directory_id
```

### Módulos da API local

- `src/control-room/local-api.ts` monta o servidor: origem, CORS, protocolo, manutenção e a ordem das rotas. `createControlRoomApi({ service, ... })` recebe os serviços por nome. `createControlRoomServer`, com parâmetros posicionais, continua como invólucro para quem já o usa.
- `src/control-room/routes/` tem um módulo por domínio (projetos, Áreas, tarefas, arquivos, execuções, publicação, conversas, coordenações, provedores, catálogo, terminais, configurações e indicadores). Cada função responde e retorna `true`, ou retorna `false` quando o endereço é de outro domínio.
- As rotas que validam a Área por conta própria vêm antes de `assertAreaBoundary`. Todas as demais passam por essa verificação. Uma rota nova entra no segundo grupo, salvo se validar `areaId`.
- `src/control-room/http.ts` lê o corpo com limite e traduz erros. `src/control-room/local-request.ts` verifica loopback, origem e interface direta. `src/core/errors.ts` cria os erros com status usados pelos serviços.
- `src/control-room/event-stream.ts` é o único emissor SSE, e `git-output.ts` concentra a leitura das saídas do Git. Ambos já estavam extraídos e foram mantidos.
- `src/persistence/control-room-rows.ts` converte linhas do SQLite em objetos, sem consultar o banco.

A interface importa de `src/core` apenas tipos, quando o contrato é igual nos dois lados. Os tipos que ela declara de forma mais flexível são conferidos em `apps/control-room/src/services/contracts.compat.test.ts` pela verificação de tipos.

`project_directories` é uma lista ordenada e contém `id`, `name`, `path`, `createdAt` e `isGitRepository`. `task_directory_scopes` persiste a lista ordenada dos diretórios afetados por cada tarefa. As migrações criam um diretório sintético para cada projeto legado que só possui `projects.path` e vinculam cada tarefa antiga a um escopo de um diretório. O campo `projects.path` permanece como diretório principal apenas para compatibilidade. As migrações são versionadas e aplicadas em uma única transação; veja [Dados e armazenamento](control-room.md#dados-e-armazenamento).

Cada tarefa declara um `targetDirectoryId` principal e uma lista `directoryIds` que sempre o inclui. Isso torna explícito que um projeto com vários checkouts não significa que toda tarefa tocará todos eles. Um escopo com mais de um diretório nasce em `waiting_approval`; o operador aprova a transição para `queued` antes de qualquer claim de despacho.

O host local isola em worktree as tarefas cujo escopo inteiro é Git: `GitWorktreeProvisioner` cria uma branch por tarefa e uma worktree por diretório sob `.eleazar/worktrees`, reutilizadas por todos os turnos da tarefa. Pastas comuns rodam no lugar. O claim SQLite funciona como lock por interseção de escopo apenas para tarefas diretas: duas delas não podem ficar em `planning` ou `running` se compartilharem qualquer diretório. Tarefas em worktree não ocupam esse lock. Na fila do executor, uma tarefa bloqueada não segura as independentes, e a ordem de chegada vale por provedor e por pasta. Veja [Contratos e fluxo](control-room.md#contratos-e-fluxo).

Uma tarefa tem vários turnos: cada mensagem de continuação gera uma execução nova a partir de `completed` ou `failed`. Commit, push e pull request passam por `OutboundActionService`, que só executa uma ação registrada depois da aprovação do operador.

## Piloto MCP de leitura

`src/mcp/cli.ts` é uma entrada independente do CLI geral e da API do Control Room. O cliente confiável inicia o processo local por `stdio`; o servidor não abre uma porta, não carrega adaptadores de IA e não chama o orquestrador.

O operador fixa os IDs do projeto e da tarefa ao configurar o processo. A ferramenta não aceita argumentos de chamada. A consulta usa SQLite em modo somente leitura, com parâmetros para os dois IDs, e seleciona apenas o estado e a data da última atualização. Não passa pelo construtor do armazenamento do Control Room, que executa migrações. O cliente não recebe prompts, caminhos, código, histórico ou diagnósticos do banco. Não há listagem nem ações de execução ou publicação.

A configuração local não é um sandbox para o aplicativo cliente. Use um cliente confiável e considere que ele pode enviar a resposta para um provedor externo. Para mudar ou revogar o escopo, reconfigure ou remova o servidor no cliente e encerre a conexão existente. Veja o [exemplo de configuração](../README.md#piloto-mcp-consulte-uma-tarefa-local).

## Marcos iniciais

Entregues:

- Tarefas, execuções e métricas em SQLite (`src/persistence`).
- Eventos de progresso em streaming, por SSE.
- Worktrees isoladas, uma por tarefa e diretório, reutilizadas entre os turnos.
- Revisão cruzada (`src/core/cross-review.ts`).
- API local e painel visual (`src/control-room` e `apps/control-room`).

Não há troca automática de provedor depois de uma falha: o operador retoma a tarefa ou escolhe outro. As próximas etapas ficam no [roadmap](roadmap.md).

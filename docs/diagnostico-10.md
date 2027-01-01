# Etapa 10.0. Diagnóstico para a execução contínua de metas

Base: commit `49391e8` mais os scripts locais de validação, lido em 30/12/2026. O diagnóstico é uma leitura direcionada de código. Os ensaios foram executados e conferidos localmente pelo mantenedor, com resultados na [seção 8](#8-resultados).

**Decisão:** go para a 10.1. No-go, por enquanto, para execução contínua sem acompanhamento. A [seção 5](#5-sequência-de-101-a-108) segue a sequência definida pelo mantenedor.

## 1. Conclusão

O Eleazar executa bem **um turno** ou **um plano aprovado de até seis subtarefas**, com registro, cancelamento e limites. Ainda falta uma camada que leve uma **meta** adiante por horas: guardar o objetivo, decidir o próximo passo, conferir o resultado e continuar depois de uma queda.

- **Reaproveitar:** executor, reservas de orçamento, coordenação, permissões, worktrees e consumo.
- **Construir:** entidade de meta, ciclo com pontos de retomada, verificação objetiva e limites da meta inteira.
- **Recomendação:** começar a 10.1 pelo modelo e pela persistência, sem execução automática. Só liberar a execução sem acompanhamento após os critérios da [seção 6](#6-critérios-go-e-no-go).

## 2. O que existe hoje

| Tema | Evidência | Situação |
| --- | --- | --- |
| Planejamento | `src/core/coordination.ts`: `parseCoordinationPlan`, `parsePlannerReply`, `maxCoordinationSubtasks = 6`; `coordination-service.ts`: `#plan`, `approve` | Plano com dependências, revisão numerada e aprovação. Termina em um relatório e não replaneja |
| Execução paralela | `coordination-service.ts`: `#run`, `maxParallel = 3`; `task-executor.ts`: `hasSlot`, `drain` | Funciona, com dois limites separados (R3) |
| Conflito de escrita | `src/core/write-scope.ts`: `scopesOverlap`; `task-executor.ts`: `runCoordinated`, `releaseScope` | A pasta só é liberada quando o processo termina |
| ACP | `src/adapters/acp-client.ts`: `run`, `withConnection`, `ensureRequiredMode` | Um processo por turno, modo confirmado, limites total e de inatividade |
| Filas | `task-executor.ts`: `queue`, `drain`, `mustWait`; `sqlite-control-room-store.ts`: `admitDispatch` | Ordem justa. A fila fica na memória do host (R2) |
| Cancelamento | `task-executor.ts`: `cancel`; `acp-client.ts`: aviso de 500 ms e encerramento da árvore | Cobre execução, espera e subtarefa |
| Retomada | `task-executor.ts`: `resume`, `resumableSession`; `resume-context.ts`: `buildResumeMessage` | Manual, por tarefa. Áreas e autonomia sempre abrem sessão nova |
| Recuperação | `serve.ts`; `recoverInterruptedExecutions`; `CoordinationService.recoverInterrupted` | Marca como interrompido e não reenvia nada |
| Orçamentos | `budget-admission.ts`: `BudgetReservations.admit`; `sqlite-consumption-store.ts`: `admit`, `refusal` | Reserva síncrona no host. Só bloqueia no estágio `budget` e com limite cadastrado |
| Permissões | `acp-client.ts`: `answerPermission`; `task-executor.ts`: `expirePermission`; `autonomy-rules.ts` | Recusa por padrão e revalida depois de cada espera |
| Git | `git-worktree-provisioner.ts`; `outbound-actions.ts`: `requestAndRun`, `decide` | Worktree por tarefa. Commit, push e PR são ações à parte |
| Desktop | `apps/desktop/supervisor.cjs`: `plan`, `monitor`; `main.cjs`: `startBackend`, `requestExit` | Recupera até três quedas em 10 minutos. Servidor travado é só avisado |
| Processos | `process-tree.ts`: `terminateProcessTree`, `ProcessRegistry.close`; `host-shutdown.ts`: `shutDownHost` | Encerramento ordenado cobre a árvore. Queda abrupta, não (R1) |
| Automações | `src/control-room/automations.ts`: `#fire`, `#gate`, `#dispatch`, `#finish` | Horário consumido uma única vez, sempre análise restrita, pausa após falhas |
| Consumo | `consumption-recorder.ts`: `CallRecorder`; `consumption.ts`: `mergeConsumption` | Um registro por chamada. Valor ausente fica desconhecido |

## 3. Riscos priorizados

| Id | Prioridade | Risco | Evidência | Tratamento |
| --- | --- | --- | --- | --- |
| R1 | Alta | Depois de uma queda, comandos iniciados pelos agentes podem continuar escrevendo. O registro de processos fica só na memória | `process-tree.ts`: limites descritos em `terminateProcessTree` | Implementado na [10.5, lote B](metas.md#processos-e-vagas-105-lote-b) e validado com agente simulado: Job Object do Windows e registro com PID e horário de criação |
| R2 | Alta | Uma queda transforma a fila inteira em falhas, inclusive o que nem começou. Uma meta longa pararia ali | `recoverInterruptedExecutions` trata `planned` e `running` da mesma forma | Implementado na [10.5, lote A](metas.md#checkpoints-e-recuperação-105-lote-a) e validado com agente simulado: o que não foi enviado volta para a fila, sem recomeçar sozinho |
| R3 | Alta | Coordenação de texto, revisão e chat não ocupam as vagas do executor. O total de agentes pode passar do limite global | `coordination-service.ts`: `#turn` chama `respond` direto; só `runCoordinated` passa pelo executor | Uma etapa por vez na 10.3. Vagas únicas no host implementadas na [10.5, lote B](metas.md#processos-e-vagas-105-lote-b) e validadas com agente simulado |
| R4 | Alta | Não há limite de consumo, tempo ou tentativas para um objetivo inteiro. Sem regra cadastrada ou fora do estágio `budget`, nada bloqueia | `budget-admission.ts`: retorno antecipado de `admit` | Limites obrigatórios no contrato (10.1), aplicados pelo executor (10.3) |
| R5 | Alta | Concluir significa que o agente encerrou o turno, não que o objetivo foi atingido | `acp-client.ts`: `end_turn` vira `success`; `testEvidence` lê o texto da resposta | Critérios definidos na 10.1 e na 10.2, verificados pelo host na 10.3 e na entrega (10.7) |
| R6 | Média | Uma tarefa na mesma pasta de outra ativa é recusada, e não enfileirada, quando a fila está vazia. Ela fica parada até nova ação | `task-executor.ts`: `mustWait` só consulta a pasta se `queue.size` for maior que zero; `claimDispatch` devolve nulo | Tratar a recusa no ciclo da meta ou enfileirar, como já ocorre com `unattended` |
| R7 | Média | A inatividade não conta enquanto uma ferramenta roda. Um comando preso só para no limite total, de 60 minutos por padrão | `acp-client.ts`: `watchdog` e `runningTools` | Limite por ferramenta ou por etapa |
| R8 | Média | Turnos de coordenação têm 120 s, pouco para análises longas | `coordination-service.ts`: `turnTimeoutMs ?? 120_000` | Limite por etapa, dentro do limite da meta |
| R9 | Média | Suspensão do computador interrompe o trabalho, e horários perdidos não são recuperados | `main.cjs`: o computador nunca é mantido acordado; `automations.ts`: `lateToleranceMs` | Implementado para metas na [10.5, lote C](metas.md#suspensão-relógio-rede-e-cota-105-lote-c), só com testes simulados até aqui: pausa com motivo e retomada explícita |
| R10 | Média | Vazamento de memória não é detectado, e um servidor travado não é reiniciado | `main.cjs`: registro horário; `supervisor.cjs`: estado `slow` | Sem crescimento relevante em 120 minutos. Repetir na 10.8 com metas reais; mostrar servidor travado na 10.6 |
| R11 | Média | Os provedores não oferecem as mesmas garantias. Edição em Área e autonomia existem só no Claude Code | `built-in-providers.ts`: `areaExecution`, `supportsAutonomy` | Escrita contínua só no Claude Code no início |
| R12 | Baixa | O histórico cresce sem retenção, e a tela lê o conjunto inteiro | `routes/executions.ts`: `snapshot` | Leitura limitada no painel (10.6) e medição com histórico maior (10.8) |

## 4. Matriz de reutilização

| Peça | Uso nas metas | Ajuste |
| --- | --- | --- |
| `ControlRoomTaskExecutor` | Executar cada etapa | Vagas compartilhadas e resultado consultável pela meta |
| `UnattendedTurn` | Etapas sem operador | Ele força o modo restrito. Escrita exige um contrato novo e aprovado |
| `CoordinationService` e plano | Decompor e paralelizar | Usar como uma etapa, sem transformar a coordenação em ciclo |
| `CoordinationWriter` e `WriteScope` | Escrita com escopo e conflito | Reaproveitar como está |
| `BudgetReservations` | Admitir cada envio | Novo escopo "meta" e soma acumulada |
| `consumption_records` | Consumo por meta | Novo vínculo, com migração |
| `AutomationService.#fire` | Modelo de disparo único | Copiar o princípio: gravar antes de agir |
| `PendingWrites` e `recover*` | Retomada | Acrescentar pontos de retomada por etapa |
| `OutboundActionService` | Commit, push e PR | Manter fora do ciclo automático |
| `createSupervisor`, `notices.cjs` | Desktop e avisos | Aviso de meta parada ou aguardando decisão |
| `RoutingSelector` e `replace` | Escolha e troca antes do envio | Reaproveitar. Nunca trocar depois do envio |

## 5. Sequência de 10.1 a 10.8

| Etapa | Entrega | Riscos | Pré-requisitos e limites |
| --- | --- | --- | --- |
| 10.1 Metas | Contrato e persistência: objetivo, critérios de pronto, escopo, estados e limites obrigatórios | R4 e R5, no contrato | Go da 10.0. Sem execução |
| 10.2 Planejamento | Etapas com dependências, critério verificável e limite próprio; revisão e replanejamento aprovados | R5 e R8 | 10.1 |
| 10.3 Executor contínuo | Ciclo por etapa, limites aplicados, verificação pelo host e parada sem progresso | R3 a R8 | 10.2. Estado gravado antes do envio. Uma etapa por vez, em modo restrito e com acompanhamento; uma queda pausa a meta |
| 10.4 Perfis de autonomia | O que cada perfil permite, perguntas pendentes e escrita só em worktree | R11 | 10.3. Escrita contínua só no Claude Code no início |
| 10.5 Checkpoints e recuperação | Retomada por etapa, "não enviado" separado de "interrompido", processos remanescentes e suspensão | R1, R2 e R9 | 10.3 e 10.4. Libera a execução sem acompanhamento |
| 10.6 Painel | Progresso, limites, pausas, decisões pendentes e avisos | R10 e R12, na interface | 10.5 |
| 10.7 Consolidação e entrega | Conferência final dos critérios, resumo e preparo de commit e PR | R5, no resultado final | 10.4 a 10.6. Publicação e merge com aprovação |
| 10.8 Validação longa | Ensaio com metas, quedas e suspensão, seguido de piloto real limitado | Todos; mede R1, R10 e R12 | 10.1 a 10.7 |

**Regras para todas:**

- O estado é gravado antes do envio, e um pedido incerto nunca é reenviado sozinho.
- O núcleo da meta fica em `src/core` e não cita provedores.
- Commit, push, PR e merge continuam exigindo aprovação.
- Cota não confirmada interrompe a meta antes do envio, como já ocorre por padrão nas automações.

## 6. Critérios go e no-go

**Para começar a 10.1** (só modelo e persistência):

| Critério | Go | No-go |
| --- | --- | --- |
| `npm run check:all` | Aprovado | Qualquer falha |
| `validate:operations` | 13 verificações | Qualquer falha |
| `validate:recovery` | `ok: true` e `problems` vazio | Pedido repetido, execução aberta, consumo divergente ou agente órfão |
| Ensaio no Electron, de 10 minutos ou mais | `ok: true` | Página recarregada, servidor sem recuperação ou processo restante no encerramento |

**Para liberar a execução contínua sem acompanhamento** (ao concluir a 10.5):

| Critério | Go | No-go |
| --- | --- | --- |
| Ensaio de 120 minutos, 3 quedas | `ok: true`, com crescimento de até 150 MB | Crescimento acima do limite ou queda não provocada |
| Smoke por provedor usado | `ok: true` e consumo `matches` | `differs`, atividade de ferramenta ou processo restante |
| Consumo `not_reported` | Só com limite por tempo e tentativas | Limite apenas por tokens |
| R1 a R5 | Tratados ou aceitos por escrito | Em aberto |

Os 150 MB são um teto inicial. O primeiro ensaio longo ficou bem abaixo; a 10.8 deve rever o valor com metas reais.

Desde a 10.5, um agente ou comando que continue aberto 30 segundos depois da queda reprova o ensaio (`orphan_process`). `commandsLeftAfterCrash` mostra só a primeira leitura depois do reinício. Zero com o agente simulado não prova o mesmo para as CLIs reais.

## 7. Roteiro de validação

### Preparação

```powershell
npm run check:all
npm run validate:operations -- --json
# Arquivos do Electron, sem gerar instalador
npm --prefix apps/desktop ci   # só se as dependências não estiverem instaladas
npm run build
npm --prefix apps/control-room run build
node apps/desktop/stage.mjs
```

### Interrupção e recuperação, sem modelos

```powershell
npm run validate:recovery -- --json
npm run validate:recovery -- --rounds 30 --json
```

Usa o host real, um agente ACP simulado e cinco projetos sintéticos. Confere:

- limite de vagas, fila e cancelamento, inclusive do comando iniciado pelo agente;
- queda abrupta, ausência de reenvio e retomada pedida;
- rodadas paralelas e encerramento ordenado;
- integridade do SQLite e do consumo contra o diário do agente.

Desde a 10.5, também exercita metas pelo motor real, com um Claude simulado e um repositório Git sintético. Exige o Git no `PATH` e uma rede conectada, porque o host não envia etapas sem ela:

| Risco | Verificação |
| --- | --- |
| R1 | Nenhum agente ou comando aberto depois de duas quedas e do encerramento |
| R2 | A fila volta sem reenvio. Uma queda com arquivo já escrito só continua com outro plano e o aceite da mudança (`goal-crash-write`). A aprovação pendente é encerrada (`goal-crash-approval`) |
| R3 | Com as vagas ocupadas, a etapa espera e, se pausada, fica como não enviada (`goal-waits-for-slot`) |
| R4 | O teto de tokens da meta barra a etapa seguinte (`goal-limits`) |
| R5 | A resposta do agente não conclui a etapa sem o arquivo esperado (`goal-verification`) |

`goal-write`, `goal-approval` e `goal-cancel` cobrem a escrita, a decisão do operador e o cancelamento. O Claude simulado entra por `scripts/goal-lab-preload.mjs`, carregado só nos servidores do ensaio.

### Ensaio prolongado no Electron, sem modelos

Feche o Eleazar antes: as portas 4173 e 4317 são fixas. Se estiverem ocupadas, o ensaio para sem tocar em quem as usa. A janela fica visível e não deve ser usada nem fechada.

```powershell
# Curto, com uma queda
npm run validate:endurance -- --json
# Duas horas, com três quedas nos primeiros 40 minutos
npm run validate:endurance -- --minutes 120 --crashes 3 --json
# O mesmo, também com metas do motor real e o Claude simulado
npm run validate:endurance -- --minutes 120 --crashes 3 --goals --json
```

| Opção | Padrão | Faixa |
| --- | --- | --- |
| `--minutes` | 10 | 5 a 480 |
| `--crashes` | 1 | 0 a 10; mais de uma exige `12 × (quedas + 1)` minutos |
| `--sample-seconds` | 30 | 10 a 300 |
| `--task-seconds` | 20 | 5 a 600 |
| `--max-growth-mb` | 150 | 10 a 2000 |
| `--goals` | Desligada | Uma meta curta a cada três ciclos e uma interrompida em cada queda |

O ensaio executa o `main.cjs`, o supervisor, o servidor e a interface reais, com pasta de dados própria. As quedas ficam no primeiro terço, e a memória é avaliada no restante. Com menos de 60 minutos, o crescimento é só informativo.

`--verbose` mostra a saída dos processos e `--keep` mantém a pasta sintética para investigação. As duas opções valem para os dois ensaios. A saída de `--verbose` pode conter caminhos locais.

### Smoke por provedor

O primeiro comando não envia prompt. O segundo **usa cota**: é um único pedido curto, sem nova tentativa. Execute um provedor por vez, só nos que já têm login.

```powershell
npm run smoke:provider -- --provider codex --json
npm run smoke:provider -- --provider codex --send-prompt --model <id> --json

npm run smoke:provider -- --provider claude --json
npm run smoke:provider -- --provider claude --send-prompt --json

npm run smoke:provider -- --provider antigravity --json
npm run smoke:provider -- --provider antigravity --send-prompt --json
```

Sem `--model`, só um modelo reconhecido como econômico é usado, da lista `economicalModels`. O tempo máximo é de 180 s, ajustável com `--timeout-seconds` de 30 a 300.

- **Consumo:** `informed` é o que o provedor devolveu, e `recorded`, o que ficou no banco temporário. `not_reported` indica que ele não informou valores.
- **Ferramentas:** o Claude Code abre a sessão sem ferramentas. Codex e Antigravity usam o modo restrito do próprio agente. Qualquer uso de ferramenta interrompe e reprova o teste.

### Limitações

- O ensaio usa o Electron local e os arquivos preparados, não o aplicativo instalado. Para o pacote, continuam valendo `smoke` e `verify` em `apps/desktop`.
- Suspensão, logoff, bandeja real e clique em notificações continuam manuais.
- O agente simulado encerra quando o servidor cai. Isso não prova que as CLIs reais façam o mesmo.
- O smoke usa o adaptador ACP, a política e o registro de consumo do Eleazar, mas não a fila do host. Para o caminho completo com o Codex, use `scripts/smoke-automations.ts`.
- O smoke não lê a cota da conta antes do envio nem compara com a fatura do provedor.
- Cada CLI usa a própria sessão e pode renovar credenciais ou gravar histórico no perfil dela. O Eleazar não lê nem copia esses arquivos.
- As metas dos ensaios usam o adaptador real do Claude com uma ponte simulada. Isso antecipa parte da 10.8, sem substituir o piloto com a CLI real.
- Uma queda enquanto a etapa espera vaga e a retomada após a cota ficam só nos testes automatizados.
- Os projetos das tarefas sintéticas não são repositórios Git. Worktrees de tarefas e publicação seguem cobertas por `tests/task-worktrees.test.ts` e `tests/project-git.test.ts`.
- Coordenação e automações ficam fora do ensaio longo. Elas têm testes simulados próprios.
- A lista de processos do Windows é lida sem linhas de comando. Nada é encerrado por PID descoberto nela.

## 8. Resultados

Execuções locais conferidas pelo mantenedor em `49391e8`, com os scripts locais ainda sem commit.

| Verificação | Resultado |
| --- | --- |
| `check:all` | Aprovado: 897 testes do núcleo, 401 da interface e os builds |
| `validate:operations` | 13 de 13 verificações, com 400 execuções simuladas |
| `validate:recovery` | 7 de 7 verificações em 5 rodadas: 26 concluídas, 5 canceladas e 10 falhas em cenários de interrupção. Nenhum comando remanescente; encerramento em 521 ms |
| `validate:endurance`, 120 min | `ok: true` e `problems` vazio; detalhes abaixo |

**Ensaio de 120 minutos no Electron local, com agente simulado**

| Medida | Resultado |
| --- | --- |
| Quedas recuperadas | 3 de 3, em 1.638, 1.628 e 5.561 ms |
| Comandos restantes após cada queda | 0, 0 e 0 |
| Execuções | 1.009 concluídas, 59 canceladas e 20 com falha |
| Pedidos e respostas | 1.080 pedidos e 1.009 respostas |
| Crescimento de memória | 3 MB no aplicativo e 8 MB no servidor, sem aumento de processos |
| Interface | Nenhuma queda e nenhum travamento |
| Encerramento | 1.306 ms, com a pasta temporária removida |

A causa individual das 20 falhas não foi apurada.

**Smoke ACP real, com um pedido por provedor autenticado**

| Provedor | Versão | Modelo | Duração | Tokens |
| --- | --- | --- | --- | --- |
| Codex | 0.155.1 | `gpt-5.6-luna` | 4.331 ms | 18.578 |
| Claude Code | 2.1.358 | `haiku` | 4.510 ms | 4.176 |
| Antigravity | 1.6.4 | `gemini-4-hydrogen` | 3.864 ms | 15.570 |

Nos três, a resposta foi a esperada, o consumo ficou em `matches` com um registro concluído e nenhuma ferramenta foi usada. A pasta de trabalho permaneceu intacta e foi removida, e os processos encerraram. Um pedido por provedor não permite comparar desempenho nem custo.

### Decisão

- **Go para a 10.1:** os critérios de entrada foram atendidos.
- **No-go para execução contínua sem acompanhamento:** o ensaio longo e os smokes passaram, mas R1 a R5 seguem em aberto. Reavaliar ao concluir a 10.5.
- **Depois da 10.5:** a [validação](roadmap.md#entrada-105-checkpoints-e-recuperação-concluída-com-a-validação-confirmada-pelo-mantenedor) passou, mas o no-go continua. A liberação depende do piloto da 10.8 e de uma aprovação humana própria.
- **Limites da evidência:** os ensaios longos usam agente simulado. Não provam o comportamento das CLIs reais em quedas ou sessões longas, nem cobrem o aplicativo instalado, suspensão ou escrita contínua.

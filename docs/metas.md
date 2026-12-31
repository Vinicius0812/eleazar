# Metas

Cadastro de metas (10.1), planejamento com revisão humana (10.2) e execução supervisionada, só de leitura (10.3). **Aprovar não inicia nada:** a execução exige um pedido próprio. Não há tela, e nenhuma rota cria tarefas. Só `plans/generate`, `execution/start`, `execution/resume` e `execution/retry` podem chamar um provedor.

Os tipos estão em `src/core/goal-types.ts`, `goal-plan-types.ts` e `goal-run-types.ts`, as regras em `src/core/goal*.ts`, e os serviços em `src/control-room/goals.ts` e `goal-*.ts`. `createGoalExecution` monta o executor do mesmo jeito para o host, os testes e o smoke.

## API local

Base: `/api/control-room/goals`. O host anuncia a capacidade `goals`.

| Rota | Corpo | Resposta |
| --- | --- | --- |
| `GET /?projectId=&status=&archived=&limit=` | | `200 Goal[]`, da alterada mais recentemente para a mais antiga |
| `POST /` | Definição | `201 Goal`, em `draft` |
| `POST /validate` | Definição | `200 GoalValidation`, sem gravar |
| `GET /:id` | | `200 GoalDetails` |
| `POST /:id` | `expectedRevision` e a definição **completa** | `200 Goal` |
| `POST /:id/cancel` | `expectedRevision`; opcional `reason` (até 500 caracteres) | `200 Goal` |
| `POST /:id/archive` | `expectedRevision` | `200 Goal` |
| `GET /:id/history` | | `200 GoalHistory`: eventos e todas as versões da definição |

- **Filtros:** `status` pode se repetir. `archived=true` traz só as arquivadas; sem ele, elas ficam de fora. `limit` vai de 1 a 500, com padrão 100. Não há paginação.
- **Edição da definição:** só em `draft`, e sem trocar de projeto. Um prazo vencido pode ser corrigido na edição.
- **Arquivamento:** só depois de encerrada. Nada é apagado, e não há como desarquivar.
- **Concorrência otimista:** toda gravação aumenta `revision`. Uma `expectedRevision` antiga responde `409` e não altera nada; leia a meta de novo antes de repetir.

### Planos

Rotas abaixo de `/:id`. Todo `POST` que altera a meta exige `expectedRevision`.

| Rota | Corpo | Resposta |
| --- | --- | --- |
| `POST /planning` | opcional `reason` | `200 Goal`, pronta para planejar ou replanejar |
| `POST /draft` | opcional `reason` | `200 Goal`, com a definição editável. Cancela um planejamento em andamento |
| `GET /plans` | | `200 GoalPlanView`: versão atual, aprovação em vigor e análise refeita agora |
| `GET /plans/history` | | `200 GoalPlanHistory`: versões e decisões |
| `GET /plans/:versao` | | `200 GoalPlanRecord` |
| `POST /plans` | `previousVersion` (nula na primeira), `plan: { summary, steps }`; opcional `reason` | `201 GoalPlanView`. Plano manual, sem IA |
| `POST /plans/generate` | `requestId` (UUID), `confirmExternal: true`, `ceiling: { maxTokens, maxDurationMinutes }`; opcionais `planner`, `agent`, `memories`, `replaceManualPlan` | `201 GoalPlanView`. Envia um único turno ACP sem ferramentas |
| `POST /plans/cancel` | | `200 { cancelled }` |
| `POST /plans/decision` | `planVersion`, `definitionVersion`, `decision` (`approved` ou `rejected`), `reason` | `200 GoalPlanView` |

- **Edição:** envie a lista completa de etapas. Incluir, mudar ou retirar uma etapa ou o provedor sugerido (`suggested`) cria a próxima versão. Etapas concluídas precisam voltar iguais.
- **Salvar** leva a meta a `waiting_approval`. Para editar de novo, volte antes a `planning`, o que descarta a aprovação.
- **Decisão:** vale só para a versão indicada do plano e da definição. A aprovação leva a `ready` e não inicia nada. A rejeição volta a `planning` ou, com o prazo vencido, a `draft`.
- **Motivo:** obrigatório para rejeitar e para reabrir uma meta em `waiting_approval`, `ready`, `paused` ou `blocked`.
- **Conferência:** políticas, limites, dependências e pastas são conferidos ao salvar e de novo ao aprovar, na mesma transação da gravação. Trocar a pasta principal do projeto exige outra versão.
- **Prazo:** os tetos de tempo das etapas não concluídas precisam caber no que resta até o prazo, ao salvar e ao aprovar. Etapas que leem e escrevem no mesmo local contam uma depois da outra. Se a revisão demorar demais, a aprovação responde `409`: rejeite ou reabra e salve uma versão com tetos menores.
- **Margem de revisão:** o planejamento automático deixa fora dos tetos um quinto do tempo restante, de 5 minutos a 1 dia. Sem espaço para ela, nada é enviado. Planos manuais não têm margem automática.
- **Sem reenvio:** repetir um `requestId` já salvo devolve o plano atual. Se o pedido falhou depois do envio, o consumo fica registrado e o mesmo identificador é recusado.

### Execução

Rotas abaixo de `/:id/execution`. As respostas não são guardadas em cache.

| Rota | Corpo | Resposta |
| --- | --- | --- |
| `GET /` | | `200 GoalRunView` |
| `GET /events` | cabeçalho opcional `Last-Event-ID` | Eventos SSE |
| `GET /answers/:tentativa` | | `200 GoalAnswerView`, texto não confiável do agente |
| `POST /start` | `requestId` (UUID), `expectedRevision`, `planVersion`, `definitionVersion`, `confirmExternal: true`; opcional `memories` | `202 GoalRun` |
| `POST /resume` | os de `start` e `confirmResume: true` | `202 GoalRun` |
| `POST /retry` | os de `resume` e `retryAttemptId` | `202 GoalRun` |
| `POST /pause` | `{}` | `200 GoalRunView` |
| `POST /cancel` | opcional `reason` | `200 GoalRunView` |
| `POST /replan` | `expectedRevision`, `reason` | `200 Goal`, em `planning` |
| `POST /review` | `requestId`, `expectedRevision`, `attemptId`, `source`, `criterionId`, `accepted`; `reason` ao recusar ou ao responder no lugar do host | `200 GoalRunView` |

- **Uma leitura para tudo:** em `GoalRunView`, o progresso está em `active`, `next`, `attempts` e `goal.usage`; as evidências, em `attempts[].checks`, `goal.completion` e `reviews`; e as decisões pendentes, em `decisions`.
- **Memórias:** `memories: [{ stepId, id, version }]`, até 10 por etapa. Cada versão precisa estar aprovada no escopo exato da etapa, ou o início é recusado. A escolha vale só para aquele início e se perde no reinício; sem ela, nenhuma memória é enviada.
- **Eventos:** `id` é `<meta>:<sequência>`. Reconectar com `Last-Event-ID` continua do próximo, também depois de um reinício do host. O fluxo segue aberto durante a pausa e termina com a meta. Cancelar uma meta já pausada não gera evento: leia `GET /`.
- **Privacidade:** os eventos só têm textos do host. A resposta do agente sai apenas em `answers`, e erros internos não mostram caminhos.
- **Pausa e cancelamento:** interrompem o turno. `active` continua verdadeiro até ele terminar. Editar ou cancelar pelo cadastro também interrompe.
- **Host:** com uma meta em execução, backup e reinício são recusados. O encerramento interrompe o turno. Na abertura, antes de aceitar pedidos, o que ficou aberto é pausado, sem reenvio.

### Exemplo

Com o Control Room aberto, no PowerShell. Troque `<projeto>` pelo `id` de `GET /api/control-room/projects`.

```powershell
$api = "http://127.0.0.1:4317/api/control-room/goals"
$meta = @{
  title = "Guia de instalação"; objective = "Escrever e revisar o guia."
  projectId = "<projeto>"; areaIds = @(); priority = "normal"
  criteria = @(
    @{ id = "guia"; description = "Guia criado"; kind = "file"; directoryId = $null; path = "docs/guia.md"; expectation = "exists" }
    @{ id = "revisao"; description = "Conferido por mim"; kind = "operator_review" }
  )
  limits = @{ deadline = (Get-Date).AddDays(7).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ"); maxTokens = 200000; maxAttempts = 10; maxStepsWithoutProgress = 3 }
  allowedProviders = @("codex"); routingStrategy = "balanced"; autonomyProfile = "supervised"
}
function Send($url, $body) {
  $bytes = [Text.Encoding]::UTF8.GetBytes(($body | ConvertTo-Json -Depth 6))
  Invoke-RestMethod $url -Method Post -ContentType "application/json" -Body $bytes
}
Send "$api/validate" $meta
$criada = Send $api $meta
$meta.title = "Guia revisado"
$editada = Send "$api/$($criada.id)" ($meta + @{ expectedRevision = $criada.revision })
$cancelada = Send "$api/$($criada.id)/cancel" @{ expectedRevision = $editada.revision; reason = "Exemplo" }
Send "$api/$($criada.id)/archive" @{ expectedRevision = $cancelada.revision }
Invoke-RestMethod "$api/$($criada.id)/history"
```

## Definição e limites

| Campo | Regra |
| --- | --- |
| `title`, `objective` | Até 160 e 4.000 caracteres |
| `criteria` | 1 a 30, com `id` único. Tipos `command`, `file` e `operator_review` |
| `areaIds` | Até 20. Vazio significa o projeto inteiro |
| `priority` | `low`, `normal`, `high` ou `critical` |
| `limits.deadline` | Data futura com fuso; é gravada em UTC |
| `limits.maxTokens` | 1 a 1.000.000.000 |
| `limits.maxAttempts` | 1 a 1.000 |
| `limits.maxStepsWithoutProgress` | 1 a 100 |
| `allowedProviders` | 1 a 20 provedores cadastrados |
| `autonomyProfile` | `supervised`, `automatic` ou `advanced` |
| `outbound` | Opcional. Commit, push e pull request sempre exigem aprovação externa |
| Corpo da requisição | 131.072 bytes |

Um critério `command` guarda executável e argumentos, sem shell. Ele nunca roda: espera a sua confirmação. **Não escreva senhas ou tokens** em nenhum campo: tudo fica no SQLite local, no histórico e nos backups.

## Referências e política

As referências são conferidas ao validar, criar e editar:

| Situação | Resposta |
| --- | --- |
| Projeto inexistente | `404` |
| Área ou pasta de outro projeto, ou provedor não cadastrado | `400` |
| Área arquivada ou indisponível, ou pasta fora do ar | `409` |

- `GET /:id` confere tudo de novo. Se algo deixou de valer, `referenceIssue` explica e `autonomy` vem nula. A meta ainda pode ser cancelada.
- `autonomy` traz a política efetiva por Área ou do projeto inteiro (`areaId` nulo), com a configuração atual. O perfil da meta **só restringe**. Sem política configurada, criar e editar pedem confirmação.
- `limitReached` informa um limite atingido, como `deadline`. A leitura não muda o estado, então um rascunho vencido continua `draft`.
- Um provedor desativado continua cadastrado e é aceito. Login, cota e versão não são consultados.
- Uma pasta citada em critério de meta aberta não pode ser retirada do projeto.

## Motor de execução (10.3)

O host usa `GoalExecutor`, `SqliteGoalRunStore`, `LocalGoalStepDispatcher`, `LocalGoalVerifier` e `LocalGoalControls`, com a [API de execução](#execução). Só uma meta roda por vez.

- **Início:** sempre explícito, com `requestId`, `confirmExternal` e as versões aprovadas. Repetir o `requestId` devolve a mesma execução. Retomar uma meta pausada exige um novo início.
- **Etapas:** uma de cada vez e só de leitura. Aprovação, dependências, políticas e limites são conferidos antes de cada uma, na transação que reserva os tokens e grava a tentativa.
- **Conclusão:** só pelas observações do verificador, avaliadas pelas regras dos critérios. A resposta do agente leva a etapa apenas a `verifying`.
- **Falha ou interrupção:** pausa a meta. Uma etapa já respondida volta à verificação, sem novo envio. Sem consumo informado, o teto da etapa fica comprometido, e continuar exige outra versão do plano.
- **Histórico:** eventos numerados por meta, lidos a partir de uma posição.

### Despacho (lote B)

- **Escolha:** sem agente definido por você, o Automático decide de novo antes de cada etapa, só entre os provedores da meta. Um agente escolhido por você nunca é trocado. Login, modelo, cota e orçamento são conferidos sem enviar prompt.
- **Outro agente:** só entra enquanto nada foi enviado. Depois de um envio recusado com prova, a meta pausa, e o próximo início prefere outro agente.
- **Leitura:** uma sessão nova por envio, em uma única pasta, com a conferência por arquivo das Áreas e toda escrita negada. Exige um provedor com execução em Áreas; hoje, só o Claude. Não é um sandbox do sistema operacional.
- **Uma pasta por etapa:** etapas com mais de uma Área, ou do projeto inteiro quando ele tem várias pastas, são recusadas antes do envio.
- **Contexto:** só as dependências diretas. A resposta anterior segue apenas para o mesmo provedor, com a mesma pasta e política. Ela fica só na memória do host e se perde no reinício. Memórias do projeto só entram se selecionadas e aprovadas no escopo exato.
- **Limites:** o tempo interrompe o turno; os tokens, não. Um excesso é cobrado da meta e barra o envio seguinte.

### Verificação e controles (lote C)

- **Arquivos:** o host confere só se um arquivo comum existe, sem abri-lo. O caminho precisa estar na pasta cadastrada, nas Áreas da meta e liberado para leitura pela política. Vínculos, nomes ocultos, dependências, saída de build e credenciais não são conferidos.
- **Comandos, testes e builds:** nunca rodam. O critério espera a sua confirmação, com motivo.
- **Decisões:** o que o host não observou pausa a meta e aparece em `decisions`. Cada decisão é gravada com data, motivo e a razão de o host não ter verificado, e não pode ser alterada. Ela nunca substitui algo que o host observou.
- **Duas verificações:** cada etapa e, no fim, a meta inteira. Critérios humanos pedem uma decisão em cada uma.
- **Resposta do agente:** até 12.000 caracteres das últimas 30, só na memória. Some no reinício e é retida se parecer conter um segredo. Ler ou decidir não envia nada.
- **Retomada:** sempre confirmada. Uma resposta já recebida só é verificada. Repetir um envio exige confirmar a tentativa anterior; se o consumo dele é desconhecido, só um novo plano continua.
- **Cancelamento:** é gravado primeiro e depois interrompe o turno ACP. O consumo ainda é registrado.
- **Limites:** tokens e tentativas esgotados não impedem uma verificação pendente. O prazo impede.

## Ensaio da migração em uma cópia

As [migrações 7 a 10](contrato-consumo.md#versão-do-esquema) não têm volta. Antes de abrir o código novo com seus dados:

1. Feche o Eleazar por completo, inclusive na bandeja.
2. Faça o [backup](INSTALACAO.md#backup-antes-de-atualizar) e guarde-o fora da pasta de dados. **O ensaio não cria backup.**
3. Na raiz do repositório, execute:

```powershell
npm run check
npm run validate:goals -- --source "$env:APPDATA\Eleazar\.eleazar"
```

Use `--json` para automação. O código de saída é 0 só quando todas as verificações passam.

- **Origem:** o banco e o WAL são lidos como bytes; o SQLite nunca abre a origem. O ensaio recusa a cópia se algo mudar durante a leitura e compara a origem de novo no fim.
- **Versão:** só aceita um banco nas versões 6 a 9. Em outra, para com `schema_unexpected`.
- **Verificações:** integridade, conteúdo das tabelas antes e depois, cadastro de uma meta sintética, recusas, revisão antiga, reinício e histórico; três versões sintéticas de um plano, com rejeição, aprovação, replanejamento e revisão fora do prazo; e nenhuma mudança em consumo, tarefas ou outras tabelas.
- **Execução simulada:** o executor, o verificador e os controles reais, com um agente falso, sem processo, rede ou registro de consumo. Um envio, decisões e conclusão com o banco reaberto a cada passo. Depois, uma queda simulada no meio do envio, que pausa a meta e não reenvia.
- **Saída:** só números e nomes fixos, sem caminhos, ids ou textos do banco.
- **Privacidade:** a cópia contém dados privados e fica em uma pasta `eleazar-ensaio-metas-*` do diretório temporário, removida no fim, em falha e com Ctrl+C. Se o processo for morto à força, apague essa pasta manualmente. Os anexos não são copiados.

O ensaio não prova o comportamento do host aberto nem do aplicativo instalado.

## Smoke real do planejador

Envia **um único prompt** ao Claude, o único provedor ACP embutido com sessão sem ferramentas. Usa a conta já conectada no CLI e consome cota. No PowerShell, na raiz do repositório:

```powershell
npm run smoke:goal-planner -- --send-prompt
```

- **Opções:** `--model <id>` (sem ela, só um Haiku anunciado), `--timeout-seconds` de 30 a 300 (padrão 180) e `--json`. Sem `--send-prompt`, nada é iniciado e o código de saída é 2.
- **Isolamento:** projeto vazio, meta sintética de leitura e SQLite descartável, em uma pasta `eleazar-smoke-metas-*` removida no fim. O banco e as preferências do Eleazar não são lidos, e variáveis com chaves de API não chegam ao CLI.
- **Verificações:** um só envio, sem ferramentas e em pasta vazia; plano somente de leitura na versão 1; consumo igual no registro, no plano e na meta; aprovação que sobrevive ao reinício sem criar tarefa, reserva ou outro envio; processos e pastas removidos.
- **Falhas:** não há nova tentativa. `planning_failed` depois do envio pode ter consumido cota, inclusive quando o modelo devolve um plano inválido.
- **Saída:** números, nomes fixos e o modelo. A resposta, a conta, os caminhos e a saída do CLI não aparecem.

**Limitações:** o teto de tokens não interrompe o turno ACP; só o tempo interrompe. O próprio CLI pode guardar registros da sessão na pasta dele. O tipo de conta usado no login do CLI não é conferido. O smoke não cobre o Automático, outros provedores nem o aplicativo instalado.

## Smoke real da execução

Só no Windows. Envia **um único prompt** ao Claude Haiku, pelo mesmo executor do host. Usa a conta já conectada no CLI e consome cota:

```powershell
npm run smoke:goal-execution -- --send-prompt
```

- **Opções:** `--timeout-seconds` de 30 a 300 (padrão 180) e `--json`. Sem `--send-prompt`, nada é iniciado e o código de saída é 2. Sem um Haiku anunciado, nada é enviado.
- **Isolamento:** projeto com uma nota sintética, plano manual aprovado de uma etapa e SQLite descartável, em uma pasta `eleazar-smoke-execucao-*` removida no fim. A sessão só oferece a leitura de arquivos, conferida pelo host. Dados e preferências do Eleazar não são lidos.
- **Verificações:** um só envio; código da nota presente na resposta e ausente do prompt; consumo igual no registro, na tentativa e na meta; decisões da etapa e da meta sem outro envio; conclusão que sobrevive à reabertura do banco; projeto intacto; processos e pastas removidos.
- **Falhas:** não há nova tentativa nem login. `execution_failed` ou `answerHasCode` podem ter consumido cota.

**Limitações:** as do smoke do planejador. O roteiro decide os critérios humanos no lugar do operador, e só quando a resposta traz o código. Não cobre a API com o host aberto, queda com o CLI real nem memórias.

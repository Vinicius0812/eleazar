# Contrato de consumo

Inventário do consumo, contrato único em `src/core/consumption.ts` e plano de migração (etapa 9.0), com a gravação das chamadas novas na tabela `consumption_records` (etapa 9.1) e a [importação do histórico](#importação-e-reconciliação) pela CLI (etapa 9.2). As [leituras unificadas](#leituras-unificadas-e-orçamentos) da etapa 9.3 usam essa tabela no histórico, nos cartões e nos orçamentos, mas só depois de uma ativação explícita. Sem ela, tudo continua nas fontes antigas.

## Inventário por operação

Toda operação abaixo que envia prompt também grava em `consumption_records`, exceto o benchmark e os smokes. A tabela mostra as fontes antigas, que valem enquanto as leituras unificadas não forem ativadas.

| Operação | Fonte anterior do consumo | No histórico | No orçamento diário |
| --- | --- | --- | --- |
| Tarefa, retomada, nova tentativa e comparação | `executions.usage_json`, uma linha por tentativa | Sim | Sim |
| Automação | `executions.usage_json` e uma cópia em `automation_runs.usage_json` | Sim, como tarefa comum | Sim, uma vez |
| Subtarefa com escrita | `executions.usage_json`; a rodada só guarda o `executionId` | Sim | Sim |
| Subtarefa de texto | `results[].usage`, no JSON de `coordination_runs` | Sim | **Não** |
| Planejamento | `planning.usage`, no JSON de `coordinations` | Sim | **Não** |
| Revisão | `results[].review.usage`, em `coordination_runs` | Sim | **Não** |
| Consolidação | `consolidation.usage`, em `coordination_runs` | Sim | **Não** |
| Chat individual, de projeto, de Área e coordenador | `conversation_messages.usage_json` | **Não** | **Não** |
| Chat em grupo por CLI/ACP e por API | Nenhuma até a 9.1; agora também `conversation_messages.usage_json` | **Não** | **Não** |
| Sugestão do editor e de commit | Nenhuma | **Não** | **Não** |
| `eleazar run` | Só na saída `--json` | **Não** | **Não** |
| `eleazar probe --send-prompt` | Só no relatório | **Não** | **Não** |
| Revisão cruzada pela CLI | Só no resultado da rodada | **Não** | **Não** |
| Benchmark e smokes em `scripts/` | Só no relatório; usam banco temporário | **Não** | **Não** |

Não enviam prompt: `doctor`, `plan`, verificação de conexão, catálogo de modelos e leitura da cota. O grupo de demonstração não chama modelos. O uso feito no terminal do projeto ou fora do Eleazar não é visível.

## O que cada provedor informa

| Provedor e caminho | Entrada | Saída | Raciocínio | Cache lido | Cache gravado | Total |
| --- | --- | --- | --- | --- | --- | --- |
| Codex, ACP | Sem cache | Sim | Sim, já dentro da saída | Sim | Sim | Sim |
| Codex, revisão cruzada (SDK) | Sem cache, só se o cache lido vier | Sim | Sim | Sim | Sim | Não informado |
| Claude, ACP | Sem cache | Sim, com o raciocínio | Não separado | Sim | Sim | Sim, com os dois caches |
| Claude, revisão cruzada (CLI) | Sem cache | Sim | Não separado | Sim | Sim | Calculado pelo adaptador, só com entrada e saída conhecidas e nenhum cache inválido |
| Antigravity e personalizados, ACP | Só o que a sessão informar; composição não confirmada | Idem | Idem | Idem | Idem | Idem |
| OpenAI, API do grupo | Sem cache, só se o cache lido vier | Sim | Sim | Sim | Quando disponível | Sim |
| Anthropic, API do grupo | Sem cache | Sim | Não separado | Sim | Sim | Não informado |

- As pontes instaladas do Codex e do Claude informam o uso **do turno**, não o acumulado da sessão, embora a descrição do tipo no ACP fale em sessão.
- Na OpenAI, `input_tokens` inclui o cache lido (`cached_tokens`) e o gravado (`cache_write_tokens`), ambos em `input_tokens_details`. No exemplo oficial, 2400 − 1600 − 400 = 400 fora do cache. Referência: [Prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching), conferida pelo mantenedor em 29/12/2026.
- Na API da OpenAI e no SDK do Codex, se o cache gravado for omitido, ele continua desconhecido e a entrada desconta só o cache lido, podendo ainda incluir o gravado. Se uma contagem for inválida ou os caches passarem da entrada, a entrada fica desconhecida, nunca zero.
- A ponte ACP do Codex troca por zero uma entrada contraditória antes de enviá-la. O Eleazar recebe esse zero e não tem como distingui-lo.
- Os campos da API da Anthropic ainda não foram conferidos na documentação, e nenhuma das duas APIs foi conferida em uma resposta real.
- O histórico legado não mostra o cache gravado; o unificado mostra. Por isso, no legado, entrada, saída e cache lido podem somar menos que o total.
- A ponte do Claude conta só o agente principal no uso do turno. O consumo de subagentes pode ficar de fora.
- Só o Codex informa a cota da conta.

## Lacunas

1. **Falha, cancelamento e tempo esgotado (reduzida):** o cliente ACP espera até 500 ms pela resposta ao cancelamento e guarda o uso informado. Continuam sem uso: agente que encerra sem responder, atividade de ferramenta não autorizada, erro HTTP ou pedido abortado nas APIs e exceção do SDK do Codex.
2. **Resultado tardio (fechada no registro novo):** o uso que chega depois do fim completa o registro da chamada, uma única vez. A execução, a mensagem e a coordenação encerradas não mudam. Depois que o host fecha o banco, o uso ainda se perde.
3. **Exclusões (fechada no registro novo):** apagar tarefas ou conversas não remove `consumption_records`. As fontes antigas ainda diminuem, e com elas o orçamento de hoje. O que for apagado antes da importação da 9.2 e nunca passou pelo registro novo se perde.
4. **Total ausente:** `tokensByProvider` e `tokensFinishedSince` ignoram execuções sem total, que acabam valendo zero no orçamento.
5. **Datas diferentes:** o orçamento usa o fim da execução; o histórico usa o início.
6. **Chat antigo:** respostas sem provedor, modelo ou uso continuam desconhecidas. A última alteração de um cartão de propostas pode ser um clique, não o fim da chamada.
7. **Envio incerto:** uma falha local antes do envio, como a falta de modelo, pode aparecer como consumo não informado. O contrato prefere esse erro a afirmar que nada foi gasto.

## Contrato

`ConsumptionRecord` representa **uma chamada**, com origem, provedor, modelo, projeto, Área, correlações, estado, datas, duração, tokens e cobertura. Prompts, respostas, títulos, erros e caminhos nunca entram. Os estados e a cobertura são os do [histórico atual](coordenacao-de-modelos.md#execuções-e-consumo).

### Identidade

| Chamada | `id` |
| --- | --- |
| Tarefa, automação ou escrita coordenada | `execution:<execução>` |
| Planejamento | `planning:<coordenação>` |
| Subtarefa de texto | `text:<rodada>:<subtarefa>` |
| Revisão | `review:<rodada>:<subtarefa>` |
| Consolidação | `consolidation:<rodada>` |
| Resposta do chat ou do grupo | `message:<mensagem>` |
| Editor, commit e CLI | `call:<id criado antes do envio>` |

- Cada tentativa tem outro id. Ler a mesma tentativa de novo produz o mesmo id.
- A automação e a rodada com escrita geram **espelhos** com o id da execução. `mergeConsumption` completa o registro principal com eles e nunca soma os números.
- Os tokens vêm inteiros de uma única leitura. O resultado não depende da ordem nem da repetição.

### Tokens

- `null` é não informado; `0` é zero informado. Número negativo, fracionário ou inválido vira `null`.
- `input` é a entrada fora do cache no Codex e no Claude. Nos demais, a composição não foi confirmada.
- Os campos podem se sobrepor. Cada um é somado só com ele mesmo, e um total ausente **não é calculado**.
- `withoutTotal` conta as chamadas que podem ter consumido sem total conhecido. Se for maior que zero, a soma é um mínimo.
- `channel: "api"` separa o grupo por API, cobrado por chave, da conta usada pelo agente.

## Decisões aprovadas

Implementadas na 9.3 e válidas a partir do estágio `budget`:

| Tema | Decisão |
| --- | --- |
| Cobertura | Chat e automações entram no orçamento |
| Escopos | Global, provedor, projeto e automação |
| Períodos | Diário, semanal e mensal |
| Alertas | 70% e 85%, configuráveis |
| Bloqueio | 90%, com reserva de 10%, configurável |
| Automações | A reserva atual de 15% não é enfraquecida: vale sempre o limite mais restritivo |
| Créditos extras | Não usados por padrão |
| Troca de provedor | Nunca silenciosa |
| Medidas | Cota real da conta e orçamento local ficam separados |
| Custo | Nenhum preço presumido; só valores informados pelo operador |

Continua valendo: nenhuma chamada a modelo só para medir.

Pontos que estavam em aberto e foram definidos na implementação da 9.3:

- **Calendário:** o do computador do host. O dia começa à meia-noite, a semana na segunda-feira e o mês no dia 1.
- **Data da chamada:** no orçamento, o fim; sem ele, a data do registro. O histórico continua usando a data do registro, em geral o início.
- **Sem total:** nunca é estimado nem bloqueia sozinho. A tela mostra a soma como mínimo e a quantidade sem total.
- **Roteador:** a preferência por outros provedores a partir de 80% continua. No orçamento unificado, o bloqueio ocorre no percentual configurado, não em 100%. A cota da conta continua esgotando em 100%.

## Gravação

- **Tabela:** `consumption_records`, criada vazia pela migração 6, tem `id` único, índices por data, provedor, projeto, Área e automação, e nenhuma chave estrangeira. Guarda só identificadores, estado, datas e números.
- **Transação:** em tarefas, automações, coordenação e chat, o registro entra na mesma transação do resultado. Se um falha, o outro também não é gravado.
- **Chamadas sem resultado próprio:** sugestões e CLI gravam um registro `running` antes do envio e o fecham com o mesmo `id`. Se essa gravação falha, há um aviso e a chamada continua, sem nova tentativa de gravar.
- **Reinício:** o que ficou aberto vira `interrupted`. Uma chamada da CLI ainda em andamento corrige o próprio registro ao terminar.

### Versão do esquema

O banco passa à versão 15 na primeira abertura do host. A migração 7 cria as tabelas de [metas](metas.md), a 8, as de planos e decisões, a 9, as de execuções, tentativas e eventos das etapas, e a 10, a de decisões de verificação. A 11 só muda o número: impede que uma versão anterior, que não conhece as permissões das metas, abra o banco. A 12 cria a tabela das worktrees das metas, a 13, as de pedidos de aprovação e suas decisões, a 14, a de auditoria das ações, e a 15, as de checkpoints, fases de envio e estados das worktrees. Nenhuma altera tabelas existentes, e o registro de consumo continua igual ao da versão 6.

- A CLI grava o consumo, confere orçamentos e executa `eleazar consumption` em bancos das versões 6 a 15, sem migrá-los.
- Nas metas, o planejamento automático usa a origem `goal_planning`, e cada tentativa de etapa, `goal_step`, com `id` `call:<tentativa>`. A [execução](metas.md#execução) só começa com um pedido explícito.
- **Faça o [backup](INSTALACAO.md#backup-antes-de-atualizar) antes da primeira abertura.** A migração não tem volta, e uma versão anterior do Eleazar não deve usar o banco migrado. O [ensaio em cópia](metas.md#ensaio-da-migração-em-uma-cópia) confere a mudança sem tocar no original.

### Pasta de dados da CLI

`run`, `probe --send-prompt` e `cross-review` gravam no banco de `ELEAZAR_CONTROL_ROOM_DATA_DIR` ou, sem ela, em `.eleazar` da pasta atual.

| Situação | Comportamento |
| --- | --- |
| Banco existente, na versão 6 ou 7 | Grava, mesmo com o host aberto |
| Banco anterior à versão 6 ou mais novo que a 7 | Avisa e não grava. A CLI nunca migra o banco |
| Sem banco e sem a variável | Avisa e não cria nada, para não sujar o repositório atual |
| Sem banco, com a variável definida | Cria o banco na pasta indicada |
| `ELEAZAR_CLI_CONSUMPTION=off` | Não grava. Use em simulações e benchmarks |

Os avisos saem em `stderr` e não alteram `--json`. Os testes usam bancos temporários, e os benchmarks do repositório não passam pela CLI principal nem abrem o banco habitual.

## Importação e reconciliação

```powershell
eleazar consumption inspect            # o que existe no histórico e no registro
eleazar consumption migrate --dry-run  # o que seria importado, sem alterar nada
eleazar consumption migrate            # faz o backup e importa
eleazar consumption reconcile          # compara a leitura antiga com a nova
```

No repositório, use `npm run dev -- consumption <comando>`. Todos aceitam `--json` e usam a pasta de `ELEAZAR_CONTROL_ROOM_DATA_DIR` ou, sem ela, `.eleazar` da pasta atual. Nenhum chama provedores nem carrega `providers.json`.

- **Saída:** só números e códigos. Projetos, modelos e provedores personalizados aparecem numerados (`project-1`, `model-1`, `custom-1`); a numeração pode mudar quando surge um novo.
- **Código de saída:** 0 em sucesso e 1 em recusa, importação incompleta ou leitura não conciliada. Em `--json`, o resultado e os erros saem em `stdout`, com `formatVersion`, `command`, `ok` e `code`.
- **Recusas, sem alterar nada:** banco ausente, fora das versões 6 e 7, em uso pelo host ou com registros ilegíveis, e backup que falhou. O comando nunca migra o esquema.
- **Backup:** criado em `backups`, na pasta de dados, antes da primeira gravação. Sem nada a importar, não há backup.
- **Gravação:** lotes de até 500 chamadas, cada um inteiro ou desfeito. Ctrl+C para entre dois lotes. Repetir o comando continua de onde parou, porque os ids são estáveis.
- **Registro já existente:** prevalece sobre o histórico, que só completa o que falta. O histórico prevalece apenas sobre um registro ainda aberto ou vindo só de um espelho. Tokens conhecidos e diferentes nunca são trocados: aparecem como conflito.
- **Fontes antigas:** nenhuma linha é alterada ou removida.

### Diferenças da reconciliação

A comparação é feita chamada a chamada, com as mesmas funções do histórico atual, e depois somada por provedor e mês, modelo e projeto. Uma perda não é compensada por um ganho igual. O orçamento é comparado à parte, pelo mês do fim. Os meses são em UTC.

| Código | Significado |
| --- | --- |
| `chat`, `group_chat`, `suggestions`, `cli` | Fora do escopo da leitura antiga |
| `source_removed` | A tarefa ou conversa foi apagada, mas o consumo ficou no registro ou em um espelho |
| `usage_completed` | Uso tardio ou de um espelho, que a execução não tinha |
| `facts_completed` | Provedor, modelo ou projeto completado por um espelho ou pelo registro |
| `project_moved` | A conversa mudou de projeto; o registro mantém o da chamada |
| `undated` | Chamada sem início nem fim, datada pela última alteração |
| `invalid_total` | Total que o contrato recusa, mas o orçamento antigo soma |

`missing` (ausente) e `divergent` (divergente) não têm explicação e reprovam a conferência, assim como qualquer importação pendente. `dates` conta as chamadas que o histórico e o orçamento põem em dias ou meses diferentes. `withoutTotal` conta as que não têm total conhecido.

## Leituras unificadas e orçamentos

### Inventário das leituras

| Leitura | Fonte legada | Unificada a partir de |
| --- | --- | --- |
| Execuções e consumo | `executions` e os JSON da coordenação | `history` |
| Consumo local nos cartões de provedores | `executions` | `history` |
| Orçamento diário do cartão e Automático | `executions` encerradas hoje | `budget` |
| Reserva das automações | Cota da conta e orçamento diário do cartão | `budget` |
| Alertas e bloqueios por escopo | Não existiam | `budget` |

A cota da conta e os créditos vêm sempre do provedor, em qualquer estágio. `eleazar consumption inspect --json` lista este inventário com o estágio atual.

### Estágios

| Estágio | O que muda |
| --- | --- |
| `legacy` (padrão) | Nada. Nenhuma tabela é criada e nenhuma leitura muda |
| `history` | O histórico e os cartões leem `consumption_records`. Os orçamentos aparecem como prévia e não bloqueiam |
| `budget` | Orçamentos, alertas e bloqueios também usam o registro, com o chat incluído |

```powershell
eleazar consumption compare             # leitura antiga e nova, por período, sem alterar nada
eleazar consumption activate history    # 1º passo
eleazar consumption activate budget     # 2º passo
eleazar consumption deactivate budget   # volta ao estágio history
eleazar consumption deactivate          # volta ao legado
```

- **Condições para ativar:** Eleazar fechado, nenhuma importação pendente e reconciliação aprovada, conferida de novo na mesma transação da ativação. Senão, o comando recusa com `data_in_use`, `not_reconciled` ou `stage_order`.
- **Só pelo terminal:** a tela e a API leem o estágio e editam orçamentos, mas não ativam nada.
- **Volta:** só troca o estágio. Registros, orçamentos e fontes antigas ficam como estão, e as leituras legadas voltam a valer.
- **Esquema:** a ativação não muda a [versão](#versão-do-esquema). O estágio e os orçamentos ficam em `consumption_settings`, criada na primeira ativação ou no primeiro orçamento salvo.
- **Configuração ilegível:** os envios são recusados, em vez de liberados. `deactivate` a substitui e descarta os orçamentos ilegíveis.

### Orçamentos

Ficam em **Orquestração → Orçamentos** (`#/orchestration?view=budgets`), com aviso de que o chat está incluído. Um alerta aparece em todas as telas quando um limite é atingido.

- **Orçamento do cartão:** o limite diário de cada provedor vira um orçamento do escopo provedor. No estágio `budget`, ele inclui o chat e **bloqueia também a escolha manual**, no percentual de bloqueio, e não em 100%.
- **Antes do envio:** tarefas, automações, coordenações, chat, grupos, sugestões e CLI conferem todos os orçamentos do escopo. A recusa identifica o orçamento. Só o Automático pode tentar uma alternativa e apenas quando há prova de que nenhum pedido foi enviado.
- **Em andamento:** uma chamada iniciada não é interrompida. Na coordenação, os turnos seguintes são recusados.
- **Automações:** vale o mais restritivo entre o bloqueio e a reserva da automação.
- **CLI:** `ELEAZAR_CLI_CONSUMPTION=off` não grava e também não confere orçamentos.
- **Créditos extras:** aparecem no cartão quando a conta do Codex os informa, e nunca entram no orçamento.

### Reservas por turno

No estágio `budget`, o host confere cada orçamento aplicável antes de iniciar uma tarefa, uma automação ou um turno de coordenação. A conta considera o uso local já registrado, as reservas em andamento e a previsão do novo envio. O limite é o percentual de bloqueio. Se uma automação exigir uma margem maior, ela também vale enquanto a reserva estiver ativa. A leitura da cota da conta continua separada.

O host usa o percentil 90 dos últimos 100 totais conhecidos de chamadas concluídas da mesma origem, provedor, modelo, projeto e automação. Exige um modelo identificado e pelo menos três amostras. Uma estimativa pode errar. Sem base suficiente, um turno pode começar sozinho naquele orçamento. Se outra chamada já ocupar a margem e uma das estimativas faltar, o envio simultâneo é recusado.

Ao aprovar uma coordenação, o host soma as previsões disponíveis das subtarefas, escritas, revisões e consolidação em cada escopo. Se a soma ultrapassar o limite, o plano continua em rascunho. A prévia não reserva o plano inteiro. Quando falta histórico para turnos paralelos que dividem um orçamento, o plano roda em sequência. O planejamento por modelo e cada turno, inclusive a consolidação, fazem sua própria reserva imediatamente antes do envio. Uma recusa posterior preserva as respostas recebidas. O host não retoma uma execução parcial por conta própria.

Em **Orquestração → Orçamentos**, as reservas aparecem separadas do consumo. Em `GET /api/control-room/consumption`, cada orçamento com reservas inclui `pending` com `calls`, `estimatedTokens` (nulo se nenhuma estimativa existir) e `withoutEstimate`. Só o uso medido entra em `used`, alertas e histórico. O motivo da recusa acompanha o turno ou a automação.

As reservas existem na memória de um único host e são liberadas ao terminar, falhar ou cancelar, e antes da troca segura de provedor. Na reabertura, as execuções interrompidas seguem a recuperação habitual, sem reenviar solicitações. Outros processos, CLI, chat, grupos e sugestões não participam dessa reserva. Respostas acima da previsão, informações tardias ou ausentes e chamadas externas ao host podem ultrapassar a margem.

## Validação e benchmark

### Validação operacional sintética

Na raiz do repositório, após instalar as dependências, execute os dois comandos. Cada um cria e remove seu próprio diretório temporário. Nenhum aceita o caminho de um banco do operador nem inicia provedores. Omitir `--json` produz uma saída para leitura no terminal.

```powershell
npm run validate:operations -- --json
npm run benchmark:budget -- --calls 10000,100000 --iterations 5 --json
```

1. Confira `ok: true` e as 13 verificações de `validate:operations`. O roteiro importa duas vezes as mesmas 400 execuções, compara os totais legados e unificados e simula o ranking duas vezes, sem chamadas a adaptadores. O orçamento comporta uma reserva. Duas tentativas competem pela mesma margem, uma entra e a liberação repetida não cria saldo.
2. O roteiro fecha a conexão com uma reserva e uma chamada sintética em aberto. Ao reabrir, verifica interrupção idempotente, contabilização única do uso tardio, nova conciliação e integridade do SQLite. O fechamento simula a perda do estado em memória. Não reproduz uma falha do sistema operacional ou uma interrupção física de disco.
3. Em `benchmark:budget`, confira `parity: true` por volume. Cada ciclo reserva um turno, lê os orçamentos, testa outra chamada sem histórico e libera a reserva. O script exige igualdade da resposta e redução das consultas à tabela `consumption_records`. Uma divergência encerra o comando com erro. Os tempos são medianas em milissegundos por ciclo. As consultas são contadas no conjunto das iterações.

| Cenário | Interpretação |
| --- | --- |
| `uncached` | Transação de leitura sem reaproveitamento. Repete as cinco consultas da versão anterior e inclui o custo da transação. |
| `fresh` | Nova instância por ciclo, na mesma conexão. A primeira leitura calcula as somas. O restante do ciclo pode reaproveitá-las. |
| `reused` | Mesmo host após aquecimento e sem novas escritas. As reservas são adquiridas e liberadas em cada ciclo. |

Na execução local com Windows e Node 24.14.1, a mediana antes da mudança foi de 39,612 ms com 10 mil chamadas e 742,290 ms com 100 mil, em cinco ciclos com o mesmo host. A rodada final confirmou paridade entre os três cenários nos dois volumes, com cinco iterações por cenário.

| Chamadas | Sem cache | Instância nova | Com reuso |
| ---: | ---: | ---: | ---: |
| 10.000 | 40,565 ms | 16,307 ms | 0,450 ms |
| 100.000 | 745,821 ms | 323,09 ms | 0,547 ms |

As consultas de configuração e de versão do banco continuam ocorrendo. A comparação serve para leituras repetidas e não mede a latência de uma execução de modelo.

O host guarda um conjunto de somas por conexão e até 128 estimativas por vez. Os limites do calendário local e os indicadores SQLite `total_changes()` e `data_version` identificam mudanças de período e escritas na conexão local ou em outra conexão. Dentro de uma transação as leituras são refeitas, inclusive durante gravações que podem ser revertidas. Alterações frequentes, mesmo em outras tabelas, reduzem o reaproveitamento. Configuração, reservas e motivos de recusa são recalculados. Esse reaproveitamento não muda o esquema.

### Validar em uma cópia do banco real

Feche o Eleazar por completo, inclusive na bandeja, e execute na raiz do repositório:

```powershell
npm run validate:consumption -- --source "$env:APPDATA\Eleazar\.eleazar"
```

1. Copia o banco e o WAL como bytes. O SQLite nunca abre a origem, e a cópia é recusada se algo mudar durante a leitura.
2. Gera, a partir dessa cópia, um backup SQLite completo em `validacao-local\consumo-*\original`, somente leitura e ignorado pelo Git.
3. Em outra cópia, migra o esquema se preciso, sem a recuperação do host. Depois simula, importa com uma interrupção proposital, retoma, repete e concilia.
4. Confere a integridade, o conteúdo de todas as tabelas de origem, os registros anteriores, o backup e a origem, e mostra métricas e tempos.
5. Na cópia de trabalho, percorre os estágios: confirma que a ativação é recusada antes da importação, compara histórico, filtros e cartões com o registro, simula um orçamento que bloqueia e volta ao legado, com as leituras iguais às de antes.
6. Apaga a cópia de trabalho. Use `--keep-copy` para mantê-la, `--output` para outra pasta privada e `--json` para automação.

O backup contém dados privados e fica no disco até você apagá-lo. Os anexos não são copiados, então ele não substitui o [backup completo](INSTALACAO.md#backup-antes-de-atualizar).

**Resultado da 9.2,** informado pelo mantenedor: aprovada nas 11 verificações da época, incluindo WAL, integridade, interrupção e repetição. O banco original ficou intacto, e nenhuma migração foi feita em produção.

**Resultado da 9.3,** informado pelo mantenedor: a cópia isolada da amostra real da 9.2 passou nas 23 verificações. O histórico foi de 7 para 10 chamadas, incluindo 3 do chat. Os 14 filtros, o bloqueio simulado e a reversão foram aprovados. A importação e a ativação em produção (9.3.6) foram depois confirmadas localmente pelo mantenedor.

### Benchmark sintético

`npm run benchmark:consumption-history -- --json` usa só dados sintéticos. Ele mede as leituras antes e depois da importação, e cada passo dela. Desde a 9.3, mede também as mesmas leituras em cada estágio (`legacy`, `history` e `budget`), a ativação e a volta.

Resultado da 9.2, informado pelo mantenedor, com o conjunto `full` (12.500 chamadas), 10 iterações, Windows e Node v24.14.1:

| Medida | Antes | Depois |
| --- | --- | --- |
| Leitura do histórico | 103,81 ms | 99,82 ms |
| Leitura do orçamento | 58,18 ms | 59,02 ms |
| Leitura do registro novo | 0,07 ms (vazio) | 93,11 ms (populado) |
| Tamanho do banco | 46,97 MiB | 52,74 MiB |

| Passo | Tempo |
| --- | --- |
| Simulação | 344,47 ms |
| Importação, sem o backup físico | 1.853,47 ms |
| Importação repetida | 450,74 ms |
| Reconciliação | 570,94 ms |

Os números não indicam ganho geral: nessa medição, o histórico e o orçamento usavam as fontes antigas, e o banco cresce com a importação. Em uso real, o backup acrescenta tempo à importação.

Resultado da 9.3, informado pelo mantenedor, com 12.500 chamadas sintéticas:

| Medida | `legacy` | `budget` |
| --- | --- | --- |
| Histórico completo | 64,38 ms | 70,20 ms |
| Cartões | 37,51 ms | 13,81 ms |
| Verificação antes do envio | 0,03 ms | 2,70 ms |

Nessa medição, os cartões ficaram mais rápidos; o histórico completo e a verificação antes do envio ficaram mais lentos.

## Plano de migração sem perda

Os passos 1 a 3 foram implementados na etapa 9.1, com [validação automatizada concluída](roadmap.md). Os passos 4 e 5 foram implementados na 9.2, com testes automatizados e [validação em cópia isolada](#validar-em-uma-cópia-do-banco-real) aprovados. A troca das leituras, no passo 6, foi implementada na 9.3, desligada por padrão, com testes automatizados e validação em cópia isolada aprovados. A importação e a ativação em produção (9.3.6) foram confirmadas localmente pelo mantenedor. O passo 7 é uma regra permanente desta etapa.

1. **Fechar as lacunas de captura:** passar `onUsage` no grupo, ler o uso das APIs, guardar o das sugestões e da CLI, e ler o cache gravado. Vale só para chamadas novas.
2. **Criar a tabela:** uma migração aditiva, com `id` como chave única e sem exclusão em cascata a partir de tarefas ou conversas. Exige [backup](INSTALACAO.md#backup-antes-de-atualizar), porque o banco não volta à versão anterior.
3. **Gravar em paralelo:** o registro novo entra na mesma transação do resultado original. As colunas e os JSON atuais continuam sendo gravados.
4. **Importar o histórico:** converter execuções, automações, coordenações e mensagens com as funções deste contrato, passar por `mergeConsumption` e gravar por `id`. Pode ser interrompido e repetido. O que não foi informado continua `null`.
5. **Conferir:** comparar, por provedor e período, chamadas, totais e quantidade sem medida entre a leitura antiga e a nova. O chat e os grupos são diferenças esperadas.
6. **Trocar as leituras:** só depois da conferência, primeiro o histórico e depois o orçamento. Incluir o chat aumenta o consumo contado, então a mudança precisa ser avisada na tela.
7. **Manter as fontes antigas:** nenhuma coluna ou JSON é removido nesta etapa. Para desistir, basta voltar às leituras antigas.

O que já foi apagado ou nunca foi gravado não pode ser recuperado, e não será estimado.

## Limites desta entrega

- As telas e os orçamentos só leem `consumption_records` depois da ativação. O histórico anterior só entra quando o operador executa `migrate`.
- O orçamento conta o que já terminou e foi informado. Chamadas simultâneas, em andamento ou sem total podem ultrapassar o limite antes do bloqueio.
- Um turno de coordenação recusado no meio da rodada é registrado como falha sem consumo informado, embora nada tenha sido enviado, e conta em "sem total".
- O cartão de provedores pode levar até 60 segundos para refletir um consumo novo. O bloqueio lê o banco na hora.
- Os créditos do Codex ainda não foram conferidos em uma resposta real. Um formato desconhecido aparece como não informado.
- Uma resposta antiga cortada por um reinício só é reconhecida como interrompida pelo texto que o host grava. Com outro texto, ela entra como falha.
- As respostas do grupo passam a ter uso e, na API, modelo. A tela de chat já exibia esses dados quando existiam, então eles aparecem sem mudança na interface.
- Uma tarefa que falha na conferência feita depois do turno agora mantém o uso também em `executions.usage_json`. Ele entra no orçamento diário, que antes o ignorava.
- Uma chamada da CLI encerrada à força fica `running` até o próximo início do host. No `run`, o primeiro Ctrl+C cancela e espera o agente; o segundo encerra o processo.
- Os testes automatizados usam dados simulados e bancos temporários: `tests/consumption.test.ts`, `tests/consumption-recording.test.ts`, `tests/consumption-history.test.ts`, `tests/consumption-reading.test.ts` e os dos adaptadores. Nenhum deles usa API paga nem banco real. A validação da 9.2 com dados reais ocorreu só em uma cópia isolada.

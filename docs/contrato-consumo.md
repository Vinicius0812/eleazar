# Contrato de consumo

Inventário do consumo, contrato único em `src/core/consumption.ts` e plano de migração (etapa 9.0), com a gravação das chamadas novas na tabela `consumption_records` (etapa 9.1). O histórico, as rotas e o orçamento ainda usam as fontes antigas, e nada bloqueia chamadas.

## Inventário por operação

Toda operação abaixo que envia prompt também grava em `consumption_records`, exceto o benchmark e os smokes. A tabela mostra as fontes antigas, que continuam valendo para as leituras atuais.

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
- O histórico atual ainda não mostra o cache gravado. Por isso, nele, entrada, saída e cache lido podem somar menos que o total.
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

## Decisões aprovadas para as próximas entradas

Nenhuma está implementada: a 9.1 só grava.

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

**A definir antes dos bloqueios:** fuso e início da semana e do mês, data que vale para o período (início ou fim da chamada) e tratamento de chamadas sem total. Os limites atuais do roteador, 80% e 100%, também precisam ser conciliados com os novos.

## Gravação

- **Tabela:** `consumption_records`, criada vazia pela migração 6, tem `id` único, índices por data, provedor, projeto, Área e automação, e nenhuma chave estrangeira. Guarda só identificadores, estado, datas e números.
- **Transação:** em tarefas, automações, coordenação e chat, o registro entra na mesma transação do resultado. Se um falha, o outro também não é gravado.
- **Chamadas sem resultado próprio:** sugestões e CLI gravam um registro `running` antes do envio e o fecham com o mesmo `id`. Se essa gravação falha, há um aviso e a chamada continua, sem nova tentativa de gravar.
- **Reinício:** o que ficou aberto vira `interrupted`. Uma chamada da CLI ainda em andamento corrige o próprio registro ao terminar.

### Pasta de dados da CLI

`run`, `probe --send-prompt` e `cross-review` gravam no banco de `ELEAZAR_CONTROL_ROOM_DATA_DIR` ou, sem ela, em `.eleazar` da pasta atual.

| Situação | Comportamento |
| --- | --- |
| Banco existente e atualizado | Grava, mesmo com o host aberto |
| Banco de versão anterior ou mais nova | Avisa e não grava. A CLI nunca migra o banco |
| Sem banco e sem a variável | Avisa e não cria nada, para não sujar o repositório atual |
| Sem banco, com a variável definida | Cria o banco na pasta indicada |
| `ELEAZAR_CLI_CONSUMPTION=off` | Não grava. Use em simulações e benchmarks |

Os avisos saem em `stderr` e não alteram `--json`. Os testes usam bancos temporários, e os benchmarks do repositório não passam pela CLI principal nem abrem o banco habitual.

## Plano de migração sem perda

Os passos 1 a 3 foram implementados na etapa 9.1, com [validação automatizada concluída](roadmap.md). A importação e a reconciliação (passos 4 e 5) são a etapa 9.2, pendente, assim como os demais.

1. **Fechar as lacunas de captura:** passar `onUsage` no grupo, ler o uso das APIs, guardar o das sugestões e da CLI, e ler o cache gravado. Vale só para chamadas novas.
2. **Criar a tabela:** uma migração aditiva, com `id` como chave única e sem exclusão em cascata a partir de tarefas ou conversas. Exige [backup](INSTALACAO.md#backup-antes-de-atualizar), porque o banco não volta à versão anterior.
3. **Gravar em paralelo:** o registro novo entra na mesma transação do resultado original. As colunas e os JSON atuais continuam sendo gravados.
4. **Importar o histórico:** converter execuções, automações, coordenações e mensagens com as funções deste contrato, passar por `mergeConsumption` e gravar por `id`. Pode ser interrompido e repetido. O que não foi informado continua `null`.
5. **Conferir:** comparar, por provedor e período, chamadas, totais e quantidade sem medida entre a leitura antiga e a nova. O chat e os grupos são diferenças esperadas.
6. **Trocar as leituras:** só depois da conferência, primeiro o histórico e depois o orçamento. Incluir o chat aumenta o consumo contado, então a mudança precisa ser avisada na tela.
7. **Manter as fontes antigas:** nenhuma coluna ou JSON é removido nesta etapa. Para desistir, basta voltar às leituras antigas.

O que já foi apagado ou nunca foi gravado não pode ser recuperado, e não será estimado.

## Limites desta entrega

- Nenhuma tela, rota ou orçamento lê `consumption_records`, e nada do histórico anterior foi importado.
- As respostas do grupo passam a ter uso e, na API, modelo. A tela de chat já exibia esses dados quando existiam, então eles aparecem sem mudança na interface.
- Uma tarefa que falha na conferência feita depois do turno agora mantém o uso também em `executions.usage_json`. Ele entra no orçamento diário, que antes o ignorava.
- Uma chamada da CLI encerrada à força fica `running` até o próximo início do host. No `run`, o primeiro Ctrl+C cancela e espera o agente; o segundo encerra o processo.
- Os testes usam dados simulados e bancos temporários: `tests/consumption.test.ts`, `tests/consumption-recording.test.ts` e os dos adaptadores. Nenhuma API paga nem banco real foi usado na validação.

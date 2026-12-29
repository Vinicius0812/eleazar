# Contrato de consumo

Etapa 9.0: inventário do consumo, contrato único em `src/core/consumption.ts` e plano de migração. Nada aqui grava dados, muda rotas ou bloqueia chamadas. O inventário vem da leitura do código em 29/12/2026, sem abrir bancos nem chamar modelos.

## Inventário por operação

| Operação | Onde o consumo fica hoje | No histórico | No orçamento diário |
| --- | --- | --- | --- |
| Tarefa, retomada, nova tentativa e comparação | `executions.usage_json`, uma linha por tentativa | Sim | Sim |
| Automação | `executions.usage_json` e uma cópia em `automation_runs.usage_json` | Sim, como tarefa comum | Sim, uma vez |
| Subtarefa com escrita | `executions.usage_json`; a rodada só guarda o `executionId` | Sim | Sim |
| Subtarefa de texto | `results[].usage`, no JSON de `coordination_runs` | Sim | **Não** |
| Planejamento | `planning.usage`, no JSON de `coordinations` | Sim | **Não** |
| Revisão | `results[].review.usage`, em `coordination_runs` | Sim | **Não** |
| Consolidação | `consolidation.usage`, em `coordination_runs` | Sim | **Não** |
| Chat individual, de projeto, de Área e coordenador | `conversation_messages.usage_json` | **Não** | **Não** |
| Chat em grupo por CLI/ACP | Não gravado: `sendGroup` não passa `onUsage` ao agente | **Não** | **Não** |
| Chat em grupo por API | Não lido: `group-chat-http.ts` usa só o texto da resposta | **Não** | **Não** |
| Sugestão do editor e de commit | Descartado em `commit-suggestion.ts` | **Não** | **Não** |
| `eleazar run` | Só na saída `--json` | **Não** | **Não** |
| `eleazar probe --send-prompt` | Só no relatório | **Não** | **Não** |
| Revisão cruzada pela CLI | Só no resultado da rodada | **Não** | **Não** |
| Benchmark e smokes em `scripts/` | Só no relatório; usam banco temporário | **Não** | **Não** |

Não enviam prompt: `doctor`, `plan`, verificação de conexão, catálogo de modelos e leitura da cota. O grupo de demonstração não chama modelos. O uso feito no terminal do projeto ou fora do Eleazar não é visível.

## O que cada provedor informa

| Provedor e caminho | Entrada | Saída | Raciocínio | Cache lido | Cache gravado | Total |
| --- | --- | --- | --- | --- | --- | --- |
| Codex, ACP | Sem cache | Sim | Sim, já dentro da saída | Sim | Informado, mas descartado | Sim |
| Codex, revisão cruzada (SDK) | Não lido | Não lido | Não lido | Não lido | Não lido | Não lido |
| Claude, ACP | Sem cache | Sim, com o raciocínio | Não separado | Sim | Informado, mas descartado | Sim, com os dois caches |
| Claude, revisão cruzada (CLI) | Sem cache | Sim | Não separado | Sim | Só dentro do total | Calculado pelo adaptador |
| Antigravity e personalizados, ACP | Só o que a sessão informar; composição não confirmada | Idem | Idem | Idem | Descartado | Idem |
| OpenAI e Anthropic, API do grupo | Não lido | Não lido | Não lido | Não lido | Não lido | Não lido |

- As pontes instaladas do Codex e do Claude informam o uso **do turno**, não o acumulado da sessão, embora a descrição do tipo no ACP fale em sessão.
- `parseUsage`, em `acp-client.ts`, não lê `cachedWriteTokens`. Por isso, entrada, saída e cache lido podem somar menos que o total.
- A ponte do Claude conta só o agente principal no uso do turno. O consumo de subagentes pode ficar de fora.
- Só o Codex informa a cota da conta.

## Lacunas

1. **Falha, cancelamento e tempo esgotado:** quando a chamada ACP termina com exceção, o adaptador devolve o erro sem uso. O provedor pode ter consumido.
2. **Resultado tardio:** depois de cancelada ou interrompida, a execução não aceita mais o resultado. Um uso que chegue depois se perde. Na coordenação ocorre o mesmo após o fim do turno.
3. **Exclusões:** apagar uma tarefa remove as execuções. Apagar uma conversa remove mensagens e coordenações. O orçamento de hoje diminui junto. A cópia da automação sobrevive à exclusão da tarefa.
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

Nenhuma está implementada.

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

## Plano de migração sem perda

1. **Fechar as lacunas de captura:** passar `onUsage` no grupo, ler o uso das APIs, guardar o das sugestões e da CLI, e ler o cache gravado. Vale só para chamadas novas.
2. **Criar a tabela:** uma migração aditiva, com `id` como chave única e sem exclusão em cascata a partir de tarefas ou conversas. Exige [backup](INSTALACAO.md#backup-antes-de-atualizar), porque o banco não volta à versão anterior.
3. **Gravar em paralelo:** o registro novo entra na mesma transação do resultado original. As colunas e os JSON atuais continuam sendo gravados.
4. **Importar o histórico:** converter execuções, automações, coordenações e mensagens com as funções deste contrato, passar por `mergeConsumption` e gravar por `id`. Pode ser interrompido e repetido. O que não foi informado continua `null`.
5. **Conferir:** comparar, por provedor e período, chamadas, totais e quantidade sem medida entre a leitura antiga e a nova. O chat e os grupos são diferenças esperadas.
6. **Trocar as leituras:** só depois da conferência, primeiro o histórico e depois o orçamento. Incluir o chat aumenta o consumo contado, então a mudança precisa ser avisada na tela.
7. **Manter as fontes antigas:** nenhuma coluna ou JSON é removido nesta etapa. Para desistir, basta voltar às leituras antigas.

O que já foi apagado ou nunca foi gravado não pode ser recuperado, e não será estimado.

## Limites desta entrega

- O contrato ainda não é usado por nenhuma tela, rota, gravação ou orçamento.
- `usage-history.ts` só passou a exportar três itens que já existiam. O comportamento é o mesmo.
- Os testes em `tests/consumption.test.ts` usam dados simulados.

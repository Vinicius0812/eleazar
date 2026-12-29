# Consumo de tokens

Etapa 8.0.2: diagnóstico, benchmark e a opção de contexto reduzido nas automações do Codex, desligada por padrão.

## Diagnóstico do smoke 8.0.1

A chamada com `gpt-6-luna` informou 20.006 tokens de entrada, 5 de saída e total de 20.011.

- **Sem cache:** a ponte `codex-acp` 2.6.0 desconta o cache da entrada, mas não do total. Como 20.006 + 5 é exatamente o total, nada foi contado como cache. A entrada inteira foi processada como nova.
- **Pouco vem do Eleazar:** ele acrescenta ao pedido o título, a pasta e um parágrafo de regras, algumas centenas de caracteres. O projeto do smoke estava vazio.
- **O resto vem do Codex:** instruções de base, definições de ferramentas e o que a configuração do CLI carregar, como plugins, skills, MCP e `AGENTS.md` global. A divisão entre eles não foi medida, e nenhuma configuração pessoal foi lida.

## Medições de 29/12/2026

Informadas pelo mantenedor: Windows, Codex 0.155.1, `gpt-6-luna`, um turno por caminho, sem leitura de cache e com 5 tokens de saída em todos.

| Caminho | Entrada atual | Entrada `lean` | Diferença | Tempo atual | Tempo `lean` | Caracteres do prompt |
| --- | --- | --- | --- | --- | --- | --- |
| `cli` | 13.945 | 11.183 | -2.762 (-19,8%) | 6.042 ms | 3.361 ms | 91 |
| `acp` | 20.270 | 17.594 | -2.676 (-13,2%) | 4.129 ms | 3.116 ms | 91 |
| `eleazar` | 20.356 | 17.686 | -2.670 (-13,1%) | 5.157 ms | 4.332 ms | 426 |

- **ACP - CLI:** 6.325 tokens no atual e 6.411 no `lean`. **Eleazar - ACP:** 86 e 92.
- É uma amostra por caminho. Ela não mostra qual recurso causou a diferença, nem garante o mesmo ganho em outros pedidos, modelos, versões ou configurações. Os tempos também variam por rede e carga.
- As medições são anteriores à integração. Agora o benchmark usa o adaptador e o executor do produto, com a mesma lista de recursos.

### Smoke integrado com `--lean`

Informado pelo mantenedor: 29/12/2026 às 12:59, `gpt-6-luna`, uma chamada pelo `smoke-automations.ts`.

| Campo | Valor |
| --- | --- |
| Entrada | 17.683 |
| Saída | 5 |
| Cache lido | 0 |
| Total | 17.688 |
| `leanRecorded` | `true` |

A resposta foi `OK`, com uma única execução persistida e sem duplicidade. O projeto ficou intacto e a limpeza terminou. A entrada ficou próxima dos 17.686 tokens medidos no caminho `eleazar` com `lean`.

## Benchmark

`scripts/benchmark-consumption.ts` pede a mesma resposta `OK`, com o mesmo modelo, por até três caminhos:

| Caminho | O que executa |
| --- | --- |
| `cli` | O CLI oficial, sem o Eleazar |
| `acp` | O adaptador ACP em modo restrito |
| `eleazar` | Uma tarefa real, pelo mesmo executor restrito das automações, com SQLite temporário |

O `smoke-automations.ts` não foi usado porque também sobe a interface, espera o horário e reinicia o host. Nada disso muda o prompt.

```powershell
# Testes simulados, sem cota
npx vitest run tests/consumption-benchmark.test.ts

# Antes: três prompts, um por caminho
node --import tsx scripts/benchmark-consumption.ts --send-prompt --model gpt-6-luna

# Depois, com contexto reduzido: um prompt
node --import tsx scripts/benchmark-consumption.ts --send-prompt --model gpt-6-luna --path acp --variant lean
```

Compare a coluna `contexto` da linha `acp` nas duas rodadas. Para gastar menos, meça só esse caminho antes e depois, com dois prompts no total. `--json` imprime o relatório em uma linha.

- **Opt-in:** sem `--send-prompt`, nada é iniciado e o código de saída é `2`.
- **Limites:** um turno por caminho, 90 segundos por turno e nenhuma nova tentativa. O primeiro caminho sem medida encerra a rodada.
- **Cota:** vale a reserva de 15% das automações. Cota desconhecida é recusada, salvo com `--allow-unverified-quota`.
- **Dados:** cada caminho usa um repositório Git vazio em `.eleazar/probe-*`, removido no fim. Preferências do Eleazar e provedores personalizados não são lidos. O CLI usa o login e a configuração dele.
- **Saída:** números, códigos, modelo e versão do CLI. Resposta, caminhos, conta e mensagens de erro ficam de fora.
- **Interrupção:** `Ctrl+C` encerra os turnos ACP. O caminho `cli` termina sozinho ou no limite de 90 segundos.

## Como ler

- `contexto` é toda a entrada, com ou sem cache. É o número a comparar, porque a ordem dos caminhos afeta o cache.
- `semCache` e `cacheLido` mostram o que foi processado como novo e o que foi reaproveitado.
- **ACP - CLI** é o acréscimo do adaptador e da ponte. **Eleazar - ACP** é o acréscimo da tarefa.
- É uma amostra por caminho. Repita antes de tirar conclusões de diferenças pequenas.

## Provedores

| Provedor | `cli` | `acp` e `eleazar` |
| --- | --- | --- |
| Codex | `codex exec --json` | Sim |
| Claude | `claude --print --output-format json` | Sim, com `--allow-unverified-quota` |
| Antigravity | `unsupported`: nenhum comando que informe tokens foi confirmado | Só o que a sessão informar, com `--allow-unverified-quota`. `contexto` fica vazio, porque a composição do total não foi confirmada |

Para outro provedor, use `--provider claude` ou `--provider antigravity` e o id anunciado em `--model`. Sem uso informado, o resultado é `usage_missing`.

O CLI e o ACP não são idênticos: no Codex, a política de aprovação é `never` no CLI e a da ponte no ACP. O JSON do Claude não lista ferramentas usadas, então esse uso não é detectado no caminho `cli`. O nível de raciocínio é o padrão de cada caminho.

### Comparação por capacidades

Claude e Antigravity não foram medidos: eles não informam a cota da conta, e a reserva não foi contornada para isso.

| Capacidade no Eleazar | Codex | Claude | Antigravity |
| --- | --- | --- | --- |
| Modo restrito | `read-only`, do agente | Ferramentas de leitura, limitadas pelo Eleazar | `plan`, do agente |
| Contexto reduzido | Opcional | Não oferecido | Não oferecido |
| Cota da conta | Informada | Não informada | Não informada |
| Automação com os limites padrão | Executa com reserva livre | Pulada | Pulada |

Isso não indica qual provedor consome menos.

## Contexto reduzido

A variante `lean` virou uma [opção das automações do Codex](automations.md#contexto-reduzido), com a lista do que se perde e o que não muda. O benchmark, o adaptador e o executor usam a mesma lista de recursos, em `src/adapters/codex-runtime.ts`.

## Cache e reutilização

Cada disparo abre um processo e uma sessão novos. Nada foi mudado neste lote.

| Opção | Efeito | Mistura execuções? | Decisão |
| --- | --- | --- | --- |
| Cache automático do provedor | Pode reaproveitar o início repetido do contexto. O Eleazar não o controla e só mostra o que foi informado em `cacheRead`. Nas medições, foi zero | Não | Manter e observar |
| Retomar a sessão do disparo anterior | Traz de volta o histórico anterior, que também ocupa contexto | Sim | Descartada |
| Manter o processo do agente aberto | Poderia reduzir a inicialização. Não há evidência de que reduza tokens, e perde o encerramento a cada turno | Risco | Não adotar |
| Pular a análise quando nada mudou | Evita a chamada inteira, mas exige definir "nada mudou"; pedidos que dependem de data ou de dados externos não servem | Não | Candidata a um lote futuro, como opção |

Reordenar o texto do Eleazar tem pouco alcance: são 426 caracteres no benchmark, e a maior parte da entrada vem de fora dele.

## Situação

Etapa 8.0.2 concluída. `npm run check:all` aprovou 692 testes do núcleo e 360 da interface, e o [smoke integrado](#smoke-integrado-com---lean) passou, conforme informado pelo mantenedor.

# Validação dos provedores ACP reais

`eleazar probe` confere Codex, Claude Code e Antigravity com as contas já conectadas nos CLIs. O comando não faz login, não lê tokens nem arquivos `.env` e não grava no banco. Ele usa as preferências da pasta atual, como o `doctor`.

## Como executar

Na raiz do Eleazar, no PowerShell:

```powershell
npm run check
npm run build

# 1. Sem prompt: versão, conexão, login e modelos anunciados
node dist/src/cli.js probe --json

# 2. Com opt-in: um prompt mínimo por provedor autenticado (usa cota)
node dist/src/cli.js probe --send-prompt --json

# Um provedor por vez, com um modelo escolhido na lista `models` do passo 1
node dist/src/cli.js probe --provider codex --model "<id anunciado>" --send-prompt --json
```

Chame o arquivo compilado direto quando precisar do JSON: o `npm run` acrescenta um cabeçalho à saída. O código de saída é `0` quando `ok` é `true` e `1` nos demais casos. `Ctrl+C` interrompe o turno em andamento.

## O que o teste com prompt faz

- Roda um provedor de cada vez, com no máximo um prompt por provedor e nenhuma nova tentativa.
- Exige login confirmado e um modelo anunciado. Sem `--model`, usa só modelos cujo nome indica baixo custo (`haiku`, `mini`, `nano`, `flash` ou `lite`). Se nenhum for reconhecido, o provedor é pulado com `no_economical_model`.
- Pede o nível de raciocínio `low` quando a sessão o anuncia.
- Usa um repositório Git vazio em `.eleazar/probe-*`, removido no fim. A pasta temporária do sistema foi evitada porque o `agy` 1.5.9 editou nela sem pedir permissão.
- Recusa toda permissão, interrompe o turno na primeira ferramenta e confere se surgiu algum arquivo fora de `.git`.
- Encerra em 90 segundos no total ou 60 segundos sem atividade. A conexão sem prompt tem limite de 45 segundos.

Um turno interrompido pode já ter usado parte da cota. O terminal não conhece a cota restante da conta; confira esse valor no próprio CLI antes de usar `--send-prompt`.

## Saída JSON

`schemaVersion` só muda quando um campo deixa de ser compatível. A saída não inclui conta, plano, caminhos, texto da resposta nem mensagens originais dos CLIs.

| Campo | Conteúdo |
| --- | --- |
| `promptsEnabled`, `promptsSent`, `ok` | Opt-in, quantidade de turnos executados e resultado geral |
| `providers[].status` | `ready` (sem prompt), `passed`, `skipped`, `unavailable` ou `failed` |
| `providers[].reason`, `action` | Código estável e próxima ação sugerida |
| `providers[].compatibility` | Versão de referência, mínima, ponte e `coverage` |
| `providers[].models` | Modelos anunciados, com `economical` |
| `providers[].communication` | Modelo, duração, tokens, ferramentas, permissões recusadas e estado da pasta. `null` sem prompt |

`replyMatched: false` com `status: "passed"` indica que o modelo respondeu, mas não com um simples “OK”.

## Rodada real de 28/12/2026

Um prompt por CLI autenticado, executado pelo mantenedor. Os três responderam exatamente o esperado:

| Provedor | Versão do CLI | Modelo | Duração | `restriction` |
| --- | --- | --- | --- | --- |
| Codex | 0.155.1 | `gpt-6-luna` | 3.492 ms | `restricted_mode` |
| Claude Code | 2.1.358 | `haiku` | 4.469 ms | `tools_denied` |
| Antigravity | 1.6.4 | `gemini-4-neon` | 5.449 ms | `restricted_mode` |

Nos três, nenhuma ferramenta foi usada, a pasta temporária ficou inalterada e foi removida, e os processos foram encerrados. Na mesma data, `npm run check:all` aprovou 579 testes do núcleo e 333 da interface.

Limites desta rodada:

- É uma amostra por provedor, com um pedido só de texto. As durações não servem como benchmark.
- Nenhum uso de ferramenta não equivale a ferramentas bloqueadas. Em `restricted_mode` elas continuam existindo, e o pedido orientava o modelo a não usá-las.
- A conferência da pasta procura itens novos na raiz do repositório temporário, fora de `.git`. Ela não detecta leituras nem alterações em outros locais.
- O resultado vale para as versões e os modelos da tabela. Recusa de permissões, cancelamento, cota esgotada e tarefas longas não foram exercitados com modelos reais.
- `gpt-6-luna` e `gemini-4-neon` não têm nome reconhecido como econômico; para repetir, informe `--provider` e `--model`.

## Smoke multiagente do Claude

`scripts/smoke-claude-multiagent.ts` executa uma coordenação mínima com o Claude real. Já passou em uma [rodada real](#rodada-real-do-smoke-em-28122026). Para repetir, na raiz do Eleazar, no PowerShell:

```powershell
# Sem opt-in: explica o que faria e termina com código 2, sem abrir o CLI
node --import tsx scripts/smoke-claude-multiagent.ts

# Com opt-in: envia dois prompts mínimos (usa cota)
node --import tsx scripts/smoke-claude-multiagent.ts --send-prompts --json
```

1. O participante escolhe um número de seis dígitos e responde só com ele.
2. O coordenador recebe essa resposta e a consolida. O teste passa se a síntese repetir o número, que não aparece em nenhum outro texto enviado.

Os dois papéis usam o mesmo modelo, o que as regras da coordenação permitem. O script escolhe um Haiku anunciado; `--model "<id>"` troca o modelo.

- **Prompts:** no máximo dois, sem nova tentativa. Antes deles, o CLI é consultado sem prompt sobre versão, login, isolamento e modelos.
- **Ferramentas:** o caminho é o mesmo do grupo. A sessão abre sem ferramentas, MCP, plugins ou hooks, toda permissão é recusada e o primeiro evento de ferramenta interrompe o turno. O serviço é criado sem executor de escrita. A garantia é cooperativa, como descrito em [isolamento](isolamento-agentes.md#o-que-estes-controles-não-garantem).
- **Dados:** projeto vazio, SQLite e arquivos temporários ficam em uma pasta `eleazar-smoke-*`, removida no fim. O script não lê o banco do Eleazar, suas preferências, provedores personalizados nem `.env`. Por isso, um caminho de CLI configurado na interface é ignorado.
- **Login:** o script não faz login nem lê credenciais. O CLI oficial usa a sessão já conectada e pode atualizar os próprios arquivos fora da pasta temporária; o Eleazar não controla isso.
- **Tempo:** até 60 segundos por turno e 150 no total, mais a limpeza. `Ctrl+C` cancela e encerra os processos.

O código de saída é `0` quando tudo passa, `1` em falha e `2` sem opt-in. O JSON não inclui conta, caminhos nem respostas. `reason` traz o motivo: `unavailable`, `no_economical_model`, `model_unavailable`, `participant_failed`, `consolidation_failed`, `unexpected_answer`, `answer_not_used`, `timeout`, `interrupted`, `cleanup_failed` ou `error`. `promptsSent` conta os turnos iniciados, mesmo que o CLI tenha falhado antes do envio.

### Rodada real do smoke em 28/12/2026

Executada e informada pelo mantenedor, com o Claude Haiku nos dois papéis:

| Item | Resultado |
| --- | --- |
| Prompts enviados | 2 |
| Duração total | 31.170 ms |
| Resposta do participante entregue ao coordenador (`answerDelivered`) | `true` |
| Resposta usada na síntese (`answerUsed`) | `true` |
| Pasta temporária | Projeto intacto, pasta removida |
| Processos | Encerrados |

- É uma amostra única, só de texto. A duração não serve como benchmark.
- A garantia é cooperativa, não um sandbox do sistema operacional.
- Não houve validação real entre provedores: os dois papéis usaram o Claude. Escrita em Área e revisão reais também não foram exercitadas.

### Cenários não viáveis ou fora do smoke

| Cenário | Situação |
| --- | --- |
| Codex ou Antigravity no grupo, na coordenação, na revisão ou em Áreas | Bloqueados. Nenhum comprova a garantia exigida, e o smoke não a contorna |
| Coordenação real entre provedores diferentes | Inviável enquanto só o Claude for elegível |
| Um participante do grupo usar a resposta de outro na mesma rodada | O grupo responde em paralelo. A resposta só entra no histórico da rodada seguinte. Por isso, o smoke usa a coordenação |
| Revisor com o mesmo modelo do executor | Recusado pelas regras. Dois modelos do Claude funcionam |
| Escrita em Área e revisão com o Claude real | Possível, mas fora deste smoke, que não usa ferramentas. Cobertas com agentes simulados |
| Agente que usa ferramentas sem informar | Não é detectável por este teste. Exige contenção do sistema operacional |

## Cobertura de versões

| Provedor | Referência | Origem da referência |
| --- | --- | --- |
| Codex | 0.166.0 | Versão declarada pela ponte `codex-acp` 2.6.0 |
| Claude Code | 2.1.358 | Rodada real do [chat em grupo](chat-em-grupo-cli.md) via ACP |
| Antigravity | 1.5.9 (mínima 1.5.0) | Versão observada com `agy acp` |

`newer` e `older` são avisos de que a versão difere da referência. Apenas `unsupported` impede o uso.

As referências não mudaram com a rodada de 28/12/2026. Por isso, Codex 0.155.1 continua como `older` e Antigravity 1.6.4 como `newer`, embora ambos tenham respondido ao prompt mínimo.

## Modo restrito e nível de raciocínio

`run --restricted` escolhe a política mais restrita de cada adaptador e recusa todas as permissões. As tarefas do Control Room usam as mesmas políticas quando o [modo restrito](control-room.md#modo-restrito-e-nível-de-raciocínio) está ativo:

| Provedor | Política | Garantia |
| --- | --- | --- |
| Claude Code | Só `Read`, `Glob` e `Grep` | Lista de ferramentas definida pelo Eleazar |
| Codex | Modo `read-only` | Sandbox do Codex sem escrita e sem rede. Comandos, skills e servidores MCP da sua configuração continuam possíveis |
| Antigravity | Modo `plan` | Depende do `agy`. Ainda não há prova de que o modo impeça toda escrita |

O modo precisa ser anunciado e confirmado pela sessão antes do prompt. Caso contrário, o turno falha sem enviar nada. `run --effort <nível>` segue a mesma regra e informa os níveis disponíveis quando o pedido não existe.

## O que continua bloqueado

O chat em grupo e as tarefas de Área seguem restritos ao Claude:

- **Codex:** a ponte 2.6.0 oferece os modos `read-only`, `workspace-write`, `agent` e `agent-full-access`. Nenhum remove as ferramentas, e a sessão não informa quais estão ativas. A leitura também não fica limitada à pasta da Área.
- **Antigravity:** a ajuda de `agy acp --help`, conferida em 28/12/2026, confirma o sandbox de terminal, mas nenhuma opção comprovada de negar todas as ferramentas. O `agy` também já editou sem pedir permissão em pastas temporárias.

Passar no `probe` não libera esses modos, e a rodada de 28/12/2026 não alterou nenhuma capacidade. Para liberar, o provedor precisa oferecer uma sessão sem ferramentas que o Eleazar consiga verificar antes do prompt ou, no caso das Áreas, uma permissão verificável para cada leitura e escrita.

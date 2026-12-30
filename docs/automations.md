# Automações agendadas

Análises em horário marcado, executadas só enquanto o host do Control Room está aberto. No aplicativo desktop, fechar a janela encerra o host, salvo com a [opção de bandeja](INSTALACAO.md#bandeja-e-início-com-o-windows-opcional) ligada.

## Interface

Abra **Automações** no menu lateral ou em `#/automations`.

- **Nova automação** e **Editar** cobrem todos os campos, com prévia do próximo horário. A automação nasce desativada, e o projeto não muda depois.
- **Permitir execução com cota desconhecida** começa desligada e traz um aviso. Ligá-la grava `allowUnverifiedQuota`.
- **Pedir contexto reduzido** aparece só com o Codex escolhido e começa desligada. O aviso lista os recursos que a análise perde. Trocar de provedor desliga a opção.
- **Ativar**, **Pausar** e **Executar agora** ficam em cada automação. A execução manual pede confirmação e conta no limite diário.
- **Histórico** mostra a situação, o motivo de execuções puladas ou perdidas, o consumo informado, a cota lida e o link da rodada.
- A lista e o histórico aberto são relidos a cada 15 segundos. Uma edição sobre revisão antiga é recusada, e o formulário mantém o que foi digitado.

## API local

Base: `/api/control-room/automations`. Os tipos estão em `src/core/automations.ts` e `src/core/automation-schedule.ts`.

| Rota | Corpo | Resposta |
| --- | --- | --- |
| `GET /?projectId=` | | `200 AutomationView[]` |
| `POST /` | `name`, `projectId`, `directoryId`, `prompt`, `provider`, `schedule`; opcionais `description`, `model`, `lean`, `limits` | `201 AutomationView`, desativada |
| `GET /:id` | | `200 AutomationView` |
| `POST /:id` | `revision` e os campos alterados | `200 AutomationView` |
| `POST /:id/activate`, `POST /:id/pause` | `{}` | `200 AutomationView` |
| `POST /:id/run` | `{}` | `202 AutomationRun` |
| `GET /:id/runs?limit=&before=` | | `200 AutomationRun[]`, da mais nova para a mais antiga |

- `400`: dado inválido ou campo desconhecido. `404`: projeto ou automação inexistente. `409`: revisão antiga, execução em andamento, limite diário, manutenção ou horário único já passado.
- `provider` aceita `auto`, sem modelo fixo. `model` nulo usa o modelo padrão do provedor. Trocar só o provedor descarta o modelo anterior.
- `lean` (padrão `false`) pede contexto reduzido. `auto` responde `400`, e um provedor que não o oferece, `409`. Veja [contexto reduzido](#contexto-reduzido).
- `before` recebe o `id` da última execução já lida.
- O host anuncia a capacidade `automations`.

## Horários

| `type` | Campos, além de `timeZone` |
| --- | --- |
| `once` | `date` (`AAAA-MM-DD`), `time` (`HH:MM`) |
| `daily` | `time` |
| `weekly` | `weekday` (1 segunda a 7 domingo), `time` |
| `custom` | `weekdays`, `times` (até 24) |

- Horário inexistente na mudança de relógio avança pelo tamanho do salto. Horário repetido vale só na primeira vez.
- Cada instante é gravado antes do início, com restrição única no banco. Uma queda depois disso não o repete.
- O agendador confere a cada 15 segundos. Um horário anterior à abertura do host, ou visto com mais de 60 segundos de atraso, vira um registro `missed` com a quantidade em `missedCount`.

## Limites por automação

| Campo | Padrão | Faixa |
| --- | --- | --- |
| `maxRunsPerDay` | 5 | 1 a 100, no dia do fuso da automação; inclui disparos manuais |
| `maxConsecutiveFailures` | 3 | 1 a 20 |
| `minQuotaPercent` | 15 | 0 a 95 |
| `permissionTimeoutMinutes` | 5 | 1 a 60 |
| `allowUnverifiedQuota` | `false` | consentimento para consumir sem cota confirmada |

## Contexto reduzido

Com `lean`, o Codex inicia a rodada com estes recursos desligados: apps e conectores, plugins, navegador, uso do computador, múltiplos agentes, memórias e `js_repl`. Não use em pedidos que dependam deles.

- Vale para os disparos agendados e para **Executar agora**. Mensagens enviadas depois na mesma tarefa e os demais fluxos usam o contexto completo.
- Modo restrito, sandbox, aprovações, rede, login e hooks não mudam. O Eleazar também não altera MCP, skills nem `AGENTS.md`, mas o que vier de um plugin pode deixar de carregar.
- O evento `execution_settings` da rodada registra `lean: true`, e o detalhe mostra **Contexto reduzido pedido**. É o que o Eleazar pediu; o Codex não confirma o que desligou.
- O ganho varia e não é garantido. Veja as [medições](consumo-tokens.md#medições-de-29122026).

## Proteções

- Toda rodada da tarefa é restrita, inclusive mensagens enviadas depois pelo operador e mesmo com o projeto em modo padrão. Um perfil de autonomia no projeto impede a execução.
- A tarefa roda na pasta escolhida, sem criar branch nem worktree, e aguarda na fila comum quando a pasta está ocupada.
- A cota é lida antes de criar a tarefa e de novo antes do pedido, se a leitura tiver mais de 60 segundos.
- Recusa por cota, sobreposição ou limite diário fica como `skipped`. Encerramento do host fica como `interrupted`. Nenhum dos dois conta como falha.

## Validação operacional

`scripts/smoke-automations.ts` sobe o host e a interface reais com SQLite novo e projeto vazio, em uma pasta temporária própria. Na raiz do Eleazar, no PowerShell:

```powershell
# Reserva, cota desconhecida, sobreposição e duplicidade, com agentes simulados
npx vitest run tests/automations.test.ts tests/automation-schedule.test.ts

# Roteiro completo sem chamar modelos
node --import tsx scripts/smoke-automations.ts

# O mesmo roteiro com uma única chamada ao Codex (usa cota)
node --import tsx scripts/smoke-automations.ts --send-prompt --model gpt-6-luna

# A mesma chamada com contexto reduzido (usa cota)
node --import tsx scripts/smoke-automations.ts --send-prompt --lean --model gpt-6-luna
```

Com `--lean`, o roteiro confere que a automação guardou a opção e que o evento da rodada a registrou (`leanRecorded: true`). O consumo fica em `run.usage`. A opção exige `--send-prompt`.

Opções: `--model <id>` aceita qualquer modelo anunciado pelo Codex, com o id exato. Sem ele, só um modelo reconhecido como econômico é usado; se não houver, o roteiro para em `no_economical_model` antes do prompt. A opção `--observe-minutes <0 a 60>` muda a observação final (padrão 10) e `--json` imprime só o relatório na saída padrão.

1. Abra o endereço `#/automations` impresso e confira lista, formulário e histórico nos temas claro e escuro. A inspeção visual é manual.
2. O script cria uma automação única para um minuto entre 60 e 120 segundos à frente, reinicia o host e confere que ela voltou igual.
3. No horário real, confere o resultado. Depois reinicia de novo, espera mais de um ciclo do agendador e confere que nada se repetiu.
4. Pressione Enter para encerrar. O script fecha os processos que abriu e remove só a própria pasta.

| Modo | Aprovado quando |
| --- | --- |
| Sem `--send-prompt` | O disparo do Claude fica `skipped` com `quota_unverified`, sem tarefa nem execução |
| Com `--send-prompt` | Há uma execução `completed` no modelo escolhido, com cota confirmada, modo restrito, evento final `completed`, resposta `OK` e nenhuma ferramenta registrada |
| Ambos | `persistedAcrossRestart`, `noDuplicateAfterRestart`, `projectUntouched`, `processesEnded` e `temporaryFolderRemoved` são `true`, e o código de saída é 0 |

- **Cota:** a reserva de 15% e a recusa de cota desconhecida ficam no padrão. Com pouca cota, o resultado é `quota_blocked`, sem envio e sem nova tentativa. A recusa por reserva é comprovada pelos testes simulados.
- **Prazos:** 8 minutos até o fim das conferências e 2 minutos para o turno. O tempo de observação é separado.
- **Interface:** usa a porta 4173 ou, se ocupada, a 5173, as únicas origens aceitas pela API. Para apontar outra cópia ao host sintético, defina `VITE_CONTROL_ROOM_API` com o endereço `Host sintético` impresso antes de iniciar o Vite.
- **Isolamento:** banco, preferências e provedores personalizados do Eleazar não são lidos. O login do CLI é o da máquina, e `ELEAZAR_CODEX_PATH` é respeitado. Ações feitas na interface durante o smoke são reais, inclusive **Executar agora** e o chat.

### Resultados em 28/12/2026

Informados pelo mantenedor, no Windows:

| Verificação | Resultado |
| --- | --- |
| Rodadas `no_prompt` das 18:22 e 18:27 | Aprovadas: `quota_unverified`, zero execuções, persistência antes do horário, nenhuma duplicidade após o reinício, processos encerrados e pasta temporária removida |
| Lista nos temas claro e escuro | Aprovada |
| Formulário aberto direto em `#/automations` | Mostrava só **Automático**. Após a correção, a conferência visual foi aprovada: Automático, Codex, Claude Code e Antigravity, com o seletor de modelos do Codex |
| `--send-prompt` sem `--model` | Parou em `no_economical_model`, sem enviar prompt. O Codex anunciou `gpt-6-luna` |
| Chamada real com `--send-prompt --model gpt-6-luna`, às 20:19 (America/Sao_Paulo) | Aprovada: uma execução em modo restrito, com cota verificada, resposta `OK` vista no detalhe e nenhum evento de ferramenta ou permissão registrado |
| Consumo informado na chamada real | 20.006 tokens de entrada e 5 de saída, total de 20.011. A causa do volume de entrada não foi apurada |
| Reinício e limpeza na chamada real | Aprovados: persistência antes do horário, nenhuma duplicidade após o reinício, projeto intacto, processos encerrados e pasta temporária removida |
| `npm run check:all` | Aprovado: 679 testes do núcleo, 358 da interface e builds |

## Limites conhecidos

- Só o Codex informa a cota da conta. Claude e Antigravity são pulados até que `allowUnverifiedQuota` seja ligado. O orçamento diário, quando existe, também precisa respeitar a reserva. Com os [orçamentos unificados](contrato-consumo.md#orçamentos) ativos, isso vale para todos os que alcançam a automação, e prevalece a regra mais restritiva.
- No Claude, o Eleazar limita as ferramentas à leitura. No Codex e no Antigravity, a garantia é o modo restrito do próprio agente (`read-only` e `plan`), confirmado pela sessão.
- O adaptador ACP recusa na hora qualquer permissão em turno restrito. O prazo de 5 minutos é uma segunda barreira, para adaptadores que encaminhem o pedido.
- Não há exclusão de automações. O resultado aparece no histórico em até 15 segundos depois do fim da tarefa.

# Automações agendadas

Análises em horário marcado, executadas só enquanto o host do Control Room está aberto.

## Interface

Abra **Automações** no menu lateral ou em `#/automations`.

- **Nova automação** e **Editar** cobrem todos os campos, com prévia do próximo horário. A automação nasce desativada, e o projeto não muda depois.
- **Permitir execução com cota desconhecida** começa desligada e traz um aviso. Ligá-la grava `allowUnverifiedQuota`.
- **Ativar**, **Pausar** e **Executar agora** ficam em cada automação. A execução manual pede confirmação e conta no limite diário.
- **Histórico** mostra a situação, o motivo de execuções puladas ou perdidas, o consumo informado, a cota lida e o link da rodada.
- A lista e o histórico aberto são relidos a cada 15 segundos. Uma edição sobre revisão antiga é recusada, e o formulário mantém o que foi digitado.

## API local

Base: `/api/control-room/automations`. Os tipos estão em `src/core/automations.ts` e `src/core/automation-schedule.ts`.

| Rota | Corpo | Resposta |
| --- | --- | --- |
| `GET /?projectId=` | | `200 AutomationView[]` |
| `POST /` | `name`, `projectId`, `directoryId`, `prompt`, `provider`, `schedule`; opcionais `description`, `model`, `limits` | `201 AutomationView`, desativada |
| `GET /:id` | | `200 AutomationView` |
| `POST /:id` | `revision` e os campos alterados | `200 AutomationView` |
| `POST /:id/activate`, `POST /:id/pause` | `{}` | `200 AutomationView` |
| `POST /:id/run` | `{}` | `202 AutomationRun` |
| `GET /:id/runs?limit=&before=` | | `200 AutomationRun[]`, da mais nova para a mais antiga |

- `400`: dado inválido ou campo desconhecido. `404`: projeto ou automação inexistente. `409`: revisão antiga, execução em andamento, limite diário, manutenção ou horário único já passado.
- `provider` aceita `auto`, sem modelo fixo. `model` nulo usa o modelo padrão do provedor. Trocar só o provedor descarta o modelo anterior.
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

## Proteções

- Toda rodada da tarefa é restrita, inclusive mensagens enviadas depois pelo operador e mesmo com o projeto em modo padrão. Um perfil de autonomia no projeto impede a execução.
- A tarefa roda na pasta escolhida, sem criar branch nem worktree, e aguarda na fila comum quando a pasta está ocupada.
- A cota é lida antes de criar a tarefa e de novo antes do pedido, se a leitura tiver mais de 60 segundos.
- Recusa por cota, sobreposição ou limite diário fica como `skipped`. Encerramento do host fica como `interrupted`. Nenhum dos dois conta como falha.

## Limites conhecidos

- Só o Codex informa a cota da conta. Claude e Antigravity são pulados até que `allowUnverifiedQuota` seja ligado. O orçamento diário, quando existe, também precisa respeitar a reserva.
- No Claude, o Eleazar limita as ferramentas à leitura. No Codex e no Antigravity, a garantia é o modo restrito do próprio agente (`read-only` e `plan`), confirmado pela sessão.
- O adaptador ACP recusa na hora qualquer permissão em turno restrito. O prazo de 5 minutos é uma segunda barreira, para adaptadores que encaminhem o pedido.
- Não há exclusão de automações. O resultado aparece no histórico em até 15 segundos depois do fim da tarefa.

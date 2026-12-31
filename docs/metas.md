# Metas

Cadastro de metas da entrada 10.1: objetivo, critérios de pronto, escopo, limites obrigatórios e histórico. **Nada é executado.** Não há tela, planejamento, aprovação, execução, conclusão nem reserva pela API, e nenhuma rota cria tarefas ou chama provedores.

Os tipos estão em `src/core/goal-types.ts`, as regras em `src/core/goal.ts` e `src/core/goal-state.ts`, e o serviço em `src/control-room/goals.ts`.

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
- **Edição:** só em `draft`, e sem trocar de projeto. Um prazo vencido pode ser corrigido na edição.
- **Arquivamento:** só depois de encerrada. Nada é apagado, e não há como desarquivar.
- **Concorrência otimista:** toda gravação aumenta `revision`. Uma `expectedRevision` antiga responde `409` e não altera nada; leia a meta de novo antes de repetir.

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

Um critério `command` guarda executável e argumentos, sem shell. Nesta entrega ele é só registrado e nunca roda. **Não escreva senhas ou tokens** em nenhum campo: tudo fica no SQLite local, no histórico e nos backups.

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

## Ensaio da migração em uma cópia

A [migração 7](contrato-consumo.md#versão-do-esquema) não tem volta. Antes de abrir o código novo com seus dados:

1. Feche o Eleazar por completo, inclusive na bandeja.
2. Faça o [backup](INSTALACAO.md#backup-antes-de-atualizar) e guarde-o fora da pasta de dados. **O ensaio não cria backup.**
3. Na raiz do repositório, execute:

```powershell
npm run check
npm run validate:goals -- --source "$env:APPDATA\Eleazar\.eleazar"
```

Use `--json` para automação. O código de saída é 0 só quando todas as verificações passam.

- **Origem:** o banco e o WAL são lidos como bytes; o SQLite nunca abre a origem. O ensaio recusa a cópia se algo mudar durante a leitura e compara a origem de novo no fim.
- **Versão:** só aceita um banco na versão 6. Em outra, para com `schema_unexpected`.
- **Verificações:** integridade, conteúdo das tabelas antes e depois, cadastro de uma meta sintética, recusas, revisão antiga, reinício, histórico e nenhuma mudança em consumo, tarefas ou outras tabelas.
- **Saída:** só números e nomes fixos, sem caminhos, ids ou textos do banco.
- **Privacidade:** a cópia contém dados privados e fica em uma pasta `eleazar-ensaio-metas-*` do diretório temporário, removida no fim, em falha e com Ctrl+C. Se o processo for morto à força, apague essa pasta manualmente. Os anexos não são copiados.

O ensaio não prova o comportamento do host aberto nem do aplicativo instalado.

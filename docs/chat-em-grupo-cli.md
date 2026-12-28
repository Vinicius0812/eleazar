# Chat em grupo via CLI/ACP: critérios de liberação

O modo usa o login oficial que o CLI já reconhece. A disponibilidade depende do suporte a uma sessão de texto isolada. O estado “Pronto” na tela Provedores por si só é insuficiente.

- Cada participante recebe uma sessão nova sem projeto ou diretórios extras. O envio requer confirmação da mensagem comum, atribuição e histórico compartilhado. Apenas o histórico CLI da mesma conversa entra no contexto, até 12 mensagens concluídas de 1.500 caracteres cada, incluindo atribuições e respostas anteriores. Conversas individuais, grupos de demonstração e de API, anexos e respostas interrompidas ficam de fora.
- Antes de enviar, a integração deve conseguir excluir ferramentas, MCP, plugins, skills, memória e permissões herdadas. Uma pasta temporária, o modo somente leitura ou negar pedidos de permissão não comprovam isso por si só.
- Uma falha de autenticação, capacidade ou isolamento bloqueia aquele envio sem trocar para API, Chat normal ou outro provedor. Nunca aproveitar a sessão de uma tarefa de código.
- A rodada aceita de um a três pares distintos de provedor e modelo. As respostas são paralelas e identificadas por mensagem. Uma menção direciona a rodada a todos os modelos selecionados daquele provedor. Um participante mencionado sem seleção invalida a rodada.

## Contrato local

Na interface direta em loopback, `GET /api/control-room/conversation-spaces/group-chat` inclui em `cli.providers` os modelos disponíveis e os motivos de bloqueio. Requisições encaminhadas por proxy ficam sem acesso ao catálogo. O servidor exige o espaço Chat sem projeto ou Área e uma rodada por conversa.

Exemplo de corpo de `POST /api/control-room/conversations/:id/messages/group`, substituindo o identificador do modelo por um valor anunciado pela sessão.

```json
{
  "mode": "cli",
  "confirmExternal": true,
  "text": "Quais testes devo escrever primeiro?",
  "assignments": [
    { "provider": "claude", "model": "id-do-catalogo", "task": "Considere os riscos de integração." }
  ]
}
```

O núcleo valida o plano completo antes do despacho. As respostas chegam pelos eventos da conversa. Para cancelar apenas uma, envie seu `messageId` a `POST /api/control-room/conversations/:id/cancel`. Sem o identificador, a solicitação interrompe a rodada inteira. O cancelamento pode ocorrer depois que o provedor já consumiu parte da cota. Não há reenvio automático, execução de tarefas de código nem coordenação autônoma.

## Validação real via ACP no Windows

Com o **Claude Code 2.1.358** autenticado, o catálogo ACP anunciou 14 modelos. A verificação da sessão confirmou que não havia plugins, servidores MCP, comandos ou hooks ativos.

Uma rodada real usando `ConversationService`, `createGroupAcp` e SQLite temporário enviou a solicitação a Haiku e Sonnet simultaneamente. Ambos responderam `OK` e cada mensagem terminou com o estado `done`. A validação cobriu dois modelos da mesma conta. A interface visual ficou fora deste teste.

## Observações históricas da rodada anterior no Windows

Estas observações antecedem a integração do grupo ACP. A disponibilidade atual aparece no catálogo da interface.

| Provedor | Evidência | Decisão |
| --- | --- | --- |
| Claude Code 2.1.346 | O CLI confirmou o login por conta. Um teste com diretório vazio, ferramentas desabilitadas e configuração MCP estrita anunciou zero ferramentas e zero servidores MCP, mas ainda anunciou plugins e atingiu o limite de espera sem resposta final. O teste foi do CLI nativo, não da ponte ACP. | Não habilitar. |
| Codex 0.155.1 | No teste sintético anterior, somente leitura não removeu todas as ferramentas; mesmo sem ambiente de execução, restaram recursos de skills. | Não habilitar. |
| Antigravity 1.5.9 | A ajuda do ACP oferece sandbox de terminal e processo por sessão, mas não anuncia opção para desabilitar todas as ferramentas. | Não habilitar. |

A leitura do código da ponte `codex-acp` 2.6.0 confirmou que nenhum dos modos oferecidos remove as ferramentas. O bloqueio do Codex e do Antigravity permanece; veja [o que falta para liberar](validacao-provedores.md#o-que-continua-bloqueado).

A demonstração local continua simulada. O experimento opcional por API continua separado e desligado por padrão.

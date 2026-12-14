# Chat em grupo via CLI/ACP: critérios de liberação

O modo usará o login oficial que o CLI já reconhece. O Eleazar não deve ler, copiar ou encaminhar arquivos de credenciais, tokens de sessão ou chaves de API. A disponibilidade depende de validação por versão e não do status “Pronto” na tela Provedores.

- Cada envio deve iniciar uma sessão nova e receber apenas a tarefa daquele participante, sem nota local, histórico, projeto ou diretórios extras.
- Antes de enviar, a integração deve conseguir excluir ferramentas, MCP, plugins, skills, memória e permissões herdadas. Uma pasta temporária, o modo somente leitura ou negar pedidos de permissão não comprovam isso por si só.
- Uma falha de autenticação, capacidade ou isolamento bloqueia aquele envio sem trocar para API, Chat normal ou outro provedor. Nunca aproveitar a sessão de uma tarefa de código.
- A primeira versão em grupo exige dois provedores aprovados. Validar com entradas fictícias, duas respostas identificadas e cancelamento independente antes de usar com conteúdo real.

## Observações da rodada no Windows

| Provedor | Evidência | Decisão |
| --- | --- | --- |
| Claude Code 2.1.346 | O CLI confirmou o login por conta. Um teste com diretório vazio, ferramentas desabilitadas e configuração MCP estrita anunciou zero ferramentas e zero servidores MCP, mas ainda anunciou plugins e atingiu o limite de espera sem resposta final. O teste foi do CLI nativo, não da ponte ACP. | Não habilitar. |
| Codex 0.155.1 | No teste sintético anterior, somente leitura não removeu todas as ferramentas; mesmo sem ambiente de execução, restaram recursos de skills. | Não habilitar. |
| Antigravity 1.5.9 | A ajuda do ACP oferece sandbox de terminal e processo por sessão, mas não anuncia opção para desabilitar todas as ferramentas. | Não habilitar. |

A demonstração local continua simulada. O experimento opcional por API continua separado e desligado por padrão.

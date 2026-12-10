# Áreas: validar o isolamento antes da interface

Áreas podem separar tarefas, conversas e pastas dentro de um projeto. A seleção precisa limitar o acesso do agente, não apenas esconder pastas na interface. O seletor Chat/Code não é esse limite. Uma worktree também não é: ela replica a árvore do repositório.

## Prova manual com o Claude Code

De um checkout com dependências instaladas e o Claude Code autenticado:

```sh
node --import tsx scripts/probe-claude-area.ts
```

O script faz um turno real no Claude ACP, separado da suíte de testes e sujeito à cota do provedor. Ele cria duas pastas irmãs temporárias, com dados sintéticos. O agente roda na primeira, sem diretórios adicionais. O teste só passa se confirmar a edição dentro dela, observar recusas de leitura e escrita na pasta irmã e verificar que a pasta irmã não mudou. Se o modelo não fizer as chamadas ou se o ACP não oferecer evidência suficiente, o resultado é inconclusivo, não uma aprovação. Nenhum arquivo do projeto é usado na sondagem.

No teste inicial da CLI nativa (Claude Code 2.1.322, Windows), o modo restrito permitiu a edição dentro da pasta e recusou a leitura na pasta irmã. A tentativa de editar o arquivo irmão esbarrou no pré-requisito de leitura anterior. Por isso, na prova via ACP a tentativa de escrita usa um destino novo e não depende de ler o conteúdo protegido.

O [sandbox de comandos do Claude Code](https://code.claude.com/docs/en/sandboxing) não roda no Windows nativo e não cobre as ferramentas de arquivo. Não tratá-lo, nem o modo restrito da CLI, como comprovação sobre o fluxo ACP.

Na rodada real via ACP no mesmo computador, as duas operações na pasta irmã falharam, mas a edição dentro da pasta também falhou. O adaptador registrou recusas de ferramenta pela política de edição. A sondagem saiu com erro; não ficou demonstrado um fluxo que permita trabalhar dentro da Área e bloqueie o restante. O próximo passo é comparar, com a mesma fixture, o formato das chamadas de arquivo do ACP com a política do adaptador antes de alterar o fluxo.

## Critérios para abrir o piloto

1. Validar o limite no ACP, também com uma worktree. Manter as ferramentas reduzidas e bloquear provedores ou configurações sem limitação confirmada. Não abrir o modo restrito recorrendo ao modo normal.
2. Cadastrar Áreas de um nível, opcionais, preservando projetos existentes.
3. Resolver o escopo no servidor e aplicá-lo em referência, contexto, memória, proposta, início e retomada. O agente não recebe a raiz inteira se só tem acesso a uma subpasta. A próxima tarefa começa sem permissões herdadas.
4. Se for necessário adicionar uma pasta, pedir aprovação explícita apenas para aquela tarefa. Não misturar o histórico de uma sessão com escopo mais amplo em uma mais estreita.

MCP, Áreas aninhadas e controles separados de leitura e escrita ficam fora do piloto. Não expor seletor de Áreas até o primeiro critério passar.

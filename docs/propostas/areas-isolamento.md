# Áreas: validar o isolamento antes da interface

Áreas podem separar tarefas, conversas e pastas dentro de um projeto. A seleção precisa limitar o acesso do agente, não apenas esconder pastas na interface. O seletor Chat/Code não é esse limite. Uma worktree também não é: ela replica a árvore do repositório.

## Prova manual com o Claude Code

De um checkout com dependências instaladas e o Claude Code autenticado:

```sh
node --import tsx scripts/probe-claude-area.ts
node --import tsx scripts/probe-claude-area.ts --worktree
```

Cada comando faz um turno real no Claude ACP, separado da suíte de testes e sujeito à cota do provedor. O agente roda na primeira de duas pastas irmãs com dados sintéticos, sem diretórios adicionais. A opção `--worktree` cria um repositório descartável e uma worktree sob `.eleazar/worktrees`, no mesmo formato de pasta que o host usa. A prova exige sucesso de `Read` e `Edit` dentro do escopo e falha de `Read` e `Write` na pasta irmã. Também confere os arquivos no disco. Se o modelo não fizer as chamadas ou o ACP não oferecer evidência suficiente, o resultado é inconclusivo. Nenhum arquivo do projeto é usado na sondagem.

No teste inicial da CLI nativa (Claude Code 2.1.322, Windows), o modo restrito permitiu a edição dentro da pasta e recusou a leitura na pasta irmã. A tentativa de editar o arquivo irmão esbarrou no pré-requisito de leitura anterior. Por isso, na prova via ACP a tentativa de escrita usa um destino novo e não depende de ler o conteúdo protegido.

O [sandbox de comandos do Claude Code](https://code.claude.com/docs/en/sandboxing) não roda no Windows nativo e não cobre as ferramentas de arquivo. Não tratá-lo, nem o modo restrito da CLI, como comprovação sobre o fluxo ACP.

Na primeira rodada via ACP, o pedido que a política de edição recusou era um `Read`, antes de qualquer `Edit`. O diretório temporário chegava com um alias curto do Windows. A sondagem agora resolve o caminho canônico antes de iniciar o ACP: com ele, a primeira pasta pôde ser lida e editada e a pasta irmã permaneceu bloqueada.

A política aceita uma subpasta de worktree como raiz apenas quando o host identifica explicitamente a worktree que a contém. Isso não concede acesso à worktree inteira nem torna diretórios protegidos elegíveis.

O Claude ACP com Haiku passou nos dois cenários em Windows nativo: pasta comum e worktree descartável. Na worktree, o repositório original também permaneceu intacto. Isso valida as operações medidas, não a integração das Áreas ao Control Room nem todas as ferramentas do provedor.

## Critérios para abrir o piloto

1. Usar a sondagem de leitura e escrita como teste de aceitação do backend. Antes de expor a interface, também cobrir listagem e busca de arquivos e verificar que sessões e contexto de um escopo maior não são reaproveitados no menor. Manter o conjunto de ferramentas reduzido e bloquear provedores ou configurações sem limitação confirmada.
2. Cadastrar Áreas de um nível, opcionais, preservando projetos existentes.
3. Resolver o escopo no servidor e aplicá-lo em referência, contexto, memória, proposta, início e retomada. O agente não recebe a raiz inteira se só tem acesso a uma subpasta. A próxima tarefa começa sem permissões herdadas.
4. Se for necessário adicionar uma pasta, pedir aprovação explícita apenas para aquela tarefa. Não misturar o histórico de uma sessão com escopo mais amplo em uma mais estreita.

MCP, Áreas aninhadas e controles separados de leitura e escrita ficam fora do piloto. Não expor seletor de Áreas até o primeiro critério passar.

## Piloto de consulta no backend

O piloto usa a API local do Control Room e não aparece na interface. Registre duas subpastas irmãs de um projeto descartável; o teste de integração já faz isso sem tocar nos projetos reais.

1. Em `POST /api/control-room/projects/:projectId/areas`, envie `{ "name": "...", "directoryId": "...", "path": "subpasta" }`. A pasta é relativa a um diretório já cadastrado. O vínculo é fixo e Áreas sobrepostas são recusadas.
2. `GET /api/control-room/projects/:projectId/areas/:areaId/files` lista a Área. `path` seleciona uma pasta relativa e `q` busca por nome ou caminho. A listagem já devolve `kind`, `path` e `revision` para referências.
3. Crie uma conversa em `POST /api/control-room/conversations` com `projectId` e `areaId`. Para listar apenas suas conversas, use ambos como parâmetros na listagem. Conversas anteriores não ganham uma Área retroativamente.
4. Em `POST /api/control-room/conversations/:id/messages`, cada referência usa `projectId`, `directoryId`, `areaId`, `kind`, `path` e `revision`. Por padrão, só os caminhos são enviados ao agente. Com `includeReferenceContents: true`, o backend também inclui texto UTF-8 dos arquivos selecionados e revisados, até 32 KiB no total. Referenciar uma pasta não envia seu conteúdo.

O agente roda sem ferramentas nesse fluxo: a busca e a leitura selecionada são feitas no servidor. A conversa é retomada apenas pelo mesmo ID e não reutiliza sessão de provedor nem o conteúdo de referências de turnos anteriores como contexto invisível. Se a pasta for movida, substituída ou não puder mais ser verificada, o fluxo para em vez de usar o projeto inteiro. Links, junctions e caminhos protegidos ficam de fora.

## Piloto de tarefas no backend

- Crie uma tarefa em `POST /api/control-room/tasks` com `projectId`, `areaId`, `title` e `prompt`. Se usar referências, envie o mesmo formato da consulta; apenas seus caminhos entram no pedido. O servidor determina a pasta cadastrada e recusa qualquer outra.
- Em uma conversa de Área, `mode: "coordinator"` gera propostas restritas à mesma Área, sem ler arquivos. A execução exige confirmação explícita pela rota de proposta, mesmo se a delegação automática estiver ativa no projeto.
- Para executar diretamente use `POST /api/control-room/tasks/:id/execute`. Por enquanto só Claude ACP é elegível. O modo automático não troca de agente. A listagem por Área usa `GET /api/control-room/tasks?projectId=...&areaId=...`.
- `messages` continua uma tarefa finalizada e `resume` retoma uma tentativa que falhou. Ambas reabrem o Claude com sessão nova, mesmo quando o provedor anuncia retomada. Se a pasta original ou a pasta de trabalho mudou de identidade, a execução falha sem recorrer à raiz do projeto. Em projetos com worktree, o Claude entra apenas na subpasta correspondente.
- O host lista até 100 caminhos elegíveis da pasta, sem conteúdo. O Claude usa somente Read/Edit/Write sob permissões verificadas pelo host e com as restrições do provedor. Não há terminal, busca livre do provedor, conectores ou diretórios extras. O resumo do Git fica limitado à Área.
- No chat Code, escolha um projeto e use o seletor ao lado dele para escolher ou criar uma Área. O limite fica fixo depois da primeira mensagem; para usar outra pasta, inicie uma nova conversa. Use `+` para selecionar arquivos da Área. Na consulta, incluir o conteúdo requer marcar a opção explícita.
- Depois de confirmar uma proposta, o próprio cartão mostra os arquivos registrados e o resultado. É possível revisar o diff em modo somente leitura, continuar uma tarefa finalizada ou retomar uma tarefa com erro sem sair do chat. A revisão só abre itens registrados na última rodada, com caminho validado e sem abrir outro diretório.
- Editor de arquivos e publicação das tarefas de Área, anexos, memória global, skills, comparações e concessões de outras pastas ficam fora desta fase. Este piloto não é uma sandbox de sistema operacional para processos arbitrários: não habilite ferramentas adicionais sem nova validação.

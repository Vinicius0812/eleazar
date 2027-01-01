# Análise geral do Eleazar

> **Registro histórico.** A análise parte do commit `450c40f`. A tabela da seção 1 foi atualizada em 28/12/2026 nas linhas de chat, backup e validações; as seções 2 a 6 preservam o texto original, com notas de atualização onde houve entrega. Para o comportamento atual, consulte o [guia do Control Room](control-room.md).

Revisei o código da época, a documentação, as propostas de implementação e os principais fluxos da interface, considerando o último commit publicado, `450c40f`.

Minha avaliação é que o **Eleazar está em uma fase de consolidação do produto**, com funcionalidades suficientes para uso diário, mas ainda com oportunidades importantes de evolução em autonomia, colaboração entre provedores e experiência de uso.

Hoje, eu priorizaria tornar o Eleazar um ambiente de desenvolvimento cada vez mais independente.

## 1. Estado atual do projeto

| Módulo | Situação | Avaliação |
|---|---|---|
| Orquestração de provedores | 🟢 Implementado | Roteamento, seleção automática e execução |
| Codex, Claude e Antigravity | 🟢 Implementado | Integrações ACP e gerenciamento dos CLIs |
| Agentes e Skills | 🟢 Implementado | Cadastro, personalização e reutilização |
| Projetos e diretórios | 🟢 Implementado | Múltiplas pastas e isolamento |
| Gerenciamento de tarefas | 🟢 Implementado | Fila, prioridades, execução e retomada |
| Editor de arquivos | 🟢 Implementado | Edição e realce de sintaxe |
| Terminal integrado | 🟢 Implementado | Execução de comandos no projeto |
| Commit personalizado e push | 🟢 Implementado | Fluxo guiado, aprovação e sugestão automática |
| Atualização dos CLIs | 🟢 Implementado | Consulta de versões e atualização |
| Permissões inteligentes | 🟡 Parcial | Cobertura diferente entre provedores |
| Chat com múltiplos provedores | 🟡 Parcial | API, demonstração e CLIs via ACP, conforme a [disponibilidade de cada provedor](chat-em-grupo-cli.md) |
| Comparação de implementações | 🟡 Parcial | Limitações de modelos e execução |
| Áreas isoladas | 🟡 Piloto | Algumas operações indisponíveis |
| Memória do projeto | 🟡 Evolutivo | Base existente com espaço para expansão |
| Integração MCP | 🟡 Piloto | Consulta de tarefas compartilhadas |
| Automação de validações | 🟢 Implementado | `npm run check:all` reúne núcleo e interface; o CI também roda no Windows |
| Backup e restauração completos | 🟢 Implementado | Cópia local pela interface ou terminal; [restauração offline](control-room.md#dados-e-armazenamento) |

Na análise original, a validação passou em **343 testes do núcleo e 240 testes da interface**. As contagens posteriores estão em [Continuidade](#continuidade).

# 2. Pendências de implementação confirmadas

## 🔴 Prioridade alta

### 2.1. Chat em grupo utilizando os próprios CLIs

Essa é uma das funcionalidades que mais poderiam diferenciar o Eleazar.

Atualização da etapa 5.1: o chat em grupo via ACP consulta a disponibilidade de cada provedor e permite comparar modelos de uma mesma conta. Veja [uso e limites](chat-em-grupo-cli.md). A análise abaixo registra o ponto de partida.

Na análise inicial, existiam três possibilidades:

- Demonstração local.
- Chat em grupo utilizando APIs, em caráter piloto.
- Chat em grupo utilizando os CLIs autenticados, bloqueado.

O bloqueio está explícito em [group-chat.ts](../src/core/group-chat.ts).

Os motivos registrados são:

| Provedor | Pendência |
|---|---|
| Claude | Validar execução restrita sem plugins |
| Codex | Garantir uma sessão exclusivamente textual |
| Antigravity | Validar uma sessão ACP sem ferramentas |

**Minha recomendação:** evoluir essa funcionalidade preservando as restrições de isolamento.

O objetivo seria permitir uma conversa como esta:

> **Você:** Analise a arquitetura deste projeto e proponha melhorias.
>
> **Claude:** Identifiquei oportunidades na organização dos componentes.
>
> **Codex:** Encontrei problemas na estratégia de persistência.
>
> **Antigravity:** Sugiro melhorias na experiência do usuário.
>
> **Eleazar:** Consolidei as sugestões em cinco tarefas. Deseja iniciar a implementação?

O usuário poderia escolher quais provedores participam e qual deles coordena a conversa.

### 2.2. Independência do Claude

Identifiquei pontos que ainda possuem dependências específicas do Claude, principalmente em conversas e Áreas.

Referências:

- [conversations.ts](../src/control-room/conversations.ts)
- [conversation-service.ts](../src/core/conversation-service.ts)
- [ChatAreaTask.tsx](../apps/control-room/src/components/ChatAreaTask.tsx)

Recomendo implementar uma seleção de provedor por finalidade.

| Finalidade | Exemplo de configuração |
|---|---|
| Conversas | Codex |
| Planejamento | Claude |
| Implementação | Automático |
| Revisão | Antigravity |
| Sugestão de commits | Automático |
| Coordenação de grupo | Claude |

Cada seleção deve respeitar as capacidades efetivamente disponíveis e validadas naquele provedor.

### 2.3. Evitar incompatibilidade entre interface e API

Esse problema já apareceu durante a implementação da publicação.

O frontend utiliza Vite com atualização automática, enquanto a API é iniciada como um processo comum do TSX.

Referência em [dev-commands.ts](../src/control-room/dev-commands.ts).

Isso permite que a interface receba uma funcionalidade nova enquanto o servidor continua executando uma versão antiga.

Recomendo:

- Identificar a versão da interface e da API.
- Consultar as funcionalidades disponíveis no servidor.
- Exibir um aviso quando houver incompatibilidade.
- Disponibilizar uma reinicialização controlada.
- Impedir reinicialização automática durante tarefas e terminais ativos.

Exemplo de aviso:

> **Uma nova versão do Eleazar está disponível**
>
> Reinicie o servidor para utilizar as funcionalidades mais recentes.
>
> `Reiniciar agora`  `Depois`

### 2.4. Backup e recuperação

O Eleazar já armazena informações importantes localmente. Não localizei um mecanismo completo de backup e restauração dessas informações.

Recomendo criar em Configurações uma seção **Dados e armazenamento**, contemplando:

- Projetos cadastrados.
- Conversas e histórico.
- Agentes e skills.
- Configurações dos provedores.
- Memórias dos projetos.
- Anexos.
- Banco de dados SQLite.

Com opções de backup manual, automático e restauração validada, sem incluir credenciais dos provedores.

## 🟠 Prioridade média

### 2.5. Evoluir o gerenciamento de permissões

O sistema já avançou nas aprovações automáticas, mas ainda pode oferecer uma experiência mais consistente entre os provedores.

Minha sugestão é disponibilizar três níveis.

| Modo | Comportamento |
|---|---|
| 🛡️ Supervisionado | Solicita aprovação para alterações |
| ⚡ Automático | Permite operações locais previamente consideradas seguras |
| 🔓 Avançado | Permite configurar permissões adicionais por categoria e diretório |

Também permitiria configurar individualmente:

- Leitura de arquivos.
- Criação e edição.
- Exclusão.
- Execução de comandos.
- Acesso à internet.
- Diretórios adicionais.
- Instalação de dependências.

Commit, push, merge e ações destrutivas continuariam sujeitos às aprovações explícitas previstas pelo projeto.

### 2.6. Aprimorar as sugestões automáticas de commit

Atualmente, o [commit-suggestion.ts](../src/control-room/commit-suggestion.ts) utiliza o título da tarefa e a quantidade de arquivos e repositórios alterados.

Isso limita a qualidade da mensagem gerada, especialmente quando uma tarefa envolve muitas alterações.

Sugiro oferecer três níveis de contexto:

| Nível | Informações utilizadas |
|---|---|
| Básico | Título e quantidade de arquivos |
| Detalhado | Arquivos selecionados e estatísticas das alterações |
| Completo | Diff sanitizado dos arquivos selecionados, com autorização |

A mensagem continuaria respeitando o [commit-message.ts](../src/core/commit-message.ts).

### 2.7. Comparação entre modelos

O fluxo atual permite comparar provedores diferentes, mas ainda existem restrições na escolha de modelos e na inicialização das tentativas.

Referência em [task-executor.ts](../src/control-room/task-executor.ts).

Seria interessante permitir:

- Comparar dois modelos do mesmo provedor.
- Escolher o esforço de raciocínio de cada tentativa, quando suportado.
- Iniciar tentativas em paralelo, respeitando os limites configurados.
- Comparar arquivos modificados lado a lado.
- Comparar tempo e consumo de tokens.
- Selecionar a implementação vencedora.

### 2.8. Finalizar o fluxo de Áreas

As Áreas ainda possuem restrições explícitas na [local-api.ts](../src/control-room/local-api.ts).

Entre as operações limitadas estão:

- Publicação.
- Sugestão de commit.
- Consulta de pull requests.
- Determinadas operações de arquivos.
- Utilização do coordenador.

Recomendo completar esse fluxo antes de apresentar Áreas como uma funcionalidade definitiva.

### 2.9. Unificar as validações do projeto

Atualmente, as verificações do núcleo e da interface são executadas separadamente.

Recomendo criar um comando único:

```powershell
npm run check:all
```

Ele executaria:

- Verificação TypeScript do núcleo.
- Testes do núcleo.
- Build do núcleo.
- Testes do Control Room.
- Build da interface.
- Validação dos contratos entre interface e API.

Também não encontrei workflows versionados do GitHub Actions. Vale implementar uma validação automática em cada push e pull request.

# 3. Sugestão de reestruturação do layout

Acredito que o próximo salto visual do Eleazar deveria aproximá-lo da experiência de uma IDE, mantendo a simplicidade das interfaces de chat.

## 3.1. Nova estrutura principal

Sugiro organizar a navegação em três regiões permanentes e um painel contextual recolhível.

```text
┌──────────────────────────────────────────────────────────────────────┐
│ Eleazar       Eleazar / Desenvolvimento       Buscar...     ⚙   ●  │
├──────────┬──────────────────┬──────────────────────────┬─────────────┤
│          │                  │                          │             │
│  Início  │ + Nova conversa  │  Conversa   Arquivos    │  Contexto   │
│          │                  │                          │             │
│  Chat    │ ▼ Eleazar        ├──────────────────────────┤  Provedor   │
│          │   ● Conversa 1   │                          │  Modelo     │
│  Tarefas │   ● Conversa 2   │                          │  Agente     │
│          │                  │                          │             │
│  Arquivos│ ▼ Corporativo    │    Área de trabalho     │  Skills     │
│          │   ● Conversa 3   │                          │  Permissões │
│  Git     │                  │                          │             │
│          │ ▼ AVA            │                          │  Consumo    │
│  Histórico                  │                          │             │
│          │                  ├──────────────────────────┤  Arquivos   │
│  ⚙       │                  │  Digite sua mensagem...  │  alterados  │
│          │                  │  +  Modelo  Agente   ↑   │             │
├──────────┴──────────────────┴──────────────────────────┴─────────────┤
│ ● API online      main      4 alterações      2 tarefas      Tokens │
└──────────────────────────────────────────────────────────────────────┘
```

Os painéis laterais poderiam ser redimensionados e recolhidos, com as preferências salvas por usuário.

## 3.2. Criar uma página inicial

Hoje o Chat concentra boa parte da experiência inicial. Uma visão geral opcional ajudaria quem trabalha em vários projetos.

### Visão geral

```text
Bom dia, Vinicius!

┌────────────────┐ ┌────────────────┐ ┌────────────────┐ ┌───────────────┐
│ Em execução    │ │ Aguardando você│ │ Concluídas hoje│ │ Provedores    │
│       3        │ │       2        │ │       12       │ │     3/3       │
└────────────────┘ └────────────────┘ └────────────────┘ └───────────────┘

Continue de onde parou
──────────────────────────────────────────────────────
Eleazar          Reestruturação do layout            Em execução
Corporativo      Correção de autenticação            Aguardando revisão
AVA              Implementação de relatório          Concluída

Projetos recentes                   Consumo dos provedores
──────────────────────────────      ──────────────────────────────────
Eleazar                             Codex          ███████░░░
Corporativo                         Claude         █████░░░░░
AVA                                 Antigravity    ███░░░░░░░
```

Manteria a possibilidade de abrir diretamente no último chat utilizado.

## 3.3. Reestruturar Configurações

A última alteração melhorou o aproveitamento da tela. Para acomodar as próximas funcionalidades, recomendo evoluir para uma navegação interna semelhante à de IDEs.

```text
Configurações
─────────────────────────────────────────────────────────────────

 Geral                   │  Provedores
                         │
 Inteligência artificial │  Gerencie suas conexões e versões.
   Provedores            │
   Agentes               │  ┌─────────────────────────────────┐
   Skills                │  │ Codex                    ● Pronto│
   Modelos padrão        │  │ Versão 0.177.4                  │
                         │  └─────────────────────────────────┘
 Execução                │
   Permissões            │  ┌─────────────────────────────────┐
   Limites               │  │ Claude Code             ● Pronto│
   Isolamento            │  │ Versão 2.1.346                  │
                         │  └─────────────────────────────────┘
 Aparência               │
   Interface             │  ┌─────────────────────────────────┐
   Atalhos               │  │ Antigravity              ● Pronto│
   Notificações          │  │ Versão 1.5.30                   │
                         │  └─────────────────────────────────┘
 Sistema                 │
   Dados e backup        │
   Diagnóstico           │
   Sobre                 │
```

Isso evitaria acumular dezenas de cartões na mesma página à medida que o produto crescer.

## 3.4. Criar uma central Git

Essa seria uma das minhas principais recomendações para o seu uso diário.

Atualmente, a publicação está bastante relacionada às tarefas. Seria útil conseguir administrar alterações diretamente pelo projeto.

```text
Controle de versão                         main ▾

Alterações (4)                         + Selecionar todas

☑ M  src/core/router.ts
☑ M  src/core/orchestrator.ts
☑ A  src/core/provider-policy.ts
☐ M  README.md

──────────────────────────────────────────────────────

Mensagem de commit

[ ✨ feat ▾ ] [ Escopo                         ]

[ Descrição da alteração                      ]

[ ✨ Gerar com IA ]       [ Montar por etapas ]

──────────────────────────────────────────────────────

[ Visualizar diff ]   [ Commit ]   [ Commit e push ]
```

Funcionalidades adicionais:

- Histórico de commits.
- Visualização de diferenças.
- Gerenciamento de branches.
- Consulta de alterações remotas.
- Commit independente de tarefa.
- Identificação de alterações feitas manualmente.
- Push após confirmação.
- Criação de pull requests.

Essa evolução aproveitaria boa parte do que já foi desenvolvido no fluxo de publicação.

## 3.5. Evoluir o editor de arquivos

O editor atual já oferece uma base funcional. Para aproximá-lo de um editor de desenvolvimento completo, sugiro avaliar o **Monaco Editor**, utilizado pelo VS Code.

| Funcionalidade | Prioridade |
|---|---|
| Múltiplos arquivos em abas | Alta |
| Indicador de alterações não salvas | Alta |
| Busca e substituição | Alta |
| Comparação de alterações | Alta |
| Numeração de linhas e minimapa | Média |
| Divisão horizontal e vertical | Média |
| Autocompletar e diagnósticos | Média |
| Selecionar código e enviar ao agente | Alta |
| Solicitar correção diretamente no editor | Alta |

Uma interação especialmente interessante seria selecionar um trecho de código, pressionar `Ctrl+I` e solicitar uma alteração ao Eleazar, com prévia antes de aplicar.

# 4. Funcionalidades estratégicas

Estas são sugestões de expansão, além das pendências já identificadas.

### Coordenador de agentes

Atualização da etapa 5.2: a coordenação textual com plano editável, aprovação por revisão e consolidação está disponível no espaço Code. Veja [uso e limites](coordenacao-de-modelos.md). A etapa 5.3 acrescenta subtarefas que editam caminhos aprovados de uma Área, em paralelo quando os escopos são independentes. A etapa 5.4 acrescenta a [revisão do diff por outro modelo](coordenacao-de-modelos.md#revisão-por-outro-modelo), com decisão registrada pelo usuário. A etapa 5.5 acrescenta o [painel de orquestração](coordenacao-de-modelos.md#painel-de-orquestração), com coordenações ativas, pendências e histórico por projeto e Área.

Permitir que o Eleazar decomponha uma solicitação em tarefas menores, distribua responsabilidades e consolide os resultados.

```text
                    Eleazar
                  Coordenador
                       │
         ┌─────────────┼─────────────┐
         ▼             ▼             ▼
       Codex         Claude         Antigravity
      Backend        Frontend       Revisão
         │             │             │
         └─────────────┼─────────────┘
                       ▼
                Validação conjunta
                       │
                       ▼
                 Aprovação final
```

Incluindo controle de dependências, conflitos de arquivos, orçamento de tokens e limite de tentativas.

### Memória inteligente por projeto

Atualização da etapa 6.1: a [memória revisável](coordenacao-de-modelos.md#memória-revisável) registra sugestões das coordenações por projeto e Área, com aprovação, versões e seleção explícita nos próximos planos.
Aproveitar a memória existente para registrar, com revisão do usuário:

- Padrões de código.
- Decisões arquiteturais.
- Convenções de commit.
- Comandos de validação.
- Problemas recorrentes.
- Preferências de implementação.

### Central de consumo

Atualização da etapa 6.2: o [histórico de execuções e consumo](coordenacao-de-modelos.md#execuções-e-consumo) no painel de orquestração reúne tarefas e coordenações por período, projeto, Área, provedor e modelo, com duração, falhas, cancelamentos, tokens informados e cobertura. Limites das contas continuam em Provedores. Custos não são calculados.

Consolidar informações disponíveis dos provedores:

- Tokens por projeto.
- Tokens por tarefa.
- Consumo diário e mensal.
- Tempo médio de execução.
- Disponibilidade dos provedores.
- Limites conhecidos das contas.
- Histórico de falhas e retentativas.

Custos financeiros e cotas devem ser apresentados somente quando houver dados confiáveis para calculá-los.

### Roteamento inteligente

Atualização da etapa 6.3: o Automático compara provedores e modelos pelo histórico local de execuções da mesma finalidade, projeto e Área, com estratégias, pesos, avaliações e registro de cada escolha. Sem amostra suficiente, vale a afinidade anterior. Veja [uso e limites](control-room.md#inteligência-de-roteamento). A linguagem do projeto ainda não entra na comparação.

Evoluir o roteamento existente para aproveitar o histórico das execuções.

Por exemplo, considerar:

- Tipo de tarefa.
- Linguagem do projeto.
- Resultados anteriores.
- Disponibilidade.
- Tempo médio.
- Consumo de tokens.
- Preferências do usuário.

# 5. Roadmap recomendado

Organizaria as próximas implementações em seis etapas.

| Etapa | Entregas | Esforço relativo |
|---|---|---|
| **1. Estabilidade** | Validação unificada, CI, compatibilidade API/interface, diagnóstico e backup | Médio |
| **2. Experiência visual** | Navegação, painéis redimensionáveis, configurações e página inicial | Médio |
| **3. Ambiente de desenvolvimento** | Central Git, editor avançado e integração com agentes | Alto |
| **4. Autonomia** | Permissões por categoria, provedores padrão por finalidade e Áreas | Alto |
| **5. Multiagente** | Chat em grupo, coordenação, delegação e revisão cruzada | Muito alto |
| **6. Inteligência operacional** | Memória avançada, métricas, consumo e roteamento baseado em histórico | Alto |

## 6. Por onde eu começaria

Considerando a forma como você vem utilizando o Eleazar, minha ordem prática seria:

1. **Unificar as validações e resolver a incompatibilidade entre API e interface.**
2. **Criar a Central Git independente das tarefas.**
3. **Reestruturar o layout principal com painéis redimensionáveis.**
4. **Evoluir o editor de arquivos.**
5. **Permitir provedores padrão por finalidade.**
6. **Expandir a autonomia e as permissões.**
7. **Implementar o coordenador multiagente.**

A Central Git e o editor integrado provavelmente trariam o maior ganho imediato de produtividade para você. Já o coordenador multiagente seria o principal diferencial estratégico do Eleazar.

---

**Minha visão para o produto:** transformar o Eleazar em uma central local de desenvolvimento assistido por inteligência artificial, onde seja possível conversar, planejar, implementar, editar, revisar, testar e publicar sem precisar alternar constantemente entre diferentes ferramentas.

Esta análise foi realizada sobre o código e a documentação do commit `450c40f`. Não alterei arquivos, não executei modelos e não repeti as suítes nesta rodada. As propostas visuais são conceituais e ainda precisam de validação em protótipos.

---

# Continuidade

## Etapa 1. Estabilidade

- `npm run check:all` reúne typecheck, testes e builds do núcleo e da interface, com um teste que usa o cliente HTTP real contra uma API de loopback. O [workflow de verificação](../.github/workflows/check.yml) executa o mesmo comando no Windows com Node 24 em pushes e pull requests.
- O diagnóstico do Control Room identifica a versão do protocolo e as capacidades do servidor. O painel orienta a reconexão e o reinício assistido aguarda um servidor ocioso.
- O backup local inclui SQLite e anexos referenciados. A restauração offline valida a cópia antes de criar um diretório novo. A [documentação do Control Room](control-room.md#dados-e-armazenamento) descreve os comandos e os limites.

### Validação local

- `npm run check:all` aprovou 347 testes do núcleo e 241 da interface, além das verificações de tipos e builds.
- `npm run doctor` detectou Codex, Claude e Antigravity sem enviar prompts. A CLI de dados foi verificada com um banco temporário. Um teste de integração confirmou o reinício da API TSX com o processo companheiro ativo.
- O workflow está pronto para a primeira execução no GitHub Actions após publicar as alterações.

A próxima entrega sugerida na análise é a Central Git independente das tarefas.

## Etapa 2. Estrutura do Control Room

- Ponto de retomada na base `48eb281`. Escopo nas seções 3.1 a 3.3, com navegação e painéis, Início com dados locais e Configurações agrupadas.
- Implementados Início com atividade e consumo locais, abertura configurável, navegação de Configurações e painéis recolhíveis com larguras persistidas. O guia do Control Room descreve as novas rotas e os controles por teclado.
- `npm run check:all` passou fora da sandbox com 347 testes do núcleo, 245 da interface, verificações de tipos e builds. Os testes de regressão cobrem rotas diretas, abertura configurável, conversa removida e preferências dos painéis. O build do Vite reportou um chunk acima de 500 kB.
- O Chrome com dados simulados confirmou o arraste dos três painéis em 1440 px e a navegação em 390 px, com capturas nos temas claro e escuro. `npm run doctor` detectou os três provedores sem enviar prompts. Os dois comandos podem ser repetidos na raiz na retomada.

## Etapa 7.1.4. Desempenho e documentação

- Entre `4712e4c` e `a52d815`, o snapshot passou de 8.014 para 9 consultas SQL e o p95 caiu de 1.748,94 para 59,21 ms, com 1.000 tarefas, 5.000 execuções e 10.000 logs sintéticos. A resposta continua com 3,9 MB. Veja a [medição completa](control-room.md#benchmark-das-leituras).
- A documentação foi alinhada ao código em cotas, rotas e marcos já entregues.

## Etapas 7.1.4 e 7.1.5. Capacidades, erros e módulos

- **F21**: tarefas e propostas de Área dependem da capacidade `areaExecution` sobre ACP, e não do nome do provedor. O despacho exige o descritor do provedor escolhido e recusa quando ele falta.
- **F22**: corpo acima do limite responde `413` e conflitos de cadastro respondem `409` com texto claro. O backup automático é adiado até o servidor ficar ocioso.
- **F24**: as rotas saíram de `local-api.ts` para módulos por domínio, sem mudar endereços. Os conversores de linhas saíram do armazenamento SQLite, e a interface passou a importar os tipos idênticos do núcleo. A [arquitetura](architecture.md#módulos-da-api-local) descreve a divisão.
- Continuam grandes: `ChatPage.tsx`, `App.tsx`, `styles.css`, `task-executor.ts` e o restante do armazenamento SQLite. O chat do Code continua restrito ao Claude.

## Etapa 7.2. Validação dos provedores reais

- `eleazar probe` verifica conexão, login, versão e modelos sem prompt. Com `--send-prompt`, envia um único pedido mínimo por provedor autenticado. Veja [execução, limites e formato do JSON](validacao-provedores.md).
- A rodada real de 28/12/2026 passou em Codex, Claude Code e Antigravity, com um prompt por provedor, resposta exata e nenhuma ferramenta usada. A pasta temporária ficou inalterada e foi removida, e os processos foram encerrados. Veja [resultados e limites](validacao-provedores.md#rodada-real-de-28122026).
- `npm run check:all` aprovou 579 testes do núcleo e 333 da interface na mesma data.

## Etapa 7.3. Compatibilidade ACP

- A negociação aceita modos confirmados só pela notificação do protocolo, lista antiga de modos vazia e confirmação tardia de modelo ou modo. Sem confirmação, o prompt não é enviado.
- `run` ganhou `--restricted` e `--effort`, com modos e níveis anunciados pela sessão. O catálogo e a execução passam a usar o mesmo seletor de modelo.
- Caminhos `file://` com espaços codificados são reconhecidos nas permissões, e `ELEAZAR_CODEX_PATH` aceita aspas.
- Na rodada real, o Claude respondeu com ferramentas negadas (`tools_denied`); Codex e Antigravity, apenas em modo restrito (`restricted_mode`), no qual as ferramentas continuam existindo.
- Chat em grupo e Áreas continuam bloqueados para Codex e Antigravity, porque nenhum dos dois comprova uma sessão sem ferramentas ou limitada à Área. A rodada real não liberou capacidades. Veja [o que falta](validacao-provedores.md#o-que-continua-bloqueado).
- Nesta etapa, o modo restrito e o nível de raciocínio ficaram só na CLI. A interface veio na etapa 7.4.1.

## Etapa 7.4.1. Modo restrito e nível de raciocínio no Control Room

- **Configurações → Modo e raciocínio** define um padrão global e um ajuste por projeto. Cada campo herda separadamente, e a herança pode ser restaurada. As escolhas ficam no SQLite (migração 3).
- O despacho de tarefas ACP usa o mesmo suporte da CLI. O modo e o nível pedidos ficam registrados na rodada. Sem escolha salva, o pedido e o histórico continuam como antes.
- A tela mostra, por provedor, o que está disponível, indisponível ou desconhecido, com o motivo, inclusive para Áreas e chat em grupo. Os níveis são só os anunciados pela última sessão.
- Uma opção incompatível é recusada antes do prompt. O modo restrito não roda em Áreas nem com perfil de autonomia, e nenhuma das restrições é afrouxada para a tarefa seguir.
- Nenhuma capacidade foi liberada: chat em grupo e Áreas continuam restritos ao Claude. O chat, os turnos de texto das coordenações e as sugestões de edição e commit não usam estas configurações. Veja [regras e limites](control-room.md#modo-restrito-e-nível-de-raciocínio).
- Os testes usam agentes simulados. O modo restrito rodou depois com o Codex real, por uma automação do Control Room ([etapa 8.0.1](#etapa-801-validação-operacional-concluída)). Claude e Antigravity não tiveram uma rodada real por esse caminho.

## Etapa 7.4.2.1. Diagnóstico do isolamento dos agentes

- O isolamento atual depende da cooperação do agente. As permissões do Node contêm um agente escrito em Node, mas não os CLIs nativos dos provedores. Veja o [diagnóstico, os limites e as recomendações](isolamento-agentes.md).
- `tests/agent-isolation.test.ts` exercita o `AcpClient` real com um agente simulado e arquivos sintéticos, incluindo as fugas conhecidas.
- O código de produção não mudou e nenhuma capacidade foi liberada. A prova passou no Windows, com 14 de 14 testes, em rodada local informada pelo mantenedor.

## Etapas 7.4.2.2 a 7.4.2.5. Controles de isolamento no host

- **7.4.2.2, camada compartilhada.** `src/core/isolation.ts` decide a elegibilidade por papel e separa a garantia do provedor de um sandbox do sistema, que não existe. Todo turno sem ferramentas é interrompido no primeiro evento de ferramenta.
- **7.4.2.3, grupo.** O transporte de texto recusa provedores não elegíveis, mesmo que anunciem modelos. A tela de capacidades mostra a garantia ou o motivo do bloqueio.
- **7.4.2.4, Áreas.** Uma pasta com vínculos é recusada antes do início. Uma ferramenta concluída sem autorização do host interrompe o turno e fica registrada.
- **7.4.2.5, coordenação e revisão.** O plano é bloqueado quando um participante não tem a garantia do papel dele, e a execução registra as garantias usadas. A pasta só é liberada depois que o processo do agente encerra.
- Codex e Antigravity continuam bloqueados no grupo e nas Áreas. Um agente que age sem informar continua sem contenção. Veja [controles e limites](isolamento-agentes.md#controles-aplicados).
- Os testes passaram em rodada local informada pelo mantenedor: 627 do núcleo e 343 da interface, com 2 workers. Conter um CLI nativo exige uma etapa própria no sistema operacional.

## Etapa 7.4.3. Validação multiagente

- `tests/multiagent-integration.test.ts` percorre grupo, coordenação, escrita em Área, revisão e consolidação com um processo ACP simulado por turno. Cobre também recusas de Codex e Antigravity, aprovação, cancelamento e ferramenta não autorizada.
- A revisão do caminho de produção encontrou duas omissões, já corrigidas. O nome da ferramenta concluída não era comparado com o Claude real, e a compactação automática do contexto interromperia uma tarefa de Área. Veja os [controles](isolamento-agentes.md#controles-aplicados).
- `scripts/smoke-claude-multiagent.ts` prepara uma rodada opcional com o Claude real: dois papéis, dois prompts e nenhuma ferramenta. Veja [comando, limites e cenários não viáveis](validacao-provedores.md#smoke-multiagente-do-claude).
- A [rodada real](validacao-provedores.md#rodada-real-do-smoke-em-28122026) de 28/12/2026 passou com o Claude Haiku: dois papéis, dois prompts e 31.170 ms. Os testes focais de isolamento e multiagente aprovaram 31 de 31. As duas rodadas foram informadas pelo mantenedor.
- Nenhuma capacidade foi liberada. A garantia é cooperativa, não um sandbox, e não houve validação real entre provedores.

## Etapa 7.5. Refatoração e dívida técnica

Último lote antes da 8.0, sem mudança intencional de comportamento ou de contratos.

| Arquivo | Antes | Depois | O que saiu |
| --- | --- | --- | --- |
| `src/control-room/task-executor.ts` | 957 linhas | 891 | As conferências de Área foram para `area-turn.ts` (71 linhas). O pedido ao agente, as pastas da tarefa e o evento `edit_policy`, antes montado em dois lugares, foram para `run-request.ts` (44) |
| `runAndPersist`, no mesmo arquivo | 84 linhas | 51 | A preparação do turno de Área |
| `apps/control-room/src/components/ChatPage.tsx` | 945 linhas | 917 | Menções e seleção de participantes de CLI foram para `services/group-cli.ts` (49). O filtro de provedores utilizáveis passou a ser o mesmo da coordenação |

- O total de linhas de produção cresceu. O ganho está em separar responsabilidades e testá-las sem o executor nem a tela.
- `tests/area-turn.test.ts` e `services/group-cli.test.ts` cobrem as extrações e fazem parte do `npm run check:all`, aprovado nas etapas seguintes.

Dívida restante:

- `start`, no executor, ainda reúne validação, escolha de provedor, configurações e fila em cerca de 155 linhas. A extração mais segura é a escolha de provedor e modelo.
- `ChatPage.tsx` mantém rascunhos, envio e composer no mesmo componente. `App.tsx` (1.572 linhas) não foi alterado.
- `styles.css` e o armazenamento SQLite continuam grandes.
- Isolamento no sistema operacional, Codex e Antigravity no grupo e nas Áreas e escrita real em Área continuam pendentes.

## Etapa 8.0. Automações agendadas (concluída)

Os lotes 1 (núcleo, persistência, agendador e API) e 2 (interface em `#/automations`) passaram em `npm run check:all`, com 678 testes no núcleo e 357 na interface, conforme informado pelo mantenedor. Uso e contratos em [Automações agendadas](automations.md).

**Escopo da primeira entrega:**

- Uma automação guarda projeto, pedido, provedor, modelo, horário, fuso e estado. Ela nasce desativada e exige ativação explícita.
- O agendador vive no host do Control Room e só funciona com ele aberto. Cada disparo cria uma tarefa comum e usa o `ControlRoomTaskExecutor`, com a mesma fila, cotas, políticas e histórico.
- Cada horário dispara no máximo uma vez, mesmo após reinício. Não há disparo durante manutenção ou encerramento, nem sobre uma rodada anterior ainda ativa.
- A interface permite pausar, ver a próxima execução e consultar o histórico. Os testes usam relógio e agentes simulados.

**Fora da 8.0:** Agendador de Tarefas do Windows, execução com o Eleazar fechado, coordenações agendadas, aprovação automática de permissões, commit, push, publicação e merge.

**Decisões do mantenedor:**

1. Horário perdido: registrar e pular, sem recuperar em lote.
2. Permissão pedida sem operador presente: recusar após 5 minutos.
3. Modo de execução: somente análise, com modo restrito obrigatório. Escrita em Área fica para depois.
4. Limites padrão, ajustáveis por automação: 5 execuções por dia, pausa após 3 falhas seguidas e reserva mínima de 15% em todas as janelas de cota.

### Etapa 8.0.1. Validação operacional (concluída)

`scripts/smoke-automations.ts` confere, com host, interface e horário reais, a persistência após reinício, o disparo único e a limpeza. Veja [comandos, critérios e resultados](automations.md#validação-operacional).

- **Aprovado:** as duas rodadas `no_prompt` no Windows, em 28/12/2026 às 18:22 e 18:27, conforme informado pelo mantenedor. Ambas terminaram em `quota_unverified` com zero execuções, persistência antes do horário, nenhuma duplicidade após o reinício, processos encerrados e limpeza. A lista também passou na inspeção em claro e escuro.
- **Corrigido e conferido:** aberto direto em `#/automations`, o formulário oferecia só o Automático. Após a correção, a inspeção visual confirmou Automático, Codex, Claude Code e Antigravity, além do seletor de modelos do Codex.
- **Chamada real aprovada:** em 28/12/2026 às 20:19 (America/Sao_Paulo), no Windows, com `--send-prompt --model gpt-6-luna`, conforme informado pelo mantenedor. Houve uma execução restrita, com cota verificada, resposta `OK` e nenhum evento de ferramenta ou permissão registrado. O consumo informado foi de 20.011 tokens (20.006 de entrada e 5 de saída), sem causa apurada para o volume. Persistência, ausência de duplicidade após o reinício, projeto intacto, encerramento dos processos e limpeza também passaram.
- A tentativa anterior, sem `--model`, parou em `no_economical_model`, antes de qualquer prompt.
- **Verificação geral:** `npm run check:all` aprovou 679 testes do núcleo, 358 da interface e os builds, conforme informado pelo mantenedor.
- Sem `--send-prompt`, nenhum modelo é chamado. Com ele, há uma única chamada restrita ao Codex, sem nova tentativa: no modelo anunciado indicado em `--model` ou, sem ele, em um modelo econômico.
- A recusa por reserva mínima é coberta por testes simulados.
- Suspensão do computador, aplicativo desktop, Claude e Antigravity executando automações ficam fora do roteiro.

### Etapa 8.0.2. Consumo de tokens (concluída)

- **Primeiro lote:** diagnóstico do consumo da 8.0.1 e benchmark opcional entre CLI, ACP e tarefa do Eleazar. Veja [comandos e limites](consumo-tokens.md).
- **Medição de 29/12/2026,** informada pelo mantenedor: no caminho do Eleazar, a entrada foi de 20.356 tokens no contexto atual e 17.686 com a variante `lean`. É uma amostra por caminho, sem conclusão de causa ou ganho geral. Veja os [dados completos](consumo-tokens.md#medições-de-29122026).
- **Lote final:** a variante virou a opção [contexto reduzido](automations.md#contexto-reduzido), desligada por padrão e só para automações do Codex. O detalhe da execução mostra a opção pedida e o consumo por campo.
- **Validação,** informada pelo mantenedor: `npm run check:all` aprovou 692 testes do núcleo e 360 da interface. O smoke integrado com `gpt-6-luna` e `--lean`, em 29/12/2026 às 12:59, respondeu `OK` com uma única execução persistida, sem duplicidade, `leanRecorded: true` e 17.688 tokens (17.683 de entrada, 5 de saída, cache lido 0). O projeto ficou intacto e a limpeza terminou.
- **Cache e reutilização:** nenhuma mudança. Retomar sessões entre disparos foi descartado por misturar execuções. Pular a análise quando nada mudou é candidato a um lote futuro. Veja a [análise](consumo-tokens.md#cache-e-reutilização).

## Etapa 8.5. Aplicativo desktop em segundo plano (validação automatizada concluída)

Os lotes 8.5.1 a 8.5.6 estão implementados e passaram na [validação de 29/12/2026](#etapa-856-validação-do-pacote-e-do-instalador-validação-automatizada-concluída). Falta só a conferência manual listada nela.

### Etapas 8.5.1, 8.5.2 e 8.5.5. Bandeja, início com o Windows e preferências (testes e smoke aprovados)

- **Bandeja:** ícone com abrir, estado e saída real. Um único consentimento cobre fechar para a bandeja e manter as automações em segundo plano. Sem ícone confirmado pelo Windows, a janela não é escondida.
- **Início com o Windows:** opcional, por usuário, com início na bandeja como escolha separada. O próprio Windows guarda esse estado.
- **Configurações → Aplicativo:** só no desktop, com tudo desligado por padrão. Veja o [guia](INSTALACAO.md#bandeja-e-início-com-o-windows-opcional).
- **Saída:** com trabalho em andamento, sempre pede confirmação. Não há opção para desligar essa pergunta.
- **Código:** `apps/desktop/shell.cjs` decide, com o Electron injetado; `preferences.cjs` grava; `preload.cjs` expõe só ler e mudar estas opções, e o processo principal confere a origem e os valores.

### Etapas 8.5.3 e 8.5.4. Notificações e supervisão (testes e smoke aprovados)

- **Notificações:** opcionais, com consentimento próprio, textos fixos e clique que abre a tela do assunto. `notices.cjs` compara leituras da API local no processo principal, sem depender da página. Com elas ligadas, a página não repete os avisos.
- **Bandeja:** o menu também mostra a contagem de tarefas e, com o servidor parado, uma nova tentativa.
- **Supervisão:** `supervisor.cjs` verifica o servidor a cada 15 segundos e recupera uma queda do próprio filho até três vezes em 10 minutos. A janela não é recarregada e se reconecta à nova instância. Uma falha antes de a janela existir ainda encerra o aplicativo com a mensagem.
- **Diagnóstico:** estado, reinícios e memória aproximada, sem nomes nem caminhos. Não há detecção automática de vazamento de memória, só a linha horária no registro.
- **Limites conhecidos:** um servidor travado é avisado, não reiniciado. Depois de uma queda, o fim dos processos de agentes que o servidor antigo iniciou não é verificado. Tarefas de Áreas não geram avisos.

### Etapa 8.5.6. Validação do pacote e do instalador (validação automatizada concluída)

- **Instalador:** `npm --prefix apps/desktop run verify` confere integridade, versão, conteúdo e SHA256 sem instalar. Um instalador anterior ao código atual é recusado.
- **Smoke:** confere o rascunho do chat durante a queda, a reconexão da página e a confirmação de saída com trabalho simulado. Com `-- --real-tray`, também cria e remove um ícone real, esconde a janela e a traz de volta. Veja [comandos e limites](INSTALACAO.md#comandos).
- **Estabilidade:** nenhum defeito do aplicativo foi comprovado neste lote, então o comportamento em uso normal não mudou. A única correção foi no lançador do smoke: com `--real-tray`, `windowsHide` escondia a janela que o teste precisava mostrar.

**Validação de 29/12/2026 no Windows,** informada pelo mantenedor:

| Verificação | Resultado |
| --- | --- |
| `npm run check:all` | 724 testes do núcleo, 366 da interface e builds aprovados |
| Pacote NSIS x64 0.1.0, sem assinatura | Gerado na repetição, após um erro transitório do `icon-tool` |
| `verify` | Aprovado, com 4.829 arquivos conferidos. O SHA256 muda a cada build e não é registrado aqui |
| `smoke` | Aprovado |
| `smoke -- --real-tray` | Aprovado após a correção do lançador |

- **Exercitado de verdade:** criação e remoção do ícone na bandeja, esconder e restaurar a janela com clique enviado por código, queda do servidor temporário com rascunho preservado e reconexão, e notificação da página exibida pelo Windows.
- **Simulado:** aviso nativo do aplicativo, preferências, abertura com o Windows e trabalho em andamento.

**Conferência manual pendente,** em um usuário de teste do Windows:

1. Instalar e conferir atalho, ícone, SmartScreen, clique físico na bandeja, notificação real do aplicativo, clique nela com a janela escondida e **Não incomodar**.
2. Com uma tarefa em andamento, encerrar o `node.exe` do aplicativo e conferir a recuperação e se restou algum processo de agente órfão.
3. Conferir login real com abertura na bandeja, logoff, suspensão e retomada.
4. Fazer um ensaio longo, de algumas horas, acompanhando memória, reinícios e automações.
5. [Criar um backup](INSTALACAO.md#backup-antes-de-atualizar), atualizar sobre uma versão anterior e desinstalar, conferindo os dados, as preferências e a entrada de inicialização.
6. Decidir sobre a assinatura digital do instalador.

**Migração 5 do banco:** acrescenta às automações a opção de contexto reduzido, desligada nas existentes. Ela roda na primeira abertura e não tem caminho de volta: um Eleazar anterior não deve usar o banco migrado. Faça o [backup](INSTALACAO.md#backup-antes-de-atualizar) antes.

## Etapa 9. Gestão de orçamento e consumo (entradas 9.0 a 9.7 implementadas)

Antes desta etapa, já existiam o orçamento diário por provedor, a cota da conta do Codex, a reserva das automações e o consumo por execução. O orçamento diário considera só as rodadas de tarefas, até a ativação das leituras unificadas da 9.3.

### Entrada 9.0. Diagnóstico e contrato (concluída)

O [contrato de consumo](contrato-consumo.md) reúne o inventário, as lacunas, as decisões e o plano de migração.

- **Inventário, antes da 9.1:** o chat individual grava o consumo, mas fica fora do histórico e do orçamento. Grupos, sugestões do editor e de commit e a CLI não gravam. Planejamento, texto, revisão e consolidação aparecem no histórico, mas não no orçamento.
- **Contrato:** `src/core/consumption.ts` define um registro por chamada, com identidade estável e sem contar cópias. Valor não informado continua desconhecido, nunca zero, e um total ausente não é calculado.
- **Decisões do mantenedor:** chat e automações entram no orçamento; escopos global, provedor, projeto e automação; períodos diário, semanal e mensal; alertas em 70% e 85%; bloqueio em 90%, com reserva de 10%. Os limites serão configuráveis, sem enfraquecer a reserva de 15% das automações, sem créditos extras por padrão e sem preços presumidos.
- **Regras preservadas:** cota da conta e orçamento local são medidas separadas; nenhuma troca silenciosa de provedor; nenhuma chamada a modelo só para medir.
- **Fora desta entrada:** gravação nova, migração efetiva, telas, bloqueios e mudanças de rota.
- **Validação,** informada pelo mantenedor: `npm run check:all` aprovou 743 testes do núcleo, incluindo 19 novos em `tests/consumption.test.ts`, 366 da interface e os builds. Nenhuma chamada real foi feita para medir consumo.

### Entrada 9.1. Persistência do consumo (implementada, validação automatizada concluída)

- **Captura:** tarefas, automações, chat, grupos, coordenação, sugestões e CLI gravam cada chamada nova em `consumption_records`, com cache gravado e o uso disponível em falhas, cancelamentos e interrupções.
- **Migração 6 do banco:** cria a tabela vazia, sem exclusão em cascata. Ela roda na primeira abertura e não tem caminho de volta. Faça o [backup](INSTALACAO.md#backup-antes-de-atualizar) antes.
- **CLI:** segue `ELEAZAR_CONTROL_ROOM_DATA_DIR`, nunca migra o banco e pode ser desligada. Veja as [regras](contrato-consumo.md#pasta-de-dados-da-cli).
- **Sem mudança:** colunas e JSON antigos, leituras do histórico, rotas e interface. Os efeitos indiretos e os limites estão no [contrato](contrato-consumo.md#limites-desta-entrega).
- **Correções da revisão:** a API da OpenAI passa a informar o cache gravado, descontado da entrada. Contagens inválidas ou contraditórias deixam a entrada desconhecida, também no SDK do Codex, e a CLI do Claude não apresenta mais uma soma parcial como total.
- **Validação automatizada,** informada pelo mantenedor: depois dessas correções, `npm run check:all` aprovou 770 testes do núcleo, incluindo 19 em `tests/consumption-recording.test.ts`, 366 da interface e os builds.
- **Não validado:** primeira abertura sobre uma cópia de um banco real da versão 5 e conferência do uso em uma resposta real, paga, de cada API do grupo.

### Entrada 9.2. Importação e reconciliação do histórico (validada em cópia isolada, com importação em produção na 9.3.6)

Passos 4 e 5 do [plano de migração](contrato-consumo.md#plano-de-migração-sem-perda).

- **CLI:** `eleazar consumption inspect`, `migrate [--dry-run]` e `reconcile`, em texto ou JSON. Veja as [regras](contrato-consumo.md#importação-e-reconciliação).
- **Importação:** tarefas, automações, chat, grupos e coordenações, com backup antes, lotes que podem ser retomados e sem alterar as fontes antigas.
- **Reconciliação:** chamada a chamada, com as diferenças de escopo, data e espelhos explicadas por código.
- **Ferramentas:** `npm run validate:consumption`, que testa tudo em uma [cópia isolada](contrato-consumo.md#validar-em-uma-cópia-do-banco-real) do banco real, e `npm run benchmark:consumption-history`.
- **Sem mudança:** leituras do produto, orçamentos, rotas, telas e esquema do banco.
- **Validação automatizada,** informada pelo mantenedor: `npm run check:all` aprovou 787 testes do núcleo, incluindo 17 novos em `tests/consumption-history.test.ts`, 366 da interface e os builds.
- **Validação em cópia isolada do banco real,** informada pelo mantenedor: aprovada nas 11 verificações, incluindo WAL, integridade, interrupção e repetição. O banco original ficou intacto.
- **Benchmark sintético,** informado pelo mantenedor: 12.500 chamadas, com os [tempos no contrato](contrato-consumo.md#benchmark-sintético). Ele não indica ganho geral de desempenho.
- **Migração em produção:** não fez parte desta entrada; foi concluída depois, na 9.3.6.

### Entrada 9.3. Leituras unificadas e orçamentos (concluída, com a 9.3.6 confirmada pelo mantenedor)

Passo 6 do [plano de migração](contrato-consumo.md#plano-de-migração-sem-perda). Tudo fica desligado por padrão. Veja as [regras](contrato-consumo.md#leituras-unificadas-e-orçamentos).

- **9.3.1, diagnóstico:** inventário das leituras em `consumption inspect` e comparação das fontes em `consumption compare`.
- **9.3.2, histórico:** Execuções e consumo passa a ler `consumption_records`, com chat, grupos, sugestões, CLI e cache gravado, e os mesmos filtros.
- **9.3.3, cartões:** consumo local unificado, cota da conta e créditos aparecem separados.
- **9.3.4, orçamentos:** limites global, por provedor, projeto e automação, com alertas, bloqueio antes do envio e aviso de que o chat está incluído.
- **9.3.5, verificação:** a validação em cópia e o benchmark cobrem as novas leituras, o orçamento e a volta ao legado. Há testes novos do núcleo, da API e da interface.
- **Segurança:** a ativação é feita só no terminal, um passo por vez, e exige a importação conciliada. A volta não apaga dados.
- **Validação,** informada pelo mantenedor: `check:all` aprovado, com 813 testes do núcleo, 375 da interface e os builds. A cópia isolada da amostra real da 9.2 passou nas 23 verificações. Veja os [resultados e o benchmark](contrato-consumo.md#benchmark-sintético).
- **9.3.6, conclusão operacional:** a importação e a ativação em produção foram confirmadas localmente pelo mantenedor. Os números dessa execução não foram registrados aqui.

### Entrada 9.4. Central de Consumo (concluída, com a validação confirmada pelo mantenedor)

- **Lote A:** página própria no menu, com totais do dia, da semana e do mês, gráfico, comparação, composição, distribuição, filtros, agrupamentos e cotas das contas à parte. Veja as [regras](control-room.md#central-de-consumo).
- **Lote B, 9.4.4 a 9.4.6:** custos com preços informados e vigência, cobranças reais à parte, indicadores de eficiência com a base, barras, histórico de alertas e bloqueios, projeções e recomendações. Veja as [regras](control-room.md#custos-eficiência-e-previsões).
- **Lote C, 9.4.7:** [exportação](control-room.md#exportação) em CSV protegido contra fórmulas e em JSON versionado, com os filtros da página e todos os grupos; [benchmark e validação visual](control-room.md#benchmark-e-validação-visual) com dados sintéticos e indicadores refeitos em SQL.
- **Validação visual do lote C,** informada pelo mantenedor: 125 de 125 verificações aprovadas no Edge 159 e no Electron local 45.8.2, nos temas claro e escuro, com 390 e 1440 px.
- **Benchmark sintético do lote C,** informado pelo mantenedor: 10 mil e 100 mil chamadas, 5 iterações e seis cenários por volume, sem divergências nos indicadores conferidos por SQL. Com 100 mil, a central levou 192,25 ms em 7 dias e 1.431,35 ms em todo o período agrupado por execução, cenário em que o JSON exportado teve 60.225 KiB.
- **Validação automatizada,** informada pelo mantenedor: depois da correção do teste de exportação em `http-client.test.ts`, `npm run check:all` aprovou 846 testes do núcleo, 393 da interface e os builds.

### Entrada 9.5. Roteamento com dados de consumo (lotes A a D concluídos)

- **Lote A, 9.5.1 e 9.5.2:** o motor da 6.3 passa a considerar custo, renovação da cota, afinidade e retrabalho, com novas estratégias, configuração por finalidade e a parte de cada critério na nota. Veja as [regras](control-room.md#inteligência-de-roteamento).
- **Lote B, 9.5.3 e 9.5.4:** janelas e renovações reais sem presumir saldo, reservas de orçamento na escolha, suspensão explicada do Automático e estimativa antes de executar. Veja as regras de [cota](control-room.md#cota-e-automático) e de [roteamento](control-room.md#inteligência-de-roteamento).
- **Lote C, 9.5.5 e 9.5.6:** troca automática de provedor antes do envio, inclusive na fila, só com prova de que nada foi enviado e com rastro gravado, e a explicação "Por que este agente?". Veja as [regras](control-room.md#inteligência-de-roteamento).
- **Lote D, 9.5.7 e 9.5.8:** simulador no painel para uma tarefa hipotética, sem salvar, enviar ou consultar provedores, com comparativo e motivos; testes da troca antes de reservar, de determinismo, esgotamento, renovação, reservas e duplicidade; benchmark sintético e validação visual no navegador e no Electron local. Veja as [regras e os comandos](control-room.md#inteligência-de-roteamento).
- **Validação confirmada:** passaram 878 testes do núcleo e 400 da interface, 120 verificações visuais de roteamento e 125 de consumo no Edge e no Electron. O benchmark sintético passou com 1.000 e 10.000 execuções.

### Entrada 9.6. Gestão de consumo multiagente e de automações (concluída)

- A aprovação confere a soma das estimativas das subtarefas, escritas, revisões e consolidação em cada orçamento aplicável. O planejador e cada envio voltam a conferir a margem.
- Tarefas, coordenações e automações compartilham reservas temporárias no host. A tela de Orçamentos e a API separam essas reservas do consumo medido. Veja o [contrato de reservas](contrato-consumo.md#reservas-por-turno).
- Os testes simulam disputa de saldo, histórico insuficiente, reserva mínima, cancelamento, falha, reabertura e recusa antes de enviar.
- **Validação confirmada:** `npm run check:all` aprovou 885 testes do núcleo, 401 da interface e os builds.

### Entrada 9.7. Validação operacional e desempenho (concluída em ambiente sintético)

- A validação sintética passa pela importação, reconciliação, comparação de leituras, ranking, disputa de reservas, interrupção e recuperação. As 13 verificações passaram com 400 execuções locais simuladas.
- O host reaproveita as somas dos orçamentos e as estimativas em leituras repetidas com o mesmo banco e período. As decisões e reservas continuam sendo avaliadas a cada envio.
- A suíte final `npm run check:all` aprovou 887 testes do núcleo, 401 da interface e os builds. A repetição no Edge e no Electron aprovou as 120 verificações visuais de roteamento e as 125 de consumo.
- O benchmark de orçamentos confirmou paridade nos dois volumes. Em cinco iterações com 100 mil chamadas, as medianas foram 745,821 ms sem cache, 323,09 ms na primeira leitura e 0,547 ms com reuso.
- O [roteiro operacional](contrato-consumo.md#validação-operacional-sintética) descreve os comandos, a comparação de desempenho e os limites dos resultados.

## Etapa 10. Execução contínua de metas (10.0 a 10.5 concluídas)

### Entrada 10.0. Diagnóstico técnico e validação operacional (concluída)

- **Diagnóstico:** o [documento da 10.0](diagnostico-10.md) reúne evidências, riscos, reutilização e critérios go/no-go.
- **Ferramentas:** `validate:recovery`, `validate:endurance` e `smoke:provider`. Veja o [roteiro](diagnostico-10.md#7-roteiro-de-validação).
- **Validação confirmada:** `check:all` aprovou 897 testes do núcleo, 401 da interface e os builds. Passaram também as 13 verificações operacionais, as 7 de recuperação, o ensaio de 120 minutos no Electron com 3 quedas recuperadas e o smoke real de Codex, Claude Code e Antigravity. Veja os [resultados](diagnostico-10.md#8-resultados).
- **Decisão:** go para a 10.1. No-go para execução contínua sem acompanhamento até a 10.5 e o tratamento dos riscos R1 a R5.
- **Limites:** os ensaios longos usam agente simulado e o Electron local. Quedas com CLIs reais, aplicativo instalado e suspensão não foram cobertos.
- **Sem mudança:** código do produto, banco e interface.

### Entrada 10.1. Metas (concluída, validada em cópia do banco real)

- **Lote A:** contrato, estados, critérios verificáveis e limites obrigatórios, em `src/core/goal*.ts`.
- **Lote B:** persistência com versões, auditoria, reservas e política que só restringe.
- **Lote C, 10.1.5 e 10.1.6:** serviço e [API local](metas.md#api-local) para criar, consultar, listar, validar, editar, cancelar e arquivar, com histórico e concorrência otimista, e o ensaio `npm run validate:goals`.
- **Migração 7 do banco:** cria só as tabelas de metas. O banco original continua na versão 6 e será migrado na primeira abertura com este código, sem caminho de volta. **Antes de abrir, faça o [backup](INSTALACAO.md#backup-antes-de-atualizar)** e guarde-o fora da pasta de dados; o ensaio não cria um.
- **Fora desta entrada:** tela, planejamento, aprovação, execução, conclusão e reservas pela API.
- **Validação automatizada,** informada pelo mantenedor: `npm run check:all` aprovou 962 testes do núcleo, 401 da interface e os builds.
- **Ensaio em cópia temporária do banco real,** informado pelo mantenedor: `npm run validate:goals` aprovou as 17 verificações do [roteiro](metas.md#ensaio-da-migração-em-uma-cópia). O esquema passou da versão 6 para a 7 e de 43 para 48 tabelas, com as 1.876 linhas originais preservadas, sem problemas de chave estrangeira e com tarefas e consumo intactos. Reinício, histórico e recusa de revisão obsoleta também passaram. A cópia foi removida.
- **Não validado:** primeira abertura do banco original com este código, no host ou no aplicativo instalado.

### Entrada 10.2. Planejamento com revisão humana (concluída nos quatro lotes, com a validação confirmada pelo mantenedor)

- **Lotes A a C:** contrato e análise dos planos, planejador automático sem ferramentas e [API de revisão](metas.md#planos), com versões e decisões imutáveis.
- **Lote D, 10.2.7:** a aprovação confere de novo os tetos de tempo contra o prazo, e o plano automático reserva margem para a revisão. O ensaio `validate:goals` passou a cobrir planos, e há um [smoke real opcional](metas.md#smoke-real-do-planejador).
- **Migração 8 do banco:** cria só as tabelas de planos e decisões. O banco original continua na versão 6 e passará direto para a 8 na primeira abertura com este código, sem caminho de volta. **Antes de abrir, faça o [backup](INSTALACAO.md#backup-antes-de-atualizar)** e guarde-o fora da pasta de dados; o ensaio não cria um.
- **Sem execução:** aprovar leva a meta a `ready` e não cria tarefa nem envio. A execução é da 10.3.
- **Implementação:** feita pelo Claude Opus 5.6.
- **Validação automatizada,** informada pelo mantenedor: `npm run check:all` aprovou 1.072 testes do núcleo, 401 da interface e os builds.
- **Ensaio em cópia isolada do banco real,** informado pelo mantenedor: `npm run validate:goals` aprovou as 24 verificações do [roteiro](metas.md#ensaio-da-migração-em-uma-cópia), com o WAL incluído. O esquema passou da versão 6 para a 8 e de 43 para 50 tabelas, com as 1.876 linhas de origem preservadas e sem problemas de chave estrangeira. O banco original seguiu intacto na versão 6.
- **Smoke real pelo Eleazar via ACP,** informado pelo mantenedor: só com o Claude Haiku, sem ferramentas. Um prompt gerou um plano na versão 1, com uma etapa de leitura, e os 5.238 tokens foram conferidos. As 11 verificações passaram, a aprovação sobreviveu ao reinício sem disparar nada e o ambiente descartável foi removido.
- **Limitações:** o teto de tokens não interrompe o turno ACP, só o tempo interrompe. Não foram validados o modo Automático, outros provedores ou modelos no planejador, o aplicativo instalado nem a primeira abertura do banco original com este código.
- **Fora desta entrada:** tela e conclusão pela API.

### Entrada 10.3. Execução supervisionada (concluída nos quatro lotes, com a validação confirmada pelo mantenedor)

- **Lotes A a C:** execuções e tentativas gravadas antes do envio, despacho só de leitura em uma pasta, verificação pelo host e decisões do operador. Veja o [motor](metas.md#motor-de-execução-103).
- **Lote D:** o host monta o executor, recupera execuções interrompidas antes de escutar e o encerra com os demais serviços. A [API de execução](metas.md#execução) tem eventos SSE com retomada e memórias aprovadas, escolhidas a cada início.
- **10.3.8:** testes simulados da API, dos eventos, do encerramento e da recuperação. O ensaio `validate:goals` cobre a execução simulada e uma queda, e há um [smoke real opcional](metas.md#smoke-real-da-execução).
- **Migrações 9 e 10 do banco:** criam só as tabelas de execução e de decisões. Um banco nas versões 6 a 9 passa direto para a 10 na primeira abertura com este código, sem caminho de volta. **Antes de abrir, faça o [backup](INSTALACAO.md#backup-antes-de-atualizar)** e guarde-o fora da pasta de dados; o ensaio não cria um.
- **Implementação:** feita pelo Claude Opus 5.6.
- **Validação automatizada,** informada pelo mantenedor: `npm run check:all` aprovou 1.133 testes do núcleo, 401 da interface e os builds.
- **Ensaio em cópia do banco real,** informado pelo mantenedor: `npm run validate:goals` aprovou as 32 verificações do [roteiro](metas.md#ensaio-da-migração-em-uma-cópia), com o WAL incluído. O esquema passou da versão 6 para a 10 e de 43 para 54 tabelas, com as 1.876 linhas de origem preservadas e sem problemas de chave estrangeira. O banco original continua na versão 6.
- **Smoke real via ACP,** informado pelo mantenedor: só com o Claude Haiku e um plano manual. Um prompt levou 5.875 ms e os 9.282 tokens foram conferidos. O agente leu no arquivo o código que não estava no prompt, e a resposta aguardou a decisão, simulada pelo teste. As 16 verificações passaram, a conclusão sobreviveu ao reinício e a pasta descartável foi removida.
- **Limitações:** só leitura e uma meta por vez. Só o Claude atende às exigências da sessão. O teto de tokens não interrompe um turno. A restrição não é um sandbox do sistema operacional. Um envio sem consumo conhecido exige outro plano.
- **Não validado:** decisão de uma pessoa durante uma execução real, API com o host aberto e CLI real, queda com o CLI real, memórias em envio real, aplicativo instalado e primeira abertura do banco original com este código.
- **Fora desta entrada:** tela, escrita e execução sem acompanhamento.
- **Próximos passos:** fazer o backup antes de abrir o banco original e seguir para a 10.4, com escrita só em worktree. A execução sem acompanhamento continua bloqueada até a 10.5.

### Entrada 10.4. Perfis de autonomia (concluída nos quatro lotes, com a validação confirmada pelo mantenedor)

- **Lote A:** perfis e matriz de [permissões por meta](metas.md#permissões-104-lote-a), com escolha gravada e aprovação vinculada às políticas. Nenhuma escrita foi habilitada.
- **Lote B:** [escrita em worktree](metas.md#escrita-isolada-104-lote-b) por meta e pasta, só com o Claude via ACP.
- **Lote C:** [aprovações por ação e perfil Madrugada](metas.md#aprovações-e-madrugada-104-lote-c), com a migração 13. A execução sem acompanhamento continua bloqueada até a 10.5.
- **Lote D:** [auditoria das ações](metas.md#auditoria-das-ações-104-lote-d) ligada no host e consultável pela API, com a migração 14, e interrupção do turno quando o isolamento se perde ou quando o conteúdo de uma escrita aprovada diverge do autorizado. O `validate:goals` parte de qualquer versão de 6 a 13 e cobre as tabelas novas. Há um [smoke real opcional da escrita](metas.md#smoke-real-da-escrita).
- **Validação automatizada,** informada pelo mantenedor: `npm run check:all` aprovou 1.200 testes do núcleo, 401 da interface e os builds.
- **Ensaio em cópia do banco real,** informado pelo mantenedor: `npm run validate:goals` aprovou as 40 verificações do [roteiro](metas.md#ensaio-da-migração-em-uma-cópia), com o WAL incluído. O esquema passou da versão 6 para a 14 e de 43 para 58 tabelas, com as 1.876 linhas de origem preservadas e sem problemas de chave estrangeira. O banco original seguiu intacto na versão 6.
- **Smoke real da escrita via ACP,** informado pelo mantenedor: só com o Claude Haiku. Um prompt levou 5.947 ms e os 11.818 tokens foram conferidos. O agente apenas criou o arquivo autorizado, permitido uma vez por uma aprovação simulada, com alvo e conteúdo conferidos. As 19 verificações passaram, incluindo a pasta principal preservada com suas mudanças sem commit, a auditoria sem conteúdo, o reinício e a limpeza.
- **Limites:** só o Claude via ACP, uma meta por vez, sem sandbox do sistema operacional, tela, commit ou execução sem acompanhamento. As worktrees não são removidas automaticamente.
- **Não validado:** edição de arquivo existente em envio real, corte do turno com o CLI real (só simulado), decisão de uma pessoa durante uma execução real, API com o host aberto e CLI real, aplicativo instalado e primeira abertura do banco original com este código.
- **Próximos passos:** fazer o [backup](INSTALACAO.md#backup-antes-de-atualizar) antes de abrir o banco original, que migrará sem caminho de volta, e seguir para a 10.5.

### Entrada 10.5. Checkpoints e recuperação (concluída, com a validação confirmada pelo mantenedor)

- **Lote A:** [checkpoints, estado do envio, mudanças externas e fila](metas.md#checkpoints-e-recuperação-105-lote-a), com a migração 15, sem caminho de volta. Trata o risco R2.
- **Lote B:** [processos e vagas](metas.md#processos-e-vagas-105-lote-b), sem migração. Trata os riscos R1 e R3.
- **Lote C:** [suspensão, relógio, rede e cota](metas.md#suspensão-relógio-rede-e-cota-105-lote-c), sem migração. Trata o risco R9 nas metas. A retomada após a cota ainda não tem um provedor embutido que atenda às exigências.
- **Lote D:** [validação operacional](diagnostico-10.md#7-roteiro-de-validação) ampliada. `validate:recovery` cobre os riscos R1 a R5 com metas do motor real e um Claude simulado, `validate:endurance` ganhou `--goals`, e `validate:goals` e os smokes conferem as regras novas.
- **Validação automatizada,** informada pelo mantenedor: `npm run check:all` aprovou 1.267 testes do núcleo, 401 da interface e os builds.
- **Recuperação,** informada pelo mantenedor: `validate:recovery` aprovou as 15 verificações.
- **Ensaio de 120 minutos com `--goals`,** informado pelo mantenedor: no Electron local, com agente simulado, 3 de 3 quedas recuperadas e nenhum comando órfão. A memória cresceu 4 MB no aplicativo e 11 MB no servidor.
- **Ensaio em cópia do banco real,** informado pelo mantenedor: `validate:goals` aprovou as 44 verificações, da versão 6 para a 15 do esquema.
- **Smokes reais via ACP,** informados pelo mantenedor: só com o Claude Haiku, a leitura usou 9.293 tokens e a escrita, 11.805. Os dois passaram.
- **Não validado:** suspensão, hibernação e queda de rede reais, queda com o CLI real, aplicativo instalado e primeira abertura do banco original com este código.
- **Sem acompanhamento:** continua bloqueado até uma aprovação humana própria, mesmo com tudo aprovado.

### Entrada 10.6. Painel de metas (implementada, validada na 10.8)

- **Entrega:** [painel](metas.md#painel-106) no menu Metas, com cadastro, planos, execução supervisionada, decisões, evidências e registros, sobre um cliente tipado da API existente.
- **Sem mudança:** núcleo, rotas, banco e permissões. Não há migração, e a execução sem acompanhamento continua desligada.
- **Testes:** simulados, da interface e do cliente HTTP.
- **Limites:** a caixa geral e as notificações vieram na 10.7, e a escolha de memórias, na 10.8.1.

### Entrada 10.7. Consolidação e entrega (implementada, validada na 10.8)

- **Entrega:** [relatório, commit e push com aprovação](metas.md#entrega-107), texto de PR, acesso pela Central Git, caixa geral e notificações. Sem migração.
- **Manual:** abertura de PR, merge e remoção de worktrees.

### Entrada 10.8. Validação prolongada e piloto limitado (em andamento)

- **Ensaio de 120 minutos com `--goals`,** informado pelo mantenedor, no motor da 10.5: 118 metas exercitadas, 3 quedas recuperadas em 2.157, 5.848 e 1.903 ms, nenhum processo órfão e crescimento de 4 MB no aplicativo e 11 MB no servidor.
- **Ensaio adicional de 55 minutos na versão integrada,** informado pelo mantenedor: no Electron local, com agente simulado, 53 metas exercitadas, 3 de 3 quedas recuperadas em 2.171, 5.835 e 15.820 ms e nenhum comando órfão. O resultado de memória é inconclusivo pela duração. Não substitui o ensaio de 120 minutos.
- **`check:all`,** informado pelo mantenedor: 1.284 testes do núcleo e 427 da interface aprovados, antes do ajuste de contraste.
- **Validação visual,** informada pelo mantenedor: [`validate:goals-ui`](metas.md#validação-visual-108) aprovou 616 de 616 verificações depois do ajuste de contraste, no roteiro anterior à 10.8.1.
- **Piloto real supervisionado,** informado pelo mantenedor: [`pilot:goal`](metas.md#piloto-real-supervisionado-108) aprovou 29 verificações com o Claude Haiku, em 2 prompts, 22.389 tokens e 11.840 ms. Criou um arquivo na worktree, com uma única aprovação, dada pelo roteiro, e fez a leitura dependente. Diff, entrega e checkpoints conferidos; pasta principal intacta.
- **Correção:** fechar a aprovação de commit ou push devolve o foco ao botão que a abriu.
- **Pendente:** usar um leitor de tela real; testar suspensão e rede reais; decidir uma meta com o CLI real pelo painel.
- **Sem acompanhamento:** continua bloqueado. Nada nesta entrada o libera.

#### Rodada 10.8.1. Lacunas do painel (implementada e validada)

- **Memórias por etapa:** [escolha explícita](metas.md#painel-106) ao iniciar, retomar ou repetir, com a API existente. Sem migração nem rota nova.
- **Validação ampliada:** `validate:goals-ui` passa a criar, editar, planejar e decidir pelo painel, no host sintético, e a ler um histórico maior. O total de verificações muda.
- **Correções:** o foco vai ao título quando o controle usado some; o fim dos registros recebe o foco de "Carregar mais"; o editor do plano aponta a etapa sem critério.
- **Validação,** informada pelo mantenedor: 1.384 de 1.384 verificações visuais aprovadas no Edge e no Electron, e 129 testes focados.

Os riscos e pré-requisitos de cada entrada estão na [sequência da Etapa 10](diagnostico-10.md#5-sequência-de-101-a-108).

## Etapa 11. Biblioteca de skills e agentes

### Entrada 11.0. Impacto e uso das skills (implementada e validada)

- **Diagnóstico:** os vínculos já existiam em `agent_profiles` e nas tarefas, mas a tela de skills não os mostrava. Cancelar a exclusão fechava o editor e perdia o rascunho, e falhas ao salvar ou excluir não apareciam.
- **Entrega:** [impacto por skill, links para os agentes, filtro por uso e avisos](control-room.md#skills-e-agentes) antes de editar, excluir ou substituir na importação. As falhas do catálogo agora aparecem na tela.
- **Sem mudança:** núcleo, API, banco e permissões. Não há migração nem chamada externa.
- **Validação,** informada pelo mantenedor: 168 verificações visuais de `validate:catalog-ui` e 105 testes selecionados da interface aprovados.
- **Limites:** só conta tarefas em aberto que escolheram a skill diretamente. A falta de aviso no editor de agentes foi resolvida na 11.1.

### Entrada 11.1. Revisão da importação do catálogo (implementada e validada)

- **Entrega:** [comparação por linha, decisão por conflito e resumo dos efeitos](control-room.md#skills-e-agentes) para skills e agentes. A escolha geral continua disponível.
- **Vínculos:** o agente importado segue a skill dos arquivos, inclusive quando ela entra como cópia. Antes, ficava ligado à skill atual.
- **Segurança:** prévia obsoleta recusada, gravação em uma única transação e segredos aparentes omitidos da comparação. Nada é executado.
- **Rascunhos:** skills e agentes pedem confirmação antes de qualquer saída que perca o texto.
- **Mudanças de comportamento:** cópias idênticas nos arquivos são lidas uma vez; itens acima do limite ou com provedor inválido são ignorados com aviso; dois itens não podem substituir o mesmo.
- **Sem mudança:** esquema do banco, permissões e formato antigo da API.
- **Testes:** núcleo, API e interface, simulados, e `validate:catalog-ui` ampliado.
- **Validação,** informada pelo mantenedor: `npm run check:all` aprovou 1.291 testes do núcleo e 440 da interface, e `validate:catalog-ui` aprovou 232 verificações visuais.
- **Limites:** comparações longas são resumidas, e a detecção de segredos é heurística. Clientes antigos não enviam a revisão e não têm a recusa de prévia obsoleta.

### Entrada 11.2. Desfazer a última importação (implementada e validada)

- **Entrega:** [prévia e confirmação para desfazer a última importação](control-room.md#skills-e-agentes) em Skills e Agentes. Os substituídos voltam com ID, vínculos e datas originais, e os adicionados saem, em uma única transação.
- **Bloqueios:** qualquer mudança posterior no catálogo, tarefa nova ou em andamento que use itens afetados e citação nova no chat. Nada é mesclado nem apagado à força.
- **Limites:** uma reversão por host, só em memória, por 30 minutos. Reiniciar o host a descarta. Importações pelo comando `eleazar skills import` não podem ser desfeitas.
- **Sem mudança:** esquema do banco, permissões e formato da API de importação.
- **Testes:** núcleo, API e interface, simulados ou em banco temporário.
- **Validação,** informada pelo mantenedor: `npm run check:all` aprovou 1.293 testes do núcleo, 442 da interface e os builds. No Edge e no Electron, `validate:catalog-ui` aprovou 232 de 232 verificações do catálogo, e o painel de metas, no roteiro da 10.8.1, 1.384 de 1.384.
- **Não validado:** o diálogo de desfazer no roteiro visual; ele é coberto apenas pelos testes de componentes.

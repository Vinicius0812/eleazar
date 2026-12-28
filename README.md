<p align="center"><img src="docs/assets/eleazar-maestro.svg" width="112" alt="Ilustração de um maestro com a batuta erguida"></p>

# Eleazar

**Organize tarefas de código e acompanhe o trabalho dos seus agentes de IA em um só lugar.**

O Eleazar roda na sua máquina e coordena provedores como **Codex**, **Claude Code** e **Antigravity**. Você descreve uma tarefa, escolhe quem vai executá-la ou deixa o Eleazar escolher um provedor, e revisa o resultado. O projeto leva o nome do maestro brasileiro Eleazar de Carvalho: o Eleazar coordena; os agentes executam.

- **Control Room:** interface visual para conversar, organizar projetos, acompanhar execuções e revisar alterações.
- **CLI:** interface de linha de comando para diagnosticar provedores, ver o roteamento de uma tarefa ou executar um pedido sem abrir o painel.

## Aplicativo para Windows x64

Para um passo a passo voltado a analistas (gerar, distribuir, instalar, atualizar e desinstalar), veja o [guia de instalação do Eleazar desktop](docs/INSTALACAO.md).

O instalador local `apps/desktop/release/Eleazar-Setup-0.1.0-x64.exe` instala o Eleazar só para o usuário atual. Abra **Eleazar** pelo menu Iniciar. O aplicativo inclui Node.js, SQLite e a interface do Control Room. As contas e ferramentas externas dos provedores continuam dependendo da sua configuração local. Esta compilação não tem assinatura digital.

Feche outras instâncias do servidor de desenvolvimento antes de abrir o aplicativo. Ele usa as portas locais `4173` e `4317` e encerra o servidor ao sair. O banco, os backups e o arquivo opcional `providers.json` ficam em `%APPDATA%\Eleazar\.eleazar`. O instalador não importa o banco da pasta de desenvolvimento.

Para gerar o instalador a partir do código, use Node.js x64 22.12 ou superior no Windows e execute na raiz do repositório:

```powershell
npm ci
npm ci --prefix apps/control-room
npm ci --prefix apps/desktop
npm --prefix apps/desktop run build
npm --prefix apps/desktop run smoke
```

O teste abre uma cópia temporária do aplicativo em janela oculta, cria um projeto de exemplo e verifica a edição no Monaco sem chamar modelos nem executar o instalador.

## Comece pelo Control Room

**Você precisa de:** Node.js 22 ou superior e npm. Para rodar uma tarefa, configure pelo menos um [provedor compatível](#provedores-e-privacidade). Git é opcional para trabalhar numa pasta comum; instale o GitHub CLI (`gh`) e entre na sua conta se quiser usar pull requests pelo painel.

Com Git, clone o repositório como abaixo. Sem Git, baixe o ZIP em **Code → Download ZIP**, extraia e rode os três comandos `npm` na pasta extraída:

```sh
git clone https://github.com/Vinicius0812/eleazar.git
cd eleazar
npm ci
npm ci --prefix apps/control-room
npm run control-room
```

1. Abra [127.0.0.1:5173](http://127.0.0.1:5173).
2. Em **Configurações → Provedores**, confira se o provedor que você quer usar está disponível e conectado.
3. Em **Projetos**, cadastre a pasta do projeto em que quer trabalhar. Ela pode ser diferente da pasta onde você instalou o Eleazar.
4. Em **Tarefas**, crie um pedido pequeno, como “Revise o tratamento de erros deste projeto e sugira melhorias”. Use **Só salvar na fila** para revisar o pedido antes de executar, ou **Criar e executar** para começar na hora.
5. Acompanhe o andamento na tarefa e revise a resposta e os arquivos antes de publicar qualquer mudança. Decisões pendentes aparecem em **Precisa de você**.

![Control Room com uma proposta de tarefa para o usuário revisar](docs/telas/select-proprio/chat-proposta-1280-claro.png)

**Onde os arquivos mudam?** Por padrão, o painel usa uma cópia separada (uma *worktree*) para tarefas cujas pastas são repositórios Git. Essa cópia parte do último commit e não inclui suas alterações não commitadas. Em pastas comuns, o agente trabalha nos arquivos originais. Confira esse modo na página do projeto antes de executar. Commit, push e abertura de PR pelo painel têm uma etapa explícita de revisão e aprovação.

## Chat em grupo

Na interface local direta, escolha **Chat → Chat em grupo (CLI/ACP)**. Selecione de um a três participantes com pares distintos de provedor e modelo. Você pode comparar dois modelos da mesma conta. O painel mostra os modelos anunciados e os motivos de bloqueio. Cada CLI precisa de uma sessão oficial autenticada com isolamento de ferramentas.

Escreva a mensagem e confirme o envio. Uma menção como `@Claude` direciona a rodada aos modelos selecionados daquele provedor. Sem menções, todos os selecionados participam. Cada destino recebe a mensagem comum, sua atribuição e até 12 mensagens anteriores do grupo CLI, que podem incluir atribuições e respostas de outros participantes. Há consumo das assinaturas. É possível cancelar as respostas separadamente.

Não há fallback para as APIs externas nem para o Chat normal. O uso dos CLIs e o login nas outras funções do Eleazar não mudam. Veja os [critérios e limites da validação](docs/chat-em-grupo-cli.md).

Para dividir um pedido de projeto em subtarefas com aprovação e consolidação, use **Code → Coordenar modelos**. Acompanhe todas as coordenações em **Orquestração**. Veja [uso e limites](docs/coordenacao-de-modelos.md).

### Demonstração local

Para experimentar a divisão manual de duas tarefas sem usar modelos reais, inicie o Control Room no PowerShell assim:

```powershell
$env:ELEAZAR_GROUP_CHAT_DEMO = "1"
npm run control-room
```

Na aba **Chat**, escolha **Chat em grupo (demonstração)**. Escreva a mensagem comum e uma tarefa diferente para cada participante. As duas respostas simuladas aparecem separadas e podem ser interrompidas individualmente. A demonstração não envia mensagens ao Claude ou ao Codex, não usa cota, não lê arquivos e não executa comandos. As respostas só mostram a tarefa recebida; o modo fica desabilitado sem a variável. O chat normal permanece disponível.

### Provedores reais por API (piloto separado, desabilitado por padrão)

Este modo é um experimento separado, não um requisito para usar o Eleazar ou para conectar as contas dos CLIs. O modo **Chat em grupo (APIs externas)** usa [OpenAI Responses](https://developers.openai.com/api/reference/resources/responses/methods/create) e [Anthropic Messages](https://platform.claude.com/docs/en/api/messages/create), não os CLIs ou o saldo incluído em suas assinaturas. As APIs exigem chaves próprias e podem cobrar separadamente. Não há opção para criar uma conta, fazer login ou comprar créditos pelo Eleazar.

No PowerShell 7, em um terminal local e separado dos projetos, configure as variáveis do grupo. Digite as chaves sem as colocar no comando, em arquivos ou em commits:

```powershell
$env:ELEAZAR_GROUP_CHAT_OPENAI_API_KEY = Read-Host -MaskInput "Chave de API OpenAI para o grupo"
$env:ELEAZAR_GROUP_CHAT_ANTHROPIC_API_KEY = Read-Host -MaskInput "Chave de API Anthropic para o grupo"
$env:ELEAZAR_GROUP_CHAT_OPENAI_MODEL = Read-Host "Identificador de modelo OpenAI com saída textual"
$env:ELEAZAR_GROUP_CHAT_ANTHROPIC_MODEL = Read-Host "Identificador de modelo Anthropic com saída textual"
$env:ELEAZAR_GROUP_CHAT_LIVE = "1"
npm run control-room
```

Abra o painel diretamente em [127.0.0.1:5173](http://127.0.0.1:5173), na mesma máquina, sem proxy, túnel ou acesso remoto. Na aba **Chat**, selecione **Chat em grupo (APIs externas)**, escreva uma tarefa para cada provedor e confirme o envio. Cada API recebe somente a tarefa que lhe foi atribuída; a mensagem principal é uma nota local. Nenhum histórico, resposta de outro provedor, arquivo, ferramenta ou configuração do CLI é incluído. Respostas não textuais não são aceitas. O cancelamento interrompe a espera local, mas não garante que um provedor reverta processamento ou cobrança já iniciados. As políticas de tratamento de dados de cada provedor continuam aplicáveis.

Sem as quatro configurações e o opt-in explícito, o modo real não fica disponível. A demonstração continua separada e não há troca automática de modo ou de provedor. Ao terminar, feche o terminal usado para configurar as chaves.

## Use pelo terminal

Para experimentar **só o CLI**, basta instalar as dependências da raiz com `npm ci`; não é preciso iniciar o Control Room.

```sh
npm run build
node dist/src/cli.js help
node dist/src/cli.js doctor
node dist/src/cli.js plan "Revise o tratamento de erros"
```

| Comando | O que faz |
| --- | --- |
| `doctor` | Diagnostica os provedores locais. Não envia prompts aos modelos. |
| `probe` | Verifica conexão ACP, login e modelos de Codex, Claude e Antigravity. Só envia prompt com `--send-prompt`. Veja [validação dos provedores reais](docs/validacao-provedores.md). |
| `plan` | Classifica o pedido e mostra qual provedor seria escolhido. Não elabora um plano de implementação nem executa a tarefa. Pode verificar a conexão ou o login do provedor. |
| `run` | Envia a tarefa ao provedor e usa a pasta indicada por `--cwd`. Não cria uma tarefa no painel nem uma cópia separada do projeto. |
| `skills import` | Importa skills locais do Codex e do Claude para o banco do Control Room da pasta atual. |
| `cross-review` | Faz uma revisão cruzada entre Codex e Claude. Requer terminal interativo, ambos autenticados, checkout Git limpo e arquivos já rastreados indicados por `--file`. O diff só vai ao revisor depois da sua confirmação no terminal. |

Exemplo de **execução real**. Ajuste o caminho e use um provedor configurado:

```powershell
node dist/src/cli.js run "Revise o tratamento de erros, sem editar arquivos" --provider claude --cwd "C:\Projetos\meu-projeto"
```

Acrescente `--restricted` para usar o modo mais restrito do provedor sem conceder permissões, e `--effort <nível>` para escolher um nível de raciocínio anunciado. Veja os [limites do modo restrito](docs/validacao-provedores.md#modo-restrito-e-nível-de-raciocínio).

O comando `run` pode produzir alterações conforme o pedido e as permissões do provedor. Para só ver o roteamento, use `plan`. Execute os comandos a partir da pasta do Eleazar para usar o mesmo `.eleazar/providers.json` e as mesmas preferências do painel. Passar `--cwd` ao `run` muda a pasta de trabalho do agente, não a pasta de configuração do Eleazar.

### Saída JSON para scripts

Após o build, chame o ponto de entrada diretamente com `--json`. Assim, os banners do npm não se misturam à saída:

```sh
node dist/src/cli.js doctor --json
node dist/src/cli.js plan "Revise o tratamento de erros" --json
```

Numa integração, mantenha `stdout` e `stderr` separados. Verifique também os campos da resposta: `plan` pode retornar `selected: null`, e `run --json` pode retornar `result.status: "error"` sem um código de saída diferente de zero. Não use `cross-review` em automações sem terminal.

## Integração com outros projetos

O **MCP** funciona como um adaptador: outro aplicativo pergunta ao Eleazar como está uma tarefa, sem precisar abrir o painel. Já o **ACP** é usado no sentido inverso: o Eleazar o usa para conversar com agentes de IA.

### Piloto MCP: consulte uma tarefa local

O piloto oferece uma única ferramenta, `eleazar_task_status`. Você escolhe **um projeto e uma tarefa** na configuração do cliente. A ferramenta não aceita parâmetros e devolve apenas `status` e `updatedAt`. Ela não lista tarefas, não lê arquivos de projeto, não envia prompts, não executa comandos e não altera o banco.

1. Na raiz do Eleazar, rode `npm ci` e `npm run build`.
2. No Control Room, abra uma tarefa e procure **Detalhes da tarefa → Consulta via MCP**. Use os dois IDs mostrados ali ou clique em **Copiar argumentos MCP** para copiar a lista `args` completa, com um marcador para o caminho da instalação.
3. Em um cliente MCP confiável **na mesma máquina**, configure um servidor local por `stdio` com os valores abaixo. Use o caminho absoluto da instalação do Eleazar, a mesma pasta cujo `.eleazar/control-room.sqlite` o painel usa. Não envie o banco nem configure este piloto para acesso remoto. Mesmo sendo local, o cliente pode encaminhar o status a um provedor, dependendo da sua configuração.

Exemplo no formato de clientes que usam `mcpServers` (ajuste os caminhos e os dois IDs):

```json
{
  "mcpServers": {
    "eleazar": {
      "command": "node",
      "args": [
        "C:/Projetos/eleazar/dist/src/mcp/cli.js",
        "--control-room-dir", "C:/Projetos/eleazar",
        "--project-id", "<UUID_DO_PROJETO>",
        "--task-id", "<UUID_DA_TAREFA>"
      ]
    }
  }
}
```

Peça ao cliente para chamar `eleazar_task_status` sem parâmetros. Exemplo: `{"status":"queued","updatedAt":"2026-12-12T12:30:00.000Z"}`. Se a tarefa não estiver no projeto escolhido ou for removida, a consulta falha sem revelar outras tarefas. Para trocar de tarefa ou deixar de compartilhá-la, altere ou remova a configuração e reinicie a conexão MCP. Não é necessário manter o painel aberto depois que a tarefa foi criada. Chame o arquivo compilado direto, sem `npm run`: a saída padrão é reservada ao protocolo.

O CLI compilado continua disponível para scripts próprios. A [API HTTP do Control Room](docs/control-room.md#contratos-e-fluxo) não é um endpoint MCP.

## Provedores e privacidade

- Use sua própria conta autenticada no CLI do provedor. O Eleazar não faz login por você nem copia credenciais.
- No modo **Automático**, o Eleazar considera apenas provedores ativos, habilitados para o modo e com login confirmado. Se você escolher um provedor específico, a tarefa não é redirecionada para outro.
- O painel e a API escutam apenas na própria máquina; o estado do painel fica em `.eleazar/control-room.sqlite`. **Local não significa offline:** executar uma tarefa pode enviar o pedido e o contexto necessário ao provedor escolhido. Não inclua senhas ou conteúdo que você não pode compartilhar.
- O Antigravity requer `agy` 1.5 ou superior. Não use esse provedor em projetos no diretório temporário do sistema: veja a [limitação de permissões](docs/control-room.md#turnos-worktrees-e-ações-de-saída).

## Para consultar depois

- [Guia do Control Room](docs/control-room.md): projetos, permissões, histórico, Git e configuração de provedores ACP.
- [Arquitetura do núcleo](docs/architecture.md): roteamento, registro de provedores e persistência.
- Para validar uma contribuição, rode `npm run check:all` na raiz. A validação cobre núcleo, interface e contrato HTTP local.
- Para consultar as próximas entregas, consulte o [roadmap do Eleazar](docs/roadmap.md).

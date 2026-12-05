<p align="center"><img src="docs/assets/eleazar-maestro.svg" width="112" alt="Ilustração de um maestro com a batuta erguida"></p>

# Eleazar

**Organize tarefas de código e acompanhe o trabalho dos seus agentes de IA em um só lugar.**

O Eleazar roda na sua máquina e coordena agentes como **Codex**, **Claude Code** e **Antigravity**. Você descreve uma tarefa, escolhe quem vai executá-la ou deixa o Eleazar sugerir um agente, e revisa o resultado. O projeto leva o nome do maestro brasileiro Eleazar de Carvalho: o Eleazar coordena; os agentes executam.

- **Control Room:** interface visual para conversar, organizar projetos, acompanhar execuções e revisar alterações.
- **CLI:** interface de linha de comando para diagnosticar provedores, ver o roteamento de uma tarefa ou executar um pedido sem abrir o painel.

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
2. Em **Configurações → Agentes**, confira se o provedor que você quer usar está disponível e conectado.
3. Em **Projetos**, cadastre a pasta do projeto em que quer trabalhar. Ela pode ser diferente da pasta onde você instalou o Eleazar.
4. Em **Tarefas**, crie um pedido pequeno, como “Revise o tratamento de erros deste projeto e sugira melhorias”. Use **Só salvar na fila** para revisar o pedido antes de executar, ou **Criar e executar** para começar na hora.
5. Acompanhe o andamento na tarefa e revise a resposta e os arquivos antes de publicar qualquer mudança. Decisões pendentes aparecem em **Precisa de você**.

![Control Room com uma proposta de tarefa para o usuário revisar](docs/telas/select-proprio/chat-proposta-1280-claro.png)

**Onde os arquivos mudam?** Por padrão, o painel usa uma cópia separada (uma *worktree*) para tarefas cujas pastas são repositórios Git. Essa cópia parte do último commit e não inclui suas alterações não commitadas. Em pastas comuns, o agente trabalha nos arquivos originais. Confira esse modo na página do projeto antes de executar. Commit, push e abertura de PR pelo painel têm uma etapa explícita de revisão e aprovação.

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
| `plan` | Classifica o pedido e mostra qual provedor seria escolhido. Não elabora um plano de implementação nem executa a tarefa. Pode verificar a conexão ou o login do provedor. |
| `run` | Envia a tarefa ao provedor e usa a pasta indicada por `--cwd`. Não cria uma tarefa no painel nem uma cópia separada do projeto. |
| `skills import` | Importa skills locais do Codex e do Claude para o banco do Control Room da pasta atual. |
| `cross-review` | Faz uma revisão cruzada entre Codex e Claude. Requer terminal interativo, ambos autenticados, checkout Git limpo e arquivos já rastreados indicados por `--file`. O diff só vai ao revisor depois da sua confirmação no terminal. |

Exemplo de **execução real**. Ajuste o caminho e use um provedor configurado:

```powershell
node dist/src/cli.js run "Revise o tratamento de erros, sem editar arquivos" --provider claude --cwd "C:\Projetos\meu-projeto"
```

O comando `run` pode produzir alterações conforme o pedido e as permissões do provedor. Para só ver o roteamento, use `plan`. Execute os comandos a partir da pasta do Eleazar para usar o mesmo `.eleazar/providers.json` e as mesmas preferências do painel. Passar `--cwd` ao `run` muda a pasta de trabalho do agente, não a pasta de configuração do Eleazar.

### Saída JSON para scripts

Após o build, chame o ponto de entrada diretamente com `--json`. Assim, os banners do npm não se misturam à saída:

```sh
node dist/src/cli.js doctor --json
node dist/src/cli.js plan "Revise o tratamento de erros" --json
```

Numa integração, mantenha `stdout` e `stderr` separados. Verifique também os campos da resposta: `plan` pode retornar `selected: null`, e `run --json` pode retornar `result.status: "error"` sem um código de saída diferente de zero. Não use `cross-review` em automações sem terminal.

## Integração com outros projetos

O Eleazar **ainda não oferece um servidor [MCP](https://ts.sdk.modelcontextprotocol.io/v2/get-started/first-client.html)**. O **ACP** (*Agent Client Protocol*) conecta o Eleazar aos agentes; não permite registrar o Eleazar como uma ferramenta MCP em outro aplicativo.

Hoje, um projeto pode chamar o CLI compilado e ler seu JSON, ou integrar-se diretamente ao núcleo TypeScript. A [API HTTP do Control Room](docs/control-room.md#contratos-e-fluxo) é local e não é um endpoint MCP. Para oferecer o Eleazar a um cliente MCP na mesma máquina, a proposta é adicionar um adaptador separado que se comunique pela entrada e saída padrão (`stdio`), reaproveitando o núcleo. Uma primeira versão pode expor só diagnóstico e roteamento, sem executar tarefas, ler código do projeto ou editar arquivos.

## Provedores e privacidade

- Use sua própria conta autenticada no CLI do provedor. O Eleazar não faz login por você nem copia credenciais.
- No modo **Automático**, o Eleazar considera apenas provedores ativos, habilitados para o modo e com login confirmado. Se você escolher um provedor específico, a tarefa não é redirecionada para outro.
- O painel e a API escutam apenas na própria máquina; o estado do painel fica em `.eleazar/control-room.sqlite`. **Local não significa offline:** executar uma tarefa pode enviar o pedido e o contexto necessário ao provedor escolhido. Não inclua senhas ou conteúdo que você não pode compartilhar.
- O Antigravity requer `agy` 1.5 ou superior. Não use esse provedor em projetos no diretório temporário do sistema: veja a [limitação de permissões](docs/control-room.md#turnos-worktrees-e-ações-de-saída).

## Para consultar depois

- [Guia do Control Room](docs/control-room.md): projetos, permissões, histórico, Git e configuração de provedores ACP.
- [Arquitetura do núcleo](docs/architecture.md): roteamento, registro de provedores e persistência.
- Para validar uma contribuição: `npm run check` na raiz e `npm run check --prefix apps/control-room` para a interface.

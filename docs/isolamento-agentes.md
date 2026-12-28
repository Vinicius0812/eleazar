# Isolamento dos agentes

O objetivo é um chat sem ferramentas e Áreas com acesso verificável só no escopo, principalmente no Windows. A etapa 7.4.2.1 fez o diagnóstico e a prova de conceito, sem mudar o código de produção. As etapas 7.4.2.2 a 7.4.2.5 aplicaram [os controles viáveis no host](#controles-aplicados). Nenhuma delas liberou um provedor nem criou um sandbox do sistema operacional.

## Conclusão

- **O isolamento atual é cooperativo.** O Eleazar decide bem os pedidos de permissão que recebe, mas não impede o processo do agente de acessar arquivos sem pedir. O agente roda com a conta do Windows do usuário.
- **As permissões do Node contêm um agente escrito em Node, mas não os provedores reais.** Claude e Codex usam uma ponte Node que inicia um CLI nativo, e o Antigravity já é nativo. Um programa nativo não herda essas permissões.
- **Conter um CLI nativo exige o sistema operacional**, com AppContainer, outra conta ou máquina virtual. Isso está fora do que esta etapa podia alterar.
- **Codex e Antigravity continuam bloqueados** no chat em grupo e nas Áreas.

## Controles aplicados

A decisão fica em [`src/core/isolation.ts`](../src/core/isolation.ts). Para cada papel (`group`, `coordinator`, `reviewer` e `area`), ela informa se o provedor é elegível, a garantia e o motivo:

- `guarantee` é `cooperative`, quando o provedor aplica o limite e pede permissão ao host, ou `none`.
- `osSandbox` é sempre `false`. Níveis de processo ou de sistema não existem no código, porque nenhum adaptador os aplica.
- A elegibilidade vem da política declarada pelo adaptador revisado. Login, `probe` aprovado e modo restrito não a alteram.

| Onde | Controle |
| --- | --- |
| Todo turno com `tools: "deny"` | O `AcpClient` interrompe no primeiro evento de ferramenta, inclusive uma atualização parcial sem início. Descarta o que vier depois, cancela a sessão e encerra o processo. Vale para grupo, coordenação, revisão, Chat geral, propostas de tarefas e sugestões. Pedidos de permissão são recusados, e o turno pode terminar em texto |
| Grupo, coordenador e revisores | O transporte de texto só aceita provedores elegíveis, mesmo que outro anuncie modelos. A conferência de plugins, MCP e hooks antes do prompt continua igual |
| Antes de executar em uma Área | A tarefa é recusada se a pasta tiver link simbólico, junction ou arquivo com mais de um hard link. O evento `area_scope` guarda a garantia e quantos itens foram conferidos ou ignorados |
| Durante o turno em uma Área | Uma ferramenta concluída sem permissão do host, ou com nome diferente do autorizado, interrompe o turno. No Claude, o nome do fim vem de `_meta.claudeCode.toolName`, porque a ponte não repete `name`. A violação aparece no histórico de decisões automáticas. Pedidos de outra sessão são recusados |
| Turnos vigiados: sem ferramentas ou em uma Área | O cliente anuncia `session.compaction`. Assim, a ponte do Claude informa a compactação automática do contexto como tal, e não como uma ferramenta concluída, que interromperia uma tarefa legítima |
| Plano de coordenação | Cada participante é conferido no papel dele ao criar, salvar e aprovar. Sem a garantia, o plano é bloqueado com o motivo e sem troca de provedor. A execução guarda a lista em `isolation` |
| Fim de uma subtarefa de escrita | Se o processo do agente não confirmar o encerramento, a subtarefa falha e a pasta continua reservada até ele terminar |

Os motivos aparecem em **Configurações → Modo e raciocínio**, nas opções do grupo e nos erros do plano.

### O que estes controles não garantem

- **Um agente que age sem informar continua sem contenção.** A interrupção depende do evento que ele envia. Se a ferramenta já rodou, parar o turno não desfaz o efeito.
- **Uma violação em Área é percebida depois da conclusão.** O Eleazar não reverte os arquivos; confira-os na revisão da tarefa ou na Central Git.
- **A conferência de vínculos vale para o momento em que é feita.** Um vínculo criado durante o turno só é barrado se aparecer em um pedido de permissão. Itens ocultos, dependências, saídas de build e credenciais conhecidas ficam fora dela, porque a política por arquivo já os recusa. Uma Área com mais de 50.000 itens elegíveis é recusada.
- **O encerramento confirmado é o do processo principal.** Um descendente destacado pode continuar vivo. Se o Eleazar reiniciar, a reserva da pasta se perde.
- **Em tarefas de Área fora de coordenações,** um encerramento não confirmado gera só um aviso na rodada.
- **Uma sessão somente leitura** (`tools: "read"`) usa ferramentas por definição e não é interrompida.
- **No grupo e nos turnos de texto da coordenação, o motivo da interrupção não aparece.** O participante é marcado como falho com uma mensagem geral, que não distingue ferramenta, login e queda do CLI.
- **Um fim de ferramenta sem nenhum nome** é aceito quando a chamada foi autorizada. Não há com o que comparar.

### Validação

| Teste | Situação |
| --- | --- |
| `tests/agent-isolation.test.ts` (prova de conceito) | 14 de 14 aprovados no Windows, em rodada local informada pelo mantenedor |
| `tests/isolation-controls.test.ts` e `tests/isolation-host.test.ts` (7.4.2.2 a 7.4.2.5) | Aprovados em rodada local informada pelo mantenedor, com 627 testes do núcleo e 343 da interface (2 workers), antes da etapa 7.4.3 |
| Testes focais de isolamento e multiagente, com as correções da 7.4.3 | 31 de 31 aprovados em rodada local informada pelo mantenedor, antes da etapa 7.5 |
| [Smoke do Claude real](validacao-provedores.md#rodada-real-do-smoke-em-28122026) | Aprovado em 28/12/2026, com dois papéis e dois prompts. Cobre só turnos de texto do Claude |
| `tests/area-turn.test.ts` e a extração da 7.5 | Escritos, com execução pendente |
| Claude real em uma Área com estes controles | Não executado. O formato dos eventos foi conferido no código da ponte 0.107.0, não em uma sessão real |

Os testes da 7.4.2 usam um [agente simulado próprio](../tests/fixtures/fake-tool-activity-agent.mjs) e adaptadores falsos. A fixture da prova de conceito não mudou. O teste da 7.4.3 percorre o caminho de produção inteiro, dos serviços de grupo e coordenação até um processo ACP por turno. Só o [programa do agente](../tests/fixtures/fake-multiagent-agent.mjs) e o diagnóstico de login são simulados.

```powershell
npx --no-install vitest run tests/isolation-controls.test.ts tests/isolation-host.test.ts tests/multiagent-integration.test.ts --reporter=verbose
```

## Como repetir a prova de conceito

Na raiz do Eleazar, no PowerShell:

```powershell
npx --no-install vitest run tests/agent-isolation.test.ts --reporter=verbose
```

Depois, a verificação completa do núcleo:

```powershell
npm run check
```

O teste usa o `AcpClient` e a política de Área reais com um [agente simulado](../tests/fixtures/fake-isolation-agent.mjs). Os arquivos são sintéticos e ficam em uma pasta temporária removida no fim. Não há rede, modelo nem CLI de provedor. Um dos testes usa o `cmd.exe` do sistema para ler o arquivo sentinela.

Como ler o resultado:

- Testes com **LIMITE** no nome passam quando a fuga funciona. Eles registram o que o controle não cobre. Se um deles falhar, o comportamento mudou e este documento precisa ser revisto.
- Se o Node não reconhecer `--permission`, os testes de permissão do processo aparecem como **ignorados**. Nesse caso, essa parte não foi validada.

## As três camadas

| Camada | Quem aplica | O que cobre | O que não cobre |
| --- | --- | --- | --- |
| Cooperativa: `tools`, modo da sessão e pedidos de permissão ACP | O agente, com decisão do host | Todo pedido que o agente envia | Um agente com defeito, comprometido ou que não pede |
| Permissões do processo Node (`--permission`) | O próprio Node | Arquivos, subprocessos e workers do agente Node, mesmo sem pedido | Programas nativos, vínculos existentes, variáveis de ambiente e, no Node 24, rede |
| Ambiente: pasta temporária e lista de variáveis | O host, ao iniciar o processo | Variáveis fora da lista e arquivos no diretório inicial | Acesso por caminho absoluto. A pasta inicial não é uma barreira |

O Node descreve seu modelo de permissões como proteção para código confiável, não como defesa contra código malicioso. Veja a [documentação oficial](https://nodejs.org/docs/latest-v24.x/api/permissions.html).

## O que a prova demonstra

| Situação | Resultado esperado no teste |
| --- | --- |
| Chat, agente que pede permissão | Toda leitura e escrita é recusada |
| Área, agente que pede permissão | Só os arquivos do escopo são aprovados. Pasta irmã, `..` e junction são recusados |
| Chat ou Área, agente que não pede | **Lê e grava fora do escopo**, sem evento de permissão para o host |
| Chat com permissões do processo | Leitura, listagem, escrita, vínculo, worker e subprocesso falham com `ERR_ACCESS_DENIED` |
| Área com permissões do processo | Lê e grava dentro. Fora, tudo falha com `ERR_ACCESS_DENIED` |
| Hard link já existente na Área | **Expõe o arquivo externo**. Uma conferência anterior ao início recusa a Área |
| Subprocesso liberado | **Um programa nativo lê fora do escopo** |
| Variável de ambiente sintética | **Visível ao agente contido** quando é repassada. A lista atual do Eleazar a remove |
| Cancelamento | Encerra o agente que ignora o pedido e o subprocesso ligado a ele |
| Descendente destacado, com o agente já encerrado | **Continua vivo** |

## Estado do código atual

- **Lançamento.** [`AcpClient`](../src/adapters/acp-client.ts) inicia um processo por turno, sem shell e com ambiente filtrado. Não há limite de arquivos ou de rede no processo.
- **Chat sem ferramentas.** O host recusa toda permissão. No Claude, a sessão também recebe uma lista vazia de ferramentas, aplicada pelo CLI. Todo turno desse tipo é interrompido na primeira ferramenta informada. O chat em grupo vai além e confere plugins, MCP e hooks antes do prompt.
- **Áreas.** A [política de edição](../src/adapters/claude-edit-policy.ts) verifica formato, caminho canônico, vínculos e nomes protegidos de cada `Read`, `Edit` e `Write`. A identidade da pasta é conferida antes do início e antes do prompt. Entre a aprovação e a gravação há uma janela curta, porque quem grava é o CLI.
- **Ambiente.** Chaves e tokens em variáveis não são repassados. `USERPROFILE`, `APPDATA` e `LOCALAPPDATA` são, porque os CLIs precisam deles para o login. O agente sabe, portanto, onde ficam as credenciais do usuário e tem permissão do Windows para lê-las.
- **Encerramento.** No Windows, `taskkill /T` alcança os descendentes enquanto o agente está vivo. O limite para descendentes órfãos já está descrito em [`process-tree.ts`](../src/adapters/process-tree.ts).

## O que não foi testado

- **Provedores reais.** Nenhuma conclusão daqui comprova o comportamento interno do Claude, do Codex ou do Antigravity.
- **Rede.** A etapa proibia seu uso. Considere que o processo do agente tem acesso à rede.
- **Junction existente dentro da Área com permissões do processo.** O Node documenta que vínculos são seguidos. A prova cobre a recusa pelo host e pela conferência prévia, não essa leitura.
- **Vínculo criado durante o turno por outro programa.** A conferência prévia não o detecta a tempo.
- **AppContainer, Job Objects e outra conta do Windows.** São alternativas conhecidas, sem experimento nesta etapa.

## Recomendação do diagnóstico

Esta foi a recomendação da etapa 7.4.2.1. O que foi feito está em [Controles aplicados](#controles-aplicados). A diferença é o item 1 abaixo: em vez de quatro níveis, o código separa a garantia do provedor de `osSandbox`, para não sugerir uma contenção que ninguém aplica.

### 7.4.2.2. Camada compartilhada

Viável agora, sem mudar o que cada provedor pode fazer:

1. Descrever o isolamento por provedor em `src/core`, com níveis separados: `none`, `cooperative`, `process` e `system`. O Claude ficaria como `cooperative`. O nível deve vir do adaptador e nunca de um `probe` bem-sucedido.
2. Levar ao `AcpClient` a interrupção na primeira ferramenta quando o turno usa `tools: "deny"`. Hoje ela só existe no chat em grupo.
3. Reaproveitar este teste como contrato para qualquer novo adaptador.
4. Aceitar permissões do processo Node só em agentes inteiramente Node. Não aplicar `--permission` com `--allow-child-process` às pontes atuais: pareceria uma contenção que não existe.

Um experimento com AppContainer deve ser uma etapa própria. Ele exige um componente nativo, mudanças em permissões de pastas e uma solução para o login dos CLIs.

### 7.4.2.3. Grupo

Manter só o Claude, com a conferência atual antes do prompt. Exibir a garantia como “sem ferramentas, aplicada pelo provedor”. Para liberar outro provedor, exigir uma sessão sem ferramentas que possa ser conferida antes do prompt.

### 7.4.2.4. Áreas

Manter só o Claude, com `Read`, `Edit` e `Write`. Duas melhorias são viáveis:

- Recusar, antes do início, uma Área com vínculos. Dependências instaladas costumam conter vínculos, então avalie limitar a conferência às pastas elegíveis e informar o que ficou de fora.
- Registrar como violação uma ferramenta que terminou sem permissão aprovada pelo host. Isso detecta um agente que informa o que faz, não um que esconde.

### 7.4.2.5. Coordenação e revisão

- Revisores e coordenador continuam em sessão sem ferramentas e recebem só texto.
- Manter a comparação do escopo no fim da escrita. Ela detecta mudanças dentro da Área, mas não leituras nem alterações fora dela.
- Exigir de cada participante o nível de isolamento do seu papel e bloquear o plano quando faltar, sem trocar de provedor.
- Só liberar a pasta para a próxima subtarefa depois do encerramento confirmado do agente. Um descendente destacado continua sendo um risco residual.

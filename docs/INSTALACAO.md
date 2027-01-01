# Instalação do Eleazar desktop no Windows

Este guia é para quem vai **usar** o Eleazar no dia a dia, sem trabalhar no código do projeto. Ele tem duas partes:

1. [Gerar o instalador](#1-gerar-o-instalador-pessoa-responsável): feita uma vez, por uma pessoa responsável.
2. [Instalar](#2-instalar-cada-analista): feita por cada analista, na própria máquina.

O aplicativo funciona somente no **Windows x64**.

---

## 1. Gerar o instalador (pessoa responsável)

### Pré-requisitos

- Windows x64.
- [Node.js](https://nodejs.org/) **x64**, versão **22.12 ou superior**, com npm.
- Uma cópia do repositório do Eleazar.

Confira a versão e a arquitetura do Node no PowerShell:

```powershell
node --version
node -p "process.platform + ' ' + process.arch"
```

A segunda linha deve mostrar `win32 x64`. Com outra arquitetura, a geração do instalador para com a mensagem `Use Node para Windows x64.`

### Comandos

Na **raiz do repositório**, execute:

```powershell
npm ci
npm ci --prefix apps/control-room
npm ci --prefix apps/desktop
npm --prefix apps/desktop run build
npm --prefix apps/desktop run verify  # confere o instalador, sem instalar
npm --prefix apps/desktop run smoke   # opcional
npm --prefix apps/desktop run smoke -- --real-tray   # opcional, com ícone real
```

- O `build` compila o núcleo e a interface, prepara o runtime (Node.js, SQLite e interface) e gera o instalador NSIS. O empacotamento usa `--publish never`: nada é enviado para fora da máquina.
- O `smoke` é opcional. Ele abre uma cópia temporária do aplicativo em janela oculta, cria um projeto de exemplo e verifica o editor, sem chamar modelos e sem executar o instalador. Por isso, instalar, atualizar e desinstalar precisam de [conferência manual](roadmap.md#etapa-856-validação-do-pacote-e-do-instalador-validação-automatizada-concluída). Depois, ele abre o aplicativo outra vez com a porta `4317` ocupada de propósito e confere se a falha mostra a causa e o caminho do registro. As portas `4173` e `4317` precisam estar livres no início. Se der certo, a última linha é `Eleazar OK: interface isolada, API, SQLite temporário, editor Monaco e registro de falhas.` O CI roda o mesmo teste a cada push e pull request.

- O `verify` lê o instalador como dados, com o 7-Zip que já vem nas dependências do empacotador ou o de `Program Files`. Ele confere a integridade, a versão, os arquivos contra `release\win-unpacked` e os módulos do aplicativo contra o código atual, e mostra o SHA256. Para comparar com um hash já divulgado, use `npm --prefix apps/desktop run verify -- --sha256 <hash>`. Ele não testa a instalação, a desinstalação nem a validade de uma assinatura. Sem um 7-Zip, falha em vez de aprovar.
- O `smoke` também derruba o servidor temporário e confere o rascunho do chat, a reconexão da página e a pergunta ao sair com trabalho em andamento. O trabalho e as respostas são simulados.
- Com `--real-tray`, o `smoke` cria um ícone real e temporário na bandeja. A janela aparece por instantes e pode tomar o foco: não use o computador durante o teste. O clique no ícone é enviado por código. A abertura com o Windows continua simulada.

### Arquivo gerado

O instalador fica em:

```text
apps\desktop\release\Eleazar-Setup-0.1.0-x64.exe
```

O número no nome vem do campo `version` de `apps/desktop/package.json`.

### Como distribuir internamente

- Copie **somente** o arquivo `Eleazar-Setup-<versão>-x64.exe` para um local interno que os analistas acessem, como uma pasta de rede ou o drive da equipe. Os demais arquivos de `apps\desktop\release` não são necessários para instalar.
- O executável **não tem assinatura digital**. Para que os analistas confirmem que receberam o arquivo correto, divulgue o hash junto com o instalador:

  ```powershell
  Get-FileHash .\apps\desktop\release\Eleazar-Setup-0.1.0-x64.exe -Algorithm SHA256
  ```

  O hash muda a cada build, mesmo sem mudar a versão. Calcule-o de novo sobre o arquivo que será distribuído.

- Informe aos analistas a versão disponibilizada e o link para este guia.

---

## 2. Instalar (cada analista)

### Passo 1: instale e entre em pelo menos um provedor

O Eleazar não traz os agentes de IA. Ele usa os CLIs instalados na sua máquina e as contas em que você já entrou neles. O Eleazar não faz login por você nem copia credenciais.

Instale e autentique **pelo menos um** dos provedores abaixo, seguindo as instruções oficiais de cada um:

| Provedor | Programa | Como entrar na conta |
| --- | --- | --- |
| Codex | `codex` | `codex login` (conta ChatGPT) |
| Claude Code | `claude` | `claude auth login` (conta Claude) |
| Antigravity | `agy`, versão **1.5 ou superior** | Abra o `agy` uma vez e entre com a sua conta Google |

Depois, abra um **novo** PowerShell e confira se o programa é encontrado:

```powershell
codex --version
claude --version
agy --version
```

Rode só a linha do provedor que você instalou. Se aparecer um número de versão, o programa está no `PATH` e o Eleazar conseguirá encontrá-lo. A confirmação do login é feita depois, dentro do aplicativo (veja o [Passo 5](#passo-5-confira-os-provedores-e-cadastre-seus-projetos)).

> **Antigravity:** não use esse provedor em projetos dentro da pasta temporária do sistema. Veja a [limitação de permissões](control-room.md#turnos-worktrees-e-ações-de-saída).

### Passo 2 (opcional): Git e GitHub CLI

Necessários apenas se você quiser trabalhar com repositórios Git e abrir pull requests pelo painel.

- Instale o [Git for Windows](https://git-scm.com/download/win). Em pastas que são repositórios Git, o Eleazar faz as tarefas numa cópia separada (*worktree*). O terminal do projeto também usa o bash do Git for Windows.
- Instale o [GitHub CLI](https://cli.github.com/) e entre na sua conta:

  ```powershell
  gh auth login
  gh auth status
  ```

  O `gh auth status` deve mostrar que você está conectado.

Sem Git, o Eleazar trabalha normalmente em pastas comuns, alterando os arquivos originais.

### Passo 3: execute o instalador

1. Copie o `Eleazar-Setup-<versão>-x64.exe` do local indicado pela pessoa responsável. Se ela divulgou o hash, confira:

   ```powershell
   Get-FileHash .\Eleazar-Setup-0.1.0-x64.exe -Algorithm SHA256
   ```

2. Dê um duplo clique no arquivo.
3. Como o executável não tem assinatura digital, o Windows pode mostrar o aviso **"O Windows protegeu o computador"** (SmartScreen). Clique em **Mais informações** e depois em **Executar assim mesmo**. Faça isso apenas com o arquivo recebido pelo canal interno.
4. A instalação é de um clique: não há telas de opções. Ela termina sozinha e **não abre o aplicativo** ao final.

A instalação é **só para o seu usuário do Windows** e **não exige permissão de administrador**. Cada analista instala na própria conta.

### Passo 4: abra o Eleazar

Abra o **menu Iniciar** e procure **Eleazar**.

- O aplicativo inclui Node.js, SQLite e a interface do Control Room. Você não precisa instalar o Node.js.
- Ele usa as portas locais `4173` e `4317`, acessíveis apenas na sua máquina. Feche outros servidores do Eleazar antes de abrir o aplicativo.
- Só uma janela do Eleazar fica aberta por vez. Abrir de novo traz a janela existente para a frente.
- Por padrão, ao fechar a janela, o servidor local e os agentes em execução também são encerrados. Para mudar isso, veja [Bandeja e início com o Windows](#bandeja-e-início-com-o-windows-opcional). Se houver trabalho em andamento, o aplicativo pergunta antes: **Continuar trabalhando** ou **Interromper e fechar**. Uma tarefa interrompida pode ser retomada depois.
- Links externos abrem no navegador padrão, somente endereços `https`. O aplicativo permite notificações e copiar texto; câmera, microfone, localização e leitura da área de transferência ficam bloqueados.

### Passo 5: confira os provedores e cadastre seus projetos

Seus dados (banco, backups e o arquivo opcional `providers.json`) ficam em:

```text
%APPDATA%\Eleazar\.eleazar
```

Na primeira abertura essa pasta começa vazia. O instalador não importa dados de outra instalação do Eleazar, então você precisa cadastrar seus projetos:

1. Em **Configurações → Provedores**, confira se o provedor que você instalou aparece como disponível. Use **Verificar conexão** para confirmar o login. Se faltar entrar, o cartão mostra o comando de login.
2. Em **Projetos**, cadastre cada projeto e as pastas em que quer trabalhar. Use o caminho completo, por exemplo `C:\Projetos\meu-projeto`.
3. Crie uma tarefa pequena para testar. Revise sempre a resposta e os arquivos alterados antes de publicar qualquer mudança.

> **Local não significa offline:** executar uma tarefa envia o pedido e o contexto necessário ao provedor escolhido. Não inclua senhas nem conteúdo que você não pode compartilhar.

### Bandeja e início com o Windows (opcional)

Em **Configurações → Sistema → Aplicativo**. A seção só existe no aplicativo desktop, e tudo começa desligado.

| Opção | O que faz |
| --- | --- |
| **Fechar para a bandeja e continuar em segundo plano** | Fechar a janela passa a escondê-la. O servidor local, as tarefas e as **automações ativas continuam** e podem consumir cota. É um único consentimento para a bandeja e o segundo plano |
| **Abrir com o Windows** | Inclui o Eleazar na inicialização do seu usuário |
| **Iniciar na bandeja ao entrar no Windows** | Não abre a janela no login. Exige as duas opções anteriores |
| **Notificações do Windows** | Avisa sobre tarefas, decisões, automações, limites de uso e indisponibilidade quando a janela não está em uso |

- A bandeja, a abertura com o Windows e as notificações pedem confirmação em uma janela do próprio aplicativo. Cancelar não muda nada.
- Clique no ícone para abrir a janela. O botão direito mostra **Abrir o Eleazar**, o estado atual, a contagem de tarefas (sem as de Áreas) e **Sair do Eleazar**, que encerra de verdade. Com trabalho em andamento, a saída sempre pede confirmação.
- Sem um ícone confirmado pelo Windows, a janela não é escondida. Se ele sumir com a janela escondida, ela volta em cerca de um minuto.
- Abrir o Eleazar pelo menu Iniciar com ele na bandeja traz a mesma janela de volta.
- Ao sair do Windows ou desligar, o aplicativo não pergunta: pede o encerramento do servidor local, mas o Windows pode não esperar o fim.
- As escolhas de bandeja e de notificações ficam em `%APPDATA%\Eleazar\desktop-preferences.json`. A abertura com o Windows fica na inicialização do próprio Windows, e também aparece no Gerenciador de Tarefas.

#### Notificações do Windows

- **Conteúdo:** textos fixos e contagens. Títulos, pedidos, respostas e nomes de projetos ou automações não aparecem.
- **Clique:** abre a tela do assunto. Se houver texto digitado na tela atual, o aplicativo pergunta antes de sair dela.
- **Sem repetição:** vários eventos do mesmo tipo viram um aviso. Com esta opção ligada, os avisos da página (**Configurações → Notificações**) não são mostrados no aplicativo; a sua escolha lá continua guardada e volta a valer se você desligar esta.
- **Leituras:** o servidor local a cada 15 segundos e o estado dos provedores a cada 10 minutos. A segunda executa os CLIs instalados, sem enviar pedidos a modelos.
- **Limites:** tarefas de Áreas não geram avisos. O que começa e termina entre duas leituras pode não aparecer, e o que muda com a janela em uso não é avisado depois. O consumo só é observável em provedores que informam a cota ou têm orçamento diário. O Windows pode ocultar avisos, por exemplo com **Não incomodar**.

#### Se o servidor local parar

- **Queda:** o aplicativo inicia outro servidor após 1, 5 e 15 segundos, no máximo três vezes em 10 minutos. A janela não é recarregada. Depois disso ele pergunta se você quer tentar de novo, manter a janela aberta ou sair.
- **Trabalho em andamento:** é interrompido e não recomeça sozinho. Use **Retomar** na tarefa. Horários de automação já registrados não se repetem.
- **Sem resposta:** um servidor que continua aberto, mas não responde, é apenas avisado. O aplicativo não o encerra, porque pode haver trabalho em andamento.
- **Outros programas:** o aplicativo só controla o servidor que ele mesmo iniciou. Se outro programa ocupar a porta, a recuperação falha e avisa.
- **Suspensão:** as verificações param e voltam com o computador. O Eleazar não impede a suspensão, e horários de automação perdidos ficam no histórico como perdidos. Uma meta em execução é pausada e só continua quando você a retomar.
- **Diagnóstico:** **Configurações → Aplicativo** mostra o estado, os reinícios e a memória aproximada ao abrir a tela. O registro guarda a mesma linha a cada hora.

### Como atualizar

1. Ainda na versão instalada, [crie um backup](#backup-antes-de-atualizar).
2. Feche o Eleazar. Se a bandeja estiver ligada, use **Sair do Eleazar** no ícone.
3. Baixe o novo `Eleazar-Setup-<versão>-x64.exe` disponibilizado internamente.
4. Execute-o como na primeira instalação, passando pelo aviso do SmartScreen se ele aparecer.
5. Abra o Eleazar e confira projetos, histórico e automações.

O aplicativo não se atualiza sozinho. Seus dados em `%APPDATA%\Eleazar\.eleazar` ficam fora da pasta do programa.

#### Backup antes de atualizar

Na primeira abertura, uma versão nova atualiza o formato do banco SQLite. As **migrações 7 a 14** são das [metas](metas.md): cadastro, planos, execuções, decisões, permissões, worktrees, aprovações e, na 14, a auditoria das ações. As tabelas começam vazias, e os dados existentes não mudam. Se a migração falhar, o banco fica como estava. Se der certo, não há como desfazê-la: não use uma versão anterior com os mesmos dados. Para voltar, é preciso um backup feito **antes** da primeira abertura da versão nova.

1. Com o Eleazar ocioso, use **Configurações → Sistema → Dados e backup → Criar backup local**.
2. Copie a pasta inteira do backup, criada em `%APPDATA%\Eleazar\.eleazar\backups`, para outro local privado. Ela pode conter conversas e anexos com dados sensíveis.

Não copie só o `control-room.sqlite` com o aplicativo aberto: a cópia pode ficar incompleta.

**Esquema 14:** o backup precisa ser feito antes de abrir a versão nova, esteja o banco em qualquer versão de 6 a 13. Ele não inclui as worktrees das metas, que ficam em `goal-worktrees` na pasta de dados. Pelo repositório, rode também o [ensaio em cópia](metas.md#ensaio-da-migração-em-uma-cópia); ele não substitui o backup.

Quem usa o Eleazar pelo repositório pode rodar, na raiz e antes de iniciar o código novo, o comando abaixo. Ele lê o banco sem migrá-lo.

```powershell
npm run data -- backup
npm run data -- verify "<pasta do backup>"
```

A restauração é feita pelo repositório, em uma pasta nova, sem substituir os dados atuais. O aplicativo desktop não tem um botão para isso. Veja [Dados e armazenamento](control-room.md#dados-e-armazenamento).

### Como desinstalar

1. Desligue **Abrir com o Windows**, se estiver ligado, para não deixar uma entrada sem uso na inicialização. Depois feche o Eleazar; com a bandeja ligada, use **Sair do Eleazar** no ícone.
2. Abra **Configurações do Windows → Aplicativos → Aplicativos instalados**.
3. Localize **Eleazar**, clique em **⋯** e escolha **Desinstalar**.

A pasta `%APPDATA%\Eleazar` fica fora da pasta do programa. Se quiser apagar também os projetos cadastrados, o histórico e os backups, confira se ela ainda existe depois da desinstalação e apague-a manualmente. Os CLIs dos provedores, o Git e o GitHub CLI não são removidos.

---

## Problemas comuns

### Provedor não encontrado ou sem login

- Abra um novo PowerShell e rode `codex --version`, `claude --version` ou `agy --version`. Se o comando não for reconhecido, reinstale o CLI ou corrija o `PATH`.
- O Eleazar lê o `PATH` quando é aberto. Depois de instalar um CLI, **feche e abra o Eleazar de novo**.
- Se o CLI estiver instalado num local fora do `PATH`, informe o caminho completo do executável em **Configurações → Provedores → Ajustes**.
- Para o Antigravity, confirme que o `agy --version` mostra 1.5 ou superior.
- Se o provedor aparecer sem login, rode o comando de login da tabela do [Passo 1](#passo-1-instale-e-entre-em-pelo-menos-um-provedor) e use **Verificar conexão**.

### Aviso do SmartScreen

O aviso aparece porque o executável não tem assinatura digital. Clique em **Mais informações → Executar assim mesmo**. Se o botão não aparecer, uma política da empresa pode estar bloqueando executáveis sem assinatura: procure a equipe de TI. Em caso de dúvida sobre a origem do arquivo, compare o hash SHA256 com o divulgado pela pessoa responsável.

### O aplicativo não abre: "Não foi possível manter o painel local aberto"

A mensagem mostra a etapa, a causa, a última saída de erro do servidor local e o caminho do registro completo:

```text
%APPDATA%\Eleazar\logs\desktop.log
```

O registro guarda a abertura do aplicativo, os erros do servidor local e as falhas. Ele fica só na sua máquina, em até três arquivos de cerca de 1 MB (`desktop.log`, `desktop.log.1` e `desktop.log.2`). Valores de variáveis de ambiente com nome de credencial, formatos comuns de token e o caminho da sua pasta de usuário são removidos antes da gravação. Essa limpeza não reconhece todo dado sensível: um erro pode citar nomes de projetos ou arquivos, então leia o registro antes de enviá-lo a alguém.

Se a causa for uma versão mais nova do banco, instale a versão atual do Eleazar. Nos outros casos, o mais comum é que as portas `4173` e `4317` estejam ocupadas, geralmente por um `npm run control-room` ou outra instância do Eleazar, que outro Eleazar já use os mesmos dados ou que não haja permissão para gravar em `%APPDATA%\Eleazar`. Feche o outro processo e abra o Eleazar de novo. A segunda instância é recusada antes de alterar os dados, então o trabalho da primeira continua. Não é preciso apagar o arquivo `host.lock`.

### Falha do icon-tool durante o build (pessoa responsável)

O empacotador pode falhar de forma transitória na etapa do ícone. Rode de novo `npm --prefix apps/desktop run build` e, depois, o `verify`. Se o erro se repetir, investigue a mensagem antes de distribuir qualquer arquivo de `release`.

### Falha do better-sqlite3 durante o build (pessoa responsável)

Ao final da preparação, o build carrega o `better-sqlite3` com o mesmo Node usado no comando. Ele falha se o módulo nativo foi instalado com outra versão ou arquitetura do Node. Para corrigir:

1. Confirme que `node -p "process.platform + ' ' + process.arch"` mostra `win32 x64` e que a versão é 22.12 ou superior.
2. Reinstale as dependências da raiz **com esse mesmo Node**: `npm ci`.
3. Rode de novo `npm --prefix apps/desktop run build`.

Se você trocou de versão do Node (por exemplo, com um gerenciador de versões), repita o `npm ci` depois da troca. O empacotamento não recompila módulos nativos para o Electron. O backend roda com o Node copiado para dentro do aplicativo.

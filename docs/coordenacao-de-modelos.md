# Coordenação de modelos

O coordenador divide um pedido em subtarefas de texto, espera sua aprovação e consolida as respostas. Você pode permitir que algumas subtarefas [editem arquivos de uma Área](#subtarefas-que-editam-arquivos). Para texto, ele usa a mesma sessão ACP isolada do [chat em grupo](chat-em-grupo-cli.md).

## Uso

1. Na interface local direta, abra o Chat em **Code** e escolha um projeto ou uma Área.
2. No modo da mensagem, selecione **Coordenar modelos**. Escreva o pedido e, se quiser, adicione arquivos ou pastas pelo **+**.
3. Escolha o modelo coordenador. Ele pode propor o plano, com sua confirmação de envio, ou você pode escrevê-lo sem enviar nada.
4. Revise objetivos, escopos, critérios, dependências e participantes. Cada alteração salva cria uma revisão.
5. Aprove a revisão exibida. Só então as subtarefas são enviadas, até três ao mesmo tempo.

O resultado mostra o autor de cada resposta, as divergências, os critérios e as subtarefas sem resposta completa. A avaliação dos critérios é do modelo coordenador e se baseia nos textos recebidos.

## Subtarefas que editam arquivos

1. No editor do plano, marque **Permitir que esta subtarefa edite arquivos**. Escolha a Área, os caminhos relativos a ela e a autorização: perguntar antes de cada escrita ou editar no escopo aprovado. O modelo coordenador nunca marca essa opção.
2. Salve a revisão. O Eleazar mostra os caminhos resolvidos, a política em vigor e quantos arquivos conferiu.
3. Confirme o envio e, em separado, a escrita. Se a política, a pasta ou um arquivo do escopo mudar antes da aprovação, use **Atualizar contexto e escopos e salvar** e aprove a nova revisão.

Durante a execução:

- As edições são feitas **direto na pasta da Área, sem worktree**, mesmo em projetos que usam uma por tarefa. Assim, as subtarefas dependentes e a Central Git veem os mesmos arquivos.
- Escopos independentes rodam em paralelo, dentro dos limites de execução. Escopos iguais, pai e filho, ou que apontam para a mesma pasta física rodam um de cada vez.
- O Eleazar confere política, pasta e arquivos antes de iniciar cada subtarefa e antes de autorizar cada escrita. No fim, compara o escopo inteiro.
- Uma mudança não autorizada para a subtarefa com **Parada por conflito** e impede o início das dependentes. Nada é desfeito nem sobrescrito.
- Outra tarefa ou publicação na mesma pasta também impede o início. Enquanto o agente não encerra, mesmo depois de cancelado, a pasta continua reservada.
- O resultado lista providências, arquivos afetados e conflitos, com um link para a Central Git da Área. Perguntas de escrita aparecem no próprio cartão.

Limites:

- Quem grava é o CLI do provedor. Entre a autorização e a gravação há uma janela curta em que uma mudança externa no mesmo arquivo pode não ser distinguida da escrita autorizada.
- Editores e terminais externos não são bloqueados. As mudanças deles são detectadas na conferência seguinte.
- A comparação cobre até 2.000 itens por subtarefa. Arquivos ocultos, credenciais, dependências, saídas de build e caminhos sem leitura permitida ficam fora dela, e o agente também não pode alterá-los.
- Só provedores com execução restrita por Área podem escrever. Hoje, isso limita a escrita ao Claude, com Read, Edit e Write.
- Depois de reiniciar o Eleazar, a escrita não é retomada. A lista de arquivos de uma subtarefa interrompida pode estar incompleta.

## Garantias e limites

- O contexto inclui o pedido e o conteúdo dos arquivos selecionados, até 32 KB no total. Pastas são enviadas apenas como caminho. O histórico da conversa fica de fora. Arquivos ocultos, credenciais conhecidas pelo nome e caminhos bloqueados pela política são recusados.
- A aprovação vale para uma revisão e uma execução. Repetir a aprovação não envia nada de novo. Se um arquivo do contexto mudar, use **Atualizar contexto e salvar** e aprove a nova revisão.
- Uma falha ou um cancelamento impede o início das subtarefas dependentes. As respostas já recebidas são preservadas. Sem uma consolidação válida, o painel mostra um resumo local sem comparação entre as respostas.
- Depois de reiniciar o Eleazar, um planejamento interrompido volta como plano básico editável. Uma execução interrompida é encerrada com as respostas salvas, sem reenvio automático.
- Planos, referências e respostas ficam no SQLite local e entram no backup. O Eleazar não grava ali o conteúdo dos arquivos de contexto, mas uma resposta pode citá-lo. Excluir a conversa remove seus planos.
- Cancelar não desfaz o consumo de um pedido já recebido pelo provedor.
- Somente participantes com isolamento comprovado são elegíveis. Hoje, isso limita a coordenação aos modelos do Claude. Codex e Antigravity aparecem com o motivo do bloqueio.
- Os participantes não executam comandos nem publicam alterações. Só editam arquivos nas subtarefas em que você permitiu.

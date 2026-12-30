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
- Outra tarefa ou publicação na mesma pasta também impede o início. Enquanto o agente não encerra, mesmo depois de cancelado, a pasta continua reservada. Se ele não confirmar o encerramento a tempo, a subtarefa falha e as outras escritas na mesma pasta não começam.
- Uma Área com links simbólicos, junctions ou arquivos com vários hard links é recusada antes de o agente iniciar.
- O resultado lista providências, arquivos afetados e conflitos, com um link para a Central Git da Área. Perguntas de escrita aparecem no próprio cartão.

Limites:

- Quem grava é o CLI do provedor. Entre a autorização e a gravação há uma janela curta em que uma mudança externa no mesmo arquivo pode não ser distinguida da escrita autorizada.
- Editores e terminais externos não são bloqueados. As mudanças deles são detectadas na conferência seguinte.
- A comparação cobre até 2.000 itens por subtarefa. Arquivos ocultos, credenciais, dependências, saídas de build e caminhos sem leitura permitida ficam fora dela, e o agente também não pode alterá-los.
- Só provedores com execução restrita por Área podem escrever. Hoje, isso limita a escrita ao Claude, com Read, Edit e Write.
- Depois de reiniciar o Eleazar, a escrita não é retomada. A lista de arquivos de uma subtarefa interrompida pode estar incompleta.

## Revisão por outro modelo

1. Em uma subtarefa que edita arquivos, marque **Revisar o diff com outro modelo** e escolha o revisor. Provedor ou modelo precisa ser diferente do executor. O modelo coordenador nunca marca essa opção.
2. Salve a revisão do plano. Na aprovação, confirme em separado o envio do diff da Área aos revisores apresentados. Mudar o revisor cria outra revisão e exige nova aprovação.
3. Quando a escrita termina sem falhas nem conflitos, o revisor recebe o diff em uma sessão ACP de texto, sem ferramentas.
4. Em **Revisão cruzada**, leia o parecer e registre a decisão: aceitar, solicitar alterações ou recusar. A decisão só fica registrada. Ela não desfaz, corrige nem publica arquivos.

O revisor recebe a descrição da subtarefa, o diff com até três linhas vizinhas de cada mudança e as linhas da resposta do executor que falam de testes. Ele não recebe o pedido original, o contexto selecionado nem as outras respostas. O parecer também vai ao coordenador, que pode apontar divergências entre executor e revisor.

O que entra no diff:

- Cada arquivo é comparado com o conteúdo que tinha logo antes da primeira escrita autorizada da subtarefa. Mudanças anteriores, suas ou de outra subtarefa, não aparecem como alterações, mas podem aparecer nas linhas vizinhas.
- Ficam de fora os arquivos que a política não permite ler sem perguntar, binários, acima de 512 KB, sem UTF-8 e com nome ou conteúdo que pareça segredo. O painel lista o motivo, e o revisor sabe apenas quantos foram.
- Nada é enviado se a escrita falhou, se houve conflito, se a política mudou, se o agente não confirmou o fim de uma escrita ou se o diff passa de 64 KB.

O parecer mostra as versões revisadas de cada arquivo. Ele fica **obsoleto** quando o conteúdo de um deles muda, por qualquer programa, e deixa de aceitar decisões. A Central Git da Área mostra o mesmo estado. Um commit não muda o conteúdo, então não torna o parecer obsoleto. Se o arquivo voltar ao conteúdo revisado, o parecer volta a valer.

Limites da revisão:

- O Eleazar não executa testes. A evidência é o relato do executor e aparece como não verificada.
- A detecção de segredos usa padrões conhecidos. Ela pode deixar passar um segredo ou excluir um arquivo comum.
- A janela entre a autorização e a gravação, descrita acima, também vale para a autoria do diff.
- O diff enviado e o parecer ficam no SQLite local e entram no backup.
- Uma revisão bloqueada, cancelada ou com falha não muda o resultado da subtarefa, e a execução termina com ressalvas. Depois de reiniciar o Eleazar, ela não é reenviada.
- As subtarefas dependentes não esperam o parecer.

## Painel de orquestração

Abra **Orquestração** no menu para acompanhar as coordenações de todas as conversas. Filtre por projeto e por Área. O filtro de Área inclui conversas da Área e planos que escrevem nela.

- **Permissões pendentes:** responda às perguntas do agente com as mesmas opções da conversa.
- **Planos aguardando aprovação:** veja as subtarefas e abra a conversa para aprovar. O painel não aprova planos, porque os escopos e as confirmações de envio são conferidos lá.
- **Em andamento:** acompanhe o progresso, os participantes, as dependências, os bloqueios e os pareceres. Você pode cancelar uma subtarefa, um parecer ou a coordenação inteira.
- **Pareceres sem decisão:** abra a conversa para ler o parecer e decidir. Pareceres obsoletos não entram nessa lista.
- **Histórico:** consulte a última execução de cada coordenação encerrada. As anteriores ficam na conversa.

Limites do painel:

- O consumo de cada coordenação aparece por participante, cobre só as subtarefas e usa apenas números informados pelo provedor. Pareceres, planejamento e consolidação entram em [Execuções e consumo](#execuções-e-consumo).
- O painel atualiza a cada 2 segundos enquanto há algo em andamento e a cada 15 segundos nos outros casos. Com a janela oculta, a atualização para.
- São exibidas até 100 coordenações ativas e 100 encerradas por filtro.
- O índice traz só a primeira linha do pedido, de até 60 caracteres. Respostas, achados do parecer, motivo de falhas e diffs ficam na conversa. As permissões pendentes mostram os caminhos pedidos pelo agente.

## Execuções e consumo

Em **Orquestração → Execuções e consumo**, consulte as execuções de tarefas e de coordenações: subtarefas de escrita e de texto, planejamento, revisão e consolidação.

1. Combine período, projeto, Área, provedor e modelo. O período inicial é **Últimos 7 dias**, que são as 168 horas anteriores à consulta e consideram o início da execução.
2. Escolha um total, como **Com falha** ou **Tokens de saída**, para listar as execuções que o compõem.
3. Abra a rodada ou a conversa de origem para ver os detalhes.

Como ler os números:

- Cada nova tentativa ou mensagem de uma tarefa é uma execução, porque consome de novo. Repetir uma aprovação ou reiniciar o Eleazar não cria outra. Uma subtarefa de escrita é contada só pela rodada da tarefa dela.
- **Cobertura** é a parte das execuções iniciadas e encerradas que informou consumo. Execuções em andamento ou encerradas sem iniciar ficam fora dessa conta e aparecem ao lado.
- **Zero** foi informado pelo provedor. **Indisponível** quer dizer que ele não informou. Cada campo de tokens mostra quantas execuções o informaram, e nenhum é calculado a partir dos outros.
- **Interrompida** é a execução que o Eleazar encerrou ao reiniciar. Ela não entra nas falhas e fica sem duração, porque o fim real é desconhecido.
- Um planejamento, um parecer ou uma consolidação com resposta inutilizável conta como falha, com o consumo informado.

Limites:

- O filtro de Área é exato. Escritas e pareceres pertencem à Área editada; os outros turnos, à Área da conversa.
- Coordenações anteriores a esta versão aparecem sem consumo nos turnos de texto. Os planejamentos delas não aparecem, porque não eram registrados, e a consolidação não tem duração.
- Um cancelamento costuma impedir o provedor de informar o consumo, mesmo que ele tenha ocorrido.
- Excluir uma tarefa ou conversa remove as execuções dela do histórico. As escritas de uma conversa excluída continuam, porque pertencem às tarefas.
- Mensagens do chat, chat em grupo, sugestões do editor e de commit não entram. O orçamento diário em Provedores considera só as rodadas de tarefas. Isso muda, com aviso na tela, depois da [ativação das leituras unificadas](contrato-consumo.md#leituras-unificadas-e-orçamentos).
- A lista mostra até 1.000 execuções por consulta, e os totais incluem todas. A consulta não se atualiza sozinha: mude um filtro ou use **Atualizar**.
- Custos não são estimados. Pedidos, respostas, motivos de falha e diffs não fazem parte do histórico; os títulos de tarefas e subtarefas aparecem.

## Memória revisável

1. No resultado de uma coordenação encerrada, use **Sugerir memórias**. O Eleazar reúne decisões, convenções e comandos de validação daquela execução como sugestões pendentes, com links para a conversa de origem.
2. Em **Projetos → Memória**, edite o texto, escolha o tipo e o escopo (projeto inteiro ou uma Área) e aprove ou descarte.
3. No próximo plano, marque as memórias aprovadas que devem entrar, na criação ou no editor do plano. Nenhuma vem marcada. Mudar a seleção cria outra revisão do plano e exige nova confirmação de envio.

De onde vêm as sugestões:

- Da consolidação já aprovada: o coordenador pode propor até oito itens, cada um ligado a uma subtarefa concluída.
- De comandos de teste ou verificação citados entre crases nas respostas.
- Das observações que você escreveu ao decidir sobre um parecer.

O botão não envia nada a um modelo. Textos com aparência de credencial são ignorados.

Garantias e limites da memória:

- O escopo é exato. Uma memória de Área só aparece em conversas daquela Área, e uma do projeto inteiro só em conversas sem Área. O que uma subtarefa de escrita produziu começa no escopo da Área dela. As demais sugestões começam no escopo da conversa, então confira se uma resposta de texto cita conteúdo de uma Área antes de aprová-la para o projeto inteiro.
- O plano e a execução guardam as versões e os textos usados. Se uma memória selecionada mudar ou for descartada antes da aprovação, nada é enviado até você rever a seleção.
- Os provedores recebem só o tipo e o texto, como dados. As fontes ficam na interface. O Eleazar não executa os comandos registrados.
- Cada alteração cria uma versão, e as anteriores ficam no histórico. Salvar sobre uma versão antiga é recusado.
- Um texto repetido no mesmo escopo não é registrado de novo, mesmo que a sugestão tenha sido editada ou descartada. A comparação ignora espaços, maiúsculas e ponto final, mas não reconhece textos equivalentes com outras palavras.
- Excluir a conversa de origem não apaga a memória. A fonte passa a aparecer como removida.
- A memória entra apenas em planos de coordenação. As outras mensagens continuam usando as [notas do projeto](control-room.md#memória-do-projeto).

## Garantias e limites

- O contexto inclui o pedido, as memórias marcadas (até 10, com até 1.000 caracteres cada) e o conteúdo dos arquivos selecionados, até 32 KB no total de arquivos. Pastas são enviadas apenas como caminho. O histórico da conversa fica de fora. Arquivos ocultos, credenciais conhecidas pelo nome e caminhos bloqueados pela política são recusados.
- A aprovação vale para uma revisão e uma execução. Repetir a aprovação não envia nada de novo. Se um arquivo do contexto mudar, use **Atualizar contexto e salvar** e aprove a nova revisão.
- Uma falha ou um cancelamento impede o início das subtarefas dependentes. As respostas já recebidas são preservadas. Sem uma consolidação válida, o painel mostra um resumo local sem comparação entre as respostas.
- Depois de reiniciar o Eleazar, um planejamento interrompido volta como plano básico editável. Uma execução interrompida é encerrada com as respostas salvas, sem reenvio automático.
- Planos, referências e respostas ficam no SQLite local e entram no backup. O Eleazar não grava ali o conteúdo dos arquivos de contexto, mas uma resposta pode citá-lo. Excluir a conversa remove seus planos.
- Cancelar não desfaz o consumo de um pedido já recebido pelo provedor.
- Cada participante precisa da garantia do papel dele: sessão sem ferramentas para texto, coordenação e revisão, ou acesso autorizado por arquivo para escrita. Sem ela, o plano é bloqueado com o motivo, sem troca de provedor. Hoje, isso limita a coordenação aos modelos do Claude. A garantia é aplicada pelo provedor e não é um sandbox do sistema operacional; veja [os limites](isolamento-agentes.md#o-que-estes-controles-não-garantem).
- Um turno de texto é interrompido se o participante informar o uso de uma ferramenta. A subtarefa falha com uma mensagem geral, as dependentes são bloqueadas e as demais continuam.
- Para conferir o fluxo com o Claude real, há um [smoke opcional de dois prompts](validacao-provedores.md#smoke-multiagente-do-claude).
- Os participantes não executam comandos nem publicam alterações. Só editam arquivos nas subtarefas em que você permitiu.

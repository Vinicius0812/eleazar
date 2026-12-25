# Coordenação de modelos

O coordenador divide um pedido em subtarefas de texto, espera sua aprovação e consolida as respostas. Ele usa a mesma sessão ACP isolada do [chat em grupo](chat-em-grupo-cli.md).

## Uso

1. Na interface local direta, abra o Chat em **Code** e escolha um projeto ou uma Área.
2. No modo da mensagem, selecione **Coordenar modelos**. Escreva o pedido e, se quiser, adicione arquivos ou pastas pelo **+**.
3. Escolha o modelo coordenador. Ele pode propor o plano, com sua confirmação de envio, ou você pode escrevê-lo sem enviar nada.
4. Revise objetivos, escopos, critérios, dependências e participantes. Cada alteração salva cria uma revisão.
5. Aprove a revisão exibida. Só então as subtarefas são enviadas, até três ao mesmo tempo.

O resultado mostra o autor de cada resposta, as divergências, os critérios e as subtarefas sem resposta completa. A avaliação dos critérios é do modelo coordenador e se baseia nos textos recebidos.

## Garantias e limites

- O contexto inclui o pedido e o conteúdo dos arquivos selecionados, até 32 KB no total. Pastas são enviadas apenas como caminho. O histórico da conversa fica de fora. Arquivos ocultos, credenciais conhecidas pelo nome e caminhos bloqueados pela política são recusados.
- A aprovação vale para uma revisão e uma execução. Repetir a aprovação não envia nada de novo. Se um arquivo do contexto mudar, use **Atualizar contexto e salvar** e aprove a nova revisão.
- Uma falha ou um cancelamento impede o início das subtarefas dependentes. As respostas já recebidas são preservadas. Sem uma consolidação válida, o painel mostra um resumo local sem comparação entre as respostas.
- Depois de reiniciar o Eleazar, um planejamento interrompido volta como plano básico editável. Uma execução interrompida é encerrada com as respostas salvas, sem reenvio automático.
- Planos, referências e respostas ficam no SQLite local e entram no backup. O Eleazar não grava ali o conteúdo dos arquivos de contexto, mas uma resposta pode citá-lo. Excluir a conversa remove seus planos.
- Cancelar não desfaz o consumo de um pedido já recebido pelo provedor.
- Somente participantes com isolamento comprovado são elegíveis. Hoje, isso limita a coordenação aos modelos do Claude. Codex e Antigravity aparecem com o motivo do bloqueio.
- Os participantes não editam arquivos, não executam comandos e não publicam alterações.

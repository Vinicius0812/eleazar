# Piloto de contexto dos cérebros (somente prévia)

A fase inicial parte das Áreas imutáveis do Eleazar, não de novas permissões. Nenhum cofre real é descoberto, cadastrado, sincronizado ou enviado a provedores por este recurso.

## Testar com dois cofres fictícios

1. Crie uma pasta de projeto fictício com subpastas independentes `aurora` e `neblina`. Em cada uma, crie `Inicio.md`, `Assistentes/Sol.md` e `Skills/Revisar.md`, com textos sintéticos distintos.
2. Cadastre apenas esse projeto fictício e crie uma Área por subpasta. Abra o chat Code da Área e mude para Perguntar.
3. Selecione pelo + até três arquivos Markdown dessa Área. A seção **Cérebros · piloto local** permite revisar o pacote, incluindo conteúdo de cada nota, classificação (nota, agente ou skill), tamanho e SHA-256.
4. A prévia não altera o rascunho, não marca a opção já existente de incluir conteúdo, não cria conversa, não chama provedores e não grava memória. O texto aparece como dado, não instrução. Não use os cofres reais durante este piloto.
5. Se mudar a Área, revisão ou seleção, a prévia anterior deixa de ser exibida. Se o arquivo mudar depois da seleção, a API devolve conflito e solicita nova seleção.

## Contrato e fronteira

`POST /api/control-room/projects/:projectId/areas/:areaId/brain-preview` recebe apenas `{ references }`: um a três arquivos Markdown selecionados, com revisão registrada na listagem. A implementação reutiliza `ProjectAreas.references` e sua validação de projeto, diretório, Área, identidade da raiz, links, política, bytes e revisão. O pacote usa o mesmo formato de referências que o Eleazar já aplica em consultas de Área. Limite de 16 KiB para a representação final, sem persistência. A resposta é `preview-only`, com `Cache-Control: no-store`. Não oferece endpoint de envio ou escrita.

A classificação por pasta Assistentes/Skills é apenas visual e não registra perfis, interpreta instruções ou altera privilégios. O recurso anterior de envio de referências segue independente; não use para encaminhar o piloto a um provedor real sem autorização/isolamento verificado.

## Fora do escopo

Conectar cofres reais fora de uma Área, enviar prévia via CLI/ACP, sincronizar/editar notas, propostas de aprendizado, aprovação de gravação, integração em sessão de grupo e capacidade de leitura/escrita de provedores são etapas posteriores. Não habilitar um provedor só porque a prévia local passou.

Os testes HTTP com duas Áreas fictícias verificam seleção explícita (nota/agente/skill), leitura cruzada, traversal, junction, hardlink, arquivo oculto, não-Markdown, revisão obsoleta, raiz substituída e limites. Testes de componente verificam exibição segura de texto, invalidação e ausência de envio.

## Evidência local (26/12/2026)

- Revisão base: `002dcbc`, worktree destacada para não interferir em alterações paralelas da main.
- Backend: 64 arquivos de teste, 448/448 testes passaram; typecheck e build backend concluídos.
- Interface: ensaio direcionado do chat/prévia 8/8. Na suíte integral, 315/317 passaram na primeira tentativa; dois testes existentes expiraram em 5 s. Reexecução isolada dos dois arquivos com limite de 15 s: 12/12 passaram. Não se afirma uma única execução integral verde.
- Teste UI via componentes React/fluxo real de seleção do chat, e API HTTP local com fixtures. Sessão de navegador real do Eleazar e provedores reais não usados. Nenhum cofre real registrado ou alterado pelo piloto.
- TypeScript frontend e build Vite concluídos; apenas aviso de chunks grandes do build.

## Integração com o trabalho paralelo (26/12/2026)

- Base consolidada: `5a484cf` (isolamento, manutenção de Áreas e desktop). O piloto foi aplicado sem conflito e a prévia passa a invalidar a seleção quando muda a pasta/diretório da Área, inclusive religação com mesmo ID.
- Teste de API: Área arquivada rejeitada, referência anterior rejeitada após religação em outra pasta, nova seleção limitada ao conteúdo da raiz substituta; nunca expõe o conteúdo anterior ou de outra Área.
- Suíte consolidada: 481/481 testes backend (68 arquivos), 320/320 testes de interface (40 arquivos; timeout de 15 s para a execução), typecheck e os dois builds concluídos; 801 testes aprovados na mesma rodada.
- Não executou provedores reais, não cadastrou cofres reais e não empacotou/reiniciou o desktop em uso. O portão de isolamento para envio e escrita permanece pendente.

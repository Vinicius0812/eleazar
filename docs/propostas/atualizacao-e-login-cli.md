# Agentes: atualização e login no Control Room

A tela Agentes confirma o login do Antigravity com uma sessão ACP sem prompt. A leitura comum dos provedores não abre essa sessão. "Atualizar status" força uma nova checagem; não reinstala nada.

**Atualizar CLI** executa o atualizador oficial após confirmação explícita. O piloto suporta as instalações nativas de usuário do Antigravity e do Claude Code no Windows. O host escolhe o executável e os argumentos, sem shell, elevação ou comandos recebidos da interface. Instaladores desconhecidos, caminhos configurados manualmente e cópias do Codex que acompanham outro aplicativo ou dependência não são atualizados por esse fluxo. Se o atualizador terminar e a versão ficar igual, isso é informado sem afirmar que a ferramenta está na versão mais recente.

## Próxima etapa: ponte de login (proposta)

- Usar o próprio cartão do agente para iniciar o login, com um clique explícito. Começar no Windows com um provedor e só depois adicionar os demais.
- Abrir o fluxo oficial do CLI em uma janela dedicada no próprio computador. Se o CLI abrir o navegador, é nele que o usuário entra e confirma. Não embutir o formulário, interceptar o retorno do login ou capturar a saída da janela.
- Não solicitar ou armazenar senhas, tokens ou códigos. O CLI mantém a responsabilidade pelas credenciais. O Eleazar mostra apenas o andamento e confirma o resultado consultando novamente o agente.
- Permitir cancelar, limitar uma tentativa por agente, usar o executável detectado e manter a orientação manual quando o ambiente não puder abrir uma sessão interativa segura.
- Validar o fluxo usando perfis de teste: login, recusa, cancelamento, expiração e nova tentativa. Abrir uma sessão não comprova o login: a tela só mostra "Pronto" quando houver confirmação do CLI.

Referências: [Antigravity CLI](https://antigravity.google/docs/cli/reference/), [Claude Code](https://code.claude.com/docs/en/setup).

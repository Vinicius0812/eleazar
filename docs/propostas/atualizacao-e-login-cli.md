# Provedores: atualização e login no Control Room

A tela Provedores confirma o login do Antigravity com uma sessão ACP sem prompt. A leitura comum dos provedores não abre essa sessão. **Consultar versões** refaz o diagnóstico local e consulta as versões estáveis; a atualização continua sujeita à confirmação.

**Atualizar CLI** executa o atualizador oficial após confirmação explícita. O piloto suporta as instalações nativas de usuário do Antigravity e do Claude Code no Windows. O host escolhe o executável e os argumentos, sem shell, elevação ou comandos recebidos da interface. Instaladores desconhecidos, caminhos configurados manualmente e cópias do Codex que acompanham outro aplicativo ou dependência não são atualizados por esse fluxo. Se o atualizador terminar e a versão ficar igual, isso é informado sem afirmar que a ferramenta está na versão mais recente.

## Ponte de login: piloto Antigravity no Windows

Em **Provedores → Antigravity → Abrir login oficial**, o CLI abre em uma janela dedicada e executa apenas `agy acp --login`. Siga o próprio Antigravity; se ele abrir o navegador, faça a autenticação no Google. O Eleazar não captura a entrada, a saída nem o retorno do navegador e não recebe senhas, tokens ou códigos.

O painel aceita uma tentativa por vez, com limite de cinco minutos e botão de cancelamento. Ao concluir, o Eleazar abre uma sessão sem mensagem para confirmar o login. Cancelar fecha a janela do CLI desta tentativa, não fecha o navegador nem desconecta uma conta já autenticada. O fluxo é local, para a instalação nativa de usuário no Windows; a opção manual continua disponível. Não há login automático para Claude ou Codex neste piloto.

Referências: [Antigravity CLI](https://antigravity.google/docs/cli/reference/), [Claude Code](https://code.claude.com/docs/en/setup).

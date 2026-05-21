# Changelog

## 0.3.1

- Adicionada seção "Uso responsável" ao README: a extensão não cria contas, não contorna limites e não automatiza abuso.
- Adicionada seção "O que esta extensão não faz" ao README com lista explícita.
- Adicionado aviso discreto na sidebar: "Use apenas com contas próprias/autorizadas. Esta extensão não remove nem contorna limites do Codex."
- Criado AGENTS.md com regras permanentes para agentes e contribuidores.
- Atualizado `.gitignore` para incluir `auth.json`, `.env`, `tmp/`, `temp/`.

## 0.3.0

- Leitura de limites de uso via `codex app-server` (JSON-RPC stdio).
- Botão "Atualizar limites" na toolbar atualiza todas as contas.
- Botão por conta para atualizar o limite individualmente.
- Throttle de 60 segundos entre atualizações do mesmo limite (com confirmação para forçar).
- Para contas inativas: diretório temporário seguro com auth.json, descartado imediatamente após a leitura.
- Limite exibido no Quick Pick da Status Bar e no tooltip.
- Modo estimado automático quando o horário de reset já passou sem nova leitura.
- Comando "Verificar segurança" com painel visual (OK / Aviso / Erro):
  - Migração automática de auth.json legados para o SecretStorage.
  - Verificação do config.toml (`cli_auth_credentials_store = "file"`).
  - Detecção de caminhos em pastas sincronizadas (OneDrive, Dropbox, Google Drive, iCloud).
  - Ajuste de permissões (Unix: chmod 700/600; Windows: icacls best-effort).
  - Verificação de contas inativas no SecretStorage.
- Botões "Atualizar limites" e "Verificar segurança" adicionados à toolbar da sidebar.
- Ações por conta: usar, atualizar limite, verificar login, apagar.
- `onStartupFinished` como único `activationEvents` (limpa avisos redundantes).
- Scripts `package` e `check` adicionados ao `package.json`.
- Dependência de desenvolvimento `@vscode/vsce` adicionada.
- `.vscodeignore` criado.
- README atualizado com documentação completa.

## 0.2.0

- Contas inativas agora são salvas no SecretStorage do VS Code.
- `auth.json` temporário de login é removido após verificação.
- Migração automática de contas antigas que tinham `auth.json` em arquivo local.
- Botão para remover o `~/.codex/auth.json` ativo.
- Interface lateral atualizada com ícones SVG embutidos.
- Textos de segurança atualizados.

## 0.1.0

- MVP inicial do Codex Account Switcher.
- Sidebar em Webview.
- Status Bar com troca rápida.
- Adição, verificação, troca, importação e remoção de contas.
- Configuração automática de credenciais em arquivo.

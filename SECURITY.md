# Segurança

Esta extensão manipula credenciais do Codex. O arquivo `auth.json` deve ser tratado como senha/token.

## Modelo de segurança

A partir da versão 0.2:

- As contas inativas são salvas no `ExtensionContext.secrets` do VS Code.
- A pasta `~/.codex-switcher` guarda apenas metadados.
- O arquivo `~/.codex/auth.json` continua existindo apenas para a conta ativa, porque o Codex precisa ler esse arquivo no modo `cli_auth_credentials_store = "file"`.
- Arquivos temporários `auth.json` criados durante login são removidos após a verificação.
- Contas antigas em arquivo local são migradas automaticamente para o SecretStorage quando possível.

## Boas práticas

- Não compartilhar `~/.codex/auth.json`.
- Não versionar `~/.codex` nem `~/.codex-switcher`.
- Não enviar prints, logs ou zips contendo tokens.
- Usar apenas em computadores confiáveis.
- Remover o auth ativo pelo botão **Remover auth ativo** quando quiser deixar o Codex sem sessão local.

## Limitação honesta

O SecretStorage reduz bastante a exposição das contas inativas, mas não torna o ambiente invulnerável. Se um malware estiver rodando com acesso ao seu usuário ou ao processo do VS Code, ainda pode haver risco.

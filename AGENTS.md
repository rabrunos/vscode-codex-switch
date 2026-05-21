# AGENTS.md

## Propósito do projeto

Este projeto é uma extensão local do VS Code para facilitar a troca manual entre contas próprias ou autorizadas do Codex.

A extensão deve ser tratada como uma ferramenta de conveniência e segurança local, não como uma ferramenta para burlar limites, criar contas, compartilhar credenciais ou contornar políticas da OpenAI/Codex.

## Princípios obrigatórios

- Priorizar facilidade de troca manual entre contas próprias/autorizadas.
- Priorizar segurança de credenciais.
- Nunca posicionar o projeto como bypass, drible, fraude, abuso ou remoção de limites.
- Nunca automatizar criação de contas.
- Nunca automatizar rotação para contornar limite.
- Nunca compartilhar, exibir, logar ou transmitir auth.json/tokens.
- Nunca enviar credenciais para servidores externos.
- Não fazer scraping da UI da extensão oficial do Codex.
- Não prometer aumento de limite ou uso ilimitado.
- Respeitar os limites oficiais do Codex/OpenAI.

## Segurança

- Contas inativas devem usar VS Code SecretStorage sempre que possível.
- A pasta `~/.codex-switcher` não deve guardar `auth.json` permanente.
- Apenas a conta ativa pode ser escrita em `~/.codex/auth.json`, porque o Codex precisa ler esse arquivo em modo `file`.
- `auth.json` deve ser tratado como senha/token.
- Não registrar tokens em logs, erros, analytics, README, issues ou mensagens.
- Qualquer arquivo temporário contendo `auth.json` deve ser apagado assim que possível.
- Validar permissões de arquivos/pastas quando aplicável.
- Avisar o usuário sobre riscos de pastas sincronizadas como OneDrive, Dropbox, Google Drive e iCloudDrive.

## UX e produto

- A troca de conta deve ser rápida, mas sempre manual e consciente.
- Não trocar conta por clique acidental na linha.
- A troca deve ocorrer apenas por ação explícita do usuário.
- Antes de trocar, confirmar com opções como:
  - Trocar e recarregar
  - Trocar sem recarregar agora
  - Cancelar
- A extensão deve manter o usuário no mesmo VS Code, mesmo workspace, mesmas extensões e mesmas configurações.
- A interface deve ser clara, em português do Brasil, e evitar termos que sugiram burlar limites.

## Limites do Codex

- Mostrar limites apenas quando houver fonte técnica legítima.
- Preferir integração oficial ou documentada.
- Não raspar UI de outra extensão.
- Se não houver dado confiável, mostrar "limite desconhecido".
- Dados estimados devem ser marcados como estimados.
- Não usar leitura de limite para automatizar rotação abusiva de contas.

## Build, VSIX e release

Após cada alteração relevante:

1. Rodar `npm run check` para validar sintaxe.
2. Empacotar com `npm run package`.
3. Confirmar que o VSIX foi gerado corretamente.
4. Atualizar `CHANGELOG.md` se houver mudança de comportamento.
5. Fazer commit com mensagem clara.
6. Fazer push para o repositório remoto.

Quando a alteração representar uma versão nova pronta para uso:

1. Atualizar a versão no `package.json`.
2. Gerar o VSIX final.
3. Criar uma GitHub Release com o VSIX anexado.
4. Usar tag semântica, por exemplo: `v0.3.1`, `v0.4.0`.
5. Descrever brevemente na release:
   - o que mudou;
   - como instalar;
   - observações de segurança;
   - limitações conhecidas.

## Commits e push

- Sempre fazer commit e push ao final de uma tarefa concluída.
- Não deixar alterações locais soltas sem explicar.
- Não commitar arquivos sensíveis.
- Não commitar `auth.json`.
- Não commitar `~/.codex`, `~/.codex-switcher` ou arquivos temporários com credenciais.
- Verificar `.gitignore` antes de commitar.

## Linguagem proibida no projeto

Evitar termos como:

- bypass de limite
- burlar limite
- driblar rate limit
- contas infinitas
- uso ilimitado
- criar contas grátis
- farmar contas
- rotação automática para continuar usando
- fugir de bloqueio

Quando precisar explicar, usar linguagem responsável:

- troca manual de conta
- contas próprias/autorizadas
- gerenciador local de login
- conveniência no VS Code
- armazenamento seguro local
- respeito aos limites oficiais

## Critério final

Qualquer mudança deve preservar esta ideia:

> "Facilitar a troca manual e segura entre contas próprias/autorizadas do Codex, sem burlar limites, sem compartilhar credenciais e sem automatizar abuso."

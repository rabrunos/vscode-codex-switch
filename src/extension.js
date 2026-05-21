'use strict';

const vscode = require('vscode');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawn, execSync } = require('child_process');

const EXTENSION_ID = 'codexAccountSwitcher';
const VIEW_ID = 'codexAccountSwitcher.accounts';
const SECRET_PREFIX = 'codexAccountSwitcher.auth.';
const EXTENSION_VERSION = '0.3.1';

function activate(context) {
  const service = new CodexAccountService(context);
  const webviewProvider = new AccountsWebviewProvider(context, service);
  const statusBar = new CodexStatusBar(service);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW_ID, webviewProvider, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    statusBar,
    vscode.commands.registerCommand('codexAccountSwitcher.addAccount', () => service.addAccount()),
    vscode.commands.registerCommand('codexAccountSwitcher.importActiveAuth', () => service.importActiveAuth()),
    vscode.commands.registerCommand('codexAccountSwitcher.refresh', () => service.refresh()),
    vscode.commands.registerCommand('codexAccountSwitcher.quickSwitch', () => service.quickSwitch()),
    vscode.commands.registerCommand('codexAccountSwitcher.openSwitcherFolder', () => service.openSwitcherFolder()),
    vscode.commands.registerCommand('codexAccountSwitcher.openCodexFolder', () => service.openCodexFolder()),
    vscode.commands.registerCommand('codexAccountSwitcher.clearActiveAuth', () => service.clearActiveAuth()),
    vscode.commands.registerCommand('codexAccountSwitcher.updateLimits', () => service.updateLimits()),
    vscode.commands.registerCommand('codexAccountSwitcher.securityCheck', () => service.runSecurityCheck())
  );

  context.subscriptions.push(
    service.onDidChange(() => {
      webviewProvider.update();
      statusBar.update();
    })
  );

  service.refresh();
}

function deactivate() {}

// ---------------------------------------------------------------------------
// CodexAccountService
// ---------------------------------------------------------------------------

class CodexAccountService {
  constructor(context) {
    this.context = context;
    this._onDidChange = new vscode.EventEmitter();
    this.onDidChange = this._onDidChange.event;
    this.lastSnapshot = { accounts: [], current: '', paths: this.getPaths(), hasActiveAuth: false };
  }

  getPaths() {
    const cfg = vscode.workspace.getConfiguration(EXTENSION_ID);
    const configuredCodexHome = String(cfg.get('codexHome') || '').trim();
    const configuredSwitcherHome = String(cfg.get('switcherHome') || '').trim();

    const codexHome = expandHome(configuredCodexHome || path.join(os.homedir(), '.codex'));
    const switcherHome = expandHome(configuredSwitcherHome || path.join(os.homedir(), '.codex-switcher'));
    const accountsRoot = path.join(switcherHome, 'accounts');

    return {
      codexHome,
      switcherHome,
      accountsRoot,
      currentFile: path.join(switcherHome, 'current.txt'),
      activeAuthFile: path.join(codexHome, 'auth.json'),
      activeConfigFile: path.join(codexHome, 'config.toml')
    };
  }

  getCodexCommand() {
    const cfg = vscode.workspace.getConfiguration(EXTENSION_ID);
    return String(cfg.get('codexCommand') || 'codex').trim() || 'codex';
  }

  secretKey(id) {
    return `${SECRET_PREFIX}${id}`;
  }

  async getAuthSecret(id) {
    return this.context.secrets.get(this.secretKey(id));
  }

  async hasAuthSecret(id) {
    const value = await this.getAuthSecret(id);
    return Boolean(value);
  }

  async storeAuthSecret(id, rawAuthJson) {
    const normalized = validateAuthJson(rawAuthJson);
    await this.context.secrets.store(this.secretKey(id), normalized);
    await this.writeMetadata(id, {
      credentialStore: 'vscodeSecretStorage',
      credentialUpdatedAt: new Date().toISOString()
    });
  }

  async deleteAuthSecret(id) {
    await this.context.secrets.delete(this.secretKey(id));
  }

  async migrateFileAuthToSecretIfValid(id) {
    const authFile = this.accountAuthFile(id);
    if (!(await exists(authFile))) return false;

    try {
      const raw = await fsp.readFile(authFile, 'utf8');
      await this.storeAuthSecret(id, raw);
      await secureRemoveFile(authFile);
      await this.writeMetadata(id, { migratedToSecretStorageAt: new Date().toISOString() });
      return true;
    } catch (_) {
      return false;
    }
  }

  async refresh() {
    this.lastSnapshot = await this.getSnapshot();
    this._onDidChange.fire();
    return this.lastSnapshot;
  }

  async getSnapshot() {
    const paths = this.getPaths();
    await ensureDirectory(paths.switcherHome, 0o700);
    await ensureDirectory(paths.accountsRoot, 0o700);
    const current = await this.readCurrent();
    const accounts = await this.listAccounts(current);

    return {
      accounts,
      current,
      paths,
      hasActiveAuth: await exists(paths.activeAuthFile)
    };
  }

  async listAccounts(current) {
    const paths = this.getPaths();
    await ensureDirectory(paths.accountsRoot, 0o700);

    const entries = await fsp.readdir(paths.accountsRoot, { withFileTypes: true }).catch(() => []);
    const accounts = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const id = entry.name;
      const dir = path.join(paths.accountsRoot, id);
      const metadata = await this.readMetadata(id);

      await this.migrateFileAuthToSecretIfValid(id);

      const legacyAuthFile = path.join(dir, 'auth.json');
      const hasSecret = await this.hasAuthSecret(id);
      const hasLegacyFile = await exists(legacyAuthFile);
      const authExists = hasSecret || hasLegacyFile;
      const authState = hasSecret ? 'secret' : hasLegacyFile ? 'file' : 'missing';

      accounts.push({
        id,
        name: metadata.name || id,
        dir,
        legacyAuthFile,
        configFile: path.join(dir, 'config.toml'),
        metadata,
        authExists,
        authState,
        isActive: current === id,
        quotaLine: formatQuota(metadata.quota),
        securityLine: formatSecurityLine(authState, current === id)
      });
    }

    accounts.sort((a, b) => {
      if (a.isActive && !b.isActive) return -1;
      if (!a.isActive && b.isActive) return 1;
      return a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' });
    });

    return accounts;
  }

  async readCurrent() {
    const paths = this.getPaths();
    const value = await fsp.readFile(paths.currentFile, 'utf8').catch(() => '');
    return value.trim();
  }

  async writeCurrent(id) {
    const paths = this.getPaths();
    await ensureDirectory(paths.switcherHome, 0o700);
    await fsp.writeFile(paths.currentFile, `${id}\n`, { mode: 0o600 });
    await chmodSafe(paths.currentFile, 0o600);
  }

  async clearCurrent() {
    const paths = this.getPaths();
    await ensureDirectory(paths.switcherHome, 0o700);
    await fsp.writeFile(paths.currentFile, '', { mode: 0o600 });
    await chmodSafe(paths.currentFile, 0o600);
  }

  accountDir(id) {
    return path.join(this.getPaths().accountsRoot, id);
  }

  accountAuthFile(id) {
    return path.join(this.accountDir(id), 'auth.json');
  }

  accountMetadataFile(id) {
    return path.join(this.accountDir(id), 'metadata.json');
  }

  async readMetadata(id) {
    const file = this.accountMetadataFile(id);
    const data = await readJson(file);
    const now = new Date().toISOString();
    return {
      id,
      name: id,
      createdAt: data?.createdAt || now,
      updatedAt: data?.updatedAt || now,
      lastActivatedAt: data?.lastActivatedAt || null,
      credentialStore: data?.credentialStore || 'unknown',
      credentialUpdatedAt: data?.credentialUpdatedAt || null,
      quota: data?.quota || null,
      ...data,
      id,
      name: data?.name || id
    };
  }

  async writeMetadata(id, patch = {}) {
    const dir = this.accountDir(id);
    await ensureDirectory(dir, 0o700);
    const current = await this.readMetadata(id);
    const metadata = {
      ...current,
      ...patch,
      id,
      name: patch.name || current.name || id,
      updatedAt: new Date().toISOString()
    };
    const file = this.accountMetadataFile(id);
    await writeJson(file, metadata, 0o600);
    return metadata;
  }

  async ensureAccountScaffold(id) {
    const dir = this.accountDir(id);
    await ensureDirectory(dir, 0o700);
    await this.ensureCredentialStoreConfig(dir);
  }

  async ensureCredentialStoreConfig(codexHome) {
    await ensureDirectory(codexHome, 0o700);
    const configFile = path.join(codexHome, 'config.toml');
    let content = await fsp.readFile(configFile, 'utf8').catch(() => '');
    const desiredLine = 'cli_auth_credentials_store = "file"';

    if (/^\s*cli_auth_credentials_store\s*=\s*['"](file|keyring|auto)['"]\s*$/m.test(content)) {
      content = content.replace(
        /^\s*cli_auth_credentials_store\s*=\s*['"](file|keyring|auto)['"]\s*$/m,
        desiredLine
      );
    } else {
      const insertion = `# Added by Codex Account Switcher\n${desiredLine}\n\n`;
      const firstTableIndex = content.search(/^\s*\[/m);
      if (firstTableIndex >= 0) {
        content = `${content.slice(0, firstTableIndex)}${insertion}${content.slice(firstTableIndex)}`;
      } else {
        content = content.trim().length ? `${content.trimEnd()}\n\n${insertion}` : insertion;
      }
    }

    await fsp.writeFile(configFile, content, { mode: 0o600 });
    await chmodSafe(configFile, 0o600);
  }

  async askAccountName(title = 'Nome da conta') {
    const snapshot = await this.getSnapshot();
    const existing = new Set(snapshot.accounts.map((account) => account.id));

    return vscode.window.showInputBox({
      title,
      prompt: 'Use letras, números, hífen, underline ou ponto. Ex.: conta2, backup, pessoal-pro',
      placeHolder: 'conta2',
      validateInput: (value) => {
        const name = String(value || '').trim();
        if (!name) return 'O nome não pode ser vazio.';
        if (!/^[A-Za-z0-9._-]+$/.test(name)) return 'Use apenas letras, números, hífen, underline e ponto.';
        if (name === '.' || name === '..' || name.includes('..')) return 'Escolha um nome mais seguro para pasta.';
        if (existing.has(name)) return 'Já existe uma conta com esse nome.';
        return undefined;
      }
    });
  }

  async addAccount() {
    const rawName = await this.askAccountName('Nome da nova conta do Codex');
    if (!rawName) return;

    const id = rawName.trim();
    await this.showSecurityNoticeOnce();
    await this.ensureAccountScaffold(id);
    const now = new Date().toISOString();
    await this.writeMetadata(id, {
      id,
      name: id,
      createdAt: now,
      updatedAt: now,
      lastActivatedAt: null,
      credentialStore: 'pendingLogin',
      credentialUpdatedAt: null,
      quota: null
    });
    await this.refresh();
    await this.startLogin(id);
  }

  async showSecurityNoticeOnce() {
    const key = 'codexAccountSwitcher.securityNoticeShown.v2';
    if (this.context.globalState.get(key)) return;
    await vscode.window.showInformationMessage(
      'Modo seguro ativado: as contas inativas ficam no cofre criptografado do VS Code. Só a conta ativa precisa existir em ~/.codex/auth.json para o Codex funcionar.',
      { modal: true },
      'Entendi'
    );
    await this.context.globalState.update(key, true);
  }

  async startLogin(id) {
    await this.ensureAccountScaffold(id);
    const accountDir = this.accountDir(id);
    const codexCommand = this.getCodexCommand();
    const terminal = vscode.window.createTerminal({
      name: `Codex login: ${id}`,
      env: { CODEX_HOME: accountDir }
    });

    terminal.show(true);
    terminal.sendText(`${codexCommand} login`);

    const picked = await vscode.window.showInformationMessage(
      `Faça o login da conta "${id}" no terminal integrado. Ao verificar, o auth.json será movido para o cofre seguro do VS Code.`,
      'Verificar agora',
      'Depois'
    );

    if (picked === 'Verificar agora') {
      await this.verifyAccount(id);
    }
  }

  async verifyAccount(id) {
    const secret = await this.getAuthSecret(id);
    if (secret) {
      await this.writeMetadata(id, {
        credentialStore: 'vscodeSecretStorage',
        credentialUpdatedAt: new Date().toISOString()
      });
      await this.refresh();
      vscode.window.showInformationMessage(`Conta "${id}" já está protegida no cofre do VS Code.`);
      return true;
    }

    const authFile = this.accountAuthFile(id);
    if (!(await exists(authFile))) {
      vscode.window.showWarningMessage(
        `Ainda não encontrei auth.json para "${id}". Termine o login no terminal e tente verificar de novo.`
      );
      await this.refresh();
      return false;
    }

    let raw;
    try {
      raw = await fsp.readFile(authFile, 'utf8');
      validateAuthJson(raw);
    } catch (_) {
      vscode.window.showErrorMessage(
        `O auth.json da conta "${id}" existe, mas não parece ser um JSON válido. Faça login novamente.`
      );
      return false;
    }

    await this.storeAuthSecret(id, raw);
    await secureRemoveFile(authFile);
    await this.writeMetadata(id, {
      credentialStore: 'vscodeSecretStorage',
      credentialUpdatedAt: new Date().toISOString()
    });
    await this.refresh();

    const picked = await vscode.window.showInformationMessage(
      `Conta "${id}" verificada e protegida no cofre do VS Code.`,
      'Usar agora',
      'Depois'
    );

    if (picked === 'Usar agora') {
      await this.switchToAccount(id);
    }

    return true;
  }

  async importActiveAuth() {
    const paths = this.getPaths();
    if (!(await exists(paths.activeAuthFile))) {
      vscode.window.showWarningMessage(
        `Não encontrei o auth ativo em ${paths.activeAuthFile}. Faça login no Codex primeiro ou use "Adicionar conta".`
      );
      return;
    }

    let raw;
    try {
      raw = await fsp.readFile(paths.activeAuthFile, 'utf8');
      validateAuthJson(raw);
    } catch (_) {
      vscode.window.showErrorMessage('O auth.json ativo existe, mas não parece ser um JSON válido.');
      return;
    }

    const rawName = await this.askAccountName('Nome para importar o auth ativo');
    if (!rawName) return;

    const id = rawName.trim();
    await this.showSecurityNoticeOnce();
    await this.ensureAccountScaffold(id);
    const now = new Date().toISOString();
    await this.writeMetadata(id, {
      id,
      name: id,
      createdAt: now,
      updatedAt: now,
      lastActivatedAt: now,
      credentialStore: 'vscodeSecretStorage',
      credentialUpdatedAt: now,
      quota: null
    });
    await this.storeAuthSecret(id, raw);
    await this.ensureCredentialStoreConfig(paths.codexHome);
    await this.writeCurrent(id);
    await this.refresh();
    vscode.window.showInformationMessage(`Auth ativo importado como "${id}" e protegido no cofre do VS Code.`);
  }

  async quickSwitch() {
    const snapshot = await this.getSnapshot();
    if (!snapshot.accounts.length) {
      const picked = await vscode.window.showInformationMessage(
        'Nenhuma conta cadastrada ainda.',
        'Adicionar conta',
        'Importar auth ativo'
      );
      if (picked === 'Adicionar conta') await this.addAccount();
      if (picked === 'Importar auth ativo') await this.importActiveAuth();
      return;
    }

    const items = snapshot.accounts.map((account) => {
      const quotaDesc = account.authExists && account.quotaLine !== 'limite desconhecido'
        ? account.quotaLine
        : '';
      const statusDesc = account.isActive ? '(ativa)' : !account.authExists ? 'sem login' : '';
      const description = [statusDesc, quotaDesc].filter(Boolean).join(' · ');

      return {
        label: account.isActive ? `$(check) ${account.name}` : `$(account) ${account.name}`,
        description,
        detail: account.securityLine,
        account
      };
    });

    const picked = await vscode.window.showQuickPick(items, {
      title: 'Selecione a conta do Codex',
      placeHolder: 'Escolha uma conta para trocar'
    });

    if (!picked) return;
    await this.switchToAccount(picked.account.id);
  }

  async switchToAccount(id) {
    const snapshot = await this.getSnapshot();
    const account = snapshot.accounts.find((item) => item.id === id);
    if (!account) {
      vscode.window.showErrorMessage(`Conta "${id}" não encontrada.`);
      return;
    }

    if (!account.authExists) {
      const picked = await vscode.window.showWarningMessage(
        `A conta "${id}" ainda não tem login salvo.`,
        'Fazer login',
        'Cancelar'
      );
      if (picked === 'Fazer login') await this.startLogin(id);
      return;
    }

    if (snapshot.current === id) {
      vscode.window.showInformationMessage(`A conta "${id}" já está ativa.`);
      return;
    }

    const picked = await vscode.window.showWarningMessage(
      `Trocar Codex para "${account.name}"?`,
      {
        modal: true,
        detail: 'A conta escolhida será escrita em ~/.codex/auth.json. O reload é recomendado para o Codex reconhecer a nova conta.'
      },
      'Trocar e recarregar',
      'Trocar sem recarregar agora'
    );

    if (!picked) return;

    await this.ensureCredentialStoreConfig(snapshot.paths.codexHome);

    if (snapshot.current && snapshot.current !== id && await exists(snapshot.paths.activeAuthFile)) {
      try {
        const rawActive = await fsp.readFile(snapshot.paths.activeAuthFile, 'utf8');
        await this.storeAuthSecret(snapshot.current, rawActive);
      } catch (_) {
        // Best effort: never block switching because the current active auth could not be backed up.
      }
    }

    let targetAuth = await this.getAuthSecret(id);
    if (!targetAuth && await exists(this.accountAuthFile(id))) {
      const rawLegacy = await fsp.readFile(this.accountAuthFile(id), 'utf8');
      await this.storeAuthSecret(id, rawLegacy);
      await secureRemoveFile(this.accountAuthFile(id));
      targetAuth = await this.getAuthSecret(id);
    }

    if (!targetAuth) {
      vscode.window.showErrorMessage(`Não encontrei o login protegido da conta "${account.name}". Faça login novamente.`);
      await this.refresh();
      return;
    }

    validateAuthJson(targetAuth);
    await ensureDirectory(snapshot.paths.codexHome, 0o700);
    await writeTextSecure(snapshot.paths.activeAuthFile, targetAuth, 0o600);
    await this.writeCurrent(id);
    await this.writeMetadata(id, {
      lastActivatedAt: new Date().toISOString(),
      credentialStore: 'vscodeSecretStorage',
      updatedAt: new Date().toISOString()
    });
    await this.refresh();

    if (picked === 'Trocar e recarregar') {
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
      return;
    }

    vscode.window.showInformationMessage(`Conta trocada para "${account.name}". Recarregue a janela se o Codex ainda mostrar a conta antiga.`);
  }

  async deleteAccount(id) {
    const snapshot = await this.getSnapshot();
    const account = snapshot.accounts.find((item) => item.id === id);
    if (!account) {
      vscode.window.showErrorMessage(`Conta "${id}" não encontrada.`);
      return;
    }

    if (snapshot.current === id) {
      vscode.window.showWarningMessage('Por segurança, não apago a conta ativa. Troque para outra conta antes de apagar esta.');
      return;
    }

    const picked = await vscode.window.showWarningMessage(
      `Apagar a conta "${account.name}" deste computador?`,
      {
        modal: true,
        detail: 'Isso remove o segredo salvo no cofre local do VS Code e os metadados da extensão. Não apaga sua conta OpenAI.'
      },
      'Apagar'
    );

    if (picked !== 'Apagar') return;

    await this.deleteAuthSecret(id);
    await fsp.rm(account.dir, { recursive: true, force: true });
    await this.refresh();
    vscode.window.showInformationMessage(`Conta "${account.name}" apagada deste computador.`);
  }

  async clearActiveAuth() {
    const snapshot = await this.getSnapshot();
    if (!snapshot.hasActiveAuth) {
      vscode.window.showInformationMessage('Não existe auth.json ativo do Codex para remover.');
      return;
    }

    const picked = await vscode.window.showWarningMessage(
      'Remover o auth.json ativo do Codex deste computador?',
      {
        modal: true,
        detail: 'As contas cadastradas continuam protegidas no cofre do VS Code. O Codex ficará sem conta ativa até você escolher outra.'
      },
      'Remover auth ativo'
    );

    if (picked !== 'Remover auth ativo') return;

    await secureRemoveFile(snapshot.paths.activeAuthFile);
    await this.clearCurrent();
    await this.refresh();
    vscode.window.showInformationMessage('Auth ativo removido. Escolha uma conta no switcher para ativar novamente.');
  }

  async openSwitcherFolder() {
    const paths = this.getPaths();
    await ensureDirectory(paths.switcherHome, 0o700);
    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(paths.switcherHome));
  }

  async openCodexFolder() {
    const paths = this.getPaths();
    await ensureDirectory(paths.codexHome, 0o700);
    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(paths.codexHome));
  }

  // --- Rate limits via codex app-server ---

  async runAppServerForAccount(id) {
    const snapshot = this.lastSnapshot.accounts ? this.lastSnapshot : await this.getSnapshot();
    const codexCommand = this.getCodexCommand();

    const isActive = snapshot.current === id;

    if (isActive) {
      return runAppServer(codexCommand, snapshot.paths.codexHome, EXTENSION_VERSION);
    }

    const authSecret = await this.getAuthSecret(id);
    if (!authSecret) {
      throw new Error(`Conta "${id}" não tem login salvo no cofre.`);
    }

    let tmpDir;
    try {
      tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'codex-switch-'));
      const authFile = path.join(tmpDir, 'auth.json');
      const configFile = path.join(tmpDir, 'config.toml');
      await fsp.writeFile(authFile, authSecret, { mode: 0o600 });
      await fsp.writeFile(configFile, 'cli_auth_credentials_store = "file"\n', { mode: 0o600 });
      return await runAppServer(codexCommand, tmpDir, EXTENSION_VERSION);
    } finally {
      if (tmpDir) {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async updateAccountLimit(id, force = false) {
    const snapshot = this.lastSnapshot.accounts ? this.lastSnapshot : await this.getSnapshot();
    const account = snapshot.accounts.find((a) => a.id === id);

    if (!account) {
      vscode.window.showErrorMessage(`Conta "${id}" não encontrada.`);
      return;
    }

    if (!account.authExists) {
      vscode.window.showWarningMessage(`A conta "${account.name}" não tem login salvo. Faça login primeiro.`);
      return;
    }

    if (!force && account.metadata.quota?.lastSeenAt) {
      const elapsed = (Date.now() - new Date(account.metadata.quota.lastSeenAt).getTime()) / 1000;
      if (elapsed < 60) {
        const pick = await vscode.window.showInformationMessage(
          `Limite de "${account.name}" foi atualizado há menos de 1 minuto. Atualizar mesmo assim?`,
          'Sim',
          'Cancelar'
        );
        if (pick !== 'Sim') return;
      }
    }

    try {
      const result = await this.runAppServerForAccount(id);
      const quota = parseRateLimits(result);

      if (quota) {
        await this.writeMetadata(id, { quota });
        await this.refresh();
        vscode.window.showInformationMessage(
          `Limite de "${account.name}": ${formatQuota(quota)}`
        );
      } else {
        vscode.window.showWarningMessage(
          `Não consegui ler o limite de "${account.name}". Resposta inesperada do app-server.`
        );
      }
    } catch (err) {
      const msg = String(err?.message || err);
      if (msg.includes('não encontrado') || msg.includes('ENOENT') || msg.includes('PATH')) {
        vscode.window.showErrorMessage(
          'Codex CLI não encontrado no PATH. Verifique se o Codex está instalado e atualizado.'
        );
      } else {
        vscode.window.showErrorMessage(
          `Não consegui ler o limite da conta "${account.name}". Verifique se o Codex CLI está instalado e atualizado.`
        );
      }
    }
  }

  async updateLimits() {
    const snapshot = await this.getSnapshot();

    if (!snapshot.accounts.length) {
      vscode.window.showInformationMessage('Nenhuma conta cadastrada para atualizar limites.');
      return;
    }

    const accountsWithAuth = snapshot.accounts.filter((a) => a.authExists);
    if (!accountsWithAuth.length) {
      vscode.window.showWarningMessage('Nenhuma conta com login salvo. Faça login em pelo menos uma conta primeiro.');
      return;
    }

    let updated = 0;
    let failed = 0;
    let codexMissing = false;

    for (const account of accountsWithAuth) {
      try {
        const result = await this.runAppServerForAccount(account.id);
        const quota = parseRateLimits(result);
        if (quota) {
          await this.writeMetadata(account.id, { quota });
          updated++;
        } else {
          failed++;
        }
      } catch (err) {
        const msg = String(err?.message || err);
        if (msg.includes('ENOENT') || msg.includes('não encontrado') || msg.includes('PATH')) {
          codexMissing = true;
        }
        failed++;
      }
    }

    await this.refresh();

    if (codexMissing) {
      vscode.window.showErrorMessage(
        'Codex CLI não encontrado no PATH. Verifique se o Codex está instalado e atualizado.'
      );
    } else if (failed > 0) {
      vscode.window.showWarningMessage(
        `Limites atualizados: ${updated} conta(s). Falhou: ${failed} conta(s). Verifique se o Codex CLI está instalado.`
      );
    } else {
      vscode.window.showInformationMessage(`Limites atualizados para ${updated} conta(s).`);
    }
  }

  // --- Security check ---

  async runSecurityCheck() {
    const paths = this.getPaths();
    const findings = [];

    // 1. ~/.codex-switcher exists
    const switcherExists = await exists(paths.switcherHome);
    findings.push({
      level: switcherExists ? 'ok' : 'warn',
      message: switcherExists
        ? `Pasta gerenciada existe: ${paths.switcherHome}`
        : `Pasta gerenciada não existe ainda: ${paths.switcherHome}`
    });

    // 2. Legacy auth.json (check BEFORE listAccounts auto-migration)
    const entries = await fsp.readdir(paths.accountsRoot, { withFileTypes: true }).catch(() => []);
    const legacyIds = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const legacyFile = path.join(paths.accountsRoot, entry.name, 'auth.json');
      if (await exists(legacyFile)) legacyIds.push(entry.name);
    }

    if (legacyIds.length > 0) {
      findings.push({
        level: 'warn',
        message: `auth.json legado detectado em: ${legacyIds.join(', ')}`
      });
      let migrated = 0;
      for (const id of legacyIds) {
        const ok = await this.migrateFileAuthToSecretIfValid(id);
        if (ok) migrated++;
      }
      findings.push({
        level: migrated > 0 ? 'ok' : 'warn',
        message: migrated > 0
          ? `${migrated} auth.json legado(s) migrado(s) para o SecretStorage e removidos.`
          : `Não foi possível migrar ${legacyIds.length} auth.json legado(s). Verifique manualmente.`
      });
    } else {
      findings.push({
        level: 'ok',
        message: 'Nenhum auth.json legado encontrado em ~/.codex-switcher/accounts'
      });
    }

    // 3. config.toml has cli_auth_credentials_store = "file"
    const configContent = await fsp.readFile(paths.activeConfigFile, 'utf8').catch(() => '');
    if (!configContent.trim()) {
      findings.push({
        level: 'warn',
        message: 'config.toml não encontrado ou vazio. A extensão cria o arquivo automaticamente ao trocar conta.'
      });
    } else {
      const hasFileMode = /cli_auth_credentials_store\s*=\s*"file"/.test(configContent);
      findings.push({
        level: hasFileMode ? 'ok' : 'warn',
        message: hasFileMode
          ? 'config.toml contém cli_auth_credentials_store = "file"'
          : 'config.toml não contém cli_auth_credentials_store = "file". A extensão corrige ao trocar conta.'
      });
    }

    // 4. Active auth.json
    const activeAuthExists = await exists(paths.activeAuthFile);
    findings.push({
      level: 'warn',
      message: activeAuthExists
        ? 'auth ativo presente em ~/.codex/auth.json — normal se há conta ativa; trate como senha'
        : 'Nenhum auth ativo em ~/.codex/auth.json'
    });

    // 5. Sync paths
    const syncKeywords = ['OneDrive', 'Dropbox', 'Google Drive', 'GoogleDrive', 'iCloudDrive', 'Box Sync'];
    const checkPaths = [os.homedir(), paths.switcherHome, paths.codexHome];
    const foundSync = syncKeywords.find((k) => checkPaths.some((p) => p.includes(k)));
    if (foundSync) {
      findings.push({
        level: 'error',
        message: `Caminho de armazenamento está em pasta sincronizada (${foundSync}). Credenciais podem ser enviadas para a nuvem!`
      });
    } else {
      findings.push({
        level: 'ok',
        message: 'Caminhos não parecem estar em pastas sincronizadas (OneDrive, Dropbox, etc.)'
      });
    }

    // 6. Permissions
    if (process.platform !== 'win32') {
      try {
        await ensureDirectory(paths.switcherHome, 0o700);
        await ensureDirectory(paths.accountsRoot, 0o700);
        if (activeAuthExists) await fsp.chmod(paths.activeAuthFile, 0o600);
        findings.push({
          level: 'ok',
          message: 'Permissões ajustadas: pastas sensíveis 700, auth ativo 600'
        });
      } catch (_) {
        findings.push({
          level: 'warn',
          message: 'Não foi possível ajustar todas as permissões. Verifique manualmente se necessário.'
        });
      }
    } else {
      try {
        const username = os.userInfo().username;
        execSync(
          `icacls "${paths.switcherHome}" /inheritance:r /grant:r "${username}:(OI)(CI)F" /T /Q`,
          { timeout: 5000, stdio: 'pipe' }
        );
        findings.push({
          level: 'ok',
          message: 'Permissões Windows ajustadas para ~/.codex-switcher (best-effort via icacls)'
        });
      } catch (_) {
        findings.push({
          level: 'warn',
          message: 'Não foi possível ajustar permissões no Windows. Isso é normal em alguns ambientes. Verifique manualmente se necessário.'
        });
      }
    }

    // 7. Inactive accounts in SecretStorage
    const current = await this.readCurrent();
    const accounts = await this.listAccounts(current);
    const inactive = accounts.filter((a) => !a.isActive);
    const insecureInactive = inactive.filter((a) => a.authState === 'file');

    if (insecureInactive.length > 0) {
      findings.push({
        level: 'warn',
        message: `Contas inativas com auth em arquivo (não no cofre): ${insecureInactive.map((a) => a.name).join(', ')}`
      });
    } else {
      const withSecret = inactive.filter((a) => a.authState === 'secret');
      if (withSecret.length > 0) {
        findings.push({
          level: 'ok',
          message: `${withSecret.length} conta(s) inativa(s) protegidas no SecretStorage do VS Code`
        });
      } else if (inactive.length > 0) {
        findings.push({
          level: 'ok',
          message: `${inactive.length} conta(s) inativa(s) sem login salvo (login pendente)`
        });
      }
    }

    await this.showSecurityReport(findings);
    await this.refresh();
  }

  async showSecurityReport(findings) {
    const panel = vscode.window.createWebviewPanel(
      'codexSecurityReport',
      'Verificação de Segurança — Codex',
      vscode.ViewColumn.Active,
      { enableScripts: false }
    );

    const rows = findings.map((f) => {
      const icon = f.level === 'ok' ? '✓' : f.level === 'error' ? '✗' : '⚠';
      const cls = f.level === 'ok' ? 'ok' : f.level === 'error' ? 'error' : 'warn';
      return `<div class="finding ${cls}"><span class="icon">${icon}</span><span>${escapeHtml(f.message)}</span></div>`;
    }).join('\n');

    const okCount = findings.filter((f) => f.level === 'ok').length;
    const warnCount = findings.filter((f) => f.level === 'warn').length;
    const errCount = findings.filter((f) => f.level === 'error').length;
    const summary = `${okCount} OK · ${warnCount} aviso(s) · ${errCount} erro(s)`;

    panel.webview.html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Verificação de Segurança</title>
  <style>
    body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); padding: 24px 28px; color: var(--vscode-foreground); background: var(--vscode-editor-background); max-width: 700px; margin: 0 auto; }
    h2 { margin-top: 0; font-size: 15px; }
    .summary { color: var(--vscode-descriptionForeground); font-size: 12px; margin-bottom: 16px; }
    .finding { display: flex; align-items: flex-start; gap: 10px; padding: 8px 12px; border-radius: 6px; margin-bottom: 7px; line-height: 1.45; font-size: 13px; }
    .ok { background: color-mix(in srgb, #89d185 12%, transparent); }
    .warn { background: color-mix(in srgb, #cca700 12%, transparent); }
    .error { background: color-mix(in srgb, #f14c4c 14%, transparent); border: 1px solid color-mix(in srgb, #f14c4c 30%, transparent); }
    .ok .icon { color: #89d185; }
    .warn .icon { color: #cca700; }
    .error .icon { color: #f14c4c; }
    .icon { flex: 0 0 1.1em; font-size: 1em; font-weight: bold; padding-top: 1px; }
    .ts { color: var(--vscode-descriptionForeground); font-size: 11px; margin-top: 16px; }
  </style>
</head>
<body>
  <h2>Verificação de Segurança — Codex Account Switcher</h2>
  <div class="summary">${escapeHtml(summary)}</div>
  ${rows}
  <p class="ts">Verificado em ${new Date().toLocaleString('pt-BR')}</p>
</body>
</html>`;
  }
}

// ---------------------------------------------------------------------------
// AccountsWebviewProvider
// ---------------------------------------------------------------------------

class AccountsWebviewProvider {
  constructor(context, service) {
    this.context = context;
    this.service = service;
    this.view = undefined;
  }

  resolveWebviewView(webviewView) {
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };

    webviewView.webview.onDidReceiveMessage(async (message) => {
      try {
        await this.handleMessage(message);
      } catch (error) {
        const text = error && error.message ? error.message : String(error);
        vscode.window.showErrorMessage(`Codex Account Switcher: ${text}`);
      }
    }, undefined, this.context.subscriptions);

    this.update();
  }

  async handleMessage(message) {
    const command = message && message.command;
    const id = message && message.id;

    switch (command) {
      case 'add':
        await this.service.addAccount();
        break;
      case 'importActive':
        await this.service.importActiveAuth();
        break;
      case 'refresh':
        await this.service.refresh();
        break;
      case 'use':
        await this.service.switchToAccount(id);
        break;
      case 'delete':
        await this.service.deleteAccount(id);
        break;
      case 'login':
        await this.service.startLogin(id);
        break;
      case 'verify':
        await this.service.verifyAccount(id);
        break;
      case 'updateLimit':
        await this.service.updateAccountLimit(id);
        break;
      case 'updateLimits':
        await this.service.updateLimits();
        break;
      case 'securityCheck':
        await this.service.runSecurityCheck();
        break;
      case 'openSwitcherFolder':
        await this.service.openSwitcherFolder();
        break;
      case 'openCodexFolder':
        await this.service.openCodexFolder();
        break;
      case 'clearActiveAuth':
        await this.service.clearActiveAuth();
        break;
      default:
        break;
    }
  }

  async update() {
    if (!this.view) return;
    const snapshot = await this.service.getSnapshot();
    this.service.lastSnapshot = snapshot;
    this.view.webview.html = this.getHtml(snapshot);
  }

  getHtml(snapshot) {
    const nonce = getNonce();
    const accountsHtml = snapshot.accounts.length
      ? snapshot.accounts.map((account) => renderAccount(account)).join('\n')
      : `<div class="empty">
          <div class="empty-icon">${svgIcon('shield')}</div>
          <div class="empty-title">Nenhuma conta cadastrada.</div>
          <div class="empty-text">Adicione uma conta nova ou importe o auth.json ativo do Codex.</div>
        </div>`;

    const currentLabel = snapshot.current ? escapeHtml(snapshot.current) : 'sem conta ativa';
    const switcherPath = escapeHtml(snapshot.paths.switcherHome);
    const codexPath = escapeHtml(snapshot.paths.codexHome);
    const activeState = snapshot.hasActiveAuth ? 'auth ativo presente' : 'sem auth ativo';

    return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Codex Accounts</title>
  <style>
    :root { --radius: 10px; --gap: 8px; }
    * { box-sizing: border-box; }
    body {
      margin: 0; padding: 10px 12px 16px;
      color: var(--vscode-foreground);
      background: var(--vscode-sideBar-background);
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
    }
    .header { display: flex; align-items: center; justify-content: space-between; gap: var(--gap); margin-bottom: 8px; }
    .title { display: flex; flex-direction: column; min-width: 0; }
    .title strong { font-size: 13px; line-height: 1.3; }
    .title span { color: var(--vscode-descriptionForeground); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .toolbar { display: grid; grid-template-columns: 1fr 1fr; gap: 7px; margin-bottom: 10px; }
    .security-card {
      border: 1px solid var(--vscode-widget-border);
      border-radius: var(--radius);
      background: color-mix(in srgb, var(--vscode-editorWidget-background) 88%, transparent);
      padding: 7px 9px;
      margin-bottom: 10px;
      color: var(--vscode-descriptionForeground);
      font-size: 11px;
      line-height: 1.35;
      display: grid;
      grid-template-columns: auto 1fr;
      gap: 7px;
      align-items: start;
    }
    button {
      border: 1px solid var(--vscode-button-border, transparent);
      border-radius: 7px;
      padding: 5px 7px;
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
      cursor: pointer;
      font: inherit;
      min-height: 27px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
    }
    button:hover { background: var(--vscode-button-secondaryHoverBackground); }
    .primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
    .primary:hover { background: var(--vscode-button-hoverBackground); }
    .accounts { display: flex; flex-direction: column; gap: 7px; }
    .account {
      border: 1px solid var(--vscode-sideBarSectionHeader-border, var(--vscode-widget-border));
      border-radius: var(--radius);
      background: var(--vscode-editorWidget-background);
      padding: 9px 10px;
    }
    .account.active { border-color: var(--vscode-focusBorder); }
    .account-main { display: grid; grid-template-columns: 1fr auto; gap: 6px; align-items: start; }
    .name-line { display: flex; align-items: center; gap: 5px; min-width: 0; font-weight: 600; }
    .dot { width: 8px; height: 8px; border-radius: 50%; flex: 0 0 auto; background: var(--vscode-descriptionForeground); }
    .active .dot { background: var(--vscode-testing-iconPassed, #89d185); box-shadow: 0 0 0 3px color-mix(in srgb, var(--vscode-testing-iconPassed, #89d185) 16%, transparent); }
    .account-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .badge { color: var(--vscode-descriptionForeground); font-size: 10px; border: 1px solid var(--vscode-widget-border); border-radius: 999px; padding: 1px 6px; white-space: nowrap; }
    .meta { margin-top: 4px; color: var(--vscode-descriptionForeground); font-size: 11px; line-height: 1.35; word-break: break-word; }
    .security-line { margin-top: 3px; color: var(--vscode-testing-iconPassed, #89d185); font-size: 11px; line-height: 1.35; display: flex; gap: 5px; align-items: center; }
    .security-line.warn { color: var(--vscode-testing-iconQueued, #cca700); }
    .security-line.missing { color: var(--vscode-testing-iconFailed, #f14c4c); }
    .actions { display: flex; gap: 4px; align-items: flex-start; flex-wrap: wrap; justify-content: flex-end; }
    .icon-button { min-width: 28px; width: 28px; height: 26px; padding: 0; }
    .use { color: var(--vscode-testing-iconPassed, #89d185); }
    .delete { color: var(--vscode-testing-iconFailed, #f14c4c); }
    .empty { border: 1px dashed var(--vscode-widget-border); border-radius: var(--radius); padding: 14px; color: var(--vscode-descriptionForeground); text-align: center; line-height: 1.45; }
    .empty-icon { margin-bottom: 6px; }
    .empty-title { color: var(--vscode-foreground); font-weight: 600; margin-bottom: 4px; }
    .footer { display: flex; flex-direction: column; gap: 5px; margin-top: 12px; padding-top: 9px; border-top: 1px solid var(--vscode-widget-border); }
    .footer button { width: 100%; justify-content: flex-start; font-size: 11px; }
    .path { color: var(--vscode-descriptionForeground); font-size: 10px; line-height: 1.35; word-break: break-all; margin-top: 5px; }
    .disclaimer { color: var(--vscode-descriptionForeground); font-size: 10px; line-height: 1.35; margin-top: 8px; padding-top: 6px; border-top: 1px solid var(--vscode-widget-border); opacity: 0.8; }
    .icon { width: 14px; height: 14px; display: inline-block; flex: 0 0 auto; }
    .icon svg { width: 100%; height: 100%; display: block; stroke: currentColor; fill: none; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
  </style>
</head>
<body>
  <div class="header">
    <div class="title">
      <strong>Codex Accounts</strong>
      <span>Atual: ${currentLabel} · ${escapeHtml(activeState)}</span>
    </div>
    <button class="icon-button" data-command="refresh" title="Atualizar lista">${svgIcon('refresh')}</button>
  </div>

  <div class="toolbar">
    <button class="primary" data-command="add">${svgIcon('plus')}Adicionar</button>
    <button data-command="importActive">${svgIcon('download')}Importar</button>
    <button data-command="updateLimits">${svgIcon('chart')}Atualizar limites</button>
    <button data-command="securityCheck">${svgIcon('shield-check')}Verificar segurança</button>
  </div>

  <div class="security-card">
    ${svgIcon('shield')}
    <div>Modo seguro: contas inativas no cofre do VS Code. Só a conta ativa fica em <strong>~/.codex/auth.json</strong>.</div>
  </div>

  <div class="accounts">${accountsHtml}</div>

  <div class="footer">
    <button data-command="clearActiveAuth">${svgIcon('lock')}Remover auth ativo</button>
    <button data-command="openSwitcherFolder">${svgIcon('folder')}Abrir pasta gerenciada</button>
    <button data-command="openCodexFolder">${svgIcon('folder')}Abrir pasta ativa do Codex</button>
    <div class="path">Gerenciada: ${switcherPath}</div>
    <div class="path">Codex ativo: ${codexPath}</div>
    <div class="disclaimer">Use apenas com contas próprias/autorizadas. Esta extensão não remove nem contorna limites do Codex.</div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-command]');
      if (!button) return;
      vscode.postMessage({ command: button.dataset.command, id: button.dataset.id || '' });
    });
  </script>
</body>
</html>`;
  }
}

// ---------------------------------------------------------------------------
// CodexStatusBar
// ---------------------------------------------------------------------------

class CodexStatusBar {
  constructor(service) {
    this.service = service;
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.item.command = 'codexAccountSwitcher.quickSwitch';
    this.item.show();
    this.update();
  }

  async update() {
    const snapshot = await this.service.getSnapshot().catch(() => this.service.lastSnapshot);
    const current = snapshot.current || 'sem conta';
    this.item.text = `$(key) Codex: ${current}`;

    const activeAccount = snapshot.accounts.find((a) => a.isActive);
    const quotaInfo = activeAccount && activeAccount.quotaLine !== 'limite desconhecido'
      ? `\n${activeAccount.quotaLine}`
      : '';

    this.item.tooltip = snapshot.current
      ? `Conta ativa: ${snapshot.current}${quotaInfo}\nClique para trocar conta`
      : 'Nenhuma conta ativa. Clique para adicionar ou importar.';
  }

  dispose() {
    this.item.dispose();
  }
}

// ---------------------------------------------------------------------------
// Rendering helpers
// ---------------------------------------------------------------------------

function renderAccount(account) {
  const activeClass = account.isActive ? ' active' : '';
  const activeBadge = account.isActive ? '<span class="badge">ativa</span>' : '<span class="badge">inativa</span>';
  const name = escapeHtml(account.name);
  const id = escapeAttribute(account.id);
  const quota = escapeHtml(account.authExists ? account.quotaLine : 'Sem login salvo.');
  const pathLine = escapeHtml(account.dir);
  const securityClass = account.authState === 'secret' ? '' : account.authState === 'file' ? ' warn' : ' missing';
  const securityIcon = account.authState === 'secret' ? 'shield-check' : 'alert';
  const securityLine = escapeHtml(account.securityLine);

  return `<section class="account${activeClass}">
    <div class="account-main">
      <div>
        <div class="name-line">
          <span class="dot"></span>
          <span class="account-name" title="${name}">${name}</span>
          ${activeBadge}
        </div>
        <div class="meta">${quota}</div>
        <div class="security-line${securityClass}">${svgIcon(securityIcon)}${securityLine}</div>
      </div>
      <div class="actions">
        <button class="icon-button use" data-command="use" data-id="${id}" title="Usar esta conta">${svgIcon('check')}</button>
        <button class="icon-button" data-command="updateLimit" data-id="${id}" title="Atualizar limite">${svgIcon('chart')}</button>
        <button class="icon-button" data-command="verify" data-id="${id}" title="Verificar login">${svgIcon('login')}</button>
        <button class="icon-button delete" data-command="delete" data-id="${id}" title="Apagar conta">${svgIcon('trash')}</button>
      </div>
    </div>
    <div class="path">${pathLine}</div>
  </section>`;
}

function formatSecurityLine(authState, isActive) {
  if (authState === 'secret') {
    return isActive ? 'protegida no cofre · ativa em ~/.codex/auth.json' : 'protegida no cofre do VS Code';
  }
  if (authState === 'file') {
    return 'auth local detectado · clique em verificar para proteger';
  }
  return 'sem login salvo';
}

function formatQuota(quota) {
  if (!quota || typeof quota !== 'object') return 'limite desconhecido';

  const resetAt = quota.resetAt ? new Date(quota.resetAt) : null;
  const resetIsValid = resetAt && !Number.isNaN(resetAt.getTime());
  const now = Date.now();

  if (resetIsValid && resetAt.getTime() <= now) {
    return '100% estimado · resetado';
  }

  const parts = [];
  if (typeof quota.remainingPercent === 'number') {
    const percent = Math.max(0, Math.min(100, Math.round(quota.remainingPercent)));
    parts.push(percent === 0 ? 'limite esgotado' : `${percent}% restante`);
  }

  if (resetIsValid) parts.push(`reset ${formatTime(resetAt)}`);
  if (quota.isEstimated) parts.push('estimado');

  if (!parts.length && quota.lastSeenAt) {
    const lastSeen = new Date(quota.lastSeenAt);
    if (!Number.isNaN(lastSeen.getTime())) {
      parts.push(`última leitura: ${formatRelative(lastSeen)}`);
    }
  }

  return parts.length ? parts.join(' · ') : 'limite desconhecido';
}

function svgIcon(name) {
  const icons = {
    plus: '<path d="M12 5v14M5 12h14"/>',
    download: '<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/>',
    refresh: '<path d="M20 6v6h-6"/><path d="M4 18v-6h6"/><path d="M19 12a7 7 0 0 0-12-5l-3 3"/><path d="M5 12a7 7 0 0 0 12 5l3-3"/>',
    check: '<path d="m5 13 4 4L19 7"/>',
    trash: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 15H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/>',
    shield: '<path d="M12 3 5 6v6c0 5 3.5 8 7 9 3.5-1 7-4 7-9V6l-7-3Z"/>',
    'shield-check': '<path d="M12 3 5 6v6c0 5 3.5 8 7 9 3.5-1 7-4 7-9V6l-7-3Z"/><path d="m9 12 2 2 4-5"/>',
    alert: '<path d="M12 9v4"/><path d="M12 17h.01"/><path d="M10.3 3.9 2.6 18a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/>',
    login: '<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><path d="m10 17 5-5-5-5"/><path d="M15 12H3"/>',
    lock: '<path d="M7 11V7a5 5 0 0 1 10 0v4"/><rect x="5" y="11" width="14" height="10" rx="2"/>',
    folder: '<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/>',
    chart: '<path d="M3 3v18h18"/><path d="M7 16v-5"/><path d="M11 16V8"/><path d="M15 16v-3"/><path d="M19 16V5"/>'
  };

  return `<span class="icon" aria-hidden="true"><svg viewBox="0 0 24 24">${icons[name] || icons.shield}</svg></span>`;
}

// ---------------------------------------------------------------------------
// codex app-server JSON-RPC client
// ---------------------------------------------------------------------------

function runAppServer(codexCommand, codexHome, version) {
  return new Promise((resolve, reject) => {
    let proc;
    try {
      proc = spawn(codexCommand, ['app-server'], {
        env: { ...process.env, CODEX_HOME: codexHome },
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (err) {
      reject(new Error('Codex CLI não encontrado no PATH. Instale o Codex CLI e tente novamente.'));
      return;
    }

    const rl = readline.createInterface({ input: proc.stdout });
    let settled = false;

    const done = (result, err) => {
      if (settled) return;
      settled = true;
      try { proc.kill(); } catch (_) {}
      if (err) reject(err);
      else resolve(result);
    };

    proc.on('error', (err) => {
      if (err.code === 'ENOENT') {
        done(null, new Error('Codex CLI não encontrado no PATH. Instale o Codex CLI e tente novamente.'));
      } else {
        done(null, err);
      }
    });

    rl.on('line', (line) => {
      try {
        const msg = JSON.parse(line.trim());
        if (msg.id === 1 && msg.result !== undefined) {
          proc.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n');
          proc.stdin.write(JSON.stringify({ method: 'account/rateLimits/read', id: 2 }) + '\n');
        } else if (msg.id === 2) {
          done(msg.result || {}, null);
        }
      } catch (_) {}
    });

    proc.on('close', (code) => {
      if (!settled) {
        done(null, new Error(`codex app-server encerrou sem resposta (código ${code}). Verifique se o Codex CLI está atualizado.`));
      }
    });

    try {
      proc.stdin.write(JSON.stringify({
        method: 'initialize',
        id: 1,
        params: {
          clientInfo: { name: 'vscode-codex-switch', title: 'Codex Account Switcher', version }
        }
      }) + '\n');
    } catch (_) {
      done(null, new Error('Falha ao enviar mensagem para codex app-server.'));
    }

    setTimeout(() => done(null, new Error('Timeout: codex app-server não respondeu em 15 segundos.')), 15000);
  });
}

function parseRateLimits(result) {
  if (!result || typeof result !== 'object') return null;

  let bucket = null;
  let rawLimitId = null;

  if (result.rateLimitsByLimitId && typeof result.rateLimitsByLimitId === 'object') {
    if (result.rateLimitsByLimitId['codex']) {
      bucket = result.rateLimitsByLimitId['codex'];
      rawLimitId = 'codex';
    } else {
      const keys = Object.keys(result.rateLimitsByLimitId);
      if (keys.length > 0) {
        rawLimitId = keys[0];
        bucket = result.rateLimitsByLimitId[rawLimitId];
      }
    }
  }

  if (!bucket && Array.isArray(result.rateLimits) && result.rateLimits.length > 0) {
    bucket = result.rateLimits[0];
    rawLimitId = bucket?.limitId || null;
  }

  if (!bucket) return null;

  const primary = bucket.primary || bucket;
  const usedPercent = typeof primary.usedPercent === 'number' ? primary.usedPercent : null;
  const remainingPercent = usedPercent !== null ? Math.max(0, Math.min(100, 100 - usedPercent)) : null;
  const resetsAtSecs = primary.resetsAt || null;
  const resetAt = resetsAtSecs ? resetsAtSecs * 1000 : null;

  return {
    remainingPercent,
    usedPercent,
    resetAt,
    windowDurationMins: primary.windowDurationMins || null,
    lastSeenAt: new Date().toISOString(),
    source: 'codex-app-server',
    isEstimated: false,
    rateLimitReachedType: result.rateLimitReachedType || bucket.rateLimitReachedType || primary.rateLimitReachedType || null,
    rawLimitId,
    planType: result.planType || null
  };
}

// ---------------------------------------------------------------------------
// Utility functions
// ---------------------------------------------------------------------------

function formatTime(date) {
  return new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' }).format(date);
}

function formatRelative(date) {
  const diffMs = Date.now() - date.getTime();
  const minutes = Math.max(0, Math.round(diffMs / 60000));
  if (minutes < 1) return 'agora';
  if (minutes === 1) return 'há 1 min';
  if (minutes < 60) return `há ${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours === 1 ? 'há 1 h' : `há ${hours} h`;
}

function expandHome(value) {
  if (!value) return value;
  if (value === '~') return os.homedir();
  if (value.startsWith(`~${path.sep}`)) return path.join(os.homedir(), value.slice(2));
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2));
  return value;
}

function validateAuthJson(rawAuthJson) {
  const raw = String(rawAuthJson || '').trim();
  if (!raw) throw new Error('auth.json vazio.');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('auth.json inválido.');
  }
  return `${JSON.stringify(parsed, null, 2)}\n`;
}

async function exists(filePath) {
  try {
    await fsp.access(filePath, fs.constants.F_OK);
    return true;
  } catch (_) {
    return false;
  }
}

async function ensureDirectory(dirPath, mode) {
  await fsp.mkdir(dirPath, { recursive: true, mode });
  await chmodSafe(dirPath, mode);
}

async function chmodSafe(filePath, mode) {
  try {
    if (process.platform !== 'win32') await fsp.chmod(filePath, mode);
  } catch (_) {}
}

async function writeTextSecure(filePath, text, mode) {
  await ensureDirectory(path.dirname(filePath), 0o700);
  await fsp.writeFile(filePath, text, { mode });
  await chmodSafe(filePath, mode);
}

async function secureRemoveFile(filePath) {
  try {
    await fsp.rm(filePath, { force: true });
  } catch (_) {}
}

async function readJson(filePath) {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

async function writeJson(filePath, value, mode) {
  await writeTextSecure(filePath, `${JSON.stringify(value, null, 2)}\n`, mode);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeAttribute(value) {
  return escapeHtml(value).replace(/`/g, '&#96;');
}

function getNonce() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let text = '';
  for (let i = 0; i < 32; i += 1) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}

module.exports = { activate, deactivate };

/**
 * Pi Driver — Pi CLI 生命周期管理
 *
 * 职责：
 *  1. 自动检测本地 Pi CLI 安装（PATH / npm global / 常见路径）
 *  2. 获取本地版本 & 远程最新版本
 *  3. 安装 / 更新 / 卸载 Pi CLI（via npm）
 *  4. 读取 Pi Agent 配置（~/.pi/agent/）
 */

import { spawn, spawnSync, execSync, execFileSync, type ChildProcess } from 'child_process';
import { existsSync, readFileSync, readdirSync, renameSync, rmSync } from 'fs';
import { join } from 'path';
import { homedir, platform } from 'os';
import { EventEmitter } from 'events';
import log from 'electron-log/main';
import { MANAGED_RUNTIME_ROOT } from './services/pi-session/managed-runtime';

// ── 类型 ────────────────────────────────────────────────────────

export interface PiStatus {
  /** 是否已安装 */
  installed: boolean;
  /** 本地版本号 */
  localVersion: string | null;
  /** npm 远程最新版本 */
  latestVersion: string | null;
  /** 是否可更新 */
  updateAvailable: boolean;
  /** pi 可执行文件路径 */
  executablePath: string | null;
  /** 安装方式：'npm-global' | 'path' | 'unknown' */
  installMethod: string;
  /** ~/.pi/agent/ 配置是否存在 */
  configExists: boolean;
  /** 默认 provider */
  defaultProvider: string | null;
  /** 默认 model */
  defaultModel: string | null;
  /** Pi Desktop 托管 runtime 路径 */
  managedRuntimePath?: string | null;
  /** 当前实际 runtime 来源 */
  runtimeSource?: 'managed' | 'global' | 'none';
  /** runtime channel */
  runtimeChannel?: 'stable' | 'latest';
  /** 最近检测时间 */
  lastCheckedAt?: number;
}

export interface PiInstallProgress {
  stage: 'downloading' | 'installing' | 'verifying' | 'done' | 'error';
  message: string;
  percent?: number;
}

import type { PiAgentConfig } from './types';
export type { PiAgentModel, PiAgentConfig } from './types';

// ── 常量 ────────────────────────────────────────────────────────

const PI_NPM_PACKAGE = '@earendil-works/pi-coding-agent';
const PI_AGENT_DIR = join(homedir(), '.pi', 'agent');
const MANAGED_RUNTIME_BACKUP = `${MANAGED_RUNTIME_ROOT}.previous`;

// Windows 上 npm global bin 的常见位置
const COMMON_PATHS = platform() === 'win32'
  ? [
      join(homedir(), 'AppData', 'Roaming', 'npm'),
      join(homedir(), 'AppData', 'Local', 'npm'),
      'C:\\Program Files\\nodejs',
    ]
  : [
      '/usr/local/bin',
      '/usr/bin',
      join(homedir(), '.npm-global', 'bin'),
      join(homedir(), '.local', 'bin'),
    ];

// ── 主类 ────────────────────────────────────────────────────────

export class PiDriver extends EventEmitter {
  private _cachedStatus: PiStatus | null = null;
  private npmProcess: ChildProcess | null = null;
  // 瞬态子进程 (getLatestVersion/uninstall 等): 跟踪以便 destroy 时统一回收, 避免孤儿
  private transientChildren = new Set<ChildProcess>();
  /** 远程版本查询 in-flight 去重 */
  private remoteVersionInFlight: Promise<string | null> | null = null;
  private lastRemoteCheckAt = 0;
  private static readonly REMOTE_CHECK_MIN_INTERVAL_MS = 5 * 60_000;
  private static readonly LOCAL_CACHE_TTL_MS = 30_000;

  /** 获取上次检测的缓存状态 */
  get cachedStatus(): PiStatus | null {
    return this._cachedStatus;
  }

  constructor() {
    super();
  }

  // ── 检测 Pi CLI ──────────────────────────────────────────────

  /**
   * 两段式检测：
   * 1. 立即完成本地 detectSync 并返回
   * 2. 后台查 npm 最新版本，合并后更新 cache（调用方可再读 cachedStatus）
   */
  async detect(): Promise<PiStatus> {
    const local = this.detectSync();
    try {
      const latestVersion = await this.getLatestVersionCached();
      if (latestVersion) {
        const merged: PiStatus = {
          ...local,
          latestVersion,
          updateAvailable: Boolean(
            local.localVersion
            && this.compareVersions(local.localVersion, latestVersion) < 0,
          ),
          lastCheckedAt: Date.now(),
        };
        this._cachedStatus = merged;
        return merged;
      }
    } catch (err) {
      log.warn('[PiDriver] Failed to fetch latest version:', err);
    }
    // 保留上次远程版本信息，避免 UI 闪烁
    if (this._cachedStatus?.latestVersion && !local.latestVersion) {
      const merged: PiStatus = {
        ...local,
        latestVersion: this._cachedStatus.latestVersion,
        updateAvailable: Boolean(
          local.localVersion
          && this._cachedStatus.latestVersion
          && this.compareVersions(local.localVersion, this._cachedStatus.latestVersion) < 0,
        ),
      };
      this._cachedStatus = merged;
      return merged;
    }
    return local;
  }

  /**
   * 快速检测（仅本地，不查远程版本）
   * 若缓存未过期则直接返回，避免重复 spawn/where
   */
  detectSync(options?: { force?: boolean }): PiStatus {
    const force = options?.force === true;
    if (
      !force
      && this._cachedStatus
      && typeof this._cachedStatus.lastCheckedAt === 'number'
      && Date.now() - this._cachedStatus.lastCheckedAt < PiDriver.LOCAL_CACHE_TTL_MS
    ) {
      return this._cachedStatus;
    }

    const previousLatest = this._cachedStatus?.latestVersion ?? null;
    const previousUpdate = this._cachedStatus?.updateAvailable ?? false;

    const result: PiStatus = {
      installed: false,
      localVersion: null,
      // 保留上次远程字段，避免本地刷新时 UI 丢失 update badge
      latestVersion: previousLatest,
      updateAvailable: previousUpdate,
      executablePath: null,
      installMethod: 'unknown',
      configExists: existsSync(PI_AGENT_DIR),
      defaultProvider: null,
      defaultModel: null,
      managedRuntimePath: MANAGED_RUNTIME_ROOT,
      runtimeSource: 'none',
      runtimeChannel: 'stable',
      lastCheckedAt: Date.now(),
    };

    const config = this.loadConfig();
    if (config) {
      result.defaultProvider = config.defaultProvider;
      result.defaultModel = config.defaultModel;
    }

    const detection = this.findPiExecutable();
    if (detection) {
      result.installed = true;
      result.executablePath = detection.path;
      result.installMethod = detection.method;
      result.runtimeSource = detection.method === 'managed' ? 'managed' : 'global';
      result.localVersion = this.getLocalVersion(detection.path);
      if (result.localVersion && result.latestVersion) {
        result.updateAvailable = this.compareVersions(result.localVersion, result.latestVersion) < 0;
      }
    }

    this._cachedStatus = result;
    return result;
  }

  /** 带 TTL / in-flight 去重的远程版本查询 */
  private async getLatestVersionCached(): Promise<string | null> {
    const now = Date.now();
    if (
      this._cachedStatus?.latestVersion
      && now - this.lastRemoteCheckAt < PiDriver.REMOTE_CHECK_MIN_INTERVAL_MS
    ) {
      return this._cachedStatus.latestVersion;
    }
    if (this.remoteVersionInFlight) {
      return this.remoteVersionInFlight;
    }
    this.remoteVersionInFlight = this.getLatestVersion()
      .then((version) => {
        this.lastRemoteCheckAt = Date.now();
        return version;
      })
      .finally(() => {
        this.remoteVersionInFlight = null;
      });
    return this.remoteVersionInFlight;
  }

  // ── 安装 / 更新 / 卸载 ──────────────────────────────────────

  /**
   * 安装 Pi CLI（npm install -g）
   */
  install(): Promise<void> {
    return this.npmCommand('install', 'installing', { managed: true });
  }

  /**
   * 更新 Pi CLI（npm update -g）
   */
  update(): Promise<void> {
    return this.npmCommand('update', 'updating', { managed: true, rollback: true });
  }

  /**
   * 卸载 Pi CLI（npm uninstall -g）
   */
  uninstall(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.emitProgress('downloading', '正在卸载 Pi CLI...');

      const npm = this.getNpmCommand();
      const args = ['uninstall', '--prefix', MANAGED_RUNTIME_ROOT, PI_NPM_PACKAGE];
      const child = spawn(npm, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: platform() === 'win32',
      });

      let stderr = '';
      this.transientChildren.add(child);
      child.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });

      child.on('close', (code) => {
        this.transientChildren.delete(child);
        if (code === 0) {
          this._cachedStatus = null;
          this.emitProgress('done', 'Pi CLI 已卸载');
          try {
            rmSync(MANAGED_RUNTIME_ROOT, { recursive: true, force: true });
          } catch {
            // ignore cleanup errors; status detection will report any residue
          }
          resolve();
        } else {
          const msg = `卸载失败 (exit ${code}): ${stderr.trim()}`;
          this.emitProgress('error', msg);
          reject(new Error(msg));
        }
      });

      child.on('error', (err) => {
        this.transientChildren.delete(child);
        this.emitProgress('error', `卸载出错: ${err.message}`);
        reject(err);
      });
    });
  }

  /**
   * 同步托管 runtime 的 pi 版本到全局 npm（供终端 `pi` 命令使用）
   *
   * 读托管 runtime 的 package.json 拿确切版本号，装同版本到全局，
   * 保证终端 pi 版本与桌面端实际运行版本一致。
   */
  syncToGlobal(): Promise<void> {
    return new Promise((resolve, reject) => {
      const managedPkg = join(MANAGED_RUNTIME_ROOT, 'node_modules', PI_NPM_PACKAGE, 'package.json');
      if (!existsSync(managedPkg)) {
        const msg = '托管 Pi Runtime 不存在，无法同步。请先在设置中安装 Pi。';
        this.emitProgress('error', msg);
        reject(new Error(msg));
        return;
      }

      let version: string;
      try {
        const pkg = JSON.parse(readFileSync(managedPkg, 'utf-8')) as { version?: string };
        if (!pkg.version) {
          throw new Error('package.json 缺少 version 字段');
        }
        version = pkg.version;
      } catch (err) {
        const msg = `读取托管 Pi Runtime 版本失败: ${err instanceof Error ? err.message : String(err)}`;
        this.emitProgress('error', msg);
        reject(new Error(msg));
        return;
      }

      this.emitProgress('downloading', `正在同步 Pi v${version} 到全局 npm...`);
      const npm = this.getNpmCommand();
      const args = ['install', '-g', `${PI_NPM_PACKAGE}@${version}`];
      const child = spawn(npm, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: platform() === 'win32',
      });

      let stderr = '';
      this.transientChildren.add(child);
      child.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });
      child.stdout?.on('data', (d: Buffer) => {
        const line = d.toString().trim();
        if (line.includes('added') || line.includes('changed')) {
          this.emitProgress('installing', line);
        }
      });

      child.on('close', (code) => {
        this.transientChildren.delete(child);
        if (code === 0) {
          this.emitProgress('done', `Pi v${version} 已同步到全局 npm`);
          resolve();
        } else {
          const msg = `同步失败 (exit ${code}): ${stderr.trim()}`;
          this.emitProgress('error', msg);
          reject(new Error(msg));
        }
      });

      child.on('error', (err) => {
        this.transientChildren.delete(child);
        this.emitProgress('error', `同步出错: ${err.message}`);
        reject(err);
      });
    });
  }

  // ── 配置读取 ─────────────────────────────────────────────────

  /**
   * 读取 ~/.pi/agent/ 下的 Pi Agent 配置
   */
  loadConfig(): PiAgentConfig | null {
    try {
      if (!existsSync(PI_AGENT_DIR)) return null;

      // 扫描 providers 目录
      const providersDir = join(PI_AGENT_DIR, 'providers');
      const providers: PiAgentConfig['providers'] = [];

      if (existsSync(providersDir)) {
        const files = readdirSync(providersDir).filter(f => f.endsWith('.json'));
        for (const file of files) {
          try {
            const content = readFileSync(join(providersDir, file), 'utf-8');
            const provider = JSON.parse(content);
            providers.push(provider);
          } catch {
            // skip malformed provider files
          }
        }
      }

      // 读取 settings
      const settingsPath = join(PI_AGENT_DIR, 'settings.json');
      let defaultProvider = '';
      let defaultModel = '';

      if (existsSync(settingsPath)) {
        try {
          const settings = JSON.parse(readFileSync(settingsPath, 'utf-8'));
          defaultProvider = settings.defaultProvider || settings.provider || '';
          defaultModel = settings.defaultModel || settings.model || '';
        } catch {
          // fallback
        }
      }

      // 如果没有 settings，从第一个 provider 推断
      if (!defaultProvider && providers.length > 0) {
        defaultProvider = providers[0].id || providers[0].name || '';
        const firstModel = providers[0].models?.[0];
        if (firstModel) defaultModel = firstModel.id || '';
      }

      return { defaultProvider, defaultModel, providers };
    } catch (err) {
      log.warn('[PiDriver] Failed to load config:', err);
      return null;
    }
  }

  // ── 内部方法 ─────────────────────────────────────────────────

  /**
   * 在 PATH 和常见路径中查找 pi 可执行文件
   * v1.0.x fix: `where pi` 在 PowerShell alias / 多输出场景会拿到非可执行文件,需逐项验证
   *              且 Windows 走 `npm config get prefix` 拿真实 global bin
   */
  getRuntimeCommand(): string | null {
    return this.findPiExecutable()?.path ?? null;
  }

  private findPiExecutable(): { path: string; method: string } | null {
    const isWin = platform() === 'win32';
    const piCmd = isWin ? 'pi.cmd' : 'pi';

    // 0. Pi Desktop 托管 runtime 优先
    const managed = join(MANAGED_RUNTIME_ROOT, 'node_modules', '.bin', piCmd);
    if (existsSync(managed)) {
      return { path: managed, method: 'managed' };
    }

    // v1.1 fix: 确保 PATH 包含 npm global bin 目录
    // Electron 桌面快捷方式启动时 PATH 可能不完整
    this.ensureNpmBinInPath();

    // 1. 用 which/where 检查 PATH,逐行验证是真实文件
    try {
      const cmd = isWin ? 'where pi' : 'which pi';
      const result = execSync(cmd, { encoding: 'utf-8', timeout: 5000, stdio: ['pipe', 'pipe', 'ignore'] }).trim();
      for (const line of result.split(/\r?\n/)) {
        const candidate = line.trim();
        if (!candidate) continue;
        // Windows 上 .cmd/.bat/.exe/.ps1 都算可执行,Unix 只要文件存在
        if (isWin) {
          if (/\.(cmd|bat|exe|ps1)$/i.test(candidate) && existsSync(candidate)) {
            return { path: candidate, method: 'path' };
          }
        } else if (existsSync(candidate)) {
          return { path: candidate, method: 'path' };
        }
      }
    } catch {
      // not in PATH, continue
    }

    // 2. 用 npm config get prefix 拿真实 npm global bin 目录
    try {
      const npm = isWin ? 'npm.cmd' : 'npm';
      // 使用 execFileSync 避免 shell 注入
      const prefix = execFileSync(npm, ['config', 'get', 'prefix'], {
        encoding: 'utf-8',
        timeout: 5000,
        stdio: ['pipe', 'pipe', 'ignore'],
      }).trim();
      if (prefix) {
        const piCmd = isWin ? 'pi.cmd' : 'pi';
        const candidate = join(prefix, piCmd);
        if (existsSync(candidate)) {
          return { path: candidate, method: 'npm-global' };
        }
      }
    } catch {
      // npm not found, continue
    }

    // 3. 兜底: 检查常见安装路径
    for (const dir of COMMON_PATHS) {
      const candidate = join(dir, piCmd);
      if (existsSync(candidate)) {
        return { path: candidate, method: 'npm-global' };
      }
    }

    // 4. 检查 node_modules/.bin（局部安装）
    const localBin = join(homedir(), 'node_modules', '.bin', piCmd);
    if (existsSync(localBin)) {
      return { path: localBin, method: 'npm-global' };
    }

    return null;
  }

  /**
   * v1.1 fix: 确保 PATH 包含 npm global bin 目录
   * Electron 桌面快捷方式启动时 PATH 可能不完整
   */
  private ensureNpmBinInPath(): void {
    const isWin = platform() === 'win32';
    try {
      const npm = isWin ? 'npm.cmd' : 'npm';
      const prefix = execFileSync(npm, ['config', 'get', 'prefix'], {
        encoding: 'utf-8',
        timeout: 3000,
        stdio: ['pipe', 'pipe', 'ignore'],
      }).trim();
      if (!prefix) return;

      const currentPath = process.env.PATH || process.env.Path || '';
      const separator = isWin ? ';' : ':';
      const paths = currentPath.split(separator);

      // 需要检查的路径列表
      const pathsToCheck = isWin
        ? [prefix, join(prefix, 'node_modules', '.bin')]
        : [join(prefix, 'bin'), join(prefix, 'node_modules', '.bin')];

      let modified = false;
      for (const binPath of pathsToCheck) {
        if (!paths.includes(binPath) && existsSync(binPath)) {
          process.env.PATH = `${binPath}${separator}${currentPath}`;
          modified = true;
        }
      }

      if (modified) {
        log.info('[PiDriver] Added npm bin directories to PATH for detection');
      }
    } catch {
      // npm not available, skip
    }
  }

  /**
   * 获取本地 pi 版本
   * v1.0.x fix: Windows 上 .cmd 文件不能直接 execSync,必须走 cmd.exe /c 包装
   *              也加 spawnSync + shell: true 作为兜底
   */
  private getLocalVersion(piPath: string): string | null {
    const isWin = platform() === 'win32';
    const parseVersion = (output: string): string | null => {
      const match = output.match(/v?(\d+\.\d+\.\d+)/);
      return match ? match[1] : output.trim() || null;
    };

    // v1.0.x fix: 关键 — pi CLI 把 --version 输出打到 stderr(不是 stdout),
    //              且 Windows .cmd 文件必须通过 cmd.exe / spawnSync+shell 才能执行.
    //              三个方案都同步收 stdout+stderr,任一成功就返回.

    // 1. Windows: spawnSync + shell, 合并 stdout + stderr
    if (isWin) {
      try {
        const r = spawnSync(piPath, ['--version'], {
          encoding: 'utf-8',
          timeout: 10000,
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: process.env.ComSpec || 'cmd.exe',
        });
        if (r.status === 0) {
          const merged = `${r.stdout || ''}${r.stderr || ''}`;
          const v = parseVersion(merged);
          if (v) return v;
        }
      } catch {
        // 失败继续尝试
      }
      // 兜底: execFileSync cmd.exe /c
      try {
        const r: string = execFileSync('cmd.exe', ['/c', piPath, '--version'], {
          encoding: 'utf-8',
          timeout: 10000,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const v = parseVersion(r);
        if (v) return v;
      } catch (e: unknown) {
        // 同步拿 stderr(e.stderr 在 execFileSync 抛出时是 Buffer)
        const stderr = (e as { stderr?: Buffer | string }).stderr;
        const stderrStr = stderr ? (typeof stderr === 'string' ? stderr : stderr.toString()) : '';
        const v = parseVersion(stderrStr);
        if (v) return v;
      }
    }

    // 2. Unix / .exe: 直接 execSync, 同时通过 stdio 收 stderr 失败时拿
    try {
      const r = spawnSync(piPath, ['--version'], {
        encoding: 'utf-8',
        timeout: 10000,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      if (r.status === 0) {
        const merged = `${r.stdout || ''}${r.stderr || ''}`;
        const v = parseVersion(merged);
        if (v) return v;
      }
    } catch {
      // continue
    }

    // 3. 最后兜底: 使用 execFileSync 避免 shell 注入
    try {
      const r: string = execFileSync(piPath, ['--version'], {
        encoding: 'utf-8',
        timeout: 10000,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const v = parseVersion(r);
      if (v) return v;
    } catch (e: unknown) {
      const stderr = (e as { stderr?: Buffer | string }).stderr;
      const stderrStr = stderr ? (typeof stderr === 'string' ? stderr : stderr.toString()) : '';
      const v = parseVersion(stderrStr);
      if (v) return v;
    }
    return null;
  }

  /**
   * 从 npm registry 获取最新版本
   */
  private async getLatestVersion(): Promise<string | null> {
    return new Promise((resolve, reject) => {
      const npm = this.getNpmCommand();
      const child = spawn(npm, ['show', PI_NPM_PACKAGE, 'version'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: platform() === 'win32',
        // @types/node 的 SpawnOptions 没有 timeout, 用 as 扩 (Node 18+ 支持)
        timeout: 15000,
      } as Parameters<typeof spawn>[2]);

      let stdout = '';
      let stderr = '';
      this.transientChildren.add(child);
      child.stdout?.on('data', (d: Buffer) => { stdout += d.toString(); });
      child.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });

      child.on('close', (code) => {
        this.transientChildren.delete(child);
        if (code === 0) {
          const version = stdout.trim().match(/v?(\d+\.\d+\.\d+)/);
          resolve(version ? version[1] : stdout.trim());
        } else {
          reject(new Error(stderr.trim() || `npm show failed with code ${code}`));
        }
      });

      child.on('error', (err) => {
        this.transientChildren.delete(child);
        reject(err);
      });
    });
  }

  /**
   * 执行 npm install -g 或 npm update -g
   */
  private npmCommand(
    action: 'install' | 'update',
    stageLabel: string,
    opts: { managed?: boolean; rollback?: boolean } = {},
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const npm = this.getNpmCommand();
      const args = opts.managed
        ? ['install', '--prefix', MANAGED_RUNTIME_ROOT, action === 'update' ? `${PI_NPM_PACKAGE}@latest` : PI_NPM_PACKAGE]
        : action === 'install'
          ? ['install', '-g', PI_NPM_PACKAGE]
          : ['update', '-g', PI_NPM_PACKAGE];

      this.emitProgress(stageLabel === 'installing' ? 'downloading' : 'downloading',
        action === 'install' ? '正在安装托管 Pi Runtime...' : '正在更新托管 Pi Runtime...');

      if (opts.rollback && existsSync(MANAGED_RUNTIME_ROOT)) {
        try {
          rmSync(MANAGED_RUNTIME_BACKUP, { recursive: true, force: true });
          renameSync(MANAGED_RUNTIME_ROOT, MANAGED_RUNTIME_BACKUP);
        } catch (err) {
          const msg = `准备 runtime 回滚备份失败: ${err instanceof Error ? err.message : String(err)}`;
          this.emitProgress('error', msg);
          reject(new Error(msg));
          return;
        }
      }

      this.npmProcess = spawn(npm, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: platform() === 'win32',
      });

      let stderr = '';
      let stdout = '';
      this.npmProcess.stdout?.on('data', (d: Buffer) => {
        stdout += d.toString();
        // 解析 npm 进度
        const line = d.toString().trim();
        if (line.includes('added') || line.includes('updated') || line.includes('changed')) {
          this.emitProgress('installing', line);
        }
      });

      this.npmProcess.stderr?.on('data', (d: Buffer) => {
        stderr += d.toString();
        const line = d.toString().trim();
        if (line.includes('progress')) {
          this.emitProgress('installing', line);
        }
      });

      this.npmProcess.on('close', (code) => {
        this.npmProcess = null;
        if (code === 0) {
          this.emitProgress('verifying', '验证安装...');
          // 验证安装成功
          const detection = this.findPiExecutable();
          if (detection) {
            const version = this.getLocalVersion(detection.path);
            this.emitProgress('done', action === 'install'
              ? `托管 Pi Runtime v${version || '?'} 安装成功`
              : `托管 Pi Runtime 已更新至 v${version || '?'}`);
            if (opts.rollback) rmSync(MANAGED_RUNTIME_BACKUP, { recursive: true, force: true });
            this._cachedStatus = null; // 清除缓存
            resolve();
          } else {
            if (opts.rollback && existsSync(MANAGED_RUNTIME_BACKUP)) {
              rmSync(MANAGED_RUNTIME_ROOT, { recursive: true, force: true });
              renameSync(MANAGED_RUNTIME_BACKUP, MANAGED_RUNTIME_ROOT);
            }
            const msg = '安装似乎成功但找不到托管 pi 可执行文件';
            this.emitProgress('error', msg);
            reject(new Error(msg));
          }
        } else {
          if (opts.rollback && existsSync(MANAGED_RUNTIME_BACKUP)) {
            rmSync(MANAGED_RUNTIME_ROOT, { recursive: true, force: true });
            renameSync(MANAGED_RUNTIME_BACKUP, MANAGED_RUNTIME_ROOT);
          }
          const msg = `${action === 'install' ? '安装' : '更新'}失败 (exit ${code}): ${stderr.trim()}`;
          this.emitProgress('error', msg);
          reject(new Error(msg));
        }
      });

      this.npmProcess.on('error', (err) => {
        this.npmProcess = null;
        const msg = `${action === 'install' ? '安装' : '更新'}出错: ${err.message}`;
        this.emitProgress('error', msg);
        reject(err);
      });
    });
  }

  /**
   * 取消正在进行的 npm 操作
   */
  cancelOperation(): void {
    if (this.npmProcess) {
      this.npmProcess.kill();
      this.npmProcess = null;
      this.emitProgress('error', '操作已取消');
    }
  }

  /**
   * 获取 npm 命令路径
   */
  private getNpmCommand(): string {
    // Windows 上优先用 npm.cmd
    if (platform() === 'win32') {
      try {
        execSync('where npm.cmd', { stdio: 'ignore' });
        return 'npm.cmd';
      } catch {
        return 'npm';
      }
    }
    return 'npm';
  }

  /**
   * 版本比较：返回 -1 (a<b), 0 (a==b), 1 (a>b)
   */
  private compareVersions(a: string, b: string): number {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const na = pa[i] || 0;
      const nb = pb[i] || 0;
      if (na < nb) return -1;
      if (na > nb) return 1;
    }
    return 0;
  }

  /**
   * 发送进度事件
   */
  private emitProgress(stage: PiInstallProgress['stage'], message: string, percent?: number): void {
    const progress: PiInstallProgress = { stage, message, percent };
    this.emit('progress', progress);
  }

  /**
   * 销毁，清理资源
   */
  destroy(): void {
    this.cancelOperation();
    // 回收所有在飞的瞬态子进程, 避免快速退出时孤儿化 (npm show / uninstall 等)
    for (const child of this.transientChildren) {
      try {
        child.kill();
      } catch {
        // 进程可能已退出
      }
    }
    this.transientChildren.clear();
    this.removeAllListeners();
  }
}

export default PiDriver;

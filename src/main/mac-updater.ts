// ColaMD CT：macOS 未签名包的应用内更新安装器。
//
// electron-updater 的 MacUpdater 在 macOS 上依赖系统 Squirrel.Mac；无 Developer ID
// 证书签名时，Squirrel.Mac 会在校验签名步骤失败（或被静默吞掉），导致点「重启安装」
// 毫无反应。
//
// 这里接管「已通过 electron-updater SHA-512 校验的更新 zip」：
//   1. 检测当前 .app 是否处于可替换位置（排除 App Translocation / 只读 DMG 挂载卷）；
//   2. 用 ditto -xk 解压并清除 com.apple.quarantine；
//   3. 启动独立后台替换脚本：等待当前进程退出 → 原子备份旧 .app 并换入新 .app（失败回滚）
//      → 清理临时目录 → open -n 重启新版本。若原 .app 位于需要管理员权限的目录（如 pkg
//      安装的 root 归属目录），则通过 macOS 原生管理员授权提示完成替换。

import { execFile, spawn } from 'child_process'
import { accessSync, constants, readdirSync } from 'fs'
import { mkdtemp, rm, writeFile, chmod } from 'fs/promises'
import { tmpdir } from 'os'
import { basename, dirname, join } from 'path'

export class MacUpdateCanceledError extends Error {
  constructor(message = 'User canceled macOS update authorization') {
    super(message)
    this.name = 'MacUpdateCanceledError'
  }
}

function execFileAsync(cmd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) {
        const error = err as Error & { stdout?: string; stderr?: string }
        error.stdout = stdout
        error.stderr = stderr
        reject(error)
        return
      }
      resolve({ stdout, stderr })
    })
  })
}

/** 从 Electron 主可执行文件路径反推所属 `.app` 包路径；不在 `.app` 内返回 null。 */
export function resolveMacAppBundlePath(execPath: string): string | null {
  if (!execPath) return null
  const macosDir = dirname(execPath)
  if (basename(macosDir) !== 'MacOS') return null
  const contentsDir = dirname(macosDir)
  if (basename(contentsDir) !== 'Contents') return null
  const appDir = dirname(contentsDir)
  return basename(appDir).endsWith('.app') ? appDir : null
}

export type MacInstallability =
  | { ok: true; needsAdmin: boolean }
  | { ok: false; reason: 'translocated' | 'read-only' | 'invalid'; detail: string }

/** 检查当前 `.app` 是否允许原地替换以及是否需要提权。 */
export function checkMacAppInstallability(appPath: string | null): MacInstallability {
  if (!appPath || !basename(appPath).endsWith('.app')) {
    return { ok: false, reason: 'invalid', detail: 'Not running inside a macOS .app bundle.' }
  }
  if (appPath.includes('/AppTranslocation/')) {
    return {
      ok: false,
      reason: 'translocated',
      detail: 'Application is running in macOS App Translocation.',
    }
  }
  if (appPath.startsWith('/Volumes/')) {
    return {
      ok: false,
      reason: 'read-only',
      detail: 'Application is running from a mounted volume.',
    }
  }
  try {
    accessSync(dirname(appPath), constants.W_OK)
    accessSync(appPath, constants.W_OK)
    return { ok: true, needsAdmin: false }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (code === 'EROFS') {
      return {
        ok: false,
        reason: 'read-only',
        detail: 'Application resides on a read-only filesystem.',
      }
    }
    return { ok: true, needsAdmin: true }
  }
}

/** 检测当前 `.app` 是否带有正式 Developer ID Application 签名。 */
export async function hasMacDeveloperIdSignature(appPath: string | null): Promise<boolean> {
  if (!appPath) return false
  try {
    const { stdout, stderr } = await execFileAsync('codesign', ['-dv', '--verbose=2', appPath])
    const info = `${stdout}\n${stderr}`
    return /Authority=Developer ID Application:/i.test(info) && !/Signature=adhoc/i.test(info)
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string }
    const info = `${e.stdout ?? ''}\n${e.stderr ?? ''}`
    return /Authority=Developer ID Application:/i.test(info) && !/Signature=adhoc/i.test(info)
  }
}

/** 解压已校验的更新 `.zip`，找到 `.app` 并移除 quarantine 标记。 */
export async function prepareMacZipUpdate(
  zipPath: string,
  currentAppPath: string,
): Promise<{ stagingDir: string; newAppPath: string }> {
  const stagingDir = await mkdtemp(join(tmpdir(), 'colamd-ct-update-'))
  try {
    await execFileAsync('ditto', ['-xk', zipPath, stagingDir])
    const entries = readdirSync(stagingDir, { withFileTypes: true })
    const expectedName = basename(currentAppPath)
    const appEntries = entries.filter((entry) => entry.isDirectory() && entry.name.endsWith('.app'))
    const chosen = appEntries.find((entry) => entry.name === expectedName) ?? appEntries[0]
    if (!chosen) {
      throw new Error('No .app bundle found in downloaded update archive.')
    }
    const newAppPath = join(stagingDir, chosen.name)
    await execFileAsync('xattr', ['-dr', 'com.apple.quarantine', newAppPath]).catch(() => undefined)
    return { stagingDir, newAppPath }
  } catch (err) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
    throw err
  }
}

/**
 * 纯位置参数 POSIX 脚本（不拼接路径字符串，避免空格/引号注入）：
 * $1=PID, $2=OLD_APP, $3=NEW_APP, $4=BACKUP_APP, $5=STAGING_DIR, $6=LOG_FILE
 */
export function buildMacReplaceScript(): string {
  return [
    'PID="$1"',
    'OLD_APP="$2"',
    'NEW_APP="$3"',
    'BACKUP_APP="$4"',
    'STAGING_DIR="$5"',
    'LOG_FILE="$6"',
    'exec >>"$LOG_FILE" 2>&1',
    'echo "[colamd-updater] start pid=$PID old=$OLD_APP new=$NEW_APP"',
    'i=0',
    'while kill -0 "$PID" 2>/dev/null && [ "$i" -lt 150 ]; do',
    '  sleep 0.2',
    '  i=$((i + 1))',
    'done',
    'rm -rf "$BACKUP_APP"',
    'if ! mv "$OLD_APP" "$BACKUP_APP"; then',
    '  echo "[colamd-updater] failed to backup old app"',
    '  exit 1',
    'fi',
    'if ! mv "$NEW_APP" "$OLD_APP"; then',
    '  echo "[colamd-updater] failed to install new app, rolling back"',
    '  mv "$BACKUP_APP" "$OLD_APP" || true',
    '  exit 1',
    'fi',
    'xattr -dr com.apple.quarantine "$OLD_APP" 2>/dev/null || true',
    'rm -rf "$BACKUP_APP" "$STAGING_DIR"',
    'open -n "$OLD_APP"',
    'echo "[colamd-updater] relaunched $OLD_APP"',
  ].join('\n')
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** 启动后台替换与重启进程；若目标目录需提权则弹出系统管理员授权框。 */
export async function launchMacReplaceHelper(opts: {
  pid: number
  appPath: string
  newAppPath: string
  stagingDir: string
  needsAdmin: boolean
}): Promise<void> {
  const backupPath = `${opts.appPath}.colamd-backup-${Date.now()}`
  const logFile = join(tmpdir(), 'colamd-ct-update.log')
  const args = [String(opts.pid), opts.appPath, opts.newAppPath, backupPath, opts.stagingDir, logFile]

  if (!opts.needsAdmin) {
    const child = spawn('/bin/sh', ['-c', buildMacReplaceScript(), 'colamd-updater', ...args], {
      detached: true,
      stdio: 'ignore',
    })
    child.unref()
    return
  }

  const swapScriptPath = join(opts.stagingDir, 'apply-update.sh')
  const launcherPath = join(opts.stagingDir, 'launch-update.sh')
  await writeFile(swapScriptPath, `#!/bin/sh\n${buildMacReplaceScript()}\n`, 'utf8')
  await chmod(swapScriptPath, 0o755)
  const quotedArgs = args.map(shQuote).join(' ')
  await writeFile(
    launcherPath,
    `#!/bin/sh\nnohup /bin/sh ${shQuote(swapScriptPath)} ${quotedArgs} >/dev/null 2>&1 &\n`,
    'utf8',
  )
  await chmod(launcherPath, 0o755)

  const appleScriptCmd = `/bin/sh ${shQuote(launcherPath)}`
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
  try {
    await execFileAsync('osascript', ['-e', `do shell script "${appleScriptCmd}" with administrator privileges`])
  } catch (err) {
    await rm(opts.stagingDir, { recursive: true, force: true }).catch(() => undefined)
    const msg = err instanceof Error ? err.message : String(err)
    if (/User canceled|-128/i.test(msg)) {
      throw new MacUpdateCanceledError(msg)
    }
    throw err
  }
}

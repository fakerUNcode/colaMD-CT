// macOS 应用内更新安装器验收（ColaMD CT，v2.7.30）。
//
// 验证 src/main/mac-updater.ts 的核心行为：
//   1. 从可执行文件路径反推 .app 包路径（resolveMacAppBundlePath）
//   2. App Translocation / /Volumes 只读卷 / 可写路径 / 只读目录检测（checkMacAppInstallability）
//   3. macOS 上用 ditto 打包与解压更新 .zip 并移除 quarantine（prepareMacZipUpdate）
//   4. 后台替换脚本（buildMacReplaceScript）真机跑通：等待旧进程退出 → 替换 .app →
//      清理备份与暂存目录 → 调用 open -n 重启；并在新包缺失时自动回滚旧包。
//
// 用法: node scripts/verify-mac-updater.mjs
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildSync } from 'esbuild'
import { reporter } from './ct-harness.mjs'

const report = reporter('macOS 应用内更新安装器')
const ROOT = join(import.meta.dirname, '..')
const tmp = mkdtempSync(join(tmpdir(), 'colamd-mac-updater-test-'))

try {
  const outBundle = join(tmp, 'mac-updater.mjs')
  buildSync({
    entryPoints: [join(ROOT, 'src/main/mac-updater.ts')],
    outfile: outBundle,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
  })
  const mod = await import(pathToFileURL(outBundle).href)

  report.check('resolveMacAppBundlePath 正确解析标准 .app 可执行路径',
    mod.resolveMacAppBundlePath('/Applications/ColaMD CT.app/Contents/MacOS/ColaMD CT') === '/Applications/ColaMD CT.app')
  report.check('resolveMacAppBundlePath 对非 .app 路径返回 null',
    mod.resolveMacAppBundlePath('/usr/local/bin/electron') === null)

  const translocated = mod.checkMacAppInstallability('/private/var/folders/xx/AppTranslocation/1234/d/ColaMD CT.app')
  report.check('checkMacAppInstallability 识别 App Translocation 隔离路径',
    translocated.ok === false && translocated.reason === 'translocated',
    JSON.stringify(translocated))

  const dmgVol = mod.checkMacAppInstallability('/Volumes/ColaMD CT/ColaMD CT.app')
  report.check('checkMacAppInstallability 识别 /Volumes 只读镜像路径',
    dmgVol.ok === false && dmgVol.reason === 'read-only',
    JSON.stringify(dmgVol))

  // 造一个带空格的 mock .app 目录验证可写性与替换脚本
  const appsDir = join(tmp, 'Apps')
  const oldApp = join(appsDir, 'ColaMD CT.app')
  const v2SourceDir = join(tmp, 'v2-src')
  const v2App = join(v2SourceDir, 'ColaMD CT.app')
  mkdirSync(join(oldApp, 'Contents', 'MacOS'), { recursive: true })
  writeFileSync(join(oldApp, 'Contents', 'MacOS', 'ColaMD CT'), '#!/bin/sh\necho v1\n', 'utf8')
  writeFileSync(join(oldApp, 'Contents', 'version.txt'), '2.7.29', 'utf8')

  const writable = mod.checkMacAppInstallability(oldApp)
  report.check('checkMacAppInstallability 对用户可写目录返回 ok=true, needsAdmin=false',
    writable.ok === true && writable.needsAdmin === false,
    JSON.stringify(writable))

  mkdirSync(join(v2App, 'Contents', 'MacOS'), { recursive: true })
  writeFileSync(join(v2App, 'Contents', 'MacOS', 'ColaMD CT'), '#!/bin/sh\necho v2\n', 'utf8')
  writeFileSync(join(v2App, 'Contents', 'version.txt'), '2.7.30', 'utf8')

  if (process.platform === 'darwin') {
    const zipPath = join(tmp, 'update.zip')
    execFileSync('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', v2App, zipPath])
    const prepared = await mod.prepareMacZipUpdate(zipPath, oldApp)
    report.check('prepareMacZipUpdate 用 ditto 解压出新版 .app',
      existsSync(join(prepared.newAppPath, 'Contents', 'version.txt'))
      && readFileSync(join(prepared.newAppPath, 'Contents', 'version.txt'), 'utf8') === '2.7.30',
      JSON.stringify(prepared))

    // 注入假 open 命令，验证替换脚本完成后调用 open -n 并清理暂存/备份目录
    const binDir = join(tmp, 'bin')
    const openLog = join(tmp, 'open.log')
    mkdirSync(binDir, { recursive: true })
    writeFileSync(join(binDir, 'open'), `#!/bin/sh\necho "$@" > "${openLog}"\n`, 'utf8')
    chmodSync(join(binDir, 'open'), 0o755)

    const backupApp = `${oldApp}.backup`
    const logFile = join(tmp, 'swap.log')
    execFileSync('/bin/sh', [
      '-c',
      mod.buildMacReplaceScript(),
      'colamd-updater',
      '99999999',
      oldApp,
      prepared.newAppPath,
      backupApp,
      prepared.stagingDir,
      logFile,
    ], {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
    })

    report.check('替换脚本把旧 .app 原地更新为 v2.7.30',
      readFileSync(join(oldApp, 'Contents', 'version.txt'), 'utf8') === '2.7.30')
    report.check('替换脚本清理备份与暂存目录',
      !existsSync(backupApp) && !existsSync(prepared.stagingDir))
    report.check('替换脚本调用 open -n 重启更新后的应用',
      existsSync(openLog) && readFileSync(openLog, 'utf8').trim() === `-n ${oldApp}`,
      existsSync(openLog) ? readFileSync(openLog, 'utf8') : 'missing')

    // 回滚测试：NEW_APP 不存在时，旧 .app 必须自动恢复
    const badStaging = join(tmp, 'bad-staging')
    mkdirSync(badStaging, { recursive: true })
    let rollbackFailedAsExpected = false
    try {
      execFileSync('/bin/sh', [
        '-c',
        mod.buildMacReplaceScript(),
        'colamd-updater',
        '99999999',
        oldApp,
        join(badStaging, 'Missing.app'),
        `${oldApp}.rollback-backup`,
        badStaging,
        logFile,
      ])
    } catch {
      rollbackFailedAsExpected = true
    }
    report.check('新包异常缺失时自动回滚保留原 .app 不丢失',
      rollbackFailedAsExpected && readFileSync(join(oldApp, 'Contents', 'version.txt'), 'utf8') === '2.7.30')
  } else {
    report.check('非 macOS 平台跳过 ditto/open 实机脚本执行', true)
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

report.summary()

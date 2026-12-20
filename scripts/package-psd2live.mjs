import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

export const PSD2LIVE_CLI_MANIFEST = 'psd2live-cli.json'

export const PSD2LIVE_MANIFEST_SCHEMA = 'psd2live-cli/1'

export const PSD2LIVE_MAIN_CLASS = 'io.github.psd2live.MainKt'

export const PSD2LIVE_JRE_MODULES = [
  'java.base',
  'java.desktop',
  'java.logging',
  'java.prefs',
  'java.xml',
  'java.net.http',
  'jdk.unsupported',
  'jdk.crypto.ec',
  'jdk.zipfs',
  'java.naming',
  'java.management',
  'java.sql'
]

function fail(code, detail) {
  throw new Error(`${code}:${detail}`)
}

function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function unquoteArg(line) {
  const trimmed = line.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  return trimmed
}

export function findPsd2LiveSource(explicitDir) {
  const candidates = [
    explicitDir,
    process.env.PSD2LIVE_DIR,
    resolve(process.cwd(), '..', 'psd2live'),
    resolve(process.cwd(), 'psd2live')
  ].filter((entry) => typeof entry === 'string' && entry.length > 0)
  for (const candidate of candidates) {
    const root = resolve(candidate)
    if (existsSync(join(root, 'build.gradle.kts'))) return root
    if (existsSync(join(root, PSD2LIVE_CLI_MANIFEST))) return root
  }
  fail('PSD2LIVE_SOURCE_MISSING', 'set PSD2LIVE_DIR or keep ../psd2live next to the repository')
}

function ensureRunArgs(source) {
  const javaFile = join(source, 'build', 'run', 'java')
  const argsFile = join(source, 'build', 'run', 'jvm.args')
  if (isFile(javaFile) && isFile(argsFile)) return
  const gradlew = join(source, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew')
  if (!existsSync(gradlew)) fail('PSD2LIVE_GRADLEW_MISSING', source)
  const result = spawnSync(gradlew, ['--offline', '-q', 'writeRunArgs'], {
    cwd: source,
    stdio: 'inherit'
  })
  if (result.status !== 0) fail('PSD2LIVE_RUN_ARGS_FAILED', `exit ${String(result.status ?? 1)}`)
  if (!isFile(javaFile) || !isFile(argsFile)) fail('PSD2LIVE_RUN_ARGS_MISSING', source)
}

function readRunArgs(source) {
  ensureRunArgs(source)
  const javaPath = readFileSync(join(source, 'build', 'run', 'java'), 'utf8').trim()
  const args = readFileSync(join(source, 'build', 'run', 'jvm.args'), 'utf8')
    .split(/\r?\n/)
    .map(unquoteArg)
    .filter((entry) => entry.length > 0)
  const cpIndex = args.indexOf('-cp')
  const mainClass = args[args.length - 1] ?? ''
  if (cpIndex < 1 || cpIndex + 1 >= args.length || mainClass.length === 0) {
    fail('PSD2LIVE_RUN_ARGS_INVALID', source)
  }
  const classpath = (args[cpIndex + 1] ?? '').split(delimiter).filter((entry) => entry.length > 0)
  const missing = classpath.filter((entry) => !isFile(entry))
  if (missing.length > 0) fail('PSD2LIVE_CLASSPATH_MISSING', missing.slice(0, 3).join(','))
  const resourcesArg = args.find((entry) => entry.startsWith('-Dcompose.application.resources.dir='))
  const runtimeArg = args.find((entry) => entry.startsWith('-Dpsd2live.runtime.dir='))
  return {
    javaPath,
    mainClass,
    classpath,
    resourcesDir:
      resourcesArg === undefined ? null : resourcesArg.slice('-Dcompose.application.resources.dir='.length),
    runtimeDir: runtimeArg === undefined ? null : runtimeArg.slice('-Dpsd2live.runtime.dir='.length),
    extraArgs: args.slice(0, cpIndex).filter((entry) => {
      return (
        !entry.startsWith('-Dcompose.application.resources.dir=') &&
        !entry.startsWith('-Dpsd2live.runtime.dir=') &&
        !entry.startsWith('-Dfile.encoding=') &&
        !entry.startsWith('-XX:') &&
        !entry.startsWith('-Dcompose.application.configure.swing.globals=') &&
        !entry.startsWith('-Dsun.java2d.uiScale.enabled=')
      )
    })
  }
}

function versionOf(source, classpath) {
  const appJar = classpath.find((entry) => /^psd2live-.+\.jar$/.test(basename(entry)))
  if (appJar !== undefined) {
    const version = basename(appJar)
      .replace(/^psd2live-/, '')
      .replace(/\.jar$/, '')
    if (version.length > 0) return version
  }
  const libs = join(source, 'build', 'libs')
  if (existsSync(libs)) {
    const match = readdirSync(libs).find((name) => /^psd2live-.+\.jar$/.test(name))
    if (match !== undefined) return match.replace(/^psd2live-/, '').replace(/\.jar$/, '')
  }
  return 'unknown'
}

function stageJre(stageDir, javaPath) {
  const javaHome = dirname(dirname(resolve(javaPath)))
  const jlink = join(javaHome, 'bin', process.platform === 'win32' ? 'jlink.exe' : 'jlink')
  if (!isFile(jlink)) fail('PSD2LIVE_JLINK_MISSING', jlink)
  const jreDir = join(stageDir, 'jre')
  const result = spawnSync(
    jlink,
    [
      '--add-modules',
      PSD2LIVE_JRE_MODULES.join(','),
      '--strip-debug',
      '--no-man-pages',
      '--no-header-files',
      '--compress=2',
      '--output',
      jreDir
    ],
    { stdio: 'inherit' }
  )
  if (result.status !== 0) fail('PSD2LIVE_JLINK_FAILED', `exit ${String(result.status ?? 1)}`)
  const java = join(jreDir, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')
  if (!isFile(java)) fail('PSD2LIVE_JRE_JAVA_MISSING', java)
}

function stageClasspath(source, stageDir, classpath) {
  const libDir = join(stageDir, 'lib')
  mkdirSync(libDir, { recursive: true })
  return classpath.map((entry, index) => {
    const name = `${String(index).padStart(3, '0')}-${basename(entry).replace(/[^A-Za-z0-9._-]/g, '_')}`
    copyFileSync(entry, join(libDir, name))
    return `lib/${name}`
  })
}

function copyOptionalDir(sourceDir, targetDir) {
  if (sourceDir === null || !existsSync(sourceDir)) return false
  cpSync(sourceDir, targetDir, { recursive: true, dereference: true })
  return true
}

/**
 * 将本地 PSD2Live checkout 的运行依赖与精简 JRE 暂存为应用资源目录；
 * PSD2Live 源码与二进制不进入 git，只在打包时复制到 gitignored 暂存目录再进应用。
 */
export function stagePsd2LiveBundle(options = {}) {
  const source = findPsd2LiveSource(options.sourceDir)
  const stageDir = resolve(options.stageDir ?? 'apps/desktop/.packaged-psd2live')
  if (existsSync(join(source, PSD2LIVE_CLI_MANIFEST))) {
    rmSync(stageDir, { recursive: true, force: true })
    cpSync(source, stageDir, { recursive: true, dereference: true })
    return {
      stageDir,
      version: JSON.parse(readFileSync(join(source, PSD2LIVE_CLI_MANIFEST), 'utf8')).version
    }
  }
  const runArgs = readRunArgs(source)
  rmSync(stageDir, { recursive: true, force: true })
  mkdirSync(stageDir, { recursive: true, mode: 0o755 })
  stageJre(stageDir, runArgs.javaPath)
  const classpath = stageClasspath(source, stageDir, runArgs.classpath)
  const javac = join(dirname(runArgs.javaPath), process.platform === 'win32' ? 'javac.exe' : 'javac')
  const compiler = spawnSync(
    javac,
    [
      '-proc:none',
      '-cp',
      runArgs.classpath.join(delimiter),
      '-d',
      join(stageDir, 'bridge'),
      fileURLToPath(new URL('./Agent2LiveMcp.java', import.meta.url))
    ],
    { stdio: 'inherit' }
  )
  if (compiler.status !== 0) fail('PSD2LIVE_MCP_COMPILE_FAILED', String(compiler.status))
  const hasResources = copyOptionalDir(runArgs.resourcesDir, join(stageDir, 'resources'))
  const hasRuntime = copyOptionalDir(runArgs.runtimeDir, join(stageDir, 'runtime'))
  for (const license of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    const file = join(source, license)
    if (isFile(file)) copyFileSync(file, join(stageDir, license))
  }
  const version = versionOf(source, runArgs.classpath)
  const manifest = {
    schemaVersion: PSD2LIVE_MANIFEST_SCHEMA,
    version,
    java: process.platform === 'win32' ? 'jre/bin/java.exe' : 'jre/bin/java',
    mainClass: PSD2LIVE_MAIN_CLASS,
    classpath,
    ...(runArgs.extraArgs.length === 0 ? {} : { jvmArgs: runArgs.extraArgs }),
    ...(hasResources ? { resourcesDir: 'resources' } : {}),
    ...(hasRuntime ? { runtimeDir: 'runtime' } : {})
  }
  writeFileSync(join(stageDir, PSD2LIVE_CLI_MANIFEST), JSON.stringify(manifest, null, 2))
  const java = join(stageDir, manifest.java)
  try {
    chmodSync(java, 0o755)
  } catch {
    // Windows 没有 POSIX 执行位；忽略 chmod 失败。
  }
  return { stageDir, version, jarCount: classpath.length }
}

export function assertPsd2LiveBundle(root) {
  const manifestPath = join(root, PSD2LIVE_CLI_MANIFEST)
  if (!existsSync(manifestPath)) fail('PSD2LIVE_BUNDLE_MANIFEST_MISSING', manifestPath)
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    fail('PSD2LIVE_BUNDLE_MANIFEST_INVALID', manifestPath)
  }
  if (manifest.schemaVersion !== PSD2LIVE_MANIFEST_SCHEMA) {
    fail('PSD2LIVE_BUNDLE_MANIFEST_INVALID', String(manifest.schemaVersion ?? 'missing'))
  }
  if (!isFile(join(root, manifest.java))) fail('PSD2LIVE_BUNDLE_JAVA_MISSING', manifest.java)
  if (!Array.isArray(manifest.classpath) || manifest.classpath.length === 0) {
    fail('PSD2LIVE_BUNDLE_CLASSPATH_MISSING', manifestPath)
  }
  for (const entry of manifest.classpath) {
    if (!isFile(join(root, entry))) fail('PSD2LIVE_BUNDLE_JAR_MISSING', entry)
  }
  if (!isFile(join(root, 'bridge', 'Agent2LiveMcp.class'))) fail('PSD2LIVE_BUNDLE_MCP_MISSING', root)
  return manifest
}

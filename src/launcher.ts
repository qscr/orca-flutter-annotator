import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { DevicePlatform, FlutterDevice, LaunchProfile } from './protocol'

const execFileAsync = promisify(execFile)

export type CommandRunner = (
  cmd: string,
  args: string[],
  options?: { timeoutMs?: number; cwd?: string }
) => Promise<{ stdout: string; stderr: string }>

export const defaultCommandRunner: CommandRunner = async (cmd, args, options) => {
  const result = await execFileAsync(cmd, args, {
    encoding: 'utf8',
    timeout: options?.timeoutMs ?? 60_000,
    maxBuffer: 4 * 1024 * 1024,
    ...(options?.cwd ? { cwd: options.cwd } : {})
  })
  return { stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

export const DEFAULT_LAUNCH_PROFILE: LaunchProfile = {
  id: 'default',
  name: 'Default (flutter run)',
  source: 'default'
}

export const WORKTREE_SIM_PREFIX = 'orca-wt-'
export const SIM_TEMPLATE_NAME = 'orca-base-template'

export interface WorktreeSimulatorMeta {
  udid: string
  name?: string
  worktree?: string
  templateUdid?: string | null
  updatedAt?: string
}

/** Deterministic simulator name owned by one workspace/worktree (matches worktree-sim.sh). */
export function worktreeSimulatorName(workspacePath: string): string {
  const base = basename(workspacePath.replace(/[\\/]+$/, '')) || 'workspace'
  return `${WORKTREE_SIM_PREFIX}${base}`
}

/** Reads `<workspace>/.orca/simulator.json` if present and valid. */
export function readWorktreeSimulatorMeta(
  workspacePath: string | null,
  fileExists: (path: string) => boolean = existsSync,
  readFile: (path: string) => string = (p) => readFileSync(p, 'utf8')
): WorktreeSimulatorMeta | null {
  if (!workspacePath) return null
  const metaPath = join(workspacePath, '.orca', 'simulator.json')
  if (!fileExists(metaPath)) return null
  try {
    const parsed = JSON.parse(readFile(metaPath)) as { udid?: unknown; name?: unknown; worktree?: unknown; templateUdid?: unknown; updatedAt?: unknown }
    if (typeof parsed?.udid !== 'string' || !parsed.udid.trim()) return null
    return {
      udid: parsed.udid.trim(),
      ...(typeof parsed.name === 'string' && parsed.name.trim() ? { name: parsed.name.trim() } : {}),
      ...(typeof parsed.worktree === 'string' ? { worktree: parsed.worktree } : {}),
      ...(typeof parsed.templateUdid === 'string' || parsed.templateUdid === null ? { templateUdid: parsed.templateUdid } : {}),
      ...(typeof parsed.updatedAt === 'string' ? { updatedAt: parsed.updatedAt } : {})
    }
  } catch {
    return null
  }
}

/**
 * Hides the sealed cloning template (`orca-base-template`) and other worktrees' isolated clones
 * (`orca-wt-*`), while pinning this worktree's own isolated simulator to the top of the iOS list.
 */
export function filterDevicesForWorkspace(
  devices: readonly FlutterDevice[],
  options: { workspacePath: string | null; ownedUdid?: string | null }
): { devices: FlutterDevice[]; worktreeDeviceId: string | null } {
  const ownName = options.workspacePath ? worktreeSimulatorName(options.workspacePath) : null
  const ownedUdid = options.ownedUdid?.trim() || null

  let ownDevice: FlutterDevice | null = null
  const filtered: FlutterDevice[] = []

  for (const device of devices) {
    if (device.platform === 'ios') {
      if (device.name === SIM_TEMPLATE_NAME) {
        continue
      }
      const isOwned =
        (ownedUdid !== null && device.id === ownedUdid) ||
        (ownName !== null && device.name === ownName)
      if (isOwned) {
        ownDevice = device
        continue
      }
      if (device.name.startsWith(WORKTREE_SIM_PREFIX)) {
        // Dedicated clone belonging to a different worktree — never expose it here.
        continue
      }
    }
    filtered.push(device)
  }

  if (ownDevice) {
    return { devices: [ownDevice, ...filtered], worktreeDeviceId: ownDevice.id }
  }
  return { devices: filtered, worktreeDeviceId: null }
}

function resolveOrcaExecutable(fileExists: (path: string) => boolean = existsSync): string {
  if (process.env.ORCA_CLI_COMMAND?.trim()) {
    return process.env.ORCA_CLI_COMMAND.trim()
  }
  if (process.env.ORCA_DEV_REPO_ROOT?.trim()) {
    return 'orca-dev'
  }
  const bundledMacOrca = '/Applications/Orca.app/Contents/Resources/bin/orca'
  if (process.platform === 'darwin' && fileExists(bundledMacOrca)) {
    return bundledMacOrca
  }
  return 'orca'
}

function isPhonePriority(name: string): number {
  if (/iphone/i.test(name)) return 0
  if (/ipad/i.test(name)) return 2
  return 1
}

/** Lists available iOS/Android simulators and emulators via `orca emulator devices --json`. */
export async function listAvailableDevices(run: CommandRunner = defaultCommandRunner): Promise<FlutterDevice[]> {
  try {
    const { stdout } = await run(resolveOrcaExecutable(), ['emulator', 'devices', '--json'], {
      timeoutMs: 15_000
    })
    const parsed = JSON.parse(stdout) as {
      ok?: boolean
      result?: Array<{
        backend?: string
        id?: string
        name?: string
        state?: string
        isAvailable?: boolean
      }>
    }
    const rows = Array.isArray(parsed?.result) ? parsed.result : []
    const devices: FlutterDevice[] = []
    for (const row of rows) {
      if (row.isAvailable === false) continue
      if (row.backend !== 'ios' && row.backend !== 'android') continue
      if (typeof row.id !== 'string' || typeof row.name !== 'string') continue
      devices.push({
        id: row.id,
        name: row.name,
        platform: row.backend,
        state: row.state === 'booted' ? 'booted' : 'shutdown'
      })
    }

    devices.sort((a, b) => {
      if (a.state !== b.state) return a.state === 'booted' ? -1 : 1
      const phoneDiff = isPhonePriority(a.name) - isPhonePriority(b.name)
      if (phoneDiff !== 0) return phoneDiff
      return a.name.localeCompare(b.name)
    })
    return devices
  } catch {
    return []
  }
}

/** Picks an explicit device by ID or the best available device for the target platform. */
export function pickLaunchDevice(
  devices: readonly FlutterDevice[],
  platform: DevicePlatform,
  deviceId?: string
): FlutterDevice | null {
  if (deviceId) {
    const exact = devices.find((d) => d.id === deviceId && d.platform === platform)
    if (exact) return exact
  }
  const ofPlatform = devices.filter((d) => d.platform === platform)
  return ofPlatform.find((d) => d.state === 'booted') ?? ofPlatform[0] ?? null
}

function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_./:=+-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`
}

/** Parses JSONC (JSON with line/block comments and trailing commas), used by `.vscode/launch.json`. */
export function parseJsonc(raw: string): unknown {
  let out = ''
  let inString = false
  let escaped = false
  let i = 0

  while (i < raw.length) {
    const ch = raw[i]
    const next = raw[i + 1]

    if (inString) {
      out += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      i++
      continue
    }

    if (ch === '"') {
      inString = true
      out += ch
      i++
      continue
    }

    if (ch === '/' && next === '/') {
      i += 2
      while (i < raw.length && raw[i] !== '\n') i++
      continue
    }

    if (ch === '/' && next === '*') {
      i += 2
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++
      i += 2
      continue
    }

    out += ch
    i++
  }

  // Strip trailing commas before closing brackets/braces outside strings.
  let cleaned = ''
  inString = false
  escaped = false
  for (let idx = 0; idx < out.length; idx++) {
    const ch = out[idx]
    if (inString) {
      cleaned += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      cleaned += ch
      continue
    }
    if (ch === ',') {
      let lookahead = idx + 1
      while (lookahead < out.length && /\s/.test(out[lookahead])) lookahead++
      if (out[lookahead] === '}' || out[lookahead] === ']') {
        continue
      }
    }
    cleaned += ch
  }

  return JSON.parse(cleaned)
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
  return items.length > 0 ? items : undefined
}

function asFlutterMode(value: unknown): 'debug' | 'profile' | 'release' | undefined {
  if (value === 'debug' || value === 'profile' || value === 'release') return value
  return undefined
}

function stripDeviceFlags(args: readonly string[]): string[] {
  const result: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '-d' || arg === '--device-id') {
      i++
      continue
    }
    if (arg.startsWith('-d=') || arg.startsWith('--device-id=')) {
      continue
    }
    result.push(arg)
  }
  return result
}

function toProfileSlug(prefix: string, name: string, index: number): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return `${prefix}:${slug || index}`
}

function parseOrcaConfigEntry(raw: Record<string, unknown>, fallbackName: string, index: number): LaunchProfile | null {
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : fallbackName
  const program = typeof raw.program === 'string' && raw.program.trim() ? raw.program.trim() : undefined
  const flutterMode = asFlutterMode(raw.flutterMode)
  const flutterArgs = asStringArray(raw.flutterArgs)
  const preRun = typeof raw.preRun === 'string' && raw.preRun.trim() ? raw.preRun.trim() : undefined
  const preRunIfMissing =
    typeof raw.preRunIfMissing === 'string' && raw.preRunIfMissing.trim() ? raw.preRunIfMissing.trim() : undefined
  const command = typeof raw.command === 'string' && raw.command.trim() ? raw.command.trim() : undefined

  if (!program && !flutterMode && !flutterArgs && !preRun && !command) {
    return null
  }

  const profile: LaunchProfile = {
    id: toProfileSlug('orca', name, index),
    name,
    source: 'orca'
  }
  if (program) profile.program = program
  if (flutterMode) profile.flutterMode = flutterMode
  if (flutterArgs) profile.flutterArgs = flutterArgs
  if (preRun) profile.preRun = preRun
  if (preRunIfMissing) profile.preRunIfMissing = preRunIfMissing
  if (command) profile.command = command
  return profile
}

function loadOrcaProfiles(
  configPath: string,
  readText: (path: string) => string
): LaunchProfile[] {
  try {
    const parsed = parseJsonc(readText(configPath))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
    const root = parsed as Record<string, unknown>

    if (Array.isArray(root.profiles)) {
      const profiles: LaunchProfile[] = []
      const seenIds = new Set<string>()
      root.profiles.forEach((entry, index) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return
        const profile = parseOrcaConfigEntry(entry as Record<string, unknown>, `Profile ${index + 1}`, index)
        if (!profile) return
        if (seenIds.has(profile.id)) {
          profile.id = `${profile.id}-${index}`
        }
        seenIds.add(profile.id)
        profiles.push(profile)
      })
      return profiles
    }

    const single = parseOrcaConfigEntry(root, 'Project config', 0)
    return single ? [single] : []
  } catch {
    return []
  }
}

function isNonAppVsCodeProgram(program: string | undefined): boolean {
  if (!program) return false
  const trimmed = program.trim()
  if (trimmed.includes('${file') || trimmed.includes('${relativeFile')) return true
  if (trimmed === 'test' || trimmed.endsWith('/test') || trimmed.endsWith('_test.dart')) return true
  return false
}

function loadVsCodeLaunchProfiles(
  launchJsonPath: string,
  readText: (path: string) => string
): LaunchProfile[] {
  try {
    const parsed = parseJsonc(readText(launchJsonPath))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
    const configs = (parsed as { configurations?: unknown }).configurations
    if (!Array.isArray(configs)) return []

    const profiles: LaunchProfile[] = []
    const seenIds = new Set<string>()
    configs.forEach((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return
      const cfg = entry as Record<string, unknown>
      if (cfg.type !== 'dart') return
      if (typeof cfg.request === 'string' && cfg.request !== 'launch') return

      const program = typeof cfg.program === 'string' && cfg.program.trim() ? cfg.program.trim() : undefined
      if (isNonAppVsCodeProgram(program)) return

      const flutterMode = asFlutterMode(cfg.flutterMode)
      if (flutterMode === 'release') return

      const rawName = typeof cfg.name === 'string' && cfg.name.trim() ? cfg.name.trim() : `VS Code ${index + 1}`
      const toolArgs = asStringArray(cfg.toolArgs) ?? []
      const args = asStringArray(cfg.args) ?? []
      const combinedArgs = stripDeviceFlags([...toolArgs, ...args])

      let id = toProfileSlug('vscode', rawName, index)
      if (seenIds.has(id)) id = `${id}-${index}`
      seenIds.add(id)

      const profile: LaunchProfile = {
        id,
        name: `${rawName} (VS Code)`,
        source: 'vscode'
      }
      if (program) profile.program = program
      if (flutterMode) profile.flutterMode = flutterMode
      if (combinedArgs.length > 0) profile.flutterArgs = combinedArgs
      profiles.push(profile)
    })

    return profiles
  } catch {
    return []
  }
}

/**
 * Resolves the main git repository root when running inside a git worktree by reading
 * the `.git` file (`gitdir: /path/to/main-repo/.git/worktrees/<name>`).
 */
export function resolveMainRepoPath(options: {
  workspacePath: string | null
  projectPath?: string | null
  fileExists?: (path: string) => boolean
  readFile?: (path: string) => string
}): string | null {
  const root = options.workspacePath
  if (options.projectPath && options.projectPath !== root) {
    return options.projectPath
  }
  if (!root) return options.projectPath ?? null

  const checkExists = options.fileExists ?? existsSync
  const readText = options.readFile ?? ((p: string) => readFileSync(p, 'utf8'))
  const dotGitPath = join(root, '.git')
  if (!checkExists(dotGitPath)) {
    return options.projectPath ?? null
  }

  try {
    const content = readText(dotGitPath).trim()
    const match = /^gitdir:\s*(.+)$/m.exec(content)
    if (!match) return options.projectPath ?? null
    const gitDir = resolve(root, match[1].trim()).replace(/\\/g, '/')
    const worktreesMarker = '/.git/worktrees/'
    const idx = gitDir.indexOf(worktreesMarker)
    if (idx > 0) {
      return gitDir.slice(0, idx)
    }
  } catch {
    // `.git` is likely a directory in the main repo checkout — nothing to resolve.
  }

  return options.projectPath ?? null
}

function resolveProjectFile(
  relativePath: string,
  workspacePath: string | null,
  projectPath: string | null,
  checkExists: (path: string) => boolean
): string | null {
  if (workspacePath) {
    const inWorkspace = join(workspacePath, relativePath)
    if (checkExists(inWorkspace)) return inWorkspace
  }
  if (projectPath && projectPath !== workspacePath) {
    const inMain = join(projectPath, relativePath)
    if (checkExists(inMain)) return inMain
  }
  return null
}

/**
 * Discovers launch profiles for the current workspace:
 * 1. `.orca/flutter-annotator.json` (project-specific config / profiles)
 * 2. `.vscode/launch.json` (Dart / Flutter launch configurations)
 * 3. `Default (flutter run)` fallback
 */
export function discoverLaunchProfiles(options: {
  workspacePath: string | null
  projectPath?: string | null
  fileExists?: (path: string) => boolean
  readFile?: (path: string) => string
}): LaunchProfile[] {
  const checkExists = options.fileExists ?? existsSync
  const readText = options.readFile ?? ((p: string) => readFileSync(p, 'utf8'))
  const root = options.workspacePath
  const mainRepo = resolveMainRepoPath({
    workspacePath: root,
    projectPath: options.projectPath,
    fileExists: checkExists,
    readFile: readText
  })

  const profiles: LaunchProfile[] = []

  const orcaConfigPath = resolveProjectFile('.orca/flutter-annotator.json', root, mainRepo, checkExists)
  const orcaProfiles = orcaConfigPath ? loadOrcaProfiles(orcaConfigPath, readText) : []
  profiles.push(...orcaProfiles)

  // Inherit workspace preRun/preRunIfMissing from .orca/flutter-annotator.json onto VS Code
  // profiles so freshly created git worktrees still run project setup (e.g. brand/codegen).
  const sharedPreRunProfile = orcaProfiles.find((p) => Boolean(p.preRun))

  const vscodeLaunchPath = resolveProjectFile('.vscode/launch.json', root, mainRepo, checkExists)
  if (vscodeLaunchPath) {
    const vscodeProfiles = loadVsCodeLaunchProfiles(vscodeLaunchPath, readText).map((profile) => {
      if (!profile.preRun && sharedPreRunProfile?.preRun) {
        return {
          ...profile,
          preRun: sharedPreRunProfile.preRun,
          ...(sharedPreRunProfile.preRunIfMissing
            ? { preRunIfMissing: sharedPreRunProfile.preRunIfMissing }
            : {})
        }
      }
      return profile
    })
    profiles.push(...vscodeProfiles)
  }

  profiles.push(DEFAULT_LAUNCH_PROFILE)
  return profiles
}

export interface ResolvedSdk {
  flutterCmd: string[]
  dartCmd: string[]
}

/** Resolves Flutter and Dart SDKs for the workspace: local `.fvm`, `.fvmrc` cache, `fvm`, or `PATH`. */
export function resolveFlutterSdk(options: {
  workspacePath: string | null
  homeDir?: string
  env?: NodeJS.ProcessEnv
  fileExists?: (path: string) => boolean
  readFile?: (path: string) => string
}): ResolvedSdk {
  const checkExists = options.fileExists ?? existsSync
  const readText = options.readFile ?? ((p: string) => readFileSync(p, 'utf8'))
  const root = options.workspacePath
  const home = options.homeDir ?? homedir()
  const env = options.env ?? process.env

  if (root && checkExists(join(root, '.fvm/flutter_sdk/bin/flutter'))) {
    return {
      flutterCmd: ['.fvm/flutter_sdk/bin/flutter'],
      dartCmd: ['.fvm/flutter_sdk/bin/dart']
    }
  }

  // Read `.fvmrc` (committed in git worktrees) and locate the installed version in the FVM cache.
  if (root && checkExists(join(root, '.fvmrc'))) {
    try {
      const parsed = JSON.parse(readText(join(root, '.fvmrc'))) as { flutter?: unknown }
      if (typeof parsed.flutter === 'string' && parsed.flutter.trim()) {
        const version = parsed.flutter.trim()
        const cacheRoots = [env.FVM_CACHE_PATH?.trim(), join(home, 'fvm', 'versions')].filter(
          (dir): dir is string => Boolean(dir)
        )
        for (const cacheRoot of cacheRoots) {
          const globalFlutter = join(cacheRoot, version, 'bin', 'flutter')
          const globalDart = join(cacheRoot, version, 'bin', 'dart')
          if (checkExists(globalFlutter)) {
            return {
              flutterCmd: [globalFlutter],
              dartCmd: checkExists(globalDart) ? [globalDart] : ['dart']
            }
          }
        }
      }
    } catch {
      // Fall back to the next SDK source.
    }
  }

  for (const fvmPath of ['/opt/homebrew/bin/fvm', '/usr/local/bin/fvm']) {
    if (checkExists(fvmPath)) {
      return {
        flutterCmd: [fvmPath, 'flutter'],
        dartCmd: [fvmPath, 'dart']
      }
    }
  }

  return {
    flutterCmd: ['flutter'],
    dartCmd: ['dart']
  }
}

function expandTemplate(
  template: string,
  context: {
    flutter: string
    dart: string
    deviceId: string
    workspacePath: string | null
    projectPath: string | null
    checkExists: (path: string) => boolean
  }
): string {
  const workspace = context.workspacePath ?? '.'
  const mainRepo = context.projectPath ?? workspace

  // Resolve `{localOrMainRepo:relative/path}` to the worktree copy first, falling back to the main repo.
  let expanded = template.replace(/\{localOrMainRepo:([^}]+)\}/g, (_match, rawRel: string) => {
    const rel = rawRel.trim()
    if (context.workspacePath && context.checkExists(join(context.workspacePath, rel))) {
      return rel
    }
    if (context.projectPath && context.checkExists(join(context.projectPath, rel))) {
      return join(context.projectPath, rel)
    }
    return rel
  })

  expanded = expanded
    .replace(/\$\{workspaceFolder\}/g, workspace)
    .replace(/\{workspace\}/g, workspace)
    .replace(/\{mainRepo\}/g, mainRepo)
    .replace(/\{deviceId\}/g, context.deviceId)
    .replace(/\{flutter\}/g, context.flutter)
    .replace(/\{dart\}/g, context.dart)

  return expanded
}

function shouldRunPreRun(
  preRunIfMissing: string | undefined,
  workspacePath: string | null,
  checkExists: (path: string) => boolean
): boolean {
  if (!preRunIfMissing) return true
  const target =
    isAbsolute(preRunIfMissing) || !workspacePath ? preRunIfMissing : join(workspacePath, preRunIfMissing)
  return !checkExists(target)
}

function resolveDartDefineFilePath(
  rawPath: string,
  workspacePath: string | null,
  mainRepo: string | null,
  checkExists: (path: string) => boolean
): string {
  if (!mainRepo || mainRepo === workspacePath) return rawPath

  if (!isAbsolute(rawPath)) {
    if (workspacePath && checkExists(join(workspacePath, rawPath))) {
      return rawPath
    }
    const inMain = join(mainRepo, rawPath)
    if (checkExists(inMain)) {
      return inMain
    }
    return rawPath
  }

  if (workspacePath) {
    const wsPrefix = workspacePath.endsWith('/') ? workspacePath : `${workspacePath}/`
    if (rawPath.startsWith(wsPrefix) && !checkExists(rawPath)) {
      const rel = rawPath.slice(wsPrefix.length)
      const inMain = join(mainRepo, rel)
      if (checkExists(inMain)) {
        return inMain
      }
    }
  }

  return rawPath
}

function resolveWorktreeDefineArgs(
  args: readonly string[],
  workspacePath: string | null,
  mainRepo: string | null,
  checkExists: (path: string) => boolean
): string[] {
  const resolved: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg.startsWith('--dart-define-from-file=')) {
      const filePath = arg.slice('--dart-define-from-file='.length)
      resolved.push(
        `--dart-define-from-file=${resolveDartDefineFilePath(filePath, workspacePath, mainRepo, checkExists)}`
      )
      continue
    }
    if (arg === '--dart-define-from-file' && i + 1 < args.length) {
      resolved.push(arg)
      resolved.push(resolveDartDefineFilePath(args[i + 1], workspacePath, mainRepo, checkExists))
      i++
      continue
    }
    resolved.push(arg)
  }
  return resolved
}

/** Builds the shell command to launch `flutter run` for the chosen device and launch profile. */
export function buildFlutterRunCommand(options: {
  workspacePath: string | null
  projectPath?: string | null
  deviceId: string
  profile?: LaunchProfile | null
  homeDir?: string
  env?: NodeJS.ProcessEnv
  fileExists?: (path: string) => boolean
  readFile?: (path: string) => string
}): string {
  const checkExists = options.fileExists ?? existsSync
  const readText = options.readFile ?? ((p: string) => readFileSync(p, 'utf8'))
  const root = options.workspacePath
  const mainRepo = resolveMainRepoPath({
    workspacePath: root,
    projectPath: options.projectPath,
    fileExists: checkExists,
    readFile: readText
  })
  const profile = options.profile ?? DEFAULT_LAUNCH_PROFILE

  const sdk = resolveFlutterSdk({
    workspacePath: root,
    homeDir: options.homeDir,
    env: options.env,
    fileExists: checkExists,
    readFile: readText
  })

  const flutterStr = sdk.flutterCmd.map(shellQuote).join(' ')
  const dartStr = sdk.dartCmd.map(shellQuote).join(' ')
  const templateCtx = {
    flutter: flutterStr,
    dart: dartStr,
    deviceId: options.deviceId,
    workspacePath: root,
    projectPath: mainRepo,
    checkExists
  }

  let flutterRunCmd: string
  if (profile.command) {
    flutterRunCmd = expandTemplate(profile.command, templateCtx)
  } else {
    const runArgs: string[] = [...sdk.flutterCmd, 'run', '-d', options.deviceId]

    if (profile.program) {
      const expandedProgram = expandTemplate(profile.program, templateCtx)
      runArgs.push('-t', expandedProgram)
    }

    if (profile.flutterMode === 'profile') {
      runArgs.push('--profile')
    } else if (profile.flutterMode === 'release') {
      runArgs.push('--release')
    }

    if (profile.flutterArgs?.length) {
      const expandedArgs = stripDeviceFlags(profile.flutterArgs).map((arg) =>
        expandTemplate(arg, templateCtx)
      )
      runArgs.push(...resolveWorktreeDefineArgs(expandedArgs, root, mainRepo, checkExists))
    }

    flutterRunCmd = runArgs.map(shellQuote).join(' ')
  }

  if (profile.preRun && shouldRunPreRun(profile.preRunIfMissing, root, checkExists)) {
    const preRunCmd = expandTemplate(profile.preRun, templateCtx)
    return `${preRunCmd} && ${flutterRunCmd}`
  }

  return flutterRunCmd
}

/** Strips ANSI escape codes from terminal output and returns the last non-empty lines. */
export function stripAnsiLines(rawOutput: string, maxLines = 14): string[] {
  // eslint-disable-next-line no-control-regex
  const clean = rawOutput.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r/g, '\n')
  const lines = clean
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
  return lines.slice(-maxLines)
}

/** Detects a human-readable build/launch stage from recent `flutter run` lines. */
export function detectLaunchStage(lines: readonly string[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (/Syncing files to device/i.test(line)) return 'Syncing files to device…'
    if (/Installing and launching|Installing build/i.test(line)) return 'Installing and launching app…'
    if (/Running Xcode build|Xcode build done/i.test(line)) return 'Running Xcode build…'
    if (/Running Gradle task/i.test(line)) return 'Running Gradle build…'
    if (/Running pod install/i.test(line)) return 'Installing CocoaPods…'
    if (/Resolving dependencies|Got dependencies/i.test(line)) return 'Resolving pub dependencies…'
    if (/Launching .* in debug mode/i.test(line)) return 'Starting flutter run…'
  }
  return null
}

/** Detects an early fatal launch error in terminal output so polling can fail fast. */
export function detectTerminalLaunchFailure(rawOutput: string): string | null {
  const lines = stripAnsiLines(rawOutput, 40).map((line) => line.trim())

  const fatalPatterns = [
    /command not found/i,
    /No supported devices found/i,
    /Error launching application/i,
    /Could not build the application/i,
    /Gradle task assembleDebug failed/i,
    /Exception:.*failed/i
  ]

  for (let i = lines.length - 1; i >= 0; i--) {
    if (fatalPatterns.some((pattern) => pattern.test(lines[i]))) {
      return lines[i]
    }
  }
  return null
}

/** Opens or focuses Orca's embedded emulator tab for the current worktree. */
export async function openOrcaEmulatorTab(
  device: FlutterDevice,
  run: CommandRunner = defaultCommandRunner,
  workspacePath?: string | null
): Promise<boolean> {
  const orcaBin = resolveOrcaExecutable()
  const worktreeArgs = workspacePath ? ['--worktree', `path:${workspacePath}`] : ['--worktree', 'active']
  try {
    await run(orcaBin, ['emulator', 'attach', device.id, ...worktreeArgs, '--focus', '--json'], {
      timeoutMs: 30_000
    })
    return true
  } catch {
    return false
  }
}

/** Boots the simulator/emulator if needed, attaches Orca's embedded emulator tab, and returns the `flutter run -d` ID. */
export async function prepareDeviceForLaunch(
  device: FlutterDevice,
  run: CommandRunner = defaultCommandRunner,
  workspacePath?: string | null
): Promise<string> {
  const orcaBin = resolveOrcaExecutable()
  const worktreeArgs = workspacePath ? ['--worktree', `path:${workspacePath}`] : ['--worktree', 'active']

  if (device.platform === 'ios') {
    if (device.state !== 'booted') {
      await run('xcrun', ['simctl', 'boot', device.id], { timeoutMs: 30_000 }).catch(() => undefined)
      await run('xcrun', ['simctl', 'bootstatus', device.id, '-b'], { timeoutMs: 60_000 })
    }
    await run(orcaBin, ['emulator', 'attach', device.id, ...worktreeArgs, '--focus', '--json'], {
      timeoutMs: 30_000
    }).catch(() => undefined)
    return device.id
  }

  const attachResult = await run(
    orcaBin,
    ['emulator', 'attach', device.id, ...worktreeArgs, '--focus', '--json'],
    { timeoutMs: 60_000 }
  ).catch(() => null)

  if (attachResult?.stdout) {
    try {
      const parsed = JSON.parse(attachResult.stdout) as {
        result?: { info?: { deviceUdid?: string; serial?: string } }
      }
      const serial = parsed?.result?.info?.serial ?? parsed?.result?.info?.deviceUdid
      if (serial) return serial
    } catch {
      // Fall back to refreshing device list below.
    }
  }

  const refreshed = await listAvailableDevices(run)
  const bootedAndroid = refreshed.find((d) => d.platform === 'android' && d.state === 'booted')
  return bootedAndroid?.id ?? device.id
}

interface SimctlDeviceEntry {
  udid: string
  name: string
  state: string
  isAvailable?: boolean
}

function parseSimctlDevices(stdout: string): SimctlDeviceEntry[] {
  const parsed = JSON.parse(stdout) as { devices?: Record<string, SimctlDeviceEntry[]> }
  const out: SimctlDeviceEntry[] = []
  for (const list of Object.values(parsed?.devices ?? {})) {
    if (!Array.isArray(list)) continue
    for (const entry of list) {
      if (entry.isAvailable === false) continue
      if (typeof entry.udid !== 'string' || typeof entry.name !== 'string') continue
      out.push(entry)
    }
  }
  return out
}

function ensureWorktreeGitExclude(options: {
  workspacePath: string
  projectPath?: string | null
  fileExists: (path: string) => boolean
  readFile: (path: string) => string
  writeFile: (path: string, content: string) => void
  mkdir: (path: string) => void
}): void {
  try {
    const mainRepo =
      resolveMainRepoPath({
        workspacePath: options.workspacePath,
        projectPath: options.projectPath,
        fileExists: options.fileExists,
        readFile: options.readFile
      }) ?? options.workspacePath
    const excludePath = join(mainRepo, '.git', 'info', 'exclude')
    if (!options.fileExists(join(mainRepo, '.git'))) return
    const existing = options.fileExists(excludePath) ? options.readFile(excludePath) : ''
    const lines = existing.split('\n').map((l) => l.trim())
    const needed = ['.orca/simulator.json', '.orca/sim-app.pid', '.orca/sim-evidence/']
    const missing = needed.filter((entry) => !lines.includes(entry))
    if (missing.length === 0) return
    options.mkdir(dirname(excludePath))
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? `${existing}\n` : existing
    options.writeFile(excludePath, `${prefix}${missing.join('\n')}\n`)
  } catch {
    // Non-fatal: exclude is convenience to keep git status clean.
  }
}

/**
 * Ensures this workspace/worktree has its own isolated iOS Simulator (`orca-wt-<name>`),
 * cloning from `orca-base-template` when available and persisting ownership in `.orca/simulator.json`.
 */
export async function ensureWorktreeIosSimulator(options: {
  workspacePath: string
  projectPath?: string | null
  homeDir?: string
  run?: CommandRunner
  fileExists?: (path: string) => boolean
  readFile?: (path: string) => string
  writeFile?: (path: string, content: string) => void
  mkdir?: (path: string) => void
}): Promise<FlutterDevice> {
  const run = options.run ?? defaultCommandRunner
  const checkExists = options.fileExists ?? existsSync
  const readText = options.readFile ?? ((p: string) => readFileSync(p, 'utf8'))
  const writeText = options.writeFile ?? ((p: string, content: string) => writeFileSync(p, content, 'utf8'))
  const makeDir = options.mkdir ?? ((p: string) => mkdirSync(p, { recursive: true }))
  const home = options.homeDir ?? homedir()

  const simName = worktreeSimulatorName(options.workspacePath)
  const simListRaw = await run('xcrun', ['simctl', 'list', 'devices', '-j'], { timeoutMs: 15_000 })
  const allSims = parseSimctlDevices(simListRaw.stdout)

  const existingMeta = readWorktreeSimulatorMeta(options.workspacePath, checkExists, readText)
  let resolved: SimctlDeviceEntry | null = null
  let templateUdid: string | null = existingMeta?.templateUdid ?? null

  if (existingMeta?.udid) {
    resolved = allSims.find((d) => d.udid === existingMeta.udid) ?? null
  }
  if (!resolved) {
    resolved = allSims.find((d) => d.name === simName) ?? null
  }

  if (!resolved) {
    // Prefer cloning the sealed reference template (`orca-base-template`).
    let savedTemplateUdid: string | null = null
    const templateMetaPath = join(home, 'orca-plugins', 'workflow-view', 'sim-template.json')
    if (checkExists(templateMetaPath)) {
      try {
        const parsed = JSON.parse(readText(templateMetaPath)) as { udid?: unknown }
        if (typeof parsed?.udid === 'string' && parsed.udid.trim()) {
          savedTemplateUdid = parsed.udid.trim()
        }
      } catch {
        // Fall back to name lookup below.
      }
    }

    const templateDevice =
      (savedTemplateUdid ? allSims.find((d) => d.udid === savedTemplateUdid) : undefined) ??
      allSims.find((d) => d.name === SIM_TEMPLATE_NAME) ??
      null

    let newUdid: string
    if (templateDevice) {
      if (templateDevice.state !== 'Shutdown') {
        throw new Error(
          `Reference simulator "${SIM_TEMPLATE_NAME}" is currently ${templateDevice.state}. Seal it first (worktree-sim.sh template-seal) before cloning.`
        )
      }
      templateUdid = templateDevice.udid
      const cloned = await run('xcrun', ['simctl', 'clone', templateDevice.udid, simName], {
        timeoutMs: 60_000
      })
      newUdid = cloned.stdout.trim()
    } else {
      // No template exists on this machine — create a clean modern iPhone simulator.
      const runtimesRaw = await run('xcrun', ['simctl', 'list', 'runtimes', 'available', '-j'], {
        timeoutMs: 15_000
      }).catch(() => ({ stdout: '{"runtimes":[]}', stderr: '' }))
      let runtimeId = 'com.apple.CoreSimulator.SimRuntime.iOS-27-2'
      try {
        const parsed = JSON.parse(runtimesRaw.stdout) as {
          runtimes?: Array<{ identifier?: string; isAvailable?: boolean; platform?: string }>
        }
        const iosRuntime = (parsed.runtimes ?? [])
          .filter((r) => r.isAvailable !== false && typeof r.identifier === 'string' && /iOS/i.test(r.identifier))
          .pop()
        if (iosRuntime?.identifier) runtimeId = iosRuntime.identifier
      } catch {
        // Use fallback runtime identifier.
      }

      const typesRaw = await run('xcrun', ['simctl', 'list', 'devicetypes', '-j'], {
        timeoutMs: 15_000
      }).catch(() => ({ stdout: '{"devicetypes":[]}', stderr: '' }))
      let deviceTypeId = 'com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro'
      try {
        const parsed = JSON.parse(typesRaw.stdout) as {
          devicetypes?: Array<{ identifier?: string; name?: string }>
        }
        const iphoneType = (parsed.devicetypes ?? []).find(
          (t) => typeof t.identifier === 'string' && /iPhone.*Pro$/i.test(t.name ?? '')
        ) ?? (parsed.devicetypes ?? []).find(
          (t) => typeof t.identifier === 'string' && /iPhone/i.test(t.name ?? '')
        )
        if (iphoneType?.identifier) deviceTypeId = iphoneType.identifier
      } catch {
        // Use fallback device type identifier.
      }

      const created = await run('xcrun', ['simctl', 'create', simName, deviceTypeId, runtimeId], {
        timeoutMs: 60_000
      })
      newUdid = created.stdout.trim()
    }

    if (!newUdid) {
      throw new Error(`Failed to provision isolated iOS Simulator "${simName}"`)
    }
    resolved = { udid: newUdid, name: simName, state: 'Shutdown', isAvailable: true }
  }

  const metaPath = join(options.workspacePath, '.orca', 'simulator.json')
  try {
    makeDir(dirname(metaPath))
    writeText(
      metaPath,
      `${JSON.stringify(
        {
          udid: resolved.udid,
          name: resolved.name,
          worktree: options.workspacePath,
          templateUdid,
          updatedAt: new Date().toISOString()
        },
        null,
        2
      )}\n`
    )
    ensureWorktreeGitExclude({
      workspacePath: options.workspacePath,
      projectPath: options.projectPath,
      fileExists: checkExists,
      readFile: readText,
      writeFile: writeText,
      mkdir: makeDir
    })
  } catch {
    // Non-fatal if metadata write fails (e.g. read-only test stub).
  }

  return {
    id: resolved.udid,
    name: resolved.name,
    platform: 'ios',
    state: resolved.state === 'Booted' ? 'booted' : 'shutdown'
  }
}

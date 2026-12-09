// Управление встроенными скриптами (worktree-sim.sh, machine-slot.sh),
// чтение статуса эталона orca-base-template и глобальной очереди слотов машины.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { BUNDLED_SIM_SCRIPTS } from './bundled_scripts'
import { defaultCommandRunner, SIM_TEMPLATE_NAME, type CommandRunner } from './launcher'
import type { FlutterDevice, MachineSlotEntry, MachineSlotPoolSummary, SimActionKind, SimTemplateInfo } from './protocol'

const POOL_DEFAULTS: Array<{ pool: 'sim' | 'test' | 'analyze'; envVar: string; fallback: number; ttlSec: number }> = [
  { pool: 'sim', envVar: 'ORCA_SIM_SLOTS', fallback: 1, ttlSec: 2700 },
  { pool: 'test', envVar: 'ORCA_TEST_SLOTS', fallback: 2, ttlSec: 1200 },
  { pool: 'analyze', envVar: 'ORCA_ANALYZE_SLOTS', fallback: 2, ttlSec: 900 }
]

export function defaultScriptsDir(homeDir: string = homedir()): string {
  return join(homeDir, 'orca-plugins', 'workflow-view', 'scripts')
}

export function defaultLocksDir(homeDir: string = homedir()): string {
  return process.env.ORCA_LOCKS_DIR?.trim() || join(homeDir, 'orca-plugins', 'workflow-view', 'locks')
}

/**
 * Синхронизирует встроенные скрипты worktree-sim.sh и machine-slot.sh в общий каталог
 * ~/orca-plugins/workflow-view/scripts с правами 0755, чтобы они были доступны и из UI, и воркерам.
 */
export function syncBundledSimScripts(options: { homeDir?: string; scripts?: Record<string, string> } = {}): {
  scriptsDir: string
  updated: string[]
} {
  const scriptsDir = defaultScriptsDir(options.homeDir)
  const scripts = options.scripts ?? BUNDLED_SIM_SCRIPTS
  const updated: string[] = []

  mkdirSync(scriptsDir, { recursive: true })
  for (const [name, content] of Object.entries(scripts)) {
    const target = join(scriptsDir, name)
    let needsWrite = true
    if (existsSync(target)) {
      try {
        needsWrite = readFileSync(target, 'utf8') !== content
      } catch {
        needsWrite = true
      }
    }
    if (needsWrite) {
      writeFileSync(target, content, 'utf8')
      updated.push(name)
    }
    try {
      chmodSync(target, 0o755)
    } catch {
      // Игнорируем на ФС без POSIX-прав.
    }
  }

  return { scriptsDir, updated }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback
  const n = Number.parseInt(raw, 10)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

/** Читает актуальное состояние глобальных пулов слотов (sim / test / analyze) напрямую с диска. */
export function readMachineSlotQueue(options: {
  locksDir?: string
  homeDir?: string
  nowMs?: number
  checkPid?: (pid: number) => boolean
} = {}): MachineSlotPoolSummary[] {
  const locksDir = options.locksDir ?? defaultLocksDir(options.homeDir)
  const nowMs = options.nowMs ?? Date.now()
  const checkPid = options.checkPid ?? isPidAlive

  return POOL_DEFAULTS.map(({ pool, envVar, fallback, ttlSec }) => {
    const limit = parsePositiveInt(process.env[envVar], fallback)
    const poolDir = join(locksDir, pool)
    const holders: MachineSlotEntry[] = []

    if (existsSync(poolDir)) {
      let entries: string[] = []
      try {
        entries = readdirSync(poolDir).sort()
      } catch {
        entries = []
      }
      for (const entry of entries) {
        if (!entry.endsWith('.lock')) continue
        const lockPath = join(poolDir, entry)
        const metaPath = join(lockPath, 'meta.json')
        try {
          if (!statSync(lockPath).isDirectory() || !existsSync(metaPath)) continue
          const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
            slot?: unknown
            owner?: unknown
            mode?: unknown
            pid?: unknown
            acquiredAtMs?: unknown
            acquiredAt?: unknown
          }
          const acquiredAtMs = typeof meta.acquiredAtMs === 'number' ? meta.acquiredAtMs : 0
          const ageSec = Math.floor((nowMs - acquiredAtMs) / 1000)
          if (acquiredAtMs > 0 && ageSec > ttlSec) continue
          if (meta.mode === 'run' && typeof meta.pid === 'number' && !checkPid(meta.pid)) continue
          const owner = typeof meta.owner === 'string' && meta.owner.trim() ? meta.owner.trim() : 'unknown'
          holders.push({
            pool,
            slot: typeof meta.slot === 'number' ? meta.slot : 1,
            owner,
            ownerName: basename(owner) || owner,
            mode: typeof meta.mode === 'string' ? meta.mode : 'lease',
            ...(typeof meta.acquiredAt === 'string' ? { acquiredAt: meta.acquiredAt } : {})
          })
        } catch {
          // Пропускаем битые/удаляемые локи.
        }
      }
    }

    return {
      pool,
      limit,
      used: holders.length,
      holders
    }
  })
}

/** Определяет состояние эталонного симулятора orca-base-template по списку устройств и sim-template.json. */
export function resolveSimTemplateInfo(options: {
  allDevices: readonly FlutterDevice[]
  homeDir?: string
  fileExists?: (path: string) => boolean
  readFile?: (path: string) => string
}): SimTemplateInfo {
  const home = options.homeDir ?? homedir()
  const checkExists = options.fileExists ?? existsSync
  const readText = options.readFile ?? ((p: string) => readFileSync(p, 'utf8'))

  let savedUdid: string | null = null
  const metaPath = join(home, 'orca-plugins', 'workflow-view', 'sim-template.json')
  if (checkExists(metaPath)) {
    try {
      const parsed = JSON.parse(readText(metaPath)) as { udid?: unknown }
      if (typeof parsed?.udid === 'string' && parsed.udid.trim()) {
        savedUdid = parsed.udid.trim()
      }
    } catch {
      // Игнорируем некорректный JSON.
    }
  }

  const iosDevices = options.allDevices.filter((d) => d.platform === 'ios')
  const matched =
    (savedUdid ? iosDevices.find((d) => d.id === savedUdid) : undefined) ??
    iosDevices.find((d) => d.name === SIM_TEMPLATE_NAME) ??
    null

  if (!matched) {
    return { state: 'missing', udid: null }
  }
  return {
    state: matched.state === 'booted' ? 'booted' : 'shutdown',
    udid: matched.id
  }
}

export function simActionArgs(action: SimActionKind): string[] {
  switch (action) {
    case 'templateInit':
      return ['template-init']
    case 'templateSeal':
      return ['template-seal']
    case 'reopen':
      return ['reopen']
    case 'finish':
      return ['finish']
    case 'deleteClone':
      return ['delete', '--yes']
  }
}

export async function runWorktreeSimAction(options: {
  action: SimActionKind
  workspacePath: string | null
  homeDir?: string
  run?: CommandRunner
  skipSync?: boolean
}): Promise<{ stdout: string; stderr: string }> {
  const run = options.run ?? defaultCommandRunner
  const scriptsDir = options.skipSync
    ? defaultScriptsDir(options.homeDir)
    : syncBundledSimScripts({ homeDir: options.homeDir }).scriptsDir
  const scriptPath = join(scriptsDir, 'worktree-sim.sh')
  const args = simActionArgs(options.action)
  return run(scriptPath, args, {
    timeoutMs: 120_000,
    ...(options.workspacePath ? { cwd: options.workspacePath } : {})
  })
}

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import { BUNDLED_SIM_SCRIPTS } from './bundled_scripts'
import { readMachineSlotQueue, resolveSimTemplateInfo, simActionArgs, syncBundledSimScripts } from './sim_tools'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('BUNDLED_SIM_SCRIPTS совпадает со скриптами scripts/worktree-sim.sh и scripts/machine-slot.sh', () => {
  assert.equal(
    BUNDLED_SIM_SCRIPTS['worktree-sim.sh'],
    readFileSync(join(REPO_ROOT, 'scripts', 'worktree-sim.sh'), 'utf8')
  )
  assert.equal(
    BUNDLED_SIM_SCRIPTS['machine-slot.sh'],
    readFileSync(join(REPO_ROOT, 'scripts', 'machine-slot.sh'), 'utf8')
  )
})

test('syncBundledSimScripts разворачивает скрипты с правами 0755 и обновляет устаревшие', () => {
  const home = mkdtempSync(join(tmpdir(), 'flutter-sim-sync-'))
  try {
    const first = syncBundledSimScripts({ homeDir: home })
    assert.deepEqual(first.updated.sort(), ['machine-slot.sh', 'worktree-sim.sh'])

    const simPath = join(first.scriptsDir, 'worktree-sim.sh')
    assert.ok(existsSync(simPath))
    assert.ok((statSync(simPath).mode & 0o111) !== 0)

    const second = syncBundledSimScripts({ homeDir: home })
    assert.equal(second.updated.length, 0)

    writeFileSync(simPath, '#!/usr/bin/env bash\necho old\n', 'utf8')
    const third = syncBundledSimScripts({ homeDir: home })
    assert.deepEqual(third.updated, ['worktree-sim.sh'])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('readMachineSlotQueue читает занятые слоты и фильтрует просроченные / мёртвые PID', () => {
  const locksDir = mkdtempSync(join(tmpdir(), 'flutter-slot-q-'))
  const now = 1_700_000_000_000
  try {
    const simLock = join(locksDir, 'sim', 'slot-1.lock')
    mkdirSync(simLock, { recursive: true })
    writeFileSync(
      join(simLock, 'meta.json'),
      JSON.stringify({
        pool: 'sim',
        slot: 1,
        owner: '/worktrees/bug-123',
        mode: 'lease',
        pid: 999999,
        acquiredAtMs: now - 10_000
      })
    )

    const deadRunLock = join(locksDir, 'test', 'slot-1.lock')
    mkdirSync(deadRunLock, { recursive: true })
    writeFileSync(
      join(deadRunLock, 'meta.json'),
      JSON.stringify({
        pool: 'test',
        slot: 1,
        owner: '/worktrees/dead',
        mode: 'run',
        pid: 424242,
        acquiredAtMs: now - 5_000
      })
    )

    const expiredLock = join(locksDir, 'analyze', 'slot-1.lock')
    mkdirSync(expiredLock, { recursive: true })
    writeFileSync(
      join(expiredLock, 'meta.json'),
      JSON.stringify({
        pool: 'analyze',
        slot: 1,
        owner: '/worktrees/old',
        mode: 'lease',
        acquiredAtMs: now - 9_999_000
      })
    )

    const pools = readMachineSlotQueue({ locksDir, nowMs: now, checkPid: () => false })
    const sim = pools.find((p) => p.pool === 'sim')
    const testPool = pools.find((p) => p.pool === 'test')
    const analyze = pools.find((p) => p.pool === 'analyze')

    assert.equal(sim?.used, 1)
    assert.equal(sim?.holders[0]?.ownerName, 'bug-123')
    assert.equal(testPool?.used, 0)
    assert.equal(analyze?.used, 0)
  } finally {
    rmSync(locksDir, { recursive: true, force: true })
  }
})

test('resolveSimTemplateInfo определяет состояние orca-base-template и simActionArgs', () => {
  const missing = resolveSimTemplateInfo({
    allDevices: [{ id: 'A', name: 'iPhone 16', platform: 'ios', state: 'shutdown' }],
    fileExists: () => false
  })
  assert.deepEqual(missing, { state: 'missing', udid: null })

  const ready = resolveSimTemplateInfo({
    allDevices: [{ id: 'TPL-1', name: 'orca-base-template', platform: 'ios', state: 'shutdown' }],
    fileExists: () => false
  })
  assert.deepEqual(ready, { state: 'shutdown', udid: 'TPL-1' })

  assert.deepEqual(simActionArgs('templateInit'), ['template-init'])
  assert.deepEqual(simActionArgs('templateSeal'), ['template-seal'])
  assert.deepEqual(simActionArgs('reopen'), ['reopen'])
  assert.deepEqual(simActionArgs('finish'), ['finish'])
  assert.deepEqual(simActionArgs('deleteClone'), ['delete', '--yes'])
})

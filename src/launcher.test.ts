import { assert, test } from 'orca/testing'
import {
  buildFlutterRunCommand,
  detectLaunchStage,
  detectTerminalLaunchFailure,
  discoverLaunchProfiles,
  ensureWorktreeIosSimulator,
  filterDevicesForWorkspace,
  listAvailableDevices,
  parseJsonc,
  pickLaunchDevice,
  stripAnsiLines
} from './launcher'

test('listAvailableDevices sorts booted phones first and ignores unavailable devices', async () => {
  const devices = await listAvailableDevices(async () => ({
    stdout: JSON.stringify({
      ok: true,
      result: [
        { backend: 'ios', id: 'ipad-1', name: 'iPad Pro', state: 'shutdown', isAvailable: true },
        { backend: 'ios', id: 'iphone-off', name: 'iPhone 17', state: 'shutdown', isAvailable: true },
        { backend: 'ios', id: 'iphone-on', name: 'iPhone 18 Pro', state: 'booted', isAvailable: true },
        { backend: 'android', id: 'emulator-5554', name: 'Pixel', state: 'booted', isAvailable: true },
        { backend: 'ios', id: 'broken', name: 'Old', state: 'shutdown', isAvailable: false }
      ]
    }),
    stderr: ''
  }))

  assert.deepEqual(
    devices.map((d) => `${d.platform}:${d.id}:${d.state}`),
    [
      'ios:iphone-on:booted',
      'android:emulator-5554:booted',
      'ios:iphone-off:shutdown',
      'ios:ipad-1:shutdown'
    ]
  )
  assert.equal(pickLaunchDevice(devices, 'ios')?.id, 'iphone-on')
  assert.equal(pickLaunchDevice(devices, 'android')?.id, 'emulator-5554')
})

test('parseJsonc strips single-line, block comments and trailing commas without touching URLs', () => {
  const parsed = parseJsonc(`{
    // Dart launch config
    "version": "0.2.0",
    /* Block comment */
    "configurations": [
      {
        "name": "Dev",
        "url": "https://example.com//path",
        "args": ["--flavor", "dev",],
      },
    ]
  }`) as { configurations: Array<{ name: string; url: string; args: string[] }> }

  assert.equal(parsed.configurations.length, 1)
  assert.equal(parsed.configurations[0].name, 'Dev')
  assert.equal(parsed.configurations[0].url, 'https://example.com//path')
  assert.deepEqual(parsed.configurations[0].args, ['--flavor', 'dev'])
})

test('buildFlutterRunCommand defaults to plain flutter run with local FVM detection', () => {
  const existing = new Set(['/repo/.fvm/flutter_sdk/bin/flutter'])

  const cmd = buildFlutterRunCommand({
    workspacePath: '/repo',
    deviceId: '63139780-704C-42C4-B224-263B6525C4EB',
    fileExists: (p) => existing.has(p)
  })

  assert.equal(cmd, '.fvm/flutter_sdk/bin/flutter run -d 63139780-704C-42C4-B224-263B6525C4EB')
})

test('discoverLaunchProfiles reads .orca/flutter-annotator.json and resolves worktree placeholders and preRun', () => {
  const files: Record<string, string> = {
    '/worktree/.fvmrc': '{"flutter": "3.47.7"}',
    '/worktree/.orca/flutter-annotator.json': JSON.stringify({
      name: 'Production (Flavor A)',
      preRun: '{dart} run tool/prepare_assets.dart config/flavor_a.json',
      preRunIfMissing: 'build/generated/manifest.json',
      flutterArgs: [
        '--dart-define-from-file=config/env.json',
        '--dart-define-from-file={localOrMainRepo:config/local/secrets.json}'
      ]
    })
  }
  const existing = new Set([
    ...Object.keys(files),
    '/home/user/fvm/versions/3.47.7/bin/flutter',
    '/home/user/fvm/versions/3.47.7/bin/dart',
    '/main-repo/config/local/secrets.json'
  ])

  const profiles = discoverLaunchProfiles({
    workspacePath: '/worktree',
    projectPath: '/main-repo',
    fileExists: (p) => existing.has(p),
    readFile: (p) => files[p] ?? ''
  })

  assert.equal(profiles.length, 2)
  assert.equal(profiles[0].source, 'orca')
  assert.equal(profiles[0].name, 'Production (Flavor A)')
  assert.equal(profiles[1].source, 'default')

  const cmd = buildFlutterRunCommand({
    workspacePath: '/worktree',
    projectPath: '/main-repo',
    deviceId: 'emulator-5554',
    profile: profiles[0],
    homeDir: '/home/user',
    env: {},
    fileExists: (p) => existing.has(p),
    readFile: (p) => files[p] ?? ''
  })

  assert.equal(
    cmd,
    '/home/user/fvm/versions/3.47.7/bin/dart run tool/prepare_assets.dart config/flavor_a.json && /home/user/fvm/versions/3.47.7/bin/flutter run -d emulator-5554 --dart-define-from-file=config/env.json --dart-define-from-file=/main-repo/config/local/secrets.json'
  )

  // Once preRunIfMissing exists, preRun is skipped.
  existing.add('/worktree/build/generated/manifest.json')
  const cmdWithoutPreRun = buildFlutterRunCommand({
    workspacePath: '/worktree',
    projectPath: '/main-repo',
    deviceId: 'emulator-5554',
    profile: profiles[0],
    homeDir: '/home/user',
    env: {},
    fileExists: (p) => existing.has(p),
    readFile: (p) => files[p] ?? ''
  })
  assert.equal(
    cmdWithoutPreRun,
    '/home/user/fvm/versions/3.47.7/bin/flutter run -d emulator-5554 --dart-define-from-file=config/env.json --dart-define-from-file=/main-repo/config/local/secrets.json'
  )
})

test('discoverLaunchProfiles parses .vscode/launch.json Dart configurations and strips device flags', () => {
  const launchJson = `{
    // VS Code Flutter launch configurations
    "version": "0.2.0",
    "configurations": [
      {
        "name": "App Dev",
        "request": "launch",
        "type": "dart",
        "program": "lib/main_dev.dart",
        "args": ["--flavor", "dev", "-d", "ignored-device", "--dart-define=ENV=dev"],
      },
      {
        "name": "App Profile",
        "request": "launch",
        "type": "dart",
        "flutterMode": "profile",
        "toolArgs": ["--dart-define-from-file=\${workspaceFolder}/env.json"],
      },
      {
        "name": "Attach Only",
        "request": "attach",
        "type": "dart",
      },
      {
        "name": "Node Server",
        "request": "launch",
        "type": "node",
      }
    ]
  }`

  const files: Record<string, string> = {
    '/repo/.vscode/launch.json': launchJson
  }
  const existing = new Set(Object.keys(files))

  const profiles = discoverLaunchProfiles({
    workspacePath: '/repo',
    fileExists: (p) => existing.has(p),
    readFile: (p) => files[p] ?? ''
  })

  assert.deepEqual(
    profiles.map((p) => `${p.source}:${p.name}`),
    ['vscode:App Dev (VS Code)', 'vscode:App Profile (VS Code)', 'default:Default (flutter run)']
  )

  const devCmd = buildFlutterRunCommand({
    workspacePath: '/repo',
    deviceId: 'iphone-18',
    profile: profiles[0],
    fileExists: (p) => existing.has(p)
  })
  assert.equal(devCmd, 'flutter run -d iphone-18 -t lib/main_dev.dart --flavor dev --dart-define=ENV=dev')

  const profileCmd = buildFlutterRunCommand({
    workspacePath: '/repo',
    deviceId: 'iphone-18',
    profile: profiles[1],
    fileExists: (p) => existing.has(p)
  })
  assert.equal(profileCmd, 'flutter run -d iphone-18 --profile --dart-define-from-file=/repo/env.json')
})

test('resolveMainRepoPath and buildFlutterRunCommand fall back to main repo for gitignored dart-define files in git worktrees', () => {
  const files: Record<string, string> = {
    '/worktrees/mobile/.git': 'gitdir: /main-repo/.git/worktrees/mobile-123\n',
    '/worktrees/mobile/.vscode/launch.json': JSON.stringify({
      version: '0.2.0',
      configurations: [
        {
          name: 'App QA debug',
          request: 'launch',
          type: 'dart',
          program: 'lib/main.dart',
          flutterMode: 'debug',
          toolArgs: [
            '--dart-define-from-file=config/env.json',
            '--dart-define-from-file=config/local/credentials.json'
          ]
        },
        {
          name: 'App release',
          request: 'launch',
          type: 'dart',
          program: 'lib/main.dart',
          flutterMode: 'release'
        },
        {
          name: 'Tests current file',
          request: 'launch',
          type: 'dart',
          program: '${file}'
        },
        {
          name: 'Tests suite',
          request: 'launch',
          type: 'dart',
          program: 'test'
        }
      ]
    })
  }
  const existing = new Set([
    ...Object.keys(files),
    '/worktrees/mobile/config/env.json',
    '/main-repo/config/local/credentials.json'
  ])

  const profiles = discoverLaunchProfiles({
    workspacePath: '/worktrees/mobile',
    fileExists: (p) => existing.has(p),
    readFile: (p) => files[p] ?? ''
  })

  // Release and test configs are skipped.
  assert.deepEqual(
    profiles.map((p) => p.name),
    ['App QA debug (VS Code)', 'Default (flutter run)']
  )

  const cmd = buildFlutterRunCommand({
    workspacePath: '/worktrees/mobile',
    deviceId: 'iphone-18',
    profile: profiles[0],
    fileExists: (p) => existing.has(p),
    readFile: (p) => files[p] ?? ''
  })
  assert.equal(
    cmd,
    'flutter run -d iphone-18 -t lib/main.dart --dart-define-from-file=config/env.json --dart-define-from-file=/main-repo/config/local/credentials.json'
  )
})

test('detectTerminalLaunchFailure catches early fatal errors in flutter run output', () => {
  assert.equal(
    detectTerminalLaunchFailure('launching...\nzsh: command not found: flutter\nprompt %'),
    'zsh: command not found: flutter'
  )
  assert.equal(detectTerminalLaunchFailure('Running Xcode build...\nSyncing files...'), null)
  const lines = stripAnsiLines('\u001b[32mRunning pod install...\u001b[0m\nRunning Xcode build...\n')
  assert.deepEqual(lines, ['Running pod install...', 'Running Xcode build...'])
  assert.equal(detectLaunchStage(lines), 'Running Xcode build…')
})

test('VS Code profiles inherit preRun and preRunIfMissing from .orca/flutter-annotator.json', () => {
  const files: Record<string, string> = {
    '/worktrees/feat/.orca/flutter-annotator.json': JSON.stringify({
      name: 'Brand Prod',
      preRun: '{dart} run tool/brand/prepare_brand.dart',
      preRunIfMissing: 'build/brand/manifest.json',
      flutterArgs: ['--dart-define=ENV=prod']
    }),
    '/worktrees/feat/.vscode/launch.json': JSON.stringify({
      version: '0.2.0',
      configurations: [
        {
          name: 'QA debug',
          request: 'launch',
          type: 'dart',
          program: 'lib/main.dart',
          flutterMode: 'debug',
          toolArgs: ['--dart-define=ENABLE_QA_TOOLS=true']
        }
      ]
    })
  }
  const existing = new Set(Object.keys(files))

  const profiles = discoverLaunchProfiles({
    workspacePath: '/worktrees/feat',
    fileExists: (p) => existing.has(p),
    readFile: (p) => files[p] ?? ''
  })

  const vscodeProfile = profiles.find((p) => p.source === 'vscode')
  assert.ok(vscodeProfile)
  assert.equal(vscodeProfile.preRun, '{dart} run tool/brand/prepare_brand.dart')
  assert.equal(vscodeProfile.preRunIfMissing, 'build/brand/manifest.json')

  const cmd = buildFlutterRunCommand({
    workspacePath: '/worktrees/feat',
    deviceId: 'iphone-18',
    profile: vscodeProfile,
    fileExists: (p) => existing.has(p),
    readFile: (p) => files[p] ?? ''
  })
  assert.equal(
    cmd,
    'dart run tool/brand/prepare_brand.dart && flutter run -d iphone-18 -t lib/main.dart --dart-define=ENABLE_QA_TOOLS=true'
  )
})

test('filterDevicesForWorkspace hides template and foreign worktree clones, pinning own clone first', () => {
  const all = [
    { id: 'tpl-1', name: 'orca-base-template', platform: 'ios' as const, state: 'shutdown' as const },
    { id: 'other-wt', name: 'orca-wt-YCLMOBI-397', platform: 'ios' as const, state: 'booted' as const },
    { id: 'shared-1', name: 'iPhone 18 Pro', platform: 'ios' as const, state: 'booted' as const },
    { id: 'own-wt', name: 'orca-wt-YCLMOBI-396', platform: 'ios' as const, state: 'shutdown' as const },
    { id: 'emu-1', name: 'Pixel', platform: 'android' as const, state: 'booted' as const }
  ]

  const scoped = filterDevicesForWorkspace(all, {
    workspacePath: '/wt/YCLMOBI-396'
  })

  assert.equal(scoped.worktreeDeviceId, 'own-wt')
  assert.deepEqual(
    scoped.devices.map((d) => d.id),
    ['own-wt', 'shared-1', 'emu-1']
  )
})

test('ensureWorktreeIosSimulator clones sealed orca-base-template, writes metadata and reuses on next call', async () => {
  const files = new Map<string, string>([
    ['/home/orca-plugins/workflow-view/sim-template.json', JSON.stringify({ udid: 'tpl-udid', name: 'orca-base-template' })],
    ['/wt/YCLMOBI-396/.git', 'gitdir: /main-repo/.git/worktrees/YCLMOBI-396\n'],
    ['/main-repo/.git', '']
  ])
  const clonedCalls: string[] = []
  let devicesState: Array<{ udid: string; name: string; state: string; isAvailable: boolean }> = [
    { udid: 'tpl-udid', name: 'orca-base-template', state: 'Shutdown', isAvailable: true }
  ]

  const run = async (cmd: string, args: string[]) => {
    if (cmd === 'xcrun' && args[1] === 'list' && args[2] === 'devices') {
      return { stdout: JSON.stringify({ devices: { ios: devicesState } }), stderr: '' }
    }
    if (cmd === 'xcrun' && args[1] === 'clone') {
      clonedCalls.push(args.join(' '))
      devicesState = [
        ...devicesState,
        { udid: 'clone-396', name: args[3], state: 'Shutdown', isAvailable: true }
      ]
      return { stdout: 'clone-396\n', stderr: '' }
    }
    return { stdout: '', stderr: '' }
  }

  const first = await ensureWorktreeIosSimulator({
    workspacePath: '/wt/YCLMOBI-396',
    homeDir: '/home',
    run,
    fileExists: (p) => files.has(p),
    readFile: (p) => files.get(p) ?? '',
    writeFile: (p, content) => {
      files.set(p, content)
    },
    mkdir: () => undefined
  })

  assert.equal(first.id, 'clone-396')
  assert.equal(first.name, 'orca-wt-YCLMOBI-396')
  assert.equal(clonedCalls.length, 1)
  assert.equal(clonedCalls[0], 'simctl clone tpl-udid orca-wt-YCLMOBI-396')
  assert.ok(files.get('/wt/YCLMOBI-396/.orca/simulator.json')?.includes('"udid": "clone-396"'))
  assert.ok(files.get('/main-repo/.git/info/exclude')?.includes('.orca/simulator.json'))

  // Second call reuses the persisted UDID without cloning again.
  const second = await ensureWorktreeIosSimulator({
    workspacePath: '/wt/YCLMOBI-396',
    homeDir: '/home',
    run,
    fileExists: (p) => files.has(p),
    readFile: (p) => files.get(p) ?? '',
    writeFile: (p, content) => {
      files.set(p, content)
    },
    mkdir: () => undefined
  })
  assert.equal(second.id, 'clone-396')
  assert.equal(clonedCalls.length, 1)

  // Refuses cloning when the reference template is Booted.
  devicesState = [{ udid: 'tpl-udid', name: 'orca-base-template', state: 'Booted', isAvailable: true }]
  await assert.rejects(
    () =>
      ensureWorktreeIosSimulator({
        workspacePath: '/wt/YCLMOBI-999',
        homeDir: '/home',
        run,
        fileExists: (p) => files.has(p),
        readFile: (p) => files.get(p) ?? '',
        writeFile: () => undefined,
        mkdir: () => undefined
      }),
    /orca-base-template.*Booted/
  )
})

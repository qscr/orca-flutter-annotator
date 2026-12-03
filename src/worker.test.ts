import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { AnnotatorSnapshot } from './protocol'
import type { WebSocketLike } from './vm_service'
import { createWorkerActivator } from './worker'

class StubVmSocket implements WebSocketLike {
  readyState = 0
  private listeners = new Map<string, Set<(event: unknown) => void>>()

  constructor() {
    queueMicrotask(() => {
      this.readyState = 1
      this.emit('open', {})
    })
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  send(data: string): void {
    const req = JSON.parse(data) as { id: string; method: string }
    let result: unknown = { type: 'Success' }
    if (req.method === 'getVM') {
      result = { isolates: [{ id: 'isolates/main', name: 'main' }] }
    } else if (req.method === 'getIsolate') {
      result = { id: 'isolates/main', name: 'main', extensionRPCs: ['ext.flutter.inspector.show'] }
    } else if (req.method === 'ext.flutter.inspector.getSelectedSummaryWidget') {
      result = {
        result: {
          description: 'ServiceRow',
          widgetRuntimeType: 'ServiceRow',
          valueId: 'v1',
          createdByLocalProject: true,
          creationLocation: {
            file: 'file:///repo/lib/features/services/service_row.dart',
            line: 25,
            column: 10
          }
        }
      }
    } else if (req.method === 'ext.flutter.inspector.getSelectedWidget') {
      result = { result: { description: 'Text', textPreview: 'Haircut', valueId: 'v2' } }
    } else if (req.method === 'ext.flutter.inspector.getParentChain') {
      result = {
        result: [
          {
            node: {
              description: 'ServicesPage',
              createdByLocalProject: true,
              creationLocation: {
                file: 'file:///repo/lib/features/services/services_page.dart',
                line: 14,
                column: 6
              }
            }
          },
          {
            node: {
              description: 'ServiceRow',
              createdByLocalProject: true,
              creationLocation: {
                file: 'file:///repo/lib/features/services/service_row.dart',
                line: 25,
                column: 10
              }
            }
          }
        ]
      }
    }
    queueMicrotask(() => {
      this.emit('message', { data: JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) })
    })
  }

  close(): void {
    this.readyState = 3
    this.emit('close', {})
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event)
    }
  }
}

test('worker puts selected widget into draft, allows switching parent, committing and sending', async () => {
  let copiedText = ''
  const host = mockHost({
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-1',
        branch: 'main',
        displayName: 'my-flutter-app',
        terminals: [
          { id: 'term-flutter', title: 'flutter run' },
          { id: 'term-agent', title: 'Claude Code' }
        ]
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-1',
            kind: 'worktree',
            name: 'my-flutter-app',
            path: '/repo',
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'agents.list': {
        agents: [
          {
            terminalId: 'term-agent',
            title: 'Claude Code',
            agent: 'claude',
            state: 'waiting',
            stateStartedAt: 1
          }
        ]
      },
      'terminal.read': {
        lines: [
          'Launching lib/main.dart on iPhone 16 Pro in debug mode...',
          'A Dart VM Service on iPhone 16 Pro is available at: http://127.0.0.1:54321/secret=/'
        ],
        truncated: false
      },
      'terminal.sendText': { accepted: true },
      'statusBar.update': { ok: true }
    }
  })

  const activator = createWorkerActivator({
    createSocket: () => new StubVmSocket(),
    copyToClipboard: (text) => {
      copiedText = text
      return true
    },
    fileExists: () => false,
    runCommand: async () => ({ stdout: '{"ok":true,"result":[]}', stderr: '' })
  })

  const worker = await mountWorker({ default: activator }, { host })

  const discovered = (await worker.request('annotator.discover')) as AnnotatorSnapshot
  assert.equal(discovered.status, 'connected')

  await worker.request('annotator.setInspect', { enabled: true })

  // Capturing puts the widget into the draft rather than the annotations list.
  const captured = (await worker.request('annotator.captureCurrent')) as AnnotatorSnapshot
  assert.equal(captured.annotations.length, 0)
  assert.equal(captured.draft?.widgetName, 'ServiceRow')
  assert.deepEqual(
    captured.draft?.candidates.map((c) => c.widgetName),
    ['ServiceRow', 'ServicesPage']
  )

  // Type feedback and switch to parent widget ServicesPage — feedback is preserved.
  await worker.request('annotator.updateDraft', { feedback: 'Reduce price font size' })
  const switched = (await worker.request('annotator.updateDraft', {
    selectedCandidateIndex: 1
  })) as AnnotatorSnapshot
  assert.equal(switched.draft?.widgetName, 'ServicesPage')
  assert.equal(switched.draft?.location?.line, 14)
  assert.equal(switched.draft?.feedback, 'Reduce price font size')

  // Commit draft -> moves to annotations list, clears draft.
  const committed = (await worker.request('annotator.commitDraft')) as AnnotatorSnapshot
  assert.equal(committed.draft, null)
  assert.equal(committed.annotations.length, 1)
  assert.equal(committed.annotations[0].widgetName, 'ServicesPage')

  const copied = (await worker.request('annotator.copyMarkdown')) as { markdown: string; copied: boolean }
  assert.equal(copied.copied, true)
  assert.equal(copiedText.includes('lib/features/services/services_page.dart:14:6'), true)
  assert.equal(copiedText.includes('Reduce price font size'), true)

  const sent = (await worker.request('annotator.sendToAgent', {
    terminalId: 'term-agent',
    clearAfterSend: true
  })) as { sent: boolean; snapshot: AnnotatorSnapshot }
  assert.equal(sent.sent, true)
  assert.equal(sent.snapshot.annotations.length, 0)

  // Direct send from draft without committing to the list.
  await worker.request('annotator.captureCurrent')
  await worker.request('annotator.updateDraft', { feedback: 'Quick fix' })
  const sentDraft = (await worker.request('annotator.sendDraft', {
    terminalId: 'term-agent'
  })) as { sent: boolean; snapshot: AnnotatorSnapshot }
  assert.equal(sentDraft.sent, true)
  assert.equal(sentDraft.snapshot.draft, null)
  assert.deepEqual(worker.refusals, [])

  await worker.deactivate()
})

test('worker restores saved annotations from storage on annotator.state', async () => {
  const host = mockHost({
    storage: {
      vmServiceUrl: 'ws://127.0.0.1:54321/abc=/ws',
      annotations: [
        {
          id: 'ann_saved',
          widgetName: 'FilledButton',
          location: { file: 'file:///repo/lib/home.dart', line: 10, column: 4 },
          textPreview: 'Book now',
          widgetPath: ['HomePage', 'FilledButton'],
          intent: 'change',
          feedback: 'Test tweak',
          createdAt: 1
        }
      ]
    }
  })

  const worker = await mountWorker(
    {
      default: createWorkerActivator({
        fileExists: () => false,
        runCommand: async () => ({ stdout: '{"ok":true,"result":[]}', stderr: '' })
      })
    },
    { host }
  )
  const state = (await worker.request('annotator.state')) as AnnotatorSnapshot
  assert.equal(state.annotations.length, 1)
  assert.equal(state.annotations[0].widgetName, 'FilledButton')
  assert.equal(state.vmServiceUrl, 'ws://127.0.0.1:54321/abc=/ws')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('worker launches flutter run with discovered launch profile and auto-connects when VM Service appears', async () => {
  const ranCommands: string[] = []
  let createdCommand = ''
  const host = mockHost({
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-1',
        branch: 'main',
        displayName: 'my-flutter-app',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-1',
            kind: 'worktree',
            name: 'my-flutter-app',
            path: '/repo',
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'agents.list': { agents: [] },
      'terminal.create': (params: { command?: string }) => {
        createdCommand = params.command ?? ''
        return { terminalId: 'term-launched' }
      },
      'terminal.read': {
        lines: ['A Dart VM Service on Android is available at: http://127.0.0.1:55555/tok=/'],
        truncated: false
      },
      'terminal.sendText': { accepted: true },
      'statusBar.update': { ok: true }
    }
  })

  const vscodeLaunch = JSON.stringify({
    version: '0.2.0',
    configurations: [
      {
        name: 'Staging',
        request: 'launch',
        type: 'dart',
        program: 'lib/main_staging.dart',
        args: ['--flavor', 'staging']
      }
    ]
  })

  const activator = createWorkerActivator({
    createSocket: () => new StubVmSocket(),
    pollIntervalMs: 15,
    maxPollAttempts: 5,
    fileExists: (p) => p === '/repo/.fvm/flutter_sdk/bin/flutter' || p === '/repo/.vscode/launch.json',
    readFile: (p) => (p === '/repo/.vscode/launch.json' ? vscodeLaunch : ''),
    runCommand: async (cmd, args) => {
      ranCommands.push([cmd, ...args].join(' '))
      if (args[1] === 'devices') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: [{ backend: 'android', id: 'emulator-5554', name: 'Pixel', state: 'booted', isAvailable: true }]
          }),
          stderr: ''
        }
      }
      return {
        stdout: JSON.stringify({ ok: true, result: { attached: true, info: { serial: 'emulator-5554' } } }),
        stderr: ''
      }
    }
  })

  const worker = await mountWorker({ default: activator }, { host })
  const launched = (await worker.request('annotator.launch', {
    platform: 'android',
    profileId: 'vscode:staging'
  })) as AnnotatorSnapshot
  assert.equal(launched.launching, true)
  assert.equal(launched.flutterTerminalId, 'term-launched')
  assert.equal(
    createdCommand,
    '.fvm/flutter_sdk/bin/flutter run -d emulator-5554 -t lib/main_staging.dart --flavor staging'
  )
  assert.equal(ranCommands.some((c) => c.includes('emulator attach emulator-5554')), true)

  await new Promise((r) => setTimeout(r, 80))
  const afterConnect = (await worker.request('annotator.state')) as AnnotatorSnapshot
  assert.equal(afterConnect.status, 'connected')
  assert.equal(afterConnect.launching, false)
  assert.equal(afterConnect.vmServiceUrl, 'ws://127.0.0.1:55555/tok=/ws')

  await worker.request('annotator.flutterControl', { action: 'reload' })
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('worker maintains completely isolated context per worktree', async () => {
  let activeWorkspaceId: 'ws-a' | 'ws-b' = 'ws-a'

  const host = mockHost({
    results: {
      'workspace.readContext': () =>
        activeWorkspaceId === 'ws-a'
          ? {
              workspaceId: 'ws-a',
              branch: 'feature-a',
              displayName: 'app-a',
              terminals: [
                { id: 'term-flutter-a', title: 'flutter run (iPhone A)' },
                { id: 'term-agent-a', title: 'Claude A' }
              ]
            }
          : {
              workspaceId: 'ws-b',
              branch: 'feature-b',
              displayName: 'app-b',
              terminals: [{ id: 'term-agent-b', title: 'Codex B' }]
            },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-a',
            kind: 'worktree',
            name: 'app-a',
            path: '/repo-a',
            branch: 'feature-a',
            hostId: 'local'
          },
          {
            id: 'ws-b',
            kind: 'worktree',
            name: 'app-b',
            path: '/repo-b',
            branch: 'feature-b',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'agents.list': (params?: { workspaceId?: string }) =>
        params?.workspaceId === 'ws-b'
          ? {
              agents: [
                {
                  terminalId: 'term-agent-b',
                  title: 'Codex B',
                  agent: 'codex',
                  state: 'waiting',
                  stateStartedAt: 1
                }
              ]
            }
          : {
              agents: [
                {
                  terminalId: 'term-agent-a',
                  title: 'Claude A',
                  agent: 'claude',
                  state: 'waiting',
                  stateStartedAt: 1
                }
              ]
            },
      'terminal.read': (params: { terminalId: string }) =>
        params.terminalId === 'term-flutter-a'
          ? {
              lines: ['A Dart VM Service on iPhone A is available at: http://127.0.0.1:51001/a=/'],
              truncated: false
            }
          : { lines: [], truncated: false },
      'terminal.sendText': { accepted: true },
      'statusBar.update': { ok: true }
    }
  })

  const activator = createWorkerActivator({
    createSocket: () => new StubVmSocket(),
    fileExists: (p) => p === '/repo-a/.orca/flutter-annotator.json',
    readFile: (p) =>
      p === '/repo-a/.orca/flutter-annotator.json'
        ? JSON.stringify({ profiles: [{ id: 'dev-a', name: 'Dev A', program: 'lib/main_a.dart' }] })
        : '',
    runCommand: async () => ({ stdout: '{"ok":true,"result":[]}', stderr: '' })
  })

  const worker = await mountWorker({ default: activator }, { host })

  // Worktree A: discover, connect, capture draft, commit annotation, capture another draft.
  const stateA1 = (await worker.request('annotator.discover')) as AnnotatorSnapshot
  assert.equal(stateA1.workspaceId, 'ws-a')
  assert.equal(stateA1.status, 'connected')
  assert.equal(stateA1.vmServiceUrl, 'ws://127.0.0.1:51001/a=/ws')
  assert.equal(stateA1.flutterTerminalId, 'term-flutter-a')
  assert.equal(stateA1.launchProfiles[0]?.id, 'orca:dev-a')

  await worker.request('annotator.captureCurrent')
  await worker.request('annotator.commitDraft', { feedback: 'Fix padding in A' })
  await worker.request('annotator.captureCurrent')
  await worker.request('annotator.updateDraft', { feedback: 'Unsaved draft in A' })

  // Switch to Worktree B: starts completely clean and disconnected.
  activeWorkspaceId = 'ws-b'
  const stateB = (await worker.request('annotator.state')) as AnnotatorSnapshot
  assert.equal(stateB.workspaceId, 'ws-b')
  assert.equal(stateB.workspacePath, '/repo-b')
  assert.equal(stateB.status, 'disconnected')
  assert.equal(stateB.vmServiceUrl, '')
  assert.equal(stateB.flutterTerminalId, null)
  assert.equal(stateB.draft, null)
  assert.equal(stateB.annotations.length, 0)
  assert.equal(stateB.launchProfiles[0]?.id, 'default')
  assert.deepEqual(
    stateB.targets.map((t) => t.terminalId),
    ['term-agent-b']
  )

  // Connect Worktree B to its own VM Service and save its own annotation.
  const stateBConnected = (await worker.request('annotator.connect', {
    url: 'http://127.0.0.1:52002/b=/'
  })) as AnnotatorSnapshot
  assert.equal(stateBConnected.status, 'connected')
  assert.equal(stateBConnected.vmServiceUrl, 'ws://127.0.0.1:52002/b=/ws')
  await worker.request('annotator.captureCurrent')
  await worker.request('annotator.commitDraft', { feedback: 'Fix color in B' })

  // A late debounced draft edit explicitly tagged with ws-a updates ws-a without touching ws-b.
  await worker.request('annotator.updateDraft', {
    feedback: 'Updated late draft in A',
    workspaceId: 'ws-a'
  })
  const stateBAfterLateEdit = (await worker.request('annotator.state')) as AnnotatorSnapshot
  assert.equal(stateBAfterLateEdit.draft, null)
  assert.equal(stateBAfterLateEdit.annotations.length, 1)
  assert.equal(stateBAfterLateEdit.annotations[0].feedback, 'Fix color in B')

  // Switch back to Worktree A: connection, draft, annotations, terminal, and profiles are intact.
  activeWorkspaceId = 'ws-a'
  const stateA2 = (await worker.request('annotator.state')) as AnnotatorSnapshot
  assert.equal(stateA2.workspaceId, 'ws-a')
  assert.equal(stateA2.status, 'connected')
  assert.equal(stateA2.vmServiceUrl, 'ws://127.0.0.1:51001/a=/ws')
  assert.equal(stateA2.flutterTerminalId, 'term-flutter-a')
  assert.equal(stateA2.annotations.length, 1)
  assert.equal(stateA2.annotations[0].feedback, 'Fix padding in A')
  assert.equal(stateA2.draft?.feedback, 'Updated late draft in A')
  assert.equal(stateA2.launchProfiles[0]?.id, 'orca:dev-a')
  assert.deepEqual(
    stateA2.targets.map((t) => t.terminalId),
    ['term-agent-a', 'term-flutter-a']
  )

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('worker discovers Workflow templates and sends annotations via prefill and run modes', async () => {
  const prefillPayloads: Array<{ templateId: string; objective: string; description: string }> = []
  const instantiatePayloads: Array<{ templateId: string; objective: string; description: string; worktreeName?: string }> = []

  const host = mockHost({
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-wf',
        branch: 'mobile',
        displayName: 'mobile',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-wf',
            kind: 'worktree',
            name: 'mobile',
            projectId: 'proj-1',
            path: '/repo-wt',
            branch: 'mobile',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'project.list': {
        projects: [{ id: 'proj-1', name: 'my-app', kind: 'git', hostId: 'local', path: '/repo' }],
        truncated: false
      },
      'agents.list': { agents: [] },
      'statusBar.update': { ok: true }
    }
  })

  const activator = createWorkerActivator({
    createSocket: () => new StubVmSocket(),
    fileExists: () => false,
    runCommand: async () => ({ stdout: '{"ok":true,"result":[]}', stderr: '' }),
    workflowClient: {
      async fetchStatus(projectPath) {
        assert.equal(projectPath, '/repo')
        return {
          available: true,
          defaultAgent: 'claude',
          templates: [{ id: 'bugfix', title: 'Bugfix', source: 'library', missingWorkers: [] }]
        }
      },
      async prefill(input) {
        prefillPayloads.push({
          templateId: input.templateId,
          objective: input.objective,
          description: input.description
        })
        return { ok: true }
      },
      async instantiate(input) {
        instantiatePayloads.push({
          templateId: input.templateId,
          objective: input.objective,
          description: input.description,
          worktreeName: input.worktreeName
        })
        return { ok: true, jobId: 'job_99' }
      }
    }
  })

  const worker = await mountWorker({ default: activator }, { host })
  const state = (await worker.request('annotator.state')) as AnnotatorSnapshot
  assert.equal(state.workflowAvailable, true)
  assert.equal(state.workflowTemplates.length, 1)
  assert.equal(state.workflowTemplates[0].id, 'bugfix')

  await worker.request('annotator.connect', { url: 'http://127.0.0.1:54321/tok=/' })
  await worker.request('annotator.captureCurrent')
  await worker.request('annotator.commitDraft', { feedback: 'Tighten row padding' })

  const prefilled = (await worker.request('annotator.startWorkflow', {
    templateId: 'bugfix',
    source: 'library',
    mode: 'prefill'
  })) as { ok: boolean; snapshot: AnnotatorSnapshot }
  assert.equal(prefilled.ok, true)
  assert.equal(prefilled.snapshot.annotations.length, 1)
  assert.equal(prefillPayloads.length, 1)
  assert.equal(prefillPayloads[0].description.includes('Tighten row padding'), true)

  const started = (await worker.request('annotator.startWorkflow', {
    templateId: 'bugfix',
    source: 'library',
    mode: 'run',
    worktreeName: 'fix-row-padding'
  })) as { ok: boolean; jobId?: string; snapshot: AnnotatorSnapshot }
  assert.equal(started.ok, true)
  assert.equal(started.jobId, 'job_99')
  assert.equal(started.snapshot.annotations.length, 0)
  assert.equal(instantiatePayloads.length, 1)
  assert.equal(instantiatePayloads[0].worktreeName, 'fix-row-padding')
  assert.equal(instantiatePayloads[0].description.includes('ServiceRow'), true)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

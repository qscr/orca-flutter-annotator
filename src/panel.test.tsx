import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { AnnotatorSnapshot } from './protocol'

test('panel shows draft card on widget selection, switches parent, commits and sends feedback', async () => {
  let snapshot: AnnotatorSnapshot = {
    status: 'connected',
    vmServiceUrl: 'ws://127.0.0.1:54321/tok=/ws',
    isolateName: 'main',
    inspecting: false,
    launching: false,
    launchMessage: null,
    launchLogs: [],
    activeDevice: null,
    flutterTerminalId: null,
    lastError: null,
    draft: null,
    annotations: [],
    targets: [
      {
        terminalId: 'term-agent',
        label: 'Codex (waiting)',
        agent: 'codex',
        state: 'waiting'
      }
    ],
    devices: [
      { id: 'iphone-18', name: 'iPhone 18 Pro', platform: 'ios', state: 'booted' },
      { id: 'emulator-5554', name: 'Pixel', platform: 'android', state: 'booted' }
    ],
    launchProfiles: [{ id: 'default', name: 'Default (flutter run)', source: 'default' }],
    workflowAvailable: false,
    workflowTemplates: [],
    workflowDefaultAgent: null,
    workspaceId: 'ws-1',
    workspacePath: '/repo'
  }

  let sentTo: string | null = null

  const host = mockHost({
    requests: {
      'annotator.state': () => snapshot,
      'annotator.setInspect': ({ enabled }) => {
        snapshot = { ...snapshot, inspecting: enabled }
        return snapshot
      },
      'annotator.updateDraft': ({ intent, feedback, selectedCandidateIndex }) => {
        if (!snapshot.draft) return snapshot
        const next = {
          ...snapshot.draft,
          intent: intent ?? snapshot.draft.intent,
          feedback: feedback !== undefined ? feedback : snapshot.draft.feedback
        }
        if (typeof selectedCandidateIndex === 'number' && snapshot.draft.candidates[selectedCandidateIndex]) {
          const chosen = snapshot.draft.candidates[selectedCandidateIndex]
          next.selectedCandidateIndex = selectedCandidateIndex
          next.widgetName = chosen.widgetName
          next.location = chosen.location
          next.widgetPath = chosen.widgetPath
        }
        snapshot = { ...snapshot, draft: next }
        return snapshot
      },
      'annotator.commitDraft': (input?: { intent?: 'change' | 'question'; feedback?: string }) => {
        if (!snapshot.draft) return snapshot
        snapshot = {
          ...snapshot,
          annotations: [
            ...snapshot.annotations,
            {
              id: 'ann_1',
              widgetName: snapshot.draft.widgetName,
              location: snapshot.draft.location,
              textPreview: snapshot.draft.textPreview,
              widgetPath: snapshot.draft.widgetPath,
              intent: input?.intent ?? snapshot.draft.intent,
              feedback: input?.feedback !== undefined ? input.feedback : snapshot.draft.feedback,
              createdAt: 1
            }
          ],
          draft: null
        }
        return snapshot
      },
      'annotator.sendToAgent': ({ terminalId }) => {
        sentTo = terminalId
        snapshot = { ...snapshot, annotations: [], inspecting: false }
        return { sent: true, markdown: '## Flutter Design Feedback', snapshot }
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ type: 'EmptyState' }))

  await view.press({ text: 'Annotate widget' })
  assert.ok(view.find({ text: 'Stop annotating' }))

  // Tapping on simulator opens the draft card (annotations list remains empty).
  snapshot = {
    ...snapshot,
    draft: {
      widgetName: 'Text',
      location: { file: 'file:///repo/lib/features/home/footer.dart', line: 24, column: 10 },
      textPreview: 'Book now',
      widgetPath: ['HomePage', 'FilledButton', 'Text'],
      candidates: [
        {
          widgetName: 'Text',
          location: { file: 'file:///repo/lib/features/home/footer.dart', line: 24, column: 10 },
          createdByLocalProject: true,
          widgetPath: ['HomePage', 'FilledButton', 'Text']
        },
        {
          widgetName: 'FilledButton',
          location: { file: 'file:///repo/lib/features/home/footer.dart', line: 12, column: 6 },
          createdByLocalProject: true,
          widgetPath: ['HomePage', 'FilledButton']
        }
      ],
      selectedCandidateIndex: 0,
      intent: 'change',
      feedback: ''
    }
  }
  await view.post('annotator.changed', snapshot)
  assert.ok(view.find({ text: 'lib/features/home/footer.dart:24:10' }))

  // Switch draft to parent FilledButton and add feedback.
  await view.select({ label: 'Widget or parent' }, '1')
  assert.ok(view.find({ text: 'lib/features/home/footer.dart:12:6' }))

  await view.type({ label: 'Feedback for selected widget' }, 'Round corners to 16px')
  await view.press({ text: 'Add' })
  assert.equal(snapshot.annotations[0]?.feedback, 'Round corners to 16px')

  assert.ok(view.find({ text: 'Send to agent' }))
  await view.press({ text: 'Send to agent' })

  assert.equal(sentTo, 'term-agent')
  assert.ok(view.find({ type: 'EmptyState' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('panel isolates local draft feedback and manual URL across worktrees', async () => {
  const snapshotsByWorkspace: Record<string, AnnotatorSnapshot> = {
    'ws-1': {
      status: 'connected',
      vmServiceUrl: 'ws://127.0.0.1:51111/ws1=/ws',
      isolateName: 'main',
      inspecting: true,
      launching: false,
      launchMessage: null,
      launchLogs: [],
      activeDevice: null,
      flutterTerminalId: 'term-flutter-1',
      lastError: null,
      draft: {
        widgetName: 'HeaderTitle',
        location: { file: 'file:///repo-a/lib/header.dart', line: 10, column: 4 },
        widgetPath: ['HomePage', 'HeaderTitle'],
        candidates: [
          {
            widgetName: 'HeaderTitle',
            location: { file: 'file:///repo-a/lib/header.dart', line: 10, column: 4 },
            createdByLocalProject: true,
            widgetPath: ['HomePage', 'HeaderTitle']
          }
        ],
        selectedCandidateIndex: 0,
        intent: 'change',
        feedback: ''
      },
      annotations: [],
      targets: [{ terminalId: 'term-agent-1', label: 'Agent 1', agent: 'claude', state: 'waiting' }],
      devices: [],
      launchProfiles: [{ id: 'default', name: 'Default (flutter run)', source: 'default' }],
      workflowAvailable: false,
      workflowTemplates: [],
      workflowDefaultAgent: null,
      workspaceId: 'ws-1',
      workspacePath: '/repo-a'
    },
    'ws-2': {
      status: 'disconnected',
      vmServiceUrl: '',
      isolateName: null,
      inspecting: false,
      launching: false,
      launchMessage: null,
      launchLogs: [],
      activeDevice: null,
      flutterTerminalId: null,
      lastError: null,
      draft: {
        widgetName: 'FooterButton',
        location: { file: 'file:///repo-b/lib/footer.dart', line: 22, column: 6 },
        widgetPath: ['CheckoutPage', 'FooterButton'],
        candidates: [
          {
            widgetName: 'FooterButton',
            location: { file: 'file:///repo-b/lib/footer.dart', line: 22, column: 6 },
            createdByLocalProject: true,
            widgetPath: ['CheckoutPage', 'FooterButton']
          }
        ],
        selectedCandidateIndex: 0,
        intent: 'change',
        feedback: ''
      },
      annotations: [],
      targets: [],
      devices: [],
      launchProfiles: [{ id: 'default', name: 'Default (flutter run)', source: 'default' }],
      workflowAvailable: false,
      workflowTemplates: [],
      workflowDefaultAgent: null,
      workspaceId: 'ws-2',
      workspacePath: '/repo-b'
    }
  }

  let activeWs: 'ws-1' | 'ws-2' = 'ws-1'
  const committedByWs: Record<string, string> = {}

  const host = mockHost({
    requests: {
      'annotator.state': () => snapshotsByWorkspace[activeWs],
      'annotator.updateDraft': ({ feedback, workspaceId }) => {
        const key = workspaceId ?? activeWs
        const snap = snapshotsByWorkspace[key]
        if (snap?.draft && feedback !== undefined) {
          snapshotsByWorkspace[key] = { ...snap, draft: { ...snap.draft, feedback } }
        }
        return snapshotsByWorkspace[key]
      },
      'annotator.commitDraft': (input?: { feedback?: string }) => {
        const snap = snapshotsByWorkspace[activeWs]
        committedByWs[activeWs] = input?.feedback ?? snap.draft?.feedback ?? ''
        snapshotsByWorkspace[activeWs] = { ...snap, draft: null }
        return snapshotsByWorkspace[activeWs]
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'lib/header.dart:10:4' }))

  // Type into ws-1 draft without waiting for debounce.
  await view.type({ label: 'Feedback for selected widget' }, 'Worktree 1 note')

  // Switch to ws-2: draft feedback from ws-1 must not leak into ws-2.
  activeWs = 'ws-2'
  await view.post('annotator.changed', snapshotsByWorkspace['ws-2'])
  assert.ok(view.find({ text: 'lib/footer.dart:22:6' }))
  await view.type({ label: 'Feedback for selected widget' }, 'Worktree 2 note')
  await view.press({ text: 'Add' })
  assert.equal(committedByWs['ws-2'], 'Worktree 2 note')

  // Switch back to ws-1: unsent local draft text from ws-1 is still preserved.
  activeWs = 'ws-1'
  await view.post('annotator.changed', snapshotsByWorkspace['ws-1'])
  assert.ok(view.find({ text: 'lib/header.dart:10:4' }))
  await view.press({ text: 'Add' })
  assert.equal(committedByWs['ws-1'], 'Worktree 1 note')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('panel shows Workflow pipeline controls when workflow plugin is available and launches runs', async () => {
  let snapshot: AnnotatorSnapshot = {
    status: 'connected',
    vmServiceUrl: 'ws://127.0.0.1:54321/tok=/ws',
    isolateName: 'main',
    inspecting: false,
    launching: false,
    launchMessage: null,
    launchLogs: [],
    activeDevice: null,
    flutterTerminalId: null,
    lastError: null,
    draft: null,
    annotations: [
      {
        id: 'ann_1',
        widgetName: 'FilledButton',
        location: { file: 'file:///repo/lib/home.dart', line: 15, column: 4 },
        widgetPath: ['HomePage', 'FilledButton'],
        intent: 'change',
        feedback: 'Increase corner radius',
        createdAt: 1
      }
    ],
    targets: [],
    devices: [],
    launchProfiles: [{ id: 'default', name: 'Default (flutter run)', source: 'default' }],
    workflowAvailable: true,
    workflowTemplates: [
      { id: 'bugfix', title: 'Bugfix', source: 'library', missingWorkers: [] },
      { id: 'main', title: 'Development', source: 'project', missingWorkers: [] }
    ],
    workflowDefaultAgent: 'claude',
    workspaceId: 'ws-wf',
    workspacePath: '/repo'
  }

  const calls: Array<{ templateId: string; source: string; mode: string; objective?: string }> = []

  const host = mockHost({
    requests: {
      'annotator.state': () => snapshot,
      'annotator.startWorkflow': (input) => {
        calls.push({
          templateId: input.templateId,
          source: input.source,
          mode: input.mode,
          objective: input.objective
        })
        if (input.mode === 'run') {
          snapshot = { ...snapshot, annotations: [] }
        }
        return { ok: true, mode: input.mode, jobId: input.mode === 'run' ? 'job_1' : undefined, snapshot }
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Start Workflow' }))
  assert.ok(view.find({ text: 'Open in Workflow' }))

  await view.select({ label: 'Workflow template' }, 'project:main')
  await view.type({ label: 'Objective (optional)' }, 'Polish home CTA')
  await view.press({ text: 'Open in Workflow' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].mode, 'prefill')
  assert.equal(calls[0].templateId, 'main')
  assert.equal(calls[0].source, 'project')
  assert.equal(calls[0].objective, 'Polish home CTA')

  await view.press({ text: 'Start Workflow' })
  assert.equal(calls.length, 2)
  assert.equal(calls[1].mode, 'run')
  assert.ok(view.find({ type: 'EmptyState' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('panel shows launch console with error logs and Copy/Refresh actions when launch fails', async () => {
  let copiedLogs = false
  let refreshedLogs = false
  const snapshot: AnnotatorSnapshot = {
    status: 'disconnected',
    vmServiceUrl: '',
    isolateName: null,
    inspecting: false,
    launching: false,
    launchMessage: null,
    launchLogs: [
      'Running Xcode build...',
      "ios/Flutter/Debug.xcconfig:3: could not find included file '../../build/brand/ios/Brand.xcconfig'",
      'Error launching application on iPhone 18 Pro.'
    ],
    activeDevice: { id: 'iphone-18', name: 'iPhone 18 Pro', platform: 'ios', state: 'booted' },
    flutterTerminalId: 'term-flutter-failed',
    lastError: 'flutter run failed: Error launching application on iPhone 18 Pro.',
    draft: null,
    annotations: [],
    targets: [],
    devices: [{ id: 'iphone-18', name: 'iPhone 18 Pro', platform: 'ios', state: 'booted' }],
    launchProfiles: [{ id: 'default', name: 'Default (flutter run)', source: 'default' }],
    workflowAvailable: false,
    workflowTemplates: [],
    workflowDefaultAgent: null,
    workspaceId: 'ws-err',
    workspacePath: '/repo'
  }

  const host = mockHost({
    requests: {
      'annotator.state': () => snapshot,
      'annotator.copyLogs': () => {
        copiedLogs = true
        return { copied: true, length: snapshot.launchLogs.join('\n').length }
      },
      'annotator.refreshLogs': () => {
        refreshedLogs = true
        return snapshot
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Copy logs' }))
  assert.ok(view.find({ text: 'Refresh logs' }))
  assert.ok(view.find({ type: 'CodeView' }))

  await view.press({ text: 'Copy logs' })
  await view.press({ text: 'Refresh logs' })
  assert.equal(copiedLogs, true)
  assert.equal(refreshedLogs, true)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

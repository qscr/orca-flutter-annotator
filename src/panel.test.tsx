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

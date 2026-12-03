import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import {
  buildWorkflowObjective,
  createWorkflowIpcClient,
  suggestWorkflowWorktreeName
} from './workflow_bridge'
import type { WidgetAnnotation } from './protocol'

const SAMPLE_ANNOTATION: WidgetAnnotation = {
  id: 'ann_1',
  widgetName: 'FilledButton',
  widgetPath: ['HomePage', 'FilledButton'],
  intent: 'change',
  feedback: 'Round corners to 16px\nand increase height',
  createdAt: 1
}

test('buildWorkflowObjective and suggestWorkflowWorktreeName summarize annotations cleanly', () => {
  assert.equal(
    buildWorkflowObjective([SAMPLE_ANNOTATION]),
    'UI feedback: FilledButton — Round corners to 16px'
  )
  assert.equal(suggestWorkflowWorktreeName([SAMPLE_ANNOTATION]), 'ui-filled-button')
  assert.equal(
    buildWorkflowObjective([
      SAMPLE_ANNOTATION,
      { ...SAMPLE_ANNOTATION, id: 'ann_2', widgetName: 'ServiceRow' }
    ]),
    'UI feedback (2 widgets): FilledButton, ServiceRow'
  )
  assert.equal(
    suggestWorkflowWorktreeName([
      SAMPLE_ANNOTATION,
      { ...SAMPLE_ANNOTATION, id: 'ann_2', widgetName: 'ServiceRow' }
    ]),
    'ui-feedback'
  )
})

test('workflow IPC client discovers templates, prefills, instantiates and opens Workflow panel', async () => {
  const socketPath = join(tmpdir(), `flutter-annotator-wf-test-${process.pid}-${Date.now()}.sock`)
  const received: Array<{ path: string; body: Record<string, unknown> }> = []
  const ranCommands: string[] = []

  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {}
      received.push({ path: req.url ?? '', body })
      res.writeHead(200, { 'content-type': 'application/json' })
      if (req.url === '/templates') {
        res.end(
          JSON.stringify({
            ok: true,
            defaultAgent: 'claude',
            templates: [
              { id: 'bugfix', title: 'Bugfix', source: 'library', missingWorkers: [], error: null },
              { id: 'broken', title: 'Broken', source: 'project', missingWorkers: [], error: 'syntax error' }
            ]
          })
        )
        return
      }
      if (req.url === '/prefill') {
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (req.url === '/instantiate') {
        res.end(JSON.stringify({ ok: true, jobId: 'job_42' }))
        return
      }
      res.end(JSON.stringify({ ok: false }))
    })
  })

  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
  try {
    const client = createWorkflowIpcClient({
      socketPath,
      runCommand: async (cmd, args) => {
        ranCommands.push([cmd, ...args].join(' '))
        return { stdout: '{}', stderr: '' }
      }
    })

    const status = await client.fetchStatus('/repo')
    assert.equal(status.available, true)
    assert.equal(status.defaultAgent, 'claude')
    assert.equal(status.templates.length, 1)
    assert.equal(status.templates[0].id, 'bugfix')

    const prefill = await client.prefill({
      source: 'library',
      templateId: 'bugfix',
      projectPath: '/repo',
      objective: 'UI feedback: FilledButton',
      description: '## Flutter Design Feedback'
    })
    assert.equal(prefill.ok, true)

    const started = await client.instantiate({
      source: 'library',
      templateId: 'bugfix',
      projectPath: '/repo',
      objective: 'UI feedback: FilledButton',
      description: '## Flutter Design Feedback',
      worktreeName: 'ui-filled-button'
    })
    assert.equal(started.ok, true)
    assert.equal(started.jobId, 'job_42')
    assert.equal(received.length, 3)
    assert.equal(ranCommands.filter((cmd) => cmd.includes('plugin open local.workflow-view --panel workflow')).length, 2)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

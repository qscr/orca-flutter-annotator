import { existsSync } from 'node:fs'
import { request } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { defaultCommandRunner, type CommandRunner } from './launcher'
import type { WidgetAnnotation, WorkflowTemplateSummary } from './protocol'

export interface WorkflowStatusResult {
  available: boolean
  templates: WorkflowTemplateSummary[]
  defaultAgent: string | null
}

export interface WorkflowLaunchRequest {
  source: 'project' | 'library'
  templateId: string
  projectPath: string | null
  objective: string
  description: string
  context?: string | null
  worktreeName?: string
  baseBranch?: string | null
  agent?: string
}

export interface WorkflowClient {
  fetchStatus(projectPath: string | null): Promise<WorkflowStatusResult>
  prefill(input: WorkflowLaunchRequest): Promise<{ ok: boolean; error?: string }>
  instantiate(input: WorkflowLaunchRequest): Promise<{ ok: boolean; jobId?: string; error?: string }>
}

export function defaultWorkflowIpcPath(): string {
  if (process.platform === 'win32') {
    return '\\\\.\\pipe\\orca-workflow-view-ipc'
  }
  return join(homedir(), '.orca', 'workflow-view-ipc.sock')
}

function resolveOrcaBinary(fileExists: (path: string) => boolean = existsSync): string {
  const macAppBin = '/Applications/Orca.app/Contents/Resources/bin/orca'
  if (process.platform === 'darwin' && fileExists(macAppBin)) {
    return macAppBin
  }
  return 'orca'
}

function requestUnixJson(
  socketPath: string,
  method: 'GET' | 'POST',
  path: string,
  body: unknown,
  timeoutMs: number
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const req = request(
      {
        socketPath,
        method,
        path,
        timeout: timeoutMs,
        headers: payload
          ? {
              'content-type': 'application/json; charset=utf-8',
              'content-length': Buffer.byteLength(payload)
            }
          : undefined
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          try {
            const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {}
            resolve({ status: res.statusCode ?? 0, json: parsed })
          } catch {
            reject(new Error('Invalid JSON response from Workflow plugin'))
          }
        })
      }
    )
    req.on('timeout', () => {
      req.destroy(new Error('Workflow IPC request timed out'))
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

function parseTemplateSummaries(raw: unknown): WorkflowTemplateSummary[] {
  if (!Array.isArray(raw)) return []
  const items: WorkflowTemplateSummary[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const obj = entry as Record<string, unknown>
    if (typeof obj.id !== 'string' || !obj.id.trim()) continue
    if (typeof obj.error === 'string' && obj.error.trim()) continue
    items.push({
      id: obj.id,
      title: typeof obj.title === 'string' && obj.title.trim() ? obj.title : obj.id,
      source: obj.source === 'project' ? 'project' : 'library',
      missingWorkers: Array.isArray(obj.missingWorkers)
        ? obj.missingWorkers.filter((item): item is string => typeof item === 'string')
        : []
    })
  }
  return items
}

export function buildWorkflowObjective(items: readonly WidgetAnnotation[]): string {
  if (items.length === 0) return 'Flutter UI feedback'
  if (items.length === 1) {
    const first = items[0]
    const firstLine = first.feedback.trim().split('\n')[0]?.trim() ?? ''
    if (firstLine) {
      return `UI feedback: ${first.widgetName} — ${firstLine}`.slice(0, 110)
    }
    return `UI feedback: ${first.widgetName}`.slice(0, 110)
  }
  const uniqueNames: string[] = []
  for (const item of items) {
    if (!uniqueNames.includes(item.widgetName)) {
      uniqueNames.push(item.widgetName)
    }
  }
  const preview = uniqueNames.slice(0, 3).join(', ')
  const suffix = uniqueNames.length > 3 ? ', ...' : ''
  return `UI feedback (${items.length} widgets): ${preview}${suffix}`.slice(0, 110)
}

export function suggestWorkflowWorktreeName(items: readonly WidgetAnnotation[]): string {
  if (items.length === 1) {
    const slug = items[0].widgetName
      .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 26)
    if (slug) return `ui-${slug}`
  }
  return 'ui-feedback'
}

export function createWorkflowIpcClient(
  options: {
    socketPath?: string
    statusTimeoutMs?: number
    actionTimeoutMs?: number
    runCommand?: CommandRunner
    fileExists?: (path: string) => boolean
  } = {}
): WorkflowClient {
  const socketPath = options.socketPath ?? defaultWorkflowIpcPath()
  const statusTimeoutMs = options.statusTimeoutMs ?? 1200
  const actionTimeoutMs = options.actionTimeoutMs ?? 12000
  const runCommand = options.runCommand ?? defaultCommandRunner
  const fileExists = options.fileExists ?? existsSync

  async function openWorkflowPanel(): Promise<void> {
    const orcaBin = resolveOrcaBinary(fileExists)
    await runCommand(orcaBin, ['plugin', 'open', 'local.workflow-view', '--panel', 'workflow']).catch(() => undefined)
  }

  return {
    async fetchStatus(projectPath: string | null): Promise<WorkflowStatusResult> {
      if (process.platform !== 'win32' && !fileExists(socketPath)) {
        return { available: false, templates: [], defaultAgent: null }
      }
      try {
        const res = await requestUnixJson(
          socketPath,
          'POST',
          '/templates',
          { projectPath },
          statusTimeoutMs
        )
        if (res.status < 200 || res.status >= 300 || res.json.ok !== true) {
          return { available: false, templates: [], defaultAgent: null }
        }
        return {
          available: true,
          templates: parseTemplateSummaries(res.json.templates),
          defaultAgent: typeof res.json.defaultAgent === 'string' ? res.json.defaultAgent : null
        }
      } catch {
        return { available: false, templates: [], defaultAgent: null }
      }
    },

    async prefill(input: WorkflowLaunchRequest): Promise<{ ok: boolean; error?: string }> {
      try {
        const res = await requestUnixJson(socketPath, 'POST', '/prefill', input, actionTimeoutMs)
        if (res.status < 200 || res.status >= 300 || res.json.ok !== true) {
          return {
            ok: false,
            error: typeof res.json.error === 'string' ? res.json.error : 'Workflow prefill failed'
          }
        }
        await openWorkflowPanel()
        return { ok: true }
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error)
        }
      }
    },

    async instantiate(input: WorkflowLaunchRequest): Promise<{ ok: boolean; jobId?: string; error?: string }> {
      try {
        const res = await requestUnixJson(socketPath, 'POST', '/instantiate', input, actionTimeoutMs)
        if (res.status < 200 || res.status >= 300 || res.json.ok !== true) {
          return {
            ok: false,
            error: typeof res.json.error === 'string' ? res.json.error : 'Failed to start Workflow run'
          }
        }
        await openWorkflowPanel()
        return {
          ok: true,
          jobId: typeof res.json.jobId === 'string' ? res.json.jobId : undefined
        }
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error)
        }
      }
    }
  }
}

export const DISABLED_WORKFLOW_CLIENT: WorkflowClient = {
  async fetchStatus() {
    return { available: false, templates: [], defaultAgent: null }
  },
  async prefill() {
    return { ok: false, error: 'Workflow plugin is not available' }
  },
  async instantiate() {
    return { ok: false, error: 'Workflow plugin is not available' }
  }
}

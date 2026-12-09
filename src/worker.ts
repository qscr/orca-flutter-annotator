import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  buildFlutterRunCommand,
  DEFAULT_LAUNCH_PROFILE,
  defaultCommandRunner,
  detectLaunchStage,
  detectTerminalLaunchFailure,
  discoverLaunchProfiles,
  ensureWorktreeIosSimulator,
  filterDevicesForWorkspace,
  listAvailableDevices,
  openOrcaEmulatorTab,
  pickLaunchDevice,
  prepareDeviceForLaunch,
  readWorktreeSimulatorMeta,
  stripAnsiLines,
  worktreeSimulatorName,
  type CommandRunner
} from './launcher'
import { formatFlutterFeedbackMarkdown } from './markdown'
import {
  WORKTREE_ISOLATED_DEVICE_ID,
  type AgentTarget,
  type AnnotationIntent,
  type AnnotatorSnapshot,
  type ConnectionStatus,
  type DevicePlatform,
  type FlutterDevice,
  type LaunchProfile,
  type SimActionKind,
  type WidgetAnnotation,
  type WidgetDraft,
  type WorkflowTemplateSummary
} from './protocol'
import {
  readMachineSlotQueue,
  resolveSimTemplateInfo,
  runWorktreeSimAction,
  syncBundledSimScripts
} from './sim_tools'
import {
  extractVmServiceUriFromTerminal,
  normalizeVmServiceUri,
  VmServiceInspectorClient,
  type SelectedWidgetInfo,
  type WebSocketFactory
} from './vm_service'
import {
  buildWorkflowObjective,
  createWorkflowIpcClient,
  DISABLED_WORKFLOW_CLIENT,
  suggestWorkflowWorktreeName,
  type WorkflowClient
} from './workflow_bridge'

const STATUS_BAR_ID = 'flutter-annotator-status'
const DEFAULT_WORKSPACE_KEY = '__default__'
const LEGACY_STORAGE_ANNOTATIONS = 'annotations'
const LEGACY_STORAGE_VM_URL = 'vmServiceUrl'
const WORKFLOW_STATUS_CACHE_MS = 15_000

export interface WorkerRuntimeOptions {
  createSocket?: WebSocketFactory
  copyToClipboard?: (text: string) => boolean
  runCommand?: CommandRunner
  fileExists?: (path: string) => boolean
  readFile?: (path: string) => string
  writeFile?: (path: string, content: string) => void
  mkdir?: (path: string) => void
  isProcessAlive?: (pid: number) => boolean
  sendSignal?: (pid: number, signal: NodeJS.Signals) => boolean
  workflowClient?: WorkflowClient
  homeDir?: string
  syncScripts?: boolean
  pollIntervalMs?: number
  maxPollAttempts?: number
}

interface WorkspaceSession {
  key: string
  workspaceId: string | null
  workspacePath: string | null
  projectPath: string | null
  client: VmServiceInspectorClient
  status: ConnectionStatus
  vmServiceUrl: string
  lastError: string | null
  launching: boolean
  launchMessage: string | null
  launchLogs: string[]
  activeDevice: FlutterDevice | null
  flutterTerminalId: string | null
  draft: WidgetDraft | null
  annotations: WidgetAnnotation[]
  targets: AgentTarget[]
  launchProfiles: LaunchProfile[]
  workflowAvailable: boolean
  workflowTemplates: WorkflowTemplateSummary[]
  workflowDefaultAgent: string | null
  workflowCheckedAt: number
  annotationSeq: number
  launchSeq: number
  pollTimer: ReturnType<typeof setTimeout> | null
  initPromise: Promise<void> | null
}

function defaultCopyToClipboard(text: string): boolean {
  const candidates: Array<{ cmd: string; args: string[] }> =
    process.platform === 'darwin'
      ? [{ cmd: 'pbcopy', args: [] }]
      : process.platform === 'win32'
        ? [{ cmd: 'clip', args: [] }]
        : [
            { cmd: 'wl-copy', args: [] },
            { cmd: 'xclip', args: ['-selection', 'clipboard'] }
          ]

  for (const candidate of candidates) {
    const result = spawnSync(candidate.cmd, candidate.args, {
      input: text,
      encoding: 'utf8'
    })
    if (!result.error && result.status === 0) {
      return true
    }
  }
  return false
}

function parseStoredAnnotations(raw: unknown): WidgetAnnotation[] {
  if (!Array.isArray(raw)) return []
  const items: WidgetAnnotation[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const obj = entry as Record<string, unknown>
    if (typeof obj.id !== 'string' || typeof obj.widgetName !== 'string') continue
    const intent: AnnotationIntent = obj.intent === 'question' ? 'question' : 'change'
    const rawLoc = obj.location as Record<string, unknown> | undefined
    const location =
      rawLoc && typeof rawLoc.file === 'string'
        ? {
            file: rawLoc.file,
            line: typeof rawLoc.line === 'number' ? rawLoc.line : 1,
            column: typeof rawLoc.column === 'number' ? rawLoc.column : 1
          }
        : undefined
    const item: WidgetAnnotation = {
      id: obj.id,
      widgetName: obj.widgetName,
      widgetPath: Array.isArray(obj.widgetPath)
        ? obj.widgetPath.filter((name): name is string => typeof name === 'string')
        : [],
      intent,
      feedback: typeof obj.feedback === 'string' ? obj.feedback : '',
      createdAt: typeof obj.createdAt === 'number' ? obj.createdAt : Date.now()
    }
    if (typeof obj.runtimeType === 'string') item.runtimeType = obj.runtimeType
    if (location) item.location = location
    if (typeof obj.textPreview === 'string') item.textPreview = obj.textPreview
    items.push(item)
  }
  return items
}

function draftToAnnotation(draft: WidgetDraft, id: string): WidgetAnnotation {
  const item: WidgetAnnotation = {
    id,
    widgetName: draft.widgetName,
    widgetPath: draft.widgetPath,
    intent: draft.intent,
    feedback: draft.feedback,
    createdAt: Date.now()
  }
  if (draft.runtimeType) item.runtimeType = draft.runtimeType
  if (draft.location) item.location = draft.location
  if (draft.textPreview) item.textPreview = draft.textPreview
  return item
}

function annotationsStorageKey(workspaceKey: string): string {
  return workspaceKey === DEFAULT_WORKSPACE_KEY
    ? LEGACY_STORAGE_ANNOTATIONS
    : `ws:${workspaceKey}:annotations`
}

function vmUrlStorageKey(workspaceKey: string): string {
  return workspaceKey === DEFAULT_WORKSPACE_KEY
    ? LEGACY_STORAGE_VM_URL
    : `ws:${workspaceKey}:vmServiceUrl`
}

let activeSessionsRegistry: Map<string, WorkspaceSession> | null = null

function disposeSession(session: WorkspaceSession): void {
  session.launchSeq++
  if (session.pollTimer) {
    clearTimeout(session.pollTimer)
    session.pollTimer = null
  }
  session.client.disconnect(false)
}

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

function defaultSendSignal(pid: number, signal: NodeJS.Signals): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, signal)
    return true
  } catch {
    return false
  }
}

function readAlivePid(options: {
  pidPath: string
  fileExists: (path: string) => boolean
  readFile: (path: string) => string
  isProcessAlive: (pid: number) => boolean
}): number | null {
  if (!options.fileExists(options.pidPath)) return null
  try {
    const pid = Number.parseInt(options.readFile(options.pidPath).trim(), 10)
    if (!Number.isInteger(pid) || pid <= 0 || !options.isProcessAlive(pid)) {
      return null
    }
    return pid
  } catch {
    return null
  }
}

interface SimControlTargets {
  signalPid: number | null
  appPid: number | null
}

function resolveSimControlTargets(options: {
  workspacePath: string | null
  fileExists: (path: string) => boolean
  readFile: (path: string) => string
  isProcessAlive: (pid: number) => boolean
}): SimControlTargets {
  if (!options.workspacePath) return { signalPid: null, appPid: null }
  const signalPid = readAlivePid({
    pidPath: join(options.workspacePath, '.orca', 'sim-flutter.pid'),
    fileExists: options.fileExists,
    readFile: options.readFile,
    isProcessAlive: options.isProcessAlive
  })
  const appPid = readAlivePid({
    pidPath: join(options.workspacePath, '.orca', 'sim-app.pid'),
    fileExists: options.fileExists,
    readFile: options.readFile,
    isProcessAlive: options.isProcessAlive
  })
  return { signalPid, appPid }
}

function readSimLogLines(options: {
  workspacePath: string | null
  fileExists: (path: string) => boolean
  readFile: (path: string) => string
  maxLines?: number
}): string[] {
  if (!options.workspacePath) return []
  const logPath = join(options.workspacePath, '.orca', 'sim-evidence', 'flutter.log')
  if (!options.fileExists(logPath)) return []
  try {
    return stripAnsiLines(options.readFile(logPath), options.maxLines ?? 100)
  } catch {
    return []
  }
}

function discoverVmServiceFromSimLog(options: {
  workspacePath: string | null
  fileExists: (path: string) => boolean
  readFile: (path: string) => string
  isProcessAlive: (pid: number) => boolean
}): string | null {
  if (!options.workspacePath) return null
  const logPath = join(options.workspacePath, '.orca', 'sim-evidence', 'flutter.log')
  if (!options.fileExists(logPath)) return null

  const flutterPidPath = join(options.workspacePath, '.orca', 'sim-flutter.pid')
  const appPidPath = join(options.workspacePath, '.orca', 'sim-app.pid')
  if (options.fileExists(flutterPidPath) || options.fileExists(appPidPath)) {
    const targets = resolveSimControlTargets(options)
    if (!targets.signalPid && !targets.appPid) {
      return null
    }
  }

  try {
    return extractVmServiceUriFromTerminal(options.readFile(logPath))
  } catch {
    return null
  }
}

export function createWorkerActivator(options: WorkerRuntimeOptions = {}) {
  const copyClipboard = options.copyToClipboard ?? defaultCopyToClipboard
  const runCommand = options.runCommand ?? defaultCommandRunner
  const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive
  const sendSignal = options.sendSignal ?? defaultSendSignal
  const workflowClient =
    options.workflowClient ??
    (process.env.NODE_TEST_CONTEXT
      ? DISABLED_WORKFLOW_CLIENT
      : createWorkflowIpcClient({ runCommand, fileExists: options.fileExists }))
  const pollIntervalMs = options.pollIntervalMs ?? 1200
  const maxPollAttempts = options.maxPollAttempts ?? 120

  return function activate(orca: OrcaWorkerApi): void {
    const runtimeFileExists = options.fileExists
    const runtimeReadFile = options.readFile
    const sessions = new Map<string, WorkspaceSession>()
    activeSessionsRegistry = sessions
    let activeWorkspaceKey = DEFAULT_WORKSPACE_KEY
    let devices: FlutterDevice[] = []
    let devicesLoaded = false

    function cancelLaunchPoll(session: WorkspaceSession): void {
      session.launchSeq++
      if (session.pollTimer) {
        clearTimeout(session.pollTimer)
        session.pollTimer = null
      }
    }

    function getOrCreateSession(workspaceKey: string, workspaceId: string | null): WorkspaceSession {
      const existing = sessions.get(workspaceKey)
      if (existing) {
        if (workspaceId) existing.workspaceId = workspaceId
        return existing
      }

      const session: WorkspaceSession = {
        key: workspaceKey,
        workspaceId,
        workspacePath: null,
        projectPath: null,
        client: null as unknown as VmServiceInspectorClient,
        status: 'disconnected',
        vmServiceUrl: '',
        lastError: null,
        launching: false,
        launchMessage: null,
        launchLogs: [],
        activeDevice: null,
        flutterTerminalId: null,
        draft: null,
        annotations: [],
        targets: [],
        launchProfiles: [DEFAULT_LAUNCH_PROFILE],
        workflowAvailable: false,
        workflowTemplates: [],
        workflowDefaultAgent: null,
        workflowCheckedAt: 0,
        annotationSeq: 1,
        launchSeq: 0,
        pollTimer: null,
        initPromise: null
      }

      session.client = new VmServiceInspectorClient(
        {
          onWidgetSelected: (info) => {
            setDraftFromWidget(session, info)
          },
          onInspectModeChanged: () => {
            if (session.key === activeWorkspaceKey) {
              void syncStatusBar(session)
              postSnapshot(session)
            }
          },
          onDisconnected: () => {
            session.status = 'disconnected'
            if (session.key === activeWorkspaceKey) {
              void syncStatusBar(session)
              postSnapshot(session)
            }
          }
        },
        options.createSocket
      )

      sessions.set(workspaceKey, session)
      return session
    }

    function ensureSessionStorage(session: WorkspaceSession): Promise<void> {
      if (!session.initPromise) {
        session.initPromise = (async () => {
          const [storedAnnotations, storedUrl] = await Promise.all([
            orca.storage.get(annotationsStorageKey(session.key)).catch(() => null),
            orca.storage.get(vmUrlStorageKey(session.key)).catch(() => null)
          ])
          session.annotations = parseStoredAnnotations(storedAnnotations)
          if (typeof storedUrl === 'string') {
            session.vmServiceUrl = storedUrl
          }
        })()
      }
      return session.initPromise
    }

    function resolveScopedDevices(session: WorkspaceSession): { devices: FlutterDevice[]; worktreeDeviceId: string | null } {
      const checkFile = runtimeFileExists ?? existsSync
      const loadFile = runtimeReadFile ?? ((filePath: string) => readFileSync(filePath, 'utf8'))
      const ownedMeta = readWorktreeSimulatorMeta(session.workspacePath, checkFile, loadFile)
      return filterDevicesForWorkspace(devices, {
        workspacePath: session.workspacePath,
        ownedUdid: ownedMeta?.udid ?? null
      })
    }

    function buildSnapshot(session: WorkspaceSession): AnnotatorSnapshot {
      const checkFile = runtimeFileExists ?? existsSync
      const loadFile = runtimeReadFile ?? ((filePath: string) => readFileSync(filePath, 'utf8'))
      const targets = resolveSimControlTargets({
        workspacePath: session.workspacePath,
        fileExists: checkFile,
        readFile: loadFile,
        isProcessAlive
      })
      const canControlFlutter = Boolean(session.flutterTerminalId || targets.signalPid || targets.appPid)
      const canHotReload = Boolean(canControlFlutter || session.client.isConnected)
      const hasLogSource = Boolean(
        session.flutterTerminalId ||
          (session.workspacePath && checkFile(join(session.workspacePath, '.orca', 'sim-evidence', 'flutter.log')))
      )
      const scoped = resolveScopedDevices(session)
      const simTemplate = resolveSimTemplateInfo({
        allDevices: devices,
        homeDir: options.homeDir,
        fileExists: checkFile,
        readFile: loadFile
      })
      const slotPools = readMachineSlotQueue({ homeDir: options.homeDir })
      return {
        status: session.status,
        vmServiceUrl: session.client.url ?? session.vmServiceUrl,
        isolateName: session.client.currentIsolateName,
        inspecting: session.client.isInspecting,
        launching: session.launching,
        launchMessage: session.launchMessage,
        launchLogs: session.launchLogs,
        activeDevice: session.activeDevice,
        worktreeDeviceId: scoped.worktreeDeviceId,
        simTemplate,
        slotPools,
        flutterTerminalId: session.flutterTerminalId,
        canControlFlutter,
        canHotReload,
        hasLogSource,
        lastError: session.lastError,
        draft: session.draft,
        annotations: session.annotations,
        targets: session.targets,
        devices: scoped.devices,
        launchProfiles: session.launchProfiles,
        workflowAvailable: session.workflowAvailable,
        workflowTemplates: session.workflowTemplates,
        workflowDefaultAgent: session.workflowDefaultAgent,
        workspaceId: session.workspaceId,
        workspacePath: session.workspacePath
      }
    }

    function postSnapshot(session: WorkspaceSession): void {
      if (session.key !== activeWorkspaceKey) return
      orca.panels.post('annotator.changed', buildSnapshot(session))
    }

    async function persistAnnotations(session: WorkspaceSession): Promise<void> {
      await orca.storage
        .set(annotationsStorageKey(session.key), session.annotations as unknown as never)
        .catch(() => undefined)
    }

    async function syncStatusBar(session: WorkspaceSession): Promise<void> {
      if (session.key !== activeWorkspaceKey) return
      const countSuffix = session.annotations.length > 0 ? ` (${session.annotations.length})` : ''
      const text = session.launching
        ? 'Launching…'
        : session.client.isInspecting
          ? `Annotating${countSuffix}`
          : session.status === 'connected'
            ? `Flutter${countSuffix}`
            : session.annotations.length > 0
              ? `Flutter (${session.annotations.length})`
              : 'Flutter'
      const tone = session.launching
        ? 'warning'
        : session.client.isInspecting
          ? 'accent'
          : session.status === 'connected'
            ? 'success'
            : 'neutral'
      const tooltip = session.client.isInspecting
        ? 'Click to exit Flutter widget annotate mode'
        : 'Toggle Flutter widget annotate mode (Cmd+Option+A)'

      await orca.host
        .call('statusBar.update', {
          id: STATUS_BAR_ID,
          icon: 'layers',
          text,
          tone,
          tooltip
        })
        .catch(() => undefined)
    }

    async function refreshDevicesList(): Promise<void> {
      devices = await listAvailableDevices(runCommand)
      devicesLoaded = true
    }

    async function refreshWorkflowStatus(session: WorkspaceSession, force = false): Promise<void> {
      const now = Date.now()
      if (!force && session.workflowCheckedAt > 0 && now - session.workflowCheckedAt < WORKFLOW_STATUS_CACHE_MS) {
        return
      }
      const status = await workflowClient
        .fetchStatus(session.projectPath ?? session.workspacePath)
        .catch(() => ({ available: false, templates: [], defaultAgent: null }))
      session.workflowAvailable = status.available
      session.workflowTemplates = status.templates
      session.workflowDefaultAgent = status.defaultAgent
      session.workflowCheckedAt = Date.now()
    }

    async function resolveActiveSession(options?: { refreshDetails?: boolean }): Promise<WorkspaceSession> {
      const context = await orca.host.call('workspace.readContext').catch(() => null)
      const workspaceId = context?.workspaceId ?? null
      const workspaceKey = workspaceId ?? DEFAULT_WORKSPACE_KEY
      activeWorkspaceKey = workspaceKey

      const session = getOrCreateSession(workspaceKey, workspaceId)
      await ensureSessionStorage(session)

      if (options?.refreshDetails === false) {
        return session
      }

      if (workspaceId) {
        const [listed, projects] = await Promise.all([
          orca.host.call('workspace.list').catch(() => null),
          orca.host.has('project.list') ? orca.host.call('project.list').catch(() => null) : Promise.resolve(null)
        ])
        const match = listed?.workspaces.find((ws) => ws.id === workspaceId)
        session.workspacePath = match?.path ?? session.workspacePath
        if (match?.projectId) {
          const project = projects?.projects.find((p) => p.id === match.projectId)
          session.projectPath = project?.path ?? session.projectPath
        }
      }

      session.launchProfiles = discoverLaunchProfiles({
        workspacePath: session.workspacePath,
        projectPath: session.projectPath,
        fileExists: runtimeFileExists,
        readFile: runtimeReadFile
      })

      const listedAgents = await orca.host
        .call('agents.list', workspaceId ? { workspaceId } : undefined)
        .catch(() => orca.host.call('agents.list').catch(() => null))
      const nextTargets: AgentTarget[] = []
      const seenTerminals = new Set<string>()
      const activeTerminalIds = new Set((context?.terminals ?? []).map((t) => t.id))

      if (session.flutterTerminalId && !activeTerminalIds.has(session.flutterTerminalId)) {
        session.flutterTerminalId = null
      }

      for (const agent of listedAgents?.agents ?? []) {
        if (!agent.terminalId || seenTerminals.has(agent.terminalId)) continue
        if (activeTerminalIds.size > 0 && !activeTerminalIds.has(agent.terminalId)) continue
        seenTerminals.add(agent.terminalId)
        const title = agent.title?.trim() || agent.agent || 'Agent'
        nextTargets.push({
          terminalId: agent.terminalId,
          label: `${title} (${agent.state})`,
          agent: agent.agent,
          state: agent.state
        })
      }

      for (const term of context?.terminals ?? []) {
        if (!session.flutterTerminalId && term.title && /flutter run/i.test(term.title)) {
          session.flutterTerminalId = term.id
        }
        if (seenTerminals.has(term.id)) continue
        seenTerminals.add(term.id)
        nextTargets.push({
          terminalId: term.id,
          label: term.title?.trim() || `Terminal ${term.id.slice(0, 6)}`,
          agent: null,
          state: 'terminal'
        })
      }

      session.targets = nextTargets
      await refreshWorkflowStatus(session)
      return session
    }

    async function resolveTargetSession(workspaceId?: string): Promise<WorkspaceSession> {
      if (workspaceId) {
        const session = getOrCreateSession(workspaceId, workspaceId)
        await ensureSessionStorage(session)
        return session
      }
      return resolveActiveSession({ refreshDetails: false })
    }

    function setDraftFromWidget(session: WorkspaceSession, info: SelectedWidgetInfo): void {
      const prevIntent: AnnotationIntent = session.draft?.intent ?? 'change'
      const prevFeedback = session.draft?.feedback ?? ''
      const nextDraft: WidgetDraft = {
        widgetName: info.widgetName,
        widgetPath: info.widgetPath,
        candidates: info.candidates,
        selectedCandidateIndex: 0,
        intent: prevIntent,
        feedback: prevFeedback
      }
      if (info.runtimeType) nextDraft.runtimeType = info.runtimeType
      if (info.location) nextDraft.location = info.location
      if (info.textPreview) nextDraft.textPreview = info.textPreview
      session.draft = nextDraft
      session.lastError = null
      postSnapshot(session)
    }

    async function connectToUrl(session: WorkspaceSession, rawUrl: string): Promise<AnnotatorSnapshot> {
      const normalized = normalizeVmServiceUri(rawUrl)
      if (!normalized) {
        session.status = 'error'
        session.lastError = 'Enter a valid Dart VM Service URL (for example, http://127.0.0.1:54321/token=/)'
        postSnapshot(session)
        return buildSnapshot(session)
      }

      session.status = 'connecting'
      session.lastError = null
      session.vmServiceUrl = normalized
      postSnapshot(session)

      try {
        await session.client.connect(normalized, { projectRoot: session.workspacePath })
        session.status = 'connected'
        session.lastError = null
        session.launching = false
        session.launchMessage = null
        await orca.storage.set(vmUrlStorageKey(session.key), normalized).catch(() => undefined)
      } catch (error) {
        session.status = 'error'
        session.lastError = error instanceof Error ? error.message : String(error)
      }

      await syncStatusBar(session)
      postSnapshot(session)
      return buildSnapshot(session)
    }

    async function discoverAndConnect(session: WorkspaceSession): Promise<AnnotatorSnapshot> {
      const context = await orca.host.call('workspace.readContext').catch(() => null)
      const listedAgents = await orca.host
        .call('agents.list', session.workspaceId ? { workspaceId: session.workspaceId } : undefined)
        .catch(() => orca.host.call('agents.list').catch(() => null))
      const agentTerminals = new Set(
        (listedAgents?.agents ?? []).map((agent) => agent.terminalId).filter((id): id is string => Boolean(id))
      )
      const terminalIds = (context?.terminals.map((t) => t.id) ?? []).filter((id) => !agentTerminals.has(id))

      let foundUri: string | null = null
      let foundTerminalId: string | null = null
      for (const terminalId of terminalIds) {
        const readResult = await orca.host
          .call('terminal.read', { terminalId, maxLines: 300 })
          .catch(() => null)
        if (!readResult?.lines?.length) continue
        const uri = extractVmServiceUriFromTerminal(readResult.lines.join('\n'))
        if (uri) {
          foundUri = uri
          foundTerminalId = terminalId
          break
        }
      }

      if (foundTerminalId) {
        session.flutterTerminalId = foundTerminalId
      }

      if (!foundUri) {
        let workspacePath = session.workspacePath
        if (!workspacePath && (context?.workspaceId ?? session.workspaceId)) {
          const targetId = context?.workspaceId ?? session.workspaceId
          const listed = await orca.host.call('workspace.list').catch(() => null)
          workspacePath = listed?.workspaces.find((ws) => ws.id === targetId)?.path ?? null
          if (workspacePath) {
            session.workspacePath = workspacePath
          }
        }
        foundUri = discoverVmServiceFromSimLog({
          workspacePath,
          fileExists: runtimeFileExists ?? existsSync,
          readFile: runtimeReadFile ?? ((filePath) => readFileSync(filePath, 'utf8')),
          isProcessAlive
        })
        if (foundUri) {
          const simLogs = readSimLogLines({
            workspacePath,
            fileExists: runtimeFileExists ?? existsSync,
            readFile: runtimeReadFile ?? ((filePath) => readFileSync(filePath, 'utf8'))
          })
          if (simLogs.length > 0) {
            session.launchLogs = simLogs
          }
        }
      }

      if (!foundUri) {
        if (session.vmServiceUrl) {
          return connectToUrl(session, session.vmServiceUrl)
        }
        session.status = 'disconnected'
        session.lastError =
          'No running `flutter run` found in worktree terminals or .orca/sim-evidence/flutter.log. Click Launch above or paste a VM Service URL manually.'
        await syncStatusBar(session)
        postSnapshot(session)
        return buildSnapshot(session)
      }

      return connectToUrl(session, foundUri)
    }

    function pollTerminalForVmService(
      session: WorkspaceSession,
      terminalId: string,
      launchedDevice: FlutterDevice,
      myLaunchSeq: number,
      attempt = 0
    ): void {
      if (myLaunchSeq !== session.launchSeq) return

      session.pollTimer = setTimeout(() => {
        session.pollTimer = null
        if (myLaunchSeq !== session.launchSeq) return

        void (async () => {
          const readResult = await orca.host
            .call('terminal.read', { terminalId, maxLines: 300 })
            .catch(() => null)
          const text = readResult?.lines?.join('\n') ?? ''
          const cleanLines = stripAnsiLines(text, 24)
          if (cleanLines.length > 0) {
            session.launchLogs = cleanLines
            const stage = detectLaunchStage(cleanLines)
            if (stage) {
              session.launchMessage = stage
            }
            postSnapshot(session)
          }

          const uri = extractVmServiceUriFromTerminal(text)
          if (uri) {
            session.launchMessage = 'Connecting to Dart VM Service…'
            postSnapshot(session)
            const connected = await connectToUrl(session, uri)
            if (connected.status === 'connected') {
              session.launching = false
              session.launchMessage = null
              await openOrcaEmulatorTab(launchedDevice, runCommand, session.workspacePath)
              await syncStatusBar(session)
              postSnapshot(session)
              return
            }
          }

          const failureLine = detectTerminalLaunchFailure(text)
          if (failureLine) {
            const detailedLogs = stripAnsiLines(text, 100)
            if (detailedLogs.length > 0) {
              session.launchLogs = detailedLogs
            }
            session.launching = false
            session.launchMessage = null
            session.lastError = `flutter run failed: ${failureLine}`
            await syncStatusBar(session)
            postSnapshot(session)
            return
          }

          if (attempt + 1 >= maxPollAttempts) {
            const detailedLogs = stripAnsiLines(text, 100)
            if (detailedLogs.length > 0) {
              session.launchLogs = detailedLogs
            }
            session.launching = false
            session.launchMessage = null
            session.lastError =
              'Timed out waiting for Dart VM Service in the `flutter run` terminal. Check the logs below and click Find flutter run.'
            await syncStatusBar(session)
            postSnapshot(session)
            return
          }

          pollTerminalForVmService(session, terminalId, launchedDevice, myLaunchSeq, attempt + 1)
        })()
      }, pollIntervalMs)
    }

    async function launchApp(
      session: WorkspaceSession,
      platform: DevicePlatform,
      deviceId?: string,
      profileId?: string
    ): Promise<AnnotatorSnapshot> {
      cancelLaunchPoll(session)
      const myLaunchSeq = session.launchSeq

      if (!session.workspaceId) {
        session.lastError = 'Could not resolve the active Orca workspace'
        postSnapshot(session)
        return buildSnapshot(session)
      }

      if (!devicesLoaded || devices.length === 0) {
        await refreshDevicesList()
      }

      const selectedProfile =
        (profileId ? session.launchProfiles.find((item) => item.id === profileId) : undefined) ??
        session.launchProfiles[0] ??
        DEFAULT_LAUNCH_PROFILE

      const useIsolatedIos =
        platform === 'ios' &&
        Boolean(session.workspacePath) &&
        (!deviceId || deviceId === WORKTREE_ISOLATED_DEVICE_ID)

      let device: FlutterDevice | null = null
      if (!useIsolatedIos) {
        const scoped = resolveScopedDevices(session)
        device = pickLaunchDevice(scoped.devices, platform, deviceId)
        if (!device) {
          session.lastError =
            platform === 'ios'
              ? 'No available iOS Simulator found'
              : 'No available Android Emulator or device found'
          postSnapshot(session)
          return buildSnapshot(session)
        }
      }

      session.launching = true
      session.lastError = null
      session.launchLogs = []
      session.activeDevice = device
      session.launchMessage = useIsolatedIos
        ? `Preparing isolated simulator ${worktreeSimulatorName(session.workspacePath!)}…`
        : device!.state === 'booted'
          ? `Attaching ${device!.name}…`
          : `Booting ${device!.name}…`
      await syncStatusBar(session)
      postSnapshot(session)

      try {
        if (useIsolatedIos) {
          device = await ensureWorktreeIosSimulator({
            workspacePath: session.workspacePath!,
            projectPath: session.projectPath,
            run: runCommand,
            fileExists: runtimeFileExists,
            readFile: runtimeReadFile,
            writeFile: options.writeFile,
            mkdir: options.mkdir
          })
          if (myLaunchSeq !== session.launchSeq) return buildSnapshot(session)
          session.activeDevice = device
          session.launchMessage =
            device.state === 'booted' ? `Attaching ${device.name}…` : `Booting ${device.name}…`
          postSnapshot(session)
        }

        const targetDeviceId = await prepareDeviceForLaunch(device!, runCommand, session.workspacePath)
        if (myLaunchSeq !== session.launchSeq) return buildSnapshot(session)

        const resolvedDevice: FlutterDevice = {
          ...device!,
          id: targetDeviceId,
          state: 'booted'
        }
        session.activeDevice = resolvedDevice

        await refreshDevicesList()
        session.launchMessage = `Starting flutter run on ${resolvedDevice.name}…`
        postSnapshot(session)

        const command = buildFlutterRunCommand({
          workspacePath: session.workspacePath,
          projectPath: session.projectPath,
          deviceId: targetDeviceId,
          profile: selectedProfile,
          fileExists: runtimeFileExists,
          readFile: runtimeReadFile
        })

        session.client.disconnect(false)
        session.status = 'disconnected'

        const created = await orca.host.call('terminal.create', {
          workspaceId: session.workspaceId,
          title: `flutter run (${resolvedDevice.name})`,
          command
        })

        session.flutterTerminalId = created.terminalId
        session.launchLogs = [`$ ${command}`]
        session.launchMessage = `Building and launching on ${resolvedDevice.name}…`
        await syncStatusBar(session)
        postSnapshot(session)

        pollTerminalForVmService(session, created.terminalId, resolvedDevice, myLaunchSeq, 0)
      } catch (error) {
        session.launching = false
        session.launchMessage = null
        session.lastError = error instanceof Error ? error.message : String(error)
        await syncStatusBar(session)
        postSnapshot(session)
      }

      return buildSnapshot(session)
    }

    async function setInspectMode(session: WorkspaceSession, enabled: boolean): Promise<AnnotatorSnapshot> {
      if (!session.client.isConnected) {
        if (!enabled) {
          return buildSnapshot(session)
        }
        const connected = await discoverAndConnect(session)
        if (connected.status !== 'connected') {
          return connected
        }
      }

      try {
        await session.client.setInspectMode(enabled)
        session.lastError = null
      } catch (error) {
        session.lastError = error instanceof Error ? error.message : String(error)
      }
      await syncStatusBar(session)
      postSnapshot(session)
      return buildSnapshot(session)
    }

    orca.panels.handle('annotator.state', async () => {
      const session = await resolveActiveSession()
      if (!devicesLoaded) {
        void refreshDevicesList().then(() => {
          const current = sessions.get(activeWorkspaceKey)
          if (current) postSnapshot(current)
        })
      }
      void syncStatusBar(session)
      return buildSnapshot(session)
    })

    orca.panels.handle('annotator.refreshDevices', async () => {
      const session = await resolveActiveSession()
      await Promise.all([refreshDevicesList(), refreshWorkflowStatus(session, true)])
      postSnapshot(session)
      return buildSnapshot(session)
    })

    orca.panels.handle('annotator.launch', async ({ platform, deviceId, profileId }) => {
      const session = await resolveActiveSession()
      return launchApp(session, platform, deviceId, profileId)
    })

    orca.panels.handle('annotator.flutterControl', async ({ action }) => {
      const session = await resolveActiveSession()
      session.lastError = null
      if (session.flutterTerminalId) {
        const key = action === 'reload' ? 'r' : action === 'restart' ? 'R' : 'q'
        await orca.host
          .call('terminal.sendText', { terminalId: session.flutterTerminalId, text: key, enter: false })
          .catch(() => undefined)
        if (action === 'stop') {
          cancelLaunchPoll(session)
          session.launching = false
          session.launchMessage = null
          session.client.disconnect(false)
          session.status = 'disconnected'
          session.flutterTerminalId = null
          await syncStatusBar(session)
        }
        postSnapshot(session)
        return buildSnapshot(session)
      }

      const checkFile = runtimeFileExists ?? existsSync
      const loadFile = runtimeReadFile ?? ((filePath: string) => readFileSync(filePath, 'utf8'))
      const targets = resolveSimControlTargets({
        workspacePath: session.workspacePath,
        fileExists: checkFile,
        readFile: loadFile,
        isProcessAlive
      })

      if (action === 'reload') {
        if (targets.signalPid && sendSignal(targets.signalPid, 'SIGUSR1')) {
          postSnapshot(session)
          return buildSnapshot(session)
        }
        if (session.client.isConnected) {
          try {
            await session.client.hotReload()
            postSnapshot(session)
            return buildSnapshot(session)
          } catch (error) {
            session.lastError = error instanceof Error ? error.message : String(error)
            postSnapshot(session)
            return buildSnapshot(session)
          }
        }
        if (targets.appPid && sendSignal(targets.appPid, 'SIGUSR1')) {
          postSnapshot(session)
          return buildSnapshot(session)
        }
        session.lastError = 'No controllable `flutter run` process or VM Service connection was found'
        postSnapshot(session)
        return buildSnapshot(session)
      }

      if (action === 'restart') {
        const targetPid = targets.signalPid ?? targets.appPid
        if (targetPid && sendSignal(targetPid, 'SIGUSR2')) {
          postSnapshot(session)
          return buildSnapshot(session)
        }
        session.lastError = 'Hot Restart requires a Flutter terminal or `flutter run --pid-file`'
        postSnapshot(session)
        return buildSnapshot(session)
      }

      // action === 'stop'
      const pidsToStop = Array.from(
        new Set([targets.signalPid, targets.appPid].filter((pid): pid is number => Boolean(pid)))
      )
      if (pidsToStop.length === 0) {
        session.lastError = 'No running `flutter run` process was found to stop'
        postSnapshot(session)
        return buildSnapshot(session)
      }
      for (const pid of pidsToStop) {
        sendSignal(pid, 'SIGTERM')
      }
      cancelLaunchPoll(session)
      session.launching = false
      session.launchMessage = null
      session.client.disconnect(false)
      session.status = 'disconnected'
      await syncStatusBar(session)
      postSnapshot(session)
      return buildSnapshot(session)
    })

    orca.panels.handle('annotator.openDeviceWindow', async () => {
      const session = await resolveActiveSession()
      if (!devicesLoaded) {
        await refreshDevicesList()
      }
      const scoped = resolveScopedDevices(session)
      const ownedDevice = scoped.worktreeDeviceId
        ? scoped.devices.find((d) => d.id === scoped.worktreeDeviceId) ?? null
        : null
      const target =
        session.activeDevice ??
        ownedDevice ??
        scoped.devices.find((d) => d.state === 'booted') ??
        scoped.devices[0] ??
        null
      if (!target) {
        return { opened: false }
      }
      const opened = await openOrcaEmulatorTab(target, runCommand, session.workspacePath)
      return { opened }
    })

    orca.panels.handle('annotator.simAction', async ({ action }: { action: SimActionKind }) => {
      const session = await resolveActiveSession()
      try {
        await runWorktreeSimAction({
          action,
          workspacePath: session.workspacePath,
          homeDir: options.homeDir,
          run: runCommand,
          skipSync: options.syncScripts === false || Boolean(process.env.NODE_TEST_CONTEXT)
        })
        session.lastError = null
        if (action === 'finish' || action === 'deleteClone') {
          cancelLaunchPoll(session)
          session.launching = false
          session.launchMessage = null
          if (action === 'deleteClone' && session.activeDevice?.id === resolveScopedDevices(session).worktreeDeviceId) {
            session.activeDevice = null
          }
        }
      } catch (error) {
        session.lastError = error instanceof Error ? error.message : String(error)
      }
      await refreshDevicesList()
      await syncStatusBar(session)
      postSnapshot(session)
      return buildSnapshot(session)
    })

    orca.panels.handle('annotator.refreshLogs', async () => {
      const session = await resolveActiveSession()
      if (session.flutterTerminalId) {
        const readResult = await orca.host
          .call('terminal.read', { terminalId: session.flutterTerminalId, maxLines: 300 })
          .catch(() => null)
        if (readResult?.lines?.length) {
          session.launchLogs = stripAnsiLines(readResult.lines.join('\n'), 100)
        }
      } else {
        const simLogs = readSimLogLines({
          workspacePath: session.workspacePath,
          fileExists: runtimeFileExists ?? existsSync,
          readFile: runtimeReadFile ?? ((filePath) => readFileSync(filePath, 'utf8'))
        })
        if (simLogs.length > 0) {
          session.launchLogs = simLogs
        }
      }
      postSnapshot(session)
      return buildSnapshot(session)
    })

    orca.panels.handle('annotator.copyLogs', async () => {
      const session = await resolveActiveSession({ refreshDetails: false })
      const text = session.launchLogs.join('\n')
      const copied = text.length > 0 ? copyClipboard(text) : false
      return { copied, length: text.length }
    })

    orca.panels.handle('annotator.discover', async () => {
      const session = await resolveActiveSession()
      return discoverAndConnect(session)
    })

    orca.panels.handle('annotator.connect', async ({ url }) => {
      const session = await resolveActiveSession()
      return connectToUrl(session, url)
    })

    orca.panels.handle('annotator.disconnect', async () => {
      const session = await resolveActiveSession({ refreshDetails: false })
      cancelLaunchPoll(session)
      session.launching = false
      session.launchMessage = null
      session.client.disconnect(false)
      session.status = 'disconnected'
      session.lastError = null
      await syncStatusBar(session)
      postSnapshot(session)
      return buildSnapshot(session)
    })

    orca.panels.handle('annotator.setInspect', async ({ enabled }) => {
      const session = await resolveActiveSession()
      return setInspectMode(session, enabled)
    })

    orca.panels.handle('annotator.captureCurrent', async () => {
      const session = await resolveActiveSession({ refreshDetails: false })
      if (!session.client.isConnected) {
        session.lastError = 'Connect to Flutter VM Service first'
        postSnapshot(session)
        return buildSnapshot(session)
      }
      try {
        const info = await session.client.fetchSelectedWidget()
        if (!info) {
          session.lastError = 'No widget is currently selected in Flutter Inspector'
          postSnapshot(session)
        } else {
          setDraftFromWidget(session, info)
        }
      } catch (error) {
        session.lastError = error instanceof Error ? error.message : String(error)
        postSnapshot(session)
      }
      return buildSnapshot(session)
    })

    orca.panels.handle('annotator.updateDraft', async ({ intent, feedback, selectedCandidateIndex, workspaceId }) => {
      const session = await resolveTargetSession(workspaceId)
      if (!session.draft) {
        return buildSnapshot(session)
      }
      const feedbackOnly = intent === undefined && selectedCandidateIndex === undefined && feedback !== undefined
      const next: WidgetDraft = {
        widgetName: session.draft.widgetName,
        widgetPath: session.draft.widgetPath,
        candidates: session.draft.candidates,
        selectedCandidateIndex: session.draft.selectedCandidateIndex,
        intent: intent ?? session.draft.intent,
        feedback: feedback !== undefined ? feedback : session.draft.feedback
      }
      if (session.draft.runtimeType) next.runtimeType = session.draft.runtimeType
      if (session.draft.location) next.location = session.draft.location
      if (session.draft.textPreview) next.textPreview = session.draft.textPreview

      if (
        typeof selectedCandidateIndex === 'number' &&
        selectedCandidateIndex >= 0 &&
        selectedCandidateIndex < session.draft.candidates.length
      ) {
        const chosen = session.draft.candidates[selectedCandidateIndex]
        next.selectedCandidateIndex = selectedCandidateIndex
        next.widgetName = chosen.widgetName
        next.widgetPath = chosen.widgetPath
        delete next.runtimeType
        if (chosen.location) {
          next.location = chosen.location
        } else {
          delete next.location
        }
      }

      session.draft = next
      if (!feedbackOnly) {
        postSnapshot(session)
      }
      return buildSnapshot(session)
    })

    orca.panels.handle('annotator.commitDraft', async (input) => {
      const session = await resolveActiveSession({ refreshDetails: false })
      if (!session.draft) {
        return buildSnapshot(session)
      }
      const finalized: WidgetDraft = {
        ...session.draft,
        intent: input?.intent ?? session.draft.intent,
        feedback: input?.feedback !== undefined ? input.feedback : session.draft.feedback
      }
      const id = `ann_${Date.now()}_${session.annotationSeq++}`
      session.annotations = [...session.annotations, draftToAnnotation(finalized, id)]
      session.draft = null
      await persistAnnotations(session)
      await syncStatusBar(session)
      postSnapshot(session)
      return buildSnapshot(session)
    })

    orca.panels.handle('annotator.discardDraft', async () => {
      const session = await resolveActiveSession({ refreshDetails: false })
      session.draft = null
      postSnapshot(session)
      return buildSnapshot(session)
    })

    orca.panels.handle('annotator.copyDraft', async (input) => {
      const session = await resolveActiveSession({ refreshDetails: false })
      if (!session.draft) {
        return { markdown: '', copied: false }
      }
      const finalized: WidgetDraft = {
        ...session.draft,
        intent: input?.intent ?? session.draft.intent,
        feedback: input?.feedback !== undefined ? input.feedback : session.draft.feedback
      }
      const markdown = formatFlutterFeedbackMarkdown(
        [draftToAnnotation(finalized, 'draft')],
        session.workspacePath
      )
      const copied = markdown.length > 0 ? copyClipboard(markdown) : false
      return { markdown, copied }
    })

    orca.panels.handle('annotator.sendDraft', async ({ terminalId, intent, feedback }) => {
      const session = await resolveActiveSession({ refreshDetails: false })
      if (!session.draft) {
        return { sent: false, markdown: '', snapshot: buildSnapshot(session) }
      }
      const finalized: WidgetDraft = {
        ...session.draft,
        intent: intent ?? session.draft.intent,
        feedback: feedback !== undefined ? feedback : session.draft.feedback
      }
      const markdown = formatFlutterFeedbackMarkdown(
        [draftToAnnotation(finalized, 'draft')],
        session.workspacePath
      )
      const result = await orca.host.call('terminal.sendText', {
        terminalId,
        text: markdown,
        enter: true
      })
      if (result.accepted) {
        session.draft = null
        postSnapshot(session)
      }
      return { sent: result.accepted, markdown, snapshot: buildSnapshot(session) }
    })

    orca.panels.handle('annotator.update', async ({ id, intent, feedback, workspaceId }) => {
      const session = await resolveTargetSession(workspaceId)
      const feedbackOnly = intent === undefined && feedback !== undefined
      session.annotations = session.annotations.map((item) =>
        item.id === id
          ? {
              ...item,
              intent: intent ?? item.intent,
              feedback: feedback !== undefined ? feedback : item.feedback
            }
          : item
      )
      await persistAnnotations(session)
      if (!feedbackOnly) {
        postSnapshot(session)
      }
      return buildSnapshot(session)
    })

    orca.panels.handle('annotator.remove', async ({ id }) => {
      const session = await resolveActiveSession({ refreshDetails: false })
      session.annotations = session.annotations.filter((item) => item.id !== id)
      await persistAnnotations(session)
      await syncStatusBar(session)
      postSnapshot(session)
      return buildSnapshot(session)
    })

    orca.panels.handle('annotator.clear', async () => {
      const session = await resolveActiveSession({ refreshDetails: false })
      session.annotations = []
      session.draft = null
      await persistAnnotations(session)
      await syncStatusBar(session)
      postSnapshot(session)
      return buildSnapshot(session)
    })

    orca.panels.handle('annotator.copyMarkdown', async () => {
      const session = await resolveActiveSession({ refreshDetails: false })
      const markdown = formatFlutterFeedbackMarkdown(session.annotations, session.workspacePath)
      const copied = markdown.length > 0 ? copyClipboard(markdown) : false
      return { markdown, copied }
    })

    orca.panels.handle('annotator.sendToAgent', async ({ terminalId, clearAfterSend }) => {
      const session = await resolveActiveSession({ refreshDetails: false })
      const markdown = formatFlutterFeedbackMarkdown(session.annotations, session.workspacePath)
      if (!markdown) {
        return { sent: false, markdown: '', snapshot: buildSnapshot(session) }
      }
      const result = await orca.host.call('terminal.sendText', {
        terminalId,
        text: markdown,
        enter: true
      })
      if (result.accepted && clearAfterSend !== false) {
        session.annotations = []
        await persistAnnotations(session)
        if (session.client.isConnected && session.client.isInspecting) {
          await session.client.setInspectMode(false).catch(() => undefined)
        }
        await syncStatusBar(session)
        postSnapshot(session)
      }
      return { sent: result.accepted, markdown, snapshot: buildSnapshot(session) }
    })

    orca.panels.handle(
      'annotator.startWorkflow',
      async ({
        templateId,
        source,
        mode,
        objective,
        worktreeName,
        baseBranch,
        useDraft,
        draftIntent,
        draftFeedback,
        clearAfterSend
      }) => {
        const session = await resolveActiveSession({ refreshDetails: false })
        let items: WidgetAnnotation[] = []
        if (useDraft) {
          if (!session.draft) {
            return { ok: false, mode, error: 'No selected widget draft', snapshot: buildSnapshot(session) }
          }
          const finalized: WidgetDraft = {
            ...session.draft,
            intent: draftIntent ?? session.draft.intent,
            feedback: draftFeedback !== undefined ? draftFeedback : session.draft.feedback
          }
          items = [draftToAnnotation(finalized, 'draft')]
        } else {
          items = session.annotations
        }

        const markdown = formatFlutterFeedbackMarkdown(items, session.workspacePath)
        if (!markdown) {
          return { ok: false, mode, error: 'No annotations to send to Workflow', snapshot: buildSnapshot(session) }
        }

        const resolvedObjective = objective?.trim() || buildWorkflowObjective(items)
        const resolvedWorktree = worktreeName?.trim() || suggestWorkflowWorktreeName(items)
        const requestPayload = {
          source,
          templateId,
          projectPath: session.projectPath ?? session.workspacePath,
          objective: resolvedObjective,
          description: markdown,
          worktreeName: resolvedWorktree,
          baseBranch: baseBranch?.trim() || null,
          agent: session.workflowDefaultAgent ?? undefined
        }

        if (mode === 'prefill') {
          const result = await workflowClient.prefill(requestPayload)
          if (!result.ok) {
            session.lastError = result.error ?? 'Failed to prefill Workflow form'
            postSnapshot(session)
            return { ok: false, mode, error: session.lastError, snapshot: buildSnapshot(session) }
          }
          session.lastError = null
          postSnapshot(session)
          return { ok: true, mode, snapshot: buildSnapshot(session) }
        }

        const result = await workflowClient.instantiate(requestPayload)
        if (!result.ok) {
          session.lastError = result.error ?? 'Failed to start Workflow run'
          postSnapshot(session)
          return { ok: false, mode, error: session.lastError, snapshot: buildSnapshot(session) }
        }

        session.lastError = null
        if (clearAfterSend !== false) {
          if (useDraft) {
            session.draft = null
          } else {
            session.annotations = []
            await persistAnnotations(session)
            if (session.client.isConnected && session.client.isInspecting) {
              await session.client.setInspectMode(false).catch(() => undefined)
            }
            await syncStatusBar(session)
          }
        }
        postSnapshot(session)
        return { ok: true, mode, jobId: result.jobId, snapshot: buildSnapshot(session) }
      }
    )

    orca.commands.register('flutter-annotator.toggleInspect', async () => {
      const session = await resolveActiveSession()
      const next = !session.client.isInspecting
      const snap = await setInspectMode(session, next)
      return snap.inspecting ? 'Flutter widget annotate mode enabled' : 'Flutter widget annotate mode disabled'
    })

    orca.commands.register('flutter-annotator.discover', async () => {
      const session = await resolveActiveSession()
      const snap = await discoverAndConnect(session)
      return snap.status === 'connected'
        ? `Connected to ${snap.vmServiceUrl}`
        : snap.lastError ?? 'Failed to connect to Flutter VM Service'
    })

    const shouldSyncScripts = options.syncScripts ?? !process.env.NODE_TEST_CONTEXT
    if (shouldSyncScripts) {
      try {
        const synced = syncBundledSimScripts({ homeDir: options.homeDir })
        if (synced.updated.length > 0) {
          orca.log(`synced simulator scripts (${synced.scriptsDir}): ${synced.updated.join(', ')}`)
        }
      } catch (error) {
        orca.log(`failed to sync simulator scripts: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    void resolveActiveSession().then((session) => syncStatusBar(session)).catch(() => undefined)
  }
}

const activate = createWorkerActivator()
export default activate

export function deactivate(): void {
  if (activeSessionsRegistry) {
    for (const session of activeSessionsRegistry.values()) {
      disposeSession(session)
    }
    activeSessionsRegistry.clear()
    activeSessionsRegistry = null
  }
}

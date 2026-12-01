import { spawnSync } from 'node:child_process'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  buildFlutterRunCommand,
  DEFAULT_LAUNCH_PROFILE,
  defaultCommandRunner,
  detectLaunchStage,
  detectTerminalLaunchFailure,
  discoverLaunchProfiles,
  listAvailableDevices,
  openOrcaEmulatorTab,
  pickLaunchDevice,
  prepareDeviceForLaunch,
  stripAnsiLines,
  type CommandRunner
} from './launcher'
import { formatFlutterFeedbackMarkdown } from './markdown'
import type {
  AgentTarget,
  AnnotationIntent,
  AnnotatorSnapshot,
  ConnectionStatus,
  DevicePlatform,
  FlutterDevice,
  LaunchProfile,
  WidgetAnnotation,
  WidgetDraft
} from './protocol'
import {
  extractVmServiceUriFromTerminal,
  normalizeVmServiceUri,
  VmServiceInspectorClient,
  type SelectedWidgetInfo,
  type WebSocketFactory
} from './vm_service'

const STORAGE_ANNOTATIONS = 'annotations'
const STORAGE_VM_URL = 'vmServiceUrl'
const STATUS_BAR_ID = 'flutter-annotator-status'

export interface WorkerRuntimeOptions {
  createSocket?: WebSocketFactory
  copyToClipboard?: (text: string) => boolean
  runCommand?: CommandRunner
  fileExists?: (path: string) => boolean
  readFile?: (path: string) => string
  pollIntervalMs?: number
  maxPollAttempts?: number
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

let activeClient: VmServiceInspectorClient | null = null
let activePollTimer: ReturnType<typeof setTimeout> | null = null

export function createWorkerActivator(options: WorkerRuntimeOptions = {}) {
  const copyClipboard = options.copyToClipboard ?? defaultCopyToClipboard
  const runCommand = options.runCommand ?? defaultCommandRunner
  const pollIntervalMs = options.pollIntervalMs ?? 1200
  const maxPollAttempts = options.maxPollAttempts ?? 120

  return function activate(orca: OrcaWorkerApi): void {
    let status: ConnectionStatus = 'disconnected'
    let vmServiceUrl = ''
    let lastError: string | null = null
    let launching = false
    let launchMessage: string | null = null
    let launchLogs: string[] = []
    let activeDevice: FlutterDevice | null = null
    let flutterTerminalId: string | null = null
    let draft: WidgetDraft | null = null
    let annotations: WidgetAnnotation[] = []
    let targets: AgentTarget[] = []
    let devices: FlutterDevice[] = []
    let launchProfiles: LaunchProfile[] = [DEFAULT_LAUNCH_PROFILE]
    let devicesLoaded = false
    let workspaceId: string | null = null
    let workspacePath: string | null = null
    let projectPath: string | null = null
    let annotationSeq = 1
    let launchSeq = 0
    let initPromise: Promise<void> | null = null

    function cancelLaunchPoll(): void {
      launchSeq++
      if (activePollTimer) {
        clearTimeout(activePollTimer)
        activePollTimer = null
      }
    }

    function ensureInitialized(): Promise<void> {
      if (!initPromise) {
        initPromise = (async () => {
          const [storedAnnotations, storedUrl] = await Promise.all([
            orca.storage.get(STORAGE_ANNOTATIONS).catch(() => null),
            orca.storage.get(STORAGE_VM_URL).catch(() => null)
          ])
          annotations = parseStoredAnnotations(storedAnnotations)
          if (typeof storedUrl === 'string') {
            vmServiceUrl = storedUrl
          }
        })()
      }
      return initPromise
    }

    const client = new VmServiceInspectorClient(
      {
        onWidgetSelected: (info) => {
          setDraftFromWidget(info)
        },
        onInspectModeChanged: () => {
          void syncStatusBar()
          postSnapshot()
        },
        onDisconnected: () => {
          status = 'disconnected'
          void syncStatusBar()
          postSnapshot()
        }
      },
      options.createSocket
    )
    activeClient = client

    function buildSnapshot(): AnnotatorSnapshot {
      return {
        status,
        vmServiceUrl: client.url ?? vmServiceUrl,
        isolateName: client.currentIsolateName,
        inspecting: client.isInspecting,
        launching,
        launchMessage,
        launchLogs,
        activeDevice,
        flutterTerminalId,
        lastError,
        draft,
        annotations,
        targets,
        devices,
        launchProfiles,
        workspacePath
      }
    }

    function postSnapshot(): void {
      orca.panels.post('annotator.changed', buildSnapshot())
    }

    async function persistAnnotations(): Promise<void> {
      await orca.storage.set(STORAGE_ANNOTATIONS, annotations as unknown as never).catch(() => undefined)
    }

    async function syncStatusBar(): Promise<void> {
      const countSuffix = annotations.length > 0 ? ` (${annotations.length})` : ''
      const text = launching
        ? 'Launching…'
        : client.isInspecting
          ? `Annotating${countSuffix}`
          : status === 'connected'
            ? `Flutter${countSuffix}`
            : annotations.length > 0
              ? `Flutter (${annotations.length})`
              : 'Flutter'
      const tone = launching
        ? 'warning'
        : client.isInspecting
          ? 'accent'
          : status === 'connected'
            ? 'success'
            : 'neutral'
      const tooltip = client.isInspecting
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

    async function refreshWorkspaceInfo(): Promise<void> {
      const context = await orca.host.call('workspace.readContext').catch(() => null)
      workspaceId = context?.workspaceId ?? workspaceId

      if (workspaceId) {
        const [listed, projects] = await Promise.all([
          orca.host.call('workspace.list').catch(() => null),
          orca.host.has('project.list') ? orca.host.call('project.list').catch(() => null) : Promise.resolve(null)
        ])
        const match = listed?.workspaces.find((ws) => ws.id === workspaceId)
        workspacePath = match?.path ?? workspacePath
        if (match?.projectId) {
          const project = projects?.projects.find((p) => p.id === match.projectId)
          projectPath = project?.path ?? projectPath
        }
      }

      launchProfiles = discoverLaunchProfiles({
        workspacePath,
        projectPath,
        fileExists: options.fileExists,
        readFile: options.readFile
      })

      const listedAgents = await orca.host.call('agents.list').catch(() => null)
      const nextTargets: AgentTarget[] = []
      const seenTerminals = new Set<string>()
      const activeTerminalIds = new Set((context?.terminals ?? []).map((t) => t.id))

      if (flutterTerminalId && !activeTerminalIds.has(flutterTerminalId)) {
        flutterTerminalId = null
      }

      for (const agent of listedAgents?.agents ?? []) {
        if (!agent.terminalId || seenTerminals.has(agent.terminalId)) continue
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
        if (!flutterTerminalId && term.title && /flutter run/i.test(term.title)) {
          flutterTerminalId = term.id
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

      targets = nextTargets
    }

    function setDraftFromWidget(info: SelectedWidgetInfo): void {
      const prevIntent: AnnotationIntent = draft?.intent ?? 'change'
      const prevFeedback = draft?.feedback ?? ''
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
      draft = nextDraft
      lastError = null
      postSnapshot()
    }

    async function connectToUrl(rawUrl: string): Promise<AnnotatorSnapshot> {
      const normalized = normalizeVmServiceUri(rawUrl)
      if (!normalized) {
        status = 'error'
        lastError = 'Enter a valid Dart VM Service URL (for example, http://127.0.0.1:54321/token=/)'
        postSnapshot()
        return buildSnapshot()
      }

      await refreshWorkspaceInfo()
      status = 'connecting'
      lastError = null
      vmServiceUrl = normalized
      postSnapshot()

      try {
        await client.connect(normalized, { projectRoot: workspacePath })
        status = 'connected'
        lastError = null
        launching = false
        launchMessage = null
        await orca.storage.set(STORAGE_VM_URL, normalized).catch(() => undefined)
      } catch (error) {
        status = 'error'
        lastError = error instanceof Error ? error.message : String(error)
      }

      await syncStatusBar()
      postSnapshot()
      return buildSnapshot()
    }

    async function discoverAndConnect(): Promise<AnnotatorSnapshot> {
      await refreshWorkspaceInfo()
      const context = await orca.host.call('workspace.readContext').catch(() => null)
      const listedAgents = await orca.host.call('agents.list').catch(() => null)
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
        flutterTerminalId = foundTerminalId
      }

      if (!foundUri) {
        if (vmServiceUrl) {
          return connectToUrl(vmServiceUrl)
        }
        status = 'disconnected'
        lastError =
          'No running `flutter run` found in worktree terminals. Click Launch above or paste a VM Service URL manually.'
        await syncStatusBar()
        postSnapshot()
        return buildSnapshot()
      }

      return connectToUrl(foundUri)
    }

    function pollTerminalForVmService(
      terminalId: string,
      launchedDevice: FlutterDevice,
      myLaunchSeq: number,
      attempt = 0
    ): void {
      if (myLaunchSeq !== launchSeq) return

      activePollTimer = setTimeout(() => {
        activePollTimer = null
        if (myLaunchSeq !== launchSeq) return

        void (async () => {
          const readResult = await orca.host
            .call('terminal.read', { terminalId, maxLines: 120 })
            .catch(() => null)
          const text = readResult?.lines?.join('\n') ?? ''
          const cleanLines = stripAnsiLines(text, 14)
          if (cleanLines.length > 0) {
            launchLogs = cleanLines
            const stage = detectLaunchStage(cleanLines)
            if (stage) {
              launchMessage = stage
            }
            postSnapshot()
          }

          const uri = extractVmServiceUriFromTerminal(text)
          if (uri) {
            launchMessage = 'Connecting to Dart VM Service…'
            postSnapshot()
            const connected = await connectToUrl(uri)
            if (connected.status === 'connected') {
              launching = false
              launchMessage = null
              await openOrcaEmulatorTab(launchedDevice, runCommand, workspacePath)
              await syncStatusBar()
              postSnapshot()
              return
            }
          }

          const failureLine = detectTerminalLaunchFailure(text)
          if (failureLine) {
            launching = false
            launchMessage = null
            lastError = `flutter run failed: ${failureLine}`
            await syncStatusBar()
            postSnapshot()
            return
          }

          if (attempt + 1 >= maxPollAttempts) {
            launching = false
            launchMessage = null
            lastError =
              'Timed out waiting for Dart VM Service in the `flutter run` terminal. Check the logs above and click Find flutter run.'
            await syncStatusBar()
            postSnapshot()
            return
          }

          pollTerminalForVmService(terminalId, launchedDevice, myLaunchSeq, attempt + 1)
        })()
      }, pollIntervalMs)
    }

    async function launchApp(
      platform: DevicePlatform,
      deviceId?: string,
      profileId?: string
    ): Promise<AnnotatorSnapshot> {
      cancelLaunchPoll()
      const myLaunchSeq = launchSeq
      await refreshWorkspaceInfo()

      if (!workspaceId) {
        lastError = 'Could not resolve the active Orca workspace'
        postSnapshot()
        return buildSnapshot()
      }

      if (!devicesLoaded || devices.length === 0) {
        await refreshDevicesList()
      }

      const device = pickLaunchDevice(devices, platform, deviceId)
      if (!device) {
        lastError =
          platform === 'ios'
            ? 'No available iOS Simulator found'
            : 'No available Android Emulator or device found'
        postSnapshot()
        return buildSnapshot()
      }

      const selectedProfile =
        (profileId ? launchProfiles.find((item) => item.id === profileId) : undefined) ??
        launchProfiles[0] ??
        DEFAULT_LAUNCH_PROFILE

      launching = true
      lastError = null
      launchLogs = []
      activeDevice = device
      launchMessage =
        device.state === 'booted' ? `Attaching ${device.name}…` : `Booting ${device.name}…`
      await syncStatusBar()
      postSnapshot()

      try {
        const targetDeviceId = await prepareDeviceForLaunch(device, runCommand, workspacePath)
        if (myLaunchSeq !== launchSeq) return buildSnapshot()

        const resolvedDevice: FlutterDevice = {
          ...device,
          id: targetDeviceId,
          state: 'booted'
        }
        activeDevice = resolvedDevice

        await refreshDevicesList()
        launchMessage = `Starting flutter run on ${resolvedDevice.name}…`
        postSnapshot()

        const command = buildFlutterRunCommand({
          workspacePath,
          projectPath,
          deviceId: targetDeviceId,
          profile: selectedProfile,
          fileExists: options.fileExists,
          readFile: options.readFile
        })

        client.disconnect(false)
        status = 'disconnected'

        const created = await orca.host.call('terminal.create', {
          workspaceId,
          title: `flutter run (${resolvedDevice.name})`,
          command
        })

        flutterTerminalId = created.terminalId
        launchLogs = [`$ ${command}`]
        launchMessage = `Building and launching on ${resolvedDevice.name}…`
        await syncStatusBar()
        postSnapshot()

        pollTerminalForVmService(created.terminalId, resolvedDevice, myLaunchSeq, 0)
      } catch (error) {
        launching = false
        launchMessage = null
        lastError = error instanceof Error ? error.message : String(error)
        await syncStatusBar()
        postSnapshot()
      }

      return buildSnapshot()
    }

    async function setInspectMode(enabled: boolean): Promise<AnnotatorSnapshot> {
      if (!client.isConnected) {
        if (!enabled) {
          return buildSnapshot()
        }
        const connected = await discoverAndConnect()
        if (connected.status !== 'connected') {
          return connected
        }
      }

      try {
        await client.setInspectMode(enabled)
        lastError = null
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
      }
      await syncStatusBar()
      postSnapshot()
      return buildSnapshot()
    }

    orca.panels.handle('annotator.state', async () => {
      await ensureInitialized()
      await refreshWorkspaceInfo()
      if (!devicesLoaded) {
        void refreshDevicesList().then(() => postSnapshot())
      }
      void syncStatusBar()
      return buildSnapshot()
    })

    orca.panels.handle('annotator.refreshDevices', async () => {
      await ensureInitialized()
      await refreshWorkspaceInfo()
      await refreshDevicesList()
      postSnapshot()
      return buildSnapshot()
    })

    orca.panels.handle('annotator.launch', async ({ platform, deviceId, profileId }) => {
      await ensureInitialized()
      return launchApp(platform, deviceId, profileId)
    })

    orca.panels.handle('annotator.flutterControl', async ({ action }) => {
      await ensureInitialized()
      await refreshWorkspaceInfo()
      if (!flutterTerminalId) {
        lastError = '`flutter run` terminal was not found'
        postSnapshot()
        return buildSnapshot()
      }
      const key = action === 'reload' ? 'r' : action === 'restart' ? 'R' : 'q'
      await orca.host
        .call('terminal.sendText', { terminalId: flutterTerminalId, text: key, enter: false })
        .catch(() => undefined)
      if (action === 'stop') {
        cancelLaunchPoll()
        launching = false
        launchMessage = null
        client.disconnect(false)
        status = 'disconnected'
        flutterTerminalId = null
        await syncStatusBar()
      }
      postSnapshot()
      return buildSnapshot()
    })

    orca.panels.handle('annotator.openDeviceWindow', async () => {
      await ensureInitialized()
      await refreshWorkspaceInfo()
      if (!devicesLoaded) {
        await refreshDevicesList()
      }
      const target = activeDevice ?? devices.find((d) => d.state === 'booted') ?? devices[0] ?? null
      if (!target) {
        return { opened: false }
      }
      const opened = await openOrcaEmulatorTab(target, runCommand, workspacePath)
      return { opened }
    })

    orca.panels.handle('annotator.refreshLogs', async () => {
      await ensureInitialized()
      await refreshWorkspaceInfo()
      if (flutterTerminalId) {
        const readResult = await orca.host
          .call('terminal.read', { terminalId: flutterTerminalId, maxLines: 120 })
          .catch(() => null)
        if (readResult?.lines?.length) {
          launchLogs = stripAnsiLines(readResult.lines.join('\n'), 14)
        }
      }
      postSnapshot()
      return buildSnapshot()
    })

    orca.panels.handle('annotator.discover', async () => {
      await ensureInitialized()
      return discoverAndConnect()
    })

    orca.panels.handle('annotator.connect', async ({ url }) => {
      await ensureInitialized()
      return connectToUrl(url)
    })

    orca.panels.handle('annotator.disconnect', async () => {
      await ensureInitialized()
      cancelLaunchPoll()
      launching = false
      launchMessage = null
      client.disconnect(false)
      status = 'disconnected'
      lastError = null
      await syncStatusBar()
      postSnapshot()
      return buildSnapshot()
    })

    orca.panels.handle('annotator.setInspect', async ({ enabled }) => {
      await ensureInitialized()
      return setInspectMode(enabled)
    })

    orca.panels.handle('annotator.captureCurrent', async () => {
      await ensureInitialized()
      if (!client.isConnected) {
        lastError = 'Connect to Flutter VM Service first'
        postSnapshot()
        return buildSnapshot()
      }
      try {
        const info = await client.fetchSelectedWidget()
        if (!info) {
          lastError = 'No widget is currently selected in Flutter Inspector'
          postSnapshot()
        } else {
          setDraftFromWidget(info)
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
        postSnapshot()
      }
      return buildSnapshot()
    })

    orca.panels.handle('annotator.updateDraft', async ({ intent, feedback, selectedCandidateIndex }) => {
      await ensureInitialized()
      if (!draft) {
        return buildSnapshot()
      }
      const feedbackOnly = intent === undefined && selectedCandidateIndex === undefined && feedback !== undefined
      const next: WidgetDraft = {
        widgetName: draft.widgetName,
        widgetPath: draft.widgetPath,
        candidates: draft.candidates,
        selectedCandidateIndex: draft.selectedCandidateIndex,
        intent: intent ?? draft.intent,
        feedback: feedback !== undefined ? feedback : draft.feedback
      }
      if (draft.runtimeType) next.runtimeType = draft.runtimeType
      if (draft.location) next.location = draft.location
      if (draft.textPreview) next.textPreview = draft.textPreview

      if (
        typeof selectedCandidateIndex === 'number' &&
        selectedCandidateIndex >= 0 &&
        selectedCandidateIndex < draft.candidates.length
      ) {
        const chosen = draft.candidates[selectedCandidateIndex]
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

      draft = next
      if (!feedbackOnly) {
        postSnapshot()
      }
      return buildSnapshot()
    })

    orca.panels.handle('annotator.commitDraft', async (input) => {
      await ensureInitialized()
      if (!draft) {
        return buildSnapshot()
      }
      const finalized: WidgetDraft = {
        ...draft,
        intent: input?.intent ?? draft.intent,
        feedback: input?.feedback !== undefined ? input.feedback : draft.feedback
      }
      const id = `ann_${Date.now()}_${annotationSeq++}`
      annotations = [...annotations, draftToAnnotation(finalized, id)]
      draft = null
      await persistAnnotations()
      await syncStatusBar()
      postSnapshot()
      return buildSnapshot()
    })

    orca.panels.handle('annotator.discardDraft', async () => {
      await ensureInitialized()
      draft = null
      postSnapshot()
      return buildSnapshot()
    })

    orca.panels.handle('annotator.copyDraft', async (input) => {
      await ensureInitialized()
      if (!draft) {
        return { markdown: '', copied: false }
      }
      const finalized: WidgetDraft = {
        ...draft,
        intent: input?.intent ?? draft.intent,
        feedback: input?.feedback !== undefined ? input.feedback : draft.feedback
      }
      const markdown = formatFlutterFeedbackMarkdown([draftToAnnotation(finalized, 'draft')], workspacePath)
      const copied = markdown.length > 0 ? copyClipboard(markdown) : false
      return { markdown, copied }
    })

    orca.panels.handle('annotator.sendDraft', async ({ terminalId, intent, feedback }) => {
      await ensureInitialized()
      if (!draft) {
        return { sent: false, markdown: '', snapshot: buildSnapshot() }
      }
      const finalized: WidgetDraft = {
        ...draft,
        intent: intent ?? draft.intent,
        feedback: feedback !== undefined ? feedback : draft.feedback
      }
      const markdown = formatFlutterFeedbackMarkdown([draftToAnnotation(finalized, 'draft')], workspacePath)
      const result = await orca.host.call('terminal.sendText', {
        terminalId,
        text: markdown,
        enter: true
      })
      if (result.accepted) {
        draft = null
        postSnapshot()
      }
      return { sent: result.accepted, markdown, snapshot: buildSnapshot() }
    })

    orca.panels.handle('annotator.update', async ({ id, intent, feedback }) => {
      await ensureInitialized()
      const feedbackOnly = intent === undefined && feedback !== undefined
      annotations = annotations.map((item) =>
        item.id === id
          ? {
              ...item,
              intent: intent ?? item.intent,
              feedback: feedback !== undefined ? feedback : item.feedback
            }
          : item
      )
      await persistAnnotations()
      if (!feedbackOnly) {
        postSnapshot()
      }
      return buildSnapshot()
    })

    orca.panels.handle('annotator.remove', async ({ id }) => {
      await ensureInitialized()
      annotations = annotations.filter((item) => item.id !== id)
      await persistAnnotations()
      await syncStatusBar()
      postSnapshot()
      return buildSnapshot()
    })

    orca.panels.handle('annotator.clear', async () => {
      await ensureInitialized()
      annotations = []
      draft = null
      await persistAnnotations()
      await syncStatusBar()
      postSnapshot()
      return buildSnapshot()
    })

    orca.panels.handle('annotator.copyMarkdown', async () => {
      await ensureInitialized()
      const markdown = formatFlutterFeedbackMarkdown(annotations, workspacePath)
      const copied = markdown.length > 0 ? copyClipboard(markdown) : false
      return { markdown, copied }
    })

    orca.panels.handle('annotator.sendToAgent', async ({ terminalId, clearAfterSend }) => {
      await ensureInitialized()
      const markdown = formatFlutterFeedbackMarkdown(annotations, workspacePath)
      if (!markdown) {
        return { sent: false, markdown: '', snapshot: buildSnapshot() }
      }
      const result = await orca.host.call('terminal.sendText', {
        terminalId,
        text: markdown,
        enter: true
      })
      if (result.accepted && clearAfterSend !== false) {
        annotations = []
        await persistAnnotations()
        if (client.isConnected && client.isInspecting) {
          await client.setInspectMode(false).catch(() => undefined)
        }
        await syncStatusBar()
        postSnapshot()
      }
      return { sent: result.accepted, markdown, snapshot: buildSnapshot() }
    })

    orca.commands.register('flutter-annotator.toggleInspect', async () => {
      await ensureInitialized()
      const next = !client.isInspecting
      const snap = await setInspectMode(next)
      return snap.inspecting ? 'Flutter widget annotate mode enabled' : 'Flutter widget annotate mode disabled'
    })

    orca.commands.register('flutter-annotator.discover', async () => {
      await ensureInitialized()
      const snap = await discoverAndConnect()
      return snap.status === 'connected'
        ? `Connected to ${snap.vmServiceUrl}`
        : snap.lastError ?? 'Failed to connect to Flutter VM Service'
    })

    void ensureInitialized()
  }
}

const activate = createWorkerActivator()
export default activate

export function deactivate(): void {
  if (activePollTimer) {
    clearTimeout(activePollTimer)
    activePollTimer = null
  }
  activeClient?.disconnect(false)
  activeClient = null
}

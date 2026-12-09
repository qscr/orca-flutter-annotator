// Dart VM Service + Flutter Widget Inspector client over built-in WebSocket (Node 22+).
import type { ParentWidgetCandidate, WidgetLocation } from './protocol'

const INSPECTOR_GROUP = 'orca-flutter-annotator'
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g

export interface SelectedWidgetInfo {
  widgetName: string
  runtimeType?: string
  location?: WidgetLocation
  textPreview?: string
  widgetPath: string[]
  candidates: ParentWidgetCandidate[]
  selectionKey: string
}

export interface WebSocketLike {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: (event: unknown) => void): void
  removeEventListener(type: string, listener: (event: unknown) => void): void
}

export type WebSocketFactory = (url: string) => WebSocketLike

export interface VmServiceClientCallbacks {
  onWidgetSelected?: (info: SelectedWidgetInfo) => void
  onInspectModeChanged?: (enabled: boolean) => void
  onDisconnected?: (reason?: string) => void
}

/** Converts any URL from `flutter run` or DevTools output into a Dart VM Service WebSocket URI. */
export function normalizeVmServiceUri(raw: string): string | null {
  const trimmed = raw.trim().replace(/[),.;]+$/, '')
  if (!trimmed) return null

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }

  // Handle DevTools URLs like http://127.0.0.1:9100/?uri=http://127.0.0.1:54321/token=/
  const nestedUri = parsed.searchParams.get('uri')
  if (nestedUri) {
    return normalizeVmServiceUri(nestedUri)
  }

  if (parsed.protocol === 'http:') {
    parsed.protocol = 'ws:'
  } else if (parsed.protocol === 'https:') {
    parsed.protocol = 'wss:'
  } else if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    return null
  }
  if (!parsed.port || parsed.hostname === '127.0.0.0') {
    return null
  }

  parsed.search = ''
  parsed.hash = ''
  const path = parsed.pathname.replace(/\/+$/, '')
  parsed.pathname = path.endsWith('/ws') ? path : `${path}/ws`
  return parsed.toString()
}

/** Extracts the latest Dart VM Service URI from `flutter run` terminal output. */
export function extractVmServiceUriFromTerminal(rawOutput: string): string | null {
  const clean = rawOutput.replace(ANSI_ESCAPE, '')
  const patterns = [
    /Dart VM Service[^\n]*?is available at:\s*(https?:\/\/[^\s]+|wss?:\/\/[^\s]+)/gi,
    /Observatory listening on\s*(https?:\/\/[^\s]+|wss?:\/\/[^\s]+)/gi,
    /DevTools[^\n]*?is available at:\s*(https?:\/\/[^\s]+)/gi,
    /(wss?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/[^\s]+)/gi
  ]

  let latestIndex = -1
  let latestUri: string | null = null

  for (const pattern of patterns) {
    for (const match of clean.matchAll(pattern)) {
      const candidate = match[1]
      const index = match.index ?? 0
      if (!candidate || index < latestIndex) continue
      const normalized = normalizeVmServiceUri(candidate)
      if (normalized) {
        latestIndex = index
        latestUri = normalized
      }
    }
  }

  return latestUri
}

interface DiagnosticsJson {
  description?: unknown
  name?: unknown
  widgetRuntimeType?: unknown
  valueId?: unknown
  textPreview?: unknown
  createdByLocalProject?: unknown
  creationLocation?: {
    file?: unknown
    line?: unknown
    column?: unknown
  }
  properties?: unknown
}

function parseLocation(raw: DiagnosticsJson['creationLocation']): WidgetLocation | undefined {
  if (!raw || typeof raw.file !== 'string') return undefined
  const line = typeof raw.line === 'number' ? raw.line : 1
  const column = typeof raw.column === 'number' ? raw.column : 1
  return { file: raw.file, line, column }
}

function extractTextPreview(node: DiagnosticsJson | null | undefined): string | undefined {
  if (!node) return undefined
  if (typeof node.textPreview === 'string' && node.textPreview.trim()) {
    return node.textPreview.trim()
  }
  if (Array.isArray(node.properties)) {
    for (const entry of node.properties) {
      if (!entry || typeof entry !== 'object') continue
      const prop = entry as Record<string, unknown>
      const propName = typeof prop.name === 'string' ? prop.name : ''
      const desc = typeof prop.description === 'string' ? prop.description.trim() : ''
      if ((propName === 'data' || propName === 'label' || propName === 'tooltip') && desc) {
        return desc.replace(/^"(.*)"$/, '$1')
      }
    }
  }
  return undefined
}

function normalizeWidgetName(node: DiagnosticsJson | null | undefined): string {
  if (!node) return 'Widget'
  if (typeof node.widgetRuntimeType === 'string' && node.widgetRuntimeType.trim()) {
    return node.widgetRuntimeType.trim()
  }
  if (typeof node.description === 'string' && node.description.trim()) {
    return node.description.trim().split('(')[0].trim()
  }
  return 'Widget'
}

function candidateKey(name: string, location?: WidgetLocation): string {
  return location ? `${name}|${location.file}:${location.line}:${location.column}` : name
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class VmServiceInspectorClient {
  private socket: WebSocketLike | null = null
  private nextId = 1
  private pending = new Map<string, PendingRpc>()
  private isolateId: string | null = null
  private isolateName: string | null = null
  private connectedUrl: string | null = null
  private inspecting = false
  private selectionDebounceTimer: ReturnType<typeof setTimeout> | null = null
  private lastSelectionKey: string | null = null
  private lastSelectionAt = 0
  private projectRoot: string | null = null

  private readonly createSocket: WebSocketFactory
  private readonly callbacks: VmServiceClientCallbacks

  constructor(callbacks: VmServiceClientCallbacks = {}, createSocket?: WebSocketFactory) {
    this.callbacks = callbacks
    this.createSocket =
      createSocket ??
      ((url: string) => {
        if (typeof globalThis.WebSocket !== 'function') {
          throw new Error('Global WebSocket is not available in this Node runtime')
        }
        return new globalThis.WebSocket(url) as unknown as WebSocketLike
      })
  }

  get isConnected(): boolean {
    return this.socket !== null && this.isolateId !== null
  }

  get url(): string | null {
    return this.connectedUrl
  }

  get currentIsolateName(): string | null {
    return this.isolateName
  }

  get isInspecting(): boolean {
    return this.inspecting
  }

  async connect(rawUrl: string, options: { projectRoot?: string | null; timeoutMs?: number } = {}): Promise<void> {
    const wsUrl = normalizeVmServiceUri(rawUrl)
    if (!wsUrl) {
      throw new Error('Invalid Dart VM Service URL')
    }

    this.disconnect(false)
    this.projectRoot = options.projectRoot ?? null
    const timeoutMs = options.timeoutMs ?? 8000

    const socket = this.createSocket(wsUrl)
    this.socket = socket

    await new Promise<void>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        reject(new Error('Timed out connecting to Dart VM Service'))
      }, timeoutMs)

      const onOpen = () => {
        if (settled) return
        settled = true
        cleanup()
        resolve()
      }

      const onError = () => {
        if (settled) return
        settled = true
        cleanup()
        reject(new Error(`Failed to connect to ${wsUrl}`))
      }

      const onClose = () => {
        if (settled) return
        settled = true
        cleanup()
        reject(new Error(`Connection to ${wsUrl} closed`))
      }

      const cleanup = () => {
        clearTimeout(timer)
        socket.removeEventListener('open', onOpen)
        socket.removeEventListener('error', onError)
        socket.removeEventListener('close', onClose)
      }

      socket.addEventListener('open', onOpen)
      socket.addEventListener('error', onError)
      socket.addEventListener('close', onClose)
    })

    socket.addEventListener('message', this.handleMessage)
    socket.addEventListener('close', this.handleClose)
    socket.addEventListener('error', this.handleClose)

    this.connectedUrl = wsUrl

    try {
      await this.attachFlutterIsolate()
      await this.subscribeStreams()
      if (this.projectRoot) {
        await this.registerPubRootDirectory(this.projectRoot)
      }
    } catch (error) {
      this.disconnect(false)
      throw error
    }
  }

  disconnect(notify = true): void {
    if (this.selectionDebounceTimer) {
      clearTimeout(this.selectionDebounceTimer)
      this.selectionDebounceTimer = null
    }
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Error('Dart VM Service connection closed'))
    }
    this.pending.clear()

    const socket = this.socket
    this.socket = null
    this.isolateId = null
    this.isolateName = null
    this.connectedUrl = null
    this.inspecting = false
    this.lastSelectionKey = null

    if (socket) {
      socket.removeEventListener('message', this.handleMessage)
      socket.removeEventListener('close', this.handleClose)
      socket.removeEventListener('error', this.handleClose)
      try {
        socket.close()
      } catch {
        // Ignore redundant socket close errors.
      }
    }

    if (notify) {
      this.callbacks.onDisconnected?.()
    }
  }

  async setInspectMode(enabled: boolean): Promise<boolean> {
    const isolateId = this.requireIsolateId()
    await this.callRpc('ext.flutter.inspector.show', {
      isolateId,
      enabled: enabled ? 'true' : 'false'
    })
    this.inspecting = enabled
    this.lastSelectionKey = null
    return this.inspecting
  }

  async hotReload(): Promise<void> {
    const isolateId = this.requireIsolateId()
    await this.callRpc('reloadSources', { isolateId }).catch(() => undefined)
    await this.callRpc('ext.flutter.reassemble', { isolateId })
  }

  async fetchSelectedWidget(fallbackLocation?: WidgetLocation): Promise<SelectedWidgetInfo | null> {
    const isolateId = this.requireIsolateId()
    try {
      const summaryRaw = (await this.callRpc('ext.flutter.inspector.getSelectedSummaryWidget', {
        isolateId,
        objectGroup: INSPECTOR_GROUP
      })) as { result?: DiagnosticsJson | null }
      const summaryNode = summaryRaw?.result ?? null

      const detailedRaw = (await this.callRpc('ext.flutter.inspector.getSelectedWidget', {
        isolateId,
        objectGroup: INSPECTOR_GROUP
      })) as { result?: DiagnosticsJson | null }
      const detailedNode = detailedRaw?.result ?? null

      const primary = summaryNode ?? detailedNode
      if (!primary) return null

      const valueId =
        typeof primary.valueId === 'string'
          ? primary.valueId
          : typeof detailedNode?.valueId === 'string'
            ? detailedNode.valueId
            : null

      const location =
        parseLocation(summaryNode?.creationLocation) ??
        parseLocation(detailedNode?.creationLocation) ??
        fallbackLocation
      const textPreview = extractTextPreview(detailedNode) ?? extractTextPreview(summaryNode)
      const widgetName = normalizeWidgetName(primary)
      const runtimeType =
        typeof detailedNode?.widgetRuntimeType === 'string'
          ? detailedNode.widgetRuntimeType
          : typeof primary.widgetRuntimeType === 'string'
            ? primary.widgetRuntimeType
            : undefined

      const parentChain = valueId
        ? await this.fetchParentCandidates(isolateId, valueId, widgetName, location, primary.createdByLocalProject === true)
        : {
            widgetPath: [widgetName],
            candidates: [
              this.buildCandidate(widgetName, location, primary.createdByLocalProject === true, [widgetName])
            ]
          }

      const selectionKey = [
        widgetName,
        location ? `${location.file}:${location.line}:${location.column}` : '',
        textPreview ?? ''
      ].join('|')

      return {
        widgetName,
        runtimeType,
        location,
        textPreview,
        widgetPath: parentChain.widgetPath,
        candidates: parentChain.candidates,
        selectionKey
      }
    } finally {
      await this.callRpc('ext.flutter.inspector.disposeGroup', {
        isolateId,
        objectGroup: INSPECTOR_GROUP
      }).catch(() => undefined)
    }
  }

  private buildCandidate(
    widgetName: string,
    location: WidgetLocation | undefined,
    createdByLocalProject: boolean,
    widgetPath: string[]
  ): ParentWidgetCandidate {
    const candidate: ParentWidgetCandidate = {
      widgetName,
      createdByLocalProject,
      widgetPath
    }
    if (location) {
      candidate.location = location
    }
    return candidate
  }

  private async fetchParentCandidates(
    isolateId: string,
    valueId: string,
    primaryName: string,
    primaryLocation: WidgetLocation | undefined,
    primaryIsLocal: boolean
  ): Promise<{ widgetPath: string[]; candidates: ParentWidgetCandidate[] }> {
    try {
      const response = (await this.callRpc('ext.flutter.inspector.getParentChain', {
        isolateId,
        arg: valueId,
        objectGroup: INSPECTOR_GROUP
      })) as { result?: Array<{ node?: DiagnosticsJson }> }
      const chain = response?.result
      if (!Array.isArray(chain) || chain.length === 0) {
        return {
          widgetPath: [primaryName],
          candidates: [this.buildCandidate(primaryName, primaryLocation, primaryIsLocal, [primaryName])]
        }
      }

      const parsedNodes = chain
        .map((entry) => entry?.node)
        .filter((node): node is DiagnosticsJson => Boolean(node))
        .map((node) => ({
          widgetName: normalizeWidgetName(node),
          location: parseLocation(node.creationLocation),
          createdByLocalProject: node.createdByLocalProject === true
        }))

      const localNodes = parsedNodes.filter((n) => n.createdByLocalProject)
      const pathSource = localNodes.length > 0 ? localNodes : parsedNodes
      const widgetPath = pathSource.slice(-5).map((n) => n.widgetName)

      // Build bottom-up candidates (selected widget first, then ancestors).
      // Prefer local project widgets, while always keeping the selected widget first.
      const candidates: ParentWidgetCandidate[] = []
      const seen = new Set<string>()

      const pushCandidate = (
        widgetName: string,
        location: WidgetLocation | undefined,
        isLocal: boolean,
        pathToNode: string[]
      ) => {
        const key = candidateKey(widgetName, location)
        if (seen.has(key)) return
        seen.add(key)
        candidates.push(this.buildCandidate(widgetName, location, isLocal, pathToNode.slice(-5)))
      }

      pushCandidate(primaryName, primaryLocation, primaryIsLocal, widgetPath)

      const reversed = [...pathSource].reverse()
      for (let i = 0; i < reversed.length && candidates.length < 8; i++) {
        const node = reversed[i]
        const sliceEnd = pathSource.length - i
        const pathToNode = pathSource.slice(0, sliceEnd).map((n) => n.widgetName)
        pushCandidate(node.widgetName, node.location, node.createdByLocalProject, pathToNode)
      }

      return { widgetPath, candidates }
    } catch {
      return {
        widgetPath: [primaryName],
        candidates: [this.buildCandidate(primaryName, primaryLocation, primaryIsLocal, [primaryName])]
      }
    }
  }

  private async attachFlutterIsolate(): Promise<void> {
    const vm = (await this.callRpc('getVM', {})) as {
      isolates?: Array<{ id?: string; name?: string }>
    }
    const isolates = vm?.isolates ?? []
    if (isolates.length === 0) {
      throw new Error('No active Flutter isolate found in Dart VM')
    }

    for (const ref of isolates) {
      if (!ref.id) continue
      const isolate = (await this.callRpc('getIsolate', { isolateId: ref.id })) as {
        id?: string
        name?: string
        extensionRPCs?: string[]
      }
      const rpcs = isolate?.extensionRPCs ?? []
      if (rpcs.includes('ext.flutter.inspector.show')) {
        this.isolateId = isolate.id ?? ref.id
        this.isolateName = isolate.name ?? ref.name ?? 'main'
        return
      }
    }

    throw new Error('Flutter Widget Inspector not found (make sure the app runs in debug mode)')
  }

  private async subscribeStreams(): Promise<void> {
    for (const streamId of ['Debug', 'Extension', 'Isolate', 'ToolEvent']) {
      await this.callRpc('streamListen', { streamId }).catch(() => undefined)
    }
  }

  private async registerPubRootDirectory(rootPath: string): Promise<void> {
    if (!this.isolateId) return
    const uri = rootPath.startsWith('file://') ? rootPath : `file://${rootPath}`
    await this.callRpc('ext.flutter.inspector.addPubRootDirectories', {
      isolateId: this.isolateId,
      arg0: uri
    }).catch(() => undefined)
  }

  private requireIsolateId(): string {
    if (!this.socket || !this.isolateId) {
      throw new Error('No active Flutter VM Service connection')
    }
    return this.isolateId
  }

  private callRpc(method: string, params: Record<string, unknown>, timeoutMs = 8000): Promise<unknown> {
    const socket = this.socket
    if (!socket) {
      return Promise.reject(new Error('Not connected to Dart VM Service'))
    }
    const id = String(this.nextId++)
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params })

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`RPC timeout for ${method}`))
      }, timeoutMs)

      this.pending.set(id, { resolve, reject, timer })
      try {
        socket.send(payload)
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private readonly handleMessage = (event: unknown): void => {
    const rawData = (event as { data?: unknown })?.data
    const text = typeof rawData === 'string' ? rawData : String(rawData ?? '')
    let message: Record<string, unknown>
    try {
      message = JSON.parse(text) as Record<string, unknown>
    } catch {
      return
    }

    if (typeof message.id === 'string' || typeof message.id === 'number') {
      const key = String(message.id)
      const pending = this.pending.get(key)
      if (!pending) return
      this.pending.delete(key)
      clearTimeout(pending.timer)
      if (message.error && typeof message.error === 'object') {
        const err = message.error as { message?: string; data?: { details?: string } }
        pending.reject(new Error(err.data?.details ?? err.message ?? 'VM Service RPC error'))
      } else {
        pending.resolve(message.result)
      }
      return
    }

    if (message.method === 'streamNotify' && message.params && typeof message.params === 'object') {
      this.handleStreamEvent(message.params as { streamId?: string; event?: Record<string, unknown> })
    }
  }

  private readonly handleClose = (): void => {
    if (!this.socket) return
    this.disconnect(true)
  }

  private handleStreamEvent(params: { streamId?: string; event?: Record<string, unknown> }): void {
    const streamId = params.streamId
    const ev = params.event
    if (!ev) return

    const kind = typeof ev.kind === 'string' ? ev.kind : ''

    if (streamId === 'Extension' && ev.extensionKind === 'Flutter.ServiceExtensionStateChanged') {
      const data = ev.extensionData as { extension?: string; value?: unknown } | undefined
      if (data?.extension === 'ext.flutter.inspector.show') {
        const enabled = data.value === true || data.value === 'true'
        if (enabled !== this.inspecting) {
          this.inspecting = enabled
          this.callbacks.onInspectModeChanged?.(enabled)
        }
      }
      return
    }

    if (streamId === 'Isolate' && (kind === 'IsolateRunnable' || kind === 'IsolateReload')) {
      void this.attachFlutterIsolate()
        .then(() => (this.projectRoot ? this.registerPubRootDirectory(this.projectRoot) : undefined))
        .catch(() => undefined)
      return
    }

    if (!this.inspecting) return

    if (streamId === 'Debug' && kind === 'Inspect') {
      this.scheduleSelectionFetch()
      return
    }

    if (streamId === 'ToolEvent' && ev.extensionKind === 'navigate') {
      const data = ev.extensionData as {
        source?: string
        fileUri?: string
        line?: number
        column?: number
      } | undefined
      if (data?.source === 'flutter.inspector') {
        const fallback =
          typeof data.fileUri === 'string'
            ? {
                file: data.fileUri,
                line: typeof data.line === 'number' ? data.line : 1,
                column: typeof data.column === 'number' ? data.column : 1
              }
            : undefined
        this.scheduleSelectionFetch(fallback)
      }
    }
  }

  private scheduleSelectionFetch(fallbackLocation?: WidgetLocation): void {
    if (this.selectionDebounceTimer) {
      clearTimeout(this.selectionDebounceTimer)
    }
    this.selectionDebounceTimer = setTimeout(() => {
      this.selectionDebounceTimer = null
      void this.fetchSelectedWidget(fallbackLocation)
        .then((info) => {
          if (!info) return
          const now = Date.now()
          // Deduplicate Debug.Inspect + ToolEvent.navigate fired from a single tap.
          if (info.selectionKey === this.lastSelectionKey && now - this.lastSelectionAt < 600) {
            return
          }
          this.lastSelectionKey = info.selectionKey
          this.lastSelectionAt = now
          this.callbacks.onWidgetSelected?.(info)
        })
        .catch(() => undefined)
    }, 80)
  }
}

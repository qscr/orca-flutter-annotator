import {
  atom,
  Badge,
  Button,
  Card,
  Code,
  CodeView,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  on,
  plugin,
  RadioGroup,
  read,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import { formatFlutterFeedbackMarkdown, shortenFilePath } from './markdown'
import {
  WORKTREE_ISOLATED_DEVICE_ID,
  type AnnotationIntent,
  type AnnotatorSnapshot,
  type DevicePlatform,
  type FlutterDevice,
  type LaunchProfile,
  type ParentWidgetCandidate,
  type SimActionKind,
  type WidgetAnnotation,
  type WidgetDraft,
  type WorkflowTemplateSummary
} from './protocol'

const DEFAULT_WORKSPACE_KEY = '__default__'

const EMPTY_SNAPSHOT: AnnotatorSnapshot = {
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
  draft: null,
  annotations: [],
  targets: [],
  devices: [],
  launchProfiles: [],
  workflowAvailable: false,
  workflowTemplates: [],
  workflowDefaultAgent: null,
  workspaceId: null,
  workspacePath: null
}

const snapshotAtom = atom<AnnotatorSnapshot>(EMPTY_SNAPSHOT)
const manualUrlAtom = atom('manualVmUrl', '', { persist: 'workspace' })
const selectedTargetAtom = atom('selectedTarget', '', { persist: 'workspace' })
const selectedPlatformAtom = atom<DevicePlatform>('selectedPlatform', 'ios', { persist: 'workspace' })
const selectedDeviceAtom = atom('selectedDeviceV2', '', { persist: 'workspace' })
const selectedProfileAtom = atom('selectedProfile', '', { persist: 'workspace' })
const selectedWorkflowTemplateAtom = atom('selectedWorkflowTemplate', '', { persist: 'workspace' })
const workflowObjectiveByWorkspaceAtom = atom<Record<string, string>>({})
const workflowWorktreeByWorkspaceAtom = atom<Record<string, string>>({})
const busyAtom = atom(false)
const feedbackNoticeAtom = atom<string | null>(null)
const confirmDeleteCloneAtom = atom(false)
// Local synchronous text buffers scoped per worktree avoid IPC lag and cross-worktree leaks.
const draftFeedbackByWorkspaceAtom = atom<Record<string, string | null>>({})
const annotationFeedbacksByWorkspaceAtom = atom<Record<string, Record<string, string>>>({})

const FEEDBACK_SYNC_DEBOUNCE_MS = 250
const draftFeedbackTimers = new Map<string, ReturnType<typeof setTimeout>>()
const annotationFeedbackTimers = new Map<string, ReturnType<typeof setTimeout>>()
let lastWorkspaceKey: string | null = null

function workspaceKeyOf(workspaceId: string | null): string {
  return workspaceId ?? DEFAULT_WORKSPACE_KEY
}

function annotationTimerKey(wsKey: string, id: string): string {
  return `${wsKey}:${id}`
}

function clearDraftFeedbackTimer(wsKey: string): void {
  const timer = draftFeedbackTimers.get(wsKey)
  if (timer) {
    clearTimeout(timer)
    draftFeedbackTimers.delete(wsKey)
  }
}

function clearAnnotationFeedbackTimer(wsKey: string, id: string): void {
  const key = annotationTimerKey(wsKey, id)
  const timer = annotationFeedbackTimers.get(key)
  if (timer) {
    clearTimeout(timer)
    annotationFeedbackTimers.delete(key)
  }
}

function clearWorkspaceFeedbackTimers(wsKey: string): void {
  clearDraftFeedbackTimer(wsKey)
  const prefix = `${wsKey}:`
  for (const [key, timer] of annotationFeedbackTimers.entries()) {
    if (key.startsWith(prefix)) {
      clearTimeout(timer)
      annotationFeedbackTimers.delete(key)
    }
  }
}

function clearAllFeedbackTimers(): void {
  for (const timer of draftFeedbackTimers.values()) {
    clearTimeout(timer)
  }
  draftFeedbackTimers.clear()
  for (const timer of annotationFeedbackTimers.values()) {
    clearTimeout(timer)
  }
  annotationFeedbackTimers.clear()
}

function setDraftFeedbackFor(wsKey: string, value: string | null): void {
  const current = read(draftFeedbackByWorkspaceAtom)
  if (value === null) {
    if (!(wsKey in current)) return
    const next = { ...current }
    delete next[wsKey]
    set(draftFeedbackByWorkspaceAtom, next)
    return
  }
  set(draftFeedbackByWorkspaceAtom, { ...current, [wsKey]: value })
}

function setAnnotationFeedbacksFor(wsKey: string, nextMap: Record<string, string>): void {
  const current = read(annotationFeedbacksByWorkspaceAtom)
  if (Object.keys(nextMap).length === 0) {
    if (!(wsKey in current)) return
    const next = { ...current }
    delete next[wsKey]
    set(annotationFeedbacksByWorkspaceAtom, next)
    return
  }
  set(annotationFeedbacksByWorkspaceAtom, { ...current, [wsKey]: nextMap })
}

function currentDraftFeedback(wsKey: string): string {
  const local = read(draftFeedbackByWorkspaceAtom)[wsKey]
  if (local !== undefined && local !== null) return local
  return read(snapshotAtom).draft?.feedback ?? ''
}

function syncSelectedDevice(
  devices: readonly FlutterDevice[],
  platform: DevicePlatform,
  worktreeDeviceId?: string | null,
  hasWorkspacePath = false
): void {
  const ofPlatform = devices.filter((d) => d.platform === platform)
  const current = read(selectedDeviceAtom)

  if (platform === 'ios') {
    const owned = worktreeDeviceId ? ofPlatform.find((d) => d.id === worktreeDeviceId) : undefined
    const allowAutoClone = hasWorkspacePath && !owned
    const validIds = new Set(ofPlatform.map((d) => d.id))
    if (allowAutoClone) validIds.add(WORKTREE_ISOLATED_DEVICE_ID)

    // If the worktree clone was just provisioned, promote selection from auto-clone placeholder to its real UDID.
    if (owned && current === WORKTREE_ISOLATED_DEVICE_ID) {
      set(selectedDeviceAtom, owned.id)
      return
    }
    if (current && validIds.has(current)) {
      return
    }
    if (owned) {
      set(selectedDeviceAtom, owned.id)
      return
    }
    if (allowAutoClone) {
      set(selectedDeviceAtom, WORKTREE_ISOLATED_DEVICE_ID)
      return
    }
  }

  if (ofPlatform.length === 0) {
    if (current) set(selectedDeviceAtom, '')
    return
  }
  if (!ofPlatform.some((d) => d.id === current)) {
    const preferred = ofPlatform.find((d) => d.state === 'booted') ?? ofPlatform[0]
    set(selectedDeviceAtom, preferred.id)
  }
}

function workflowTemplateKey(template: WorkflowTemplateSummary): string {
  return `${template.source}:${template.id}`
}

function syncSelectedWorkflowTemplate(templates: readonly WorkflowTemplateSummary[]): void {
  const current = read(selectedWorkflowTemplateAtom)
  if (templates.length === 0) {
    if (current) set(selectedWorkflowTemplateAtom, '')
    return
  }
  if (!templates.some((tpl) => workflowTemplateKey(tpl) === current)) {
    const preferred = templates.find((tpl) => tpl.missingWorkers.length === 0) ?? templates[0]
    set(selectedWorkflowTemplateAtom, workflowTemplateKey(preferred))
  }
}

function resolveSelectedWorkflowTemplate(snapshot: AnnotatorSnapshot): WorkflowTemplateSummary | null {
  if (snapshot.workflowTemplates.length === 0) return null
  const key = read(selectedWorkflowTemplateAtom)
  return (
    snapshot.workflowTemplates.find((tpl) => workflowTemplateKey(tpl) === key) ??
    snapshot.workflowTemplates.find((tpl) => tpl.missingWorkers.length === 0) ??
    snapshot.workflowTemplates[0]
  )
}

function syncSelectedProfile(profiles: readonly LaunchProfile[]): void {
  const current = read(selectedProfileAtom)
  if (profiles.length === 0) {
    if (current) set(selectedProfileAtom, '')
    return
  }
  if (!profiles.some((p) => p.id === current)) {
    set(selectedProfileAtom, profiles[0].id)
  }
}

function applySnapshot(next: AnnotatorSnapshot): void {
  const wsKey = workspaceKeyOf(next.workspaceId)
  const workspaceSwitched = lastWorkspaceKey !== null && lastWorkspaceKey !== wsKey
  lastWorkspaceKey = wsKey

  set(snapshotAtom, next)

  if (workspaceSwitched) {
    set(feedbackNoticeAtom, null)
    set(manualUrlAtom, next.vmServiceUrl)
  } else if (next.vmServiceUrl && !read(manualUrlAtom)) {
    set(manualUrlAtom, next.vmServiceUrl)
  }

  if (!next.draft) {
    clearDraftFeedbackTimer(wsKey)
    setDraftFeedbackFor(wsKey, null)
  }

  const localFeedbacks = read(annotationFeedbacksByWorkspaceAtom)[wsKey]
  if (localFeedbacks && Object.keys(localFeedbacks).length > 0) {
    const validIds = new Set(next.annotations.map((item) => item.id))
    let changed = false
    const pruned: Record<string, string> = {}
    for (const [id, text] of Object.entries(localFeedbacks)) {
      if (validIds.has(id)) {
        pruned[id] = text
      } else {
        clearAnnotationFeedbackTimer(wsKey, id)
        changed = true
      }
    }
    if (changed) {
      setAnnotationFeedbacksFor(wsKey, pruned)
    }
  }

  const currentTarget = read(selectedTargetAtom)
  if (next.targets.length === 0) {
    if (currentTarget) set(selectedTargetAtom, '')
  } else if (!next.targets.some((t) => t.terminalId === currentTarget)) {
    set(selectedTargetAtom, next.targets[0].terminalId)
  }
  syncSelectedDevice(
    next.devices,
    read(selectedPlatformAtom),
    next.worktreeDeviceId,
    Boolean(next.workspacePath)
  )
  syncSelectedProfile(next.launchProfiles)
  syncSelectedWorkflowTemplate(next.workflowTemplates)
}

async function runAction<T>(fn: () => Promise<T>): Promise<T | null> {
  set(busyAtom, true)
  set(feedbackNoticeAtom, null)
  try {
    return await fn()
  } catch (error) {
    set(feedbackNoticeAtom, error instanceof Error ? error.message : String(error))
    return null
  } finally {
    set(busyAtom, false)
  }
}

async function refreshDevices(): Promise<void> {
  const next = await runAction(() => plugin.request('annotator.refreshDevices'))
  if (next) applySnapshot(next)
}

async function launchApp(): Promise<void> {
  const platform = read(selectedPlatformAtom)
  const deviceId = read(selectedDeviceAtom) || undefined
  const profileId = read(selectedProfileAtom) || undefined
  const next = await runAction(() =>
    plugin.request('annotator.launch', {
      platform,
      ...(deviceId ? { deviceId } : {}),
      ...(profileId ? { profileId } : {})
    })
  )
  if (next) applySnapshot(next)
}

async function flutterControl(action: 'reload' | 'restart' | 'stop'): Promise<void> {
  const next = await runAction(() => plugin.request('annotator.flutterControl', { action }))
  if (next) {
    applySnapshot(next)
    if (!next.lastError) {
      if (action === 'reload') set(feedbackNoticeAtom, 'Hot Reload triggered')
      if (action === 'restart') set(feedbackNoticeAtom, 'Hot Restart triggered')
      if (action === 'stop') set(feedbackNoticeAtom, 'Flutter app stopped')
    }
  }
}

async function openDeviceWindow(): Promise<void> {
  const result = await runAction(() => plugin.request('annotator.openDeviceWindow'))
  if (!result?.opened) {
    set(feedbackNoticeAtom, 'Could not open the emulator tab — make sure a device is running')
  }
}

async function runSimAction(action: SimActionKind): Promise<void> {
  set(confirmDeleteCloneAtom, false)
  const next = await runAction(() => plugin.request('annotator.simAction', { action }))
  if (next) {
    applySnapshot(next)
    if (!next.lastError) {
      const notices: Record<SimActionKind, string> = {
        templateInit: 'Reference simulator orca-base-template opened — sign in, then click Seal template',
        templateSeal: 'Reference simulator sealed (Shutdown) and ready for cloning',
        reopen: 'Worktree simulator reopened without rebuild',
        finish: 'Simulator shut down (clone preserved) and global sim slot released',
        deleteClone: 'Worktree simulator clone deleted'
      }
      set(feedbackNoticeAtom, notices[action])
    }
  }
}

async function refreshLogs(): Promise<void> {
  const next = await runAction(() => plugin.request('annotator.refreshLogs'))
  if (next) applySnapshot(next)
}

async function copyLogs(): Promise<void> {
  const result = await runAction(() => plugin.request('annotator.copyLogs'))
  if (result?.copied) {
    set(feedbackNoticeAtom, 'Console logs copied to clipboard')
  }
}

async function discover(): Promise<void> {
  const next = await runAction(() => plugin.request('annotator.discover'))
  if (next) applySnapshot(next)
}

async function connectManual(): Promise<void> {
  const url = read(manualUrlAtom).trim()
  if (!url) return
  const next = await runAction(() => plugin.request('annotator.connect', { url }))
  if (next) applySnapshot(next)
}

async function disconnect(): Promise<void> {
  const next = await runAction(() => plugin.request('annotator.disconnect'))
  if (next) applySnapshot(next)
}

async function toggleInspect(): Promise<void> {
  const enabled = !read(snapshotAtom).inspecting
  const next = await runAction(() => plugin.request('annotator.setInspect', { enabled }))
  if (next) applySnapshot(next)
}

async function captureCurrent(): Promise<void> {
  const next = await runAction(() => plugin.request('annotator.captureCurrent'))
  if (next) applySnapshot(next)
}

function onDraftFeedbackInput(value: string): void {
  const wsId = read(snapshotAtom).workspaceId
  const wsKey = workspaceKeyOf(wsId)
  setDraftFeedbackFor(wsKey, value)
  clearDraftFeedbackTimer(wsKey)
  const timer = setTimeout(() => {
    draftFeedbackTimers.delete(wsKey)
    const latest = read(draftFeedbackByWorkspaceAtom)[wsKey]
    if (latest === undefined || latest === null) return
    void plugin
      .request('annotator.updateDraft', {
        feedback: latest,
        ...(wsId ? { workspaceId: wsId } : {})
      })
      .catch(() => undefined)
  }, FEEDBACK_SYNC_DEBOUNCE_MS)
  draftFeedbackTimers.set(wsKey, timer)
}

async function updateDraft(patch: {
  intent?: AnnotationIntent
  feedback?: string
  selectedCandidateIndex?: number
}): Promise<void> {
  const wsId = read(snapshotAtom).workspaceId
  const wsKey = workspaceKeyOf(wsId)
  clearDraftFeedbackTimer(wsKey)
  const feedback = patch.feedback !== undefined ? patch.feedback : currentDraftFeedback(wsKey)
  const next = await plugin.request('annotator.updateDraft', {
    ...patch,
    feedback,
    ...(wsId ? { workspaceId: wsId } : {})
  })
  applySnapshot(next)
}

async function commitDraft(): Promise<void> {
  const wsKey = workspaceKeyOf(read(snapshotAtom).workspaceId)
  clearDraftFeedbackTimer(wsKey)
  const feedback = currentDraftFeedback(wsKey)
  const next = await runAction(() => plugin.request('annotator.commitDraft', { feedback }))
  if (next) applySnapshot(next)
}

async function discardDraft(): Promise<void> {
  const wsKey = workspaceKeyOf(read(snapshotAtom).workspaceId)
  clearDraftFeedbackTimer(wsKey)
  setDraftFeedbackFor(wsKey, null)
  const next = await plugin.request('annotator.discardDraft')
  applySnapshot(next)
}

async function copyDraft(): Promise<void> {
  const wsKey = workspaceKeyOf(read(snapshotAtom).workspaceId)
  clearDraftFeedbackTimer(wsKey)
  const feedback = currentDraftFeedback(wsKey)
  const result = await runAction(() => plugin.request('annotator.copyDraft', { feedback }))
  if (result?.copied) {
    set(feedbackNoticeAtom, 'Annotation copied to clipboard (Cmd+V)')
  }
}

async function sendDraft(): Promise<void> {
  const terminalId = read(selectedTargetAtom)
  if (!terminalId) {
    await copyDraft()
    return
  }
  const wsKey = workspaceKeyOf(read(snapshotAtom).workspaceId)
  clearDraftFeedbackTimer(wsKey)
  const feedback = currentDraftFeedback(wsKey)
  const result = await runAction(() => plugin.request('annotator.sendDraft', { terminalId, feedback }))
  if (result) {
    applySnapshot(result.snapshot)
    set(feedbackNoticeAtom, result.sent ? 'Annotation sent to agent' : 'Terminal did not accept input')
  }
}

function onAnnotationFeedbackInput(id: string, value: string): void {
  const wsId = read(snapshotAtom).workspaceId
  const wsKey = workspaceKeyOf(wsId)
  const currentForWs = read(annotationFeedbacksByWorkspaceAtom)[wsKey] ?? {}
  setAnnotationFeedbacksFor(wsKey, { ...currentForWs, [id]: value })
  clearAnnotationFeedbackTimer(wsKey, id)
  const timerKey = annotationTimerKey(wsKey, id)
  const timer = setTimeout(() => {
    annotationFeedbackTimers.delete(timerKey)
    const latest = read(annotationFeedbacksByWorkspaceAtom)[wsKey]?.[id]
    if (latest === undefined) return
    void plugin
      .request('annotator.update', {
        id,
        feedback: latest,
        ...(wsId ? { workspaceId: wsId } : {})
      })
      .catch(() => undefined)
  }, FEEDBACK_SYNC_DEBOUNCE_MS)
  annotationFeedbackTimers.set(timerKey, timer)
}

async function flushAnnotationFeedbacks(): Promise<void> {
  const snapshot = read(snapshotAtom)
  const wsId = snapshot.workspaceId
  const wsKey = workspaceKeyOf(wsId)
  const localFeedbacks = read(annotationFeedbacksByWorkspaceAtom)[wsKey] ?? {}
  const pending: Promise<unknown>[] = []
  for (const item of snapshot.annotations) {
    clearAnnotationFeedbackTimer(wsKey, item.id)
    const local = localFeedbacks[item.id]
    if (local !== undefined && local !== item.feedback) {
      pending.push(
        plugin.request('annotator.update', {
          id: item.id,
          feedback: local,
          ...(wsId ? { workspaceId: wsId } : {})
        })
      )
    }
  }
  if (pending.length > 0) {
    await Promise.all(pending)
  }
}

async function updateAnnotation(id: string, patch: { intent?: AnnotationIntent; feedback?: string }): Promise<void> {
  const wsId = read(snapshotAtom).workspaceId
  const wsKey = workspaceKeyOf(wsId)
  clearAnnotationFeedbackTimer(wsKey, id)
  const local = read(annotationFeedbacksByWorkspaceAtom)[wsKey]?.[id]
  const feedback = patch.feedback !== undefined ? patch.feedback : local
  const next = await plugin.request('annotator.update', {
    id,
    ...patch,
    ...(feedback !== undefined ? { feedback } : {}),
    ...(wsId ? { workspaceId: wsId } : {})
  })
  applySnapshot(next)
}

async function removeAnnotation(id: string): Promise<void> {
  const wsKey = workspaceKeyOf(read(snapshotAtom).workspaceId)
  clearAnnotationFeedbackTimer(wsKey, id)
  const next = await plugin.request('annotator.remove', { id })
  applySnapshot(next)
}

async function clearAnnotations(): Promise<void> {
  const wsKey = workspaceKeyOf(read(snapshotAtom).workspaceId)
  clearWorkspaceFeedbackTimers(wsKey)
  setDraftFeedbackFor(wsKey, null)
  setAnnotationFeedbacksFor(wsKey, {})
  const next = await plugin.request('annotator.clear')
  applySnapshot(next)
}

async function copyMarkdown(): Promise<void> {
  const result = await runAction(async () => {
    await flushAnnotationFeedbacks()
    return plugin.request('annotator.copyMarkdown')
  })
  if (result?.copied) {
    set(feedbackNoticeAtom, 'Markdown copied to clipboard — paste it into agent chat (Cmd+V)')
  } else if (result?.markdown) {
    set(feedbackNoticeAtom, 'Could not copy automatically — expand the Markdown preview below')
  }
}

async function sendToAgent(): Promise<void> {
  const terminalId = read(selectedTargetAtom)
  if (!terminalId) {
    set(feedbackNoticeAtom, 'Select an agent terminal or click Copy Markdown for a chat tab')
    return
  }
  const result = await runAction(async () => {
    await flushAnnotationFeedbacks()
    return plugin.request('annotator.sendToAgent', { terminalId, clearAfterSend: true })
  })
  if (result) {
    applySnapshot(result.snapshot)
    set(feedbackNoticeAtom, result.sent ? 'Feedback sent to agent' : 'Terminal did not accept input')
  }
}

async function startWorkflow(mode: 'run' | 'prefill', options?: { useDraft?: boolean }): Promise<void> {
  const snapshot = read(snapshotAtom)
  const template = resolveSelectedWorkflowTemplate(snapshot)
  if (!template) {
    set(feedbackNoticeAtom, 'No Workflow template available')
    return
  }
  const wsKey = workspaceKeyOf(snapshot.workspaceId)
  const useDraft = options?.useDraft === true
  const result = await runAction(async () => {
    let draftFeedback: string | undefined
    if (useDraft) {
      clearDraftFeedbackTimer(wsKey)
      draftFeedback = currentDraftFeedback(wsKey)
    } else {
      await flushAnnotationFeedbacks()
    }
    const objective = (read(workflowObjectiveByWorkspaceAtom)[wsKey] ?? '').trim()
    const worktreeName = (read(workflowWorktreeByWorkspaceAtom)[wsKey] ?? '').trim()
    return plugin.request('annotator.startWorkflow', {
      templateId: template.id,
      source: template.source,
      mode,
      ...(objective ? { objective } : {}),
      ...(worktreeName ? { worktreeName } : {}),
      useDraft,
      ...(draftFeedback !== undefined ? { draftFeedback } : {}),
      clearAfterSend: mode === 'run'
    })
  })
  if (result) {
    applySnapshot(result.snapshot)
    if (result.ok) {
      if (mode === 'run') {
        const nextObjectives = { ...read(workflowObjectiveByWorkspaceAtom) }
        delete nextObjectives[wsKey]
        set(workflowObjectiveByWorkspaceAtom, nextObjectives)
        const nextWorktrees = { ...read(workflowWorktreeByWorkspaceAtom) }
        delete nextWorktrees[wsKey]
        set(workflowWorktreeByWorkspaceAtom, nextWorktrees)
        set(feedbackNoticeAtom, `Workflow "${template.title}" started — opened Workflow panel`)
      } else {
        set(feedbackNoticeAtom, `Opened Workflow with "${template.title}" prefilled`)
      }
    } else if (result.error) {
      set(feedbackNoticeAtom, result.error)
    }
  }
}

export function setup(ctx: PanelContext): void {
  lastWorkspaceKey = null
  ctx.subscriptions.push({
    dispose: () => {
      clearAllFeedbackTimers()
      lastWorkspaceKey = null
    }
  })
  ctx.subscriptions.push(plugin.on('annotator.changed', applySnapshot))
  ctx.subscriptions.push(
    on('workspace.changed', () => {
      void plugin.request('annotator.state').then(applySnapshot).catch(() => undefined)
    })
  )
  ctx.subscriptions.push(
    on('agent.status.changed', () => {
      void plugin.request('annotator.state').then(applySnapshot).catch(() => undefined)
    })
  )
  void plugin.request('annotator.state').then(applySnapshot).catch(() => undefined)
}

function statusBadge(snapshot: AnnotatorSnapshot) {
  if (snapshot.launching) {
    return <Badge tone="warning">Launching…</Badge>
  }
  if (snapshot.inspecting) {
    return <Badge tone="accent">Inspecting</Badge>
  }
  switch (snapshot.status) {
    case 'connected':
      return <Badge tone="success">Connected</Badge>
    case 'connecting':
      return <Badge tone="warning">Connecting…</Badge>
    case 'error':
      return <Badge tone="danger">Error</Badge>
    default:
      return <Badge tone="neutral">Disconnected</Badge>
  }
}

function formatCandidateOption(
  candidate: ParentWidgetCandidate,
  index: number,
  workspacePath: string | null
): string {
  const prefix = index === 0 ? '' : '↑ '.repeat(Math.min(index, 3))
  if (!candidate.location) {
    return `${prefix}${candidate.widgetName}`
  }
  const shortFile = shortenFilePath(candidate.location.file, workspacePath)
  const fileName = shortFile.split('/').pop() ?? shortFile
  return `${prefix}${candidate.widgetName} (${fileName}:${candidate.location.line})`
}

function LaunchSection(props: {
  snapshot: AnnotatorSnapshot
  platform: DevicePlatform
  selectedDevice: string
  selectedProfile: string
  busy: boolean
}) {
  const { snapshot, platform, selectedDevice, selectedProfile, busy } = props
  const platformDevices = snapshot.devices.filter((d) => d.platform === platform)
  const isBusy = busy || snapshot.launching
  const profiles = snapshot.launchProfiles

  const content = (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <RadioGroup
          label="Platform"
          labelHidden
          orientation="horizontal"
          value={platform}
          options={[
            { value: 'ios', label: 'iOS' },
            { value: 'android', label: 'Android' }
          ]}
          onChange={(value) => {
            const nextPlatform: DevicePlatform = value === 'android' ? 'android' : 'ios'
            set(selectedPlatformAtom, nextPlatform)
            syncSelectedDevice(
              snapshot.devices,
              nextPlatform,
              snapshot.worktreeDeviceId,
              Boolean(snapshot.workspacePath)
            )
          }}
        />
        <IconButton
          icon="refresh"
          label="Refresh devices and launch profiles"
          variant="ghost"
          size="xs"
          disabled={isBusy}
          onPress={() => void refreshDevices()}
        />
      </Row>

      {(() => {
        const ownedIos =
          platform === 'ios' && snapshot.worktreeDeviceId
            ? platformDevices.find((d) => d.id === snapshot.worktreeDeviceId)
            : undefined
        const deviceOptions = [
          ...(platform === 'ios' && snapshot.workspacePath && !ownedIos
            ? [{ value: WORKTREE_ISOLATED_DEVICE_ID, label: 'Isolated for this worktree (auto-clone)' }]
            : []),
          ...platformDevices.map((d) => {
            const isOwned = platform === 'ios' && d.id === snapshot.worktreeDeviceId
            const baseName = isOwned ? `Isolated (${d.name})` : d.name
            return {
              value: d.id,
              label: d.state === 'booted' ? `${baseName} · booted` : baseName
            }
          })
        ]
        if (deviceOptions.length === 0) {
          return (
            <Text muted size="xs">
              Loading devices or no {platform === 'ios' ? 'iOS Simulators' : 'Android Emulators'} available.
            </Text>
          )
        }
        const effectiveValue = deviceOptions.some((o) => o.value === selectedDevice)
          ? selectedDevice
          : deviceOptions[0].value
        return (
          <Select
            label="Device"
            labelHidden
            value={effectiveValue}
            options={deviceOptions}
            onChange={(value) => set(selectedDeviceAtom, value)}
          />
        )
      })()}

      {profiles.length > 1 ? (
        <Select
          label="Launch profile"
          value={selectedProfile || profiles[0].id}
          options={profiles.map((profile) => ({
            value: profile.id,
            label: profile.name
          }))}
          onChange={(value) => set(selectedProfileAtom, value)}
        />
      ) : null}

      <Row gap="xs" wrap>
        <Button
          variant="solid"
          tone="accent"
          size="sm"
          icon="play"
          disabled={isBusy}
          onPress={() => void launchApp()}
        >
          {platform === 'ios' ? 'Launch iOS' : 'Launch Android'}
        </Button>
        {snapshot.flutterTerminalId || snapshot.canControlFlutter || snapshot.canHotReload ? (
          <Button
            variant="outline"
            size="sm"
            icon="zap"
            disabled={isBusy}
            tooltip="Hot Reload (r)"
            onPress={() => void flutterControl('reload')}
          >
            Reload
          </Button>
        ) : null}
        {snapshot.flutterTerminalId || snapshot.canControlFlutter ? (
          <Button
            variant="outline"
            size="sm"
            icon="refresh"
            disabled={isBusy}
            tooltip="Hot Restart (R)"
            onPress={() => void flutterControl('restart')}
          >
            Restart
          </Button>
        ) : null}
        {snapshot.flutterTerminalId || snapshot.canControlFlutter ? (
          <Button
            variant="ghost"
            size="sm"
            tone="danger"
            icon="stop"
            disabled={busy}
            tooltip="Stop flutter run (q)"
            onPress={() => void flutterControl('stop')}
          >
            Stop
          </Button>
        ) : null}
      </Row>

      {snapshot.launchMessage ? (
        <Row gap="xs" align="center">
          <Spinner label="Launching app" />
          <Text size="xs" tone="warning">
            {snapshot.launchMessage}
          </Text>
        </Row>
      ) : null}

      {snapshot.launching && snapshot.launchLogs.length > 0 ? (
        <CodeView code={snapshot.launchLogs.join('\n')} label="flutter run output" maxHeight="sm" wrap />
      ) : null}

      {!snapshot.launching && (snapshot.launchLogs.length > 0 || snapshot.flutterTerminalId || snapshot.hasLogSource) ? (
        <Collapsible
          title={snapshot.lastError ? 'flutter run console (error logs)' : 'flutter run console'}
          defaultOpen={Boolean(snapshot.lastError)}
        >
          <Stack gap="xs">
            <Row justify="end" gap="xs">
              {snapshot.launchLogs.length > 0 ? (
                <Button size="xs" variant="ghost" icon="copy" disabled={busy} onPress={() => void copyLogs()}>
                  Copy logs
                </Button>
              ) : null}
              {snapshot.flutterTerminalId || snapshot.hasLogSource ? (
                <Button size="xs" variant="ghost" icon="refresh" disabled={busy} onPress={() => void refreshLogs()}>
                  Refresh logs
                </Button>
              ) : null}
            </Row>
            {snapshot.launchLogs.length > 0 ? (
              <CodeView code={snapshot.launchLogs.join('\n')} label="flutter run console" maxHeight="md" wrap />
            ) : (
              <Text muted size="xs">
                Click Refresh logs to read the latest terminal output.
              </Text>
            )}
          </Stack>
        </Collapsible>
      ) : null}
    </Stack>
  )

  if (snapshot.status === 'connected' && !snapshot.launching) {
    return (
      <Stack gap="sm">
        <Row gap="xs" wrap>
          <Button
            variant="outline"
            size="sm"
            icon="layers"
            disabled={busy}
            tooltip="Open or focus Orca's embedded emulator tab"
            onPress={() => void openDeviceWindow()}
          >
            Emulator tab
          </Button>
          {snapshot.flutterTerminalId || snapshot.canControlFlutter || snapshot.canHotReload || snapshot.status === 'connected' ? (
            <Button
              variant="outline"
              size="sm"
              icon="zap"
              disabled={busy}
              tooltip="Hot Reload (r)"
              onPress={() => void flutterControl('reload')}
            >
              Reload
            </Button>
          ) : null}
          {snapshot.flutterTerminalId || snapshot.canControlFlutter ? (
            <Button
              variant="outline"
              size="sm"
              icon="refresh"
              disabled={busy}
              tooltip="Hot Restart (R)"
              onPress={() => void flutterControl('restart')}
            >
              Restart
            </Button>
          ) : null}
          {snapshot.flutterTerminalId || snapshot.canControlFlutter ? (
            <Button
              variant="ghost"
              size="sm"
              tone="danger"
              icon="stop"
              disabled={busy}
              tooltip="Stop flutter run (q)"
              onPress={() => void flutterControl('stop')}
            >
              Stop
            </Button>
          ) : null}
        </Row>

        {snapshot.launchLogs.length > 0 || snapshot.flutterTerminalId || snapshot.hasLogSource ? (
          <Collapsible title="flutter run console" defaultOpen={false}>
            <Stack gap="xs">
              <Row justify="end" gap="xs">
                {snapshot.launchLogs.length > 0 ? (
                  <Button size="xs" variant="ghost" icon="copy" disabled={busy} onPress={() => void copyLogs()}>
                    Copy logs
                  </Button>
                ) : null}
                <Button size="xs" variant="ghost" icon="refresh" disabled={busy} onPress={() => void refreshLogs()}>
                  Refresh logs
                </Button>
              </Row>
              {snapshot.launchLogs.length > 0 ? (
                <CodeView code={snapshot.launchLogs.join('\n')} label="flutter run console" maxHeight="md" wrap />
              ) : (
                <Text muted size="xs">
                  Click Refresh logs to read the latest terminal output.
                </Text>
              )}
            </Stack>
          </Collapsible>
        ) : null}

        <Collapsible title="Switch platform / relaunch (iOS / Android)" defaultOpen={false}>
          {content}
        </Collapsible>
      </Stack>
    )
  }

  return (
    <Card title="Launch App" description="Pick a target platform and launch with one click">
      {content}
    </Card>
  )
}

function DraftCard(props: {
  draft: WidgetDraft
  feedbackValue: string
  workspacePath: string | null
  hasTarget: boolean
  hasWorkflow: boolean
  busy: boolean
}) {
  const { draft, feedbackValue, workspacePath, hasTarget, hasWorkflow, busy } = props
  const sourceLabel = draft.location
    ? `${shortenFilePath(draft.location.file, workspacePath)}:${draft.location.line}:${draft.location.column}`
    : null

  return (
    <Card
      title={`Selected · ${draft.widgetName}`}
      description={draft.textPreview ? `"${draft.textPreview.slice(0, 72)}"` : 'Tap another widget to re-select'}
    >
      <Stack gap="sm">
        {draft.candidates.length > 1 ? (
          <Select
            label="Widget or parent"
            value={String(draft.selectedCandidateIndex)}
            options={draft.candidates.map((candidate, index) => ({
              value: String(index),
              label: formatCandidateOption(candidate, index, workspacePath)
            }))}
            onChange={(value) => {
              const idx = Number.parseInt(value, 10)
              if (!Number.isNaN(idx)) {
                void updateDraft({ selectedCandidateIndex: idx })
              }
            }}
          />
        ) : null}

        {sourceLabel ? <Code>{sourceLabel}</Code> : null}

        {draft.widgetPath.length > 0 ? (
          <Text muted size="xs" truncate>
            {draft.widgetPath.join(' › ')}
          </Text>
        ) : null}

        <RadioGroup
          label="Draft intent"
          labelHidden
          orientation="horizontal"
          value={draft.intent}
          options={[
            { value: 'change', label: 'Change' },
            { value: 'question', label: 'Question' }
          ]}
          onChange={(value) => {
            const intent: AnnotationIntent = value === 'question' ? 'question' : 'change'
            void updateDraft({ intent })
          }}
        />

        <Textarea
          label="Feedback for selected widget"
          labelHidden
          rows={2}
          value={feedbackValue}
          placeholder="What should change? (Tapping another widget keeps your text)"
          onChange={(value) => onDraftFeedbackInput(value)}
          onSubmit={() => void commitDraft()}
        />

        <Row gap="xs" wrap>
          <Button variant="solid" tone="accent" size="sm" icon="add" disabled={busy} onPress={() => void commitDraft()}>
            Add
          </Button>
          {hasTarget ? (
            <Button variant="outline" size="sm" icon="agent" disabled={busy} onPress={() => void sendDraft()}>
              Send now
            </Button>
          ) : (
            <Button variant="outline" size="sm" icon="copy" disabled={busy} onPress={() => void copyDraft()}>
              Copy
            </Button>
          )}
          {hasWorkflow ? (
            <Button
              variant="outline"
              size="sm"
              icon="rocket"
              disabled={busy}
              tooltip="Open Workflow panel prefilled with this widget annotation"
              onPress={() => void startWorkflow('prefill', { useDraft: true })}
            >
              Workflow
            </Button>
          ) : null}
          <Button variant="ghost" size="sm" disabled={busy} onPress={() => void discardDraft()}>
            Discard
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

function AnnotationCard(props: { item: WidgetAnnotation; index: number; workspacePath: string | null }) {
  const { item, index, workspacePath } = props
  const sourceLabel = item.location
    ? `${shortenFilePath(item.location.file, workspacePath)}:${item.location.line}:${item.location.column}`
    : null

  return (
    <Card
      title={`${index + 1}. ${item.widgetName}`}
      description={item.textPreview ? `"${item.textPreview.slice(0, 72)}"` : undefined}
    >
      <Stack gap="sm">
        <Row justify="between" align="center">
          <RadioGroup
            label="Annotation intent"
            labelHidden
            orientation="horizontal"
            value={item.intent}
            options={[
              { value: 'change', label: 'Change' },
              { value: 'question', label: 'Question' }
            ]}
            onChange={(value) => {
              const intent: AnnotationIntent = value === 'question' ? 'question' : 'change'
              void updateAnnotation(item.id, { intent })
            }}
          />
          <IconButton
            icon="delete"
            label="Remove annotation"
            variant="ghost"
            size="xs"
            tone="danger"
            onPress={() => void removeAnnotation(item.id)}
          />
        </Row>

        {sourceLabel ? <Code>{sourceLabel}</Code> : null}

        {item.widgetPath.length > 0 ? (
          <Text muted size="xs" truncate>
            {item.widgetPath.join(' › ')}
          </Text>
        ) : null}

        <Textarea
          label="Widget feedback"
          labelHidden
          rows={2}
          value={item.feedback}
          placeholder="Describe what to change or ask…"
          onChange={(value) => onAnnotationFeedbackInput(item.id, value)}
        />
      </Stack>
    </Card>
  )
}

function WorkflowSection(props: {
  snapshot: AnnotatorSnapshot
  selectedTemplateKey: string
  objective: string
  worktreeName: string
  wsKey: string
  busy: boolean
}) {
  const { snapshot, selectedTemplateKey, objective, worktreeName, wsKey, busy } = props
  if (!snapshot.workflowAvailable || snapshot.workflowTemplates.length === 0) {
    return null
  }
  const activeTemplate =
    snapshot.workflowTemplates.find((tpl) => workflowTemplateKey(tpl) === selectedTemplateKey) ??
    snapshot.workflowTemplates[0]
  const missingWorkers = activeTemplate.missingWorkers

  return (
    <Collapsible title="Start Workflow pipeline" defaultOpen={true}>
      <Stack gap="sm">
        <Select
          label="Workflow template"
          value={workflowTemplateKey(activeTemplate)}
          options={snapshot.workflowTemplates.map((tpl) => ({
            value: workflowTemplateKey(tpl),
            label: `${tpl.title} (${tpl.source})${tpl.missingWorkers.length > 0 ? ' · missing workers' : ''}`
          }))}
          onChange={(value) => set(selectedWorkflowTemplateAtom, value)}
        />

        <Input
          label="Objective (optional)"
          placeholder="Auto-generated from annotations"
          value={objective}
          onChange={(value) =>
            set(workflowObjectiveByWorkspaceAtom, {
              ...read(workflowObjectiveByWorkspaceAtom),
              [wsKey]: value
            })
          }
        />

        <Input
          label="Worktree name (optional)"
          placeholder="Auto-generated (e.g. ui-feedback)"
          value={worktreeName}
          onChange={(value) =>
            set(workflowWorktreeByWorkspaceAtom, {
              ...read(workflowWorktreeByWorkspaceAtom),
              [wsKey]: value
            })
          }
        />

        {missingWorkers.length > 0 ? (
          <Text size="xs" tone="warning">
            Missing worker cards: {missingWorkers.join(', ')}. Use Open in Workflow to configure them first.
          </Text>
        ) : null}

        <Row gap="xs" wrap>
          <Button
            variant="solid"
            tone="accent"
            size="sm"
            icon="rocket"
            disabled={busy || missingWorkers.length > 0}
            tooltip="Create a Workflow Run with these annotations in the coordinator prompt"
            onPress={() => void startWorkflow('run')}
          >
            Start Workflow
          </Button>
          <Button
            variant="outline"
            size="sm"
            icon="open-external"
            disabled={busy}
            tooltip="Open Workflow View with these annotations prefilled in the launch form"
            onPress={() => void startWorkflow('prefill')}
          >
            Open in Workflow
          </Button>
        </Row>
      </Stack>
    </Collapsible>
  )
}

function SimulatorToolsSection({
  snapshot,
  busy,
  confirmDelete
}: {
  snapshot: AnnotatorSnapshot
  busy: boolean
  confirmDelete: boolean
}) {
  const tpl = snapshot.simTemplate
  const pools = snapshot.slotPools ?? []
  const worktreeDevice = snapshot.worktreeDeviceId
    ? snapshot.devices.find((d) => d.id === snapshot.worktreeDeviceId) ?? null
    : null
  const activeHolders = pools.flatMap((p) =>
    p.holders.map((h) => `${p.pool}: ${h.ownerName}`)
  )
  const queueSummary =
    pools.length > 0
      ? pools.map((p) => `${p.pool} ${p.used}/${p.limit}`).join(' · ')
      : 'sim 0/1 · test 0/2 · analyze 0/2'

  const tplTone = tpl?.state === 'shutdown' ? 'success' : tpl?.state === 'booted' ? 'warning' : 'neutral'
  const tplLabel =
    tpl?.state === 'shutdown'
      ? 'Template ready'
      : tpl?.state === 'booted'
        ? 'Template open (seal to clone)'
        : 'No template yet'

  return (
    <Collapsible
      title="Worktree simulator & queue"
      description={queueSummary}
      defaultOpen={tpl?.state === 'booted' || activeHolders.length > 0}
    >
      <Stack gap="sm">
        <Row justify="between" align="center" wrap gap="xs">
          <Text size="xs" muted>
            Reference template (orca-base-template)
          </Text>
          <Badge tone={tplTone}>{tplLabel}</Badge>
        </Row>

        <Row gap="xs" wrap>
          {tpl?.state === 'missing' || !tpl ? (
            <Button
              size="sm"
              variant="solid"
              tone="accent"
              icon="layers"
              disabled={busy}
              onPress={() => void runSimAction('templateInit')}
            >
              Create template
            </Button>
          ) : tpl.state === 'booted' ? (
            <Button
              size="sm"
              variant="solid"
              tone="accent"
              icon="check"
              disabled={busy}
              onPress={() => void runSimAction('templateSeal')}
            >
              Seal template (Shutdown)
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              icon="play"
              disabled={busy}
              tooltip="Open orca-base-template to update login or permissions, then seal it again"
              onPress={() => void runSimAction('templateInit')}
            >
              Edit template
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            icon="refresh"
            disabled={busy}
            tooltip="Refresh simulator template & slot queue"
            onPress={() => void refreshDevices()}
          >
            Refresh
          </Button>
        </Row>

        {worktreeDevice ? (
          <Stack gap="xs">
            <Separator />
            <Row justify="between" align="center" wrap gap="xs">
              <Text size="xs" muted>
                Worktree clone: {worktreeDevice.name}
              </Text>
              <Badge tone={worktreeDevice.state === 'booted' ? 'success' : 'neutral'}>
                {worktreeDevice.state}
              </Badge>
            </Row>
            <Row gap="xs" wrap>
              <Button
                size="sm"
                variant="outline"
                icon="play"
                disabled={busy}
                tooltip="Boot clone and launch already-installed app without Xcode rebuild"
                onPress={() => void runSimAction('reopen')}
              >
                Reopen app
              </Button>
              <Button
                size="sm"
                variant="outline"
                icon="stop"
                disabled={busy}
                tooltip="Shut down clone (keeps installed app) and release global sim slot"
                onPress={() => void runSimAction('finish')}
              >
                Shutdown & free slot
              </Button>
              {!confirmDelete ? (
                <Button
                  size="sm"
                  variant="ghost"
                  tone="danger"
                  icon="trash"
                  disabled={busy}
                  onPress={() => set(confirmDeleteCloneAtom, true)}
                >
                  Delete clone
                </Button>
              ) : (
                <Row gap="xs">
                  <Button
                    size="sm"
                    variant="solid"
                    tone="danger"
                    disabled={busy}
                    onPress={() => void runSimAction('deleteClone')}
                  >
                    Confirm delete
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onPress={() => set(confirmDeleteCloneAtom, false)}
                  >
                    Cancel
                  </Button>
                </Row>
              )}
            </Row>
          </Stack>
        ) : null}

        <Separator />
        <Stack gap="xs">
          <Text size="xs" muted>
            Machine slot queue: {queueSummary}
          </Text>
          {activeHolders.length > 0 ? (
            <Text size="xs" tone="warning">
              Active: {activeHolders.join(' · ')}
            </Text>
          ) : (
            <Text size="xs" muted>
              All machine slots are free.
            </Text>
          )}
        </Stack>
      </Stack>
    </Collapsible>
  )
}

export default function Panel() {
  const snapshot = read(snapshotAtom)
  const manualUrl = read(manualUrlAtom)
  const selectedTarget = read(selectedTargetAtom)
  const selectedPlatform = read(selectedPlatformAtom)
  const selectedDevice = read(selectedDeviceAtom)
  const selectedProfile = read(selectedProfileAtom)
  const selectedWorkflowTemplate = read(selectedWorkflowTemplateAtom)
  const busy = read(busyAtom)
  const confirmDeleteClone = read(confirmDeleteCloneAtom)
  const notice = read(feedbackNoticeAtom)
  const wsKey = workspaceKeyOf(snapshot.workspaceId)
  const draftFeedback = read(draftFeedbackByWorkspaceAtom)[wsKey] ?? null
  const annotationFeedbacks = read(annotationFeedbacksByWorkspaceAtom)[wsKey] ?? {}
  const workflowObjective = read(workflowObjectiveByWorkspaceAtom)[wsKey] ?? ''
  const workflowWorktree = read(workflowWorktreeByWorkspaceAtom)[wsKey] ?? ''
  const effectiveAnnotations = snapshot.annotations.map((item) => {
    const local = annotationFeedbacks[item.id]
    return local !== undefined && local !== item.feedback ? { ...item, feedback: local } : item
  })
  const markdown = formatFlutterFeedbackMarkdown(effectiveAnnotations, snapshot.workspacePath)
  const hasTarget = snapshot.targets.length > 0 && Boolean(selectedTarget)
  const hasWorkflow = snapshot.workflowAvailable && snapshot.workflowTemplates.length > 0

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>Flutter Annotator</Heading>
        {statusBadge(snapshot)}
      </Row>

      <Stack gap="sm">
        <Row gap="xs" wrap>
          <Button
            variant="solid"
            tone={snapshot.inspecting ? 'danger' : 'accent'}
            icon={snapshot.inspecting ? 'stop' : 'layers'}
            disabled={busy || snapshot.launching}
            onPress={() => void toggleInspect()}
          >
            {snapshot.inspecting ? 'Stop annotating' : 'Annotate widget'}
          </Button>
          {snapshot.status === 'connected' ? (
            <Button
              variant="outline"
              size="sm"
              icon="refresh"
              disabled={busy}
              tooltip="Capture the currently selected inspector widget into the draft"
              onPress={() => void captureCurrent()}
            >
              Capture
            </Button>
          ) : (
            <Button variant="outline" size="sm" icon="plug" disabled={busy} onPress={() => void discover()}>
              Find flutter run
            </Button>
          )}
          {busy ? <Spinner label="Working" /> : null}
        </Row>

        {snapshot.inspecting && !snapshot.draft ? (
          <Text size="xs" tone="accent">
            Inspect mode is active: tap any widget on the simulator to preview it in the draft card, then click Add.
          </Text>
        ) : null}

        {snapshot.lastError ? (
          <Text size="xs" tone="danger">
            {snapshot.lastError}
          </Text>
        ) : null}

        {notice ? (
          <Text size="xs" tone="success">
            {notice}
          </Text>
        ) : null}
      </Stack>

      <LaunchSection
        snapshot={snapshot}
        platform={selectedPlatform}
        selectedDevice={selectedDevice}
        selectedProfile={selectedProfile}
        busy={busy}
      />

      <SimulatorToolsSection snapshot={snapshot} busy={busy} confirmDelete={confirmDeleteClone} />

      {snapshot.draft ? (
        <DraftCard
          draft={snapshot.draft}
          feedbackValue={draftFeedback ?? snapshot.draft.feedback}
          workspacePath={snapshot.workspacePath}
          hasTarget={hasTarget}
          hasWorkflow={hasWorkflow}
          busy={busy}
        />
      ) : null}

      <Collapsible
        title="Dart VM Service connection"
        description={snapshot.vmServiceUrl || 'Auto-discover from terminal or enter URL manually'}
        defaultOpen={false}
      >
        <Stack gap="sm">
          <Input
            label="Dart VM Service URL"
            placeholder="http://127.0.0.1:54321/token=/"
            value={manualUrl}
            onChange={(value) => set(manualUrlAtom, value)}
            onSubmit={() => void connectManual()}
          />
          <Row gap="xs">
            <Button size="sm" variant="solid" disabled={busy || !manualUrl.trim()} onPress={() => void connectManual()}>
              Connect
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onPress={() => void discover()}>
              Auto-discover
            </Button>
            {snapshot.status === 'connected' ? (
              <Button size="sm" variant="ghost" disabled={busy} onPress={() => void disconnect()}>
                Disconnect
              </Button>
            ) : null}
          </Row>
        </Stack>
      </Collapsible>

      <Separator />

      {snapshot.annotations.length === 0 ? (
        snapshot.draft ? null : (
          <EmptyState
            icon="layers"
            title="No annotations yet"
            description="Pick iOS or Android, click Launch, enable Annotate widget, and tap widgets on screen."
          />
        )
      ) : (
        <Stack gap="sm">
          <Row justify="between" align="center">
            <Heading level={3}>Annotations</Heading>
            <Badge tone="neutral">{snapshot.annotations.length}</Badge>
          </Row>

          {effectiveAnnotations.map((item, index) => (
            <AnnotationCard
              key={item.id}
              item={item}
              index={index}
              workspacePath={snapshot.workspacePath}
            />
          ))}

          <Separator />

          <Stack gap="sm">
            {snapshot.targets.length > 0 ? (
              <Select
                label="Send to agent terminal"
                value={selectedTarget}
                options={snapshot.targets.map((target) => ({
                  value: target.terminalId,
                  label: target.label
                }))}
                onChange={(value) => set(selectedTargetAtom, value)}
              />
            ) : (
              <Text muted size="xs">
                No open agent terminals found — click Copy Markdown and paste into your agent chat (Cmd+V).
              </Text>
            )}

            <Row gap="xs" wrap>
              {snapshot.targets.length > 0 ? (
                <Button
                  variant="solid"
                  tone="accent"
                  icon="agent"
                  disabled={busy}
                  onPress={() => void sendToAgent()}
                >
                  Send to agent
                </Button>
              ) : null}
              <Button
                variant={snapshot.targets.length > 0 ? 'outline' : 'solid'}
                tone={snapshot.targets.length > 0 ? 'neutral' : 'accent'}
                icon="copy"
                disabled={busy}
                onPress={() => void copyMarkdown()}
              >
                Copy Markdown
              </Button>
              <Button variant="ghost" size="sm" tone="danger" disabled={busy} onPress={() => void clearAnnotations()}>
                Clear
              </Button>
            </Row>

            <WorkflowSection
              snapshot={snapshot}
              selectedTemplateKey={selectedWorkflowTemplate}
              objective={workflowObjective}
              worktreeName={workflowWorktree}
              wsKey={wsKey}
              busy={busy}
            />

            <Collapsible title="Markdown preview">
              <Code block>{markdown}</Code>
            </Collapsible>
          </Stack>
        </Stack>
      )}
    </Stack>
  )
}

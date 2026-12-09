// Shared IPC contract between the sidebar panel (src/panel.tsx) and the Node worker (src/worker.ts).

export type AnnotationIntent = 'change' | 'question'

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error'

export type DevicePlatform = 'ios' | 'android'

export type LaunchProfileSource = 'default' | 'orca' | 'vscode'

export const WORKTREE_ISOLATED_DEVICE_ID = '__worktree_isolated__'

export interface FlutterDevice {
  id: string
  name: string
  platform: DevicePlatform
  state: 'booted' | 'shutdown'
}

export interface LaunchProfile {
  id: string
  name: string
  source: LaunchProfileSource
  program?: string
  flutterMode?: 'debug' | 'profile' | 'release'
  flutterArgs?: string[]
  preRun?: string
  preRunIfMissing?: string
  command?: string
}

export interface WidgetLocation {
  file: string
  line: number
  column: number
}

export interface ParentWidgetCandidate {
  widgetName: string
  location?: WidgetLocation
  createdByLocalProject: boolean
  widgetPath: string[]
}

export interface WidgetDraft {
  widgetName: string
  runtimeType?: string
  location?: WidgetLocation
  textPreview?: string
  widgetPath: string[]
  candidates: ParentWidgetCandidate[]
  selectedCandidateIndex: number
  intent: AnnotationIntent
  feedback: string
}

export interface WidgetAnnotation {
  id: string
  widgetName: string
  runtimeType?: string
  location?: WidgetLocation
  textPreview?: string
  widgetPath: string[]
  intent: AnnotationIntent
  feedback: string
  createdAt: number
}

export interface AgentTarget {
  terminalId: string
  label: string
  agent: string | null
  state: string
}

export interface WorkflowTemplateSummary {
  id: string
  title: string
  source: 'project' | 'library'
  missingWorkers: string[]
}

export type SimActionKind = 'templateInit' | 'templateSeal' | 'reopen' | 'finish' | 'deleteClone'

export interface SimTemplateInfo {
  state: 'missing' | 'booted' | 'shutdown'
  udid: string | null
}

export interface MachineSlotEntry {
  pool: string
  slot: number
  owner: string
  ownerName: string
  mode: string
  acquiredAt?: string
}

export interface MachineSlotPoolSummary {
  pool: 'sim' | 'test' | 'analyze'
  limit: number
  used: number
  holders: MachineSlotEntry[]
}

export interface AnnotatorSnapshot {
  status: ConnectionStatus
  vmServiceUrl: string
  isolateName: string | null
  inspecting: boolean
  launching: boolean
  launchMessage: string | null
  launchLogs: string[]
  activeDevice: FlutterDevice | null
  worktreeDeviceId?: string | null
  simTemplate?: SimTemplateInfo
  slotPools?: MachineSlotPoolSummary[]
  flutterTerminalId: string | null
  canControlFlutter?: boolean
  canHotReload?: boolean
  hasLogSource?: boolean
  lastError: string | null
  draft: WidgetDraft | null
  annotations: WidgetAnnotation[]
  targets: AgentTarget[]
  devices: FlutterDevice[]
  launchProfiles: LaunchProfile[]
  workflowAvailable: boolean
  workflowTemplates: WorkflowTemplateSummary[]
  workflowDefaultAgent: string | null
  workspaceId: string | null
  workspacePath: string | null
}

declare module 'orca' {
  interface PluginRequests {
    'annotator.state': { output: AnnotatorSnapshot }
    'annotator.refreshDevices': { output: AnnotatorSnapshot }
    'annotator.launch': {
      input: { platform: DevicePlatform; deviceId?: string; profileId?: string }
      output: AnnotatorSnapshot
    }
    'annotator.flutterControl': {
      input: { action: 'reload' | 'restart' | 'stop' }
      output: AnnotatorSnapshot
    }
    'annotator.openDeviceWindow': { output: { opened: boolean } }
    'annotator.simAction': { input: { action: SimActionKind }; output: AnnotatorSnapshot }
    'annotator.refreshLogs': { output: AnnotatorSnapshot }
    'annotator.copyLogs': { output: { copied: boolean; length: number } }
    'annotator.discover': { output: AnnotatorSnapshot }
    'annotator.connect': { input: { url: string }; output: AnnotatorSnapshot }
    'annotator.disconnect': { output: AnnotatorSnapshot }
    'annotator.setInspect': { input: { enabled: boolean }; output: AnnotatorSnapshot }
    'annotator.captureCurrent': { output: AnnotatorSnapshot }
    'annotator.updateDraft': {
      input: {
        intent?: AnnotationIntent
        feedback?: string
        selectedCandidateIndex?: number
        workspaceId?: string
      }
      output: AnnotatorSnapshot
    }
    'annotator.commitDraft': {
      input?: { intent?: AnnotationIntent; feedback?: string }
      output: AnnotatorSnapshot
    }
    'annotator.discardDraft': { output: AnnotatorSnapshot }
    'annotator.copyDraft': {
      input?: { intent?: AnnotationIntent; feedback?: string }
      output: { markdown: string; copied: boolean }
    }
    'annotator.sendDraft': {
      input: { terminalId: string; intent?: AnnotationIntent; feedback?: string }
      output: { sent: boolean; markdown: string; snapshot: AnnotatorSnapshot }
    }
    'annotator.update': {
      input: { id: string; intent?: AnnotationIntent; feedback?: string; workspaceId?: string }
      output: AnnotatorSnapshot
    }
    'annotator.remove': { input: { id: string }; output: AnnotatorSnapshot }
    'annotator.clear': { output: AnnotatorSnapshot }
    'annotator.copyMarkdown': { output: { markdown: string; copied: boolean } }
    'annotator.sendToAgent': {
      input: { terminalId: string; clearAfterSend?: boolean }
      output: { sent: boolean; markdown: string; snapshot: AnnotatorSnapshot }
    }
    'annotator.startWorkflow': {
      input: {
        templateId: string
        source: 'project' | 'library'
        mode: 'run' | 'prefill'
        objective?: string
        worktreeName?: string
        baseBranch?: string
        useDraft?: boolean
        draftIntent?: AnnotationIntent
        draftFeedback?: string
        clearAfterSend?: boolean
      }
      output: {
        ok: boolean
        mode: 'run' | 'prefill'
        jobId?: string
        error?: string
        snapshot: AnnotatorSnapshot
      }
    }
  }

  interface PluginPanelEvents {
    'annotator.changed': AnnotatorSnapshot
  }
}

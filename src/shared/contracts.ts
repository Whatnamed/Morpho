import { ImageRequest, ImageResult, ImageEvent } from './images';
import { SessionRequest, SessionResult, SessionEvent } from './sessions';
import { AssetRequest, AssetResult } from './assets';
import { PreferencesRequest, PreferencesResult, StartupTabs } from './preferences';
import { MemoryChangeEvent, MemoryRequest, MemoryResult } from './memory';
import { SkillChangeEvent, SkillManagementRequest, SkillManagementResult, SkillOpenRequest, SkillOpenTarget, SkillRequest, SkillResult, type SkillOpenResult } from './skills';
import { SearchRequest, SearchResponse } from './search';
import { BackupHostRequest, BackupHostResult, type BackupAction, type BackupResult } from './backup';
import { DesktopExport, DesktopExportResult, ExportHostRequest, ExportHostResult, type ExportChoices } from './exports';
import { z } from 'zod';
import { Change, CommandDiscards, ProjectInfo, MatrixLocation, SelectionIdentity, Geometry, MAX_BATCH_ACTIONS, Id, ProjectRequest, ProjectResult, WorkspaceCommand } from './projects';
import { type CredentialRequest, DiagnosticEvent, HostCapability, HostCapabilityResult, ModelRequest, ModelResult } from './model-config';

export const ConnectionState = z.strictObject({
  status: z.enum(['connecting', 'ready', 'disconnected', 'error', 'stopping']),
  message: z.string()
});
export type ConnectionState = z.infer<typeof ConnectionState>;
export const ProbeReport = z.strictObject({
  sqlite: z.string(), journalMode: z.literal('wal'), synchronous: z.literal(2),
  foreignKeys: z.literal(1), committed: z.literal(true), foreignKeyRejected: z.literal(true),
  ftsMatches: z.literal(1), backupRows: z.literal(1),
  piCore: z.string(), piAi: z.string(), piCorePath: z.string(), piAiPath: z.string()
});
export const RuntimeInfo = z.strictObject({
  pid: z.number().int().positive(), node: z.string(), electron: z.string(),
  entry: z.string(), probe: ProbeReport.optional()
});
export type RuntimeInfo = z.infer<typeof RuntimeInfo>;
export const EmptyRequest = z.strictObject({});
export const CanvasSelection = z.strictObject({
  instances: z.array(Id), group: Id.nullable(), expanded: z.array(Id)
});
export type CanvasSelection = z.infer<typeof CanvasSelection>;
const WorkbenchSelection = z.strictObject({
  canvas: CanvasSelection, matrix: MatrixLocation.optional()
});
export type WorkbenchSelection = z.infer<typeof WorkbenchSelection>;
export const FlushRequest = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('close') }),
  z.strictObject({ type: z.enum(['backup', 'move']), projectId: Id })
]);
export type FlushRequest = z.infer<typeof FlushRequest>;
export const FlushResult = z.strictObject({
  risks: z.array(z.string()), discard: CommandDiscards, selection: WorkbenchSelection.optional(),
  startupTabs: StartupTabs.optional()
});
export const ProjectEntries = z.strictObject({
  results: z.array(ProjectResult), restored: z.array(ProjectInfo), activeId: Id.optional(),
  warnings: z.array(z.string())
});
export type ProjectEntries = z.infer<typeof ProjectEntries>;
const SaveStatus = z.strictObject({
  type: z.literal('saveStatus'), projectId: Id, saveError: ProjectInfo.shape.saveError,
  failedCommand: WorkspaceCommand.optional(), attemptId: Id.optional()
});
export type SaveStatus = z.infer<typeof SaveStatus>;
export const WorkbenchNotice = z.discriminatedUnion('type', [
  SaveStatus,
  z.strictObject({ type: z.literal('activate'), project: ProjectInfo, selection: WorkbenchSelection.optional() }),
  z.strictObject({ type: z.literal('removed'), projectId: Id }),
  z.strictObject({ type: z.enum(['catalog', 'release']) })
]);
export type WorkbenchNotice = z.infer<typeof WorkbenchNotice>;
export type FlushResult = z.infer<typeof FlushResult>;
export const HostRequest = z.union([
  z.strictObject({ type: z.literal('request'), id: z.string(), method: z.literal('inspectClose'),
    input: z.strictObject({ projectIds: z.array(Id).optional(), discard: CommandDiscards }) }),
  z.strictObject({
    type: z.literal('request'), id: z.string().min(1),
    method: z.enum(['runtime', 'shutdown']), input: EmptyRequest
  }),
  z.strictObject({ type: z.literal('request'), id: z.string(), method: z.literal('prepareShutdown'), input: z.strictObject({ discard: CommandDiscards }) }),
  z.strictObject({ type: z.literal('request'), id: z.string().min(1), method: z.literal('project'), input: ProjectRequest }),
  z.strictObject({ type: z.literal('request'), id: z.string(), method: z.literal('asset'), input: AssetRequest }),
  z.strictObject({ type: z.literal('request'), id: z.string(), method: z.literal('search'), input: SearchRequest }),
  z.strictObject({ type: z.literal('request'), id: z.string(), method: z.literal('model'), input: ModelRequest }),
  z.strictObject({ type: z.literal('request'), id: z.string(), method: z.literal('session'), input: SessionRequest }),
  z.strictObject({ type: z.literal('request'), id: z.string(), method: z.literal('preferences'), input: PreferencesRequest }),
  z.strictObject({ type: z.literal('request'), id: z.string(), method: z.literal('memory'), input: MemoryRequest }),
  z.strictObject({ type: z.literal('request'), id: z.string(), method: z.literal('backup'), input: BackupHostRequest }),
  z.strictObject({ type: z.literal('request'), id: z.string(), method: z.literal('export'), input: ExportHostRequest }),
  z.strictObject({ type: z.literal('request'), id: z.string(), method: z.literal('skills'), input: SkillRequest }),
  z.strictObject({ type: z.literal('request'), id: z.string(), method: z.literal('manageSkill'), input: SkillManagementRequest }),
  z.strictObject({ type: z.literal('request'), id: z.string(), method: z.literal('openSkill'), input: SkillOpenRequest }),
  z.strictObject({ type:z.literal('request'), id:z.string(), method:z.literal('image'), input:ImageRequest }),
  z.strictObject({ type: z.literal('capability-result'), id: z.uuid(), value: HostCapabilityResult })
]);
export type HostRequest = z.infer<typeof HostRequest>;
export const HostMessage = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ready') }),
  z.strictObject({ type: z.literal('fatal'), error: z.string() }),
  z.strictObject({
    type: z.literal('result'),
    id: z.string(),
    value: z.union([RuntimeInfo, ProjectResult, AssetResult, ModelResult, ImageResult, SessionResult, PreferencesResult, MemoryResult, SkillResult, SkillManagementResult, SkillOpenTarget, SearchResponse, ExportHostResult, BackupHostResult])
  }),
  z.strictObject({ type: z.literal('capability'), id: z.uuid(), input: HostCapability }),
  z.strictObject({ type:z.literal('imageEvent'), value:ImageEvent }),
  z.strictObject({ type: z.literal('sessionEvent'), value: SessionEvent }),
  z.strictObject({ type: z.literal('memoryEvent'), value: MemoryChangeEvent }),
  z.strictObject({ type: z.literal('skillEvent'), value: SkillChangeEvent }),
  z.strictObject({ type: z.literal('diagnostic'), value: DiagnosticEvent }),
  z.strictObject({ type: z.literal('change'), value: Change }),
  SaveStatus,
  z.strictObject({ type: z.literal('failure'), id: z.string(), error: z.string() }),
  z.strictObject({ type: z.literal('closed'), id: z.string() })
]);
export const CanvasClipboard = z.strictObject({
  projectId: Id, items: z.array(z.strictObject({revisionId:Id,geometry:Geometry,fixed:z.boolean().optional()})).min(1).max(MAX_BATCH_ACTIONS/2)
});
export type CanvasClipboard = z.infer<typeof CanvasClipboard>;
export const PasteResult = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('canvas'), value:CanvasClipboard }),
  z.strictObject({ kind: z.literal('empty') }),
  z.strictObject({ kind: z.literal('image'), result: AssetResult }),
  z.strictObject({ kind: z.literal('url'), url: z.url(), title: z.string() }),
  z.strictObject({ kind: z.literal('text'), text: z.string() })
]);
export type PasteResult = z.infer<typeof PasteResult>;
export const SelectionAction=SelectionIdentity.extend({action:z.enum(['preview','previewReadOnly','thumbnail','browser','cover','folder','open'])});
export const DeliveryPreviewAction=SelectionIdentity.extend({action:z.enum(['ask','export','text','error']),message:z.string().optional()});
export type DeliveryPreviewAction=z.infer<typeof DeliveryPreviewAction>;
export const DesktopProjectAction = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ready') }),
  z.strictObject({ type: z.literal('openWindow'), projectId: Id, path: z.string().min(1) }),
  z.strictObject({ type: z.literal('move'), projectId: Id,
    drop: z.strictObject({ x: z.int(), y: z.int() }).optional() }),
  z.strictObject({ type: z.literal('location') }),
  z.strictObject({ type: z.literal('chooseLocation') }),
  z.strictObject({ type: z.literal('sample'), automatic: z.boolean() }),
  z.strictObject({ type: z.literal('association') }),
  z.strictObject({ type: z.literal('folder'), projectId: Id }),
  z.strictObject({ type: z.literal('copyPath'), projectId: Id }),
  z.strictObject({ type: z.literal('chooseCover'), projectId: Id })
]);
export const DesktopProjectValue = z.strictObject({ parent: z.string().optional(), syncWarning: z.boolean().optional(), canRegisterAssociation: z.boolean().optional(), cancelled: z.boolean().optional() });
export type DesktopProjectAction = z.infer<typeof DesktopProjectAction>;
export type DesktopProjectValue = z.infer<typeof DesktopProjectValue>;
export const SettingsSection = z.enum(['general', 'models', 'ai', 'operation', 'network', 'storage']);
export type SettingsSection = z.infer<typeof SettingsSection>;
export const SettingsScope = z.enum(['profile','navigation','shortcuts','instructions','defaults','network','provider','model','configuration']);
export type SettingsScope = z.infer<typeof SettingsScope>;
export const SettingsAction = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('open'), section: SettingsSection.optional(), editProfile: z.literal(true).optional() }),
  z.strictObject({ type: z.literal('editing'), scope: SettingsScope, dirty: z.boolean(), saving: z.boolean() }),
  z.strictObject({ type: z.enum(['section', 'close', 'skills']) })
]);
export const SettingsLocation = z.strictObject({ section: SettingsSection, editProfile: z.boolean() });
export type SettingsLocation = z.infer<typeof SettingsLocation>;
export const SettingsNotice = z.enum(['models', 'preferences', 'location', 'sample', 'skills']);
export type SettingsNotice = z.infer<typeof SettingsNotice>;
export const channels = {
  asset: 'asset:request', importFiles: 'asset:import-files', importDropped: 'asset:import-dropped',
  search: 'project:search',
  selectionAction:'canvas:selection-action', deliveryPreviewAction:'delivery:preview-action', copyCanvas: 'canvas:copy', pasteClipboard: 'asset:paste-clipboard', openExternal: 'shell:open-external',
  state: 'backend:state', runtime: 'backend:runtime', reconnect: 'backend:reconnect', changed: 'backend:changed',
  project: 'project:request', projectChanged: 'project:changed', directory: 'project:choose-directory',
  desktopProject: 'project:desktop-action', droppedProject: 'project:dropped-directory',
  entryPending: 'project:entry-pending', takeEntries: 'project:take-entries',
  workbench: 'window:workbench', flush: 'app:flush', flushed: 'app:flushed',
  image:'image:request', imageEvent:'image:event',
  session: 'session:request', sessionEvent: 'session:event',
  model: 'model:request', credential: 'model:credential', diagnostic: 'model:diagnostic',
  preferences: 'preferences:request', settingsWindow: 'settings:window', settingsSection: 'settings:section', settingsNotice: 'settings:notice',
  memory: 'memory:request', memoryChanged: 'memory:changed', exportMemoryMarkdown: 'memory:export-markdown',
  backup: 'project:backup',
  exportFiles: 'delivery:export', exportChoices: 'delivery:choices', showExport: 'delivery:locate',
  skills: 'skills:request', mountSkillDir: 'skills:mount-directory',
  manageSkill: 'skills:manage', openSkill: 'skills:open', skillChanged: 'skills:changed'
} as const;
export interface DesktopApi {
  onWorkbench(listener: (notice: WorkbenchNotice) => void): () => void;
  onFlush(listener: (request: FlushRequest) => Promise<FlushResult>): () => void;
  image(request:ImageRequest):Promise<ImageResult>;
  onImage(listener:(event:ImageEvent)=>void):()=>void;
  session(request: SessionRequest): Promise<SessionResult>;
  onSession(listener: (event: SessionEvent) => void): () => void;
  preferences(request: PreferencesRequest): Promise<PreferencesResult>;
  memory(request: MemoryRequest): Promise<MemoryResult>;
  exportMemoryMarkdown(projectId: string): Promise<MemoryResult | null>;
  backup(request: BackupAction): Promise<BackupResult>;
  exportFiles(request: DesktopExport): Promise<DesktopExportResult>;
  exportChoices(projectId: string): Promise<ExportChoices>;
  showExport(locationId: string): Promise<void>;
  onMemoryChange(listener: (event: MemoryChangeEvent) => void): () => void;
  skills(request: SkillRequest): Promise<SkillResult>;
  manageSkill(request: SkillManagementRequest): Promise<SkillManagementResult>;
  openSkill(request: SkillOpenRequest): Promise<SkillOpenResult>;
  onSkillChange(listener: (event: SkillChangeEvent) => void): () => void;
  mountSkillDirectory(projectId?: string): Promise<SkillResult | null>;
  asset(request: AssetRequest): Promise<AssetResult>;
  search(request: SearchRequest): Promise<SearchResponse>;
  importFiles(projectId: string): Promise<AssetResult[]>;
  importDroppedFiles(projectId: string, files: File[]): Promise<AssetResult[]>;
  selectionAction(value:z.infer<typeof SelectionAction>):Promise<string|undefined>;
  onDeliveryPreviewAction(listener:(value:DeliveryPreviewAction)=>void):()=>void;
  copyCanvas(value:CanvasClipboard):Promise<void>;
  pasteClipboard(projectId: string): Promise<PasteResult>;
  openExternal(url: string): Promise<void>;
  getState(): Promise<ConnectionState>;
  getRuntime(): Promise<RuntimeInfo>;
  reconnect(): Promise<ConnectionState>;
  onState(listener: (state: ConnectionState) => void): () => void;
  project(request: ProjectRequest): Promise<ProjectResult>;
  desktopProject(request: DesktopProjectAction): Promise<DesktopProjectValue>;
  droppedProject(file: File): Promise<string>;
  takeProjectEntries(): Promise<ProjectEntries>;
  onProjectEntry(listener: () => void): () => void;
  chooseDirectory(): Promise<string | null>;
  onProjectChange(listener: (change: Change) => void): () => void;
  model(request: ModelRequest): Promise<ModelResult>;
  credential(request: z.infer<typeof CredentialRequest>): Promise<ModelResult>;
  onDiagnostic(listener: (event: DiagnosticEvent) => void): () => void;
  settingsWindow(request: z.infer<typeof SettingsAction>): Promise<SettingsLocation | undefined>;
  onSettingsSection(listener: (location: SettingsLocation) => void): () => void;
  onSettingsNotice(listener: (notice: SettingsNotice) => void): () => void;
}

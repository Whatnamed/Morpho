import { z } from 'zod';
import { Id } from './projects';
import { ShortcutOverrides } from './shortcuts';

export const InstructionText = z.string().max(16_000);
export const OverviewText = z.string().max(8_000);

export const MountedSkillDir = z.strictObject({
  id: Id,
  path: z.string().min(1).max(2000),
  label: z.string().trim().min(1).max(200)
});
export type MountedSkillDir = z.infer<typeof MountedSkillDir>;

export const SkillGlobalState = z.enum(['enabled', 'disabled']);
export type SkillGlobalState = z.infer<typeof SkillGlobalState>;

export const SendShortcut = z.enum(['enter', 'ctrl-enter']);
export type SendShortcut = z.infer<typeof SendShortcut>;
export const CanvasNavigation = z.strictObject({
  wheel: z.enum(['zoom', 'pan']),
  rightDrag: z.boolean(),
  selection: z.enum(['partial', 'full'])
});
export type CanvasNavigation = z.infer<typeof CanvasNavigation>;
export const defaultNavigation: CanvasNavigation = { wheel: 'zoom', rightDrag: true, selection: 'partial' };
export const AppPreferences = z.strictObject({
  version: z.literal(1),
  debugTraces: z.boolean().default(false),
  sendShortcut: SendShortcut.default('enter'),
  canvasNavigation: CanvasNavigation.default(defaultNavigation),
  shortcuts: ShortcutOverrides.default({}),
  globalInstructions: InstructionText.default(''),
  projectParent: z.string().min(1).optional(),
  sampleCreated: z.boolean().optional(),
  skills: z.strictObject({
    mountedDirs: z.array(MountedSkillDir).max(32).default([]),
    states: z.record(z.string().min(1).max(300), SkillGlobalState).default({})
  }).default({ mountedDirs: [], states: {} })
});
export type AppPreferences = z.infer<typeof AppPreferences>;

export const ProjectInstructions = z.strictObject({
  projectId: Id,
  overview: OverviewText,
  instructions: InstructionText,
  rowVersion: z.number().int().positive(),
  updatedAt: z.number().int().nonnegative(),
  hasUnsavedFailure: z.boolean().default(false)
});
export type ProjectInstructions = z.infer<typeof ProjectInstructions>;

export const PreferencesRequest = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('getGlobal') }),
  z.strictObject({ type: z.literal('setSendShortcut'), shortcut: SendShortcut }),
  z.strictObject({ type: z.literal('setCanvasNavigation'), navigation: CanvasNavigation }),
  z.strictObject({ type: z.literal('setShortcuts'), shortcuts: ShortcutOverrides }),
  z.strictObject({ type: z.literal('setProjectParent'), parent: z.string().min(1), onlyIfUnset: z.boolean().optional() }),
  z.strictObject({ type: z.literal('setDebugTraces'), enabled: z.boolean() }),
  z.strictObject({ type: z.literal('openDebugTraces') }),
  z.strictObject({ type: z.literal('setGlobalInstructions'), instructions: InstructionText }),
  z.strictObject({ type: z.literal('getProject'), projectId: Id }),
  z.strictObject({
    type: z.literal('setProjectInstructions'),
    projectId: Id,
    expectedRowVersion: z.number().int().positive(),
    overview: OverviewText,
    instructions: InstructionText
  }),
  z.strictObject({ type: z.literal('discardProjectFailure'), projectId: Id })
]);
export type PreferencesRequest = z.infer<typeof PreferencesRequest>;

export const PreferencesResult = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    value: z.strictObject({
      globalInstructions: InstructionText.optional(),
      sendShortcut: SendShortcut.optional(),
      canvasNavigation: CanvasNavigation.optional(),
      shortcuts: ShortcutOverrides.optional(),
      debugTraces: z.boolean().optional(),
      debugTraceError: z.string().nullable().optional(),
      projectParent: z.string().optional(),
      sampleCreated: z.boolean().optional(),
      project: ProjectInstructions.optional()
    })
  }),
  z.strictObject({
    ok: z.literal(false),
    error: z.strictObject({
      code: z.enum(['conflict', 'invalid', 'closed', 'storage']),
      message: z.string(),
      baseline: z.number().optional(),
      current: ProjectInstructions.optional()
    })
  })
]);
export type PreferencesResult = z.infer<typeof PreferencesResult>;

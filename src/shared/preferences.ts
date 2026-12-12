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

export const AppLocale = z.enum(['zh-CN', 'en']);
export type AppLocale = z.infer<typeof AppLocale>;
export const ThemeMode = z.enum(['light', 'dark', 'system']);
export const Appearance = z.strictObject({ theme: ThemeMode, locale: AppLocale });
export type Appearance = z.infer<typeof Appearance>;
export const defaultAppearance: Appearance = { theme: 'light', locale: 'zh-CN' };
export const StartupMode = z.enum(['home', 'restore']);
export const HomeOrder = z.enum(['opened', 'updated', 'name']);
export const HomeLayout = z.enum(['grid', 'compact']);
export const Homepage = z.strictObject({ order: HomeOrder, layout: HomeLayout });
export const defaultHomepage: z.infer<typeof Homepage> = { order: 'opened', layout: 'grid' };
export const Avatar = z.string().max(64_000).regex(/^data:image\/webp;base64,[A-Za-z0-9+/]+={0,2}$/);
export const Profile = z.strictObject({
  nickname: z.string().trim().max(60),
  bio: z.string().trim().max(400),
  avatar: Avatar.nullable()
});
export type Profile = z.infer<typeof Profile>;
export const defaultProfile: Profile = { nickname: '', bio: '', avatar: null };
export function sameProfile(a: Profile, b: Profile) {
  return a.nickname === b.nickname && a.bio === b.bio && a.avatar === b.avatar;
}
export const StartupTabs = z.strictObject({ tabs: z.array(Id), activeId: Id.nullable() });
export type StartupTabs = z.infer<typeof StartupTabs>;
export const AppDiagnostics = z.strictObject({
  version: z.string(), electron: z.string(), chromium: z.string(), cacheBytes: z.number().int().nonnegative()
});

export const AppPreferences = z.strictObject({
  version: z.literal(1),
  debugTraces: z.boolean().default(false),
  sendShortcut: SendShortcut.default('enter'),
  canvasNavigation: CanvasNavigation.default(defaultNavigation),
  shortcuts: ShortcutOverrides.default({}),
  globalInstructions: InstructionText.default(''),
  projectParent: z.string().min(1).optional(),
  sampleCreated: z.boolean().optional(),
  profile: Profile.default(defaultProfile),
  appearance: Appearance.default(defaultAppearance),
  startup: StartupMode.default('home'),
  homepage: Homepage.default(defaultHomepage),
  startupTabs: StartupTabs.optional(),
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
  z.strictObject({ type: z.literal('setProfile'), profile: Profile, baselineProfile: Profile }),
  z.strictObject({ type: z.literal('setTheme'), theme: ThemeMode }),
  z.strictObject({ type: z.literal('setLocale'), locale: AppLocale }),
  z.strictObject({ type: z.literal('setStartup'), startup: StartupMode }),
  z.strictObject({ type: z.literal('setHomeOrder'), order: HomeOrder }),
  z.strictObject({ type: z.literal('setHomeLayout'), layout: HomeLayout }),
  z.strictObject({ type: z.enum(['pickAvatar', 'getDiagnostics', 'clearAppCache']) }),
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
      profile: Profile.optional(),
      appearance: Appearance.optional(),
      startup: StartupMode.optional(),
      homepage: Homepage.optional(),
      avatar: Avatar.optional(),
      diagnostics: AppDiagnostics.optional(),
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

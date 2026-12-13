import { createContext, useContext, useLayoutEffect } from 'react';
import type { SettingsScope } from '../../shared/contracts';

type Report = (scope: SettingsScope, dirty: boolean, saving: boolean) => void;
export const SettingsEdits = createContext<Report | null>(null);

// Only scope and leave state cross the settings window boundary.
export function useSettingsEdit(scope: SettingsScope, dirty: boolean, saving = false) {
  const report = useContext(SettingsEdits);
  useLayoutEffect(() => { report?.(scope, dirty, saving); }, [report, scope, dirty, saving]);
  useLayoutEffect(() => () => report?.(scope, false, false), [report, scope]);
}

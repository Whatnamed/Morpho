import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { defaultAppearance, defaultHomepage, defaultProfile, type PreferencesResult } from '../../shared/preferences';

type GlobalValues = Extract<PreferencesResult, { ok: true }>['value'];
const AppPreferencesContext = createContext({ values: {} as GlobalValues, error: '' });

export function AppPreferencesProvider({ children }: { children: ReactNode }) {
  const [snapshot, setSnapshot] = useState<{ values: GlobalValues; error: string }>();
  const lastGood = useRef<GlobalValues>({});
  useEffect(() => {
    let version = 0;
    let mounted = true;
    const read = async () => {
      const token = ++version;
      try {
        const result = await window.morpho.preferences({ type: 'getGlobal' });
        if (!mounted || token !== version) return;
        if (result.ok) lastGood.current = result.value;
        setSnapshot({ values: lastGood.current, error: result.ok ? '' : result.error.message });
      } catch (error) {
        if (mounted && token === version) setSnapshot({ values: lastGood.current, error: String(error) });
      }
    };
    const notice = window.morpho.onSettingsNotice(event => { if (event === 'preferences') void read(); });
    const connection = window.morpho.onState(state => { if (state.status === 'ready') void read(); });
    void read();
    return () => { mounted = false; connection(); notice(); };
  }, []);
  const locale = snapshot?.values.appearance?.locale ?? defaultAppearance.locale;
  useEffect(() => { document.documentElement.lang = locale; }, [locale]);
  return snapshot ? <AppPreferencesContext.Provider value={snapshot}>{children}</AppPreferencesContext.Provider> : null;
}

export function useAppPreferences() {
  const { values, error } = useContext(AppPreferencesContext);
  return {
    values, error, profile: values.profile ?? defaultProfile, appearance: values.appearance ?? defaultAppearance,
    startup: values.startup ?? 'home', homepage: values.homepage ?? defaultHomepage
  };
}

export async function savePreference(request: Parameters<typeof window.morpho.preferences>[0]) {
  const result = await window.morpho.preferences(request);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

import { useMemo } from 'react';
import { useAppPreferences } from './app-preferences';
import { english } from './english';

export function useText() {
  const locale = useAppLocale();
  return useMemo(() => {
    const numbers = new Intl.NumberFormat(locale, { useGrouping: false, maximumFractionDigits: 20 });
    return (source: string, ...values: unknown[]) => {
      const key = source.trim().replace(/\s+/g, ' ');
      const translated = locale === 'en' && Object.hasOwn(english, key) ? english[key] : undefined;
      const message = translated === undefined ? source : source.replace(/\S[\s\S]*\S|\S/, () => translated);
      return values.length ? message.replace(/\{(\d+)\}/g, (placeholder, index: string) => {
        const value = values[Number(index)];
        if (typeof value === 'number') return numbers.format(value);
        return value === undefined ? placeholder : String(value);
      }) : message;
    };
  }, [locale]);
}

export function useAppLocale() {
  return useAppPreferences().appearance.locale;
}

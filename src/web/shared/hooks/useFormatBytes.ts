import { useCallback } from 'react';
import { useI18n } from '@/i18n/I18nProvider';
import { formatBytes } from '@/lib/format';

// The one bytes formatter for non-row places (upload progress, share stats,
// history details): file rows go through RowBody's meta instead. Replaces the
// identical formatFileSize/bytes one-liners each page hand wrote.
export function useFormatBytes(): (bytes: number) => string {
	const { t, locale } = useI18n();
	return useCallback((bytes: number): string => formatBytes(bytes, locale, { zero: t('size.zero'), bytes: t('size.bytes') }), [t, locale]);
}

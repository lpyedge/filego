import { PageCard } from '@/components/PageCard';
import { useCallback, useEffect, useState } from 'react';
import { StorageProvidersPanel } from '@/components/StorageProvidersPanel';
import { StorageIcon } from '@/components/Icons';
import { filesApi, type StorageInfo } from '@/lib/files-api';
import { useI18n } from '@/i18n/I18nProvider';

interface ProvidersPageProps {
	csrfToken: string;
	onChanged: () => void;
	onSignedOut: () => void;
}

// Providers as a full page (was a modal). Add / edit forms open as modals inside.
export function ProvidersPage({ csrfToken, onChanged, onSignedOut }: ProvidersPageProps) {
	const { t } = useI18n();
	const [storages, setStorages] = useState<StorageInfo[]>([]);
	const [runtime, setRuntime] = useState<'node' | 'worker'>('worker');
	const [failed, setFailed] = useState(false);

	const reload = useCallback(async () => {
		try {
			const list = await filesApi.storages();
			setStorages(list.storages);
			setRuntime(list.runtime);
			setFailed(false);
		} catch (error: unknown) {
			if ((error as { status?: number })?.status === 401) {
				onSignedOut();
				return;
			}
			setFailed(true);
		}
	}, [onSignedOut]);

	useEffect(() => {
		void reload();
	}, [reload]);

	return (
		<PageCard title={t('myfiles.providers')} icon={<StorageIcon width={20} height={20} />}>
			{failed ? (
				<p role="alert" className="text-sm text-red-700">
					{t('myfiles.actionFailed')}
				</p>
			) : (
				<StorageProvidersPanel
					csrfToken={csrfToken}
					storages={storages}
					runtime={runtime}
					onChanged={async () => {
						await reload();
						onChanged();
					}}
				/>
			)}
		</PageCard>
	);
}

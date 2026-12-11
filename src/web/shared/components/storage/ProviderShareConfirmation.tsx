import { useState } from 'react';
import { Dialog } from '@/components/Dialog';
import { Button } from '@/components/ui';
import { useI18n } from '@/i18n/I18nProvider';
import { FilesRequestError } from '@/lib/files-api';

type Decision = { shareDecision: 'keep' | 'revoke'; shareIds: string[] };
type Share = { sessionId: string; title: string | null };

export function useProviderShareConfirmation() {
	const [pending, setPending] = useState<{ shares: Share[]; retry: (decision: Decision) => void } | null>(null);
	const { t } = useI18n();
	function handle(error: unknown, retry: (decision: Decision) => void): boolean {
		if (!(error instanceof FilesRequestError) || error.code !== 'SHARES_CONFIRMATION_REQUIRED' || !error.detail) return false;
		try {
			const shares: unknown = JSON.parse(error.detail);
			if (!Array.isArray(shares) || !shares.every((item) => typeof item?.sessionId === 'string')) return false;
			setPending({ shares, retry });
			return true;
		} catch {
			return false;
		}
	}
	const dialog = pending && (
		<Dialog title={t('myfiles.providerShareTitle')} onClose={() => setPending(null)}>
			<div className="space-y-3">
				<p className="text-sm text-gray-700">{t('myfiles.providerShareWarning', { count: pending.shares.length })}</p>
				<ul className="max-h-40 overflow-auto text-sm text-gray-700">
					{pending.shares.map((share) => (
						<li key={share.sessionId} className="break-all">
							{share.title || share.sessionId}
						</li>
					))}
				</ul>
				<p className="text-sm text-gray-700">{t('myfiles.providerShareRevokeWarning')}</p>
				<div className="flex flex-wrap gap-2">
					<Button onClick={() => setPending(null)}>{t('myfiles.providerCancel')}</Button>
					{(['keep', 'revoke'] as const).map((choice) => (
						<Button
							key={choice}
							onClick={() => {
								setPending(null);
								pending.retry({ shareDecision: choice, shareIds: pending.shares.map((share) => share.sessionId).sort() });
							}}
						>
							{t(choice === 'keep' ? 'myfiles.providerShareKeep' : 'myfiles.providerShareRevoke')}
						</Button>
					))}
				</div>
			</div>
		</Dialog>
	);
	return { handle, dialog };
}

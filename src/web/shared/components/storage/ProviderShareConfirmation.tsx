import { useState } from 'react';
import { Dialog } from '@/components/Dialog';
import { Button } from '@/components/ui';
import { useI18n } from '@/i18n/I18nProvider';
import { AuthRequestError } from '@/lib/auth-api';
import { FilesRequestError } from '@/lib/files-api';
import { sharesApi } from '@/lib/shares-api';

export type KeepShares = { shareDecision: 'keep'; shareIds: string[] };
type Share = { sessionId: string; title: string | null };

export function useProviderShareConfirmation(csrfToken: string) {
	const [pending, setPending] = useState<{ shares: Share[]; retry: (decision?: KeepShares) => void } | null>(null);
	const [revoked, setRevoked] = useState<string[]>([]);
	const [failed, setFailed] = useState(false);
	const [revoking, setRevoking] = useState(false);
	const { t } = useI18n();
	function handle(error: unknown, retry: (decision?: KeepShares) => void): boolean {
		if (!(error instanceof FilesRequestError) || error.code !== 'SHARES_CONFIRMATION_REQUIRED' || !error.detail) return false;
		try {
			const shares: unknown = JSON.parse(error.detail);
			if (!Array.isArray(shares) || !shares.every((item) => typeof item?.sessionId === 'string')) return false;
			setRevoked([]);
			setFailed(false);
			setPending({ shares, retry });
			return true;
		} catch {
			return false;
		}
	}
	async function revokeRemaining(shares: Share[]) {
		setRevoking(true);
		setFailed(false);
		try {
			for (const share of shares) {
				try {
					await sharesApi.revoke(csrfToken, share.sessionId);
				} catch (error) {
					// Cleanup or another tab may already have removed it. Apply still checks for any active shares.
					if (!(error instanceof AuthRequestError) || error.status !== 404 || error.code !== 'SHARE_NOT_FOUND') throw error;
				}
				setRevoked((current) => [...current, share.sessionId]);
			}
		} catch {
			setFailed(true);
		} finally {
			setRevoking(false);
		}
	}
	const remaining = pending?.shares.filter((share) => !revoked.includes(share.sessionId)) ?? [];
	const dialog = pending && (
		<Dialog
			title={t('myfiles.providerShareTitle')}
			onClose={() => {
				if (!revoking) setPending(null);
			}}
		>
			<div className="space-y-3">
				{remaining.length > 0 && <p className="text-sm text-gray-700">{t('myfiles.providerShareWarning', { count: remaining.length })}</p>}
				<ul className="max-h-40 overflow-auto text-sm text-gray-700">
					{pending.shares.map((share) => (
						<li key={share.sessionId} className="break-all">
							{share.title || share.sessionId}
							{revoked.includes(share.sessionId) && ` — ${t('myfiles.providerShareRevoked')}`}
						</li>
					))}
				</ul>
				{remaining.length > 0 && <p className="text-sm text-gray-700">{t('myfiles.providerShareRevokeWarning')}</p>}
				{remaining.length === 0 && <p role="status">{t('myfiles.providerSharesRevoked')}</p>}
				{failed && <p role="alert">{t('myfiles.providerShareRevokeFailed')}</p>}
				<div className="flex flex-wrap gap-2">
					<Button disabled={revoking} onClick={() => setPending(null)}>
						{t('myfiles.providerCancel')}
					</Button>
					{remaining.length === 0 ? (
						<Button
							onClick={() => {
								setPending(null);
								pending.retry();
							}}
						>
							{t('myfiles.providerShareApply')}
						</Button>
					) : (
						<>
							<Button
								disabled={revoking || failed}
								onClick={() => {
									setPending(null);
									pending.retry({ shareDecision: 'keep', shareIds: remaining.map((share) => share.sessionId).sort() });
								}}
							>
								{t('myfiles.providerShareKeep')}
							</Button>
							<Button disabled={revoking} onClick={() => void revokeRemaining(remaining)}>
								{t('myfiles.providerShareRevoke')}
							</Button>
						</>
					)}
				</div>
			</div>
		</Dialog>
	);
	return { handle, dialog };
}

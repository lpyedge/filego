import { FileUploadProgress } from '@/lib/types';
import { useI18n } from '@/i18n/I18nProvider';
import { useFormatBytes } from '@/hooks/useFormatBytes';
import { CheckCircleIcon, FileIcon } from '@/components/Icons';
import { ProgressBar, StatusBadge } from '@/components/status';

interface UploadProgressProps {
	files: File[];
	textItems: { content: string; filename?: string }[];
	progress: {
		percentage: number;
		loaded: number;
		total: number;
	};
	fileProgress?: FileUploadProgress[];
	uploadStatus: 'idle' | 'uploading' | 'cancelling' | 'success' | 'error' | 'cancelled';
	// The share is being completed: it can no longer be cancelled
	isFinalizing?: boolean;
	error?: string;
	onRetry: () => void;
	onCancel?: () => void;
}

export function UploadProgress({
	files,
	textItems,
	isFinalizing = false,
	progress,
	fileProgress = [],
	uploadStatus,
	error,
	onRetry,
	onCancel,
}: UploadProgressProps) {
	const { t } = useI18n();
	if (uploadStatus === 'idle' || uploadStatus === 'cancelled') return null;

	const totalItems = files.length + textItems.length;
	const formatFileSize = useFormatBytes();

	// A finished item shows a check; every other state keeps the file icon, tinted by the state
	const statusIcon = (status: FileUploadProgress['status'] | undefined, done: boolean) =>
		status === 'completed' || (!status && done) ? (
			<CheckCircleIcon width={18} height={18} className="shrink-0 text-green-600" />
		) : (
			<FileIcon width={18} height={18} className={`shrink-0 ${status ? getStatusColor(status) : 'text-gray-400'}`} />
		);

	const getStatusColor = (status: FileUploadProgress['status']): string => {
		switch (status) {
			case 'waiting':
				return 'text-gray-500';
			case 'starting':
				return 'text-yellow-500';
			case 'uploading':
				return 'text-blue-500';
			case 'finalizing':
				return 'text-purple-500';
			case 'completed':
				return 'text-green-500';
			case 'error':
				return 'text-red-500';
			default:
				return 'text-gray-500';
		}
	};

	// fileProgress is ordered like the inputs: files first, then text items. Matching by position
	// keeps same-name items apart.
	const getFileProgress = (localId: string): FileUploadProgress | undefined => {
		return fileProgress.find((fp) => fp.localId === localId);
	};

	return (
		<div className="mb-4 rounded-2xl bg-white p-5 shadow-sm ring-1 ring-gray-200">
			<div className="flex items-center justify-between mb-4">
				<h3 className="text-base font-semibold text-gray-900">
					{uploadStatus === 'uploading' && (isFinalizing ? t('progress.finishing') : t('progress.uploading'))}
					{uploadStatus === 'cancelling' && t('progress.cancelling')}
					{uploadStatus === 'success' && t('progress.complete')}
					{uploadStatus === 'error' && t('progress.failed')}
				</h3>
				{onCancel && uploadStatus === 'uploading' && !isFinalizing && (
					<button onClick={onCancel} className="text-gray-500 hover:text-gray-700 text-sm">
						{t('common.cancel')}
					</button>
				)}
			</div>

			{/* Progress Bar */}
			{(uploadStatus === 'uploading' || uploadStatus === 'cancelling' || uploadStatus === 'success') && (
				<div className="mb-4">
					<div className="flex justify-between text-sm text-gray-600 mb-2">
						<span>{t('progress.items', { count: totalItems })}</span>
						<span>{uploadStatus === 'success' ? '100%' : `${progress.percentage}%`}</span>
					</div>
					<ProgressBar
						value={uploadStatus === 'success' ? 100 : progress.percentage}
						max={100}
						tone={uploadStatus === 'success' ? 'green' : 'blue'}
					/>
					{progress.total > 0 && (
						<div className="flex justify-between text-xs text-gray-500 mt-1">
							<span>{t('progress.uploaded', { size: formatFileSize(progress.loaded) })}</span>
							<span>{t('progress.total', { size: formatFileSize(progress.total) })}</span>
						</div>
					)}
				</div>
			)}

			{/* File List with Individual Progress */}
			<div className="space-y-3">
				{files.map((file, index) => {
					const fileProgressData = getFileProgress(`file-${index}`);
					return (
						<div key={index} className="p-3 bg-gray-50 rounded-lg border">
							<div className="flex items-center justify-between mb-2">
								<div className="flex min-w-0 items-center gap-2">
									<span className="flex">{statusIcon(fileProgressData?.status, uploadStatus === 'success')}</span>
									<span className="text-sm font-medium truncate max-w-xs min-w-0">{file.name}</span>
									<span className="text-xs text-gray-500">({formatFileSize(file.size)})</span>
								</div>
								<div className="flex items-center gap-2">
									<span
										className={`text-xs font-medium capitalize ${
											fileProgressData ? getStatusColor(fileProgressData.status) : 'text-gray-500'
										}`}
									>
										{t(`status.${fileProgressData?.status || (uploadStatus === 'success' ? 'completed' : 'waiting')}`)}
									</span>
									{fileProgressData && <span className="text-xs text-gray-500">{fileProgressData.percentage}%</span>}
								</div>
							</div>

							{/* Individual File Progress Bar */}
							{fileProgressData && fileProgressData.status !== 'waiting' && (
								<div className="mt-2">
									<ProgressBar
										value={fileProgressData.percentage}
										max={100}
										tone={
											fileProgressData.status === 'completed'
												? 'green'
												: fileProgressData.status === 'uploading'
													? 'blue'
													: fileProgressData.status === 'starting'
														? 'amber'
														: fileProgressData.status === 'finalizing'
															? 'purple'
															: fileProgressData.status === 'error'
																? 'red'
																: 'gray'
										}
									/>
									<div className="flex justify-between text-xs text-gray-400 mt-1">
										<span>{formatFileSize(fileProgressData.uploadedBytes)}</span>
										<span>{formatFileSize(fileProgressData.totalBytes)}</span>
									</div>
								</div>
							)}
						</div>
					);
				})}

				{textItems.map((item, index) => {
					const fileProgressData = getFileProgress(`text-${index}`);
					return (
						<div key={index} className="p-3 bg-gray-50 rounded-lg border">
							<div className="flex items-center justify-between mb-2">
								<div className="flex min-w-0 items-center gap-2">
									<span className="flex">{statusIcon(fileProgressData?.status, uploadStatus === 'success')}</span>
									<span className="text-sm font-medium truncate min-w-0">
										{item.filename?.endsWith('.txt') ? item.filename.slice(0, -4) : item.filename || t('text.defaultName')}
									</span>
									<span className="text-xs text-gray-500">{t('progress.chars', { count: item.content.length })}</span>
									<StatusBadge tone="blue">{t('progress.textBadge')}</StatusBadge>
								</div>
								<div className="flex items-center gap-2">
									<span
										className={`text-xs font-medium capitalize ${
											fileProgressData ? getStatusColor(fileProgressData.status) : 'text-gray-500'
										}`}
									>
										{t(`status.${fileProgressData?.status || (uploadStatus === 'success' ? 'completed' : 'waiting')}`)}
									</span>
									{fileProgressData && <span className="text-xs text-gray-500">{fileProgressData.percentage}%</span>}
								</div>
							</div>

							{/* Individual File Progress Bar */}
							{fileProgressData && fileProgressData.status !== 'waiting' && (
								<div className="mt-2">
									<ProgressBar
										value={fileProgressData.percentage}
										max={100}
										tone={
											fileProgressData.status === 'completed'
												? 'green'
												: fileProgressData.status === 'uploading'
													? 'blue'
													: fileProgressData.status === 'starting'
														? 'amber'
														: fileProgressData.status === 'finalizing'
															? 'purple'
															: fileProgressData.status === 'error'
																? 'red'
																: 'gray'
										}
									/>
									<div className="flex justify-between text-xs text-gray-400 mt-1">
										<span>{formatFileSize(fileProgressData.uploadedBytes)}</span>
										<span>{formatFileSize(fileProgressData.totalBytes)}</span>
									</div>
								</div>
							)}
						</div>
					);
				})}
			</div>

			{/* Error State */}
			{uploadStatus === 'error' && (
				<div className="mt-4 p-4 bg-red-50 border border-red-200 rounded-lg">
					<p className="text-red-700 text-sm mb-3">{error || t('progress.errorDefault')}</p>
					<div className="flex gap-2">
						<button onClick={onRetry} className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 text-sm font-medium">
							{t('progress.retry')}
						</button>
						{onCancel && (
							<button onClick={onCancel} className="px-4 py-2 bg-gray-500 text-white rounded-lg hover:bg-gray-600 text-sm font-medium">
								{t('common.cancel')}
							</button>
						)}
					</div>
				</div>
			)}
		</div>
	);
}

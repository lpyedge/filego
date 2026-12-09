import { useState, type DragEvent } from 'react';
import { useI18n } from '@/i18n/I18nProvider';
import { SHARE_DROP_ATTR, parseShareEntries, type ShareDragItem } from '@/lib/share-drag';
import { UploadCloudIcon } from '@/components/Icons';

// The share composer takes My Files entries only: local files must be uploaded to My Files first,
// so an OS drop is refused with a hint instead of uploading.
export function ShareDropZone({ onEntries }: { onEntries: (storageId: string, items: ShareDragItem[]) => void }) {
	const { t } = useI18n();
	const [isDragOver, setIsDragOver] = useState(false);
	const [notice, setNotice] = useState<string | null>(null);

	const handleDrop = (event: DragEvent) => {
		event.preventDefault();
		setIsDragOver(false);
		const dropped = parseShareEntries(event.dataTransfer);
		if (dropped) {
			setNotice(null);
			onEntries(dropped.storageId, dropped.items);
		} else if (event.dataTransfer.files.length > 0 || event.dataTransfer.items.length > 0) {
			setNotice(t('upload.dropToMyFiles'));
		}
	};

	return (
		<div
			className={`rounded-xl border-2 border-dashed p-4 text-center transition-colors ${
				isDragOver ? 'border-blue-500 bg-blue-50' : 'border-gray-300'
			}`}
			data-testid="share-dropzone"
			{...{ [SHARE_DROP_ATTR]: '' }}
			onDragEnter={(event) => {
				event.preventDefault();
				setIsDragOver(true);
			}}
			onDragLeave={(event) => {
				event.preventDefault();
				if (event.currentTarget === event.target) setIsDragOver(false);
			}}
			onDragOver={(event) => event.preventDefault()}
			onDrop={handleDrop}
		>
			<UploadCloudIcon width={28} height={28} className="mx-auto text-gray-400" />
			<p className="mt-1 text-sm font-medium text-gray-900">{t('upload.dropToShareManager')}</p>
			{notice && (
				<p role="status" className="mt-1 text-xs text-amber-700">
					{notice}
				</p>
			)}
		</div>
	);
}

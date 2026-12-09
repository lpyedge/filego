import { useEffect, useRef, useState } from 'react';
import { Dialog } from '@/components/Dialog';
import { Button, FieldError, fieldInputRelaxedClass } from '@/components/ui';
import { useI18n } from '@/i18n/I18nProvider';

interface PromptDialogProps {
	title: string;
	label: string;
	initial?: string;
	confirmLabel?: string;
	maxLength?: number;
	busy?: boolean;
	// Returns an error message to keep the dialog open, or null to accept the trimmed value
	validate?: (value: string) => string | null;
	onSubmit: (value: string) => void;
	onCancel: () => void;
}

/**
 * The product's one "type a name" dialog: new folder, new file, rename a passkey. Enter submits,
 * Escape cancels, the field is focused with its text selected, and a rejected value stays on screen with the reason.
 */
export function PromptDialog({
	title,
	label,
	initial = '',
	confirmLabel,
	maxLength = 128,
	busy = false,
	validate,
	onSubmit,
	onCancel,
}: PromptDialogProps) {
	const { t } = useI18n();
	const [value, setValue] = useState(initial);
	const [error, setError] = useState<string | null>(null);
	const inputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		inputRef.current?.focus();
		inputRef.current?.select();
	}, []);

	const submit = () => {
		const trimmed = value.trim();
		if (!trimmed) return;
		const problem = validate?.(trimmed) ?? null;
		setError(problem);
		if (!problem) onSubmit(trimmed);
	};

	return (
		<Dialog title={title} size="sm" onClose={onCancel}>
			<form
				className="space-y-4"
				onSubmit={(event) => {
					event.preventDefault();
					submit();
				}}
			>
				<label className="block text-sm text-gray-700">
					<span className="mb-1 block font-medium">{label}</span>
					<input
						ref={inputRef}
						value={value}
						maxLength={maxLength}
						onChange={(event) => {
							setValue(event.target.value);
							setError(null);
						}}
						aria-invalid={error ? true : undefined}
						className={fieldInputRelaxedClass}
					/>
					{error && <FieldError>{error}</FieldError>}
				</label>
				<div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
					<Button size="lg" onClick={onCancel} disabled={busy}>
						{t('common.cancel')}
					</Button>
					<Button size="lg" variant="primary" htmlType="submit" disabled={busy || !value.trim()}>
						{confirmLabel ?? t('common.save')}
					</Button>
				</div>
			</form>
		</Dialog>
	);
}

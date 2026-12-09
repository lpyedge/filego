import type { ReactNode } from 'react';
import { HelpTip } from '@/components/HelpTip';

// The one button family for the whole product. Each variant + size maps to the
// exact class string the pages already used, so migrating a hand-written button
// to <Button> changes no pixels: pick the matching variant + size and pass page
// extras (e.g. w-full, ml-auto) through className. Only addition is a shared
// keyboard focus ring, matching ConfirmDialog/Menu.
const BUTTON_CLASSES: Record<string, string> = {
	'primary-md': 'rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:bg-gray-300',
	'primary-sm': 'rounded-md bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-700 disabled:bg-gray-300',
	'primary-lg': 'rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50',
	'secondary-md': 'rounded-md border border-gray-300 px-3 py-1.5 text-sm hover:bg-gray-50 disabled:text-gray-400',
	'secondary-sm': 'rounded-md border border-gray-300 bg-white px-2 py-1 text-xs hover:bg-gray-100 disabled:text-gray-400',
	'secondary-lg':
		'rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-800 hover:bg-gray-50 disabled:opacity-50',
	'danger-sm': 'rounded-md border border-red-200 bg-white px-2 py-1 text-xs text-red-700 hover:bg-red-50 disabled:text-gray-400',
	'ghost-sm': 'rounded-md px-2 py-1 text-xs text-gray-500 hover:text-gray-800 disabled:text-gray-400',
};

interface ButtonProps {
	variant?: 'primary' | 'secondary' | 'danger' | 'ghost';
	size?: 'md' | 'sm' | 'lg';
	htmlType?: 'button' | 'submit';
	disabled?: boolean;
	title?: string;
	ariaLabel?: string;
	ariaHasPopup?: 'menu';
	ariaExpanded?: boolean;
	className?: string;
	children: ReactNode;
	onClick?: () => void;
	href?: string;
	download?: string;
}

export function Button({
	variant = 'secondary',
	size = 'md',
	htmlType = 'button',
	disabled = false,
	title,
	ariaLabel,
	ariaHasPopup,
	ariaExpanded,
	className,
	children,
	onClick,
	href,
	download,
}: ButtonProps) {
	const cls = `${BUTTON_CLASSES[`${variant}-${size}`] ?? BUTTON_CLASSES['secondary-md']} focus-visible:outline-2 focus-visible:outline-blue-500${className ? ` ${className}` : ''}`;
	if (href !== undefined) {
		return (
			<a href={href} download={download} aria-label={ariaLabel} title={title ?? ariaLabel} className={cls} onClick={onClick}>
				{children}
			</a>
		);
	}
	return (
		<button
			type={htmlType}
			disabled={disabled}
			aria-label={ariaLabel}
			aria-haspopup={ariaHasPopup}
			aria-expanded={ariaExpanded}
			title={title ?? ariaLabel}
			className={cls}
			onClick={onClick}
		>
			{children}
		</button>
	);
}

// The one form-field look: every provider-form input/select/textarea shares
// these classes instead of each dialog hand-writing its own rounded border.
// The relaxed density matches the taller dialogs (rclone edit, text preview).
export const fieldInputClass = 'w-full rounded-md border border-gray-300 px-2 py-1 text-sm';
export const fieldInputRelaxedClass = 'w-full rounded-md border border-gray-300 px-2 py-1.5 text-sm';
export const fieldTextareaMonoClass = 'w-full rounded-md border border-gray-300 px-2 py-1.5 font-mono text-xs';
export const fieldLabelClass = 'block text-xs font-medium text-gray-700';
// Re-auth password inputs (storage gateway): amber border, shared metrics.
export const fieldWarnClass = 'min-w-0 flex-1 rounded-md border border-amber-300 px-2 py-1 text-sm';

// Label with an optional help tooltip, as used by every provider form section.
// helpLabel is the tooltip button's accessible name; callers pass their
// translated "help for {field}" string so no aria-label changes on migration.
export function FieldLabel({ text, help, helpLabel }: { text: string; help?: string; helpLabel?: string }) {
	return (
		<span className="mb-0.5 block">
			{text}
			{help ? <HelpTip label={helpLabel ?? text} text={help} /> : null}
		</span>
	);
}

// Inline field error kept for form validation; operation results go to Toast.
export function FieldError({ children }: { children: ReactNode }) {
	return (
		<p role="alert" className="mt-1 text-xs text-red-700">
			{children}
		</p>
	);
}

// A main action with one always-available companion control (a settings gear, a menu) fused to its right edge.
// The main side may be disabled with a reason in its tooltip; the companion never is.
export function SplitButton({
	label,
	onMain,
	mainDisabled,
	mainTitle,
	sideLabel,
	sideIcon,
	onSide,
}: {
	label: ReactNode;
	onMain: () => void;
	mainDisabled?: boolean;
	mainTitle?: string;
	sideLabel: string;
	sideIcon: ReactNode;
	onSide: () => void;
}) {
	return (
		<span className="inline-flex overflow-hidden rounded-md border border-emerald-300 bg-emerald-50">
			<button
				type="button"
				onClick={onMain}
				disabled={mainDisabled}
				title={mainTitle}
				className="px-2.5 py-1 text-xs font-medium text-emerald-900 hover:bg-emerald-100 focus-visible:outline-2 focus-visible:outline-blue-500 disabled:cursor-not-allowed disabled:opacity-50"
			>
				{label}
			</button>
			<button
				type="button"
				onClick={onSide}
				aria-label={sideLabel}
				title={sideLabel}
				className="border-l border-emerald-300 px-1.5 py-1 text-emerald-900 hover:bg-emerald-100 focus-visible:outline-2 focus-visible:outline-blue-500"
			>
				{sideIcon}
			</button>
		</span>
	);
}

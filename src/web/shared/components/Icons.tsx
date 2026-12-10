import type { ReactNode, SVGProps } from 'react';

// Small stroke icons (24px grid). They are decorative: the button or link around one carries the accessible name.
function Icon({ children, ...props }: SVGProps<SVGSVGElement> & { children: ReactNode }) {
	return (
		<svg
			viewBox="0 0 24 24"
			width="20"
			height="20"
			fill="none"
			stroke="currentColor"
			strokeWidth="2"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			focusable="false"
			{...props}
		>
			{children}
		</svg>
	);
}

type IconProps = SVGProps<SVGSVGElement>;

export const HomeIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
		<path d="M9 22V12h6v10" />
	</Icon>
);

// Circled question mark: labels a HelpTip that explains a setting on click.
// Clock with an arrow: the copy/move operation history entry point.
export const HistoryIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
		<path d="M3 3v5h5" />
		<path d="M12 7v5l4 2" />
	</Icon>
);

export const HelpIcon = (p: IconProps) => (
	<Icon {...p}>
		<circle cx="12" cy="12" r="10" />
		<path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
		<path d="M12 17h.01" />
	</Icon>
);

// Stacked disks: the file-provider (storage mount) entry point.
export const StorageIcon = (p: IconProps) => (
	<Icon {...p}>
		<ellipse cx="12" cy="5" rx="9" ry="3" />
		<path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5" />
		<path d="M3 12c0 1.66 4 3 9 3s9-1.34 9-3" />
	</Icon>
);

export const UserIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
		<circle cx="12" cy="7" r="4" />
	</Icon>
);

export const CopyIcon = (p: IconProps) => (
	<Icon {...p}>
		<rect width="14" height="14" x="8" y="8" rx="2" />
		<path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
	</Icon>
);

export const CheckIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="M20 6 9 17l-5-5" />
	</Icon>
);

export const CheckCircleIcon = (p: IconProps) => (
	<Icon {...p}>
		<circle cx="12" cy="12" r="10" />
		<path d="m8 12 3 3 5-6" />
	</Icon>
);

export const TrashIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="M3 6h18" />
		<path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
		<path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
	</Icon>
);

export const CloseIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="M18 6 6 18" />
		<path d="m6 6 12 12" />
	</Icon>
);

export const LogOutIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
		<path d="m16 17 5-5-5-5" />
		<path d="M21 12H9" />
	</Icon>
);

export const LockIcon = (p: IconProps) => (
	<Icon {...p}>
		<rect width="18" height="11" x="3" y="11" rx="2" />
		<path d="M7 11V7a5 5 0 0 1 10 0v4" />
	</Icon>
);

export const PhoneIcon = (p: IconProps) => (
	<Icon {...p}>
		<rect width="14" height="20" x="5" y="2" rx="2" />
		<path d="M12 18h.01" />
	</Icon>
);

export const FingerprintIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="M12 11a3 3 0 0 0-3 3c0 2 .5 4 1.5 6" />
		<path d="M15 14c0 3-.5 5-1.5 7" />
		<path d="M6 12a6 6 0 0 1 12 0c0 1.5-.1 3-.4 4.5" />
		<path d="M3 11a9 9 0 0 1 18 0" />
		<path d="M6.5 17c.3-1 .5-2 .5-3" />
	</Icon>
);

export const FileIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
		<path d="M14 2v6h6" />
	</Icon>
);

export const UploadCloudIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="M4 14.9A7 7 0 1 1 15.7 8h1.8a4.5 4.5 0 0 1 2.5 8.2" />
		<path d="M12 12v9" />
		<path d="m16 16-4-4-4 4" />
	</Icon>
);

export const LinkIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" />
		<path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" />
	</Icon>
);

export const RefreshIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="M21 12a9 9 0 0 0-15.5-6.2L3 8" />
		<path d="M3 3v5h5" />
		<path d="M3 12a9 9 0 0 0 15.5 6.2L21 16" />
		<path d="M16 16h5v5" />
	</Icon>
);

export const ListIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="M8 6h13" />
		<path d="M8 12h13" />
		<path d="M8 18h13" />
		<path d="M3 6h.01" />
		<path d="M3 12h.01" />
		<path d="M3 18h.01" />
	</Icon>
);

export const AlertIcon = (p: IconProps) => (
	<Icon {...p}>
		<circle cx="12" cy="12" r="10" />
		<path d="M12 8v4" />
		<path d="M12 16h.01" />
	</Icon>
);

export const PlusIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="M12 5v14" />
		<path d="M5 12h14" />
	</Icon>
);

export const DownloadIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
		<path d="m7 10 5 5 5-5" />
		<path d="M12 15V3" />
	</Icon>
);

export const FolderIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
	</Icon>
);

// "More" is always the vertical three dots, everywhere in the product
export const MoreIcon = (p: IconProps) => (
	<Icon {...p}>
		<circle cx="12" cy="5" r="1.6" fill="currentColor" stroke="none" />
		<circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none" />
		<circle cx="12" cy="19" r="1.6" fill="currentColor" stroke="none" />
	</Icon>
);

export const EditIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="M12 20h9" />
		<path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
	</Icon>
);

// A tag: the rename entry point. A pencil already means move elsewhere in the product,
// so renaming gets its own "label this" mark instead of a second pencil.
export const RenameIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="M20.6 13.4 11 3.8a2 2 0 0 0-1.4-.6H4a1 1 0 0 0-1 1v5.6c0 .5.2 1 .6 1.4l9.6 9.6a2 2 0 0 0 2.8 0l4.6-4.6a2 2 0 0 0 0-2.8Z" />
		<circle cx="7.5" cy="7.5" r="1" fill="currentColor" stroke="none" />
	</Icon>
);

export const SettingsIcon = (p: IconProps) => (
	<Icon {...p}>
		<circle cx="12" cy="12" r="3" />
		<path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3h0a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5h0a1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8v0a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
	</Icon>
);

export const ChevronDownIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="m6 9 6 6 6-6" />
	</Icon>
);

export const ShareIcon = (p: IconProps) => (
	<Icon {...p}>
		<circle cx="18" cy="5" r="3" />
		<circle cx="6" cy="12" r="3" />
		<circle cx="18" cy="19" r="3" />
		<path d="m8.6 13.5 6.8 4M15.4 6.5l-6.8 4" />
	</Icon>
);

export const ClockIcon = (p: IconProps) => (
	<Icon {...p}>
		<circle cx="12" cy="12" r="9" />
		<path d="M12 7v5l3 2" />
	</Icon>
);

export const XCircleIcon = (p: IconProps) => (
	<Icon {...p}>
		<circle cx="12" cy="12" r="9" />
		<path d="m15 9-6 6M9 9l6 6" />
	</Icon>
);

export const SkipIcon = (p: IconProps) => (
	<Icon {...p}>
		<circle cx="12" cy="12" r="9" />
		<path d="M8 12h8" />
	</Icon>
);

export const SpinnerIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="M21 12a9 9 0 1 1-6.2-8.55" />
	</Icon>
);

export const RetryIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
		<path d="M3 3v5h5" />
	</Icon>
);

// Sort: descending bars with a down arrow. The one ordering control, everywhere.
export const SortIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="M7 4v13" />
		<path d="m4 14 3 3 3-3" />
		<path d="M13 6h8" />
		<path d="M13 12h5" />
		<path d="M13 18h2" />
	</Icon>
);

export const ArrowUpIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="M12 19V5" />
		<path d="m5 12 7-7 7 7" />
	</Icon>
);

export const ArrowDownIcon = (p: IconProps) => (
	<Icon {...p}>
		<path d="M12 5v14" />
		<path d="m19 12-7 7-7-7" />
	</Icon>
);

import { useEffect, useRef, useState } from 'react';
import { HelpIcon } from '@/components/Icons';

/**
 * The circled "?" next to a label that needs the operator's attention: click toggles a short
 * explanation bubble. The bubble is viewport-positioned (fixed) and steered inside the
 * viewport — near an edge it aligns inward, and without room below it opens above — so it
 * is never clipped by a modal border or scrolled container.
 */
export function HelpTip({ label, text }: { label: string; text: string }) {
	const [open, setOpen] = useState(false);
	const [style, setStyle] = useState<{ left: number; top?: number; bottom?: number; transform?: string }>({ left: 0, top: 0 });
	const boxRef = useRef<HTMLSpanElement>(null);
	const buttonRef = useRef<HTMLButtonElement>(null);

	const openTip = () => {
		const rect = buttonRef.current?.getBoundingClientRect();
		if (rect) {
			const width = 232;
			const margin = 8;
			const middle = rect.left + rect.width / 2;
			let left = middle;
			let transform = 'translateX(-50%)';
			if (middle < width / 2 + margin) {
				left = Math.min(rect.left, window.innerWidth - width - margin);
				transform = 'none';
			} else if (middle > window.innerWidth - width / 2 - margin) {
				left = Math.max(window.innerWidth - width - margin, margin);
				transform = 'translateX(-100%)';
			}
			left = Math.max(margin, Math.min(window.innerWidth - width - margin, left));
			if (window.innerHeight - rect.bottom > 180) {
				setStyle({ left, top: rect.bottom + 6, transform });
			} else {
				setStyle({ left, bottom: window.innerHeight - rect.top + 6, transform });
			}
		}
		setOpen(true);
	};

	useEffect(() => {
		if (!open) return;
		const close = () => setOpen(false);
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') setOpen(false);
		};
		const onPointer = (event: PointerEvent) => {
			if (boxRef.current && !boxRef.current.contains(event.target as Node)) setOpen(false);
		};
		document.addEventListener('keydown', onKey);
		document.addEventListener('pointerdown', onPointer);
		window.addEventListener('scroll', close, true);
		window.addEventListener('resize', close);
		return () => {
			document.removeEventListener('keydown', onKey);
			document.removeEventListener('pointerdown', onPointer);
			window.removeEventListener('scroll', close, true);
			window.removeEventListener('resize', close);
		};
	}, [open]);

	return (
		<span ref={boxRef} className="ml-1 inline-flex align-middle">
			<button
				ref={buttonRef}
				type="button"
				aria-label={label}
				aria-expanded={open}
				onClick={() => (open ? setOpen(false) : openTip())}
				className="rounded-full text-gray-400 hover:text-gray-600 focus-visible:outline-2 focus-visible:outline-blue-600"
			>
				<HelpIcon width={14} height={14} />
			</button>
			{open && (
				<span
					role="tooltip"
					style={style}
					className="fixed z-[60] w-56 rounded-lg border border-gray-200 bg-gray-900 px-2.5 py-2 text-xs font-normal leading-relaxed text-white shadow-lg"
				>
					{text}
				</span>
			)}
		</span>
	);
}

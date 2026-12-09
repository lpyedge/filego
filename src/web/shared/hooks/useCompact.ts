import { useEffect, useState } from 'react';

// The one phone/tablet-portrait breakpoint (Tailwind `md` is 768px): below it the share composer floats,
// menus open as bottom sheets. Every layout switch in the portal reads this instead of its own query.
const COMPACT_QUERY = '(max-width: 767px)';

export function useCompact(): boolean {
	const [compact, setCompact] = useState(() => window.matchMedia(COMPACT_QUERY).matches);
	useEffect(() => {
		const query = window.matchMedia(COMPACT_QUERY);
		const update = () => setCompact(query.matches);
		query.addEventListener('change', update);
		return () => query.removeEventListener('change', update);
	}, []);
	return compact;
}

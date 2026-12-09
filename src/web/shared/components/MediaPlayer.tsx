import { useRef, useState, type KeyboardEvent } from 'react';
import { Button } from '@/components/ui';
import { useI18n } from '@/i18n/I18nProvider';

interface MediaPlayerProps {
	src: string;
	name: string;
	audio: boolean;
}

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];

// Native audio/video controls plus what they lack: playback speed, loop, and keyboard control on the focused player
// (space play/pause, ← → seek 5 s, ↑ ↓ volume, m mute, f fullscreen, < > speed).
export function MediaPlayer({ src, name, audio }: MediaPlayerProps) {
	const { t } = useI18n();
	const media = useRef<HTMLVideoElement & HTMLAudioElement>(null);
	const [speed, setSpeed] = useState(1);
	const [loop, setLoop] = useState(false);
	const [failed, setFailed] = useState(false);

	const changeSpeed = (next: number) => {
		setSpeed(next);
		if (media.current) media.current.playbackRate = next;
	};
	const stepSpeed = (delta: number) => {
		const index = SPEEDS.indexOf(speed);
		const next = SPEEDS[Math.min(SPEEDS.length - 1, Math.max(0, index + delta))];
		if (next !== undefined) changeSpeed(next);
	};

	const onKeyDown = (event: KeyboardEvent) => {
		const element = media.current;
		if (!element || event.target !== element) return;
		const key = event.key;
		if (key === ' ') void (element.paused ? element.play() : element.pause());
		else if (key === 'ArrowLeft') element.currentTime = Math.max(0, element.currentTime - 5);
		else if (key === 'ArrowRight') element.currentTime = Math.min(element.duration || Infinity, element.currentTime + 5);
		else if (key === 'ArrowUp') element.volume = Math.min(1, element.volume + 0.1);
		else if (key === 'ArrowDown') element.volume = Math.max(0, element.volume - 0.1);
		else if (key.toLowerCase() === 'm') element.muted = !element.muted;
		else if (key.toLowerCase() === 'f' && !audio)
			void (document.fullscreenElement ? document.exitFullscreen() : element.requestFullscreen());
		else if (key === '<' || key === ',') stepSpeed(-1);
		else if (key === '>' || key === '.') stepSpeed(1);
		else return;
		event.preventDefault();
	};

	const shared = {
		ref: media,
		src,
		controls: true,
		loop,
		onKeyDown,
		onError: () => setFailed(true),
		'aria-label': name,
	};

	return (
		<div>
			<div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
				<label className="flex items-center gap-1 text-gray-600">
					{t('myfiles.speed')}
					<select
						value={speed}
						onChange={(event) => changeSpeed(Number(event.target.value))}
						className="rounded-md border border-gray-300 bg-white px-1.5 py-1 text-xs"
					>
						{SPEEDS.map((value) => (
							<option key={value} value={value}>
								{value}×
							</option>
						))}
					</select>
				</label>
				<label className="flex items-center gap-1 text-gray-600">
					<input type="checkbox" checked={loop} onChange={(event) => setLoop(event.target.checked)} />
					{t('myfiles.loop')}
				</label>
			</div>
			{failed ? (
				<p className="text-sm text-red-700" role="alert">
					{t('myfiles.mediaFailed')}
				</p>
			) : audio ? (
				<audio {...shared} className="w-full" />
			) : (
				<video {...shared} playsInline className="max-h-[min(60dvh,36rem)] w-full rounded-md bg-black" />
			)}
		</div>
	);
}

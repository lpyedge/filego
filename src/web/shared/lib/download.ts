// Triggers a browser download for a text file (rclone.conf backups, etc.).
// Appends the anchor so Firefox keeps the download; revokes the object URL
// after a tick so the click is never racing the revoke.
export function downloadTextFile(filename: string, content: string): void {
	const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url;
	a.download = filename;
	document.body.appendChild(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

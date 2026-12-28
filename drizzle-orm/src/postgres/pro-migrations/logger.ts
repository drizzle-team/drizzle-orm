type Output = { isTTY?: boolean; write(text: string): unknown };

/** `12.3s` under a minute, then `4m 5s`, `1h 2m 3s` */
export const duration = (ms: number) => {
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;

	const seconds = Math.floor(ms / 1000);
	const [h, m] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60];
	return `${h ? `${h}h ` : ''}${m}m ${seconds % 60}s`;
};

/** Logs a run to the terminal: the migrations, their statements, and the progress of a statement that is watched */
export function migrationLogger(output: Output) {
	const line = (text: string) => output.write(`${text}\n`);
	let total = 0;
	let position = 0;
	let startedAt = 0;

	return {
		/** The migrations that are about to run */
		pending(names: string[]) {
			total = names.length;
			line(
				total === 0
					? 'No migrations to apply'
					: `Migrating to version ${names.at(-1)} (${total} migration${total === 1 ? '' : 's'} in total):`,
			);
		},
		start(name: string) {
			startedAt = Date.now();
			position++;
			line(`\n--  ${name}${total > 1 ? ` (${position} of ${total})` : ''}`);
		},
		statement: (statement: string) => {
			const maxLength = 100;

			const text = statement.trim().replace(/\s+/g, ' ');
			const oneLined = text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;

			return line(`    -> ${oneLined}`);
		},
		note: (text: string) => line(`       ${text}`),
		/** On a terminal one line is redrawn until the `last` text; elsewhere (CI, a log file) lines are added */
		progress(text: string, last: boolean) {
			output.write(output.isTTY === true ? `\r\x1b[2K       ${text}${last ? '\n' : ''}` : `       ${text}\n`);
		},
		done: () => line(`  -- ok (${duration(Date.now() - startedAt)})`),
		failed: (error: string) => line(`\n  -- failed (${duration(Date.now() - startedAt)}): ${error}`),
	};
}

export type MigrationLogger = ReturnType<typeof migrationLogger>;

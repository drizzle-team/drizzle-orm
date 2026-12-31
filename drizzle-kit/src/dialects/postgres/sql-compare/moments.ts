interface Moment {
	readonly fields: string;
	/** The same point in time as a text in UTC, or null for a text without a time zone. */
	readonly instant: string | null;
}

const momentPattern =
	/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?(?:(Z)|([+-])(\d{2})(?::?(\d{2}))?)?$/i;

/** Reads a date, or a date with a time, such as `2026-01-01 02:00+02`. The result is null for a text of another form. */
function momentOf(text: string): Moment | null {
	const match = momentPattern.exec(text.trim());
	if (match === null) return null;
	const [, year, month, day, hour = '00', minute = '00', second = '00', fraction = ''] = match;
	const [utc, sign, offsetHours, offsetMinutes = '00'] = match.slice(8);
	const digits = fraction.replace(/0+$/, '');
	const fractionText = digits === '' ? '' : `.${digits}`;
	const fields = `${year}-${month}-${day} ${hour}:${minute}:${second}${fractionText}`;
	if (utc === undefined && sign === undefined) return { fields, instant: null };

	const offset = sign === undefined ? 0 : Number(offsetHours) * 60 + Number(offsetMinutes);
	const time = Date.UTC(
		Number(year),
		Number(month) - 1,
		Number(day),
		Number(hour),
		Number(minute),
		Number(second),
	);
	const inUtc = new Date(time - (sign === '-' ? -offset : offset) * 60_000).toISOString();
	return { fields, instant: `${inUtc.slice(0, 10)} ${inUtc.slice(11, 19)}${fractionText}+00` };
}

/**
 * The function writes a date or a time in one spelling, in UTC if the text has a time zone. A text of another form does
 * not change.
 */
export function canonicalMoment(text: string): string {
	const moment = momentOf(text);
	return moment === null ? text : (moment.instant ?? moment.fields);
}

/**
 * The function writes a time of day in one spelling. It adds a fixed date, because `momentOf` reads only a text with a
 * date. A text of another form does not change.
 */
export function canonicalTime(text: string): string {
	const withDate = `2000-01-01 ${text}`;
	return momentOf(withDate) === null ? text : canonicalMoment(withDate);
}

/**
 * True for two spellings of one date or time. A text without a time zone matches the same date and time in any time
 * zone, because Postgres adds the time zone of the session. For example, `2026-01-01` matches `2026-01-01 00:00:00+00`.
 */
export function isSameMoment(left: string, right: string): boolean {
	const first = momentOf(left);
	const second = momentOf(right);
	if (first === null || second === null) return false;
	if (first.instant !== null && second.instant !== null) return first.instant === second.instant;
	return first.fields === second.fields;
}

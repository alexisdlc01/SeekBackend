/** After a landlord rejects a household, its students wait this long before applying to the same listing again. */
export const REAPPLY_COOLDOWN_MONTHS = 6;

/** rejectedAt + 6 calendar months (UTC, so the server's time zone doesn't matter); a missing day clamps to the month's last (31 Aug -> 28/29 Feb). */
export function reapplyFrom(rejectedAt: Date): Date {
	const date = new Date(rejectedAt);
	const day = date.getUTCDate();
	date.setUTCDate(1);
	date.setUTCMonth(date.getUTCMonth() + REAPPLY_COOLDOWN_MONTHS);
	const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
	date.setUTCDate(Math.min(day, lastDay));
	return date;
}

/** "10 June 2027", the London calendar day. */
export function reapplyMessage(from: Date): string {
	const date = from.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" });
	return `You can apply to this home again from ${date}.`;
}

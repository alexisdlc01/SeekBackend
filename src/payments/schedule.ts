import { BadRequestException } from "@nestjs/common";
import { Nation } from "../listings/enums/nation.enum";
import { PaymentKind, PaymentStatus, PlanFrequency } from "./payment.enums";

/** Seek takes no fee for now; Stripe's card fee is paid by the landlord on their own Stripe account. Kept as a rate so a fee can come back. */
export const SEEK_FEE_RATE = 0;

export function computeFee(amountPence: number): { seekFee: number; payout: number } {
	const seekFee = Math.round(amountPence * SEEK_FEE_RATE);
	return { seekFee, payout: amountPence - seekFee };
}

/**
 * Seek's fee and the landlord's payout as they stand: a paid row keeps what was
 * charged, anything still to collect uses today's rate. Deposits carry no fee.
 */
export function feeFor(payment: { kind?: PaymentKind | string; status?: PaymentStatus | string; amount: number; seekFee?: number; payout?: number }): { seekFee: number; payout: number } {
	if (payment.status === PaymentStatus.PAID) return { seekFee: payment.seekFee ?? 0, payout: payment.payout ?? payment.amount };
	if (payment.kind === PaymentKind.HOLDING_DEPOSIT || payment.kind === PaymentKind.DEPOSIT) return { seekFee: 0, payout: payment.amount };
	return computeFee(payment.amount);
}

/**
 * Only Northern Ireland still has fixed-term tenancies. In England (Renters' Rights Act 2025), Scotland (private
 * residential tenancy) and Wales (periodic occupation contract) every tenancy rolls on until ended by notice.
 */
export const hasFixedTerms = (nation?: Nation | null) => nation === Nation.NORTHERN_IRELAND;

export const FREQUENCY_MONTHS: Record<PlanFrequency, number> = {
	[PlanFrequency.MONTHLY]: 1,
	[PlanFrequency.SIX_MONTHS]: 6,
	[PlanFrequency.YEARLY]: 12
};

export const ENGLAND_RENT_IN_ADVANCE_MESSAGE =
	"The law in England lets you pay at most one month ahead, so only monthly is available here.";
export const NO_RENT_IN_ADVANCE_MESSAGE = "Paying ahead isn't available for homes here yet, so only monthly is offered.";

/** Shown to the tenant before they choose to pay ahead, and stored word for word on their plan with the time they agreed. */
export const PAY_AHEAD_CONSENT_TEXT =
	"I choose to pay my rent ahead. This is my own choice, not a condition of my tenancy. Paying monthly is always available: I can switch back to monthly for payments that are not yet due, unless notice to end the tenancy has been given. If my tenancy ends early, the rent for the time after it ends is refunded to me: automatically if I paid by card, or by my landlord otherwise.";

/**
 * Frequencies a tenant may choose: the plans the landlord offers on the
 * listing, limited by the nation's law. Only Scotland allows paying ahead; every
 * other nation (or none recorded) is monthly only. Monthly always stays; with no
 * `offered` list only the nation is checked.
 */
export function allowedFrequencies(nation: Nation | string | undefined, offered?: (PlanFrequency | string)[] | null): PlanFrequency[] {
	if (nation !== Nation.SCOTLAND) return [PlanFrequency.MONTHLY];
	// Scotland: s.89 Rent (Scotland) Act 1984 (each payment due no earlier than the first day it covers); yearly only as the tenant's own choice (Malloch v Bernisdale Homes [2020] UT 6).
	return Object.values(PlanFrequency).filter(frequency =>
		frequency === PlanFrequency.MONTHLY || offered === undefined || (offered ?? []).includes(frequency)
	);
}

export function restrictionReason(nation: Nation | string | undefined): string | null {
	if (nation === Nation.SCOTLAND) return null;
	return nation === Nation.ENGLAND ? ENGLAND_RENT_IN_ADVANCE_MESSAGE : NO_RENT_IN_ADVANCE_MESSAGE;
}

export function assertPlanAllowed(
	nation: Nation | string | undefined,
	frequency: PlanFrequency,
	offered?: (PlanFrequency | string)[] | null
): void {
	if (frequency !== PlanFrequency.MONTHLY && nation !== Nation.SCOTLAND) {
		throw new BadRequestException(restrictionReason(nation));
	}
	if (!allowedFrequencies(nation, offered).includes(frequency)) {
		throw new BadRequestException("Your landlord doesn't offer this rent plan for this property. Choose one of the plans they offer.");
	}
}

/** Same day of month as the anchor, clamped to short months (31 Jan → 28 Feb). */
export function addMonths(anchor: Date, months: number): Date {
	const year = anchor.getUTCFullYear();
	const month = anchor.getUTCMonth() + months;
	const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
	return new Date(Date.UTC(
		year,
		month,
		Math.min(anchor.getUTCDate(), lastDay),
		anchor.getUTCHours(),
		anchor.getUTCMinutes()
	));
}

export function startOfUtcDay(date: Date): Date {
	return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

export interface ScheduledInstalment {
	dueDate: Date;
	amount: number;
	coversMonths: number;
	seekFee: number;
	payout: number;
}

/**
 * Rent instalments for one tenant from `from` (inclusive) for `horizonMonths`.
 * Due dates follow the tenancy start date; each instalment covers
 * `frequency` months, shortened when the tenancy ends sooner. With `prorateEnd`
 * (the tenancy really ends on endDate) the last one is also cut to the days before it.
 */
export function buildSchedule(params: {
	startDate: Date;
	endDate?: Date | null;
	monthlyRent: number;
	frequency: PlanFrequency;
	from: Date;
	horizonMonths?: number;
	prorateEnd?: boolean;
}): ScheduledInstalment[] {
	const prorateTo = params.prorateEnd ? params.endDate : null;
	const period = FREQUENCY_MONTHS[params.frequency];
	const horizonEnd = addMonths(params.from, params.horizonMonths ?? 12);
	const limit = params.endDate && params.endDate < horizonEnd ? params.endDate : horizonEnd;
	const instalments: ScheduledInstalment[] = [];

	// Find the first monthly due date on or after `from`.
	let index = 0;
	while (addMonths(params.startDate, index) < params.from) index += 1;
	// Keep instalments aligned to the plan's period from the tenancy start.
	if (period > 1 && index % period !== 0) {
		// The months up to the next period boundary still need paying.
		const next = Math.ceil(index / period) * period;
		const dueDate = addMonths(params.startDate, index);
		const months = monthsBefore(params.startDate, index, next, params.endDate);
		if (dueDate < limit && months > 0) {
			instalments.push(instalment(dueDate, params.monthlyRent, months, params.startDate, prorateTo));
		}
		index = next;
	}

	for (; ; index += period) {
		const dueDate = addMonths(params.startDate, index);
		if (dueDate >= limit) break;
		const months = monthsBefore(params.startDate, index, index + period, params.endDate);
		if (months === 0) break;
		instalments.push(instalment(dueDate, params.monthlyRent, months, params.startDate, prorateTo));
	}
	// An end date later in the day than a due date would prorate that row to nothing.
	return instalments.filter(row => row.amount > 0);
}

function monthsBefore(
	startDate: Date,
	fromIndex: number,
	toIndex: number,
	endDate?: Date | null
): number {
	let months = 0;
	for (let i = fromIndex; i < toIndex; i += 1) {
		if (endDate && addMonths(startDate, i) >= endDate) break;
		months += 1;
	}
	return months;
}

function instalment(dueDate: Date, monthlyRent: number, months: number, startDate: Date, endDate?: Date | null): ScheduledInstalment {
	const full = monthlyRent * months;
	// endDate is exclusive: the days of the last period from it onwards aren't billed.
	const amount = endDate ? full - earlyEndRefundAmount(full, dueDate, months, endDate, startDate) : full;
	return { dueDate, amount, coversMonths: months, ...computeFee(amount) };
}

/** Daily pro-rata of the part of one rent period after the tenancy end. */
export function earlyEndRefundAmount(amount: number, dueDate: Date, coversMonths: number, endDate: Date, tenancyStart: Date = dueDate): number {
	const anchor = startOfUtcDay(tenancyStart);
	const due = startOfUtcDay(dueDate);
	const index = Math.max(0, (due.getUTCFullYear() - anchor.getUTCFullYear()) * 12 + due.getUTCMonth() - anchor.getUTCMonth());
	const start = addMonths(anchor, index);
	const end = startOfUtcDay(endDate);
	const periodEnd = addMonths(anchor, index + Math.max(1, coversMonths));
	if (end >= periodEnd) return 0;
	if (end <= start) return amount;
	const day = 24 * 60 * 60 * 1000;
	const periodDays = Math.round((periodEnd.getTime() - start.getTime()) / day);
	const unusedDays = Math.round((periodEnd.getTime() - end.getTime()) / day);
	return Math.floor((amount * unusedDays) / periodDays);
}

/** Stripe's standard payout lands this many working days after the charge. */
export const PAYOUT_DELAY_BUSINESS_DAYS = 2;

export function addBusinessDays(date: Date, days: number): Date {
	const result = new Date(date);
	let left = days;
	while (left > 0) {
		result.setUTCDate(result.getUTCDate() + 1);
		const weekday = result.getUTCDay();
		if (weekday !== 0 && weekday !== 6) left -= 1;
	}
	return result;
}

/**
 * Best estimate of the next payout: rent already paid lands two working days
 * after it was paid, and rent still to come lands two working days after it
 * is due. Returns null when nothing is on its way.
 */
export function estimateNextPayout(params: {
	paidAt: Date[];
	openDueDates: Date[];
	now: Date;
}): Date | null {
	const candidates = [
		...params.paidAt.map(date => addBusinessDays(date, PAYOUT_DELAY_BUSINESS_DAYS)),
		...params.openDueDates.map(date =>
			addBusinessDays(new Date(Math.max(date.getTime(), params.now.getTime())), PAYOUT_DELAY_BUSINESS_DAYS)
		)
	].filter(date => date.getTime() >= params.now.getTime());
	if (candidates.length === 0) return null;
	return new Date(Math.min(...candidates.map(date => date.getTime())));
}

/**
 * Where a brand-new schedule starts. A tenancy that began before Seek
 * tracked it is not back-filled: no due date in the past is created (it
 * would show as owed, then late, for rent paid outside Seek). The first
 * instalment is the next due date on or after today. A future start date is
 * used as is.
 */
export function firstTrackedDate(startDate: Date, now: Date): Date {
	const today = startOfUtcDay(now);
	// Day precision: addMonths drops seconds, so a start of 14:37:12 must not skip its own 14:37:00 first instalment.
	const startDay = startOfUtcDay(startDate);
	return startDay.getTime() >= today.getTime() ? startDay : today;
}

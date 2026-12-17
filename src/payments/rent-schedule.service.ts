import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { FilterQuery, Model, Types } from "mongoose";
import { Payment } from "./payment.schema";
import { RentPlan } from "./rent-plan.schema";
import { PaymentKind, PaymentProvider, PaymentStatus, PlanFrequency, RENT_KIND } from "./payment.enums";
import { addMonths, buildSchedule, computeFee, firstTrackedDate, FREQUENCY_MONTHS, hasFixedTerms, ScheduledInstalment, startOfUtcDay } from "./schedule";
import { CHECKOUT_LIFETIME_MS } from "./stripe";
import { Listing } from "../listings/listings.schema";

interface TenancyForSchedule {
	_id: Types.ObjectId;
	landlord: Types.ObjectId;
	tenants: Types.ObjectId[];
	startDate: Date;
	endDate?: Date | null;
	monthlyRent: number;
	/** Set when the tenancy came from an application: its paid holding deposits count toward rent. */
	application?: Types.ObjectId | null;
	listing?: Types.ObjectId | null;
	noticeGivenAt?: Date | null;
	/** Per tenant, in pence. */
	depositAmount?: number;
	depositReceivedAt?: Date | null;
}

/**
 * Owns the rent plan and the scheduled payments derived from it. Lives with
 * tenancies so creating a tenancy can schedule rent without a module cycle.
 */
@Injectable()
export class RentScheduleService {
	constructor(
		@InjectModel(RentPlan.name) private readonly planModel: Model<RentPlan>,
		@InjectModel(Payment.name) private readonly paymentModel: Model<Payment>,
		@InjectModel(Listing.name) private readonly listingModel?: Model<Listing>
	) {}

	/**
	 * Rent stops part-way through a period only when the tenancy really ends on endDate: notice given, or a
	 * Northern Ireland fixed term. An older end date elsewhere rolls on (endFinishedTenancies), so that month stays whole.
	 */
	private async prorateEnd(tenancy: TenancyForSchedule): Promise<boolean> {
		if (!tenancy.endDate) return false;
		if (tenancy.noticeGivenAt) return true;
		if (!tenancy.listing || !this.listingModel) return false;
		const listing = await this.listingModel.findById(tenancy.listing, { nation: 1 }).lean().exec();
		return hasFixedTerms(listing?.nation);
	}

	// shortcut: in-process only (one API instance runs the sweeper too); use a DB/Redis lock once there are several instances.
	private readonly queues = new Map<string, Promise<unknown>>();

	/** Runs schedule rewrites for one tenant one at a time: overlapping ones would each insert the whole schedule. */
	private serialized<T>(tenancy: TenancyForSchedule, tenant: Types.ObjectId, work: () => Promise<T>): Promise<T> {
		const key = `${tenancy._id}:${tenant}`;
		const run = (this.queues.get(key) ?? Promise.resolve()).then(work);
		const tail = run.then(() => undefined, () => undefined);
		this.queues.set(key, tail);
		void tail.then(() => { if (this.queues.get(key) === tail) this.queues.delete(key); });
		return run;
	}

	/** Gives every tenant a monthly plan and a year of scheduled rent. */
	async ensureDefaultPlans(tenancy: TenancyForSchedule, now: Date = new Date()) {
		for (const tenant of tenancy.tenants) {
			const result = await this.planModel.updateOne(
				{ tenancy: tenancy._id, tenant },
				{
					$setOnInsert: {
						tenancy: tenancy._id,
						tenant,
						frequency: PlanFrequency.MONTHLY,
						autopay: false,
						notifyEveryPayment: true,
						remindDaysBefore: 3
					}
				},
				{ upsert: true }
			);
			if (result.upsertedCount > 0) {
				await this.regenerate(tenancy, tenant, PlanFrequency.MONTHLY, now);
			}
		}
		await this.syncDeposit(tenancy, now);
	}

	/**
	 * One deposit row per tenant, due on the start date (today if it has passed), at the tenancy's current amount.
	 * Once the landlord records the deposit as received, rows still unpaid count as paid by bank transfer, so nobody pays it twice.
	 */
	async syncDeposit(tenancy: TenancyForSchedule, now: Date = new Date()) {
		const unpaid = { tenancy: tenancy._id, kind: PaymentKind.DEPOSIT, status: { $in: [PaymentStatus.SCHEDULED, PaymentStatus.LATE, PaymentStatus.FAILED] } };
		// A housemate's deposit paid on its own row (card, or a bank transfer the landlord confirmed on that row) also sets
		// depositReceivedAt (the protection clock): that is not the landlord saying everyone paid.
		const paidOnARow = tenancy.depositReceivedAt
			? await this.paymentModel.exists({ tenancy: tenancy._id, kind: PaymentKind.DEPOSIT, status: PaymentStatus.PAID })
			: null;
		if (tenancy.depositReceivedAt && !paidOnARow) {
			await this.paymentModel.updateMany(unpaid, [{
				$set: {
					status: PaymentStatus.PAID,
					paidAt: new Date(tenancy.depositReceivedAt),
					provider: PaymentProvider.BANK_TRANSFER,
					providerRef: { $concat: ["bank_", { $toString: "$_id" }] },
					seekFee: 0,
					payout: "$amount"
				}
			}]);
			return;
		}
		const amount = tenancy.depositAmount ?? 0;
		if (!(amount > 0)) {
			await this.paymentModel.updateMany(unpaid, { $set: { status: PaymentStatus.CANCELLED } });
			return;
		}
		await this.paymentModel.updateMany({ ...unpaid, amount: { $ne: amount } }, { $set: { amount, payout: amount } });
		const today = startOfUtcDay(now);
		const start = startOfUtcDay(new Date(tenancy.startDate));
		for (const tenant of tenancy.tenants) {
			await this.paymentModel.updateOne(
				{ tenancy: tenancy._id, tenant, kind: PaymentKind.DEPOSIT },
				{
					$setOnInsert: {
						tenancy: tenancy._id,
						tenant,
						landlord: tenancy.landlord,
						kind: PaymentKind.DEPOSIT,
						amount,
						seekFee: 0,
						payout: amount,
						status: PaymentStatus.SCHEDULED,
						dueDate: start > today ? start : today
					}
				},
				{ upsert: true }
			);
		}
	}

	/**
	 * Replaces future SCHEDULED payments with ones for the new frequency.
	 * Paid, pending, failed and late payments stay, and so does every unpaid
	 * instalment before the last of them; new instalments start after the
	 * last period covered. A tenant with no payments yet starts
	 * from the tenancy start date, or from this month when it began earlier
	 * (earlier months are not back-filled), so the current month's rent exists.
	 * An instalment whose due date has already passed is created as LATE.
	 */
	regenerate(tenancy: TenancyForSchedule, tenant: Types.ObjectId, frequency: PlanFrequency, now: Date = new Date()) {
		return this.serialized(tenancy, tenant, () => this.rewrite(tenancy, tenant, frequency, now));
	}

	private async rewrite(tenancy: TenancyForSchedule, tenant: Types.ObjectId, frequency: PlanFrequency, now: Date) {
		const today = startOfUtcDay(now);
		await this.paymentModel.deleteMany(await this.replaceable(tenancy, tenant, now));

		const latest = await this.paymentModel
			.findOne({ tenancy: tenancy._id, tenant, kind: RENT_KIND })
			.sort({ dueDate: -1 })
			.lean()
			.exec();
		return this.insert(tenancy, tenant, this.instalmentsAfter(tenancy, latest, frequency, today, await this.prorateEnd(tenancy)), today);
	}

	/**
	 * What regenerate() would do, without writing: `replaced` matches the rows it
	 * deletes, `added` the rows it inserts (same buildSchedule run, same holding
	 * deposit credit). Read-only, so the plan screen can show a plan before it's chosen.
	 */
	async preview(tenancy: TenancyForSchedule, tenant: Types.ObjectId, frequency: PlanFrequency, now: Date = new Date()) {
		const today = startOfUtcDay(now);
		const replaced = await this.replaceable(tenancy, tenant, now);
		const latest = await this.paymentModel
			.findOne({ tenancy: tenancy._id, tenant, kind: RENT_KIND, $nor: [replaced] })
			.sort({ dueDate: -1 })
			.lean()
			.exec();
		const credit = await this.unusedHoldingCredit(tenancy, tenant, replaced);
		const added = withHoldingCredit(this.instalmentsAfter(tenancy, latest, frequency, today, await this.prorateEnd(tenancy)), credit)
			.map(instalment => ({ ...instalment, status: statusOn(instalment.dueDate, today) }));
		return { replaced, added };
	}

	/** Future SCHEDULED rows a plan change replaces. */
	// shortcut: switching back to monthly doesn't split an unpaid pay-ahead row already due; split it if tenants get stuck with a late yearly row
	private async replaceable(tenancy: TenancyForSchedule, tenant: Types.ObjectId, now: Date): Promise<FilterQuery<Payment>> {
		const today = startOfUtcDay(now);
		// Writing providerRef bumps updatedAt, so a cs_ row untouched for longer than a session lives can no longer be paid (as checkoutLapsed).
		const lapsedBefore = new Date(now.getTime() - CHECKOUT_LIFETIME_MS);
		// Unpaid months before a kept instalment (opened or paid early) stay as they are, or they would never be billed.
		const lastKept = await this.paymentModel
			.findOne({
				tenancy: tenancy._id,
				tenant,
				kind: RENT_KIND,
				$or: [{ status: { $ne: PaymentStatus.SCHEDULED } }, { dueDate: { $lt: today } }, { providerRef: /^cs_/, updatedAt: { $gte: lapsedBefore } }]
			})
			.sort({ dueDate: -1 })
			.lean()
			.exec();
		return {
			tenancy: tenancy._id,
			tenant,
			kind: RENT_KIND,
			status: PaymentStatus.SCHEDULED,
			// An instalment with a Checkout session open can still be paid: keep it, the new plan starts after it.
			// A lapsed session can't: its row goes too (a late paid event for it finds no row and is refunded).
			$or: [{ providerRef: { $not: /^cs_/ } }, { updatedAt: { $lt: lapsedBefore } }],
			// Only rows the autopay sweep (dueDate <= now) can't have tried yet: a retried one must keep its _id, its Stripe idempotency key.
			dueDate: { $gt: new Date(Math.max(now.getTime(), lastKept ? new Date(lastKept.dueDate).getTime() : 0)) }
		};
	}

	/** New instalments start after the last period `latest` (the last kept row) covers. */
	private instalmentsAfter(
		tenancy: TenancyForSchedule,
		latest: { dueDate: Date; coversMonths?: number | null } | null,
		frequency: PlanFrequency,
		today: Date,
		prorateEnd: boolean
	) {
		const from = latest
			? new Date(Math.max(
				today.getTime(),
				addMonths(new Date(latest.dueDate), latest.coversMonths ?? 1).getTime()
			))
			: firstTrackedDate(new Date(tenancy.startDate), today);

		return buildSchedule({
			startDate: new Date(tenancy.startDate),
			endDate: tenancy.endDate ? new Date(tenancy.endDate) : null,
			monthlyRent: tenancy.monthlyRent,
			frequency,
			from,
			prorateEnd
		});
	}

	/**
	 * Hourly top-up so rent keeps running a year ahead (periodic and long
	 * tenancies outlive the first 12 months). Only appends after the last
	 * period already covered; existing rows are never touched.
	 */
	extend(tenancy: TenancyForSchedule, tenant: Types.ObjectId, frequency: PlanFrequency, now: Date = new Date()) {
		return this.serialized(tenancy, tenant, () => this.append(tenancy, tenant, frequency, now));
	}

	private async append(tenancy: TenancyForSchedule, tenant: Types.ObjectId, frequency: PlanFrequency, now: Date) {
		// A pay-ahead row kept for its open Checkout after a switch back: once the session lapses, rebuild it at the plan's frequency.
		const oversized = await this.paymentModel.exists({ ...(await this.replaceable(tenancy, tenant, now)), coversMonths: { $gt: FREQUENCY_MONTHS[frequency] } });
		if (oversized) return this.rewrite(tenancy, tenant, frequency, now);
		const today = startOfUtcDay(now);
		const latest = await this.paymentModel
			.findOne({ tenancy: tenancy._id, tenant, kind: RENT_KIND })
			.sort({ dueDate: -1 })
			.lean()
			.exec();
		// No rows yet: ensureDefaultPlans / updatePlan build the first schedule.
		if (!latest) return [];
		const horizon = addMonths(today, 12);
		const from = new Date(Math.max(
			today.getTime(),
			addMonths(new Date(latest.dueDate), latest.coversMonths ?? 1).getTime()
		));
		if (from >= horizon) return [];
		const instalments = buildSchedule({
			startDate: new Date(tenancy.startDate),
			endDate: tenancy.endDate ? new Date(tenancy.endDate) : null,
			monthlyRent: tenancy.monthlyRent,
			frequency,
			from,
			prorateEnd: await this.prorateEnd(tenancy)
		}).filter(instalment => instalment.dueDate < horizon);
		return this.insert(tenancy, tenant, instalments, today);
	}

	/**
	 * Puts a holding deposit that was paid after the schedule was built (late webhook) toward the
	 * next unpaid rent. Only rows no payment was started on and autopay can't have tried yet.
	 */
	applyHoldingCredit(tenancy: TenancyForSchedule, tenant: Types.ObjectId, now: Date = new Date()) {
		return this.serialized(tenancy, tenant, async () => {
			let credit = await this.unusedHoldingCredit(tenancy, tenant);
			if (credit === 0) return;
			const rows = await this.paymentModel
				.find({ tenancy: tenancy._id, tenant, kind: RENT_KIND, status: PaymentStatus.SCHEDULED, providerRef: null, dueDate: { $gt: now } })
				.sort({ dueDate: 1 })
				.lean()
				.exec();
			for (const row of rows) {
				if (credit === 0) break;
				const applied = Math.min(credit, row.amount);
				const amount = row.amount - applied;
				const result = await this.paymentModel.updateOne(
					{ _id: row._id, status: PaymentStatus.SCHEDULED, providerRef: null, amount: row.amount },
					{ $set: { amount, ...computeFee(amount), holdingDepositCredit: (row.holdingDepositCredit ?? 0) + applied } }
				);
				if (result.modifiedCount > 0) credit -= applied;
			}
		});
	}

	private async insert(
		tenancy: TenancyForSchedule,
		tenant: Types.ObjectId,
		instalments: ReturnType<typeof buildSchedule>,
		today: Date
	) {
		if (instalments.length === 0) return [];

		const rows = withHoldingCredit(instalments, await this.unusedHoldingCredit(tenancy, tenant));

		return this.paymentModel.insertMany(
			rows.map(instalment => ({
				tenancy: tenancy._id,
				tenant,
				landlord: tenancy.landlord,
				status: statusOn(instalment.dueDate, today),
				...instalment
			}))
		);
	}

	/** The tenant's paid holding deposits for this tenancy's application, less what rent rows already absorbed (bar `excluding`). */
	private async unusedHoldingCredit(tenancy: TenancyForSchedule, tenant: Types.ObjectId, excluding?: FilterQuery<Payment>): Promise<number> {
		if (!tenancy.application) return 0;
		const [paid, applied] = await Promise.all([
			this.paymentModel
					.find({ application: tenancy.application, tenant, kind: PaymentKind.HOLDING_DEPOSIT, status: PaymentStatus.PAID, refundDue: { $ne: true }, refundFailed: { $ne: true }, refundedAt: null }, { amount: 1 })
				.lean()
				.exec(),
			this.paymentModel
				.find({ tenancy: tenancy._id, tenant, holdingDepositCredit: { $gt: 0 }, ...(excluding ? { $nor: [excluding] } : {}) }, { holdingDepositCredit: 1 })
				.lean()
				.exec()
		]);
		const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
		return Math.max(0, sum(paid.map(row => row.amount)) - sum(applied.map(row => row.holdingDepositCredit ?? 0)));
	}
}

/** Tenant Fees Act: a paid holding deposit goes towards the first rent. */
function withHoldingCredit(instalments: ScheduledInstalment[], credit: number): (ScheduledInstalment & { holdingDepositCredit?: number })[] {
	return instalments.map(instalment => {
		const applied = Math.min(credit, instalment.amount);
		credit -= applied;
		if (applied === 0) return instalment;
		const amount = instalment.amount - applied;
		return { ...instalment, amount, ...computeFee(amount), holdingDepositCredit: applied };
	});
}

function statusOn(dueDate: Date, today: Date): PaymentStatus {
	return dueDate < today ? PaymentStatus.LATE : PaymentStatus.SCHEDULED;
}

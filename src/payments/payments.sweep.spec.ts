import { NotificationTargetKind, notificationTarget } from "../notifications/links";
import { Types } from "mongoose";
import { PaymentsService } from "./payments.service";
import { DisputeStatus, PaymentStatus } from "./payment.enums";
import { StripeClient } from "./stripe";

const lean = <T>(value: T) => ({ lean: () => ({ exec: () => Promise.resolve(value) }) });

describe("PaymentsService reminders and receipts", () => {
	const now = new Date("2026-11-06T09:00:00Z");
	const tenant = new Types.ObjectId();
	const landlord = new Types.ObjectId();

	function setup(prefs: Record<string, unknown> | undefined, dueDate: Date) {
		const payment = { _id: new Types.ObjectId(), tenancy: new Types.ObjectId(), tenant, landlord, amount: 69500, status: PaymentStatus.SCHEDULED, dueDate };
		const paymentModel = {
			// Held payouts, then overdue, then reminder candidates.
			find: jest.fn().mockReturnValueOnce(lean([])).mockReturnValueOnce(lean([])).mockReturnValueOnce(lean([payment])),
			updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
			findOneAndUpdate: jest.fn(),
			// Re-read after a row goes LATE: no early-end refund flagged on it.
			findById: jest.fn((id: Types.ObjectId) => lean({ _id: id, tenant, landlord, amount: 69500, status: PaymentStatus.LATE }))
		};
		const planModel = { find: jest.fn().mockReturnValue(lean([])), findOne: jest.fn().mockReturnValue(lean({ autopay: false })) };
		const userModel = {
			findById: jest.fn((id: Types.ObjectId, projection: Record<string, number>) =>
				lean(projection.notificationPrefs ? { notificationPrefs: prefs } : projection.rentReminderSchedule ? {} : { name: "Maya" })
			)
		};
		const listingModel = { find: jest.fn().mockReturnValue(lean([])) };
		const tenancyModel = { find: jest.fn().mockReturnValue({ populate: () => lean([]) }) };
		const notifications = { notify: jest.fn().mockResolvedValue(true) };
		const config = { get: (key: string) => (key === "STRIPE_SECRET_KEY" ? "set" : undefined) };
		const service = new PaymentsService(
			paymentModel as any,
			planModel as any,
			tenancyModel as any,
			listingModel as any,
			userModel as any,
			{} as any,
			{} as any,
			notifications as any,
			config as any,
			{} as any
		);
		return { service, notifications, paymentModel, planModel };
	}

	it("uses the tenant's rentReminderDaysBefore for the early reminder", async () => {
		const inFiveDays = new Date("2026-11-11T00:00:00Z");
		const five = setup({ rentReminderDaysBefore: 5 }, inFiveDays);
		await five.service.sweep(now);
		expect(five.notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringContaining("is due on") }));

		const byDefault = setup(undefined, inFiveDays);
		await byDefault.service.sweep(now);
		expect(byDefault.notifications.notify).not.toHaveBeenCalled();
	});

	it("uses the plan's remindDaysBefore over the tenant's preference", async () => {
		const inTwoDays = new Date("2026-11-08T00:00:00Z");
		const ctx = setup({ rentReminderDaysBefore: 3 }, inTwoDays);
		ctx.planModel.findOne.mockReturnValue(lean({ autopay: false, remindDaysBefore: 2 }));
		await ctx.service.sweep(now);
		expect(ctx.planModel.findOne.mock.calls[0][1]).toEqual(expect.objectContaining({ remindDaysBefore: 1 }));
		expect(ctx.notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringContaining("is due on") }));
	});

	it("keeps the compliance dedupe key of an over-cap listing deposit stable from one day to the next", async () => {
		const listing = { _id: new Types.ObjectId(), landlord, monthlyRent: 1000, securityDeposit: 3000, gasSafetyExpiry: new Date("2026-01-01") };
		const keysOn = async (day: string) => {
			const { service, notifications } = setup({}, now);
			(service as any).listingModel.find.mockReturnValue(lean([listing]));
			await (service as any).sweepCompliance(new Date(day));
			return notifications.notify.mock.calls.map(([n]) => n.dedupeKey).filter((k: string) => k.includes("OVER_CAP"));
		};
		const first = await keysOn("2026-11-16T09:00:00Z");
		expect(first).toHaveLength(1);
		expect(await keysOn("2026-11-17T09:00:00Z")).toEqual(first);
	});

	it("marks a stale PENDING rent late, but not one attempted within the hour", async () => {
		const { service, paymentModel } = setup({}, now);
		const stale = { _id: new Types.ObjectId(), tenancy: new Types.ObjectId(), tenant, landlord, amount: 69500, status: PaymentStatus.PENDING, dueDate: new Date("2026-11-01") };
		paymentModel.find.mockReset().mockReturnValueOnce(lean([])).mockReturnValueOnce(lean([stale])).mockReturnValue(lean([]));
		await service.sweep(now);
		const overdueQuery = paymentModel.find.mock.calls[1][0];
		expect(overdueQuery.$or).toContainEqual({ status: PaymentStatus.PENDING, updatedAt: { $lt: new Date(now.getTime() - 3600000) } });
		expect(paymentModel.updateOne).toHaveBeenCalledWith({ _id: stale._id, status: PaymentStatus.PENDING }, { $set: { status: PaymentStatus.LATE } });
	});

	it("takes an early-end refund off a stale PENDING rent going LATE, and cancels it with no late notice when nothing is left", async () => {
		for (const [refundAmount, kept] of [[52000, 17500], [69500, 0]]) {
			const { service, paymentModel, notifications } = setup({}, now);
			const stale = { _id: new Types.ObjectId(), tenancy: new Types.ObjectId(), tenant, landlord, amount: 69500, status: PaymentStatus.PENDING, dueDate: new Date("2026-11-01") };
			const flagged = { ...stale, status: PaymentStatus.LATE, refundDue: true, autoRefund: true, refundAmount, refundedAt: null, refundRef: null };
			paymentModel.find.mockReset().mockReturnValueOnce(lean([])).mockReturnValueOnce(lean([stale])).mockReturnValue(lean([]));
			paymentModel.findById.mockReturnValue(lean(flagged));
			paymentModel.findOneAndUpdate.mockImplementation((_filter: unknown, update: { $set: Record<string, unknown> }) => lean({ ...flagged, ...update.$set }));
			await service.sweep(now);
			expect(paymentModel.findOneAndUpdate).toHaveBeenCalledWith(
				{ _id: stale._id, status: PaymentStatus.LATE, amount: 69500, refundAmount, refundDue: true, refundedAt: null, refundRef: null },
				{ $set: { amount: kept, seekFee: 0, payout: kept, refundDue: false, autoRefund: false, refundAmount: 0, ...(kept === 0 ? { status: PaymentStatus.CANCELLED } : {}) } },
				{ new: true }
			);
			const late = notifications.notify.mock.calls.filter(([n]) => n.kind === "RENT_LATE").map(([n]) => n.title);
			expect(late).toEqual(kept ? [expect.stringContaining("£175.00"), expect.any(String)] : []);
		}
	});

	describe("a stale PENDING rent with a Stripe intent", () => {
		afterEach(() => jest.restoreAllMocks());

		async function sweepWithIntent(status: string) {
			const { service, paymentModel } = setup({}, now);
			const stale = { _id: new Types.ObjectId(), tenancy: new Types.ObjectId(), tenant, landlord, amount: 69500, status: PaymentStatus.PENDING, providerRef: "pi_1", dueDate: new Date("2026-11-01") };
			paymentModel.find.mockReset().mockReturnValueOnce(lean([])).mockReturnValueOnce(lean([stale])).mockReturnValue(lean([]));
			jest.spyOn(StripeClient.prototype, "retrievePaymentIntent").mockResolvedValue({ id: "pi_1", client_secret: null, status, amount: 69500 });
			const markPaid = jest.spyOn(service as any, "markPaid").mockResolvedValue(null);
			await service.sweep(now);
			const lateMarked = paymentModel.updateOne.mock.calls.some(([, update]) => update.$set?.status === PaymentStatus.LATE);
			return { lateMarked, markPaid, stale };
		}

		it("stays PENDING while the debit is processing", async () => {
			const { lateMarked, markPaid } = await sweepWithIntent("processing");
			expect(lateMarked).toBe(false);
			expect(markPaid).not.toHaveBeenCalled();
		});

		it("goes LATE once the attempt is dead", async () => {
			expect((await sweepWithIntent("requires_payment_method")).lateMarked).toBe(true);
			expect((await sweepWithIntent("canceled")).lateMarked).toBe(true);
		});

		it("is marked PAID when the intent already succeeded", async () => {
			const { lateMarked, markPaid, stale } = await sweepWithIntent("succeeded");
			expect(lateMarked).toBe(false);
			expect(markPaid).toHaveBeenCalledWith(stale, "stripe", "pi_1");
		});
	});

	it("keeps the autopay wording out of the reminder when Stripe has no saved card", async () => {
		const dueDate = new Date("2026-11-06T00:00:00Z");
		const bodyFor = async (plan: Record<string, unknown>) => {
			const ctx = setup(undefined, dueDate);
			// paymentMethodId is select:false: only return the fields the query projects.
			ctx.planModel.findOne.mockImplementation((_f: unknown, proj: Record<string, number> = {}) =>
				lean(Object.fromEntries(Object.entries(plan).filter(([k]) => proj[k]))));
			await ctx.service.sweep(now);
			return ctx.notifications.notify.mock.calls[0][0].body;
		};
		expect(await bodyFor({ autopay: true })).toBe("Pay in Seek in a couple of taps.");
		expect(await bodyFor({ autopay: true, paymentMethodId: "pm_1" })).toBe("Autopay will take it automatically.");
	});

	it("sends no overdue reminder while an \"I've paid\" claim is open", async () => {
		const threeDaysLate = new Date("2026-11-03T00:00:00Z");
		const reminded = async (dispute?: { status: DisputeStatus }) => {
			const ctx = setup(undefined, threeDaysLate);
			const payment = { _id: new Types.ObjectId(), tenancy: new Types.ObjectId(), tenant, landlord, amount: 69500, status: PaymentStatus.LATE, dueDate: threeDaysLate, dispute };
			// Emulate Mongo on the LATE branch: $ne also matches a missing dispute.
			const matches = (query: any) => query.$or.some((b: any) => b.status === PaymentStatus.LATE && b["dispute.status"]?.$ne !== dispute?.status);
			ctx.paymentModel.find = jest.fn().mockReturnValueOnce(lean([])).mockReturnValueOnce(lean([]))
				.mockImplementationOnce((query: unknown) => lean(matches(query) ? [payment] : []));
			await ctx.service.sweep(now);
			return ctx.notifications.notify.mock.calls.some(([n]) => /overdue/.test(n.title));
		};
		expect(await reminded({ status: DisputeStatus.OPEN })).toBe(false);
		expect(await reminded({ status: DisputeStatus.REJECTED })).toBe(true);
		expect(await reminded()).toBe(true);
	});

	it("defaults to three days before", async () => {
		const { service, notifications } = setup({}, new Date("2026-11-09T00:00:00Z"));
		await service.sweep(now);
		expect(notifications.notify).toHaveBeenCalledTimes(1);
	});

	it("sends receipts under the every-payment preferences", async () => {
		const { service, notifications, paymentModel, planModel } = setup({}, now);
		const paid = { _id: new Types.ObjectId(), tenancy: new Types.ObjectId(), tenant, landlord, amount: 69500, payout: 68805, seekFee: 695, dueDate: now };
		paymentModel.findOneAndUpdate.mockReturnValue(lean(paid));
		planModel.findOne.mockReturnValue(lean({ notifyEveryPayment: false }));
		await (service as any).markPaid(paid, "SIMULATED", "sim_1");
		// The tenant turned receipts off on the plan; the landlord's goes through their pref.
		expect(notifications.notify).toHaveBeenCalledTimes(1);
		expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ user: landlord }), "landlordEveryPayment");

		notifications.notify.mockClear();
		planModel.findOne.mockReturnValue(lean({}));
		await (service as any).markPaid(paid, "SIMULATED", "sim_1");
		expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ user: tenant }), "receiptEveryPayment");
	});
});

describe("PaymentsService.markPaid receipt email", () => {
	const tenant = new Types.ObjectId();
	const landlord = new Types.ObjectId();
	const build = (notified: boolean, mailResult: "ok" | "fail" = "ok") => {
		const paid = { _id: new Types.ObjectId(), tenancy: new Types.ObjectId(), tenant, landlord, amount: 69500, payout: 68805, seekFee: 695, dueDate: new Date("2026-09-01") };
		const paymentModel = { findOneAndUpdate: jest.fn().mockReturnValue(lean(paid)) };
		const planModel = { findOne: jest.fn().mockReturnValue(lean({})) };
		const userModel = { findById: jest.fn().mockReturnValue(lean({ email: "maya@seek.local", name: "Maya" })) };
		const notifications = { notify: jest.fn().mockResolvedValueOnce(notified).mockResolvedValue(true) };
		const mail = { sendPaymentReceiptEmail: mailResult === "ok" ? jest.fn().mockResolvedValue(undefined) : jest.fn().mockRejectedValue(new Error("mailgun down")) };
		const service = new PaymentsService(
			paymentModel as any, planModel as any, {} as any, {} as any, userModel as any, {} as any, {} as any,
			notifications as any, { get: () => undefined } as any, {} as any, mail as any
		);
		return { service, paid, mail };
	};

	it("emails the tenant when the in-app receipt is allowed", async () => {
		const { service, paid, mail } = build(true);
		await (service as any).markPaid(paid, "SIMULATED", "sim_1");
		expect(mail.sendPaymentReceiptEmail).toHaveBeenCalledWith("maya@seek.local", "Maya", expect.stringContaining("£695.00"), "Your payment of £695.00 for your rent due 1 Sept went through and was sent to your landlord.", `/student/home/rent?tenancy=${paid.tenancy.toString()}`);
	});

	it("links a holding-deposit receipt to the application, not the rent tab", async () => {
		const { service, paid, mail } = build(true);
		await (service as any).markPaid(Object.assign(paid, { kind: "HOLDING_DEPOSIT" }), "SIMULATED", "sim_1");
		expect(mail.sendPaymentReceiptEmail).toHaveBeenCalledWith("maya@seek.local", "Maya", expect.any(String), expect.any(String), notificationTarget("student", NotificationTargetKind.APPLICATION).link);
	});

	it("sends nothing when the receipt pref skips the in-app receipt", async () => {
		const { service, paid, mail } = build(false);
		await (service as any).markPaid(paid, "SIMULATED", "sim_1");
		expect(mail.sendPaymentReceiptEmail).not.toHaveBeenCalled();
	});

	it("still succeeds when the email fails", async () => {
		const { service, paid, mail } = build(true, "fail");
		await expect((service as any).markPaid(paid, "SIMULATED", "sim_1")).resolves.toEqual(paid);
		expect(mail.sendPaymentReceiptEmail).toHaveBeenCalled();
	});
});

describe("PaymentsService.remindOne channels", () => {
	let nodeEnv: string | undefined = "production";

	it("emails the tenant and posts in the household thread, and survives a failing channel", async () => {
		const landlord = new Types.ObjectId();
		const tenant = new Types.ObjectId();
		const conversation = new Types.ObjectId();
		const payment = { _id: new Types.ObjectId(), tenancy: new Types.ObjectId(), tenant, landlord, amount: 69500, status: PaymentStatus.LATE, dueDate: new Date("2026-11-01"), kind: "RENT" };
		const paymentModel = { findById: jest.fn().mockReturnValue(lean(payment)), updateOne: jest.fn() };
		const userModel = { findById: jest.fn().mockReturnValue(lean({ email: "maya@seek.local", name: "Maya" })) };
		const tenancyModel = { findById: jest.fn().mockReturnValue(lean({ application: new Types.ObjectId() })) };
		const applicationModel = { findById: jest.fn().mockReturnValue(lean({ conversation })) };
		const mail = { sendRentReminderEmail: jest.fn().mockRejectedValue(new Error("mailgun down")) };
		const conversations = { sendMessage: jest.fn().mockResolvedValue(undefined) };
		const service = new PaymentsService(
			paymentModel as any, {} as any, tenancyModel as any, {} as any, userModel as any, {} as any, {} as any,
			{ notify: jest.fn().mockResolvedValue(true) } as any, { get: (key: string) => (key === "NODE_ENV" ? nodeEnv : undefined) } as any, applicationModel as any,
			mail as any, conversations as any
		);

		await expect(service.remindOne(landlord.toString(), payment._id.toString())).resolves.toEqual({ reminded: 1, skipped: 0 });
		expect(mail.sendRentReminderEmail).toHaveBeenCalledWith("maya@seek.local", "Maya", expect.stringContaining("overdue"), expect.any(String), `/student/home/rent?tenancy=${payment.tenancy.toString()}`);
		expect(conversations.sendMessage).toHaveBeenCalledWith(
			{ message: expect.stringContaining("Seek reminder for Maya") },
			conversation.toString(),
			landlord.toString(),
			{ email: false }
		);
		expect(paymentModel.updateOne).toHaveBeenCalled();

		// A hand-made tenancy has no thread: email only.
		conversations.sendMessage.mockClear();
		tenancyModel.findById.mockReturnValue(lean({ application: null }));
		await service.remindOne(landlord.toString(), payment._id.toString(), new Date(Date.now() + 2 * 86400000));
		expect(conversations.sendMessage).not.toHaveBeenCalled();
	});

	it("sends a holding-deposit reminder to the student's applications: there is no tenancy yet", async () => {
		const landlord = new Types.ObjectId();
		const payment = { _id: new Types.ObjectId(), tenancy: null, tenant: new Types.ObjectId(), landlord, amount: 25000, status: PaymentStatus.SCHEDULED, dueDate: new Date("2026-11-01"), kind: "HOLDING_DEPOSIT" };
		const paymentModel = { findById: jest.fn().mockReturnValue(lean(payment)), updateOne: jest.fn() };
		const userModel = { findById: jest.fn().mockReturnValue(lean({ email: "maya@seek.local", name: "Maya" })) };
		const mail = { sendRentReminderEmail: jest.fn().mockResolvedValue(undefined) };
		const notify = jest.fn().mockResolvedValue(true);
		const service = new PaymentsService(
			paymentModel as any, {} as any, {} as any, {} as any, userModel as any, {} as any, {} as any,
			{ notify } as any, { get: () => undefined } as any, {} as any, mail as any
		);

		await service.remindOne(landlord.toString(), payment._id.toString());
		const applications = notificationTarget("student", NotificationTargetKind.APPLICATION);
		expect(notify.mock.calls[0][0]).toMatchObject(applications);
		expect(mail.sendRentReminderEmail.mock.calls[0][4]).toBe(applications.link);
	});
});

describe("PaymentsService.accountFor", () => {
	afterEach(() => jest.restoreAllMocks());

	async function destination(landlord: Record<string, unknown>, capabilities: Record<string, string> = { card_payments: "active" }) {
		const userModel = { findById: jest.fn().mockReturnValue(lean(landlord)) };
		const service = new PaymentsService({} as any, {} as any, {} as any, {} as any, userModel as any, {} as any, {} as any, {} as any, {} as any, {} as any);
		const retrieve = jest.spyOn(StripeClient.prototype, "retrieveAccount").mockResolvedValue({ id: "acct_1", capabilities } as any);
		const result = await (service as any).accountFor(new StripeClient("sk_test"), new Types.ObjectId());
		return { result, retrieve };
	}

	it("pays a ready landlord", async () => {
		expect((await destination({ stripeAccountId: "acct_1" })).result).toBe("acct_1");
	});

	it("refuses a landlord who can receive transfers but not take card payments", async () => {
		expect((await destination({ stripeAccountId: "acct_1" }, { transfers: "active" })).result).toBeNull();
	});

	it("holds the money of a suspended or deleted landlord", async () => {
		expect((await destination({ stripeAccountId: "acct_1", suspendedAt: new Date() })).result).toBeNull();
		expect((await destination({ stripeAccountId: "acct_1", deletedAt: new Date() })).result).toBeNull();
	});
});

describe("PaymentsService ends fixed terms on their end date", () => {
	const tenancyId = new Types.ObjectId();
	const tenant = new Types.ObjectId();
	const landlord = new Types.ObjectId();

	function setup(modifiedCount: number, endDate = new Date("2026-07-01T00:00:00Z"), nation = "NORTHERN_IRELAND", noticeGivenAt: Date | null = null) {
		const finished = { _id: tenancyId, tenants: [tenant], landlord, endDate, noticeGivenAt, listing: { propertyTitle: "Flat 2", nation } };
		const tenancyModel = {
			find: jest.fn().mockReturnValueOnce({ populate: () => lean([finished]) }).mockReturnValue({ populate: () => lean([]) }),
			updateOne: jest.fn().mockResolvedValue({ modifiedCount })
		};
		const notifications = { notify: jest.fn().mockResolvedValue(true), notifyMany: jest.fn().mockResolvedValue(undefined) };
		const service = new PaymentsService(
			{ find: jest.fn().mockReturnValue(lean([])), updateOne: jest.fn() } as any,
			{ find: jest.fn().mockReturnValue(lean([])) } as any,
			tenancyModel as any,
			{ find: jest.fn().mockReturnValue(lean([])) } as any,
			{} as any,
			{} as any,
			{} as any,
			notifications as any,
			{ get: () => undefined } as any,
			{} as any
		);
		return { service, tenancyModel, notifications };
	}

	it("ends an ACTIVE fixed term whose end date is today in London and tells tenants and landlord once", async () => {
		// 23:30 UTC on 30 June is already 1 July in London.
		const now = new Date("2026-06-30T23:30:00Z");
		const { service, tenancyModel, notifications } = setup(1);
		await (service as any).endFinishedTenancies(now);
		expect(tenancyModel.find.mock.calls[0][0]).toEqual({ status: "ACTIVE", endDate: { $ne: null, $lte: new Date("2026-07-01T00:00:00Z") }, $or: [{ periodic: false }, { noticeGivenAt: { $ne: null } }] });
		expect(tenancyModel.updateOne).toHaveBeenCalledWith({ _id: tenancyId, status: "ACTIVE" }, { $set: { status: "ENDED" } });
		const sent = notifications.notifyMany.mock.calls[0][0];
		expect(sent.map((n: any) => n.user)).toEqual([tenant, landlord]);
		expect(sent.every((n: any) => n.kind === "TENANCY_ENDED" && n.dedupeKey === `tenancy-ended:${tenancyId.toString()}`)).toBe(true);
	});

	it("sends nothing when another run already ended it", async () => {
		const { service, notifications } = setup(0);
		await (service as any).endFinishedTenancies(new Date("2026-07-02T09:00:00Z"));
		expect(notifications.notifyMany).not.toHaveBeenCalled();
	});

	it("ends a term that finished long ago without notifying anyone", async () => {
		const { service, tenancyModel, notifications } = setup(1, new Date("2026-03-01T00:00:00Z"));
		await (service as any).endFinishedTenancies(new Date("2026-07-02T09:00:00Z"));
		expect(tenancyModel.updateOne).toHaveBeenCalledWith({ _id: tenancyId, status: "ACTIVE" }, { $set: { status: "ENDED" } });
		expect(notifications.notifyMany).not.toHaveBeenCalled();
	});

	it("never ends a Scottish, English or Welsh tenancy on its end date: it rolls on as periodic", async () => {
		for (const nation of ["SCOTLAND", "ENGLAND", "WALES"]) {
			const { service, tenancyModel, notifications } = setup(1, undefined, nation);
			await (service as any).endFinishedTenancies(new Date("2026-07-02T09:00:00Z"));
			expect(tenancyModel.updateOne).toHaveBeenCalledTimes(1);
			expect(tenancyModel.updateOne).toHaveBeenCalledWith({ _id: tenancyId, status: "ACTIVE" }, { $set: { periodic: true, endDate: null } });
			expect(notifications.notifyMany).not.toHaveBeenCalled();
		}
	});

	it("ends a Scottish rolling tenancy on the date its tenants gave notice for", async () => {
		const { service, tenancyModel, notifications } = setup(1, undefined, "SCOTLAND", new Date("2026-06-01T10:00:00Z"));
		await (service as any).endFinishedTenancies(new Date("2026-07-02T09:00:00Z"));
		expect(tenancyModel.updateOne).toHaveBeenCalledWith({ _id: tenancyId, status: "ACTIVE" }, { $set: { status: "ENDED" } });
		expect(notifications.notifyMany.mock.calls[0][0][0].body).toContain("notice period is over");
	});

	it("clears a housemate's pending notice once its date no longer leaves the full notice period, and keeps a live one", async () => {
		const { service, tenancyModel } = setup(1);
		const now = new Date("2026-07-02T09:00:00Z");
		const lapsed = { _id: new Types.ObjectId(), startDate: new Date("2026-01-10T00:00:00Z"), noticeEndDate: new Date("2026-07-20T00:00:00Z"), listing: { nation: "SCOTLAND" } };
		const live = { ...lapsed, _id: new Types.ObjectId(), noticeEndDate: new Date("2026-08-15T00:00:00Z") };
		tenancyModel.find.mockReset().mockReturnValue({ populate: () => lean([lapsed, live]) });
		await (service as any).clearLapsedNotices(now);
		expect(tenancyModel.find.mock.calls[0][0]).toEqual({ status: "ACTIVE", noticeGivenAt: null, noticeEndDate: { $ne: null } });
		expect(tenancyModel.updateOne).toHaveBeenCalledTimes(1);
		expect(tenancyModel.updateOne).toHaveBeenCalledWith(
			{ _id: lapsed._id, noticeGivenAt: null, noticeEndDate: lapsed.noticeEndDate },
			{ $set: { noticeEndDate: null, noticeFrom: [], noticeGivenBy: null } }
		);
	});

	it("leaves an ended-by-date fixed term out of the deposit nags", async () => {
		const { service, tenancyModel } = setup(1);
		await (service as any).sweepCompliance(new Date("2026-07-02T09:00:00Z"));
		const depositQuery = tenancyModel.find.mock.calls[0][0];
		expect(depositQuery.$nor).toEqual([{ periodic: false, endDate: { $lte: new Date("2026-07-02T00:00:00Z") } }]);
	});
});

describe("PaymentsService.markPaid on an auto-refund row", () => {
	const tenant = new Types.ObjectId();
	const landlord = new Types.ObjectId();
	const build = (extra: Record<string, unknown>) => {
		const paid = {
			_id: new Types.ObjectId(), tenancy: new Types.ObjectId(), tenant, landlord, amount: 69500, payout: 68805, seekFee: 695, dueDate: new Date("2026-09-01"),
			status: PaymentStatus.PAID, provider: "SIMULATED", providerRef: "sim_1", refundDue: true, autoRefund: true, ...extra
		};
		const paymentModel = {
			findOneAndUpdate: jest.fn().mockReturnValue(lean(paid)),
			updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
			exists: jest.fn().mockResolvedValue(null)
		};
		const planModel = { findOne: jest.fn().mockReturnValue(lean({})) };
		const userModel = { findById: jest.fn().mockReturnValue(lean({ email: "maya@seek.local", name: "Maya" })) };
		const notifications = { notify: jest.fn().mockResolvedValue(true) };
		const mail = { sendPaymentReceiptEmail: jest.fn().mockResolvedValue(undefined) };
		const service = new PaymentsService(
			paymentModel as any, planModel as any, {} as any, {} as any, userModel as any, {} as any, {} as any,
			notifications as any, { get: () => undefined } as any, {} as any, mail as any
		);
		const kinds = () => notifications.notify.mock.calls.map(([n]) => n.kind);
		return { service, paid, paymentModel, notifications, mail, kinds };
	};
	const refunded = (paymentModel: { updateOne: jest.Mock }, amount: number) =>
		expect(paymentModel.updateOne).toHaveBeenCalledWith(expect.anything(), { $set: expect.objectContaining({ refundedAmount: amount, refundedAt: expect.any(Date) }) });

	it("refunds a fully refunded rent row without a receipt or payout notice", async () => {
		const { service, paid, paymentModel, mail, kinds } = build({});
		await expect((service as any).markPaid(paid, "STRIPE", "pi_1")).resolves.toEqual(paid);
		refunded(paymentModel, 69500);
		expect(kinds()).toEqual([]);
		expect(mail.sendPaymentReceiptEmail).not.toHaveBeenCalled();
	});

	it("tells the tenant a fully refunded holding deposit is being refunded, and nothing else", async () => {
		const { service, paid, paymentModel, mail, kinds } = build({ kind: "HOLDING_DEPOSIT", application: new Types.ObjectId() });
		await (service as any).markPaid(paid, "STRIPE", "pi_1");
		refunded(paymentModel, 69500);
		expect(kinds()).toEqual(["HOLDING_DEPOSIT_REFUND"]);
		expect(mail.sendPaymentReceiptEmail).not.toHaveBeenCalled();
	});

	it("still sends the receipt and payout notice after a partial refund", async () => {
		const { service, paid, paymentModel, mail, kinds } = build({ refundAmount: 20000 });
		await (service as any).markPaid(paid, "STRIPE", "pi_1");
		refunded(paymentModel, 20000);
		expect(kinds()).toEqual(["RENT_RECEIPT", "PAYMENT_RECEIVED"]);
		expect(mail.sendPaymentReceiptEmail).toHaveBeenCalled();
	});
});

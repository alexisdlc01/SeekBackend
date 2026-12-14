import { ConflictException, ForbiddenException } from "@nestjs/common";
import { Types } from "mongoose";
import { Role } from "../auth/role.enum";
import { PaymentsService, paymentReference } from "./payments.service";
import { DisputeStatus, LateResolution, PaymentKind, PaymentProvider, PaymentStatus } from "./payment.enums";

const lean = <T>(value: T) => ({ lean: () => ({ exec: () => Promise.resolve(value) }) });
const realKey = (owner: Types.ObjectId) => `private/${owner.toString()}/123e4567-e89b-42d3-a456-426614174000.pdf`;

describe("PaymentsService late rent, bank transfer and disputes", () => {
	const tenant = new Types.ObjectId();
	const landlord = new Types.ObjectId();
	const flaggedAt = new Date("2026-11-02T10:00:00Z");

	function setup(overrides: Record<string, unknown> = {}) {
		const payment: any = {
			_id: new Types.ObjectId(),
			tenancy: new Types.ObjectId(),
			tenant,
			landlord,
			kind: PaymentKind.RENT,
			amount: 69500,
			seekFee: 1000,
			payout: 68500,
			status: PaymentStatus.LATE,
			dueDate: new Date("2026-11-01T00:00:00Z"),
			lateFlaggedAt: null,
			lateResolvedAt: null,
			lateEscalatedAt: null,
			dispute: null,
			...overrides
		};
		// Real dedupe: notify() is true only the first time a (user, dedupeKey) pair is stored.
		const stored = new Set<string>();
		const notifications = {
			notify: jest.fn(async (n: any) => {
				const key = `${n.user.toString()}|${n.dedupeKey}`;
				if (stored.has(key)) return false;
				stored.add(key);
				return true;
			}),
			notifyMany: jest.fn().mockResolvedValue(undefined)
		};
		let escalated = false;
		const paymentModel = {
			findById: jest.fn(() => lean(payment)),
			find: jest.fn((_filter?: unknown) => lean([payment])),
			findOneAndUpdate: jest.fn((_filter: unknown, update: any) => lean({ ...payment, ...update.$set })),
			// The escalation claim succeeds once, like the conditional update on lateEscalatedAt: null.
			updateOne: jest.fn(async (_filter?: unknown, _update?: unknown) => {
				const modifiedCount = escalated ? 0 : 1;
				escalated = true;
				return { modifiedCount };
			})
		};
		const userModel = {
			findById: jest.fn((id: Types.ObjectId) => lean(id.toString() === tenant.toString() ? { name: "Maya", email: "maya@example.test" } : { name: "Lee", email: "lee@example.test" })),
			find: jest.fn(() => lean([{ _id: new Types.ObjectId() }]))
		};
		const planModel = { findOne: jest.fn(() => lean({ notifyEveryPayment: true })) };
		const tenancies = { findForTenant: jest.fn().mockResolvedValue({}) };
		const mail = {
			sendRentReminderEmail: jest.fn().mockResolvedValue(undefined),
			sendReportEmail: jest.fn().mockResolvedValue(undefined),
			sendPaymentReceiptEmail: jest.fn().mockResolvedValue(undefined)
		};
		const config = { get: (key: string) => (key === "STRIPE_SECRET_KEY" ? "sk_test_x" : undefined) };
		const tenancyModel = { updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }) };
		const service = new PaymentsService(
			paymentModel as any,
			planModel as any,
			tenancyModel as any,
			{} as any,
			userModel as any,
			tenancies as any,
			{} as any,
			notifications as any,
			config as any,
			{} as any,
			mail as any
		);
		return { service, payment, paymentModel, notifications, tenancies, mail, tenancyModel };
	}

	const asLandlord = { _id: landlord, role: Role.LANDLORD_AGENCY } as any;
	const asStudent = { _id: tenant, role: Role.STUDENT } as any;
	const lateReminders = (notify: jest.Mock) => notify.mock.calls.filter(([n]) => String(n.dedupeKey).startsWith("late-flag:"));

	describe("flagLate", () => {
		const now = new Date("2026-11-06T09:00:00Z");

		it("refuses another landlord (403)", async () => {
			const { service } = setup();
			await expect(service.flagLate(new Types.ObjectId().toString(), { _id: new Types.ObjectId(), role: Role.LANDLORD_AGENCY } as any, now)).rejects.toBeInstanceOf(ForbiddenException);
		});

		it("refuses rent that isn't overdue yet (409), including rent due today", async () => {
			const { service } = setup({ dueDate: new Date("2026-11-06T00:00:00Z"), status: PaymentStatus.SCHEDULED });
			await expect(service.flagLate("a".repeat(24), asLandlord, now)).rejects.toBeInstanceOf(ConflictException);
		});

		it("refuses paid rent (409)", async () => {
			const { service, paymentModel } = setup({ status: PaymentStatus.PAID });
			await expect(service.flagLate("a".repeat(24), asLandlord, now)).rejects.toBeInstanceOf(ConflictException);
			expect(paymentModel.findOneAndUpdate).not.toHaveBeenCalled();
		});

		it("flags overdue rent, tells the tenant once with an email, and is idempotent", async () => {
			const ctx = setup();
			const state = await ctx.service.flagLate("a".repeat(24), asLandlord, now);
			expect(state.lateFlaggedAt).toEqual(now);
			expect(state.reference).toBe(paymentReference(ctx.payment._id));
			expect(ctx.paymentModel.findOneAndUpdate.mock.calls[0][0]).toEqual(expect.objectContaining({ status: { $nin: [PaymentStatus.PAID, PaymentStatus.CANCELLED] } }));
			expect(lateReminders(ctx.notifications.notify)).toHaveLength(1);
			expect(ctx.mail.sendRentReminderEmail).toHaveBeenCalledTimes(1);

			ctx.payment.lateFlaggedAt = now;
			await ctx.service.flagLate("a".repeat(24), asLandlord, now);
			expect(ctx.paymentModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
			expect(ctx.mail.sendRentReminderEmail).toHaveBeenCalledTimes(1);
		});
	});

	describe("sweepLateFlags", () => {
		it("only picks unresolved, undisputed, unpaid flagged rows", async () => {
			const { service, paymentModel } = setup({ lateFlaggedAt: flaggedAt });
			await service.sweepLateFlags(new Date("2026-11-03T09:00:00Z"));
			expect(paymentModel.find.mock.calls[0][0]).toEqual({
				lateFlaggedAt: { $ne: null },
				lateResolvedAt: null,
				status: { $in: [PaymentStatus.SCHEDULED, PaymentStatus.LATE, PaymentStatus.FAILED] },
				"dispute.status": { $ne: DisputeStatus.OPEN }
			});
		});

		it("sends one reminder per London day, push and in-app only", async () => {
			const { service, notifications, mail } = setup({ lateFlaggedAt: flaggedAt });
			await service.sweepLateFlags(new Date("2026-11-03T08:00:00Z"));
			await service.sweepLateFlags(new Date("2026-11-03T20:00:00Z"));
			expect(lateReminders(notifications.notify)).toHaveLength(2);
			const sent = await Promise.all(notifications.notify.mock.results.map(r => r.value));
			expect(sent).toEqual([true, false]);
			await service.sweepLateFlags(new Date("2026-11-04T08:00:00Z"));
			expect(await notifications.notify.mock.results[2].value).toBe(true);
			expect(mail.sendRentReminderEmail).not.toHaveBeenCalled();
		});

		it("stops reminding after 14 days", async () => {
			const { service, notifications } = setup({ lateFlaggedAt: flaggedAt, lateEscalatedAt: new Date("2026-11-09T10:00:00Z") });
			await service.sweepLateFlags(new Date("2026-11-15T09:00:00Z"));
			expect(lateReminders(notifications.notify)).toHaveLength(1);
			notifications.notify.mockClear();
			await service.sweepLateFlags(new Date("2026-11-16T09:00:00Z"));
			expect(lateReminders(notifications.notify)).toHaveLength(0);
		});

		it("escalates exactly once, from day 7", async () => {
			const { service, paymentModel, mail, notifications } = setup({ lateFlaggedAt: flaggedAt });
			await service.sweepLateFlags(new Date("2026-11-08T09:00:00Z"));
			expect(paymentModel.updateOne).not.toHaveBeenCalled();

			await service.sweepLateFlags(new Date("2026-11-09T09:00:00Z"));
			await service.sweepLateFlags(new Date("2026-11-09T10:00:00Z"));
			expect(paymentModel.updateOne).toHaveBeenCalledTimes(2);
			expect(paymentModel.updateOne.mock.calls[0][0]).toEqual(expect.objectContaining({ lateEscalatedAt: null, lateResolvedAt: null }));
			expect(mail.sendRentReminderEmail).toHaveBeenCalledTimes(1);
			expect(mail.sendReportEmail).toHaveBeenCalledTimes(1);
			expect(notifications.notifyMany).toHaveBeenCalledTimes(1);
		});
	});

	describe("dispute", () => {
		it("refuses a proof file uploaded by someone else (403)", async () => {
			const { service, paymentModel } = setup({ lateFlaggedAt: flaggedAt });
			const dto = { note: "Paid on the 2nd", proofKey: realKey(landlord) };
			await expect(service.dispute("a".repeat(24), dto, asStudent)).rejects.toBeInstanceOf(ForbiddenException);
			expect(paymentModel.findOneAndUpdate).not.toHaveBeenCalled();
		});

		it("refuses a student who isn't a tenant of the tenancy", async () => {
			const { service, tenancies } = setup();
			tenancies.findForTenant.mockRejectedValue(new ForbiddenException());
			await expect(service.dispute("a".repeat(24), { note: "Paid" }, { _id: new Types.ObjectId(), role: Role.STUDENT } as any)).rejects.toBeInstanceOf(ForbiddenException);
		});

		it("opens a dispute with the tenant's own proof and tells the landlord and Seek", async () => {
			const { service, paymentModel, notifications, mail } = setup({ lateFlaggedAt: flaggedAt });
			const state = await service.dispute("a".repeat(24), { note: " Paid on the 2nd ", proofKey: realKey(tenant) }, asStudent);
			expect(paymentModel.findOneAndUpdate.mock.calls[0][0]).toEqual(expect.objectContaining({ "dispute.status": { $ne: DisputeStatus.OPEN } }));
			expect(state.dispute).toEqual(expect.objectContaining({ status: DisputeStatus.OPEN, note: "Paid on the 2nd", proofKey: realKey(tenant) }));
			expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ user: landlord }));
			expect(mail.sendReportEmail).toHaveBeenCalledTimes(1);
		});
	});

	describe("resolveLate", () => {
		afterEach(() => jest.restoreAllMocks());

		it("RECEIVED marks the rent PAID by bank transfer with no Seek fee and no Stripe call", async () => {
			const fetchSpy = jest.spyOn(global, "fetch").mockRejectedValue(new Error("no network in tests"));
			const { service, paymentModel, payment } = setup({ lateFlaggedAt: flaggedAt, dispute: { status: DisputeStatus.OPEN } });
			const now = new Date("2026-11-06T09:00:00Z");
			const state = await service.resolveLate("a".repeat(24), LateResolution.RECEIVED, asLandlord, now);
			const [filter, update] = paymentModel.findOneAndUpdate.mock.calls[0] as any[];
			expect(filter).toEqual({ _id: payment._id, status: { $in: [PaymentStatus.SCHEDULED, PaymentStatus.LATE, PaymentStatus.FAILED] } });
			expect(update.$set).toEqual(expect.objectContaining({
				status: PaymentStatus.PAID,
				provider: PaymentProvider.BANK_TRANSFER,
				seekFee: 0,
				payout: 69500,
				lateResolvedAt: now,
				lateResolution: LateResolution.RECEIVED,
				"dispute.status": DisputeStatus.ACCEPTED
			}));
			expect(state.status).toBe(PaymentStatus.PAID);
			expect(fetchSpy).not.toHaveBeenCalled();
		});

		it("RECEIVED confirms a deposit paid by bank transfer and starts the 30-day protection clock", async () => {
			const { service, payment, tenancyModel, notifications } = setup({ kind: PaymentKind.DEPOSIT, status: PaymentStatus.SCHEDULED, seekFee: 0, payout: 69500 });
			const state = await service.resolveLate("a".repeat(24), LateResolution.RECEIVED, asLandlord);
			expect(state.status).toBe(PaymentStatus.PAID);
			expect(tenancyModel.updateOne.mock.calls[0][0]).toEqual({ _id: payment.tenancy, depositReceivedAt: null });
			const receipt = notifications.notify.mock.calls.find(([n]) => String(n.dedupeKey).startsWith("receipt:"))![0];
			expect(receipt.title).toContain("deposit paid");
		});

		it("never flags a deposit as late (409)", async () => {
			const { service } = setup({ kind: PaymentKind.DEPOSIT, status: PaymentStatus.SCHEDULED });
			await expect(service.flagLate("a".repeat(24), asLandlord, new Date("2026-11-06T09:00:00Z"))).rejects.toBeInstanceOf(ConflictException);
		});

		it("RECEIVED works on unflagged unpaid rent too", async () => {
			const { service, paymentModel } = setup({ status: PaymentStatus.SCHEDULED });
			await service.resolveLate("a".repeat(24), LateResolution.RECEIVED, asLandlord);
			const update = (paymentModel.findOneAndUpdate.mock.calls[0] as any[])[1];
			expect(update.$set).not.toHaveProperty("lateResolution");
			expect(update.$set.provider).toBe(PaymentProvider.BANK_TRANSFER);
		});

		it("refuses RECEIVED while a card payment is in flight (PENDING)", async () => {
			const { service, paymentModel } = setup({ status: PaymentStatus.PENDING });
			await expect(service.resolveLate("a".repeat(24), LateResolution.RECEIVED, asLandlord)).rejects.toBeInstanceOf(ConflictException);
			expect(paymentModel.findOneAndUpdate).not.toHaveBeenCalled();
		});

		it("refuses another landlord, but lets Seek staff resolve", async () => {
			const { service } = setup();
			await expect(service.resolveLate("a".repeat(24), LateResolution.RECEIVED, { _id: new Types.ObjectId(), role: Role.LANDLORD_AGENCY } as any)).rejects.toBeInstanceOf(ForbiddenException);
			await expect(service.resolveLate("a".repeat(24), LateResolution.RECEIVED, { _id: new Types.ObjectId(), role: Role.SUPERUSER } as any)).resolves.toEqual(expect.objectContaining({ status: PaymentStatus.PAID }));
		});

		it("DISMISSED stops the reminders, closes an open dispute and tells the tenant", async () => {
			const { service, paymentModel, notifications } = setup({ lateFlaggedAt: flaggedAt, dispute: { status: DisputeStatus.OPEN } });
			const state = await service.resolveLate("a".repeat(24), LateResolution.DISMISSED, asLandlord);
			const [filter, update] = paymentModel.findOneAndUpdate.mock.calls[0] as any[];
			expect(filter).toEqual(expect.objectContaining({ lateFlaggedAt: { $ne: null }, lateResolvedAt: null }));
			expect(update.$set).toEqual(expect.objectContaining({ lateResolution: LateResolution.DISMISSED, "dispute.status": DisputeStatus.CLOSED }));
			expect(state.lateResolution).toBe(LateResolution.DISMISSED);
			expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ user: tenant, title: "No more late-rent reminders" }));
		});
	});
});

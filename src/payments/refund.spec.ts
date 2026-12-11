import { Types } from "mongoose";
import { Logger } from "@nestjs/common";
import { PaymentKind, PaymentProvider, PaymentStatus, PayoutStatus } from "./payment.enums";
import { notifyHoldingRefund, proportionalRefund, refundPayment, studentPaymentTarget } from "./refund";
import { StripeApiError, StripeClient } from "./stripe";
import { teamNotificationKinds } from "../notifications/notifications.service";
import { TeamScope } from "../users/types/team-scope";

describe("automatic payment refunds", () => {
	const base = {
		_id: new Types.ObjectId(),
		amount: 62000,
		status: PaymentStatus.PAID,
		provider: PaymentProvider.STRIPE,
		providerRef: "pi_paid",
		refundedAt: null,
		refundedAmount: 0
	};
	let paymentModel: { updateOne: jest.Mock };

	beforeEach(() => {
		paymentModel = { updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }) };
		jest.restoreAllMocks();
	});

	it("records a simulated refund without calling Stripe", async () => {
		const stripe = jest.spyOn(StripeClient.prototype, "createRefund");
		await expect(refundPayment(paymentModel as any, { ...base, provider: PaymentProvider.SIMULATED, providerRef: "sim_paid" }, undefined))
			.resolves.toBe(true);
		expect(stripe).not.toHaveBeenCalled();
		expect(paymentModel.updateOne).toHaveBeenCalledWith(
			{ _id: base._id, refundedAt: null },
			expect.objectContaining({ $set: expect.objectContaining({ refundedAmount: 62000, refundRef: `sim_refund_${base._id}` }) })
		);
	});

	it("makes a partial Stripe refund with one stable key per payment", async () => {
		jest.spyOn(StripeClient.prototype, "retrievePaymentIntent").mockResolvedValue({ transfer_data: { destination: "acct_1" } } as never);
		const create = jest.spyOn(StripeClient.prototype, "createRefund").mockResolvedValue({ id: "re_1", status: "succeeded" });

		await expect(refundPayment(paymentModel as any, base, "sk_test", 32000)).resolves.toBe(true);

		expect(create).toHaveBeenCalledWith(
			expect.objectContaining({ payment_intent: "pi_paid", amount: 32000, reverse_transfer: true }),
			`seek-payment-refund-${base._id}`
		);
		expect(paymentModel.updateOne.mock.calls.at(-1)![1].$set).toMatchObject({ refundDue: false, refundedAmount: 32000, refundRef: "re_1" });
	});

	it("does nothing when the payment is already refunded", async () => {
		const create = jest.spyOn(StripeClient.prototype, "createRefund");
		await expect(refundPayment(paymentModel as any, { ...base, refundedAt: new Date(), refundedAmount: 62000 }, "sk_test"))
			.resolves.toBe(true);
		expect(create).not.toHaveBeenCalled();
		expect(paymentModel.updateOne).not.toHaveBeenCalled();
	});

	it("leaves an unsettled payment due until its paid webhook arrives", async () => {
		await expect(refundPayment(paymentModel as any, { ...base, status: PaymentStatus.PENDING }, "sk_test"))
			.resolves.toBe(false);
		expect(paymentModel.updateOne).not.toHaveBeenCalled();
	});

	it("keeps the refund due when Stripe rejects it", async () => {
		jest.spyOn(StripeClient.prototype, "retrievePaymentIntent").mockResolvedValue({} as never);
		jest.spyOn(StripeClient.prototype, "createRefund").mockRejectedValue(new StripeApiError("unavailable", 503));
		await expect(refundPayment(paymentModel as any, base, "sk_test")).resolves.toBe(false);
		expect(paymentModel.updateOne).not.toHaveBeenCalled();
	});

	it("stops for good when Stripe refuses a new refund (4xx), but keeps retrying on 429, 401 and 5xx", async () => {
		jest.spyOn(Logger.prototype, "error").mockImplementation();
		jest.spyOn(StripeClient.prototype, "retrievePaymentIntent").mockResolvedValue({} as never);
		const create = jest.spyOn(StripeClient.prototype, "createRefund");
		for (const status of [429, 401, 500]) {
			create.mockRejectedValueOnce(new StripeApiError("try later", status));
			await expect(refundPayment(paymentModel as any, base, "sk_test")).resolves.toBe(false);
		}
		expect(paymentModel.updateOne).not.toHaveBeenCalled();

		create.mockRejectedValueOnce(new StripeApiError("No such account", 403, "account_invalid"));
		await expect(refundPayment(paymentModel as any, base, "sk_test")).resolves.toBe(false);
		expect(paymentModel.updateOne).toHaveBeenCalledWith(
			{ _id: base._id, refundFailed: { $ne: true } },
			{ $set: { refundFailed: true, refundDue: false, refundedAt: null, refundedAmount: 0 } }
		);
	});

	it("records a charge already refunded outside Seek as refunded, not failed", async () => {
		jest.spyOn(Logger.prototype, "error").mockImplementation();
		jest.spyOn(StripeClient.prototype, "retrievePaymentIntent").mockResolvedValue({} as never);
		jest.spyOn(StripeClient.prototype, "createRefund").mockRejectedValue(new StripeApiError("Charge has already been refunded.", 400, "charge_already_refunded"));
		await expect(refundPayment(paymentModel as any, base, "sk_test", 32000)).resolves.toBe(true);
		expect(paymentModel.updateOne).toHaveBeenCalledTimes(1);
		expect(paymentModel.updateOne.mock.calls[0][1].$set).toMatchObject({ refundDue: false, refundedAmount: 32000, refundedAt: expect.any(Date) });
	});

	it("keeps a pending Stripe refund outstanding, then completes it after Stripe succeeds", async () => {
		jest.spyOn(StripeClient.prototype, "retrievePaymentIntent").mockResolvedValue({} as never);
		jest.spyOn(StripeClient.prototype, "createRefund").mockResolvedValue({ id: "re_pending", status: "pending" });
		await expect(refundPayment(paymentModel as any, base, "sk_test", 32000)).resolves.toBe(true);
		expect(paymentModel.updateOne).toHaveBeenLastCalledWith(
			{ _id: base._id, refundedAt: null },
			{ $set: { refundRef: "re_pending", refundAmount: 32000 } }
		);

		jest.spyOn(StripeClient.prototype, "retrieveRefund").mockResolvedValue({ id: "re_pending", status: "succeeded" });
		await refundPayment(paymentModel as any, { ...base, refundRef: "re_pending" }, "sk_test", 32000);
		expect(paymentModel.updateOne.mock.calls.at(-1)![1].$set).toMatchObject({ refundedAt: expect.any(Date), refundedAmount: 32000 });
	});

	it("reverses the refunded share of an already transferred held payment", async () => {
		jest.spyOn(StripeClient.prototype, "retrievePaymentIntent").mockResolvedValue({} as never);
		jest.spyOn(StripeClient.prototype, "createRefund").mockResolvedValue({ id: "re_1", status: "succeeded" });
		const reversal = jest.spyOn(StripeClient.prototype, "createTransferReversal").mockResolvedValue({ id: "trr_1" });

		await refundPayment(paymentModel as any, {
			...base, payoutStatus: PayoutStatus.TRANSFERRED, transferRef: "tr_1", seekFee: 620
		}, "sk_test", 32000);

		expect(reversal).toHaveBeenCalledWith("tr_1", { amount: 31680 }, `seek-payment-refund-reversal-${base._id}`);
		expect(paymentModel.updateOne).toHaveBeenCalledWith(
			{ _id: base._id },
			{ $set: { reversalRef: "trr_1" } }
		);
	});

	it("saves the Stripe refund before retrying a failed transfer reversal", async () => {
		jest.spyOn(StripeClient.prototype, "retrievePaymentIntent").mockResolvedValue({} as never);
		const create = jest.spyOn(StripeClient.prototype, "createRefund").mockResolvedValue({ id: "re_saved", status: "succeeded" });
		const retrieve = jest.spyOn(StripeClient.prototype, "retrieveRefund").mockResolvedValue({ id: "re_saved", status: "succeeded" });
		const reversal = jest.spyOn(StripeClient.prototype, "createTransferReversal")
			.mockRejectedValueOnce(new StripeApiError("unavailable", 503))
			.mockResolvedValueOnce({ id: "trr_1" });
		const transferred = { ...base, payoutStatus: PayoutStatus.TRANSFERRED, transferRef: "tr_1", seekFee: 620 };

		await expect(refundPayment(paymentModel as any, transferred, "sk_test", 32000)).resolves.toBe(false);
		const saved = paymentModel.updateOne.mock.calls.find(([, update]) => update.$set?.refundRef === "re_saved");
		expect(saved?.[1].$set).toMatchObject({ refundRef: "re_saved", refundAmount: 32000 });
		expect(paymentModel.updateOne.mock.invocationCallOrder[0]).toBeLessThan(reversal.mock.invocationCallOrder[0]);

		await expect(refundPayment(paymentModel as any, { ...transferred, refundRef: "re_saved" }, "sk_test", 32000)).resolves.toBe(true);
		expect(create).toHaveBeenCalledTimes(1);
		expect(retrieve).toHaveBeenCalledTimes(1);
		expect(reversal).toHaveBeenLastCalledWith("tr_1", { amount: 31680 }, `seek-payment-refund-reversal-${base._id}`);
	});

	it("refunds a direct charge on the landlord's account, Seek's fee included, without a transfer reversal", async () => {
		const calls: { url: string; account?: string; body: URLSearchParams }[] = [];
		jest.spyOn(global, "fetch").mockImplementation((async (url: string, init?: RequestInit) => {
			calls.push({ url, account: (init?.headers as Record<string, string>)["Stripe-Account"], body: new URLSearchParams(String(init?.body ?? "")) });
			return { ok: true, status: 200, json: async () => (url.includes("/payment_intents/") ? { id: "pi_paid", application_fee_amount: 620 } : { id: "re_1", status: "succeeded" }) } as Response;
		}) as never);

		await expect(refundPayment(paymentModel as any, { ...base, stripeAccountId: "acct_123" }, "sk_test", 32000)).resolves.toBe(true);
		const refund = calls.find(call => call.url.endsWith("/refunds"))!;
		expect(calls.every(call => call.account === "acct_123")).toBe(true);
		expect(refund.body.get("amount")).toBe("32000");
		expect(refund.body.get("refund_application_fee")).toBe("true");
		expect(refund.body.get("reverse_transfer")).toBeNull();
	});

	it("still reverses the transfer of a legacy destination charge on Seek's account", async () => {
		const calls: { url: string; account?: string; body: URLSearchParams }[] = [];
		jest.spyOn(global, "fetch").mockImplementation((async (url: string, init?: RequestInit) => {
			calls.push({ url, account: (init?.headers as Record<string, string>)["Stripe-Account"], body: new URLSearchParams(String(init?.body ?? "")) });
			return { ok: true, status: 200, json: async () => (url.includes("/payment_intents/") ? { id: "pi_paid", transfer_data: { destination: "acct_1" } } : { id: "re_1", status: "succeeded" }) } as Response;
		}) as never);

		await refundPayment(paymentModel as any, { ...base, stripeAccountId: null }, "sk_test");
		const refund = calls.find(call => call.url.endsWith("/refunds"))!;
		expect(calls.every(call => call.account === undefined)).toBe(true);
		expect(refund.body.get("reverse_transfer")).toBe("true");
	});

	it("keeps the proportional fee split exact to the penny", () => {
		const split = proportionalRefund(101, 50, 1);
		expect(split).toEqual({ tenantRefund: 50, landlordNet: 50, keptSeekFee: 1, transferReversal: 50 });
		expect(split.tenantRefund + split.landlordNet + split.keptSeekFee).toBe(101);
	});

	it("marks a terminal Stripe refund failed and logs it only once", async () => {
		const error = jest.spyOn(Logger.prototype, "error").mockImplementation();
		jest.spyOn(StripeClient.prototype, "retrievePaymentIntent").mockResolvedValue({} as never);
		jest.spyOn(StripeClient.prototype, "createRefund").mockResolvedValue({ id: "re_failed", status: "failed" });
		jest.spyOn(StripeClient.prototype, "retrieveRefund").mockResolvedValue({ id: "re_failed", status: "failed" });
		paymentModel.updateOne
			.mockResolvedValueOnce({ modifiedCount: 1 })
			.mockResolvedValueOnce({ modifiedCount: 1 })
			.mockResolvedValueOnce({ modifiedCount: 1 })
			.mockResolvedValueOnce({ modifiedCount: 0 });

		await refundPayment(paymentModel as any, base, "sk_test", 32000);
		await refundPayment(paymentModel as any, { ...base, refundRef: "re_failed" }, "sk_test", 32000);

		expect(paymentModel.updateOne).toHaveBeenCalledWith(
			{ _id: base._id, refundFailed: { $ne: true } },
			{ $set: { refundFailed: true, refundDue: false, refundedAt: null, refundedAmount: 0 } }
		);
		expect(error.mock.calls.filter(([message]) => String(message).includes("automatic retries stopped"))).toHaveLength(1);
	});

	it("does not falsely complete a Checkout-session reference it cannot refund, and stops retrying it", async () => {
		await expect(refundPayment(paymentModel as any, { ...base, providerRef: "cs_paid" }, "sk_test")).resolves.toBe(false);
		expect(paymentModel.updateOne).toHaveBeenCalledTimes(1);
		expect(paymentModel.updateOne).toHaveBeenCalledWith({ _id: base._id, refundFailed: { $ne: true } }, { $set: { refundFailed: true } });
	});

	it("marks a bank-transfer payment failed without calling Stripe, so the hourly sweep stops and refundDue stays for the landlord", async () => {
		const stripe = jest.spyOn(StripeClient.prototype, "createRefund");
		const bank = { ...base, provider: PaymentProvider.BANK_TRANSFER, providerRef: `bank_${base._id}` };
		await expect(refundPayment(paymentModel as any, bank, "sk_test", 32000)).resolves.toBe(false);
		expect(stripe).not.toHaveBeenCalled();
		expect(paymentModel.updateOne).toHaveBeenCalledTimes(1);
		expect(paymentModel.updateOne).toHaveBeenCalledWith({ _id: base._id, refundFailed: { $ne: true } }, { $set: { refundFailed: true } });
	});

	it("leaves a Stripe charge due (not failed) while the secret key is missing", async () => {
		await expect(refundPayment(paymentModel as any, base, undefined)).resolves.toBe(false);
		expect(paymentModel.updateOne).not.toHaveBeenCalled();
	});

	it("tells the student a holding-deposit refund started or failed, and says nothing while Stripe is unreachable", async () => {
		const deposit = { ...base, kind: PaymentKind.HOLDING_DEPOSIT, tenant: new Types.ObjectId(), landlord: new Types.ObjectId(), amount: 25000 };
		const notifications = { notify: jest.fn().mockResolvedValue(true) };
		let refundFailed = false;
		const model = {
			updateOne: jest.fn(async (_filter: unknown, update: { $set: { refundFailed?: boolean } }) => {
				if (update.$set.refundFailed) refundFailed = true;
				return { modifiedCount: 1 };
			}),
			exists: jest.fn(async () => (refundFailed ? { _id: deposit._id } : null))
		};
		const attempt = async () => notifyHoldingRefund(notifications as any, model as any, deposit, await refundPayment(model as any, deposit, "sk_test"));
		jest.spyOn(StripeClient.prototype, "retrievePaymentIntent").mockResolvedValue({} as never);
		const create = jest.spyOn(StripeClient.prototype, "createRefund").mockRejectedValue(new StripeApiError("Service unavailable", 503));
		jest.spyOn(Logger.prototype, "error").mockImplementation();

		await attempt();
		expect(notifications.notify).not.toHaveBeenCalled();

		create.mockResolvedValue({ id: "re_1", status: "pending" });
		await attempt();
		expect(notifications.notify.mock.calls.map(([n]) => [n.user, n.dedupeKey])).toEqual([[deposit.tenant, `holding-refund-started:${deposit._id}`]]);
		expect(notifications.notify.mock.calls[0][0].title).toContain("£250.00");

		notifications.notify.mockClear();
		create.mockResolvedValue({ id: "re_1", status: "failed" });
		await attempt();
		expect(notifications.notify.mock.calls.map(([n]) => [n.user, n.dedupeKey])).toEqual([
			[deposit.tenant, `holding-refund-failed:${deposit._id}`],
			[deposit.landlord, `holding-refund-failed:${deposit._id}`]
		]);
	});

	it("asks the landlord to refund overpaid rent by hand once Stripe ends the refund failed, and tells the tenant", async () => {
		const tenancy = new Types.ObjectId();
		const rent = { ...base, kind: PaymentKind.RENT, tenant: new Types.ObjectId(), landlord: new Types.ObjectId(), tenancy, refundAmount: 32000 };
		const notifications = { notify: jest.fn().mockResolvedValue(true) };
		const model = { updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }), exists: jest.fn().mockResolvedValue({ _id: rent._id }) };
		const users = { findById: jest.fn(() => ({ lean: () => ({ exec: async () => ({ name: "Alice Martin" }) }) })) };
		jest.spyOn(StripeClient.prototype, "retrievePaymentIntent").mockResolvedValue({} as never);
		jest.spyOn(StripeClient.prototype, "createRefund").mockResolvedValue({ id: "re_1", status: "failed" });
		jest.spyOn(Logger.prototype, "error").mockImplementation();

		const accepted = await refundPayment(model as any, rent, "sk_test", 32000);
		expect(accepted).toBe(false);
		await notifyHoldingRefund(notifications as any, model as any, rent, accepted, users as any);

		expect(notifications.notify.mock.calls.map(([n]) => [n.user, n.title, n.dedupeKey])).toEqual([
			[rent.landlord, "Refund £320.00 to Alice Martin by bank transfer", `rent-refund-failed:${rent._id}`],
			[rent.tenant, "Your landlord owes you £320.00 back", `rent-refund-failed:${rent._id}`]
		]);
		expect(notifications.notify.mock.calls[1][0].target).toEqual(expect.objectContaining({ id: tenancy.toString() }));
		// Owner-only money: no team scope lists the landlord's kind.
		expect(teamNotificationKinds(Object.values(TeamScope))).not.toContain(notifications.notify.mock.calls[0][0].kind);
	});

	it("sends a holding-deposit student to their applications, not the rent tab of a tenancy they don't have", async () => {
		const deposit = { ...base, kind: PaymentKind.HOLDING_DEPOSIT, tenant: new Types.ObjectId(), landlord: new Types.ObjectId() };
		const notifications = { notify: jest.fn().mockResolvedValue(true) };
		const model = { exists: jest.fn().mockResolvedValue(null) };
		await notifyHoldingRefund(notifications as any, model as any, deposit, true);
		expect(notifications.notify.mock.calls[0][0]).toMatchObject({ link: "/student/home", target: { kind: "APPLICATION", mobile: "/(app)/(tabs)/applied" } });

		const tenancy = new Types.ObjectId();
		expect(studentPaymentTarget({ kind: PaymentKind.HOLDING_DEPOSIT, tenancy }).target.kind).toBe("APPLICATION");
		expect(studentPaymentTarget({ kind: PaymentKind.RENT, tenancy }).link).toBe(`/student/home/rent?tenancy=${tenancy}`);
		expect(studentPaymentTarget({ kind: PaymentKind.RENT }).target.kind).toBe("APPLICATION");
	});
});

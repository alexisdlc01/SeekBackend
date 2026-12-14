import { createHmac } from "node:crypto";
import { BadRequestException, Logger, ServiceUnavailableException } from "@nestjs/common";
import { Types } from "mongoose";
import { PaymentsService } from "./payments.service";
import { StripeApiError, StripeClient } from "./stripe";
import { PAY_AHEAD_CONSENT_TEXT } from "./schedule";
import { PaymentKind, PaymentProvider, PaymentStatus, PayoutStatus, PlanFrequency, RENT_KIND } from "./payment.enums";

const lean = <T>(value: T) => ({ lean: () => ({ exec: () => Promise.resolve(value) }) });
/** A landlord account able to take direct charges (and legacy transfers). */
const READY = { capabilities: { card_payments: "active", transfers: "active" } };
const CARD_NOT_READY = "Your landlord hasn't finished setting up card payments on Seek yet";

describe("PaymentsService.checkout (Stripe)", () => {
	const tenant = new Types.ObjectId();
	const landlord = new Types.ObjectId();
	const payment = {
		_id: new Types.ObjectId(),
		kind: PaymentKind.RENT,
		tenancy: new Types.ObjectId(),
		tenant,
		landlord,
		amount: 69500,
		seekFee: 695,
		payout: 68805,
		status: PaymentStatus.SCHEDULED,
		dueDate: new Date("2026-12-01T00:00:00Z"),
		providerRef: null
	};
	const calls: { url: string; body: URLSearchParams; key?: string; account?: string }[] = [];
	const openOffer = { stage: "OFFERED", offerExpiresAt: new Date(Date.now() + 7 * 24 * 3_600_000) };
	let offer: Record<string, unknown> = openOffer;
	let landlordUser: Record<string, unknown> = { stripeAccountId: "acct_123" };
	let depositTenancy: Record<string, unknown> = { status: "ACTIVE" };
	let lastPaymentModel: { updateOne: jest.Mock; find?: jest.Mock; findOneAndUpdate: jest.Mock };
	const realFetch = global.fetch;

	function setup(account: { capabilities: Record<string, string> } | null, autopay: boolean, stored: Record<string, unknown> = payment) {
		calls.length = 0;
		global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
			const headers = (init?.headers as Record<string, string> | undefined) ?? {};
			calls.push({ url, body: new URLSearchParams(String(init?.body ?? "")), key: headers["Idempotency-Key"], account: headers["Stripe-Account"] });
			const body = url.includes("/accounts/")
				? account ?? { error: { message: "No such account" } }
				: url.includes("/customers")
					? { id: "cus_1" }
					: { id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1", status: "open" };
			// Stripe answers 404 "No such account" for a missing account.
			const missing = url.includes("/accounts/") && !account;
			return { ok: !missing, status: missing ? 404 : 200, json: async () => body } as Response;
		}) as never;
		const paymentModel = {
			findById: jest.fn().mockReturnValue(lean(stored)),
			findOneAndUpdate: jest.fn().mockReturnValue(lean(null)),
			updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
			exists: jest.fn().mockResolvedValue(null)
		};
		const planModel = { findOne: jest.fn().mockReturnValue(lean({ autopay })) };
		const userModel = {
			findById: jest.fn((id: Types.ObjectId) =>
				lean(id.equals(landlord) ? landlordUser : { email: "maya@example.com", name: "Maya" })
			),
			updateOne: jest.fn().mockResolvedValue({})
		};
		const tenancyModel = {
			findById: jest.fn().mockReturnValue({ populate: () => lean({ listing: { propertyTitle: "Cotham Flat" } }), ...lean(depositTenancy) })
		};
		const config = { get: (key: string) => (key === "STRIPE_SECRET_KEY" ? "sk_test_x" : undefined) };
		lastPaymentModel = paymentModel;
		return new PaymentsService(
			paymentModel as any,
			planModel as any,
			tenancyModel as any,
			{} as any,
			userModel as any,
			{ assertNoCurrentTenancy: jest.fn() } as any,
			{} as any,
			{} as any,
			config as any,
			{ findById: jest.fn().mockReturnValue(lean(offer)) } as any
		);
	}

	afterAll(() => {
		global.fetch = realFetch;
	});

	it("takes the tenancy deposit by card unless the landlord turned it off, and never saves the card for it", async () => {
		const deposit = { ...payment, kind: PaymentKind.DEPOSIT, seekFee: 0, payout: 69500 };
		await setup(READY, true, deposit).checkout(payment._id.toString(), { _id: tenant } as any, {}, "mobile");
		const session = calls.find(call => call.url.endsWith("/checkout/sessions"))!.body;
		expect(session.get("line_items[0][price_data][product_data][name]")).toBe("Deposit for Cotham Flat");
		expect(session.get("customer_creation")).toBeNull();
		expect(session.get("payment_intent_data[application_fee_amount]")).toBeNull();

		depositTenancy = { status: "ACTIVE", depositByCard: false };
		await expect(setup(READY, false, deposit).checkout(payment._id.toString(), { _id: tenant } as any, {}, "mobile")).rejects.toThrow("bank transfer");
		await expect(setup(READY, false, deposit).pay(payment._id.toString(), { _id: tenant } as any)).rejects.toThrow("bank transfer");
		depositTenancy = { status: "ENDED" };
		await expect(setup(READY, false, deposit).checkout(payment._id.toString(), { _id: tenant } as any, {}, "mobile")).rejects.toThrow("ended");
		depositTenancy = { status: "ACTIVE" };
	});

	it("refuses a holding deposit once its offer has lapsed, and closes an open offer's session with it", async () => {
		const holding = { ...payment, kind: PaymentKind.HOLDING_DEPOSIT, tenancy: undefined, application: new Types.ObjectId(), seekFee: 0, payout: 69500 };
		offer = { stage: "OFFERED", offerExpiresAt: new Date(Date.now() - 1000) };
		await expect(setup(READY, false, holding).checkout(payment._id.toString(), { _id: tenant } as any, {}, "mobile"))
			.rejects.toThrow("no longer open");
		expect(calls).toHaveLength(0);
		offer = { stage: "VIEWED", offerExpiresAt: null };
		await expect(setup(READY, false, holding).pay(payment._id.toString(), { _id: tenant } as any)).rejects.toThrow("no longer open");

		const ends = new Date(Date.now() + 2 * 3_600_000);
		offer = { stage: "OFFERED", offerExpiresAt: ends };
		await setup(READY, false, holding).checkout(payment._id.toString(), { _id: tenant } as any, {}, "mobile");
		const session = calls.find(call => call.url.endsWith("/checkout/sessions"))!.body;
		expect(Number(session.get("expires_at"))).toBe(Math.floor(ends.getTime() / 60_000) * 60);
		offer = openOffer;
	});

	it("refuses a holding deposit whose landlord has deleted their account or is suspended", async () => {
		const holding = { ...payment, kind: PaymentKind.HOLDING_DEPOSIT, tenancy: undefined, application: new Types.ObjectId(), seekFee: 0, payout: 69500 };
		for (const state of [{ deletedAt: new Date() }, { suspendedAt: new Date() }]) {
			landlordUser = { stripeAccountId: "acct_123", ...state };
			await expect(setup(READY, false, holding).checkout(payment._id.toString(), { _id: tenant } as any, {}, "mobile"))
				.rejects.toThrow("no longer on Seek");
			await expect(setup(READY, false, holding).pay(payment._id.toString(), { _id: tenant } as any)).rejects.toThrow("no longer on Seek");
		}
		expect(calls).toHaveLength(0);
		landlordUser = { stripeAccountId: "acct_123" };
	});

	it("only sends the payer back to Seek: web app, app scheme, and Expo Go or localhost outside production", async () => {
		const service = setup(READY, false);
		const pay = (successUrl: string) => service.checkout(payment._id.toString(), { _id: tenant } as any, { successUrl }, "mobile");
		await expect(pay("https://evil.example/phish")).rejects.toThrow("Return URLs must point back to Seek");
		await expect(pay("exp://192.168.1.20:8081/--/pay?checkout=success")).resolves.toMatchObject({ mode: "stripe" });
		await expect(pay("http://localhost:5173/student/home/rent")).resolves.toMatchObject({ mode: "stripe" });
		await expect(pay("seekapp://pay")).resolves.toMatchObject({ mode: "stripe" });
	});

	it("sends Expo's seekapp:///pay to Stripe as seekapp://pay, keeping the session id placeholder", async () => {
		const service = setup(READY, false);
		await service.checkout(payment._id.toString(), { _id: tenant } as any, {
			successUrl: "seekapp:///pay?checkout=success&payment=p1&session_id={CHECKOUT_SESSION_ID}",
			cancelUrl: "seekapp:///pay?checkout=cancelled&payment=p1"
		}, "mobile");
		const session = calls.filter(call => call.url.endsWith("/checkout/sessions")).pop()!.body;
		expect(session.get("success_url")).toBe("seekapp://pay?checkout=success&payment=p1&session_id={CHECKOUT_SESSION_ID}");
		expect(session.get("cancel_url")).toBe("seekapp://pay?checkout=cancelled&payment=p1");
	});

	it("replaces an open session that returns somewhere else (opened on the web, paid from the app)", async () => {
		const service = setup(READY, false, { ...payment, providerRef: "cs_web" });
		const result = await service.checkout(payment._id.toString(), { _id: tenant } as any, { successUrl: "seekapp://pay?checkout=success" }, "mobile");
		expect(calls.some(call => call.url.includes("/checkout/sessions/cs_web")) && calls.some(call => call.url.endsWith("/expire"))).toBe(true);
		expect(calls.find(call => call.url.endsWith("/checkout/sessions"))!.body.get("success_url")).toBe("seekapp://pay?checkout=success");
		expect(result).toMatchObject({ sessionId: "cs_test_1" });
	});

	it("charges directly on the landlord's account, with no Seek fee, and saves the card there for autopay", async () => {
		const service = setup(READY, true);
		const result = await service.checkout(payment._id.toString(), { _id: tenant } as any, {}, "mobile");

		expect(result).toMatchObject({ mode: "stripe", sessionId: "cs_test_1" });
		const create = calls.find(call => call.url.endsWith("/checkout/sessions"))!;
		const session = create.body;
		expect(create.account).toBe("acct_123");
		expect(session.get("mode")).toBe("payment");
		// The student pays exactly the rent; Seek takes no fee, so none is sent to Stripe.
		expect(session.get("line_items[0][price_data][unit_amount]")).toBe("69500");
		expect(session.get("payment_intent_data[application_fee_amount]")).toBeNull();
		expect([...session.keys()].some(key => key.includes("transfer_data"))).toBe(false);
		expect(session.get("customer")).toBeNull();
		expect(session.get("customer_creation")).toBe("always");
		expect(session.get("payment_intent_data[setup_future_usage]")).toBe("off_session");
		expect(session.get("metadata[paymentId]")).toBe(payment._id.toString());
		expect(session.get("success_url")).toMatch(/^seekapp:\/\/rent-plan\?checkout=success/);
		// The account is recorded before Stripe is called, and nothing is ever HELD.
		const bind = lastPaymentModel.updateOne.mock.calls.findIndex(([, update]) => update.$set?.stripeAccountId === "acct_123");
		expect(lastPaymentModel.updateOne.mock.calls[bind][1].$set).toMatchObject({ stripeAccountId: "acct_123", payoutStatus: null });
		const createOrder = (global.fetch as jest.Mock).mock.invocationCallOrder[calls.indexOf(create)];
		expect(lastPaymentModel.updateOne.mock.invocationCallOrder[bind]).toBeLessThan(createOrder);
		for (const [, update] of lastPaymentModel.updateOne.mock.calls) expect(update.$set?.payoutStatus).not.toBe(PayoutStatus.HELD);
	});

	it("refuses card payment, writing nothing, while the landlord can't take card payments", async () => {
		// No account, or a legacy recipient-only one (transfers but no card_payments).
		for (const account of [null, { capabilities: { transfers: "active" } }]) {
			const service = setup(account, false);
			await expect(service.checkout(payment._id.toString(), { _id: tenant } as any, {}, undefined)).rejects.toThrow(CARD_NOT_READY);
			await expect(service.pay(payment._id.toString(), { _id: tenant } as any)).rejects.toThrow(CARD_NOT_READY);
			await expect(service.pay(payment._id.toString(), { _id: tenant } as any)).rejects.toBeInstanceOf(BadRequestException);
			expect(calls.every(call => call.url.includes("/accounts/"))).toBe(true);
			expect(lastPaymentModel.updateOne).not.toHaveBeenCalled();
		}
	});

	it("reuses an open session only on the same account; a legacy platform session is expired on Seek's account", async () => {
		const successUrl = "seekapp://pay?checkout=success";
		const cancelUrl = "seekapp://pay?checkout=cancelled";
		const respond = (stored: Record<string, unknown>) => {
			const service = setup(READY, false, stored);
			global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
				const headers = (init?.headers as Record<string, string> | undefined) ?? {};
				calls.push({ url, body: new URLSearchParams(String(init?.body ?? "")), account: headers["Stripe-Account"] });
				const body = url.includes("/accounts/") ? READY
					: url.includes("/checkout/sessions/cs_old") ? { id: "cs_old", url: "https://checkout.stripe.com/c/pay/cs_old", status: "open", success_url: successUrl, cancel_url: cancelUrl, amount_total: 69500 }
					: { id: "cs_new", url: "https://checkout.stripe.com/c/pay/cs_new", status: "open" };
				return { ok: true, status: 200, json: async () => body } as Response;
			}) as never;
			return service.checkout(payment._id.toString(), { _id: tenant } as any, { successUrl, cancelUrl }, "mobile");
		};

		await expect(respond({ ...payment, providerRef: "cs_old", stripeAccountId: "acct_123" })).resolves.toMatchObject({ sessionId: "cs_old" });
		expect(calls.find(call => call.url.includes("/checkout/sessions/cs_old"))!.account).toBe("acct_123");
		expect(calls.some(call => call.url.endsWith("/expire"))).toBe(false);

		await expect(respond({ ...payment, providerRef: "cs_old" })).resolves.toMatchObject({ sessionId: "cs_new" });
		expect(calls.find(call => call.url.endsWith("/cs_old/expire"))!.account).toBeUndefined();
		expect(calls.find(call => call.url.endsWith("/checkout/sessions"))!.account).toBe("acct_123");
		expect(lastPaymentModel.updateOne).toHaveBeenCalledWith(expect.anything(), { $set: { stripeAccountId: "acct_123", payoutStatus: null, providerRef: null } });
	
		// The row was repriced after the session opened (early tenancy end): the old amount is never offered.
		await expect(respond({ ...payment, amount: 30000, providerRef: "cs_old", stripeAccountId: "acct_123" })).resolves.toMatchObject({ sessionId: "cs_new" });
		expect(calls.find(call => call.url.endsWith("/cs_old/expire"))!.account).toBe("acct_123");
		expect(calls.find(call => call.url.endsWith("/checkout/sessions"))!.body.get("line_items[0][price_data][unit_amount]")).toBe("30000");
	});

	it("releases held payments to a ready account, minus Seek's 1% fee, tied to the original charge", async () => {
		const service = setup(READY, false);
		const held = { ...payment, status: PaymentStatus.PAID, payoutStatus: PayoutStatus.HELD, providerRef: "pi_1" };
		lastPaymentModel.find = jest.fn().mockReturnValue(lean([held]));
		lastPaymentModel.findOneAndUpdate.mockReturnValue(lean(held));
		global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
			calls.push({ url, body: new URLSearchParams(String(init?.body ?? "")) });
			const body = url.includes("/accounts/") ? { capabilities: { transfers: "active" } } : url.includes("/payment_intents/") ? { id: "pi_1", latest_charge: "ch_1" } : { id: "tr_1" };
			return { ok: true, status: 200, json: async () => body } as Response;
		}) as never;
		calls.length = 0;
		expect(await service.releaseHeldPayouts()).toBe(1);
		const transfer = calls.find(call => call.url.endsWith("/transfers"))!.body;
		expect(transfer.get("amount")).toBe(String(69500 - Math.round(69500 * 0.01)));
		expect(transfer.get("destination")).toBe("acct_123");
		expect(transfer.get("source_transaction")).toBe("ch_1");
		expect(lastPaymentModel.updateOne).toHaveBeenCalledWith(
			{ _id: payment._id, payoutStatus: PayoutStatus.HELD },
			{ $set: { payoutStatus: PayoutStatus.TRANSFERRED, transferRef: "tr_1", payoutReleaseStartedAt: null } }
		);
	});

	it("releases only the used-rent balance of a partially refunded held payment", async () => {
		const service = setup(READY, false);
		const held = {
			...payment, status: PaymentStatus.PAID, payoutStatus: PayoutStatus.HELD,
			providerRef: "pi_1", refundedAmount: 32000, refundedAt: new Date()
		};
		lastPaymentModel.find = jest.fn().mockReturnValue(lean([held]));
		lastPaymentModel.findOneAndUpdate.mockReturnValue(lean(held));
		global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
			calls.push({ url, body: new URLSearchParams(String(init?.body ?? "")) });
			const body = url.includes("/accounts/") ? { capabilities: { transfers: "active" } } : url.includes("/payment_intents/") ? { latest_charge: "ch_1" } : { id: "tr_1" };
			return { ok: true, status: 200, json: async () => body } as Response;
		}) as never;
		calls.length = 0;

		await service.releaseHeldPayouts();

		expect(calls.find(call => call.url.endsWith("/transfers"))!.body.get("amount")).toBe("37125");
		expect(lastPaymentModel.find).toHaveBeenCalledWith(expect.not.objectContaining({ refundedAt: null }));
	});

	it("pays out nothing after a full refund of held money", async () => {
		const service = setup(READY, false);
		const held = {
			...payment, status: PaymentStatus.PAID, payoutStatus: PayoutStatus.HELD,
			providerRef: "pi_1", refundedAmount: payment.amount, refundedAt: new Date()
		};
		lastPaymentModel.find = jest.fn().mockReturnValue(lean([held]));
		lastPaymentModel.findOneAndUpdate.mockReturnValue(lean(held));
		calls.length = 0;

		expect(await service.releaseHeldPayouts()).toBe(0);
		expect(calls.some(call => call.url.endsWith("/transfers"))).toBe(false);
	});

	it("does not release a row when an atomic refund claim wins the race", async () => {
		const service = setup(READY, false);
		const held = { ...payment, status: PaymentStatus.PAID, payoutStatus: PayoutStatus.HELD, providerRef: "pi_1" };
		lastPaymentModel.find = jest.fn().mockReturnValue(lean([held]));
		lastPaymentModel.findOneAndUpdate.mockReturnValue(lean(null));
		calls.length = 0;

		expect(await service.releaseHeldPayouts()).toBe(0);
		const claim = lastPaymentModel.findOneAndUpdate.mock.calls[0][0];
		expect(claim).toMatchObject({ _id: payment._id, payoutStatus: PayoutStatus.HELD });
		expect(claim.$or).toContainEqual({ payoutReleaseStartedAt: null, refundDue: { $ne: true } });
		expect(calls.some(call => call.url.endsWith("/transfers"))).toBe(false);
	});

	it("never releases a held deposit that is owed back to the student", async () => {
		const service = setup(READY, false);
		lastPaymentModel.find = jest.fn().mockReturnValue(lean([]));
		await service.releaseHeldPayouts();
		const filter = lastPaymentModel.find.mock.calls[0][0];
		// Never a direct charge: that money is already the landlord's.
		expect(filter).toMatchObject({ payoutStatus: PayoutStatus.HELD, stripeAccountId: null });
		expect(filter.$or).toContainEqual({ payoutReleaseStartedAt: null, refundDue: { $ne: true } });
	});

	it("keeps an ambiguous payout locked so a refund cannot cross it", async () => {
		const service = setup(READY, false);
		const held = { ...payment, status: PaymentStatus.PAID, payoutStatus: PayoutStatus.HELD, providerRef: "pi_1", payoutReleaseStartedAt: new Date() };
		lastPaymentModel.find = jest.fn().mockReturnValue(lean([held]));
		lastPaymentModel.findOneAndUpdate.mockReturnValue(lean(held));
		global.fetch = jest.fn(async (url: string) => {
			if (url.includes("/accounts/")) return { ok: true, status: 200, json: async () => ({ capabilities: { transfers: "active" } }) } as Response;
			if (url.includes("/payment_intents/")) return { ok: true, status: 200, json: async () => ({ latest_charge: "ch_1" }) } as Response;
			throw new Error("timed out");
		}) as never;
		const error = jest.spyOn(Logger.prototype, "error").mockImplementation();

		expect(await service.releaseHeldPayouts()).toBe(0);
		await service.refundDuePayments();
		expect(lastPaymentModel.updateOne).not.toHaveBeenCalled();
		expect(error).toHaveBeenCalledTimes(1);
		expect(error).toHaveBeenCalledWith(expect.stringContaining(payment._id.toString()));
		error.mockRestore();
	});

	it("keeps releasing other landlords' held payments when one landlord's account check times out", async () => {
		const service = setup(READY, false);
		const other = new Types.ObjectId();
		(service as any).userModel.findById = jest.fn((id: Types.ObjectId) => lean({ stripeAccountId: id.equals(other) ? "acct_ok" : "acct_slow" }));
		const slow = { ...payment, _id: new Types.ObjectId(), status: PaymentStatus.PAID, payoutStatus: PayoutStatus.HELD, providerRef: "pi_1" };
		const ok = { ...slow, _id: new Types.ObjectId(), landlord: other };
		lastPaymentModel.find = jest.fn().mockReturnValue(lean([slow, ok]));
		lastPaymentModel.findOneAndUpdate.mockImplementation((filter: { _id: Types.ObjectId }) => lean(filter._id.equals(slow._id) ? slow : ok));
		calls.length = 0;
		global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
			if (url.endsWith("/accounts/acct_slow")) throw new Error("The operation was aborted due to timeout");
			calls.push({ url, body: new URLSearchParams(String(init?.body ?? "")) });
			const body = url.includes("/accounts/") ? { capabilities: { transfers: "active" } } : url.includes("/payment_intents/") ? { latest_charge: "ch_1" } : { id: "tr_1" };
			return { ok: true, status: 200, json: async () => body } as Response;
		}) as never;
		const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();

		expect(await service.releaseHeldPayouts()).toBe(1);
		expect(calls.find(call => call.url.endsWith("/transfers"))!.body.get("destination")).toBe("acct_ok");
		// The unchecked landlord's row is unlocked for the next run.
		expect(lastPaymentModel.updateOne).toHaveBeenCalledWith({ _id: slow._id, payoutStatus: PayoutStatus.HELD }, { $set: { payoutReleaseStartedAt: null } });
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("timeout"));
		warn.mockRestore();
	});

	it("excludes failed refunds from both held-payout release filters", async () => {
		const service = setup(READY, false);
		const held = { ...payment, status: PaymentStatus.PAID, payoutStatus: PayoutStatus.HELD, providerRef: "pi_1" };
		lastPaymentModel.find = jest.fn().mockReturnValue(lean([held]));
		lastPaymentModel.findOneAndUpdate.mockReturnValue(lean(null));

		await service.releaseHeldPayouts();

		expect(lastPaymentModel.find.mock.calls[0][0]).toMatchObject({ refundFailed: { $ne: true } });
		expect(lastPaymentModel.findOneAndUpdate.mock.calls[0][0]).toMatchObject({ refundFailed: { $ne: true } });
	});

	it("sweeps only refund rows explicitly marked for automatic handling", async () => {
		const service = setup(READY, false);
		lastPaymentModel.find = jest.fn().mockReturnValue(lean([]));
		await service.refundDuePayments();
		expect(lastPaymentModel.find).toHaveBeenCalledWith(expect.objectContaining({ refundDue: true, autoRefund: true }));
	});

	it("replaces an open session opened before autopay was switched on, so the card gets saved", async () => {
		const successUrl = "seekapp://pay?checkout=success";
		const cancelUrl = "seekapp://pay?checkout=cancelled";
		const service = setup(READY, true, { ...payment, providerRef: "cs_old", stripeAccountId: "acct_123" });
		global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
			const headers = (init?.headers as Record<string, string> | undefined) ?? {};
			calls.push({ url, body: new URLSearchParams(String(init?.body ?? "")), account: headers["Stripe-Account"] });
			const body = url.includes("/accounts/") ? READY
				: url.includes("/checkout/sessions/cs_old") ? { id: "cs_old", url: "https://checkout.stripe.com/c/pay/cs_old", status: "open", success_url: successUrl, cancel_url: cancelUrl, customer_creation: "if_required" }
				: { id: "cs_new", url: "https://checkout.stripe.com/c/pay/cs_new", status: "open" };
			return { ok: true, status: 200, json: async () => body } as Response;
		}) as never;

		await expect(service.checkout(payment._id.toString(), { _id: tenant } as any, { successUrl, cancelUrl }, "mobile")).resolves.toMatchObject({ sessionId: "cs_new" });
		expect(calls.find(call => call.url.endsWith("/cs_old/expire"))!.account).toBe("acct_123");
		const create = calls.find(call => call.url.endsWith("/checkout/sessions"))!;
		expect(create.account).toBe("acct_123");
		expect(create.body.get("customer_creation")).toBe("always");
	});

	it("keys the session on the whole request, so a changed autopay choice opens a new session", async () => {
		const sessionKey = async (autopay: boolean) => {
			await setup(READY, autopay).checkout(payment._id.toString(), { _id: tenant } as any, {}, "mobile");
			return calls.find(call => call.url.endsWith("/checkout/sessions"))!.key;
		};
		const withAutopay = await sessionKey(true);
		expect(withAutopay).toMatch(/^seek-checkout-/);
		expect(await sessionKey(true)).toBe(withAutopay);
		expect(await sessionKey(false)).not.toBe(withAutopay);
	});

	it("sends no Seek fee on a holding deposit", async () => {
		const holding = { ...payment, kind: PaymentKind.HOLDING_DEPOSIT, tenancy: undefined, application: new Types.ObjectId(), seekFee: 0, payout: 69500 };
		const service = setup(READY, false, holding);
		jest.spyOn(service as any, "describe").mockResolvedValue("Holding deposit");
		await service.checkout(payment._id.toString(), { _id: tenant } as any, {}, "mobile");
		const create = calls.find(call => call.url.endsWith("/checkout/sessions"))!;
		expect(create.account).toBe("acct_123");
		expect(create.body.get("line_items[0][price_data][unit_amount]")).toBe("69500");
		expect(create.body.get("payment_intent_data[transfer_data][destination]")).toBeNull();
		expect(create.body.get("payment_intent_data[application_fee_amount]")).toBeNull();
	});
});

describe("PaymentsService confirm, webhook and duplicate charges (Stripe)", () => {
	const secret = "whsec_test";
	const connectSecret = "whsec_connect";
	const tenant = new Types.ObjectId();
	const landlord = new Types.ObjectId();
	const tenancy = new Types.ObjectId();
	const id = new Types.ObjectId();
	const realFetch = global.fetch;
	let doc: Record<string, any>;
	let stripeCalls: { method: string; url: string; body: URLSearchParams; account?: string }[];
	let session: Record<string, any>;
	let failExpire: boolean;
	let capabilities: Record<string, string>;

	function setup(stored: Record<string, unknown> = {}) {
		doc = { _id: id, kind: PaymentKind.RENT, tenancy, tenant, landlord, amount: 69500, seekFee: 695, payout: 68805, status: PaymentStatus.SCHEDULED, dueDate: new Date("2026-12-01T00:00:00Z"), providerRef: "cs_1", ...stored };
		session = { id: "cs_1", status: "complete", payment_status: "paid", amount_total: 69500, customer: "cus_1", metadata: { paymentId: id.toString() }, payment_intent: { id: "pi_checkout", payment_method: "pm_card" } };
		stripeCalls = [];
		failExpire = false;
		capabilities = { card_payments: "active", transfers: "active" };
		global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
			const account = (init?.headers as Record<string, string> | undefined)?.["Stripe-Account"];
			stripeCalls.push({ method: init?.method ?? "GET", url, body: new URLSearchParams(String(init?.body ?? "")), account });
			if (url.includes("/expire") && failExpire) return { ok: false, status: 400, json: async () => ({ error: { message: "nope" } }) } as Response;
			const body = url.includes("/checkout/sessions/") ? session
				// A direct charge (read on the landlord's account) has no transfer_data; a legacy destination charge has.
				: url.includes("/payment_intents/") ? { id: url.split("/payment_intents/")[1], ...(account ? {} : { transfer_data: { destination: "acct_123" } }), application_fee_amount: 695 }
				: url.endsWith("/payment_intents") ? { id: "pi_autopay", status: "succeeded", client_secret: "pi_secret" }
				: url.includes("/accounts/") ? { capabilities }
				: { id: "re_1", status: "succeeded" };
			return { ok: true, status: 200, json: async () => body } as Response;
		}) as never;
		const matches = (filter: Record<string, any>) => Object.entries(filter).every(([key, value]) =>
			key === "_id" || (value && typeof value === "object" && "$ne" in value ? doc[key] !== value.$ne : doc[key] === value));
		const paymentModel = {
			findById: jest.fn(() => lean({ ...doc })),
			findOne: jest.fn(() => lean({ ...doc })),
			find: jest.fn(() => lean([{ ...doc }])),
			findOneAndUpdate: jest.fn((filter: Record<string, any>, update: { $set: Record<string, unknown> }) => {
				const hit = matches(filter);
				if (hit) Object.assign(doc, update.$set);
				return lean(hit ? { ...doc } : null);
			}),
			updateOne: jest.fn(async (filter: Record<string, any>, update: { $set: Record<string, unknown> }) => {
				const hit = matches(filter);
				if (hit) Object.assign(doc, update.$set);
				return { modifiedCount: hit ? 1 : 0 };
			})
		};
		const planModel = {
			find: jest.fn(() => lean([{ tenancy, tenant, paymentMethodId: "pm_card", stripeCustomerId: "cus_1" }])),
			findOne: jest.fn(() => lean({ notifyEveryPayment: true })),
			updateOne: jest.fn().mockResolvedValue({})
		};
		const userModel = {
			findById: jest.fn(() => lean({ name: "Maya", stripeCustomerId: "cus_1", stripeAccountId: "acct_123" })),
			updateOne: jest.fn().mockResolvedValue({})
		};
		const tenancyModel = {
			findById: jest.fn().mockReturnValue({ populate: () => lean({ listing: { propertyTitle: "Cotham Flat" } }) }),
			findOne: jest.fn(() => lean({ _id: tenancy, application: doc.application }))
		};
		const rentSchedule = { applyHoldingCredit: jest.fn().mockResolvedValue(undefined) };
		const notifications = { notify: jest.fn().mockResolvedValue(true) };
		const config = { get: (key: string) => ({ STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: secret, STRIPE_CONNECT_WEBHOOK_SECRET: connectSecret } as Record<string, string>)[key] };
		const service = new PaymentsService(paymentModel as any, planModel as any, tenancyModel as any, {} as any, userModel as any, {} as any, rentSchedule as any, notifications as any, config as any, {} as any);
		const webhook = (event: unknown, key = secret) => {
			const body = JSON.stringify(event);
			const t = Math.floor(Date.now() / 1000);
			return service.handleWebhook(Buffer.from(body), `t=${t},v1=${createHmac("sha256", key).update(`${t}.${body}`).digest("hex")}`);
		};
		const refunds = () => stripeCalls.filter(call => call.url.endsWith("/refunds"));
		return { service, webhook, refunds, notifications, planModel, paymentModel, rentSchedule };
	}

	afterAll(() => {
		global.fetch = realFetch;
	});

	it("refuses another payment's session on confirm", async () => {
		const { service } = setup();
		session.metadata = { paymentId: new Types.ObjectId().toString() };
		await expect(service.confirmCheckout(id.toString(), "cs_1", { _id: tenant } as any)).rejects.toThrow(BadRequestException);
		expect(doc.status).toBe(PaymentStatus.SCHEDULED);
	});

	it("leaves the payment unpaid and refunds the charge when Stripe's amount differs", async () => {
		const { service, webhook, refunds } = setup();
		session.amount_total = 100;
		await service.confirmCheckout(id.toString(), "cs_1", { _id: tenant } as any);
		await webhook({ type: "payment_intent.succeeded", data: { object: { id: "pi_checkout", amount: 100, metadata: { paymentId: id.toString() } } } });
		expect(doc.status).toBe(PaymentStatus.SCHEDULED);
		expect(refunds()).toHaveLength(2);
		expect(refunds().map(call => call.body.get("payment_intent"))).toEqual(["pi_checkout", "pi_checkout"]);
		expect(refunds()[0].body.get("reverse_transfer")).toBe("true");
	});

	it("marks paid once and sends one receipt when confirm and the webhook both arrive", async () => {
		const { service, webhook, refunds, notifications } = setup();
		await service.confirmCheckout(id.toString(), "cs_1", { _id: tenant } as any);
		await webhook({ type: "checkout.session.completed", data: { object: { id: "cs_1", payment_intent: "pi_checkout" } } });
		expect(doc).toMatchObject({ status: PaymentStatus.PAID, providerRef: "pi_checkout" });
		expect(notifications.notify.mock.calls.filter(([n]) => n.kind === "RENT_RECEIPT")).toHaveLength(1);
		expect(refunds()).toHaveLength(0);
	});

	it("puts a holding deposit whose webhook lands after the offer was accepted toward the tenancy's rent", async () => {
		const application = new Types.ObjectId();
		const { webhook, rentSchedule } = setup({ kind: PaymentKind.HOLDING_DEPOSIT, tenancy: undefined, application, amount: 15000 });
		session.amount_total = 15000;
		await webhook({ type: "checkout.session.completed", data: { object: { id: "cs_1", payment_intent: "pi_checkout" } } });
		await webhook({ type: "checkout.session.completed", data: { object: { id: "cs_1", payment_intent: "pi_checkout" } } });
		expect(doc.status).toBe(PaymentStatus.PAID);
		expect(rentSchedule.applyHoldingCredit).toHaveBeenCalledTimes(1);
		expect(rentSchedule.applyHoldingCredit).toHaveBeenCalledWith(expect.objectContaining({ _id: tenancy, application }), tenant);
	});

	it("rejects a webhook with a bad signature", async () => {
		const { webhook } = setup();
		await expect(webhook({ type: "checkout.session.completed", data: { object: { id: "cs_1" } } }, "whsec_other")).rejects.toThrow(BadRequestException);
		expect(doc.status).toBe(PaymentStatus.SCHEDULED);
	});

	it("saves the autopay card when only the webhook confirms (its payment_intent is a bare id)", async () => {
		const { webhook, planModel } = setup({ stripeAccountId: "acct_123" });
		await webhook({ type: "checkout.session.completed", account: "acct_123", data: { object: { id: "cs_1", payment_intent: "pi_checkout", metadata: { paymentId: id.toString() }, payment_status: "paid" } } }, connectSecret);
		expect(planModel.updateOne).toHaveBeenCalledWith(expect.objectContaining({ autopay: true }), { $set: { paymentMethodId: "pm_card", stripeCustomerId: "cus_1" } });
	});

	it("refunds a second charge on an already-paid payment, taking it back from the landlord", async () => {
		const { webhook, service, refunds } = setup({ status: PaymentStatus.PAID, providerRef: "pi_autopay" });
		await webhook({ type: "payment_intent.succeeded", data: { object: { id: "pi_checkout", amount: 69500, metadata: { paymentId: id.toString() } } } });
		await service.confirmCheckout(id.toString(), "cs_1", { _id: tenant } as any);
		expect(refunds()).toHaveLength(2);
		const refund = refunds()[0].body;
		expect(refund.get("payment_intent")).toBe("pi_checkout");
		expect(refund.get("reverse_transfer")).toBe("true");
		expect(refund.get("refund_application_fee")).toBe("true");
		expect(doc.providerRef).toBe("pi_autopay");
	});

	it("refunds a paid Seek session whose payment row was deleted, and nothing it can't attribute", async () => {
		const event = { type: "checkout.session.completed", account: "acct_123", data: { object: { id: "cs_1" } } };
		const orphan = setup({ stripeAccountId: "acct_123" });
		orphan.paymentModel.findById.mockReturnValue(lean(null) as any);
		(orphan.paymentModel as any).exists = jest.fn().mockResolvedValue(null);
		session.metadata = { paymentId: id.toString(), kind: PaymentKind.RENT, tenancyId: tenancy.toString(), tenantId: tenant.toString() };
		await orphan.webhook(event, connectSecret);
		expect(orphan.refunds().map(call => [call.body.get("payment_intent"), call.account])).toEqual([["pi_checkout", "acct_123"]]);

		// Not Seek's metadata, or another row already holds the charge: left alone.
		for (const [metadata, held] of [[{ paymentId: id.toString() }, null], [session.metadata, { _id: new Types.ObjectId() }]] as const) {
			const other = setup({ stripeAccountId: "acct_123" });
			other.paymentModel.findById.mockReturnValue(lean(null) as any);
			(other.paymentModel as any).exists = jest.fn().mockResolvedValue(held);
			session.metadata = metadata;
			await other.webhook(event, connectSecret);
			expect(other.refunds()).toHaveLength(0);
		}
	});

	it("fails the webhook on a 429/5xx duplicate-charge refund so Stripe resends it, and tells staff about a refusal", async () => {
		const { webhook, service, notifications, refunds } = setup({ status: PaymentStatus.PAID, providerRef: "pi_autopay" });
		jest.spyOn(Logger.prototype, "error").mockImplementation();
		let refused: { status: number; code?: string } | null = { status: 503 };
		const stripe = global.fetch;
		global.fetch = jest.fn(async (url: string, init?: RequestInit) => url.endsWith("/refunds") && refused
			? ({ ok: false, status: refused.status, json: async () => ({ error: { message: "refused", code: refused!.code } }) } as Response)
			: stripe(url, init)) as never;
		const staff = new Types.ObjectId();
		(service as any).userModel.find = jest.fn(() => lean([{ _id: staff }]));
		const notifyMany = jest.fn().mockResolvedValue(undefined);
		(notifications as any).notifyMany = notifyMany;
		const event = { type: "payment_intent.succeeded", data: { object: { id: "pi_checkout", amount: 69500, metadata: { paymentId: id.toString() } } } };

		await expect(webhook(event)).rejects.toThrow(StripeApiError);
		refused = { status: 429 };
		await expect(webhook(event)).rejects.toThrow(StripeApiError);
		expect(notifyMany).not.toHaveBeenCalled();

		refused = { status: 400, code: "account_invalid" };
		await expect(webhook(event)).resolves.toEqual({ received: true });
		expect(notifyMany).toHaveBeenCalledWith([expect.objectContaining({ user: staff, dedupeKey: "refund-refused:pi_checkout" })]);

		refused = null;
		await expect(webhook(event)).resolves.toEqual({ received: true });
		expect(refunds()).toHaveLength(1);
	});

	it("reopens a card refund Stripe ends failed later, and asks the landlord to refund it by hand once", async () => {
		const { webhook, notifications, paymentModel } = setup({
			kind: PaymentKind.HOLDING_DEPOSIT, tenancy: undefined, status: PaymentStatus.PAID, providerRef: "pi_checkout", stripeAccountId: "acct_123",
			refundRef: "re_1", refundedAt: new Date(), refundedAmount: 69500, refundDue: false
		});
		jest.spyOn(Logger.prototype, "error").mockImplementation();
		(paymentModel as any).exists = jest.fn(async () => (doc.refundFailed ? { _id: id } : null));
		const refundEvent = (type: string, status: string) => webhook({ type, account: "acct_123", data: { object: { id: "re_1", object: "refund", status } } }, connectSecret);

		await refundEvent("charge.refund.updated", "succeeded");
		expect(doc.refundedAt).toEqual(expect.any(Date));
		await refundEvent("charge.refund.updated", "failed");
		await refundEvent("refund.failed", "failed");

		expect(doc).toMatchObject({ refundFailed: true, refundDue: false, refundedAt: null, refundedAmount: 0 });
		expect(notifications.notify.mock.calls.map(([n]) => [n.user, n.dedupeKey])).toEqual([
			[tenant, `holding-refund-failed:${id}`],
			[landlord, `holding-refund-failed:${id}`]
		]);
	});

	it("keeps the Checkout session when a card is declined on its page", async () => {
		const { webhook, notifications } = setup();
		await webhook({ type: "payment_intent.payment_failed", data: { object: { id: "pi_checkout", amount: 69500, metadata: { paymentId: id.toString() } } } });
		expect(doc).toMatchObject({ status: PaymentStatus.SCHEDULED, providerRef: "cs_1" });
		expect(notifications.notify).not.toHaveBeenCalled();
	});

	describe("rent in flight when the tenancy ended early (refund flagged for after payment)", () => {
		// stopRentAfter left the full £695 and flagged £520 to refund once the charge settles.
		const flagged = { status: PaymentStatus.PENDING, providerRef: "pi_early", refundDue: true, autoRefund: true, refundAmount: 52000, refundedAt: null, refundRef: null };
		const failEvent = { type: "payment_intent.payment_failed", data: { object: { id: "pi_early", amount: 69500, metadata: { paymentId: id.toString() } } } };

		it("charges only the kept share when the card fails, with no refund left to send, and cancels the old intent", async () => {
			const { webhook, notifications } = setup(flagged);
			await webhook(failEvent);
			expect(doc).toMatchObject({ status: PaymentStatus.FAILED, amount: 17500, seekFee: 0, payout: 17500, refundDue: false, autoRefund: false, refundAmount: 0 });
			expect(stripeCalls.some(call => call.url.endsWith("/payment_intents/pi_early/cancel"))).toBe(true);
			expect(notifications.notify.mock.calls.map(([n]) => n.title)).toEqual([expect.stringContaining("£175.00")]);

			// A second failure event changes nothing.
			await webhook(failEvent);
			expect(doc).toMatchObject({ status: PaymentStatus.FAILED, amount: 17500 });
		});

		it("cancels the row, without a failure notice, when nothing is left to pay", async () => {
			const { webhook, notifications } = setup({ ...flagged, refundAmount: 69500 });
			await webhook(failEvent);
			expect(doc).toMatchObject({ status: PaymentStatus.CANCELLED, amount: 0, refundDue: false, refundAmount: 0 });
			expect(notifications.notify).not.toHaveBeenCalled();
		});

		it("still charges in full and keeps the refund when the charge succeeds", async () => {
			const { webhook, refunds } = setup(flagged);
			await webhook({ ...failEvent, type: "payment_intent.succeeded" });
			expect(doc).toMatchObject({ status: PaymentStatus.PAID, amount: 69500, refundAmount: 52000 });
			expect(refunds().map(call => call.body.get("amount"))).toEqual(["52000"]);
			expect(stripeCalls.some(call => call.url.endsWith("/cancel"))).toBe(false);
		});

		it("reprices an autopay declined with a 4xx the same way", async () => {
			const { service } = setup({ ...flagged, status: PaymentStatus.SCHEDULED, providerRef: null, dueDate: new Date("2026-11-01T00:00:00Z") });
			const answering = global.fetch;
			global.fetch = jest.fn(async (url: string, init?: RequestInit) => url.endsWith("/payment_intents")
				? ({ ok: false, status: 402, json: async () => ({ error: { message: "Your card was declined", code: "card_declined" } }) } as Response)
				: (answering as any)(url, init)) as never;
			await (service as any).sweepStripeAutopay(new Date("2026-11-07T00:00:00Z"));
			global.fetch = answering;
			expect(doc).toMatchObject({ status: PaymentStatus.FAILED, amount: 17500, refundDue: false, refundAmount: 0 });
		});
	});

	it("keeps post-tenancy pending rent cancelled when its Stripe intent later fails", async () => {
		const { webhook, notifications } = setup({ status: PaymentStatus.CANCELLED, providerRef: "pi_cancelled" });

		await webhook({
			type: "payment_intent.payment_failed",
			data: { object: { id: "pi_cancelled", amount: 69500, metadata: { paymentId: id.toString() } } }
		});

		expect(doc.status).toBe(PaymentStatus.CANCELLED);
		expect(notifications.notify).not.toHaveBeenCalled();
	});

	it("returns no url for a payment already paid", async () => {
		const { service } = setup({ status: PaymentStatus.PAID });
		await expect(service.checkout(id.toString(), { _id: tenant } as any, {}, "web")).resolves.toMatchObject({ url: null, status: PaymentStatus.PAID });
	});

	it("puts autopay back to SCHEDULED when Stripe doesn't answer, and charges on the next sweep", async () => {
		const { service } = setup({ dueDate: new Date("2026-11-01T00:00:00Z"), providerRef: null });
		const answering = global.fetch;
		global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
			if (url.endsWith("/payment_intents")) throw new DOMException("The operation timed out.", "TimeoutError");
			return (answering as any)(url, init);
		}) as never;
		await expect((service as any).sweepStripeAutopay(new Date("2026-11-07T00:00:00Z"))).resolves.toBeUndefined();
		expect(doc.status).toBe(PaymentStatus.SCHEDULED);

		global.fetch = answering;
		await (service as any).sweepStripeAutopay(new Date("2026-11-07T01:00:00Z"));
		expect(doc).toMatchObject({ status: PaymentStatus.PAID, providerRef: "pi_autopay" });
	});

	it("retries autopay on a Stripe 429/503 with the same idempotency key, but fails and notifies on a 402 decline", async () => {
		const { service, notifications } = setup({ dueDate: new Date("2026-11-01T00:00:00Z"), providerRef: null });
		const answering = global.fetch;
		const keys: string[] = [];
		const chargeAnswers = (status?: number) => {
			global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
				if (!url.endsWith("/payment_intents")) return (answering as any)(url, init);
				keys.push((init?.headers as Record<string, string>)["Idempotency-Key"]);
				return status ? ({ ok: false, status, json: async () => ({ error: { message: "Stripe says no", code: status === 402 ? "card_declined" : undefined } }) } as Response) : (answering as any)(url, init);
			}) as never;
		};
		for (const status of [429, 503]) {
			chargeAnswers(status);
			await (service as any).sweepStripeAutopay(new Date("2026-11-07T00:00:00Z"));
			expect(doc.status).toBe(PaymentStatus.SCHEDULED);
		}
		expect(notifications.notify).not.toHaveBeenCalled();
		chargeAnswers();
		await (service as any).sweepStripeAutopay(new Date("2026-11-07T01:00:00Z"));
		expect(doc).toMatchObject({ status: PaymentStatus.PAID, providerRef: "pi_autopay" });
		expect(keys).toEqual(Array(3).fill(`seek-autopay-${id.toString()}`));

		const declined = setup({ dueDate: new Date("2026-11-01T00:00:00Z"), providerRef: null });
		chargeAnswers(402);
		await (declined.service as any).sweepStripeAutopay(new Date("2026-11-07T00:00:00Z"));
		expect(doc.status).toBe(PaymentStatus.FAILED);
		expect(declined.notifications.notify.mock.calls.map(([n]) => n.dedupeKey)).toEqual([`autopay-failed:${id.toString()}`]);
	});

	it("closes an open Checkout session before autopay charges, and skips when it can't", async () => {
		const { service } = setup({ dueDate: new Date("2026-11-01T00:00:00Z") });
		session.status = "open";
		await (service as any).sweepStripeAutopay(new Date("2026-11-07T00:00:00Z"));
		const urls = stripeCalls.map(call => call.url);
		expect(urls.findIndex(url => url.endsWith("/cs_1/expire"))).toBeLessThan(urls.findIndex(url => url.endsWith("/payment_intents")));
		expect(doc).toMatchObject({ status: PaymentStatus.PAID, providerRef: "pi_autopay" });

		const second = setup({ dueDate: new Date("2026-11-01T00:00:00Z") });
		session.status = "open";
		failExpire = true;
		await (second.service as any).sweepStripeAutopay(new Date("2026-11-07T00:00:00Z"));
		expect(stripeCalls.some(call => call.url.endsWith("/payment_intents"))).toBe(false);
		expect(doc.status).toBe(PaymentStatus.SCHEDULED);
	});

	it("closes an open held Checkout session before POST /pay opens a PaymentIntent, and skips when it can't", async () => {
		const { service } = setup({ payoutStatus: PayoutStatus.HELD });
		session.status = "open";
		await service.pay(id.toString(), { _id: tenant } as any);
		const urls = stripeCalls.map(call => call.url);
		expect(urls.findIndex(url => url.endsWith("/cs_1/expire"))).toBeGreaterThan(-1);
		expect(urls.findIndex(url => url.endsWith("/cs_1/expire"))).toBeLessThan(urls.findIndex(url => url.endsWith("/payment_intents")));

		const second = setup({ payoutStatus: PayoutStatus.HELD });
		session.status = "open";
		failExpire = true;
		await expect(second.service.pay(id.toString(), { _id: tenant } as any)).rejects.toThrow("could not be started");
		expect(stripeCalls.some(call => call.url.endsWith("/payment_intents"))).toBe(false);
		expect(doc).toMatchObject({ providerRef: "cs_1", payoutStatus: PayoutStatus.HELD });

		const third = setup({ payoutStatus: PayoutStatus.HELD });
		await third.service.pay(id.toString(), { _id: tenant } as any);
		expect(stripeCalls.some(call => call.url.endsWith("/payment_intents"))).toBe(false);
		expect(doc).toMatchObject({ status: PaymentStatus.PAID, providerRef: "pi_checkout", payoutStatus: PayoutStatus.HELD });
	});

	it("settles a direct charge from the Connect endpoint, reading its session on the landlord's account", async () => {
		const { webhook } = setup({ stripeAccountId: "acct_123" });
		await webhook({ type: "checkout.session.completed", account: "acct_123", data: { object: { id: "cs_1", payment_intent: "pi_checkout" } } }, connectSecret);
		expect(stripeCalls.find(call => call.url.includes("/checkout/sessions/cs_1"))!.account).toBe("acct_123");
		expect(doc).toMatchObject({ status: PaymentStatus.PAID, providerRef: "pi_checkout" });

		const intent = setup({ stripeAccountId: "acct_123", providerRef: "pi_direct", status: PaymentStatus.PENDING });
		await intent.webhook({ type: "payment_intent.succeeded", account: "acct_123", data: { object: { id: "pi_direct", amount: 69500, metadata: { paymentId: id.toString() } } } }, connectSecret);
		expect(doc).toMatchObject({ status: PaymentStatus.PAID, providerRef: "pi_direct" });
	});

	it("never settles a payment from another account's event, and refunds any money taken there", async () => {
		const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();
		const forged = setup({ stripeAccountId: "acct_123", providerRef: "pi_direct", status: PaymentStatus.PENDING });
		await forged.webhook({ type: "payment_intent.payment_failed", account: "acct_evil", data: { object: { id: "pi_direct", amount: 69500, metadata: { paymentId: id.toString() } } } }, connectSecret);
		expect(forged.refunds()).toHaveLength(0);
		await forged.webhook({ type: "payment_intent.succeeded", account: "acct_evil", data: { object: { id: "pi_evil", amount: 69500, metadata: { paymentId: id.toString() } } } }, connectSecret);
		// A legacy intent on Seek's account outliving its row's move to the landlord's: refunded on Seek's account.
		await forged.webhook({ type: "payment_intent.succeeded", data: { object: { id: "pi_old", amount: 69500, metadata: { paymentId: id.toString() } } } });
		expect(doc.status).toBe(PaymentStatus.PENDING);
		expect(forged.refunds().map(call => [call.body.get("payment_intent"), call.account])).toEqual([["pi_evil", "acct_evil"], ["pi_old", undefined]]);
		expect(forged.refunds().every(call => call.body.get("reason") === "duplicate")).toBe(true);

		const legacy = setup();
		await legacy.webhook({ type: "checkout.session.completed", account: "acct_123", data: { object: { id: "cs_1" } } }, connectSecret);
		expect(doc.status).toBe(PaymentStatus.SCHEDULED);
		expect(legacy.refunds().map(call => [call.body.get("payment_intent"), call.account])).toEqual([["pi_checkout", "acct_123"]]);
		const unpaid = setup();
		session.payment_status = "unpaid";
		await unpaid.webhook({ type: "checkout.session.completed", account: "acct_123", data: { object: { id: "cs_1" } } }, connectSecret);
		expect(unpaid.refunds()).toHaveLength(0);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("ignored"));
		warn.mockRestore();
	});

	it("closes a legacy /pay intent on Seek's account before opening Checkout on the landlord's, or settles it if it already went through", async () => {
		const withIntent = (status: string) => {
			const ctx = setup({ providerRef: "pi_old", provider: PaymentProvider.STRIPE, status: PaymentStatus.PENDING });
			const answering = global.fetch;
			global.fetch = jest.fn(async (url: string, init?: RequestInit) =>
				url.endsWith("/payment_intents/pi_old")
					? ({ ok: true, status: 200, json: async () => ({ id: "pi_old", status, amount: 69500 }) } as Response)
					: (answering as any)(url, init)) as never;
			return ctx;
		};
		await withIntent("requires_action").service.checkout(id.toString(), { _id: tenant } as any, {}, "mobile");
		const urls = stripeCalls.map(call => call.url);
		expect(stripeCalls.find(call => call.url.endsWith("/pi_old/cancel"))!.account).toBeUndefined();
		expect(urls.findIndex(url => url.endsWith("/pi_old/cancel"))).toBeLessThan(urls.findIndex(url => url.endsWith("/checkout/sessions")));
		expect(doc.stripeAccountId).toBe("acct_123");

		const paid = await withIntent("succeeded").service.checkout(id.toString(), { _id: tenant } as any, {}, "mobile");
		expect(paid.status).toBe(PaymentStatus.PAID);
		expect(stripeCalls.some(call => call.url.endsWith("/checkout/sessions") || call.url.endsWith("/cancel"))).toBe(false);
		expect(doc).toMatchObject({ status: PaymentStatus.PAID, providerRef: "pi_old" });
		expect(doc.stripeAccountId).toBeUndefined();

		// Even with the landlord not ready for cards, a charge that already went through is the answer, not a 400.
		const notReady = withIntent("succeeded");
		capabilities = { transfers: "active" };
		await expect(notReady.service.checkout(id.toString(), { _id: tenant } as any, {}, "mobile")).resolves.toMatchObject({ status: PaymentStatus.PAID });

		// A succeeded intent for another amount is left to the webhook (it refunds): no settling here.
		const wrongAmount = setup({ providerRef: "pi_old", provider: PaymentProvider.STRIPE, status: PaymentStatus.PENDING, amount: 100 });
		const answering = global.fetch;
		global.fetch = jest.fn(async (url: string, init?: RequestInit) =>
			url.endsWith("/payment_intents/pi_old")
				? ({ ok: true, status: 200, json: async () => ({ id: "pi_old", status: "succeeded", amount: 69500 }) } as Response)
				: (answering as any)(url, init)) as never;
		await wrongAmount.service.checkout(id.toString(), { _id: tenant } as any, {}, "mobile");
		expect(doc.status).not.toBe(PaymentStatus.PAID);
	});

	it("never saves a card from a legacy Checkout on Seek's account for autopay", async () => {
		const { webhook, planModel } = setup();
		await webhook({ type: "checkout.session.completed", data: { object: { id: "cs_1" } } });
		expect(doc.status).toBe(PaymentStatus.PAID);
		expect(planModel.updateOne).not.toHaveBeenCalled();
	});

	it("still settles a legacy platform charge from the platform endpoint, and rejects a signature matching neither secret", async () => {
		const { webhook } = setup({ providerRef: "pi_legacy", status: PaymentStatus.PENDING });
		await expect(webhook({ type: "payment_intent.succeeded", data: { object: { id: "pi_legacy", amount: 69500 } } }, "whsec_other")).rejects.toThrow(BadRequestException);
		expect(doc.status).toBe(PaymentStatus.PENDING);
		await webhook({ type: "payment_intent.succeeded", data: { object: { id: "pi_legacy", amount: 69500, metadata: { paymentId: id.toString() } } } });
		expect(doc.status).toBe(PaymentStatus.PAID);
	});

	it("refunds a mismatched direct charge on the landlord's account, with Seek's fee and no transfer reversal", async () => {
		const { webhook, refunds } = setup({ stripeAccountId: "acct_123", providerRef: "pi_direct", status: PaymentStatus.PENDING });
		await webhook({ type: "payment_intent.succeeded", account: "acct_123", data: { object: { id: "pi_direct", amount: 100, metadata: { paymentId: id.toString() } } } }, connectSecret);
		expect(doc.status).toBe(PaymentStatus.PENDING);
		expect(refunds()).toHaveLength(1);
		expect(refunds()[0].account).toBe("acct_123");
		expect(refunds()[0].body.get("refund_application_fee")).toBe("true");
		expect(refunds()[0].body.get("reverse_transfer")).toBeNull();
	});

	it("charges autopay directly on the landlord's account with the plan's customer, and skips a landlord not ready", async () => {
		const { service } = setup({ dueDate: new Date("2026-11-01T00:00:00Z"), providerRef: null });
		await (service as any).sweepStripeAutopay(new Date("2026-11-07T00:00:00Z"));
		const create = stripeCalls.find(call => call.url.endsWith("/payment_intents"))!;
		expect(create.account).toBe("acct_123");
		expect(create.body.get("amount")).toBe("69500");
		expect(create.body.get("application_fee_amount")).toBeNull();
		expect(create.body.get("customer")).toBe("cus_1");
		expect([...create.body.keys()].some(key => key.startsWith("transfer_data"))).toBe(false);
		expect(doc).toMatchObject({ status: PaymentStatus.PAID, stripeAccountId: "acct_123", payoutStatus: null });

		const notReady = setup({ dueDate: new Date("2026-11-01T00:00:00Z"), providerRef: null });
		capabilities = { transfers: "active" };
		await (notReady.service as any).sweepStripeAutopay(new Date("2026-11-07T00:00:00Z"));
		expect(stripeCalls.some(call => call.url.endsWith("/payment_intents"))).toBe(false);
		expect(doc.status).toBe(PaymentStatus.SCHEDULED);
		expect(notReady.paymentModel.updateOne).not.toHaveBeenCalled();
		// The tenant hears autopay didn't run and the landlord is nudged, once per payment.
		expect(notReady.notifications.notify.mock.calls.map(([n]) => [n.user, n.dedupeKey])).toEqual([
			[tenant, `autopay-skipped:${id.toString()}`],
			[landlord, `autopay-skipped:${id.toString()}`]
		]);
		expect(notReady.notifications.notify.mock.calls[0][0].body).toContain("autopay didn't run");
	});

	it("defers autopay without notifying when Stripe can't answer about the account, but still tells a landlord whose account is gone", async () => {
		const accountAnswers = (status: number) => {
			const answering = global.fetch;
			global.fetch = jest.fn(async (url: string, init?: RequestInit) =>
				url.includes("/accounts/")
					? ({ ok: false, status, json: async () => ({ error: { message: "Stripe says no" } }) } as Response)
					: (answering as any)(url, init)) as never;
		};

		const limited = setup({ dueDate: new Date("2026-11-01T00:00:00Z"), providerRef: null });
		accountAnswers(429);
		await expect((limited.service as any).sweepStripeAutopay(new Date("2026-11-07T00:00:00Z"))).resolves.toBeUndefined();
		expect(stripeCalls.some(call => call.url.endsWith("/payment_intents"))).toBe(false);
		expect(doc.status).toBe(PaymentStatus.SCHEDULED);
		// The once-per-payment notice is kept for a real answer.
		expect(limited.notifications.notify).not.toHaveBeenCalled();

		const gone = setup({ dueDate: new Date("2026-11-01T00:00:00Z"), providerRef: null });
		accountAnswers(404);
		await (gone.service as any).sweepStripeAutopay(new Date("2026-11-07T00:00:00Z"));
		expect(doc.status).toBe(PaymentStatus.SCHEDULED);
		expect(gone.notifications.notify.mock.calls.map(([n]) => n.dedupeKey)).toEqual([
			`autopay-skipped:${id.toString()}`,
			`autopay-skipped:${id.toString()}`
		]);
	});

	it("answers 'try again' (503), not CARD_NOT_READY, when Stripe can't answer about the landlord's account", async () => {
		const { service } = setup({ providerRef: null });
		const answering = global.fetch;
		global.fetch = jest.fn(async (url: string, init?: RequestInit) =>
			url.includes("/accounts/")
				? ({ ok: false, status: 503, json: async () => ({}) } as Response)
				: (answering as any)(url, init)) as never;
		await expect(service.checkout(id.toString(), { _id: tenant } as any, {}, "web")).rejects.toThrow(ServiceUnavailableException);
		await expect(service.pay(id.toString(), { _id: tenant } as any)).rejects.toThrow(ServiceUnavailableException);
	});

	it("never charges a card saved on Seek's account before direct charges (no plan customer)", async () => {
		const { service, planModel } = setup({ dueDate: new Date("2026-11-01T00:00:00Z"), providerRef: null });
		planModel.find.mockReturnValue(lean([{ tenancy, tenant, paymentMethodId: "pm_platform" } as any]));
		await (service as any).sweepStripeAutopay(new Date("2026-11-07T00:00:00Z"));
		expect(stripeCalls).toHaveLength(0);
		expect(doc.status).toBe(PaymentStatus.SCHEDULED);
	});

	it("never charges off-session a pay-ahead row the monthly plan no longer covers", async () => {
		const { service, planModel } = setup({ dueDate: new Date("2026-11-01T00:00:00Z"), providerRef: null, coversMonths: 10 });
		planModel.find.mockReturnValue(lean([{ tenancy, tenant, frequency: PlanFrequency.MONTHLY, paymentMethodId: "pm_card", stripeCustomerId: "cus_1" }]));
		await (service as any).sweepStripeAutopay(new Date("2026-11-07T00:00:00Z"));
		expect(stripeCalls).toHaveLength(0);
		expect(doc.status).toBe(PaymentStatus.SCHEDULED);
	});

	it("opens POST /pay's PaymentIntent on the landlord's account and tells the client which account", async () => {
		const { service } = setup({ providerRef: null });
		const result = await service.pay(id.toString(), { _id: tenant } as any);
		const create = stripeCalls.find(call => call.url.endsWith("/payment_intents"))!;
		expect(create.account).toBe("acct_123");
		expect(create.body.get("amount")).toBe("69500");
		expect(create.body.get("application_fee_amount")).toBeNull();
		expect(create.body.get("transfer_data[destination]")).toBeNull();
		expect(result).toMatchObject({ clientSecret: "pi_secret", stripeAccountId: "acct_123" });
		expect(doc).toMatchObject({ stripeAccountId: "acct_123", providerRef: "pi_autopay", payoutStatus: null });
	});

	it("cancels a legacy open PaymentIntent on Seek's account instead of reusing it", async () => {
		const { service } = setup({ providerRef: "pi_legacy", provider: PaymentProvider.STRIPE, status: PaymentStatus.PENDING });
		const answering = global.fetch;
		global.fetch = jest.fn(async (url: string, init?: RequestInit) =>
			url.endsWith("/payment_intents/pi_legacy")
				? ({ ok: true, status: 200, json: async () => ({ id: "pi_legacy", status: "requires_payment_method", client_secret: "old" }) } as Response)
				: (answering as any)(url, init)) as never;
		const result = await service.pay(id.toString(), { _id: tenant } as any);
		expect(stripeCalls.find(call => call.url.endsWith("/pi_legacy/cancel"))!.account).toBeUndefined();
		expect(result).toMatchObject({ clientSecret: "pi_secret", stripeAccountId: "acct_123" });
	});

	it("treats a session/intent on a connected account the landlord replaced (404) as dead, but never a 429/5xx", async () => {
		// Every call on the old account answers like Stripe does for a lost account or revoked access.
		const onOldAccount = (status: number) => {
			const answering = global.fetch;
			global.fetch = jest.fn(async (url: string, init?: RequestInit) =>
				(init?.headers as Record<string, string> | undefined)?.["Stripe-Account"] === "acct_old"
					? ({ ok: false, status, json: async () => ({ error: { message: status === 404 ? "No such account: 'acct_old'" : "Stripe is down" } }) } as Response)
					: (answering as any)(url, init)) as never;
		};
		const old = { stripeAccountId: "acct_old", dueDate: new Date("2026-11-01T00:00:00Z") };

		// Checkout: a new session on the current account, the old reference dropped.
		const checkout = setup({ ...old, providerRef: "cs_gone", provider: PaymentProvider.STRIPE });
		onOldAccount(404);
		// This mock answers the new session as "re_1".
		await expect(checkout.service.checkout(id.toString(), { _id: tenant } as any, {}, "mobile")).resolves.toMatchObject({ sessionId: "re_1" });
		expect(stripeCalls.find(call => call.url.endsWith("/checkout/sessions"))!.account).toBe("acct_123");
		expect(doc).toMatchObject({ stripeAccountId: "acct_123", providerRef: "re_1" });

		// POST /pay: an intent on a lost account (404) is not reused or cancelled; a new one opens.
		const pay = setup({ ...old, providerRef: "pi_gone", provider: PaymentProvider.STRIPE, status: PaymentStatus.LATE });
		onOldAccount(404);
		await expect(pay.service.pay(id.toString(), { _id: tenant } as any)).resolves.toMatchObject({ clientSecret: "pi_secret", stripeAccountId: "acct_123" });
		expect(doc).toMatchObject({ stripeAccountId: "acct_123", providerRef: "pi_autopay" });

		// Autopay: no longer skipped for ever.
		const autopay = setup({ ...old, providerRef: "cs_gone" });
		onOldAccount(404);
		await (autopay.service as any).sweepStripeAutopay(new Date("2026-11-07T00:00:00Z"));
		expect(doc).toMatchObject({ status: PaymentStatus.PAID, stripeAccountId: "acct_123", providerRef: "pi_autopay" });

		// A PENDING row on the lost account is dead (goes LATE, payable again).
		const pending = setup({ ...old, providerRef: "pi_gone", status: PaymentStatus.PENDING });
		onOldAccount(404);
		await expect((pending.service as any).pendingAttemptDead({ ...doc })).resolves.toBe(true);

		// A rate limit or outage is never read as "gone".
		for (const status of [429, 503]) {
			const busy = setup({ ...old, providerRef: "cs_gone", provider: PaymentProvider.STRIPE });
			onOldAccount(status);
			await expect(busy.service.checkout(id.toString(), { _id: tenant } as any, {}, "mobile")).rejects.toThrow(ServiceUnavailableException);
			expect(stripeCalls.some(call => call.url.endsWith("/checkout/sessions"))).toBe(false);
			await expect((busy.service as any).pendingAttemptDead({ ...doc, status: PaymentStatus.PENDING })).resolves.toBe(false);
		}

		// 403 (access lost, the account may still exist): a Checkout page created over 24 hours ago can no longer be paid, so it is dead.
		const lapsed = setup({ ...old, providerRef: "cs_gone", provider: PaymentProvider.STRIPE, updatedAt: new Date(Date.now() - 25 * 3_600_000) });
		onOldAccount(403);
		await expect(lapsed.service.checkout(id.toString(), { _id: tenant } as any, {}, "mobile")).resolves.toMatchObject({ sessionId: "re_1" });
		expect(doc).toMatchObject({ stripeAccountId: "acct_123", providerRef: "re_1" });
		await expect((lapsed.service as any).pendingAttemptDead({ ...doc, providerRef: "cs_gone", stripeAccountId: "acct_old", status: PaymentStatus.PENDING })).resolves.toBe(true);

		// 403 on a younger page, or on an intent: it might still be paid, so the row stays blocked (no second charge opened).
		for (const stored of [
			{ providerRef: "cs_gone", updatedAt: new Date(Date.now() - 23 * 3_600_000) },
			{ providerRef: "pi_gone", updatedAt: new Date(Date.now() - 25 * 3_600_000) }
		]) {
			const blocked = setup({ ...old, ...stored, provider: PaymentProvider.STRIPE, status: PaymentStatus.LATE });
			onOldAccount(403);
			await expect(blocked.service.checkout(id.toString(), { _id: tenant } as any, {}, "mobile")).rejects.toThrow(ServiceUnavailableException);
			await expect(blocked.service.pay(id.toString(), { _id: tenant } as any)).rejects.toThrow(ServiceUnavailableException);
			expect(stripeCalls.some(call => /\/checkout\/sessions$|\/payment_intents$/.test(call.url))).toBe(false);
			await expect((blocked.service as any).pendingAttemptDead({ ...doc, status: PaymentStatus.PENDING })).resolves.toBe(false);
			expect(doc.providerRef).toBe(stored.providerRef);
		}
		const autopayBlocked = setup({ ...old, providerRef: "cs_gone", updatedAt: new Date(Date.now() - 23 * 3_600_000) });
		onOldAccount(403);
		await (autopayBlocked.service as any).sweepStripeAutopay(new Date());
		expect(doc).toMatchObject({ status: PaymentStatus.SCHEDULED, providerRef: "cs_gone" });
		expect(stripeCalls.some(call => call.url.endsWith("/payment_intents"))).toBe(false);
	});
});

describe("PaymentsService.landlordMonth", () => {
	it("shows the landlord which paid holding deposits must be refunded", async () => {
		const landlord = new Types.ObjectId();
		const listingId = new Types.ObjectId();
		const query = (value: unknown) => {
			const chain: Record<string, unknown> = { exec: () => Promise.resolve(value) };
			for (const method of ["populate", "sort", "lean", "select", "limit"]) chain[method] = () => chain;
			return chain;
		};
		const deposit = {
			_id: new Types.ObjectId(),
			kind: PaymentKind.HOLDING_DEPOSIT,
			tenancy: null,
			application: { listing: { _id: listingId, propertyTitle: "Cotham Flat" } },
			tenant: { _id: new Types.ObjectId(), name: "Maya" },
			landlord,
			amount: 15000,
			seekFee: 0,
			payout: 15000,
			status: PaymentStatus.PAID,
			dueDate: new Date(),
			paidAt: new Date(),
			refundDue: true
		};
		const paymentModel = { find: jest.fn().mockReturnValueOnce(query([deposit])).mockReturnValue(query([])) };
		const service = new PaymentsService(
			paymentModel as any,
			{ find: jest.fn().mockReturnValue(lean([])) } as any,
			{} as any,
			{} as any,
			{} as any,
			{} as any,
			{} as any,
			{} as any,
			{ get: () => undefined } as any,
			{} as any
		);

		const month = await service.landlordMonth(landlord.toString());

		expect(month.rows[0]).toMatchObject({ kind: PaymentKind.HOLDING_DEPOSIT, property: "Cotham Flat", listing: listingId.toString(), refundDue: true });
		expect(month.holdingDepositsCollected).toBe(15000);
	});

	it("does not count a refunded holding deposit as collected, nor its fee or payout", async () => {
		const landlord = new Types.ObjectId();
		const query = (value: unknown) => {
			const chain: Record<string, unknown> = { exec: () => Promise.resolve(value) };
			for (const method of ["populate", "sort", "lean", "select", "limit"]) chain[method] = () => chain;
			return chain;
		};
		const refundedAt = new Date();
		const deposit = {
			_id: new Types.ObjectId(), kind: PaymentKind.HOLDING_DEPOSIT, tenancy: null, application: { listing: { propertyTitle: "Cotham Flat" } },
			tenant: { _id: new Types.ObjectId(), name: "Maya" }, landlord, amount: 15000, seekFee: 150, payout: 14850,
			status: PaymentStatus.PAID, dueDate: new Date(), paidAt: new Date(), refundDue: false, refundedAt, refundedAmount: 15000
		};
		const paymentModel = { find: jest.fn().mockReturnValueOnce(query([deposit])).mockReturnValue(query([])) };
		const service = new PaymentsService(
			paymentModel as any, { find: jest.fn().mockReturnValue(lean([])) } as any,
			{} as any, {} as any, {} as any, {} as any, {} as any, {} as any, { get: () => undefined } as any, {} as any
		);

		const month = await service.landlordMonth(landlord.toString());

		expect(month.rows[0]).toMatchObject({ status: PaymentStatus.PAID, refundDue: false, refundedAt });
		expect(month).toMatchObject({ holdingDepositsExpected: 15000, holdingDepositsCollected: 0, seekFee: 0, payouts: 0, held: 0 });
	});

	it("leaves rent cancelled by an early tenancy end out of expected", async () => {
		const query = (value: unknown) => {
			const chain: Record<string, unknown> = { exec: () => Promise.resolve(value) };
			for (const method of ["populate", "sort", "lean", "select", "limit"]) chain[method] = () => chain;
			return chain;
		};
		const rent = (status: PaymentStatus) => ({
			_id: new Types.ObjectId(), kind: PaymentKind.RENT, tenancy: { _id: new Types.ObjectId() },
			tenant: { _id: new Types.ObjectId(), name: "Maya" }, amount: 62000, seekFee: 620, payout: 61380, status, dueDate: new Date()
		});
		const paymentModel = { find: jest.fn().mockReturnValueOnce(query([rent(PaymentStatus.PAID), rent(PaymentStatus.CANCELLED)])).mockReturnValue(query([])) };
		const service = new PaymentsService(
			paymentModel as any, { find: jest.fn().mockReturnValue(lean([])) } as any,
			{} as any, {} as any, {} as any, {} as any, {} as any, {} as any, { get: () => undefined } as any, {} as any
		);

		const month = await service.landlordMonth(new Types.ObjectId().toString());

		expect(month.expected).toBe(62000);
		expect(month.collected).toBe(62000);
	});

	it("shows refund due only on paid money, and how much a partial refund returned", async () => {
		const query = (value: unknown) => {
			const chain: Record<string, unknown> = { exec: () => Promise.resolve(value) };
			for (const method of ["populate", "sort", "lean", "select", "limit"]) chain[method] = () => chain;
			return chain;
		};
		const rent = (extra: Record<string, unknown>) => ({
			_id: new Types.ObjectId(), kind: PaymentKind.RENT, tenancy: { _id: new Types.ObjectId() },
			tenant: { _id: new Types.ObjectId(), name: "Maya" }, amount: 62000, seekFee: 620, payout: 61380, dueDate: new Date(), ...extra
		});
		// An early end flags a cancelled row so a late payment still auto-refunds: nothing was paid, nothing is owed back.
		const cancelled = rent({ status: PaymentStatus.CANCELLED, refundDue: true, autoRefund: true });
		const owed = rent({ status: PaymentStatus.PAID, refundDue: true });
		const partial = rent({ status: PaymentStatus.PAID, refundDue: false, refundedAt: new Date(), refundedAmount: 20000 });
		const paymentModel = { find: jest.fn().mockReturnValueOnce(query([cancelled, owed, partial])).mockReturnValue(query([])) };
		const service = new PaymentsService(
			paymentModel as any, { find: jest.fn().mockReturnValue(lean([])) } as any,
			{} as any, {} as any, {} as any, {} as any, {} as any, {} as any, { get: () => undefined } as any, {} as any
		);

		const { rows } = await service.landlordMonth(new Types.ObjectId().toString());

		expect(rows.map(row => [row.refundDue, row.refundedAmount])).toEqual([[false, 0], [true, 0], [false, 20000]]);
	});

	it("leaves bank-transfer rent out of payouts and the next payout date, and flags a failed rent refund for the landlord", async () => {
		const query = (value: unknown) => {
			const chain: Record<string, unknown> = { exec: () => Promise.resolve(value) };
			for (const method of ["populate", "sort", "lean", "select", "limit"]) chain[method] = () => chain;
			return chain;
		};
		const rent = (extra: Record<string, unknown>) => ({
			_id: new Types.ObjectId(), kind: PaymentKind.RENT, tenancy: { _id: new Types.ObjectId() }, tenant: { _id: new Types.ObjectId(), name: "Maya" },
			amount: 62000, seekFee: 0, payout: 62000, status: PaymentStatus.PAID, dueDate: new Date(), paidAt: new Date(), ...extra
		});
		const card = rent({ provider: PaymentProvider.STRIPE, providerRef: "pi_1", refundFailed: true, refundDue: false, refundAmount: 32000 });
		const bank = rent({ provider: PaymentProvider.BANK_TRANSFER, providerRef: "bank_1" });
		const paymentModel = { find: jest.fn().mockReturnValueOnce(query([card, bank])).mockReturnValue(query([])) };
		const service = new PaymentsService(
			paymentModel as any, { find: jest.fn().mockReturnValue(lean([])) } as any,
			{} as any, {} as any, {} as any, {} as any, {} as any, {} as any, { get: () => undefined } as any, {} as any
		);

		const month = await service.landlordMonth(new Types.ObjectId().toString());

		expect(month.collected).toBe(124000);
		expect(month.payouts).toBe(62000);
		expect(paymentModel.find).toHaveBeenCalledWith(expect.objectContaining({ paidAt: expect.anything(), provider: { $ne: PaymentProvider.BANK_TRANSFER } }));
		expect(month.rows.map(row => [row.refundFailed, row.refundAmount])).toEqual([[true, 32000], [false, 0]]);
	});

	it("this month also lists older late rent, counted as late only, like the overview", async () => {
		const query = (value: unknown) => {
			const chain: Record<string, unknown> = { exec: () => Promise.resolve(value) };
			for (const method of ["populate", "sort", "lean", "select", "limit"]) chain[method] = () => chain;
			return chain;
		};
		const rent = (status: PaymentStatus, dueDate: Date) => ({
			_id: new Types.ObjectId(), kind: PaymentKind.RENT, tenancy: { _id: new Types.ObjectId() },
			tenant: { _id: new Types.ObjectId(), name: "Maya" }, amount: 62000, seekFee: 620, payout: 61380, status, dueDate
		});
		const landlord = new Types.ObjectId();
		const make = () => {
			const paymentModel = { find: jest.fn().mockReturnValueOnce(query([rent(PaymentStatus.SCHEDULED, new Date())])).mockReturnValueOnce(query([rent(PaymentStatus.LATE, new Date("2020-01-01"))])).mockReturnValue(query([])) };
			const service = new PaymentsService(
				paymentModel as any, { find: jest.fn().mockReturnValue(lean([])) } as any,
				{} as any, {} as any, {} as any, {} as any, {} as any, {} as any, { get: () => undefined } as any, {} as any
			);
			return { service, paymentModel };
		};

		const current = make();
		const month = await current.service.landlordMonth(landlord.toString());
		expect(current.paymentModel.find.mock.calls[1][0]).toMatchObject({ landlord, status: PaymentStatus.LATE, kind: RENT_KIND });
		expect(month.rows).toHaveLength(2);
		expect(month).toMatchObject({ expected: 62000, collected: 0, late: 1, lateAmount: 62000 });

		const past = make();
		const earlier = await past.service.landlordMonth(landlord.toString(), "2020-02");
		expect(earlier.rows).toHaveLength(1);
		expect(earlier.late).toBe(0);
	});

	it("shows each row's fee and payout as kept: pro rata after a refund, 0 when cancelled, today's rate (none) while unpaid", async () => {
		const query = (value: unknown) => {
			const chain: Record<string, unknown> = { exec: () => Promise.resolve(value) };
			for (const method of ["populate", "sort", "lean", "select", "limit"]) chain[method] = () => chain;
			return chain;
		};
		const rent = (extra: Record<string, unknown>) => ({
			_id: new Types.ObjectId(), kind: PaymentKind.RENT, tenancy: { _id: new Types.ObjectId() },
			tenant: { _id: new Types.ObjectId(), name: "Maya" }, amount: 62000, seekFee: 620, payout: 61380, dueDate: new Date(), ...extra
		});
		const rows = [
			rent({ status: PaymentStatus.PAID }),
			rent({ status: PaymentStatus.PAID, refundedAt: new Date(), refundedAmount: 31000 }),
			rent({ status: PaymentStatus.PAID, refundedAt: new Date(), refundedAmount: 62000 }),
			rent({ status: PaymentStatus.CANCELLED }),
			rent({ status: PaymentStatus.SCHEDULED }),
			rent({ status: PaymentStatus.LATE })
		];
		const paymentModel = { find: jest.fn().mockReturnValueOnce(query(rows)).mockReturnValue(query([])) };
		const service = new PaymentsService(
			paymentModel as any, { find: jest.fn().mockReturnValue(lean([])) } as any,
			{} as any, {} as any, {} as any, {} as any, {} as any, {} as any, { get: () => undefined } as any, {} as any
		);

		const month = await service.landlordMonth(new Types.ObjectId().toString());

		expect(month.rows.map(row => [row.fee, row.payout])).toEqual([[620, 61380], [310, 30690], [0, 0], [0, 0], [0, 62000], [0, 62000]]);
		// The rows add up to the month totals.
		expect(month.seekFee).toBe(930);
		expect(month.payouts).toBe(92070);
	});

	describe("Stripe payout state", () => {
		afterEach(() => jest.restoreAllMocks());
		const landlord = new Types.ObjectId();
		const make = (extra: Record<string, unknown> = {}) => {
			const query = (value: unknown) => {
				const chain: Record<string, unknown> = { exec: () => Promise.resolve(value) };
				for (const method of ["populate", "sort", "lean", "select", "limit"]) chain[method] = () => chain;
				return chain;
			};
			const paid = {
				_id: new Types.ObjectId(), kind: PaymentKind.RENT, tenancy: { _id: new Types.ObjectId() }, tenant: { _id: new Types.ObjectId(), name: "Maya" },
				amount: 62000, seekFee: 620, payout: 61380, status: PaymentStatus.PAID, dueDate: new Date(), paidAt: new Date(), ...extra
			};
			const paymentModel = { find: jest.fn().mockReturnValueOnce(query([paid])).mockReturnValue(query([])) };
			const userModel = { findById: jest.fn().mockReturnValue(lean({ stripeAccountId: "acct_1" })) };
			const config = { get: (key: string) => (key === "STRIPE_SECRET_KEY" ? "sk_test_x" : undefined) };
			return new PaymentsService(
				paymentModel as any, { find: jest.fn().mockReturnValue(lean([])) } as any,
				{} as any, {} as any, userModel as any, {} as any, {} as any, {} as any, config as any, {} as any
			);
		};

		it("flags paused payouts (card payments on, payouts off) and promises no payout date", async () => {
			jest.spyOn(StripeClient.prototype, "retrieveAccount").mockResolvedValue({ id: "acct_1", capabilities: { card_payments: "active" }, payouts_enabled: false } as any);

			const month = await make().landlordMonth(landlord.toString());

			expect(month).toMatchObject({ payoutsOnHold: false, payoutsPaused: true, nextPayoutDate: null });
			expect(month.rows[0].nextPayout).toBeNull();
		});

		it("promises no Stripe payout for rent paid by bank transfer", async () => {
			jest.spyOn(StripeClient.prototype, "retrieveAccount").mockResolvedValue({ id: "acct_1", capabilities: { card_payments: "active" }, payouts_enabled: true } as any);
			const rowPayout = async (extra: Record<string, unknown>) => {
				const service = make(extra);
				jest.spyOn(service as any, "nextPayoutDate").mockResolvedValue(null);
				return (await service.landlordMonth(landlord.toString())).rows[0].nextPayout;
			};

			expect(await rowPayout({})).not.toBeNull();
			expect(await rowPayout({ provider: PaymentProvider.BANK_TRANSFER })).toBeNull();
		});

		it("reports an account that can't take card payments as on hold, not paused", async () => {
			jest.spyOn(StripeClient.prototype, "retrieveAccount").mockResolvedValue({ id: "acct_1", capabilities: { card_payments: "pending" }, payouts_enabled: false } as any);

			await expect(make().landlordMonth(landlord.toString())).resolves.toMatchObject({ payoutsOnHold: true, payoutsPaused: false, nextPayoutDate: null });
		});

		it("shows neither banner when Stripe can't be asked (rate limit), and the page still loads", async () => {
			jest.spyOn(StripeClient.prototype, "retrieveAccount").mockRejectedValue(new StripeApiError("Too many requests", 429));
			jest.spyOn(Logger.prototype, "warn").mockImplementation();
			const service = make();
			jest.spyOn(service as any, "nextPayoutDate").mockResolvedValue(null);

			await expect(service.landlordMonth(landlord.toString())).resolves.toMatchObject({ payoutsOnHold: false, payoutsPaused: false });
		});
	});
});

describe("PaymentsService.connectOnboard (Stripe Accounts v2)", () => {
	const landlord = new Types.ObjectId();
	const realFetch = global.fetch;
	afterAll(() => {
		global.fetch = realFetch;
	});

	function setup(respond: (url: string) => { ok: boolean; status: number; body: unknown }) {
		const calls: { url: string; init: RequestInit }[] = [];
		global.fetch = jest.fn(async (url: string, init: RequestInit) => {
			calls.push({ url, init });
			const { ok, status, body } = respond(url);
			return { ok, status, json: async () => body } as Response;
		}) as never;
		const userModel = {
			findById: jest.fn().mockReturnValue(lean({ email: "landlord@example.com" })),
			updateOne: jest.fn().mockReturnValue({ exec: () => Promise.resolve({}) })
		};
		const config = { get: (key: string) => (key === "STRIPE_SECRET_KEY" ? "sk_test_x" : undefined) };
		const service = new PaymentsService(
			{} as any, {} as any, {} as any, {} as any, userModel as any, {} as any, {} as any, {} as any, config as any, {} as any
		);
		return { service, calls, userModel };
	}

	it("creates a v2 recipient account (JSON, v2 version, idempotent) and returns its onboarding link", async () => {
		const { service, calls, userModel } = setup((url) => ({
			ok: true,
			status: 200,
			body: url.endsWith("/v2/core/accounts") ? { id: "acct_v2" } : { url: "https://connect.stripe.com/setup/e/acct_v2/x" }
		}));

		const result = await service.connectOnboard({ _id: landlord } as any);

		expect(result).toEqual({ mode: "stripe", accountId: "acct_v2", url: "https://connect.stripe.com/setup/e/acct_v2/x" });
		const [create, link] = calls;
		expect(create.url).toBe("https://api.stripe.com/v2/core/accounts");
		const headers = create.init.headers as Record<string, string>;
		expect(headers["Stripe-Version"]).toMatch(/^20\d\d-\d\d-\d\d\.\w+$/);
		expect(headers["Content-Type"]).toBe("application/json");
		expect(headers["Idempotency-Key"]).toBe(`seek-connect-full-${landlord.toString()}`);
		expect(JSON.parse(String(create.init.body))).toMatchObject({
			contact_email: "landlord@example.com",
			dashboard: "full",
			identity: { country: "gb" },
			configuration: {
				merchant: { capabilities: { card_payments: { requested: true } } },
				recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } }
			},
			defaults: { responsibilities: { fees_collector: "stripe", losses_collector: "stripe" } }
		});
		expect(link.url).toBe("https://api.stripe.com/v2/core/account_links");
		const linkBody = JSON.parse(String(link.init.body));
		expect(linkBody).toMatchObject({ account: "acct_v2", use_case: { type: "account_onboarding" } });
		expect(linkBody.use_case.account_onboarding).not.toHaveProperty("configurations");
		expect(linkBody.use_case.account_onboarding.return_url).toMatch(/\/edit-profile\?connect=return$/);
		expect(linkBody.use_case.account_onboarding.refresh_url).toMatch(/\/edit-profile\?connect=refresh$/);
		expect(userModel.updateOne).toHaveBeenCalledWith({ _id: landlord }, { $set: { stripeAccountId: "acct_v2" } });
	});

	it("asks an existing account for card payments before sending the landlord back to onboarding", async () => {
		const { service, calls, userModel } = setup(() => ({ ok: true, status: 200, body: { id: "acct_old", url: "https://connect.stripe.com/setup/e/acct_old/x" } }));
		userModel.findById.mockReturnValue(lean({ email: "landlord@example.com", stripeAccountId: "acct_old" }));

		await service.connectOnboard({ _id: landlord } as any);

		expect(calls.map(call => call.url)).toEqual(["https://api.stripe.com/v2/core/accounts/acct_old", "https://api.stripe.com/v2/core/account_links"]);
		expect(JSON.parse(String(calls[0].init.body))).toMatchObject({ configuration: { merchant: { capabilities: { card_payments: { requested: true } } } } });
	});

	it("reports charges enabled only once the landlord can take card payments", async () => {
		const status = async (capabilities: Record<string, string>) => {
			const { service, userModel } = setup(() => ({ ok: true, status: 200, body: { id: "acct_1", capabilities } }));
			userModel.findById.mockReturnValue(lean({ stripeAccountId: "acct_1" }));
			return (await service.connectStatus(landlord.toString())).chargesEnabled;
		};
		expect(await status({ card_payments: "active" })).toBe(true);
		expect(await status({ card_payments: "pending" })).toBe(false);
	});

	it("returns Stripe's bank account status so a failing bank can be flagged", async () => {
		const bank = { last4: "1234", bank_name: "Monzo", status: "errored" };
		const { service, userModel } = setup(() => ({ ok: true, status: 200, body: { id: "acct_1", capabilities: {}, external_accounts: { data: [bank] } } }));
		userModel.findById.mockReturnValue(lean({ stripeAccountId: "acct_1" }));

		const { payoutBank } = await service.connectStatus(landlord.toString());

		expect(payoutBank).toEqual({ last4: "1234", bankName: "Monzo", verified: false, status: "errored" });
		expect(userModel.updateOne).toHaveBeenCalledWith({ _id: landlord.toString() }, { $set: { payoutBank } });
	});

	const gone = { ok: false, status: 404, body: { error: { message: "No such account: 'acct_test'" } } };

	it("forgets an account Stripe no longer knows (e.g. a test id after going live) so the landlord can onboard again", async () => {
		const { service, userModel } = setup(() => gone);
		userModel.findById.mockReturnValue(lean({ stripeAccountId: "acct_test", payoutBank: { last4: "1234" } }));
		const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();

		await expect(service.connectStatus(landlord.toString())).resolves.toMatchObject({ connected: false, accountId: null, payoutBank: null });
		expect(userModel.updateOne).toHaveBeenCalledWith(
			{ _id: landlord.toString(), stripeAccountId: "acct_test" },
			{ $unset: { stripeAccountId: 1, payoutBank: 1 } }
		);
		warn.mockRestore();
	});

	it("still reports a restricted key (403), an outage or a rate limit on the status check as unavailable, keeping the account", async () => {
		const error = jest.spyOn(Logger.prototype, "error").mockImplementation();
		for (const status of [403, 429]) {
			const { service, userModel } = setup(() => ({ ok: false, status, body: { error: { message: "The provided key does not have the required permissions" } } }));
			userModel.findById.mockReturnValue(lean({ stripeAccountId: "acct_1" }));

			await expect(service.connectStatus(landlord.toString())).rejects.toThrow(ServiceUnavailableException);
			expect(userModel.updateOne).not.toHaveBeenCalled();
		}
		error.mockRestore();
	});

	it("never replaces the stored account on a 403 during onboarding (502, no new account)", async () => {
		const { service, calls, userModel } = setup((url) =>
			url.endsWith("/v2/core/account_links") ? { ok: false, status: 403, body: { error: { message: "The provided key does not have the required permissions" } } } : { ok: true, status: 200, body: { id: "acct_1" } }
		);
		userModel.findById.mockReturnValue(lean({ stripeAccountId: "acct_1" }));
		const error = jest.spyOn(Logger.prototype, "error").mockImplementation();

		await expect(service.connectOnboard({ _id: landlord } as any)).rejects.toMatchObject({ status: 502 });
		expect(calls.some(call => call.url.endsWith("/v2/core/accounts"))).toBe(false);
		expect(userModel.updateOne).not.toHaveBeenCalled();
		error.mockRestore();
	});

	it("replaces a dead stored account with a new one when onboarding, whether the update or the link finds it gone", async () => {
		const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();
		for (const deadAt of ["/v2/core/accounts/acct_test", "/v2/core/account_links"]) {
			let created = false;
			const { service, calls, userModel } = setup((url) => {
				if (url.endsWith("/v2/core/accounts")) {
					created = true;
					return { ok: true, status: 200, body: { id: "acct_live" } };
				}
				if (url.endsWith(deadAt) && !created) return gone;
				return { ok: true, status: 200, body: { id: "acct_test", url: "https://connect.stripe.com/setup/e/acct_live/x" } };
			});
			userModel.findById.mockReturnValue(lean({ email: "landlord@example.com", stripeAccountId: "acct_test" }));

			await expect(service.connectOnboard({ _id: landlord } as any)).resolves.toMatchObject({ mode: "stripe", accountId: "acct_live" });
			const create = calls.find(call => call.url.endsWith("/v2/core/accounts"))!;
			// A new key: Stripe would otherwise replay the first account created for this landlord.
			expect((create.init.headers as Record<string, string>)["Idempotency-Key"]).toBe(`seek-connect-full-${landlord.toString()}-acct_test`);
			expect(userModel.updateOne).toHaveBeenCalledWith({ _id: landlord, stripeAccountId: "acct_test" }, { $unset: { stripeAccountId: 1, payoutBank: 1 } });
			expect(userModel.updateOne).toHaveBeenCalledWith({ _id: landlord }, { $set: { stripeAccountId: "acct_live" } });
			expect(JSON.parse(String(calls.at(-1)!.init.body))).toMatchObject({ account: "acct_live" });
		}
		warn.mockRestore();
	});

	it("keeps the stored account when Stripe is down during onboarding (502, no new account)", async () => {
		const { service, calls, userModel } = setup((url) =>
			url.endsWith("/v2/core/account_links") ? { ok: false, status: 503, body: { error: { message: "Service unavailable" } } } : { ok: true, status: 200, body: { id: "acct_1" } }
		);
		userModel.findById.mockReturnValue(lean({ stripeAccountId: "acct_1" }));
		const error = jest.spyOn(Logger.prototype, "error").mockImplementation();

		await expect(service.connectOnboard({ _id: landlord } as any)).rejects.toMatchObject({ status: 502 });
		expect(calls.some(call => call.url.endsWith("/v2/core/accounts"))).toBe(false);
		expect(userModel.updateOne).not.toHaveBeenCalled();
		error.mockRestore();
	});

	it("says Connect is off only when Stripe says so; any other Stripe error is a 502", async () => {
		const fail = (code: string, message: string) => setup(() => ({ ok: false, status: 400, body: { error: { code, message } } }));

		await expect(fail("platform_registration_required", "Sign up for Connect").service.connectOnboard({ _id: landlord } as any))
			.rejects.toMatchObject({ status: 409 });
		await expect(fail("account_creation_losses_collector_unavailable", "Platform as losses collector").service.connectOnboard({ _id: landlord } as any))
			.rejects.toMatchObject({ status: 409 });
		await expect(fail("invalid_request", "Stripe no longer recommends Accounts v1 for new Connect integrations").service.connectOnboard({ _id: landlord } as any))
			.rejects.toMatchObject({ status: 502 });
	});
});

describe("StripeClient.retrieveAccount", () => {
	it("still reads accounts through the v1 endpoint (works for v1 and v2 ids)", async () => {
		const realFetch = global.fetch;
		const fetchMock = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ id: "acct_old" }) }) as Response);
		global.fetch = fetchMock as never;
		const { StripeClient } = await import("./stripe");
		await new StripeClient("sk_test_x").retrieveAccount("acct_old");
		expect((fetchMock.mock.calls[0] as unknown[])[0]).toBe("https://api.stripe.com/v1/accounts/acct_old");
		global.fetch = realFetch;
	});
});

describe("PaymentsService.getPlan", () => {
	it("says whether a card is saved for autopay without exposing it", async () => {
		const tenancy = { _id: new Types.ObjectId(), listing: new Types.ObjectId(), monthlyRent: 69500, bankTransferInstructions: "Use surname as reference" };
		const plan = { _id: new Types.ObjectId(), autopay: true };
		const planModel = { findOne: jest.fn().mockReturnValue(lean(plan)), exists: jest.fn().mockResolvedValue({ _id: plan._id }) };
		const paymentModel = { find: () => ({ sort: () => ({ limit: () => lean([]) }) }) };
		const service = new PaymentsService(
			paymentModel as any, planModel as any, {} as any,
			{ findById: () => lean({ nation: "ENGLAND" }) } as any,
			{} as any, { findForTenant: jest.fn().mockResolvedValue(tenancy) } as any,
			{} as any, {} as any, { get: () => undefined } as any, {} as any
		);
		const viewer = { _id: new Types.ObjectId() } as any;

		const view = await service.getPlan("t", viewer);
		expect(view.autopayCardSaved).toBe(true);
		expect(view.bankTransferInstructions).toBe("Use surname as reference");
		expect(planModel.exists).toHaveBeenCalledWith({ _id: plan._id, paymentMethodId: { $nin: [null, ""] } });
		expect(view.plan).not.toHaveProperty("paymentMethodId");

		planModel.exists.mockResolvedValue(null);
		expect((await service.getPlan("t", viewer)).autopayCardSaved).toBe(false);
	});
});

describe("PaymentsService.updatePlan", () => {
	it("skips the listing's plan check when the frequency is unchanged, and applies it when it changes", async () => {
		const tenancy = { _id: new Types.ObjectId(), status: "ACTIVE", listing: new Types.ObjectId() };
		const listingModel = { findById: jest.fn().mockReturnValue(lean({ nation: "ENGLAND", paymentPlans: ["MONTHLY"] })) };
		const planModel = { findOne: jest.fn().mockReturnValue(lean({ frequency: "SIX_MONTHS" })), updateOne: jest.fn(), exists: jest.fn() };
		const service = new PaymentsService(
			{ exists: jest.fn().mockResolvedValue(true) } as any,
			planModel as any,
			{} as any,
			listingModel as any,
			{} as any,
			{ findForTenant: jest.fn().mockResolvedValue(tenancy) } as any,
			{} as any,
			{} as any,
			{ get: () => undefined } as any,
			{} as any
		);
		jest.spyOn(service, "getPlan").mockResolvedValue({} as any);
		const tenant = { _id: new Types.ObjectId() } as any;
		await expect(service.updatePlan("t", { frequency: "SIX_MONTHS" } as any, tenant)).resolves.toBeDefined();
		await expect(service.updatePlan("t", { frequency: "YEARLY" } as any, tenant)).rejects.toBeInstanceOf(BadRequestException);
	});

	it("refuses a frequency change once the tenancy has an end date, but keeps other settings editable", async () => {
		const tenancy: any = { _id: new Types.ObjectId(), status: "ACTIVE", listing: new Types.ObjectId(), endDate: new Date("2027-01-15"), periodic: true, noticeGivenAt: new Date("2026-11-15") };
		const listingModel = { findById: jest.fn().mockReturnValue(lean({ nation: "SCOTLAND", paymentPlans: ["MONTHLY", "SIX_MONTHS"] })) };
		const planModel = { findOne: jest.fn().mockReturnValue(lean({ frequency: "MONTHLY" })), updateOne: jest.fn(), exists: jest.fn() };
		const rentSchedule = { regenerate: jest.fn() };
		const service = new PaymentsService(
			{ exists: jest.fn().mockResolvedValue(true) } as any,
			planModel as any,
			{} as any,
			listingModel as any,
			{} as any,
			{ findForTenant: jest.fn().mockResolvedValue(tenancy) } as any,
			rentSchedule as any,
			{} as any,
			{ get: () => undefined } as any,
			{} as any
		);
		jest.spyOn(service, "getPlan").mockResolvedValue({} as any);
		const tenant = { _id: new Types.ObjectId() } as any;
		await expect(service.updatePlan("t", { frequency: "SIX_MONTHS" } as any, tenant)).rejects.toThrow("Your tenancy is ending: the rent plan can no longer change.");
		expect(planModel.updateOne).not.toHaveBeenCalled();
		await expect(service.previewPlan("t", "SIX_MONTHS" as any, tenant)).rejects.toThrow("Your tenancy is ending");
		await expect(service.updatePlan("t", { frequency: "MONTHLY", autopay: true } as any, tenant)).resolves.toBeDefined();
		expect(rentSchedule.regenerate).not.toHaveBeenCalled();

		// A fixed term (e.g. Northern Ireland) has an end date from day one: the guard leaves its plan changeable.
		Object.assign(tenancy, { periodic: false, noticeGivenAt: null });
		await expect(service.updatePlan("t", { frequency: "SIX_MONTHS", consent: true } as any, tenant)).resolves.toBeDefined();
		expect(rentSchedule.regenerate).toHaveBeenCalledTimes(1);
	});

	it("requires the tenant's explicit consent for the full year in Scotland, and appends the exact text it records", async () => {
		const tenancy = { _id: new Types.ObjectId(), status: "ACTIVE", listing: new Types.ObjectId() };
		const listingModel = { findById: jest.fn().mockReturnValue(lean({ nation: "SCOTLAND", paymentPlans: ["MONTHLY", "SIX_MONTHS", "YEARLY"] })) };
		const planModel = { findOne: jest.fn().mockReturnValue(lean({ frequency: "MONTHLY" })), updateOne: jest.fn(), exists: jest.fn() };
		const rentSchedule = { regenerate: jest.fn() };
		const service = new PaymentsService(
			{ exists: jest.fn().mockResolvedValue(true) } as any,
			planModel as any,
			{} as any,
			listingModel as any,
			{} as any,
			{ findForTenant: jest.fn().mockResolvedValue(tenancy) } as any,
			rentSchedule as any,
			{} as any,
			{ get: () => undefined } as any,
			{} as any
		);
		jest.spyOn(service, "getPlan").mockResolvedValue({} as any);
		const tenant = { _id: new Types.ObjectId() } as any;
		await expect(service.updatePlan("t", { frequency: "YEARLY" } as any, tenant)).rejects.toThrow("Tick the box");
		await expect(service.updatePlan("t", { frequency: "YEARLY", consent: false } as any, tenant)).rejects.toBeInstanceOf(BadRequestException);
		expect(planModel.updateOne).not.toHaveBeenCalled();
		expect(rentSchedule.regenerate).not.toHaveBeenCalled();

		// Six-monthly is legal without it (apps already installed send none): nothing is recorded.
		await expect(service.updatePlan("t", { frequency: "SIX_MONTHS" } as any, tenant)).resolves.toBeDefined();
		expect(planModel.updateOne.mock.calls[0][1].$push).toBeUndefined();
		await expect(service.updatePlan("t", { frequency: "SIX_MONTHS", consent: true } as any, tenant)).resolves.toBeDefined();
		expect(planModel.updateOne.mock.calls[1][1].$push).toEqual({ consents: { at: expect.any(Date), frequency: "SIX_MONTHS", text: PAY_AHEAD_CONSENT_TEXT } });

		await expect(service.updatePlan("t", { frequency: "YEARLY", consent: true } as any, tenant)).resolves.toBeDefined();
		const [, update] = planModel.updateOne.mock.calls[2];
		expect(update.$set).toEqual({ frequency: "YEARLY" });
		expect(update.$push).toEqual({ consents: { at: expect.any(Date), frequency: "YEARLY", text: PAY_AHEAD_CONSENT_TEXT } });
		expect(rentSchedule.regenerate).toHaveBeenLastCalledWith(tenancy, expect.anything(), "YEARLY");
		// Back to monthly needs no consent.
		planModel.findOne.mockReturnValue(lean({ frequency: "YEARLY" }));
		await expect(service.updatePlan("t", { frequency: "MONTHLY" } as any, tenant)).resolves.toBeDefined();
	});

	it("extends an old yearly plan without a recorded yearly consent as monthly", async () => {
		const tenancy = { _id: new Types.ObjectId() };
		const plan = (consents?: { frequency: string }[]) => ({ tenancy: tenancy._id, tenant: new Types.ObjectId(), frequency: "YEARLY", consents });
		const plans = [plan(), plan([{ frequency: "SIX_MONTHS" }]), plan([{ frequency: "YEARLY" }])];
		const planModel = { find: jest.fn().mockReturnValue({ lean: () => ({ exec: () => Promise.resolve(plans) }) }) };
		const tenancyModel = { find: jest.fn().mockReturnValue({ lean: () => ({ exec: () => Promise.resolve([tenancy]) }) }) };
		const rentSchedule = { extend: jest.fn() };
		const service = new PaymentsService({} as any, planModel as any, tenancyModel as any, {} as any, {} as any, {} as any, rentSchedule as any, {} as any, { get: () => undefined } as any, {} as any);
		await service.extendSchedules();
		expect(planModel.find.mock.calls[0][1]).toMatchObject({ consents: 1 });
		expect(rentSchedule.extend.mock.calls.map(call => call[2])).toEqual(["MONTHLY", "MONTHLY", "YEARLY"]);
	});
});

describe("PaymentsService.mode", () => {
	const build = (env: Record<string, string | undefined>) =>
		new PaymentsService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, { get: (key: string) => env[key] } as any, {} as any);

	it("simulates payments only under NODE_ENV development or test, never when NODE_ENV is unset or unknown", () => {
		expect(build({ NODE_ENV: "development" }).mode()).toBe("simulated");
		expect(build({ NODE_ENV: "test" }).mode()).toBe("simulated");
		expect(build({}).mode()).toBe("unavailable");
		expect(build({ NODE_ENV: "prod" }).mode()).toBe("unavailable");
		expect(build({ NODE_ENV: "production" }).mode()).toBe("unavailable");
		expect(build({ NODE_ENV: "production", STRIPE_SECRET_KEY: "sk_test_x" }).mode()).toBe("stripe");
	});
});

describe("landlord totals of rent partly refunded after an early end", () => {
	it("count collected net of the refund on /payments/landlord and /landlord/overview alike", async () => {
		const { LandlordOverviewService } = await import("../landlord/landlord-overview.service");
		const landlord = new Types.ObjectId();
		const query = (value: unknown) => {
			const chain: Record<string, unknown> = { exec: () => Promise.resolve(value) };
			for (const method of ["populate", "sort", "lean", "select", "limit"]) chain[method] = () => chain;
			return chain;
		};
		const rent = {
			_id: new Types.ObjectId(), kind: PaymentKind.RENT, tenancy: null, application: null,
			tenant: { _id: new Types.ObjectId(), name: "Maya" }, landlord, amount: 100000, seekFee: 1000, payout: 99000,
			status: PaymentStatus.PAID, dueDate: new Date(), paidAt: new Date(), refundDue: true, refundedAt: new Date(), refundedAmount: 50000
		};
		const service = new PaymentsService(
			{ find: jest.fn().mockReturnValueOnce(query([rent])).mockReturnValue(query([])) } as any, { find: jest.fn().mockReturnValue(lean([])) } as any,
			{} as any, {} as any, {} as any, {} as any, {} as any, {} as any, { get: () => undefined } as any, {} as any
		);
		const empty = { find: () => query([]), countDocuments: async () => 0, distinct: () => query([]) };
		const paymentModel = { find: jest.fn().mockReturnValueOnce(query([rent])).mockReturnValue(query([])), countDocuments: async () => 0, distinct: () => query([]) };
		const overview = await new LandlordOverviewService(
			empty as never, empty as never, paymentModel as never, empty as never, empty as never, empty as never, empty as never
		).overview(landlord.toString());

		const month = await service.landlordMonth(landlord.toString());

		expect(month).toMatchObject({ collected: 50000, expected: 50000, payouts: 49500, seekFee: 500 });
		expect(overview).toMatchObject({ rentCollectedThisMonth: 50000, rentExpectedThisMonth: 50000, seekFeeThisMonth: 500 });
	});
});

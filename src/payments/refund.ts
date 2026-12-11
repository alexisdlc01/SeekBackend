import { Logger } from "@nestjs/common";
import { Model, Types } from "mongoose";
import { Payment } from "./payment.schema";
import { PaymentKind, PaymentProvider, PaymentStatus, PayoutStatus } from "./payment.enums";
import { StripeApiError, StripeClient } from "./stripe";
import { NotificationsService } from "../notifications/notifications.service";
import { NotificationKind } from "../notifications/notification-kind.enum";
import { notificationTarget, NotificationTargetKind } from "../notifications/links";
import { User } from "../users/users.schema";

const logger = new Logger("PaymentRefund");

export type RefundablePayment = Pick<Payment, "_id" | "amount" | "provider" | "providerRef" | "status" | "refundedAt" | "refundedAmount"> &
	Partial<Pick<Payment, "refundRef" | "refundFailed" | "payoutStatus" | "payoutReleaseStartedAt" | "transferRef" | "reversalRef" | "seekFee" | "stripeAccountId">> & {
	_id: Types.ObjectId;
};

// product decision pending (Alexis): proportional Seek fee on refunds
export function proportionalRefund(amount: number, refunded: number, seekFee: number) {
	const tenantRefund = Math.max(0, Math.min(amount, refunded));
	const kept = amount - tenantRefund;
	const keptSeekFee = amount > 0 ? Math.round(seekFee * kept / amount) : 0;
	const refundedSeekFee = seekFee - keptSeekFee;
	return {
		tenantRefund,
		landlordNet: kept - keptSeekFee,
		keptSeekFee,
		transferReversal: tenantRefund - refundedSeekFee
	};
}

/** Existing Stripe refund path, shared by duplicate, holding-deposit and early-end refunds. Stripe errors reach the caller. */
export async function refundStripeCharge(params: {
	secretKey: string;
	intentId: string;
	reason: "duplicate" | "requested_by_customer";
	amount?: number;
	idempotencyKey?: string;
	/** Connected account of a direct charge; omitted for legacy platform charges. */
	account?: string;
}): Promise<{ id: string; status: string }> {
	const stripe = new StripeClient(params.secretKey, params.account);
	const intent = await stripe.retrievePaymentIntent(params.intentId);
	return await stripe.createRefund(
		{
			payment_intent: params.intentId,
			reason: params.reason,
			...(params.amount !== undefined ? { amount: params.amount } : {}),
			// Legacy destination charge: take it back from the landlord. A direct charge is refunded from their own balance.
			...(intent.transfer_data ? { reverse_transfer: true } : {}),
			// Seek's application fee goes back pro rata, so the landlord isn't charged a fee on refunded rent.
			...(intent.application_fee_amount ? { refund_application_fee: true } : {})
		},
		params.idempotencyKey ?? `seek-refund-${params.intentId}`
	);
}

/** A refusal Stripe repeats on every retry (charge refunded already, account gone). 401 (Seek's own key), 409 (same request in flight) and 429 are not final. */
export function refundRefused(error: unknown): error is StripeApiError {
	return error instanceof StripeApiError && error.status >= 400 && error.status < 500 && ![401, 409, 429].includes(error.status);
}

/** Seek can refund it itself: a Stripe charge or a simulated one. A bank transfer can only be refunded by the landlord. */
export function refundsAutomatically(payment: Pick<Payment, "provider" | "providerRef">) {
	if (payment.provider === PaymentProvider.SIMULATED || payment.providerRef?.startsWith("sim_")) return true;
	return payment.provider === PaymentProvider.STRIPE && !!payment.providerRef?.startsWith("pi_");
}

/** Refunds one recorded payment once. An unsettled Stripe refund stays due; a terminal failure does not. */
export async function refundPayment(
	paymentModel: Model<Payment>,
	payment: RefundablePayment,
	secretKey: string | undefined,
	amount: number = payment.amount
): Promise<boolean> {
	if (amount <= 0 || payment.refundedAt) return true;
	if (payment.refundFailed || payment.payoutReleaseStartedAt) return false;
	if (payment.status !== PaymentStatus.PAID) return false;

	let refundRef: string | null = payment.refundRef ?? null;
	let refundStatus = "succeeded";
	const markRefunded = () => paymentModel.updateOne(
		{ _id: payment._id, refundedAt: null },
		{
			$set: {
				refundDue: false,
				refundAmount: amount,
				refundedAmount: amount,
				refundedAt: new Date(),
				refundRef
			}
		}
	);
	if (payment.provider === PaymentProvider.SIMULATED || payment.providerRef?.startsWith("sim_")) {
		refundRef = `sim_refund_${payment._id.toString()}`;
	} else {
		if (!refundsAutomatically(payment)) {
			// No Stripe charge behind it (a bank transfer): it never will be, so the hourly sweep stops retrying. refundDue stays: the landlord refunds it.
			await paymentModel.updateOne({ _id: payment._id, refundFailed: { $ne: true } }, { $set: { refundFailed: true } });
			logger.error(`Payment ${payment._id.toString()} is not a Stripe charge (${payment.providerRef ?? "no provider reference"}): the landlord must refund it.`);
			return false;
		}
		if (!secretKey || !payment.providerRef) {
			logger.error(`Payment ${payment._id.toString()} cannot be refunded automatically: STRIPE_SECRET_KEY is missing.`);
			return false;
		}
		const stripe = new StripeClient(secretKey, payment.stripeAccountId ?? undefined);
		const saved = refundRef?.startsWith("re_") ? refundRef : null;
		let refunded: { id: string; status: string };
		try {
			refunded = saved
				? await stripe.retrieveRefund(saved)
				: await refundStripeCharge({
					secretKey,
					intentId: payment.providerRef,
					reason: "requested_by_customer",
					account: payment.stripeAccountId ?? undefined,
					...(amount < payment.amount ? { amount } : {}),
					idempotencyKey: `seek-payment-refund-${payment._id.toString()}`
				});
		} catch (error) {
			if (!(error instanceof StripeApiError)) throw error;
			logger.error(`Refund ${saved ?? `of ${payment.providerRef}`} for payment ${payment._id.toString()} failed (${error.status}): ${error.message}.`);
			// Only a refused new refund is final; 429, 5xx and a saved refund that can't be read are tried again next hour.
			if (saved || !refundRefused(error)) return false;
			if (error.code !== "charge_already_refunded") {
				await markRefundFailed(paymentModel, payment._id, `Stripe refused the refund for payment ${payment._id.toString()}`);
				return false;
			}
			// Refunded outside Seek (the landlord's Stripe dashboard, say): nothing left to do or reverse.
			await markRefunded();
			return true;
		}
		refundRef = refunded.id;
		refundStatus = refunded.status;
		await paymentModel.updateOne(
			{ _id: payment._id, refundedAt: null },
			{ $set: { refundRef, refundAmount: amount } }
		);
		if (["failed", "canceled"].includes(refundStatus)) {
			await markRefundFailed(paymentModel, payment._id, `Refund ${refundRef} for payment ${payment._id.toString()} ended ${refundStatus}`);
			return false;
		}
		if (refundStatus !== "succeeded") {
			return true;
		}
		if (payment.payoutStatus === PayoutStatus.TRANSFERRED && payment.transferRef && !payment.reversalRef) {
			const reversalAmount = proportionalRefund(payment.amount, amount, payment.seekFee ?? 0).transferReversal;
			if (reversalAmount > 0) {
				try {
					// Transfers are Seek's own (platform) objects.
					const reversal = await new StripeClient(secretKey).createTransferReversal(
						payment.transferRef,
						{ amount: reversalAmount },
						`seek-payment-refund-reversal-${payment._id.toString()}`
					);
					await paymentModel.updateOne(
						{ _id: payment._id },
						{ $set: { reversalRef: reversal.id } }
					);
				} catch (error) {
					if (!(error instanceof StripeApiError)) throw error;
					logger.error(`Transfer ${payment.transferRef} for refunded payment ${payment._id.toString()} could not be reversed (${error.status}): ${error.message}.`);
					return false;
				}
			}
		}
	}

	await markRefunded();
	return true;
}

/**
 * Stops automatic retries for good, once: the landlord refunds by hand and notifyHoldingRefund tells both sides.
 * Clears a refund recorded as done, for one Stripe ends failed later.
 */
export async function markRefundFailed(paymentModel: Model<Payment>, paymentId: Types.ObjectId, why: string) {
	const failed = await paymentModel.updateOne(
		{ _id: paymentId, refundFailed: { $ne: true } },
		{ $set: { refundFailed: true, refundDue: false, refundedAt: null, refundedAmount: 0 } }
	);
	if (failed.modifiedCount > 0) logger.error(`${why}; automatic retries stopped.`);
	return failed.modifiedCount > 0;
}

/** A student's link for a payment: a holding deposit has no tenancy, so the rent tab would say "No tenancy yet". */
export function studentPaymentTarget(payment: Pick<Payment, "kind"> & Partial<Pick<Payment, "tenancy">>) {
	return payment.kind === PaymentKind.HOLDING_DEPOSIT || !payment.tenancy
		? notificationTarget("student", NotificationTargetKind.APPLICATION)
		: notificationTarget("student", NotificationTargetKind.PAYMENTS, payment.tenancy);
}

/**
 * Tells the tenant who paid a holding deposit that its refund started, or that it stopped for good
 * (the landlord is asked to refund by hand then). Each once per payment; a refund still due says nothing yet.
 * A rent refund says nothing when it starts; when it stops for good, the landlord and tenant are told as for bank-transfer rent.
 */
export async function notifyHoldingRefund(
	notifications: NotificationsService,
	paymentModel: Model<Payment>,
	payment: Pick<Payment, "kind" | "tenant" | "landlord" | "amount"> & Partial<Pick<Payment, "refundAmount" | "tenancy">> & { _id: Types.ObjectId },
	accepted: boolean,
	users?: Model<User>
) {
	const failed = !accepted && (await paymentModel.exists({ _id: payment._id, refundFailed: true })) !== null;
	// A partial refund (early tenancy end surplus) names what is actually refunded.
	const amount = `£${((payment.refundAmount || payment.amount) / 100).toFixed(2)}`;
	if (payment.kind !== PaymentKind.HOLDING_DEPOSIT) {
		if (!failed) return;
		const tenant = await users?.findById(payment.tenant, { name: 1 }).lean().exec();
		const dedupeKey = `rent-refund-failed:${payment._id.toString()}`;
		await notifications.notify({
			user: payment.landlord,
			// A payment kind no team scope lists: refund amounts stay owner-only.
			kind: NotificationKind.PAYMENT_FAILED,
			title: `Refund ${amount} to ${tenant?.name || "your tenant"} by bank transfer`,
			body: "Seek's automatic card refund of overpaid rent failed. Send it back yourself.",
			...notificationTarget("landlord", NotificationTargetKind.PAYMENTS),
			dedupeKey
		});
		await notifications.notify({
			user: payment.tenant,
			kind: NotificationKind.TENANCY_ENDED,
			title: `Your landlord owes you ${amount} back`,
			body: "The automatic refund to your card failed. Your landlord refunds it by bank transfer.",
			...notificationTarget("student", NotificationTargetKind.PAYMENTS, payment.tenancy),
			dedupeKey
		});
		return;
	}
	if (!accepted && !failed) return;
	const key = `holding-refund-${failed ? "failed" : "started"}:${payment._id.toString()}`;
	await notifications.notify({
		user: payment.tenant,
		kind: NotificationKind.HOLDING_DEPOSIT_REFUND,
		title: failed ? `Your ${amount} holding deposit couldn't be refunded automatically` : `Your ${amount} holding deposit is being refunded`,
		body: failed
			? "Stripe couldn't complete the refund. Your landlord has been asked to refund you directly."
			: "Seek has started the refund to the card you paid with.",
		...studentPaymentTarget(payment),
		dedupeKey: key
	});
	if (failed) await notifications.notify({
		user: payment.landlord,
		kind: NotificationKind.HOLDING_DEPOSIT_REFUND,
		title: `Refund a ${amount} holding deposit yourself`,
		body: "Seek's automatic refund failed. Refund it from your Stripe dashboard or another way.",
		...notificationTarget("landlord", NotificationTargetKind.PAYMENTS),
		dedupeKey: key
	});
}

/**
 * Closes a payment's open Checkout session or PaymentIntent on the account it was opened on,
 * before its row is deleted, so the tenant can't pay something Seek no longer records.
 */
export async function closeStripeCharge(secretKey: string | undefined, payment: Pick<Payment, "providerRef" | "stripeAccountId"> & { _id: Types.ObjectId }) {
	const ref = payment.providerRef;
	if (!secretKey || !ref || !/^(cs|pi)_/.test(ref)) return;
	try {
		const stripe = new StripeClient(secretKey, payment.stripeAccountId ?? undefined);
		if (ref.startsWith("cs_")) await stripe.expireCheckoutSession(ref);
		else await stripe.cancelPaymentIntent(ref);
	} catch (error) {
		// Already expired, completed or cancelled: a charge that went through anyway is refunded when its webhook finds no row.
		logger.warn(`Could not close ${ref} for payment ${payment._id.toString()}: ${(error as Error).message}`);
	}
}

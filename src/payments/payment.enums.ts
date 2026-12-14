export enum PlanFrequency {
	MONTHLY = "MONTHLY",
	SIX_MONTHS = "SIX_MONTHS",
	YEARLY = "YEARLY"
}

export enum PaymentStatus {
	SCHEDULED = "SCHEDULED",
	PENDING = "PENDING",
	PAID = "PAID",
	FAILED = "FAILED",
	LATE = "LATE",
	CANCELLED = "CANCELLED"
}

/** What a payment is for. */
export enum PaymentKind {
	RENT = "RENT",
	/** Paid when a landlord makes an offer; capped at one week's rent. */
	HOLDING_DEPOSIT = "HOLDING_DEPOSIT",
	/** The tenancy deposit, by card (if the landlord allows it) or bank transfer the landlord confirms. Never autopaid, chased or refunded by Seek. */
	DEPOSIT = "DEPOSIT"
}

/** Query filter for rent rows only (rows from before `kind` existed have none). */
export const RENT_KIND = { $in: [PaymentKind.RENT, null] };

/** "rent", "holding deposit" or "deposit", for notices. */
export const paymentLabel = (kind?: PaymentKind | null) =>
	kind === PaymentKind.HOLDING_DEPOSIT ? "holding deposit" : kind === PaymentKind.DEPOSIT ? "deposit" : "rent";

export enum PaymentProvider {
	STRIPE = "stripe",
	SIMULATED = "simulated",
	/** Landlord confirmed a bank transfer outside Seek: no Stripe charge, no Seek fee. */
	BANK_TRANSFER = "bank_transfer"
}

/** How a landlord closed a "rent late" flag. */
export enum LateResolution {
	RECEIVED = "RECEIVED",
	DISMISSED = "DISMISSED"
}

/** A tenant's "I've paid" claim. CLOSED: the landlord stopped chasing without confirming the money arrived. */
export enum DisputeStatus {
	OPEN = "OPEN",
	ACCEPTED = "ACCEPTED",
	REJECTED = "REJECTED",
	CLOSED = "CLOSED"
}

/**
 * Where a card payment's money is when the landlord had no payout account
 * ready: Seek holds it, then transfers it (minus Seek's fee) once they do.
 */
export enum PayoutStatus {
	HELD = "HELD",
	TRANSFERRED = "TRANSFERRED"
}

import { ApiProperty, ApiPropertyOptional, OmitType } from "@nestjs/swagger";
import { ArrayMaxSize, IsArray, IsBoolean, IsEnum, IsInt, IsMongoId, IsNotEmpty, IsOptional, IsString, Matches, Max, MaxLength, Min } from "class-validator";
import { LateResolution, PaymentKind, PaymentProvider, PaymentStatus, PayoutStatus, PlanFrequency } from "../payment.enums";
import { Payment, PaymentDispute } from "../payment.schema";
import { BankTransferDetails } from "../../tenancies/tenancy.schema";
import { RentPlan } from "../rent-plan.schema";

/** A payment as the tenant sees it: without Seek's fee or the landlord's payout. */
export class StudentPaymentDto extends OmitType(Payment, ["seekFee", "payout"] as const) {
	@ApiProperty({ example: "SEEK-1A2B3C", description: "Reference to put on a bank transfer for this payment." })
	reference: string;
}

export class RentPlanViewDto {
	@ApiProperty({ description: "False until the tenant saves a plan; plan then holds the defaults." })
	exists: boolean;

	@ApiProperty({ type: RentPlan })
	plan: RentPlan;

	@ApiProperty({ description: "Rent per tenant per month, in pence." })
	monthlyRent: number;

	@ApiPropertyOptional({ maxLength: 1000, description: "Landlord's instructions for paying by bank transfer." })
	bankTransferInstructions?: string;

	@ApiProperty({ type: BankTransferDetails, nullable: true, description: "Account to pay rent into by bank transfer. Use each payment's `reference`." })
	bankTransfer: BankTransferDetails | null;

	@ApiProperty({ example: "ENGLAND" })
	nation: string;

	@ApiProperty({ enum: PlanFrequency, isArray: true, description: "England: MONTHLY only." })
	allowedFrequencies: PlanFrequency[];

	@ApiProperty({ type: String, nullable: true, description: "Why other frequencies are not offered." })
	restrictionReason: string | null;

	@ApiProperty({ description: "Text the tenant must agree to (send consent: true) before switching to a plan paid ahead." })
	consentText: string;

	@ApiProperty({ enum: ["stripe", "simulated", "unavailable"] })
	mode: "stripe" | "simulated" | "unavailable";

	@ApiProperty({ description: "True once a card is saved for autopay (Stripe charges it off-session)." })
	autopayCardSaved: boolean;

	@ApiProperty({ type: [StudentPaymentDto], description: "Next payments due (up to 3)." })
	upcoming: StudentPaymentDto[];
}

export class UpdateRentPlanDto {
	@ApiProperty({ enum: PlanFrequency })
	@IsEnum(PlanFrequency)
	frequency: PlanFrequency;

	@ApiPropertyOptional()
	@IsOptional()
	@IsBoolean()
	autopay?: boolean;

	@ApiPropertyOptional()
	@IsOptional()
	@IsBoolean()
	notifyEveryPayment?: boolean;

	@ApiPropertyOptional({ minimum: 0, maximum: 14 })
	@IsOptional()
	@IsInt()
	@Min(0)
	@Max(14)
	remindDaysBefore?: number;

	@ApiPropertyOptional({ description: "Required (true) when switching to YEARLY; recorded when sent for SIX_MONTHS: the tenant agrees to consentText." })
	@IsOptional()
	@IsBoolean()
	consent?: boolean;
}

export class RentPlanPreviewQueryDto {
	@ApiProperty({ enum: PlanFrequency })
	@IsEnum(PlanFrequency)
	frequency: PlanFrequency;
}

/** One payment as it would stand after switching plan. Nothing is saved. */
export class RentPlanPreviewItemDto {
	@ApiProperty()
	dueDate: Date;

	@ApiProperty({ description: "In pence, after any holding deposit credit." })
	amount: number;

	@ApiProperty({ description: "Months of rent this payment covers." })
	coversMonths: number;

	@ApiProperty({ description: "Holding deposit taken off this payment, in pence." })
	holdingDepositCredit: number;

	@ApiProperty({ enum: PaymentStatus })
	status: PaymentStatus;
}

export class MyPaymentsQueryDto {
	@ApiPropertyOptional({ description: "Only payments for this tenancy." })
	@IsOptional()
	@IsMongoId()
	tenancy?: string;
}

export class LandlordPaymentsQueryDto {
	@ApiPropertyOptional({ example: "2026-11", description: "Defaults to the current month (UTC)." })
	@IsOptional()
	@Matches(/^\d{4}-(0[1-9]|1[0-2])$/, { message: "month must look like YYYY-MM" })
	month?: string;
}

export class PayResponseDto {
	@ApiProperty()
	paymentId: string;

	@ApiProperty({ enum: PaymentStatus })
	status: PaymentStatus;

	@ApiProperty({ enum: PaymentProvider })
	provider: PaymentProvider;

	@ApiProperty({
		nullable: true,
		type: String,
		description: "Stripe PaymentIntent client secret for the Payment Element. Null when already paid or simulated."
	})
	clientSecret: string | null;

	@ApiProperty({
		nullable: true,
		type: String,
		description: "Landlord's Stripe connected account the charge lives on (pass it as stripeAccount to Stripe.js). Null for simulated or legacy payments."
	})
	stripeAccountId: string | null;
}

// Syntax only; PaymentsService.assertReturnUrl decides which origins are allowed.
const REDIRECT_URL = /^(https?|seekapp|seek|exps?):\/\/\S+$/;

export class CheckoutQueryDto {
	@ApiPropertyOptional({
		description: "Where Stripe sends the payer after paying. {CHECKOUT_SESSION_ID} is replaced by Stripe. Must be on the web app (FRONTEND_URL) or the app scheme (seekapp://, seek://); outside production also http://localhost:* and Expo Go (exp://, exps://). Defaults to the web app, or seekapp:// on mobile."
	})
	@IsOptional()
	@IsString()
	@MaxLength(2000)
	@Matches(REDIRECT_URL, { message: "successUrl must be an http(s), seekapp:// or exp:// URL" })
	successUrl?: string;

	@ApiPropertyOptional({ description: "Where Stripe sends the payer if they go back." })
	@IsOptional()
	@IsString()
	@MaxLength(2000)
	@Matches(REDIRECT_URL, { message: "cancelUrl must be an http(s), seekapp:// or exp:// URL" })
	cancelUrl?: string;
}

export class CheckoutConfirmQueryDto {
	@ApiProperty({ description: "The Checkout Session id from the success URL." })
	@IsString()
	@Matches(/^cs_[A-Za-z0-9_]+$/, { message: "session_id must be a Stripe Checkout Session id" })
	session_id: string;
}

export class CheckoutResponseDto {
	@ApiProperty({ enum: ["stripe", "simulated"] })
	mode: "stripe" | "simulated";

	@ApiProperty({ type: String, nullable: true, description: "Checkout Session id. Null in simulated mode." })
	sessionId: string | null;

	@ApiProperty({
		type: String,
		nullable: true,
		description: "Open this page. Stripe's hosted Checkout, or the success URL straight away in simulated mode (already paid). Null when the payment was already paid: nothing to open."
	})
	url: string | null;

	@ApiProperty({ enum: PaymentStatus })
	status: PaymentStatus;
}

export class PayoutBankDto {
	@ApiProperty({ type: String, nullable: true })
	last4: string | null;

	@ApiProperty({ type: String, nullable: true })
	bankName: string | null;

	@ApiProperty({ description: "Stripe has verified the account." })
	verified: boolean;

	@ApiProperty({ type: String, required: false, nullable: true, description: "Stripe's bank account status: new, validated, verified, verification_failed or errored (payouts to it fail). Missing on a bank saved before this field existed." })
	status?: string | null;
}

export class ReminderScheduleDto {
	@ApiProperty({ description: "Remind before the due date (each tenant's own lead time, 3 days by default)." })
	@IsBoolean()
	beforeDue: boolean;

	@ApiProperty({ description: "Remind on the day rent is due." })
	@IsBoolean()
	onDueDay: boolean;

	@ApiProperty({ description: "Remind once, three days after the due date, if it is still unpaid." })
	@IsBoolean()
	lateAfterThreeDays: boolean;
}

export class UpdateReminderScheduleDto {
	@ApiPropertyOptional()
	@IsOptional()
	@IsBoolean()
	beforeDue?: boolean;

	@ApiPropertyOptional()
	@IsOptional()
	@IsBoolean()
	onDueDay?: boolean;

	@ApiPropertyOptional()
	@IsOptional()
	@IsBoolean()
	lateAfterThreeDays?: boolean;
}

export class RemindLateDto {
	@ApiPropertyOptional({ type: [String], description: "Only these late payments. Omit to remind every late tenant." })
	@IsOptional()
	@IsArray()
	@ArrayMaxSize(200)
	@IsMongoId({ each: true })
	payments?: string[];
}

export class RemindLateResponseDto {
	@ApiProperty({ description: "Tenants reminded just now." })
	reminded: number;

	@ApiProperty({ description: "Late payments skipped because the tenant was already reminded in the last 24 hours." })
	skipped: number;
}

export class ConnectOnboardResponseDto {
	@ApiProperty({ enum: ["stripe", "simulated"] })
	mode: "stripe" | "simulated";

	@ApiProperty()
	accountId: string;

	@ApiProperty({
		type: String,
		nullable: true,
		description: "Stripe-hosted onboarding page to open. Null in simulated mode, where the account is ready straight away."
	})
	url: string | null;
}

export class ConnectStatusDto {
	@ApiProperty({ enum: ["stripe", "simulated", "unavailable"] })
	mode: "stripe" | "simulated" | "unavailable";

	@ApiProperty({ description: "A payout account has been created for this landlord." })
	connected: boolean;

	@ApiProperty({ type: String, nullable: true })
	accountId: string | null;

	@ApiProperty({ description: "Tenants can pay by card." })
	chargesEnabled: boolean;

	@ApiProperty({ description: "Stripe can pay out to the landlord's bank." })
	payoutsEnabled: boolean;

	@ApiProperty({ description: "The landlord finished Stripe's onboarding form." })
	detailsSubmitted: boolean;

	@ApiProperty({ type: PayoutBankDto, nullable: true, description: "Where payouts go. Null until a bank account is added." })
	payoutBank: PayoutBankDto | null;
}

export class LandlordPaymentRowDto {
	@ApiProperty()
	payment: string;

	@ApiProperty({ example: "SEEK-1A2B3C", description: "Bank-transfer reference the tenant is asked to use." })
	reference: string;

	@ApiProperty({ enum: PaymentKind })
	kind: PaymentKind;

	@ApiProperty({ type: String, nullable: true, description: "Null for a holding deposit." })
	tenancy: string | null;

	@ApiProperty({ nullable: true, type: String })
	property: string | null;

	@ApiProperty({ nullable: true, type: String, description: "Listing id, to group rows by property (two listings can share a title)." })
	listing: string | null;

	@ApiProperty()
	tenant: { _id: string; name?: string };

	@ApiProperty()
	amount: number;

	@ApiProperty({ enum: PaymentStatus })
	status: PaymentStatus;

	@ApiProperty({ type: String, format: "date-time" })
	dueDate: Date;

	@ApiProperty({ type: String, format: "date-time", nullable: true })
	paidAt: Date | null;

	@ApiProperty({ enum: PlanFrequency, nullable: true, description: "How often this tenant pays. Null for a holding deposit." })
	plan: PlanFrequency | null;

	@ApiProperty({ description: "Paid automatically with a saved card." })
	autopay: boolean;

	@ApiProperty({ minimum: 0, maximum: 14 })
	remindDaysBefore: number;

	@ApiProperty({ description: "Reminders Seek has sent this tenant for this payment." })
	remindersSent: number;

	@ApiProperty({ description: "A paid holding deposit the landlord must refund within 7 days (Tenant Fees Act)." })
	refundDue: boolean;

	@ApiProperty({ type: String, format: "date-time", nullable: true, description: "When the payment was refunded to the tenant (it stays PAID). Null if never refunded." })
	refundedAt: Date | null;

	@ApiProperty({ description: "Pence refunded to the tenant so far; below amount means a partial refund. 0 if never refunded." })
	refundedAmount: number;

	@ApiProperty({ description: "Seek's automatic refund failed (Stripe ended it failed or canceled): the landlord must refund refundAmount themselves." })
	refundFailed: boolean;

	@ApiProperty({ description: "Pence owed back to the tenant for this payment (0 if none)." })
	refundAmount: number;

	@ApiProperty({ description: "Seek's fee on this payment, pence, after any refund. 0 today (Seek takes no fee); older paid rows keep the fee charged then. 0 when cancelled." })
	fee: number;

	@ApiProperty({ description: "What the landlord receives for this payment, pence, after any refund. 0 when cancelled." })
	payout: number;

	@ApiProperty({ description: "The tenant's paid holding deposit counted toward this rent, pence (0 if none). `amount` is already reduced by it." })
	holdingDepositCredit: number;

	@ApiProperty({
		type: String,
		format: "date-time",
		nullable: true,
		description: "Estimated payout date for this payment: two working days after it is paid or due. Null once it is late or failed, while it is held, or while payouts are on hold or paused."
	})
	nextPayout: Date | null;

	@ApiProperty({ enum: PayoutStatus, nullable: true, description: "Legacy only (no new card payment is ever held). HELD: an old payment Seek collected before the landlord could take card payments. TRANSFERRED: released since." })
	payoutStatus: PayoutStatus | null;

	@ApiProperty({ type: String, format: "date-time", nullable: true, description: "When the landlord pressed \"Rent late\"." })
	lateFlaggedAt: Date | null;

	@ApiProperty({ type: String, format: "date-time", nullable: true })
	lateResolvedAt: Date | null;

	@ApiProperty({ enum: LateResolution, nullable: true })
	lateResolution: LateResolution | null;

	@ApiProperty({ type: String, format: "date-time", nullable: true, description: "When Seek escalated it to the tenant and support (7 days flagged)." })
	lateEscalatedAt: Date | null;

	@ApiProperty({ type: PaymentDispute, nullable: true, description: "The tenant's \"I've paid\" claim. Open proofKey with GET /upload/access?key=…" })
	dispute: PaymentDispute | null;
}

/** Returned by flag-late, resolve-late, dispute and dispute/reject. */
export class PaymentLateStateDto {
	@ApiProperty()
	payment: string;

	@ApiProperty({ enum: PaymentStatus })
	status: PaymentStatus;

	@ApiProperty({ example: "SEEK-1A2B3C" })
	reference: string;

	@ApiProperty({ type: String, format: "date-time", nullable: true })
	lateFlaggedAt: Date | null;

	@ApiProperty({ type: String, format: "date-time", nullable: true })
	lateResolvedAt: Date | null;

	@ApiProperty({ enum: LateResolution, nullable: true })
	lateResolution: LateResolution | null;

	@ApiProperty({ type: String, format: "date-time", nullable: true })
	lateEscalatedAt: Date | null;

	@ApiProperty({ type: PaymentDispute, nullable: true })
	dispute: PaymentDispute | null;
}

export class LateCasePersonDto {
	@ApiProperty()
	_id: string;

	@ApiPropertyOptional()
	name?: string;

	@ApiPropertyOptional()
	email?: string;
}

/** One row of the staff "late rent" list. */
export class LateCaseDto extends PaymentLateStateDto {
	@ApiProperty({ type: String, nullable: true })
	tenancy: string | null;

	@ApiProperty({ type: LateCasePersonDto })
	tenant: LateCasePersonDto;

	@ApiProperty({ type: LateCasePersonDto, description: "name is the company name when set." })
	landlord: LateCasePersonDto;

	@ApiProperty({ description: "Pence." })
	amount: number;

	@ApiProperty({ type: String, format: "date-time" })
	dueDate: Date;
}

export class ResolveLateDto {
	@ApiProperty({ enum: LateResolution, description: "RECEIVED: paid by bank transfer (the row becomes PAID, no fee). DISMISSED: stop the reminders." })
	@IsEnum(LateResolution)
	resolution: LateResolution;
}

export class DisputePaymentDto {
	@ApiProperty({ maxLength: 1000, description: "What the tenant says, e.g. when and how they paid." })
	@IsString()
	@IsNotEmpty()
	@MaxLength(1000)
	note: string;

	@ApiPropertyOptional({ description: "Proof of transfer: a key from GET /upload/presign?folder=private, uploaded by this student." })
	@IsOptional()
	@IsString()
	@MaxLength(200)
	proofKey?: string;
}

export class LandlordPaymentsDto {
	@ApiProperty({ example: "2026-11" })
	month: string;

	@ApiProperty({ description: "Rent paid this month, pence. Holding deposits are in holdingDepositsCollected. Same figure as /landlord/overview rentCollectedThisMonth." })
	collected: number;

	@ApiProperty({ description: "Rent due this month, pence (holding deposits excluded)." })
	expected: number;

	@ApiProperty({ description: "Number of late rent payments this month." })
	late: number;

	@ApiProperty({ description: "Late rent amount this month, pence." })
	lateAmount: number;

	@ApiProperty({ description: "Holding deposits paid this month, pence. Not rent: the landlord keeps them in full." })
	holdingDepositsCollected: number;

	@ApiProperty({ description: "Holding deposits due this month, pence." })
	holdingDepositsExpected: number;

	@ApiProperty({ description: "Seek fees on payments collected this month, pence." })
	seekFee: number;

	@ApiProperty({ description: "Card payments paid out to the landlord this month, pence, before Stripe's card fees. Bank transfers are left out (already in the landlord's account)." })
	payouts: number;

	@ApiProperty({
		type: String,
		format: "date-time",
		nullable: true,
		description: "Estimated date of the next payout: two working days after the earliest paid or due rent. Null when nothing is on its way, or while payouts are on hold or paused."
	})
	nextPayoutDate: Date | null;

	@ApiProperty({ description: "True when tenants can't pay this landlord by card yet (no Stripe account able to take card payments): card payment is blocked until setup is finished." })
	payoutsOnHold: boolean;

	@ApiProperty({ description: "True when tenants can pay by card but Stripe has paused payouts to the landlord's bank. Payout dates are null then." })
	payoutsPaused: boolean;

	@ApiProperty({ description: "Legacy: paid this month but held by Seek from before direct card payments, pence (after Seek's fee)." })
	held: number;

	@ApiProperty({ type: [LandlordPaymentRowDto] })
	rows: LandlordPaymentRowDto[];
}

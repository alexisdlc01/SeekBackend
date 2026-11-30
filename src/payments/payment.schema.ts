import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { ApiProperty } from "@nestjs/swagger";
import { SchemaTypes, Types } from "mongoose";
import { DisputeStatus, LateResolution, PaymentKind, PaymentProvider, PaymentStatus, PayoutStatus } from "./payment.enums";

/** A tenant's "I've paid" claim on an unpaid rent, with optional proof of transfer. */
@Schema({ _id: false })
export class PaymentDispute {
	@ApiProperty({ maxLength: 1000 })
	@Prop({ required: true, trim: true, maxlength: 1000 })
	note: string;

	@ApiProperty({ required: false, nullable: true, description: "Private S3 key of the proof of transfer. Open it with GET /upload/access?key=…" })
	@Prop({ type: String, default: null })
	proofKey?: string | null;

	@ApiProperty({ type: String, format: "date-time" })
	@Prop({ required: true })
	createdAt: Date;

	@ApiProperty({ type: String, description: "Student who raised it." })
	@Prop({ type: SchemaTypes.ObjectId, ref: "User", required: true })
	by: Types.ObjectId;

	@ApiProperty({ enum: DisputeStatus })
	@Prop({ type: String, enum: Object.values(DisputeStatus), required: true })
	status: DisputeStatus;

	@ApiProperty({ type: String, format: "date-time", required: false, nullable: true })
	@Prop({ type: Date, default: null })
	resolvedAt?: Date | null;

	@ApiProperty({ type: String, required: false, nullable: true, description: "Landlord or Seek staff who closed it." })
	@Prop({ type: SchemaTypes.ObjectId, ref: "User", default: null })
	resolvedBy?: Types.ObjectId | null;
}
const PaymentDisputeSchema = SchemaFactory.createForClass(PaymentDispute);

/** One rent instalment, or a holding deposit. Amounts are pence. */
@Schema({ timestamps: true })
export class Payment {
	@ApiProperty({ type: String })
	@Prop({ type: SchemaTypes.ObjectId, auto: true })
	_id: Types.ObjectId;

	@ApiProperty({ enum: PaymentKind, default: PaymentKind.RENT })
	@Prop({ enum: PaymentKind, default: PaymentKind.RENT })
	kind: PaymentKind;

	@ApiProperty({ type: String, nullable: true, description: "Null for a holding deposit (no tenancy yet)." })
	@Prop({
		type: SchemaTypes.ObjectId,
		ref: "Tenancy",
		required(this: Payment) {
			return this.kind !== PaymentKind.HOLDING_DEPOSIT;
		}
	})
	tenancy: Types.ObjectId;

	@ApiProperty({ type: String, required: false, description: "The application a holding deposit secures." })
	@Prop({ type: SchemaTypes.ObjectId, ref: "Application", index: true })
	application?: Types.ObjectId;

	@ApiProperty({ type: String })
	@Prop({ type: SchemaTypes.ObjectId, ref: "User", required: true })
	tenant: Types.ObjectId;

	@ApiProperty({ type: String })
	@Prop({ type: SchemaTypes.ObjectId, ref: "User", required: true })
	landlord: Types.ObjectId;

	@ApiProperty({ description: "What the tenant pays, in pence." })
	@Prop({ required: true, min: 0 })
	amount: number;

	@ApiProperty({ description: "Seek's fee, in pence, taken from the landlord's payout. 0 today (Seek takes no fee); older paid rows keep the fee charged then." })
	@Prop({ required: true, min: 0 })
	seekFee: number;

	@ApiProperty({ description: "What the landlord receives after Seek's fee, in pence (Stripe's card fee comes off it in the landlord's Stripe account)." })
	@Prop({ required: true, min: 0 })
	payout: number;

	@ApiProperty({ required: false, description: "Paid holding deposit counted toward this rent (Tenant Fees Act), pence. `amount` is already reduced by it." })
	@Prop({ default: 0, min: 0 })
	holdingDepositCredit?: number;

	@ApiProperty({ description: "Months of rent this payment covers." })
	@Prop({ default: 1, min: 1 })
	coversMonths: number;

	@ApiProperty({ enum: PaymentStatus })
	@Prop({ enum: PaymentStatus, default: PaymentStatus.SCHEDULED })
	status: PaymentStatus;

	@ApiProperty({ type: String, format: "date-time" })
	@Prop({ required: true })
	dueDate: Date;

	@ApiProperty({ type: String, format: "date-time", nullable: true })
	@Prop({ type: Date, default: null })
	paidAt: Date | null;

	@ApiProperty({ enum: PaymentProvider, nullable: true })
	@Prop({ type: String, enum: [...Object.values(PaymentProvider), null], default: null })
	provider: PaymentProvider | null;

	@ApiProperty({ required: false, nullable: true })
	@Prop({ type: String, default: null })
	providerRef: string | null;

	/** Connected account the Stripe charge lives on (direct charge). Null: Seek's platform account (legacy rows). */
	@Prop({ type: String, default: null })
	stripeAccountId: string | null;

	@ApiProperty({
		enum: PayoutStatus,
		required: false,
		nullable: true,
		description: "Legacy only, never written for new charges. HELD: an old card payment Seek collected before the landlord could take card payments. TRANSFERRED: Seek has since sent it to the landlord. Null: it went straight to the landlord."
	})
	@Prop({ type: String, enum: [...Object.values(PayoutStatus), null], default: null })
	payoutStatus?: PayoutStatus | null;

	@ApiProperty({ required: false, nullable: true, description: "Stripe transfer that released a held payment." })
	@Prop({ type: String, default: null })
	transferRef?: string | null;

	/** Stripe reversal of a released transfer, kept for audit. */
	@Prop({ type: String, default: null })
	reversalRef?: string | null;

	/** Internal lease preventing a refund and held-payout release from crossing. */
	@Prop({ type: Date, default: null })
	payoutReleaseStartedAt?: Date | null;

	@ApiProperty({ description: "Reminders Seek has sent the tenant for this payment." })
	@Prop({ default: 0, min: 0 })
	remindersSent: number;

	@ApiProperty({ type: String, format: "date-time", nullable: true })
	@Prop({ type: Date, default: null })
	lastReminderAt: Date | null;

	@ApiProperty({ description: "A paid holding deposit the landlord must refund within 7 days (Tenant Fees Act), e.g. after declining the household." })
	@Prop({ default: false })
	refundDue: boolean;

	/** True only for refunds Seek may perform automatically; legacy refundDue rows stay manual. */
	@Prop({ default: false })
	autoRefund: boolean;

	@ApiProperty({ description: "Amount due back to the payer, in pence.", default: 0 })
	@Prop({ default: 0, min: 0 })
	refundAmount: number;

	@ApiProperty({ description: "Amount actually refunded, in pence.", default: 0 })
	@Prop({ default: 0, min: 0 })
	refundedAmount: number;

	@ApiProperty({ type: String, format: "date-time", nullable: true })
	@Prop({ type: Date, default: null })
	refundedAt: Date | null;

	@ApiProperty({ required: false, nullable: true, description: "Stripe refund id, or the simulated refund reference." })
	@Prop({ type: String, default: null })
	refundRef: string | null;

	/** Terminal Stripe failure/cancellation: do not retry automatically. */
	@Prop({ default: false })
	refundFailed: boolean;

	@ApiProperty({ type: String, format: "date-time", required: false, nullable: true, description: "When the landlord flagged this rent as late. Seek then reminds the tenant daily (14 days at most) until resolved." })
	@Prop({ type: Date, default: null })
	lateFlaggedAt?: Date | null;

	@ApiProperty({ type: String, format: "date-time", required: false, nullable: true })
	@Prop({ type: Date, default: null })
	lateResolvedAt?: Date | null;

	@ApiProperty({ enum: LateResolution, required: false, nullable: true, description: "RECEIVED: paid by bank transfer. DISMISSED: the landlord stopped the reminders." })
	@Prop({ type: String, enum: [...Object.values(LateResolution), null], default: null })
	lateResolution?: LateResolution | null;

	@ApiProperty({ type: String, format: "date-time", required: false, nullable: true, description: "When Seek escalated it (7 days flagged and unresolved)." })
	@Prop({ type: Date, default: null })
	lateEscalatedAt?: Date | null;

	@ApiProperty({ type: PaymentDispute, required: false, nullable: true })
	@Prop({ type: PaymentDisputeSchema, default: null })
	dispute?: PaymentDispute | null;
}

export const PaymentSchema = SchemaFactory.createForClass(Payment);

PaymentSchema.index({ tenant: 1, dueDate: 1 });
PaymentSchema.index({ landlord: 1, dueDate: 1 });
PaymentSchema.index({ tenancy: 1, tenant: 1, dueDate: 1 });
PaymentSchema.index({ status: 1, dueDate: 1 });
PaymentSchema.index({ providerRef: 1 }, { sparse: true });
PaymentSchema.index({ lateFlaggedAt: 1 }, { partialFilterExpression: { lateFlaggedAt: { $type: "date" } } });
PaymentSchema.index({ "dispute.proofKey": 1 }, { partialFilterExpression: { "dispute.proofKey": { $type: "string" } } });
PaymentSchema.index({ payoutStatus: 1, status: 1 }, { partialFilterExpression: { payoutStatus: "HELD" } });

import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { SchemaTypes, Types } from "mongoose";
import { ApplicationStage } from "./enums/application-stage.enum";

@Schema()
export class Application {
	@Prop({ type: SchemaTypes.ObjectId, auto: true })
	_id: Types.ObjectId;

	@Prop({ type: SchemaTypes.ObjectId, ref: "Listing" })
	listing: Types.ObjectId;

	@Prop({ type: SchemaTypes.ObjectId, ref: "Conversation" })
	conversation: Types.ObjectId;

	@Prop({ type: SchemaTypes.ObjectId, ref: "User" })
	landlord: Types.ObjectId;

	@Prop({ type: [{ type: SchemaTypes.ObjectId, ref: "User" }] })
	applicants: Types.ObjectId[];

	@Prop({ type: SchemaTypes.ObjectId })
	owner: Types.ObjectId;

	// New applications carry a stable key so concurrent/retried requests for the
	// same listing and owner resolve to one application. Sparse indexing keeps
	// existing records deployable while they are gradually reconciled.
	@Prop({ type: String })
	applicationKey?: string;

	// An invite is a capability: joining requires this secret, not merely the
	// application id, which is a route parameter and therefore not secret.
	// Stored as a digest and rotated whenever a new invite is shared.
	@Prop({ type: String })
	inviteTokenHash?: string;

	@Prop()
	inviteTokenExpires?: Date;

	@Prop({ default: Date.now, index: true })
	createdAt: Date;

	@Prop({ enum: ApplicationStage, default: ApplicationStage.NOT_SENT })
	stage: string;

	/** When the household sent the application to the landlord. */
	@Prop({ type: Date, default: null })
	sentAt?: Date | null;

	@Prop({ type: Date, default: null })
	viewingAt?: Date | null;

	/** When the landlord made an offer. */
	@Prop({ type: Date, default: null })
	offeredAt?: Date | null;

	/** The household must accept by this date; its length is defined in offer.ts. */
	@Prop({ type: Date, default: null })
	offerExpiresAt?: Date | null;

	/** When this household's last offer lapsed unanswered; it then waits behind households that never had one. */
	@Prop({ type: Date, default: null })
	offerExpiredAt?: Date | null;

	/** Holding deposit per room in whole pounds, copied from the listing when the offer is made. */
	@Prop({ type: Number, default: null })
	holdingDeposit?: number | null;

	/** Set when the sweep lapses the offer, cleared once its clean-up (refund flag, shares, deposits, notifications) all ran; the sweep retries until then. */
	@Prop({ type: Boolean, default: false })
	lapseCleanupPending?: boolean;

	@Prop({ type: String, default: null })
	rejectReason?: string | null;

	/** Set only when the landlord rejects (not by any automatic close): starts the reapply cooldown (reapply.ts). */
	@Prop({ type: Date, default: null })
	rejectedAt?: Date | null;
}

export const ApplicationSchema = SchemaFactory.createForClass(Application);

ApplicationSchema.index({ applicants: 1 });
ApplicationSchema.index({ applicationKey: 1 }, { unique: true, sparse: true });
// One open application per listing per student: backs the check-then-write guards in create() and join() against races.
// Only the stages a new or joined household passes through are indexed: closed ones (REJECTED, WITHDRAWN) stay as history,
// and an ACCEPTED/SIGNED one must drop out once its tenancy ends (a partial index can't see the tenancy), so a former tenant
// can apply again; create() and join() check a live ACCEPTED/SIGNED one themselves. Needs MongoDB 6.0+ ($in).
// A new name, because autoIndex never changes an existing index: ApplicationService.onModuleInit drops the earlier ones.
export const OPEN_PER_LISTING_INDEX = "listing_1_applicants_1_pending";
export const RETIRED_PER_LISTING_INDEXES = ["listing_1_applicants_1", "listing_1_applicants_1_open"];
ApplicationSchema.index({ listing: 1, applicants: 1 }, {
	unique: true,
	name: OPEN_PER_LISTING_INDEX,
	partialFilterExpression: { stage: { $in: [ApplicationStage.NOT_SENT, ApplicationStage.SENT, ApplicationStage.VIEWED, ApplicationStage.OFFERED] } },
});

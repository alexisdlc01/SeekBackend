import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { ApiProperty } from "@nestjs/swagger";
import { FilterQuery, Model, SchemaTypes, Types } from "mongoose";
import { Role } from "../auth/role.enum";
import {
	DepositScheme,
	DocumentSource,
	InventoryStage,
	TenancyDocumentType,
	TenancyStatus
} from "./tenancy.enums";

/** UK bank account tenants pay rent into. Only the landlord, their team, the tenancy's accepted tenants and Seek staff see it. */
@Schema({ _id: false })
export class BankTransferDetails {
	@ApiProperty({ maxLength: 70 })
	@Prop({ required: true, trim: true, maxlength: 70 })
	accountName: string;

	@ApiProperty({ example: "123456", description: "6 digits, no dashes." })
	@Prop({ required: true, match: /^\d{6}$/ })
	sortCode: string;

	@ApiProperty({ example: "12345678", description: "8 digits." })
	@Prop({ required: true, match: /^\d{8}$/ })
	accountNumber: string;
}
const BankTransferDetailsSchema = SchemaFactory.createForClass(BankTransferDetails);

/** A tenant's written agreement to the landlord's proposed end date. */
@Schema({ _id: false })
export class EndAcceptance {
	@ApiProperty({ type: String })
	@Prop({ type: SchemaTypes.ObjectId, ref: "User", required: true })
	tenant: Types.ObjectId;

	@ApiProperty({ type: String, format: "date-time" })
	@Prop({ required: true })
	at: Date;
}
const EndAcceptanceSchema = SchemaFactory.createForClass(EndAcceptance);

@Schema({ _id: true })
export class TenancyDocument {
	@ApiProperty({ type: String })
	_id?: Types.ObjectId;

	@ApiProperty({ enum: TenancyDocumentType })
	@Prop({ enum: TenancyDocumentType, required: true })
	type: TenancyDocumentType;

	@ApiProperty()
	@Prop({ required: true, trim: true })
	title: string;

	@ApiProperty()
	@Prop({ required: true })
	url: string;

	@ApiProperty({ required: false })
	@Prop()
	key?: string;

	@ApiProperty({ enum: DocumentSource })
	@Prop({ enum: DocumentSource, default: DocumentSource.UPLOAD })
	source: DocumentSource;

	@ApiProperty({ enum: InventoryStage, required: false })
	@Prop({ enum: InventoryStage })
	stage?: InventoryStage;

	@ApiProperty({ default: true, description: "False when a tenancy agreement came from a tenant-controlled mailbox and has not been confirmed by the landlord." })
	@Prop({ default: true })
	confirmedByLandlord?: boolean;

	@ApiProperty({ type: String, required: false, description: "Account that uploaded or imported the document." })
	@Prop({ type: SchemaTypes.ObjectId, ref: "User" })
	uploadedBy?: Types.ObjectId;

	@ApiProperty({ enum: Role, required: false, description: "Role of the uploader, used to distinguish tenant evidence from landlord documents." })
	@Prop({ enum: Role })
	uploaderRole?: Role;

	@ApiProperty({ type: String, format: "date-time" })
	@Prop({ default: Date.now })
	addedAt: Date;
}

export const TenancyDocumentSchema = SchemaFactory.createForClass(TenancyDocument);

export function isConfirmedTenancyAgreement(document: Pick<TenancyDocument, "type" | "confirmedByLandlord">) {
	return document.type === TenancyDocumentType.TENANCY_AGREEMENT && document.confirmedByLandlord !== false;
}

/** Legacy documents with no recorded uploader are not trusted as the landlord's official inventory. */
export function isOfficialInventory(document: Pick<TenancyDocument, "type" | "uploaderRole">) {
	return document.type === TenancyDocumentType.INVENTORY && document.uploaderRole !== undefined && document.uploaderRole !== Role.STUDENT;
}

/**
 * A let between a landlord and one household. Money is stored in pence.
 * `monthlyRent` and `depositAmount` are what EACH tenant pays.
 */
@Schema({ timestamps: true })
export class Tenancy {
	@ApiProperty({ type: String })
	@Prop({ type: SchemaTypes.ObjectId, auto: true })
	_id: Types.ObjectId;

	@ApiProperty({ type: String })
	@Prop({ type: SchemaTypes.ObjectId, ref: "Listing", required: true, index: true })
	listing: Types.ObjectId;

	@ApiProperty({ type: String })
	@Prop({ type: SchemaTypes.ObjectId, ref: "User", required: true, index: true })
	landlord: Types.ObjectId;

	@ApiProperty({ type: [String] })
	@Prop({ type: [{ type: SchemaTypes.ObjectId, ref: "User" }], default: [], index: true })
	tenants: Types.ObjectId[];

	@ApiProperty({
		type: [String],
		description: "Students invited to a hand-made tenancy who have not accepted yet. They move to tenants on accept."
	})
	@Prop({ type: [{ type: SchemaTypes.ObjectId, ref: "User" }], default: [], index: true })
	pendingTenants: Types.ObjectId[];

	@ApiProperty({ type: String, required: false, nullable: true })
	@Prop({ type: SchemaTypes.ObjectId, ref: "Application", default: null })
	application?: Types.ObjectId | null;

	@ApiProperty({ type: String, format: "date-time" })
	@Prop({ required: true })
	startDate: Date;

	@ApiProperty({ type: String, format: "date-time", nullable: true })
	@Prop({ type: Date, default: null })
	endDate?: Date | null;

	@ApiProperty({ description: "Rolling (periodic) tenancy, the default under the Renters' Rights Act." })
	@Prop({ default: true })
	periodic: boolean;

	@ApiProperty({ type: String, format: "date", nullable: true, description: "End date (exclusive London day) the tenants' notice asks for. It becomes endDate once every tenant has given notice for it." })
	@Prop({ type: Date, default: null })
	noticeEndDate?: Date | null;

	@ApiProperty({ type: [String], description: "Tenants who have given notice for noticeEndDate." })
	@Prop({ type: [{ type: SchemaTypes.ObjectId, ref: "User" }], default: [] })
	noticeFrom?: Types.ObjectId[];

	@ApiProperty({ type: String, nullable: true, description: "The tenant who first gave notice and chose the date." })
	@Prop({ type: SchemaTypes.ObjectId, ref: "User", default: null })
	noticeGivenBy?: Types.ObjectId | null;

	@ApiProperty({ type: String, format: "date-time", nullable: true, description: "When the notice took effect (every tenant had given it). Set together with endDate." })
	@Prop({ type: Date, default: null })
	noticeGivenAt?: Date | null;

	@ApiProperty({
		type: String,
		format: "date",
		nullable: true,
		description: "End date (exclusive London day) the landlord proposed. It is only a proposal: the tenancy ends on it once every tenant accepts (POST /tenancies/:id/notice with this date)."
	})
	@Prop({ type: Date, default: null })
	endProposedDate?: Date | null;

	@ApiProperty({ type: String, format: "date-time", nullable: true, description: "When the landlord proposed endProposedDate." })
	@Prop({ type: Date, default: null })
	endProposedAt?: Date | null;

	@ApiProperty({ type: [EndAcceptance], description: "Tenants who accepted endProposedDate, and when (their written agreement)." })
	@Prop({ type: [EndAcceptanceSchema], default: [] })
	endAcceptedBy?: EndAcceptance[];

	@ApiProperty({ type: String, format: "date-time", nullable: true, description: "When the last tenant accepted endProposedDate and it became endDate. Null while the proposal is pending." })
	@Prop({ type: Date, default: null })
	endAgreedAt?: Date | null;

	@ApiProperty({ description: "Rent per tenant per month, in pence." })
	@Prop({ required: true, min: 0 })
	monthlyRent: number;

	@ApiProperty({ description: "Deposit per tenant, in pence." })
	@Prop({ default: 0, min: 0 })
	depositAmount: number;

	@ApiProperty({ type: Number, nullable: true, description: "Energy fair-use allowance for the whole household, in pence per month. Usage above it is split between the tenants." })
	@Prop({ type: Number, default: null, min: 0 })
	energyAllowance: number | null;

	@ApiProperty({ enum: DepositScheme, nullable: true })
	@Prop({ type: String, enum: [...Object.values(DepositScheme), null], default: null })
	depositScheme: DepositScheme | null;

	@ApiProperty({ required: false })
	@Prop({ trim: true })
	depositReference?: string;

	@ApiProperty({ type: String, format: "date-time", nullable: true })
	@Prop({ type: Date, default: null })
	depositProtectedAt: Date | null;

	@ApiProperty({
		type: String,
		format: "date-time",
		nullable: true,
		description: "When the deposit reached the landlord. It must be protected within 30 days of this date."
	})
	@Prop({ type: Date, default: null })
	depositReceivedAt?: Date | null;

	@ApiProperty({ description: "Tenants may pay the deposit by card in Seek. Off: bank transfer only, which the landlord confirms." })
	@Prop({ default: true })
	depositByCard: boolean;

	@ApiProperty({ required: false, maxLength: 1000, description: "Instructions for paying this tenancy by bank transfer." })
	@Prop({ trim: true, maxlength: 1000 })
	bankTransferInstructions?: string;

	@ApiProperty({ type: BankTransferDetails, required: false, nullable: true, description: "Account to pay rent into by bank transfer. Hidden from anyone but the landlord, their team, accepted tenants and Seek staff." })
	@Prop({ type: BankTransferDetailsSchema, default: null })
	bankTransfer?: BankTransferDetails | null;

	@ApiProperty({
		type: String,
		format: "date-time",
		nullable: true,
		description: "When the landlord gave tenants the deposit's prescribed information."
	})
	@Prop({ type: Date, default: null })
	prescribedInfoSentAt?: Date | null;

	@ApiProperty({ type: [TenancyDocument] })
	@Prop({ type: [TenancyDocumentSchema], default: [] })
	documents: TenancyDocument[];

	@ApiProperty({ enum: TenancyStatus })
	@Prop({ enum: TenancyStatus, default: TenancyStatus.ACTIVE, index: true })
	status: TenancyStatus;

	@ApiProperty({ type: String, format: "date-time", nullable: true, description: "Set (with status ENDED) when the tenancy was called off before every invitee accepted: it never started." })
	@Prop({ type: Date, default: null })
	cancelledAt?: Date | null;

	@ApiProperty({ type: String, format: "date-time" })
	createdAt?: Date;
}

export const TenancySchema = SchemaFactory.createForClass(Tenancy);

// One tenancy per approved application, so approving twice is harmless.
TenancySchema.index(
	{ application: 1 },
	{ unique: true, partialFilterExpression: { application: { $type: "objectId" } } }
);

/** Applications whose tenancy has ended: their let is over, so they no longer keep the listing off the market. */
export async function endedTenancyApplications(tenancyModel: Model<Tenancy>, filter: FilterQuery<Tenancy> = {}): Promise<Types.ObjectId[]> {
	return (await tenancyModel.distinct("application", { ...filter, status: TenancyStatus.ENDED }).exec()).filter(Boolean) as Types.ObjectId[];
}

/**
 * Listings let by a tenancy created by hand (no application) that is pending or running: off the market like an
 * accepted application. A cancelled one (ENDED + cancelledAt) or an ended one never counts. A future start counts
 * too, as an application accepted for next year does.
 */
export async function manualLetListingIds(tenancyModel: Model<Tenancy>, filter: FilterQuery<Tenancy> = {}): Promise<Types.ObjectId[]> {
	return tenancyModel.distinct("listing", {
		...filter,
		application: null,
		cancelledAt: null,
		status: { $in: [TenancyStatus.PENDING_ACCEPTANCE, TenancyStatus.ACTIVE] }
	}).exec();
}

import {
	BadRequestException,
	ConflictException,
	ForbiddenException,
	Injectable,
	Logger,
	NotFoundException
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { ConfigService } from "@nestjs/config";
import { Contract, ContractStatus } from "../contracts/contract.schema";
import { Model, Types } from "mongoose";
import { Tenancy, TenancyDocument } from "./tenancy.schema";
import { DepositScheme, DocumentSource, InventoryStage, schemesForNation, TenancyDocumentType, TenancyStatus } from "./tenancy.enums";
import { Listing } from "../listings/listings.schema";
import { User } from "../users/users.schema";
import { Role } from "../auth/role.enum";
import { CreateTenancyDto } from "./dto/create-tenancy.dto";
import { DepositReceivedDto, PrescribedInfoDto, UpdateDepositDto } from "./dto/update-deposit.dto";
import { AddTenancyDocumentDto } from "./dto/add-tenancy-document.dto";
import { UpdateBankTransferInstructionsDto } from "./dto/update-bank-transfer-instructions.dto";
import { depositCapName, depositCapPence, depositCapWeeks, listingCompliance, listingDepositCompliance, sortCompliance, tenancyCompliance, tenancyHomeRentPence } from "./compliance";
import { RentScheduleService } from "../payments/rent-schedule.service";
import { NotificationsService } from "../notifications/notifications.service";
import { Payment } from "../payments/payment.schema";
import { PaymentKind, PaymentStatus, RENT_KIND } from "../payments/payment.enums";
import { addMonths, computeFee, earlyEndRefundAmount, hasFixedTerms, startOfUtcDay } from "../payments/schedule";
import { closeStripeCharge, notifyHoldingRefund, refundPayment, refundsAutomatically } from "../payments/refund";
import { NotificationKind } from "../notifications/notification-kind.enum";
import { notificationTarget, NotificationTargetKind } from "../notifications/links";
import { isKeyOwnedBy } from "../upload/object-key";
import { Application } from "../application/application.schema";
import { ApplicationStage } from "../application/enums/application-stage.enum";
import { Nation } from "../listings/enums/nation.enum";
import { MailService } from "../auth/mail.service";

export const TENANCY_LISTING_FIELDS =
	"propertyTitle streetAddress cityTown postcodeZIP photos location nation billsIncluded numOfPeople bedroomsCount monthlyRent securityDeposit holdingDeposit gasSafetyExpiry eicrExpiry epcExpiry hmoLicenceExpiry licenceNumber";
const LANDLORD_FIELDS = "name email companyName profilePicUrl registrations";
const TENANT_FIELDS = "name email profilePicUrl universityDetails";
// An invite is not consent: contact details only once the student has accepted.
const PENDING_TENANT_FIELDS = "name profilePicUrl";

/** Refuses a deposit date in the future (5 minutes of clock drift allowed). */
function notInFuture(date: Date, what: string, now: Date = new Date()): Date {
	if (date.getTime() > now.getTime() + 5 * 60_000) {
		throw new BadRequestException(`The ${what} can't be in the future.`);
	}
	return date;
}

/** When the deposit was received. Never in the future: that would push back the 30-day protection deadline. */
export function depositReceivedDate(value?: string, now: Date = new Date()): Date {
	return notInFuture(value ? new Date(value) : now, "deposit received date", now);
}

/** The first rent day (start date + whole months) on or after `from`. */
export function nextRentDay(startDate: Date, from: Date) {
	const anchor = startOfUtcDay(new Date(startDate));
	let months = 1;
	while (addMonths(anchor, months) < from) months += 1;
	return addMonths(anchor, months);
}

/**
 * Earliest end date (exclusive London day) a tenant's notice given `today` can ask for. England: two months,
 * ending with a rent period. Scotland: 28 days. Wales: four weeks. Northern Ireland: four weeks (periodic).
 */
export function earliestNoticeEnd(nation: Nation, startDate: Date, today: Date) {
	return nation === Nation.ENGLAND ? nextRentDay(startDate, addMonths(today, 2)) : new Date(today.getTime() + 28 * 86_400_000);
}

/**
 * The period a tenancy made from an application gets: the listing's availability, never starting in the past.
 * Refuses (409) once the availability has ended, else the tenancy would end before it starts and schedule no rent.
 * Outside Northern Ireland availableUntil is only when the landlord hopes to get the home back, never an end date.
 */
export function applicationTenancyPeriod(listing: Pick<Listing, "availableFrom" | "availableUntil" | "nation">, now = new Date()) {
	const future = listing.availableFrom && new Date(listing.availableFrom) > now ? new Date(listing.availableFrom) : null;
	const until = listing.availableUntil ? new Date(listing.availableUntil) : null;
	if (until && until <= (future ?? now)) {
		throw new ConflictException("This listing's availability has ended. The landlord needs to update its 'available until' date before the tenancy can be agreed.");
	}
	// Starting now: anchor on the London day at midnight UTC, like every other tenancy date.
	return { startDate: future ?? londonCalendarDay(now), endDate: hasFixedTerms(listing.nation) ? until : null };
}

type Viewer = Pick<User, "_id" | "role">;

/** "16 January 2027" for a London calendar day stored at 00:00 UTC. */
const londonDay = (date: Date) => date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** Types only a tenant's own paperwork can carry; the rest are the landlord's word (agreement, certificates). */
export const TENANT_DOCUMENT_TYPES = new Set([TenancyDocumentType.COUNCIL_TAX_EXEMPTION, TenancyDocumentType.INVENTORY, TenancyDocumentType.OTHER]);

export type TenancyLean = Tenancy & { _id: Types.ObjectId };

function idOf(value: unknown): string {
	if (value && typeof value === "object" && "_id" in (value as object)) {
		return String((value as { _id: unknown })._id);
	}
	return String(value);
}

export function isTenancyMember(tenancy: Pick<Tenancy, "landlord" | "tenants">, userId: string) {
	return (
		idOf(tenancy.landlord) === userId ||
		(tenancy.tenants ?? []).some(tenant => idOf(tenant) === userId)
	);
}

export function isTenant(tenancy: Pick<Tenancy, "tenants">, userId: string) {
	return (tenancy.tenants ?? []).some(tenant => idOf(tenant) === userId);
}

/** Bank details are for the landlord, accepted tenants and Seek staff: never an invitee, nor a team member acting for the landlord. */
export function withoutBankDetailsFor<T extends Pick<Tenancy, "landlord" | "tenants">>(tenancy: T, viewer: Viewer): T {
	const member = Boolean((viewer as Viewer & { actingMember?: unknown }).actingMember);
	if (!member && (viewer.role === Role.SUPERUSER || isTenancyMember(tenancy, viewer._id.toString()))) return tenancy;
	const { bankTransfer: _bankTransfer, bankTransferInstructions: _instructions, ...rest } = tenancy as T & Pick<Tenancy, "bankTransfer" | "bankTransferInstructions">;
	return rest as T;
}

@Injectable()
export class TenanciesService {
	private readonly logger = new Logger(TenanciesService.name);

	constructor(
		@InjectModel(Tenancy.name) private readonly tenancyModel: Model<Tenancy>,
		@InjectModel(Listing.name) private readonly listingModel: Model<Listing>,
		@InjectModel(User.name) private readonly userModel: Model<User>,
		@InjectModel(Application.name) private readonly applicationModel: Model<Application>,
		@InjectModel(Contract.name) private readonly contractModel: Model<Contract>,
		private readonly rentSchedule: RentScheduleService,
		private readonly notifications: NotificationsService,
		@InjectModel(Payment.name) private readonly paymentModel: Model<Payment>,
		private readonly config: ConfigService,
		private readonly mail?: MailService
	) {}

	/** Loads a tenancy the viewer belongs to (landlord, tenant or Seek staff). */
	async findForMember(id: string, viewer: Viewer): Promise<TenancyLean> {
		const tenancy = await this.findRaw(id);
		if (viewer.role !== Role.SUPERUSER && !isTenancyMember(tenancy, viewer._id.toString())) {
			throw new ForbiddenException("You are not part of this tenancy.");
		}
		return tenancy;
	}

	async findForLandlord(id: string, viewer: Viewer): Promise<TenancyLean> {
		const tenancy = await this.findRaw(id);
		if (tenancy.landlord.toString() !== viewer._id.toString()) {
			throw new ForbiddenException("Only the landlord of this tenancy can do that.");
		}
		return tenancy;
	}

	async findForTenant(id: string, viewer: Viewer): Promise<TenancyLean> {
		const tenancy = await this.findRaw(id);
		if (!isTenant(tenancy, viewer._id.toString())) {
			throw new ForbiddenException("Only a tenant of this tenancy can do that.");
		}
		return tenancy;
	}

	/** Tenancies the student lives in, plus ones they are invited to and have not accepted yet. */
	async listMine(userId: string) {
		const id = new Types.ObjectId(userId);
		const tenancies = await this.populated({ $or: [{ tenants: id }, { pendingTenants: id }], cancelledAt: null });
		return tenancies.map(tenancy => withoutBankDetailsFor(tenancy, { _id: id, role: Role.STUDENT }));
	}

	async listForLandlord(userId: string, viewer?: Viewer) {
		const tenancies = await this.populated({ landlord: new Types.ObjectId(userId), cancelledAt: null });
		return viewer ? tenancies.map(tenancy => withoutBankDetailsFor(tenancy, viewer)) : tenancies;
	}

	async getDetail(id: string, viewer: Viewer) {
		const raw = await this.findRaw(id);
		const invited = (raw.pendingTenants ?? []).some(tenant => idOf(tenant) === viewer._id.toString());
		if (!invited) await this.findForMember(id, viewer);
		const [tenancy] = await this.populated({ _id: new Types.ObjectId(id) });
		return tenancy && withoutBankDetailsFor(tenancy, viewer);
	}

	async create(dto: CreateTenancyDto, landlord: Viewer) {
		const listing = await this.listingModel.findById(dto.listing).lean().exec();
		if (!listing) throw new NotFoundException("Listing not found.");
		if (listing.landlord.toString() !== landlord._id.toString()) {
			throw new ForbiddenException("You can only create tenancies for your own listings.");
		}

		// From an application, the tenants are its applicants: never a list the client sends.
		let tenantIds: string[];
		if (dto.application) {
			const application = await this.applicationModel.findById(dto.application).lean().exec();
			if (!application) throw new NotFoundException("Application not found.");
			const appListing = await this.listingModel.findById(application.listing, { landlord: 1 }).lean().exec();
			if (!appListing || appListing.landlord.toString() !== landlord._id.toString()) {
				throw new ForbiddenException("You can only create tenancies from applications to your own listings.");
			}
			if (application.listing.toString() !== listing._id.toString()) {
				throw new BadRequestException("This application is for a different listing.");
			}
			if (application.stage !== ApplicationStage.ACCEPTED) {
				throw new BadRequestException("Only an accepted application can become a tenancy.");
			}
			if (await this.tenancyModel.exists({ application: application._id })) {
				throw new ConflictException("This application already has a tenancy.");
			}
			tenantIds = [...new Set(application.applicants.map(id => id.toString()))];
		} else {
			tenantIds = [...new Set(dto.tenants ?? [])];
			if (tenantIds.length === 0) {
				throw new BadRequestException("Invite at least one student, or create the tenancy from an application.");
			}
		}
		const students = await this.userModel.countDocuments({
			_id: { $in: tenantIds.map(id => new Types.ObjectId(id)) },
			role: Role.STUDENT
		});
		if (students !== tenantIds.length) {
			throw new BadRequestException("Every tenant must be a Seek student account.");
		}
		// Outside Northern Ireland a date picked in advance can't end the tenancy, so it is not kept.
		const fixedTerm = hasFixedTerms(listing.nation);
		const endDate = fixedTerm && dto.endDate ? new Date(dto.endDate) : null;
		await this.assertNoCurrentTenancy(tenantIds, { startDate: new Date(dto.startDate), endDate });
		const manual = !dto.application;

		const depositAmount = dto.depositAmount ?? 0;
		this.assertDepositWithinCap(depositAmount, dto.monthlyRent, listing.nation, dto.monthlyRent * tenantIds.length);
		this.assertSchemeForNation(dto.depositScheme, listing.nation);
		if (endDate && endDate <= new Date(dto.startDate)) {
			throw new BadRequestException("The end date must be after the start date.");
		}

		const tenancy = await this.tenancyModel.create({
			listing: listing._id,
			landlord: landlord._id,
			// A hand-made tenancy only invites: students join (and rent is scheduled) when they accept.
			tenants: manual ? [] : tenantIds.map(id => new Types.ObjectId(id)),
			pendingTenants: manual ? tenantIds.map(id => new Types.ObjectId(id)) : [],
			status: manual ? TenancyStatus.PENDING_ACCEPTANCE : TenancyStatus.ACTIVE,
			application: dto.application ? new Types.ObjectId(dto.application) : null,
			startDate: new Date(dto.startDate),
			endDate,
			periodic: fixedTerm ? dto.periodic ?? !endDate : true,
			monthlyRent: dto.monthlyRent,
			depositAmount,
			energyAllowance: dto.energyAllowance ?? null,
			depositScheme: dto.depositScheme ?? null,
			depositReference: dto.depositReference,
			depositReceivedAt: dto.depositReceivedAt ? depositReceivedDate(dto.depositReceivedAt) : null,
			bankTransferInstructions: dto.bankTransferInstructions?.trim(),
			// A future date would mark the deposit protected and silence the 30-day protection alert.
			depositProtectedAt: dto.depositProtectedAt ? notInFuture(new Date(dto.depositProtectedAt), "deposit protection date") : null
		});
		if (manual) {
			await this.notifyInvited(tenancy.toObject() as TenancyLean, listing);
		} else {
			await this.afterCreate(tenancy.toObject() as TenancyLean, listing);
		}
		return this.getDetail(tenancy._id.toString(), landlord);
	}

	/**
	 * An invited student accepts a hand-made tenancy. When the last one accepts
	 * the tenancy becomes ACTIVE and rent is scheduled for everyone.
	 */
	async accept(id: string, student: Viewer) {
		const tenancy = await this.findRaw(id);
		const studentId = new Types.ObjectId(student._id.toString());
		if (isTenant(tenancy, studentId.toString())) return this.getDetail(id, student);
		if (!(tenancy.pendingTenants ?? []).some(tenant => idOf(tenant) === studentId.toString())) {
			throw new ForbiddenException("You have not been invited to this tenancy.");
		}
		if (tenancy.status !== TenancyStatus.PENDING_ACCEPTANCE || tenancy.cancelledAt) {
			throw new ConflictException("This tenancy was cancelled.");
		}
		await this.assertNoCurrentTenancy([studentId], tenancy, tenancy._id);
		// The status filter lets a cancel or decline that lands first win over this accept.
		const joined = await this.tenancyModel.updateOne(
			{ _id: tenancy._id, status: TenancyStatus.PENDING_ACCEPTANCE, cancelledAt: null, pendingTenants: studentId },
			{ $pull: { pendingTenants: studentId }, $addToSet: { tenants: studentId } }
		);
		if (joined.modifiedCount === 0) throw new ConflictException("This tenancy was cancelled.");
		// Only the request that empties the invite list activates the tenancy.
		const activated = await this.tenancyModel
			.findOneAndUpdate(
				{ _id: tenancy._id, status: TenancyStatus.PENDING_ACCEPTANCE, pendingTenants: { $size: 0 } },
				{ $set: { status: TenancyStatus.ACTIVE } },
				{ new: true }
			)
			.lean()
			.exec();
		if (activated) {
			const listing = await this.listingModel.findById(activated.listing).lean().exec();
			if (listing) await this.afterCreate(activated as TenancyLean, listing);
			// The contract can only be sent once the tenancy is ACTIVE: tell the landlord it is.
			await this.notifications.notify({
				user: activated.landlord,
				kind: NotificationKind.TENANCY_CREATED,
				title: `Every tenant accepted ${listing?.propertyTitle || listing?.streetAddress || "your tenancy"}`,
				body: "The tenancy is active. You can now send the contract.",
				...notificationTarget("landlord", NotificationTargetKind.TENANCY, activated._id),
				dedupeKey: `tenancy-active:${activated._id.toString()}`
			});
		}
		return this.getDetail(id, student);
	}

	/** The landlord calls off a hand-made tenancy before every invitee has accepted. 409 once it is active. */
	async cancel(id: string, landlord: Viewer) {
		const tenancy = await this.findForLandlord(id, landlord);
		const cancelled = await this.callOff(tenancy._id, {});
		if (!cancelled) throw new ConflictException("Only a tenancy still waiting for its tenants can be cancelled.");
		const title = await this.titleOf(cancelled);
		await this.notifications.notifyMany(
			[...(cancelled.tenants ?? []), ...(cancelled.pendingTenants ?? [])].map(tenant => ({
				user: tenant,
				kind: NotificationKind.TENANCY_ENDED,
				title: `Your landlord cancelled the tenancy at ${title}`,
				body: "It never started: no rent is due for it.",
				...notificationTarget("student", NotificationTargetKind.TENANCY),
				dedupeKey: `tenancy-cancelled:${cancelled._id.toString()}:${tenant.toString()}`
			}))
		);
		return this.getDetail(id, landlord);
	}

	/**
	 * An invited student declines. The household no longer matches what the landlord set up, so the whole
	 * invitation is called off: keeping it would leave it stuck, or start it for fewer tenants than the landlord
	 * agreed to (and a landlord can't end a tenancy alone). The landlord can set up a new one.
	 */
	async decline(id: string, student: Viewer) {
		const tenancy = await this.findRaw(id);
		const studentId = new Types.ObjectId(student._id.toString());
		if (!(tenancy.pendingTenants ?? []).some(tenant => idOf(tenant) === studentId.toString())) {
			throw new ForbiddenException("You have not been invited to this tenancy.");
		}
		const cancelled = await this.callOff(tenancy._id, { pendingTenants: studentId });
		if (!cancelled) throw new ConflictException("This tenancy is no longer waiting for your answer.");
		const [title, who] = await Promise.all([
			this.titleOf(cancelled),
			this.userModel.findById(studentId, { name: 1 }).lean().exec()
		]);
		const name = who?.name || "An invited student";
		await this.notifications.notify({
			user: cancelled.landlord,
			kind: NotificationKind.TENANCY_ENDED,
			title: `${name} declined the tenancy at ${title}`,
			body: "The tenancy was cancelled. Set up a new one for the students who are moving in.",
			...notificationTarget("landlord", NotificationTargetKind.TENANCY),
			dedupeKey: `tenancy-cancelled:${cancelled._id.toString()}`
		});
		await this.notifications.notifyMany(
			[...(cancelled.tenants ?? []), ...(cancelled.pendingTenants ?? [])]
				.filter(tenant => !tenant.equals(studentId))
				.map(tenant => ({
					user: tenant,
					kind: NotificationKind.TENANCY_ENDED,
					title: `The tenancy at ${title} was cancelled`,
					body: `${name} declined it. Your landlord can set up a new one.`,
					...notificationTarget("student", NotificationTargetKind.TENANCY),
					dedupeKey: `tenancy-cancelled:${cancelled._id.toString()}:${tenant.toString()}`
				}))
		);
		return this.getDetail(id, student);
	}

	/**
	 * An account closes while tenancies it is part of still wait on invites: they can never activate, so they are called off
	 * (cancelledAt, as cancel/decline) and everyone else in them is told.
	 */
	async callOffForDeletedAccount(userId: Types.ObjectId) {
		const pending = await this.tenancyModel
			.find({ status: TenancyStatus.PENDING_ACCEPTANCE, $or: [{ tenants: userId }, { pendingTenants: userId }, { landlord: userId }] })
			.select("_id")
			.lean()
			.exec();
		for (const { _id } of pending) {
			const cancelled = await this.callOff(_id, {});
			if (!cancelled) continue;
			const title = await this.titleOf(cancelled);
			const byLandlord = cancelled.landlord.equals(userId);
			if (!byLandlord) {
				await this.notifications.notify({
					user: cancelled.landlord,
					kind: NotificationKind.TENANCY_ENDED,
					title: `The tenancy at ${title} was cancelled`,
					body: "An invited student closed their Seek account. Set up a new one for the students who are moving in.",
					...notificationTarget("landlord", NotificationTargetKind.TENANCY),
					dedupeKey: `tenancy-cancelled:${cancelled._id.toString()}`
				});
			}
			await this.notifications.notifyMany(
				[...(cancelled.tenants ?? []), ...(cancelled.pendingTenants ?? [])]
					.filter(tenant => !tenant.equals(userId))
					.map(tenant => ({
						user: tenant,
						kind: NotificationKind.TENANCY_ENDED,
						title: `The tenancy at ${title} was cancelled`,
						body: byLandlord
							? "Your landlord closed their Seek account. It never started: no rent is due for it."
							: "A housemate closed their Seek account. Your landlord can set up a new one.",
						...notificationTarget("student", NotificationTargetKind.TENANCY),
						dedupeKey: `tenancy-cancelled:${cancelled._id.toString()}:${tenant.toString()}`
					}))
			);
		}
	}

	/** ENDED + cancelledAt, only while still PENDING_ACCEPTANCE: no rent or contract can exist yet. Null if it was not pending. */
	private async callOff(id: Types.ObjectId, extra: Record<string, unknown>) {
		return this.tenancyModel
			.findOneAndUpdate(
				{ _id: id, status: TenancyStatus.PENDING_ACCEPTANCE, ...extra },
				{ $set: { status: TenancyStatus.ENDED, cancelledAt: new Date() } },
				{ new: true }
			)
			.lean()
			.exec() as Promise<TenancyLean | null>;
	}

	private async titleOf(tenancy: TenancyLean) {
		const listing = await this.listingModel.findById(tenancy.listing, { propertyTitle: 1, streetAddress: 1 }).lean().exec();
		return listing?.propertyTitle || listing?.streetAddress || "the home";
	}

	/**
	 * Turns an approved application into a tenancy. Each member pays an equal
	 * share of the listing's whole-property rent and deposit. Idempotent.
	 */
	async createFromApplication(application: {
		_id: Types.ObjectId;
		listing: Types.ObjectId;
		landlord: Types.ObjectId;
		applicants: Types.ObjectId[];
	}): Promise<TenancyLean> {
		const existing = await this.tenancyModel
			.findOne({ application: application._id })
			.lean()
			.exec();
		if (existing) return existing as TenancyLean;

		const listing = await this.listingModel.findById(application.listing).lean().exec();
		if (!listing) throw new NotFoundException("Listing not found.");
		const { startDate, endDate } = applicationTenancyPeriod(listing);
		try {
			await this.assertNoCurrentTenancy(application.applicants, { startDate, endDate });
		} catch (error) {
			// A concurrent call (double tap, two housemates) created this application's tenancy since the lookup above: that is the clash.
			const winner = error instanceof ConflictException
				? await this.tenancyModel.findOne({ application: application._id }).lean().exec()
				: null;
			if (winner) return winner as TenancyLean;
			throw error;
		}
		const people =Math.max(1, application.applicants.length);
		// Listings store whole-property pounds; tenancies store pence per tenant, rounded down so no student pays more than their share.
		// shortcut: one share for all, so the household pays up to (people - 1)p under the listing (£1000/3 = 3 × £333.33); store per-tenant shares (splitPence) if landlords notice.
		const monthlyRent = Math.floor(Math.round((listing.monthlyRent ?? 0) * 100) / people);
		const share = Math.floor(Math.round((listing.securityDeposit ?? 0) * 100) / people);
		const listingWithinCap = monthlyRent > 0 && !listingDepositCompliance(listing).some(item => item.kind === "LISTING_DEPOSIT_OVER_CAP");
		// A lawful listing deposit can land 1p over the cap on the rounded-down rent share: a rounding artefact, trimmed.
		// The listing's whole rent picks five or six weeks, so rounding the shares down never drops a £50,000 home to five.
		const depositAmount = listingWithinCap ? Math.min(share, depositCapPence(monthlyRent, listing.nation, Math.round((listing.monthlyRent ?? 0) * 100))) : share;

		try {
			const tenancy = await this.tenancyModel.create({
				listing: listing._id,
				landlord: application.landlord ?? listing.landlord,
				tenants: application.applicants,
				application: application._id,
				startDate,
				endDate,
				periodic: !endDate,
				monthlyRent,
				depositAmount
			});
			const value = tenancy.toObject() as TenancyLean;
			await this.afterCreate(value, listing);
			return value;
		} catch (error) {
			if ((error as { code?: number })?.code === 11000) {
				const winner = await this.tenancyModel
					.findOne({ application: application._id })
					.lean()
					.exec();
				if (winner) return winner as TenancyLean;
			}
			throw error;
		}
	}

	/**
	 * Seek allows one tenancy at a time: a student can't be a tenant of two ACTIVE or
	 * PENDING_ACCEPTANCE tenancies whose [startDate, endDate) overlap (no endDate = open-ended).
	 * An open-ended one only clashes with a period starting before the tenant's notice could end it (earliestNoticeEnd from today, or from move-in if later outside England:
	 * 28 days in Scotland/Wales/NI, two months ending on a rent day in England), or before a notice already given ends it.
	 * Next year's home, starting on or after this one ends, is fine. An invite alone doesn't count.
	 * `when` is the new tenancy's period, or the listing an application tenancy will let
	 * (period derived as in createFromApplication); unknown listing = any current tenancy blocks.
	 * shortcut: check-then-write, so two accepts landing in the same few ms can still both pass;
	 * upgrade to a Mongo transaction (needs a replica set) if double bookings show up.
	 */
	async assertNoCurrentTenancy(
		studentIds: Array<Types.ObjectId | string>,
		when: { startDate: Date; endDate?: Date | null } | Types.ObjectId | null | undefined,
		exceptTenancy?: Types.ObjectId
	) {
		if (studentIds.length === 0) return;
		let period = when instanceof Types.ObjectId ? undefined : when;
		if (when instanceof Types.ObjectId) {
			const listing = await this.listingModel.findById(when, { availableFrom: 1, availableUntil: 1, nation: 1 }).lean().exec();
			if (listing) period = applicationTenancyPeriod(listing);
		}
		const others = await this.tenancyModel
			.find(
				{
					tenants: { $in: studentIds.map(id => new Types.ObjectId(id.toString())) },
					status: { $in: [TenancyStatus.ACTIVE, TenancyStatus.PENDING_ACCEPTANCE] },
					...(exceptTenancy ? { _id: { $ne: exceptTenancy } } : {}),
					...(period
						? { ...(period.endDate ? { startDate: { $lt: period.endDate } } : {}), $or: [{ endDate: { $gt: period.startDate } }, { endDate: null }] }
						: {})
				},
				{ startDate: 1, endDate: 1, noticeEndDate: 1, listing: 1 }
			)
			.populate({ path: "listing", select: "nation" })
			.lean()
			.exec();
		const today = londonCalendarDay();
		const clash = others.some(other => {
			if (!period || other.endDate) return true;
			// Open-ended: fine only if the new home starts once a notice given today (or the one already given) can end it.
			const nation = (other.listing as unknown as Pick<Listing, "nation"> | null)?.nation ?? Nation.ENGLAND;
			const start = new Date(other.startDate);
			// Outside England the 28 days run from today, but no notice can end a tenancy before it starts (Scotland s.48,
			// Wales refuses an end on or before the start day): count them from move-in when it is still ahead.
			const from = nation !== Nation.ENGLAND && start > today ? start : today;
			const free = Math.min(
				earliestNoticeEnd(nation, start, from).getTime(),
				other.noticeEndDate ? new Date(other.noticeEndDate).getTime() : Infinity
			);
			return !(new Date(period.startDate).getTime() >= free); // a missing start date still blocks
		});
		if (clash) {
			throw new ConflictException(
				`${studentIds.length === 1 ? "This student" : "A student in this household"} already has a tenancy for these dates. Seek allows one tenancy at a time.`
			);
		}
	}

	async updateDeposit(id: string, dto: UpdateDepositDto, landlord: Viewer) {
		const tenancy = await this.findForLandlord(id, landlord);
		const depositAmount = dto.depositAmount ?? tenancy.depositAmount;
		// Seek's agreement prints the amount live, so changing it once anyone signed would rewrite what they signed.
		if (
			depositAmount !== tenancy.depositAmount &&
			(await this.contractModel.exists({
				tenancy: tenancy._id,
				templateKind: { $exists: true, $ne: null },
				$or: [{ status: ContractStatus.SIGNED }, { "signatures.0": { $exists: true } }]
			}))
		) {
			throw new ConflictException("A tenant has already signed the agreement, so the deposit amount can no longer change.");
		}
		const listing = await this.listingModel.findById(tenancy.listing, { nation: 1 }).lean().exec();
		// Only a new amount is checked: recording protection of the deposit already taken is never blocked.
		if (dto.depositAmount !== undefined && dto.depositAmount !== tenancy.depositAmount) {
			this.assertDepositWithinCap(depositAmount, tenancy.monthlyRent, listing?.nation, tenancyHomeRentPence(tenancy));
		}
		this.assertSchemeForNation(dto.depositScheme, listing?.nation);
		await this.tenancyModel.updateOne(
			{ _id: tenancy._id },
			{
				$set: {
					depositScheme: dto.depositScheme,
					depositReference: dto.depositReference.trim(),
					// Only the scheme's confirmation date counts: defaulting to today would hide the 30-day protection deadline.
					...(dto.depositProtectedAt ? { depositProtectedAt: notInFuture(new Date(dto.depositProtectedAt), "deposit protection date") } : {}),
					depositAmount,
					...(dto.energyAllowance !== undefined ? { energyAllowance: dto.energyAllowance } : {}),
					...(dto.depositReceivedAt ? { depositReceivedAt: depositReceivedDate(dto.depositReceivedAt) } : {})
				}
			}
		);
		await this.syncDepositRows(tenancy._id, Boolean(dto.depositReceivedAt));
		return this.getDetail(id, landlord);
	}

	async updateEnergyAllowance(id: string, energyAllowance: number | null, landlord: Viewer) {
		const tenancy = await this.findForLandlord(id, landlord);
		await this.tenancyModel.updateOne({ _id: tenancy._id }, { $set: { energyAllowance } });
		return this.getDetail(id, landlord);
	}

	async updateBankTransferInstructions(id: string, dto: UpdateBankTransferInstructionsDto, landlord: Viewer) {
		const tenancy = await this.findForLandlord(id, landlord);
		const set: Record<string, unknown> = {};
		if (dto.bankTransferInstructions !== undefined) set.bankTransferInstructions = dto.bankTransferInstructions.trim();
		if (dto.depositByCard !== undefined) set.depositByCard = dto.depositByCard;
		if (dto.bankTransfer !== undefined) {
			set.bankTransfer = dto.bankTransfer && {
				accountName: dto.bankTransfer.accountName,
				sortCode: dto.bankTransfer.sortCode,
				accountNumber: dto.bankTransfer.accountNumber
			};
		}
		if (Object.keys(set).length > 0) await this.tenancyModel.updateOne({ _id: tenancy._id }, { $set: set }, { runValidators: true });
		const account = (bank?: { accountName?: string; sortCode?: string; accountNumber?: string } | null) =>
			bank ? [bank.accountName, bank.sortCode, bank.accountNumber].join("|") : "";
		const accountChanged = "bankTransfer" in set && account(set.bankTransfer as typeof tenancy.bankTransfer) !== account(tenancy.bankTransfer);
		// The free-text note can carry bank details too.
		const noteChanged = "bankTransferInstructions" in set && set.bankTransferInstructions !== (tenancy.bankTransferInstructions ?? "").trim();
		if (accountChanged || noteChanged) {
			await this.warnBankChanged(tenancy);
		}
		return this.getDetail(id, landlord);
	}

	/** Tenants and the account owner hear about any change to the account rent is paid into. */
	private async warnBankChanged(tenancy: TenancyLean) {
		await this.notifications.notifyMany(
			(tenancy.tenants ?? []).map(tenant => ({
				user: tenant,
				kind: NotificationKind.RENT_REMINDER,
				title: "Your landlord's bank details changed",
				body: "Check the new details on your rent page before your next transfer. If you didn't expect this, contact your landlord before paying.",
				...notificationTarget("student", NotificationTargetKind.PAYMENTS, tenancy._id),
				dedupeKey: `bank-changed:${tenancy._id.toString()}:${Date.now()}`
			}))
		);
		if (!this.mail) return;
		const owner = await this.userModel.findById(tenancy.landlord, { email: 1, name: 1 }).lean().exec();
		if (!owner?.email) return;
		await this.mail
			.sendPaymentReceiptEmail(
				owner.email,
				owner.name ?? "there",
				"Your bank details on Seek were changed",
				"The bank account your tenants pay rent into was changed on Seek. If this wasn't you, sign in, change your password and correct the details now.",
				notificationTarget("landlord", NotificationTargetKind.TENANCY, tenancy._id).link
			)
			.catch(error => this.logger.warn(`Bank-change email for tenancy ${tenancy._id.toString()} failed: ${(error as Error).message}`));
	}

	/** Starts the 30-day deposit protection clock. */
	async markDepositReceived(id: string, dto: DepositReceivedDto, landlord: Viewer) {
		const tenancy = await this.findForLandlord(id, landlord);
		await this.tenancyModel.updateOne(
			{ _id: tenancy._id },
			{ $set: { depositReceivedAt: depositReceivedDate(dto.receivedAt) } }
		);
		await this.syncDepositRows(tenancy._id);
		return this.getDetail(id, landlord);
	}

	/** Deposit payment rows follow the amount and the received date (rent-schedule syncDeposit). */
	private async syncDepositRows(id: Types.ObjectId, settle = true) {
		const fresh = await this.tenancyModel.findById(id).lean().exec();
		if (fresh?.status === TenancyStatus.ACTIVE) await this.rentSchedule.syncDeposit(fresh, new Date(), settle);
	}

	/** Records that the tenants were given the deposit scheme's prescribed information. */
	async markPrescribedInfoSent(id: string, dto: PrescribedInfoDto, landlord: Viewer) {
		const tenancy = await this.findForLandlord(id, landlord);
		await this.tenancyModel.updateOne(
			{ _id: tenancy._id },
			{ $set: { prescribedInfoSentAt: dto.sentAt ? new Date(dto.sentAt) : new Date() } }
		);
		return this.getDetail(id, landlord);
	}

	async addDocument(id: string, dto: AddTenancyDocumentDto, viewer: Viewer) {
		const tenancy = await this.findForMember(id, viewer);
		if (dto.key && !isKeyOwnedBy(dto.key, viewer._id.toString())) {
			throw new BadRequestException("Document key was not issued to this account.");
		}
		// A housemate's "tenancy agreement" must never show as the contract: only the landlord
		// (or their team, who act as the landlord) and support file landlord documents.
		const asLandlord = viewer.role === Role.SUPERUSER || idOf(tenancy.landlord) === viewer._id.toString();
		// A housemate's file must be their own private upload: an arbitrary link shown to the landlord and housemates is a phishing vector.
		if (!asLandlord && !dto.key?.startsWith("private/")) {
			throw new BadRequestException("Upload the file first: a document needs its upload key.");
		}
		const url = asLandlord
			? dto.url
			: `https://${this.config.getOrThrow("AWS_PRIVATE_BUCKET")}.s3.${this.config.getOrThrow("AWS_S3_REGION")}.amazonaws.com/${dto.key}`;
		const type = asLandlord || TENANT_DOCUMENT_TYPES.has(dto.type) ? dto.type : TenancyDocumentType.OTHER;
		await this.appendDocument(tenancy._id, {
			type,
			title: dto.title.trim(),
			url,
			key: dto.key,
			// A housemate's own upload: "Added on Seek" / "Received by email" would vouch for it to the others.
			source: asLandlord ? dto.source ?? DocumentSource.UPLOAD : DocumentSource.UPLOAD,
			uploadedBy: new Types.ObjectId(viewer._id.toString()),
			uploaderRole: viewer.role,
			...(type === TenancyDocumentType.INVENTORY ? { stage: dto.stage ?? InventoryStage.CHECK_IN } : {})
		});
		return this.getDetail(id, viewer);
	}

	async confirmDocument(id: string, documentId: string, landlord: Viewer) {
		const tenancy = await this.findForLandlord(id, landlord);
		const document = (tenancy.documents ?? []).find(item => item._id?.toString() === documentId);
		if (!document || document.type !== TenancyDocumentType.TENANCY_AGREEMENT) {
			throw new NotFoundException("Tenancy agreement not found.");
		}
		await this.tenancyModel.updateOne(
			{ _id: tenancy._id, "documents._id": new Types.ObjectId(documentId) },
			{ $set: { "documents.$.confirmedByLandlord": true } }
		);
		return this.getDetail(id, landlord);
	}

	/**
	 * Refuses an end date the tenancy can't take: only an active tenancy, after its start, not in the past, not later than its current end.
	 * In Scotland not before move-in either: a PRT end agreed before the tenants occupy the home is invalid (2016 Act, s.48).
	 */
	private assertEndDate(tenancy: TenancyLean, end: Date, nation?: Nation) {
		if (tenancy.status !== TenancyStatus.ACTIVE) {
			if (tenancy.status === TenancyStatus.ENDED) throw new ConflictException("This tenancy has already been ended.");
			throw new BadRequestException("Only an active tenancy can be ended.");
		}
		if (nation === Nation.SCOTLAND && londonCalendarDay() < startOfUtcDay(tenancy.startDate)) {
			throw new ConflictException("A Scottish tenancy can only be ended by agreement after the tenants move in.");
		}
		if (!Number.isFinite(end.getTime()) || end <= startOfUtcDay(tenancy.startDate)) {
			throw new BadRequestException("The end date must be after the tenancy start date.");
		}
		if (end < londonCalendarDay()) {
			throw new BadRequestException("The end date cannot be in the past.");
		}
		if (tenancy.endDate && end > startOfUtcDay(tenancy.endDate)) {
			throw new BadRequestException("The end date cannot be after the tenancy's current end date.");
		}
	}

	/**
	 * The landlord proposes an end date. A landlord can't end a tenancy alone (Scotland's PRT, England and Wales):
	 * it ends on this date only once every tenant accepts it, which is their written agreement.
	 * shortcut: an eviction order from the Tribunal or a court is not modelled; that end is recorded outside Seek.
	 */
	async proposeEnd(id: string, endDate: Date, landlord: Viewer) {
		const tenancy = await this.findForLandlord(id, landlord);
		const end = startOfUtcDay(endDate);
		const listing = await this.listingModel.findById(tenancy.listing, { nation: 1 }).lean().exec();
		this.assertEndDate(tenancy, end, listing?.nation);
		if (tenancy.endAgreedAt) throw new ConflictException("Your tenants have already agreed an end date for this tenancy.");
		const now = new Date();
		const proposed = await this.tenancyModel.updateOne(
			{ _id: tenancy._id, status: TenancyStatus.ACTIVE, endAgreedAt: null },
			{ $set: { endProposedDate: end, endProposedAt: now, endAcceptedBy: [] } }
		);
		if (proposed.modifiedCount === 0) throw new ConflictException("This tenancy changed in the meantime. Reload and try again.");
		await this.notifications.notifyMany(
			(tenancy.tenants ?? []).map(tenant => ({
				user: tenant,
				kind: NotificationKind.TENANCY_ENDED,
				title: `Your landlord proposes to end your tenancy on ${londonDay(end)}`,
				body: "Accept or decline in Seek. It only ends on that date if every tenant accepts.",
				...notificationTarget("student", NotificationTargetKind.TENANCY, tenancy._id),
				dedupeKey: `tenancy-end-proposed:${tenancy._id.toString()}:${now.getTime()}`
			}))
		);
		return this.getDetail(id, landlord);
	}

	/** The landlord withdraws their proposed end date, or a tenant declines it. Either way the tenancy carries on. */
	async dropEndProposal(id: string, viewer: Viewer) {
		const tenancy = await this.findForMember(id, viewer);
		const byLandlord = tenancy.landlord.toString() === viewer._id.toString();
		if (!tenancy.endProposedDate || tenancy.endAgreedAt) throw new ConflictException("There is no pending end date proposal.");
		const dropped = await this.tenancyModel.updateOne(
			{ _id: tenancy._id, endAgreedAt: null, endProposedDate: tenancy.endProposedDate },
			{ $set: { endProposedDate: null, endProposedAt: null, endAcceptedBy: [] } }
		);
		if (dropped.modifiedCount === 0) throw new ConflictException("The proposal changed in the meantime. Reload and try again.");
		const day = londonDay(new Date(tenancy.endProposedDate));
		if (byLandlord) {
			await this.notifications.notifyMany(
				(tenancy.tenants ?? []).map(tenant => ({
					user: tenant,
					kind: NotificationKind.TENANCY_ENDED,
					title: `Your landlord withdrew the proposal to end your tenancy on ${day}`,
					body: "Your tenancy carries on as before.",
					...notificationTarget("student", NotificationTargetKind.TENANCY, tenancy._id)
				}))
			);
		} else {
			await this.notifications.notify({
				user: tenancy.landlord,
				kind: NotificationKind.TENANCY_ENDED,
				title: `A tenant declined your proposed end date of ${day}`,
				body: "The tenancy carries on. You can propose another date.",
				...notificationTarget("landlord", NotificationTargetKind.TENANCY, tenancy._id)
			});
		}
		return this.getDetail(id, viewer);
	}

	/** A tenant accepts the landlord's proposed end date. Once every tenant has, the tenancy ends on it. */
	private async acceptEnd(tenancy: TenancyLean, me: Types.ObjectId, student: Viewer, nation: Nation) {
		const end = new Date(tenancy.endProposedDate!);
		this.assertEndDate(tenancy, end, nation);
		if ((tenancy.endAcceptedBy ?? []).some(accepted => accepted.tenant.equals(me))) {
			throw new ConflictException("You have already accepted. The tenancy ends once every housemate has too.");
		}
		const signed = await this.tenancyModel
			.findOneAndUpdate(
				{ _id: tenancy._id, status: TenancyStatus.ACTIVE, endAgreedAt: null, endProposedDate: end, "endAcceptedBy.tenant": { $ne: me } },
				{ $push: { endAcceptedBy: { tenant: me, at: new Date() } } },
				{ new: true }
			)
			.lean()
			.exec();
		if (!signed) throw new ConflictException("The proposal changed in the meantime. Reload and try again.");
		if ((signed.tenants ?? []).every(tenant => (signed.endAcceptedBy ?? []).some(accepted => accepted.tenant.equals(tenant)))) {
			// The landlord withdrew or replaced it, or a notice ended the tenancy earlier, while this acceptance landed.
			if (!(await this.applyEnd(signed as TenancyLean, end))) throw new ConflictException("The end proposal changed. Refresh and try again.");
		}
		return this.getDetail(tenancy._id.toString(), student);
	}

	/** Ends the tenancy on the date every tenant agreed to and returns the unused part of any paid rent period. False if another request already did. */
	private async applyEnd(tenancy: TenancyLean, end: Date) {
		const now = new Date();
		// A future date keeps the tenants in their home until then: noticeGivenAt lets the hourly sweep end it on the date.
		const ended = await this.tenancyModel.updateOne(
			// Never later than an end a notice already set: rent after it is gone.
			{ _id: tenancy._id, status: TenancyStatus.ACTIVE, endAgreedAt: null, endProposedDate: end, $or: [{ endDate: null }, { endDate: { $gte: end } }] },
			{ $set: { endDate: end, endAgreedAt: now, ...(end <= londonCalendarDay() ? { status: TenancyStatus.ENDED } : { noticeGivenAt: now }) } }
		);
		if (ended.modifiedCount === 0) return false;
		await this.stopRentAfter(tenancy, end);
		await this.notifications.notifyMany(
			(tenancy.tenants ?? []).map(tenant => ({
				user: tenant,
				kind: NotificationKind.TENANCY_ENDED,
				title: `Your tenancy now ends on ${londonDay(end)}`,
				body: "Rent due after that date is cancelled, and any rent you paid for days after it is refunded.",
				...notificationTarget("student", NotificationTargetKind.TENANCY, tenancy._id),
				dedupeKey: `tenancy-ended:${tenancy._id.toString()}:${end.toISOString().slice(0, 10)}`
			}))
		);
		await this.notifications.notify({
			user: tenancy.landlord,
			kind: NotificationKind.TENANCY_ENDED,
			title: `Your tenants agreed to end the tenancy on ${londonDay(end)}`,
			body: "Rent after that date is cancelled.",
			...notificationTarget("landlord", NotificationTargetKind.TENANCY, tenancy._id),
			dedupeKey: `tenancy-agreed-end:${tenancy._id.toString()}`
		});
		return true;
	}

	/** Tells the landlord to refund overpaid rent themselves (bank transfer, or a card refund Stripe failed), and the tenant what they are owed. */
	private async notifyManualRefund(tenancy: TenancyLean, payment: Payment & { _id: Types.ObjectId }) {
		const amount = `£${(payment.refundAmount / 100).toFixed(2)}`;
		const tenant = await this.userModel.findById(payment.tenant, { name: 1 }).lean().exec();
		// The amount is in the key: a later, earlier end raises the refund and must notify again.
		const dedupeKey = `rent-manual-refund:${payment._id.toString()}:${payment.refundAmount}`;
		const cardFailed = payment.refundFailed && refundsAutomatically(payment);
		await this.notifications.notify({
			user: tenancy.landlord,
			// A payment kind no team scope lists: refund amounts stay owner-only.
			kind: NotificationKind.PAYMENT_FAILED,
			title: `Refund ${amount} to ${tenant?.name || "your tenant"} by bank transfer`,
			body: cardFailed
				? "Seek's automatic card refund of overpaid rent failed. Send it back yourself."
				: "Rent was overpaid after the tenancy ended early. Seek can't refund a bank transfer, so send it back yourself.",
			...notificationTarget("landlord", NotificationTargetKind.PAYMENTS),
			dedupeKey
		});
		await this.notifications.notify({
			user: payment.tenant,
			kind: NotificationKind.TENANCY_ENDED,
			title: `Your landlord owes you ${amount} back`,
			body: cardFailed
				? "The automatic refund to your card failed. Your landlord refunds it by bank transfer."
				: "For rent paid after the tenancy ends. They refund it by bank transfer.",
			...notificationTarget("student", NotificationTargetKind.PAYMENTS, tenancy._id),
			dedupeKey
		});
	}

	/** Removes rent due on or after `end` and refunds or reprices any rent period that runs past it. */
	private async stopRentAfter(tenancy: TenancyLean, end: Date) {
		await this.paymentModel.updateMany(
			{
				tenancy: tenancy._id,
				kind: RENT_KIND,
				status: PaymentStatus.PENDING,
				dueDate: { $gte: end }
			},
			[{ $set: { status: PaymentStatus.CANCELLED, refundDue: true, autoRefund: true, refundAmount: "$amount" } }]
		);
		const unpaidAfterEnd = {
			tenancy: tenancy._id,
			kind: RENT_KIND,
			status: { $nin: [PaymentStatus.PAID, PaymentStatus.PENDING, PaymentStatus.CANCELLED] },
			dueDate: { $gte: end }
		};
		// A Checkout session or intent the tenant opened would otherwise stay payable with no row to settle.
		const opened = await this.paymentModel
			.find({ ...unpaidAfterEnd, providerRef: /^(cs|pi)_/ }, { providerRef: 1, stripeAccountId: 1 })
			.lean()
			.exec();
		for (const payment of opened) await closeStripeCharge(process.env.STRIPE_SECRET_KEY, payment);
		await this.paymentModel.deleteMany(unpaidAfterEnd);
		const unpaidSpanning = await this.paymentModel
			.find({
				tenancy: tenancy._id,
				kind: RENT_KIND,
				status: { $nin: [PaymentStatus.PAID, PaymentStatus.PENDING] },
				dueDate: { $lt: end }
			})
			.lean()
			.exec();
		// Holding deposit credit above the rent still owed, per tenant: it goes back on their holding deposit row.
		const surplus = new Map<string, { tenant: Types.ObjectId; amount: number }>();
		// Prorate the row's full rent, not its stored amount (an earlier shortening may have reduced it already),
		// then take the holding deposit credit off what is owed: the credit itself is not prorated.
		const keepOf = (payment: Payment) => {
			const full = tenancy.monthlyRent * (payment.coversMonths ?? 1);
			const owed = full - earlyEndRefundAmount(full, new Date(payment.dueDate), payment.coversMonths ?? 1, end, tenancy.startDate);
			const credit = payment.holdingDepositCredit ?? 0;
			if (credit > owed && payment.tenant) {
				const key = payment.tenant.toString();
				surplus.set(key, { tenant: payment.tenant, amount: (surplus.get(key)?.amount ?? 0) + credit - owed });
			}
			return Math.max(0, owed - credit);
		};
		for (const payment of unpaidSpanning) {
			const amount = keepOf(payment);
			// Only ever lowers what is owed.
			if (amount >= payment.amount) continue;
			const repriced = await this.paymentModel.updateOne(
				{ _id: payment._id, status: { $nin: [PaymentStatus.PAID, PaymentStatus.PENDING] }, amount: payment.amount },
				// Credit covers it all (the surplus is refunded on the holding deposit): nothing left to pay or chase.
				{ $set: { amount, ...computeFee(amount), ...(amount === 0 ? { status: PaymentStatus.CANCELLED } : {}) } }
			);
			// The open session still charges the old amount: close it so the next checkout opens one at the new amount.
			if (repriced.modifiedCount > 0) await closeStripeCharge(process.env.STRIPE_SECRET_KEY, payment);
		}

		const paidOrPending = await this.paymentModel
			.find({ tenancy: tenancy._id, kind: RENT_KIND, status: { $in: [PaymentStatus.PAID, PaymentStatus.PENDING] }, refundedAt: null })
			.lean()
			.exec();
		for (const payment of paidOrPending) {
			// Refund what was paid above the new end's share of the full rent: the row may already be prorated to an earlier end.
			const amount = Math.max(0, payment.amount - keepOf(payment));
			if (amount === 0) continue;
			// Rent paid by bank transfer: Seek can't send it back, the landlord does.
			const manual = payment.status === PaymentStatus.PAID && !refundsAutomatically(payment);
			const claimed = await this.paymentModel
				.findOneAndUpdate(
					{
						_id: payment._id,
						refundedAt: null,
						refundDue: { $ne: true },
						autoRefund: { $ne: true },
						refundAmount: { $in: [0, null] },
						refundedAmount: { $in: [0, null] },
						refundRef: null
					},
					{ $set: { refundDue: true, autoRefund: !manual, refundAmount: amount } },
					{ new: true }
				)
				.lean()
				.exec();
			if (claimed && manual) {
				await this.notifyManualRefund(tenancy, claimed);
				continue;
			}
			// An earlier shortening already asked the landlord for a smaller refund (bank transfer, or a card refund Stripe
			// ended failed): raise it and tell them again.
			const raisedManual = (manual || payment.refundFailed) && await this.paymentModel
				.findOneAndUpdate(
					{
						_id: payment._id,
						...(manual ? { refundDue: true, autoRefund: { $ne: true } } : { refundFailed: true }),
						refundedAt: null,
						refundAmount: { $lt: amount }
					},
					{ $set: { refundAmount: amount } },
					{ new: true }
				)
				.lean()
				.exec();
			if (raisedManual) {
				await this.notifyManualRefund(tenancy, raisedManual);
				continue;
			}
			// An earlier shortening already claimed a smaller refund: raise it while no Stripe refund exists yet.
			// shortcut: a refund already issued is not topped up (refundPayment refunds a payment once), refund the difference by hand.
			const raised = claimed ?? await this.paymentModel
				.findOneAndUpdate(
					{
						_id: payment._id,
						refundedAt: null,
						refundDue: true,
						autoRefund: true,
						refundFailed: { $ne: true },
						refundAmount: { $lt: amount },
						refundedAmount: { $in: [0, null] },
						refundRef: null
					},
					{ $set: { refundAmount: amount } },
					{ new: true }
				)
				.lean()
				.exec();
			if (raised?.status === PaymentStatus.PAID) {
				const accepted = await refundPayment(this.paymentModel, raised, process.env.STRIPE_SECRET_KEY, raised.refundAmount);
				// A refund Stripe ended failed or canceled: the landlord refunds it by hand.
				await notifyHoldingRefund(this.notifications, this.paymentModel, raised, accepted, this.userModel);
			}
		}

		if (!tenancy.application) return;
		for (const { tenant, amount } of surplus.values()) {
			// shortcut: a later, earlier end does not raise a surplus already flagged; refund the difference by hand.
			const flagged = await this.paymentModel
				.findOneAndUpdate(
					{
						application: tenancy.application,
						tenant,
						kind: PaymentKind.HOLDING_DEPOSIT,
						status: PaymentStatus.PAID,
						refundedAt: null,
						refundDue: { $ne: true },
						autoRefund: { $ne: true },
						refundAmount: { $in: [0, null] },
						refundedAmount: { $in: [0, null] },
						refundRef: null
					},
					{ $set: { refundDue: true, autoRefund: true, refundAmount: amount } },
					{ new: true }
				)
				.lean()
				.exec();
			if (!flagged) continue;
			const accepted = await refundPayment(this.paymentModel, flagged, process.env.STRIPE_SECRET_KEY, flagged.refundAmount);
			// A refund Stripe refused for good: the landlord refunds it by hand.
			await notifyHoldingRefund(this.notifications, this.paymentModel, flagged, accepted, this.userModel);
		}
	}

	/**
	 * A tenant gives notice to end a rolling tenancy. Joint tenants must all give it for the same date: the
	 * first one sets it, the others confirm. Once the last one has, it takes effect: endDate is set, rent
	 * stops there and the landlord is told. The hourly sweep then ends the tenancy on that date.
	 */
	async giveNotice(id: string, end: Date, student: Viewer) {
		const tenancy = await this.findRaw(id);
		const me = new Types.ObjectId(student._id.toString());
		if (!isTenant(tenancy, me.toString())) throw new ForbiddenException("Only a tenant of this tenancy can give notice.");
		const listing = await this.listingModel.findById(tenancy.listing, { nation: 1, propertyTitle: 1, streetAddress: 1 }).lean().exec();
		const nation = listing?.nation ?? Nation.ENGLAND;
		// Notice for exactly the landlord's proposed date is an agreement to end: no notice period applies, as the landlord agreed in writing.
		if (tenancy.endProposedDate && !tenancy.endAgreedAt && new Date(tenancy.endProposedDate).getTime() === end.getTime()) {
			return this.acceptEnd(tenancy, me, student, nation);
		}
		if (tenancy.status !== TenancyStatus.ACTIVE || (!tenancy.periodic && hasFixedTerms(nation))) {
			throw new ConflictException("Notice can only be given on an active rolling tenancy.");
		}
		// A PRT tenant's notice given before they occupy the home has no effect (2016 Act, s.48).
		if (nation === Nation.SCOTLAND && londonCalendarDay() < startOfUtcDay(tenancy.startDate)) {
			throw new ConflictException("In Scotland you can only give notice once your tenancy has started.");
		}
		if (end <= startOfUtcDay(tenancy.startDate)) throw new ConflictException("The end date must be after the tenancy start date.");
		if (tenancy.noticeGivenAt) throw new ConflictException("Notice has already been given on this tenancy.");
		const day = (date: Date) => date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
		const earliest = earliestNoticeEnd(nation, tenancy.startDate, londonCalendarDay());
		// A housemate's date that no longer leaves the full notice period has lapsed: this notice replaces it.
		const proposed = tenancy.noticeEndDate && new Date(tenancy.noticeEndDate) >= earliest ? new Date(tenancy.noticeEndDate) : null;
		if (proposed && (tenancy.noticeFrom ?? []).some(from => from.equals(me))) {
			throw new ConflictException("You have already given notice. It takes effect once every housemate has given it too.");
		}
		if (end < earliest) throw new BadRequestException(`That is too soon: the earliest end date you can give notice for is ${day(earliest)}.`);
		if (nation === Nation.ENGLAND && nextRentDay(tenancy.startDate, end).getTime() !== end.getTime()) {
			throw new BadRequestException(`In England notice must end with a rent period: pick a rent day, such as ${day(earliest)}.`);
		}
		if (proposed && proposed.getTime() !== end.getTime()) {
			throw new ConflictException(`A housemate has given notice to end on ${day(proposed)}. Joint tenants must all give notice for the same date.`);
		}
		const signed = await this.tenancyModel
			.findOneAndUpdate(
				{ _id: tenancy._id, status: TenancyStatus.ACTIVE, noticeGivenAt: null, noticeEndDate: tenancy.noticeEndDate ?? null },
				proposed ? { $addToSet: { noticeFrom: me } } : { $set: { noticeEndDate: end, noticeFrom: [me], noticeGivenBy: me } },
				{ new: true }
			)
			.lean()
			.exec();
		if (!signed) throw new ConflictException("The notice changed in the meantime. Reload and try again.");
		if (!(signed.tenants ?? []).every(tenant => (signed.noticeFrom ?? []).some(from => from.equals(tenant)))) return this.getDetail(id, student);

		const effective = await this.tenancyModel
			.findOneAndUpdate(
				{ _id: tenancy._id, status: TenancyStatus.ACTIVE, noticeGivenAt: null, noticeEndDate: end, endAgreedAt: null },
				// The notice settles the end: a landlord's pending proposal is dropped (an agreed one never reaches here).
				{ $set: { endDate: end, noticeGivenAt: new Date(), endProposedDate: null, endProposedAt: null, endAcceptedBy: [] } },
				{ new: true }
			)
			.lean()
			.exec();
		if (effective) {
			await this.stopRentAfter(effective as TenancyLean, end);
			await this.notifications.notify({
				user: effective.landlord,
				kind: NotificationKind.TENANCY_ENDED,
				title: `Your tenants at ${listing?.propertyTitle || listing?.streetAddress || "your property"} gave notice`,
				body: `The tenancy ends on ${day(end)}. Rent after that date is cancelled.`,
				...notificationTarget("landlord", NotificationTargetKind.TENANCY, effective._id),
				dedupeKey: `tenancy-notice:${effective._id.toString()}`
			});
		}
		return this.getDetail(id, student);
	}

	async appendDocument(
		tenancyId: Types.ObjectId | string,
		document: Omit<TenancyDocument, "addedAt" | "_id">
	) {
		await this.tenancyModel.updateOne(
			{ _id: tenancyId },
			{ $push: { documents: { ...document, addedAt: new Date() } } }
		);
	}

	/** Compliance items for a tenancy and the listing it lets. */
	complianceFor(tenancy: TenancyLean, listing: Record<string, unknown> | undefined, now = new Date()) {
		const listingLike = listing as Parameters<typeof listingCompliance>[0] | undefined;
		return sortCompliance([
			...(listingLike ? listingCompliance(listingLike, now) : []),
			// A pending tenancy already needs its deposit receipt recorded; only an ended one has nothing left to do.
			...(tenancy.status !== TenancyStatus.ENDED ? tenancyCompliance(tenancy, listingLike, now) : [])
		]);
	}

	/** Scottish and Northern Irish homes use their own schemes, and only they do; an unknown nation accepts any. */
	private assertSchemeForNation(scheme?: DepositScheme | null, nation?: Nation) {
		if (!scheme || !nation) return;
		if (!schemesForNation(nation).includes(scheme)) {
			throw new BadRequestException(
				nation === Nation.SCOTLAND
					? "A home in Scotland must protect the deposit with SafeDeposits Scotland, Letting Protection Service Scotland or mydeposits Scotland."
					: nation === Nation.NORTHERN_IRELAND
						? "A home in Northern Ireland must protect the deposit with TDS Northern Ireland, mydeposits Northern Ireland or Letting Protection Service Northern Ireland."
						: "This deposit scheme only covers homes in Scotland or Northern Ireland. Choose DPS, TDS or mydeposits."
			);
		}
	}

	/** `homeMonthlyRentPence`: the whole tenancy's rent, which sets five or six weeks in England. Wales has no cap. */
	private assertDepositWithinCap(depositPence: number, monthlyRentPence: number, nation: Nation | undefined, homeMonthlyRentPence: number) {
		const cap = depositCapPence(monthlyRentPence, nation, homeMonthlyRentPence);
		if (depositPence > cap) {
			throw new BadRequestException(
				nation === Nation.SCOTLAND
					? `Rent (Scotland) Act: the deposit can be at most two months' rent (£${(cap / 100).toFixed(2)} per tenant).`
					: nation === Nation.NORTHERN_IRELAND
						? `Private Tenancies Act (NI): the deposit can be at most one month's rent (£${(cap / 100).toFixed(2)} per tenant).`
						: `Tenant Fees Act: the deposit can be at most ${depositCapWeeks(homeMonthlyRentPence) === 6 ? "six" : "five"} weeks' rent (£${(cap / 100).toFixed(2)} per tenant).`
			);
		}
	}

	private async findRaw(id: string): Promise<TenancyLean> {
		if (!Types.ObjectId.isValid(id)) throw new BadRequestException("Invalid tenancy id.");
		const tenancy = await this.tenancyModel.findById(id).lean().exec();
		if (!tenancy) throw new NotFoundException("Tenancy not found.");
		return tenancy as TenancyLean;
	}

	private async populated(filter: Record<string, unknown>) {
		const tenancies = await this.tenancyModel
			.find(filter)
			.populate({ path: "listing", select: TENANCY_LISTING_FIELDS })
			.populate({ path: "landlord", select: LANDLORD_FIELDS })
			.populate({ path: "tenants", select: TENANT_FIELDS })
			.populate({ path: "pendingTenants", select: PENDING_TENANT_FIELDS })
			.sort({ status: 1, startDate: -1 })
			.lean()
			.exec();
		const now = new Date();
		return tenancies.map(tenancy => ({
			...tenancy,
			compliance: this.complianceFor(
				tenancy as unknown as TenancyLean,
				tenancy.listing as unknown as Record<string, unknown>,
				now
			)
		}));
	}

	private async notifyInvited(tenancy: TenancyLean, listing: Listing) {
		const title = listing.propertyTitle || listing.streetAddress || "a new home";
		await this.notifications.notifyMany(
			(tenancy.pendingTenants ?? []).map(tenant => ({
				user: tenant,
				kind: NotificationKind.TENANCY_INVITE,
				title: `You've been invited to a tenancy at ${title}`,
				body: "Check the details and accept it. Rent starts once every housemate has accepted.",
				...notificationTarget("student", NotificationTargetKind.TENANCY, tenancy._id),
				dedupeKey: `tenancy-invite:${tenancy._id.toString()}:${tenant.toString()}`
			}))
		);
	}

	private async afterCreate(tenancy: TenancyLean, listing: Listing) {
		await this.rentSchedule.ensureDefaultPlans(tenancy);
		const title = listing.propertyTitle || listing.streetAddress || "your new home";
		await this.notifications.notifyMany(
			tenancy.tenants.map(tenant => ({
				user: tenant,
				kind: NotificationKind.TENANCY_CREATED,
				title: `Your tenancy at ${title} is set up`,
				body: "Rent, bills and documents for the house now live in Seek.",
				...notificationTarget("student", NotificationTargetKind.TENANCY, tenancy._id),
				dedupeKey: `tenancy:${tenancy._id.toString()}`
			}))
		);
		// A warning for the landlord, never a block: the tenancy exists either way.
		const home = tenancyHomeRentPence(tenancy);
		const overCap = depositCapPence(tenancy.monthlyRent, listing.nation, home) < tenancy.depositAmount;
		if (overCap) {
			await this.notifications.notify(
				{
					user: tenancy.landlord,
					kind: NotificationKind.COMPLIANCE_DUE,
					title: `${title}: the deposit is above the ${depositCapName(listing.nation, home)}`,
					body: listing.nation === Nation.SCOTLAND
						? "Rent (Scotland) Act: reduce the deposit to at most two months' rent per tenant."
						: listing.nation === Nation.NORTHERN_IRELAND
							? "Private Tenancies Act (NI): reduce the deposit to at most one month's rent per tenant."
							: `Tenant Fees Act: reduce the deposit to at most ${depositCapWeeks(home) === 6 ? "six" : "five"} weeks' rent per tenant.`,
					...notificationTarget("landlord", NotificationTargetKind.COMPLIANCE),
					dedupeKey: `deposit-over-cap:${tenancy._id.toString()}`
				},
				"complianceDue"
			);
		}
	}
}

/** The London calendar day containing an instant, represented as a UTC calendar date. */
export function londonCalendarDay(value: Date = new Date()): Date {
	const parts = new Intl.DateTimeFormat("en-GB", {
		timeZone: "Europe/London",
		year: "numeric",
		month: "2-digit",
		day: "2-digit"
	}).formatToParts(value);
	const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find(item => item.type === type)?.value);
	return new Date(Date.UTC(part("year"), part("month") - 1, part("day")));
}

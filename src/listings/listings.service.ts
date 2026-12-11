import {
	Injectable,
	forwardRef,
	Inject,
	BadGatewayException,
	BadRequestException,
	ConflictException,
	Logger,
	NotFoundException,
	OnModuleInit,
	UnauthorizedException
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { ModuleRef } from "@nestjs/core";
import { Listing, ViewingSlotAvailability } from "./listings.schema";
import { Application } from "../application/application.schema";
import { ApplicationStage } from "../application/enums/application-stage.enum";
import { endedTenancyApplications, manualLetListingIds, Tenancy } from "../tenancies/tenancy.schema";
import { Model, Types } from "mongoose";
import { Conversation } from "../conversation/converstaion.schema";
import { renameProperty } from "../conversation/application-chat-name";
import { CreateListingDto } from "./dto/create-listing.dto";
import { User } from "../users/users.schema";
import { RegistrationKind, RegistrationStatus } from "../users/types/landlord-registration";
import { ListingsGateway } from "./listings.gateway";
import { InvalidRequest } from "@aws-sdk/client-s3";
import { LikedListingsDto } from "./dto/liked-listings.dto";
import { ConfigService } from "@nestjs/config";
import axios from "axios";
import { ListingFilterDto } from "./dto/listing-filter.dto";
import { Nation } from "./enums/nation.enum";
import { ModerationStatus } from "./enums/moderation-status.enum";
import { complianceComplete, listingDepositCompliance } from "../tenancies/compliance";
import { isKeyOwnedBy, publicKeyFromUrl } from "../upload/object-key";
import {
	assertAvailabilityWindow,
	assertAvailableFromNotPast,
	normaliseCriteria,
	normaliseViewingSlots,
	plansAfterNationChange,
	resolvePaymentPlans
} from "./listing-rules";

type DraftUpdateData = Partial<Omit<CreateListingDto, "viewingSlots">> & {
	viewingSlots?: string[] | Date[];
	draftStep?: number;
	location?: {
		type: "Point";
		coordinates: [number, number];
	};
	formatted_address?: string;
};

/** What moderation checks: a change on a live listing re-runs the automatic check (ListingModerationService). */
// Stored requirements carry an _id per item: compare only the text students see, so resending them is not a change.
const requirementTexts = (items?: { name?: string; desc?: string }[]) => (items ?? []).map(r => [r?.name ?? "", r?.desc ?? ""]);
const REVIEWED_FIELDS = ["propertyTitle", "propertyDesc", "amenities", "streetAddress", "cityTown", "postcodeZIP", "country", "photos", "monthlyRent", "numOfPeople", "registrationNumber", "registerOfTitleKey", "propertyType", "bedroomsCount", "availableFrom", "gasSafetyExpiry", "eicrExpiry", "videoTourLink", "floorPlanImage", "requirements"] as const;

const ADDRESS_FIELDS = ["streetAddress", "cityTown", "postcodeZIP", "country"] as const;

export type ListingWithCoordinates = Listing & {
	lat: number | null;
	lng: number | null;
	rentPerPerson: number | null;
};

/** Public reads only: a listing whose availableUntil has passed can no longer be let (null also matches a missing field). */
export const stillAvailable = () => ({ $or: [{ availableUntil: null }, { availableUntil: { $gt: new Date() } }] });

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Flattens the GeoJSON point into lat/lng for map clients. */
export function withCoordinates(listing: Listing): ListingWithCoordinates {
	const coordinates = listing.location?.coordinates;
	const hasPoint = Array.isArray(coordinates) && coordinates.length === 2;
	const people = Math.max(1, listing.numOfPeople ?? 1);
	return {
		...listing,
		lat: hasPoint ? coordinates[1] : null,
		lng: hasPoint ? coordinates[0] : null,
		rentPerPerson:
			typeof listing.monthlyRent === "number"
				? Math.round(listing.monthlyRent / people)
				: null
	};
}

// shortcut: biased to the launch town; widen when Seek opens other cities
const LAUNCH_TOWN_BOUNDS = "56.30,-2.88|56.37,-2.74";

@Injectable()
export class ListingsService implements OnModuleInit {
	private readonly logger = new Logger(ListingsService.name);

	constructor(
		@InjectModel(Listing.name)
		private readonly listingModel: Model<Listing>,
		private readonly listingsGateway: ListingsGateway,
		private readonly configService: ConfigService,
		@InjectModel(Application.name)
		private readonly applicationModel: Model<Application>,
		@InjectModel(Tenancy.name)
		private readonly tenancyModel: Model<Tenancy>,
		private readonly moduleRef: ModuleRef,
		@InjectModel(Conversation.name)
		private readonly conversationModel?: Model<Conversation>,
		@InjectModel(User.name)
		private readonly userModel?: Model<User>
	) {}

	/** Drops the old 7-day draft TTL index (createdAt_1): autoIndex creates the new one but never removes old ones. */
	async onModuleInit(): Promise<void> {
		try {
			await this.listingModel.collection.dropIndex("createdAt_1");
			this.logger.log("Dropped old draft TTL index createdAt_1");
		} catch (error) {
			const code = (error as { code?: number }).code;
			// 27 IndexNotFound: already dropped. 26 NamespaceNotFound: no listings collection yet.
			if (code !== 27 && code !== 26) this.logger.error(`Could not drop index createdAt_1: ${(error as Error).message}`);
		}
	}

	/** Places left per viewing slot: capacity minus open households already booked at that time. */
	async viewingSlotAvailability(listing: Pick<Listing, "_id" | "viewingSlots" | "viewingSlotCapacity">): Promise<ViewingSlotAvailability[]> {
		const slots = (listing.viewingSlots ?? []).map(slot => new Date(slot)).filter(slot => slot.getTime() > Date.now());
		if (slots.length === 0) return [];
		const booked: { _id: Date; count: number }[] = await this.applicationModel.aggregate([
			{ $match: {
				listing: new Types.ObjectId(listing._id.toString()),
				viewingAt: { $in: slots },
				stage: { $in: [ApplicationStage.SENT, ApplicationStage.VIEWED, ApplicationStage.OFFERED] }
			} },
			{ $group: { _id: "$viewingAt", count: { $sum: 1 } } }
		]);
		const counts = new Map(booked.map(slot => [new Date(slot._id).getTime(), slot.count]));
		const capacity = Math.max(1, listing.viewingSlotCapacity ?? 1);
		return slots.map(at => ({ at, remaining: Math.max(0, capacity - (counts.get(at.getTime()) ?? 0)) }));
	}

	async createDraft(user: User): Promise<string> {
		const newListing: Listing = await this.listingModel.create({
			landlord: new Types.ObjectId(user._id),
			isDraft: true
		});
		this.listingsGateway.emitListingCreated(newListing);
		return newListing._id.toString();
	}

	async updateDraft(
		listingId: string,
		landlord: User,
		data: Partial<DraftUpdateData>
	): Promise<Listing> {
		const update: Record<string, unknown> = { ...data, lastUpdated: new Date() };
		if (data.nation !== undefined) {
			const stored = await this.listingModel
				.findOne({ _id: new Types.ObjectId(listingId), landlord: new Types.ObjectId(landlord._id) })
				.select("nation")
				.lean()
				.exec();
			// Tenancy rules (notice, deposit, end dates) read the listing's current nation: it is fixed once let.
			if (stored && (data.nation ?? Nation.ENGLAND) !== (stored.nation ?? Nation.ENGLAND) && await this.isLet(new Types.ObjectId(listingId))) {
				throw new ConflictException("The nation cannot change once a tenancy or accepted application exists.");
			}
		}
		// The tenancy takes rent, deposit and start date from the listing when the offer is accepted: freeze them meanwhile.
		const terms = (["monthlyRent", "securityDeposit", "numOfPeople", "availableFrom"] as const).filter(key => data[key] !== undefined);
		if (terms.length > 0) {
			const current = await this.listingModel
				.findOne({ _id: new Types.ObjectId(listingId), landlord: new Types.ObjectId(landlord._id) })
				.select(terms.join(" "))
				.lean()
				.exec();
			const changed = terms.some(key => key === "availableFrom"
				? new Date(data.availableFrom!).getTime() !== current?.availableFrom?.getTime()
				: Number(data[key]) !== Number(current?.[key]));
			if (current && changed && await this.hasPendingTerms(new Types.ObjectId(listingId))) {
				throw new ConflictException("An offer is open on this property. Wait until it is accepted or expires before changing the rent, deposit, number of tenants or dates.");
			}
		}
		if (data.availableFrom || data.availableUntil) {
			const current = await this.listingModel
				.findOne({ _id: new Types.ObjectId(listingId), landlord: new Types.ObjectId(landlord._id) })
				.select("isDraft availableFrom availableUntil")
				.lean()
				.exec();
			// Drafts may hold any date until publish; a live listing may keep its date but not move it into the past.
			const moved = !!data.availableFrom && current?.availableFrom?.getTime() !== new Date(data.availableFrom).getTime();
			if (current && !current.isDraft && moved) assertAvailableFromNotPast(data.availableFrom!);
			// Drafts are checked at publish; a live listing must stay consistent on every edit.
			if (current && !current.isDraft && (moved || data.availableUntil)) {
				assertAvailabilityWindow(data.availableFrom ?? current.availableFrom, data.availableUntil ?? current.availableUntil);
			}
		}
		// By value, not key: a DTO instance carries every declared field, unset ones as undefined.
		const reviewed = REVIEWED_FIELDS.filter(key => data[key] !== undefined);
		let titleBefore: string | undefined;
		if (reviewed.length > 0) {
			const current = await this.listingModel
				.findOne({ _id: new Types.ObjectId(listingId), landlord: new Types.ObjectId(landlord._id) })
				.select(["isDraft", "streetAddress", "cityTown", "postcodeZIP", "country", ...reviewed].join(" "))
				.lean()
				.exec();
			titleBefore = current?.propertyTitle;
			// Stored dates come back as Date: compare by time, so resending the same date is not a change.
			const changed = reviewed.filter(key => {
				const stored = (current as Record<string, unknown> | null)?.[key];
				if (key === "requirements") return JSON.stringify(requirementTexts(data.requirements)) !== JSON.stringify(requirementTexts(stored as Listing["requirements"]));
				return stored instanceof Date && data[key] ? new Date(data[key] as string).getTime() !== stored.getTime() : JSON.stringify(data[key]) !== JSON.stringify(stored);
			});
			// Only a key minted for this landlord: an applicant's key stored here would skip the share checks on download.
			if (changed.includes("registerOfTitleKey") && data.registerOfTitleKey && !isKeyOwnedBy(data.registerOfTitleKey, landlord._id.toString())) {
				throw new BadRequestException("Document key was not issued to this account.");
			}
			// New images only from our public bucket, under the owner's folder (team members presign as the owner):
			// a foreign URL could track viewers or be swapped after approval. Images already stored are kept as they are.
			const storedPhotos = (current?.photos ?? []) as string[];
			const added = [
				...(changed.includes("photos") ? (data.photos ?? []).filter(url => !storedPhotos.includes(url)) : []),
				...(changed.includes("floorPlanImage") && data.floorPlanImage ? [data.floorPlanImage] : [])
			];
			if (added.some(url => !this.isOwnedImageUrl(url, landlord._id.toString()))) {
				throw new BadRequestException("Upload photos and floor plans through Seek.");
			}
			// New content goes back through the automatic check (the controller runs it after this save).
			if (current && !current.isDraft && changed.length > 0) {
				update.isVerified = false;
				// PENDING until checked, so the sweeper retries it if the check in this request fails.
				update.moderationStatus = ModerationStatus.PENDING;
				// A moved address must move the map pin too; publish already does this, the step saves do not.
				if (ADDRESS_FIELDS.some(key => changed.includes(key))) {
					const stored = current as unknown as Record<string, string>;
					const merged = (key: (typeof ADDRESS_FIELDS)[number]) => (data[key] as string | undefined) ?? stored[key];
					const place = await this.getCoordinates(merged("streetAddress"), merged("cityTown"), merged("postcodeZIP"), merged("country"));
					if (place) {
						update.formatted_address = place.formatted_address;
						update.location = { type: "Point", coordinates: [place.lng, place.lat] };
					}
				}
			}
		}
		if (data.criteria) update.criteria = normaliseCriteria(data.criteria);
		if (data.viewingSlots) {
			// Slots already stored that have since passed are dropped; a newly added past slot is still refused.
			const stored = await this.listingModel
				.findOne({ _id: new Types.ObjectId(listingId), landlord: new Types.ObjectId(landlord._id) })
				.select("viewingSlots")
				.lean()
				.exec();
			const lapsed = new Set((stored?.viewingSlots ?? []).map(slot => new Date(slot).getTime()).filter(time => time <= Date.now()));
			update.viewingSlots = normaliseViewingSlots((data.viewingSlots as string[]).filter(slot => !lapsed.has(new Date(slot).getTime())));
		}
		const money = (["holdingDeposit", "securityDeposit", "monthlyRent"] as const).filter(key => data[key] !== undefined);
		const reshaped = (["numOfPeople", "nation"] as const).some(key => data[key] !== undefined);
		if (data.draftStep === undefined || money.length > 0 || reshaped) {
			const current = await this.listingModel
				.findOne({ _id: new Types.ObjectId(listingId), landlord: new Types.ObjectId(landlord._id) })
				.select("isDraft monthlyRent numOfPeople securityDeposit holdingDeposit nation")
				.lean()
				.exec();
			const sent = Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined));
			const moved = money.some(key => Number(data[key]) !== Number((current as Record<string, unknown> | null)?.[key]));
			const live = !!current && !current.isDraft;
			// Publish (no draftStep) and a live listing always check: a public listing never sits above the legal cap.
			// A draft's step save checks only when it changes rent or a deposit: a nation or people change alone
			// must not block step 1, which has no deposit field to fix it; publish catches it.
			// Deposit at most 5 weeks' rent (2 months in Scotland), holding deposit always at most 1 week's per room.
			const overCap = data.draftStep === undefined || live || moved
				? listingDepositCompliance({ ...current, ...sent, _id: new Types.ObjectId(listingId) } as never)
				: [];
			if (overCap.length > 0) {
				const howTo = live && !moved && reshaped
					? " Lower the deposit first, then change the nation or number of people."
					: "";
				throw new BadRequestException(overCap.map(item => item.message).join(" ") + howTo);
			}
		}
		if (data.paymentPlans || data.nation) {
			const current = await this.listingModel
				.findOne({ _id: new Types.ObjectId(listingId), landlord: new Types.ObjectId(landlord._id) })
				.select("nation paymentPlans")
				.lean()
				.exec();
			const nation = data.nation ?? current?.nation ?? Nation.ENGLAND;
			update.paymentPlans = data.paymentPlans
				? resolvePaymentPlans(nation, data.paymentPlans)
				: plansAfterNationChange(nation, current?.paymentPlans);
		}
		const listing = await this.listingModel.findOneAndUpdate(
			{
				_id: new Types.ObjectId(listingId),
				landlord: new Types.ObjectId(landlord._id)
			},
			{ $set: update },
			{ new: true }
		);
		if (listing) {
			this.listingsGateway.emitListingUpdated(listing);
		}
		if (!listing) {
			throw new NotFoundException("Listing not found");
		}
		// Application chats are named after the property (ApplicationService.create).
		if (this.conversationModel && titleBefore && listing.propertyTitle && titleBefore !== listing.propertyTitle) {
			const conversations = await this.applicationModel.distinct("conversation", { listing: listing._id }).exec();
			const [filter, change] = renameProperty(titleBefore, listing.propertyTitle);
			await this.conversationModel.updateMany({ ...filter, _id: { $in: conversations } }, change).exec();
		}
		return listing;
	}

	/** The exact URL GET /upload/presign and the listing import hand out for a public key minted for this owner. */
	private isOwnedImageUrl(url: unknown, ownerId: string): boolean {
		const key = typeof url === "string" ? publicKeyFromUrl(url) : null;
		return !!key && isKeyOwnedBy(key, ownerId)
			&& url === `https://${this.configService.get("AWS_PUBLIC_BUCKET")}.s3.${this.configService.get("AWS_S3_REGION")}.amazonaws.com/${key}`;
	}

	async publishDraft(listingId: string, landlord: User): Promise<Listing> {
		const draft = await this.listingModel
			.findOne({ _id: new Types.ObjectId(listingId), landlord: new Types.ObjectId(landlord._id) })
			.select("isDraft availableFrom availableUntil")
			.lean()
			.exec();
		if (draft?.isDraft && draft.availableFrom) assertAvailableFromNotPast(draft.availableFrom);
		if (draft?.isDraft) assertAvailabilityWindow(draft.availableFrom, draft.availableUntil);
		const listing = await this.listingModel.findOneAndUpdate(
			{
				_id: new Types.ObjectId(listingId),
				landlord: new Types.ObjectId(landlord._id)
			},
			// Only the first publish of a draft owes students a new-home alert (sent on approval, ListingModerationService).
			{ $set: { isDraft: false, lastUpdated: new Date(), ...(draft?.isDraft ? { newListingAlertDue: true } : {}) } },
			{ new: true }
		);
		if (!listing) {
			throw new NotFoundException("Listing not found");
		}
		this.listingsGateway.emitListingUpdated(listing);
		return listing;
	}

	async deleteListing(
		listingId: string,
		landlord: User
	): Promise<{ message: string }> {
		if (!Types.ObjectId.isValid(listingId)) {
			throw new BadRequestException("Invalid listing ID");
		}

		const listing = await this.listingModel.findById(listingId);
		if (!listing) {
			throw new NotFoundException("Listing not found");
		}

		if (listing.landlord.toString() !== landlord._id.toString()) {
			throw new UnauthorizedException(
				"Unauthorized: You do not own this listing"
			);
		}

		// An accepted/signed application or any tenancy references the listing; deleting it would orphan them.
		if (await this.isLet(listing._id)) {
			throw new ConflictException("A listing with an accepted application or a tenancy cannot be deleted.");
		}

		// Before deleteOne: reject() reads the listing title. A failure keeps the listing so no deposit is orphaned.
		// Imported at call time: application.service imports this file, a top-level import would be circular.
		const { ApplicationService } = await import("../application/application.service");
		await this.moduleRef.get(ApplicationService, { strict: false }).releaseDeletedListing(listing._id);
		await this.listingModel.deleteOne({ _id: listingId });
		this.listingsGateway.emitListingDeleted(listing);
		return { message: "Listing successfully deleted" };
	}

	private async isLet(listingId: Types.ObjectId): Promise<boolean> {
		const [let_, tenancy] = await Promise.all([
			this.applicationModel.exists({ listing: listingId, stage: { $in: [ApplicationStage.ACCEPTED, ApplicationStage.SIGNED] } }),
			// A tenancy called off before it started (cancelledAt) never let the home.
			this.tenancyModel.exists({ listing: listingId, cancelledAt: null })
		]);
		return !!(let_ || tenancy);
	}

	/** An open offer, or an accepted application whose tenancy is not created yet (a retry builds it from the listing). */
	private async hasPendingTerms(listingId: Types.ObjectId): Promise<boolean> {
		if (await this.applicationModel.exists({ listing: listingId, stage: ApplicationStage.OFFERED, offerExpiresAt: { $gt: new Date() } })) return true;
		const accepted: Types.ObjectId[] = await this.applicationModel.distinct("_id", { listing: listingId, stage: ApplicationStage.ACCEPTED });
		if (accepted.length === 0) return false;
		const withTenancy = await this.tenancyModel.distinct("application", { application: { $in: accepted } }).exec();
		return withTenancy.length < accepted.length;
	}

	async getAllUnverifiedListings(): Promise<Listing[]> {
		return (
			(await this.listingModel
				.find({ isVerified: false, isDraft: false })
				.sort({ createdAt: -1 })
				.exec()) ?? []
		);
	}

	/** Listings a household has accepted, or let by a hand-made tenancy, whose tenancy has not ended: not open to applicants, so hidden from public search. */
	private async letListingIds(): Promise<Types.ObjectId[]> {
		const [accepted, manual] = await Promise.all([
			endedTenancyApplications(this.tenancyModel).then(ended => this.applicationModel.distinct("listing", {
				_id: { $nin: ended },
				stage: { $in: [ApplicationStage.ACCEPTED, ApplicationStage.SIGNED] }
			})),
			manualLetListingIds(this.tenancyModel)
		]);
		return [...accepted, ...manual];
	}

	/** Let to a household, or past its availableUntil: same rule as the search lists. */
	async isClosed(listing: Pick<Listing, "_id" | "availableUntil">): Promise<boolean> {
		if (listing.availableUntil && new Date(listing.availableUntil).getTime() <= Date.now()) return true;
		if ((await manualLetListingIds(this.tenancyModel, { listing: listing._id })).length > 0) return true;
		return Boolean(await this.applicationModel.exists({
			listing: listing._id,
			_id: { $nin: await endedTenancyApplications(this.tenancyModel) },
			stage: { $in: [ApplicationStage.ACCEPTED, ApplicationStage.SIGNED] }
		}));
	}

	async getAllVerifiedListings(): Promise<Listing[]> {
		const listings = await this.listingModel
			.find({ isVerified: true, isDraft: false, _id: { $nin: await this.letListingIds() }, $and: [stillAvailable()] })
			.select("-registerOfTitleKey -registrationNumber -likedBy")
			.exec();
		return listings;
	}

	/** Counts a public view of a published listing. Failures never block the page. */
	async recordView(id: string): Promise<void> {
		if (!Types.ObjectId.isValid(id)) return;
		await this.listingModel.updateOne({ _id: id }, { $inc: { views: 1 } }).exec().catch(() => undefined);
	}

	async findByLandlord(id: string): Promise<Listing[]> {
		return (await this.listingModel.find({ landlord: id }).exec()) ?? [];
	}

	async findListingById(id: string): Promise<Listing> {
		if (!Types.ObjectId.isValid(id)) {
			throw new BadRequestException("Invalid listing ID");
		}
		const listing = await this.listingModel.findById(id).exec();
		if (!listing) {
			throw new NotFoundException("Listing not found");
		}
		return listing;
	}

	/** The public fetch never returns registrationNumber (a title number, private), so read just the compliance fields here. */
	async isComplianceComplete(id: string): Promise<boolean> {
		const doc = await this.listingModel.findById(id).select("registrationNumber epcRating epcExpiry eicrExpiry gasSafetyExpiry hmoLicenceExpiry bedroomsCount").lean();
		return !!doc && complianceComplete(doc);
	}

	/** s.92B Antisocial Behaviour etc. (Scotland) Act 2004: a Scottish advert shows the owner's Landlord Registration Scotland number (format-checked), or "pending" while an application is undecided. The application reference is never returned. */
	async landlordRegistration(listing: Pick<Listing, "nation" | "landlord">): Promise<{ landlordRegistration?: string; landlordRegistrationPending?: boolean }> {
		if (listing.nation !== Nation.SCOTLAND || !listing.landlord || !this.userModel) return {};
		const owner = await this.userModel.findById(listing.landlord).select("registrations").lean().exec();
		const lrs = owner?.registrations?.filter(r => r.kind === RegistrationKind.LANDLORD_REGISTRATION_SCOTLAND) ?? [];
		const declared = lrs.find(r => r.status === RegistrationStatus.DECLARED);
		if (declared) return { landlordRegistration: declared.number };
		return lrs.some(r => r.status === RegistrationStatus.PENDING) ? { landlordRegistrationPending: true } : {};
	}

	async findPublishedListingById(id: string): Promise<Listing> {
		if (!Types.ObjectId.isValid(id)) {
			throw new BadRequestException("Invalid listing ID");
		}
		const listing = await this.listingModel
			.findOne({
				_id: id,
				isVerified: true,
				isDraft: false
			})
			.select("-registerOfTitleKey -registrationNumber -likedBy")
			.exec();
		if (!listing) {
			throw new NotFoundException("Listing not found");
		}
		return listing;
	}

	async likeListing(id: string, user: User): Promise<void> {
		if (!Types.ObjectId.isValid(id)) {
			throw new BadRequestException("Invalid listing ID");
		}
		const listing = await this.listingModel
			.findOneAndUpdate(
				{ _id: id, isVerified: true, isDraft: false },
				{ $addToSet: { likedBy: user._id } }
			)
			.exec();
		if (!listing) {
			throw new NotFoundException("Listing not found");
		}
	}

	async unlikeListing(id: string, user: User): Promise<void> {
		if (!Types.ObjectId.isValid(id)) {
			throw new BadRequestException("Invalid listing ID");
		}
		const listing = await this.listingModel
			.findOneAndUpdate(
				{ _id: id, isVerified: true, isDraft: false },
				{ $pull: { likedBy: user._id } }
			)
			.exec();
		if (!listing) {
			throw new NotFoundException("Listing not found");
		}
	}

	async getLiked(user: User): Promise<LikedListingsDto> {
		const listings = await this.listingModel
			.find({
				likedBy: user._id,
				isVerified: true,
				isDraft: false,
				_id: { $nin: await this.letListingIds() },
				$and: [stillAvailable()]
			})
			.select("-registerOfTitleKey -registrationNumber -likedBy")
			.exec();
		return {
			data: listings,
			total: listings.length
		};
	}

	/**
	 * Geocodes an address with Google when GOOGLE_GEOCODING_API_KEY is set.
	 * Without a key (local development) it returns null and the listing is
	 * published without a map position rather than failing.
	 */
	async getCoordinates(
		streetAddress: string,
		cityTown: string,
		postcode: string,
		country: string
	): Promise<{ formatted_address: string; lat: number; lng: number } | null> {
		const key = this.configService.get<string>("GOOGLE_GEOCODING_API_KEY");
		if (!key || key === "local-placeholder") {
			return null;
		}
		const address = `${streetAddress}, ${cityTown}, ${postcode}, ${country}`;
		const url = "https://maps.googleapis.com/maps/api/geocode/json";

		const res = await axios.get(url, { params: { address, key } });
		if (res.data.status !== "OK" || !res.data.results?.length) {
			throw new BadRequestException("Invalid address");
		}
		return {
			formatted_address: res.data.results[0].formatted_address,
			lat: res.data.results[0].geometry.location.lat,
			lng: res.data.results[0].geometry.location.lng
		};
	}

	/** Address suggestions for the landlord's "Add property" form (UK only). Without a key it returns []. */
	async lookupAddress(q: string): Promise<{
		formattedAddress: string;
		streetAddress: string;
		cityTown: string;
		postcode: string;
		country: string;
	}[]> {
		const key = this.configService.get<string>("GOOGLE_GEOCODING_API_KEY");
		if (!key || key === "local-placeholder") return [];
		let data: { status?: string; results?: any[] };
		try {
			({ data } = await axios.get("https://maps.googleapis.com/maps/api/geocode/json", {
				params: { address: q, components: "country:GB", region: "uk", bounds: LAUNCH_TOWN_BOUNDS, key },
				timeout: 5000
			}));
		} catch {
			// The axios error carries the request URL, key included: never pass it on.
			throw new BadGatewayException("Address lookup is unavailable");
		}
		if (data.status === "ZERO_RESULTS") return [];
		if (data.status !== "OK") throw new BadGatewayException("Address lookup is unavailable");
		return (data.results ?? []).slice(0, 5).map(result => {
			const part = (type: string) =>
				(result.address_components ?? []).find((c: { types: string[] }) => c.types.includes(type));
			return {
				formattedAddress: result.formatted_address ?? "",
				streetAddress: [part("street_number")?.long_name, part("route")?.long_name].filter(Boolean).join(" "),
				cityTown: (part("postal_town") ?? part("locality"))?.long_name ?? "",
				postcode: part("postal_code")?.long_name ?? "",
				country: part("country")?.long_name ?? ""
			};
		});
	}

	async filters(filters: ListingFilterDto): Promise<ListingWithCoordinates[]> {
		const query: any = {
			isDraft: false,
			isVerified: true,
			_id: { $nin: await this.letListingIds() },
			// $and, so the text search's $or below does not replace it.
			$and: [stillAvailable()]
		};
		const toNumber = (value: unknown): number | undefined => {
			if (value === undefined || value === null || value === "") {
				return undefined;
			}

			const numberValue = Number(value);
			return Number.isFinite(numberValue) ? numberValue : undefined;
		};
		const isPositive = (value: number | undefined): value is number =>
			value !== undefined && value > 0;
		const lat = toNumber(filters.lat);
		const lng = toNumber(filters.lng);
		const radius = toNumber(filters.radius);
		const numOfPeople = toNumber(filters.numOfPeople);
		const monthlyRentMin = toNumber(filters.monthlyRentMin);
		const monthlyRentMax = toNumber(filters.monthlyRentMax);
		const sizeSqMeters = toNumber(filters.sizeSqMeters);
		const minLat = toNumber(filters.minLat);
		const maxLat = toNumber(filters.maxLat);
		const minLng = toNumber(filters.minLng);
		const maxLng = toNumber(filters.maxLng);
		const maxRent = toNumber(filters.maxRent);
		const minBedrooms = toNumber(filters.minBedrooms);
		const hasBox = [minLat, maxLat, minLng, maxLng].every(
			value => value !== undefined
		);

		if (hasBox) {
			// The visible map area. Takes precedence over a centre point, since
			// $geoWithin and $near cannot both apply to the same field.
			query.location = {
				$geoWithin: {
					$box: [
						[minLng, minLat],
						[maxLng, maxLat]
					]
				}
			};
		} else if (lat !== undefined && lng !== undefined) {
			query.location = {
				$near: {
					$geometry: {
						type: "Point",
						coordinates: [lng, lat]
					},
					// Nearest first; only cut off by distance when asked to.
					...(isPositive(radius) ? { $maxDistance: radius } : {})
				}
			};
		}

		if (filters.propertyType) {
			query.propertyType = filters.propertyType;
		}

		if (isPositive(numOfPeople)) {
			query.numOfPeople = { $gte: numOfPeople };
		}

		if (isPositive(monthlyRentMin) || isPositive(monthlyRentMax)) {
			query.monthlyRent = {};

			if (isPositive(monthlyRentMin)) {
				query.monthlyRent.$gte = monthlyRentMin;
			}

			if (isPositive(monthlyRentMax)) {
				query.monthlyRent.$lte = monthlyRentMax;
			}
		}

		if (isPositive(sizeSqMeters)) {
			query.sizeSqMeters = { $gte: sizeSqMeters };
		}

		if (filters.amenities && filters.amenities.length > 0) {
			query.amenities = { $all: filters.amenities };
		}

		if (isPositive(minBedrooms)) {
			query.bedroomsCount = { $gte: minBedrooms };
		}

		if (typeof filters.billsIncluded === "boolean") {
			query.billsIncluded = filters.billsIncluded
				? true
				: { $ne: true };
		}

		if (filters.city?.trim()) {
			query.cityTown = new RegExp(escapeRegExp(filters.city.trim()), "i");
		}

		if (filters.text?.trim()) {
			const pattern = new RegExp(escapeRegExp(filters.text.trim()), "i");
			query.$or = [
				{ propertyTitle: pattern },
				{ propertyDesc: pattern },
				{ streetAddress: pattern },
				{ cityTown: pattern },
				{ postcodeZIP: pattern },
				{ formatted_address: pattern }
			];
		}

		if (isPositive(maxRent)) {
			// Listing rent is the whole-property monthly rent; students compare
			// what they each pay, so divide by the number of occupants.
			query.$expr = {
				$lte: [
					{
						$divide: [
							"$monthlyRent",
							{ $max: [{ $ifNull: ["$numOfPeople", 1] }, 1] }
						]
					},
					maxRent
				]
			};
		}

		let results = this.listingModel
			.find(query)
			.select("-registerOfTitleKey -registrationNumber -likedBy");

		const limit = toNumber(filters.limit);
		if (isPositive(limit)) {
			const page = Math.max(1, toNumber(filters.page) ?? 1);
			// $near already orders by distance; otherwise page in a stable order.
			if (!query.location) {
				results = results.sort({ _id: -1 });
			}
			results = results.skip((page - 1) * limit).limit(limit);
		}

		const listings = await results.lean().exec();
		return listings.map(withCoordinates);
	}
}

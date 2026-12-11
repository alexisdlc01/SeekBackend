import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectModel } from "@nestjs/mongoose";
import { ThrottlerStorage } from "@nestjs/throttler";
import { FilterQuery, Model, Types } from "mongoose";
import { Listing } from "./listings.schema";
import { User } from "../users/users.schema";
import { ListingsGateway } from "./listings.gateway";
import { ModerationStatus } from "./enums/moderation-status.enum";
import { AI_USER_LIMITS } from "../ai/ai.controller";
import { NotificationsService } from "../notifications/notifications.service";
import { NotificationKind } from "../notifications/notification-kind.enum";
import { NotificationTargetKind, notificationTarget } from "../notifications/links";
import { Role } from "../auth/role.enum";
import { UNIVERSITIES } from "../ai/search-parser";
import { haversineKm } from "../ai/ai.service";
import { stillAvailable, withCoordinates } from "./listings.service";
import { manualLetListingIds, Tenancy } from "../tenancies/tenancy.schema";

const RETRY_MS = 15 * 60 * 1000;
/** A student whose university is further than this from a new home is not alerted. */
const ALERT_RADIUS_KM = 25;
const ALERT_CONCURRENCY = 5;
const DEFAULT_UNIVERSITY = "University of St Andrews";

/**
 * Mongo clauses keeping students whose searchCriteria match the home; a criterion left empty/null matches anything,
 * and a value the listing lacks filters nobody. Distance is from the student's verified university, St Andrews when none or unknown.
 */
export function searchCriteriaMatch(bedroomsCount: number | null | undefined, rentPerPerson: number | null, distances: { name: string; km: number }[]): FilterQuery<User>[] {
	const clauses: FilterQuery<User>[] = [];
	if (bedroomsCount && bedroomsCount > 0) {
		clauses.push({ $or: [{ "searchCriteria.bedrooms": { $exists: false } }, { "searchCriteria.bedrooms": { $size: 0 } }, { "searchCriteria.bedrooms": Math.min(bedroomsCount, 5) }] });
	}
	if (rentPerPerson !== null) {
		clauses.push({ $or: [{ "searchCriteria.maxRentPerPerson": null }, { "searchCriteria.maxRentPerPerson": { $gte: rentPerPerson } }] });
	}
	if (distances.length) {
		const fallback = distances.find(d => d.name === DEFAULT_UNIVERSITY)!.km;
		clauses.push({ $or: [
			{ "searchCriteria.maxDistanceKm": null },
			// Far universities are already excluded by the radius rule, so only near ones need a branch.
			...distances.filter(d => d.km <= ALERT_RADIUS_KM).map(d => ({ university: d.name, "searchCriteria.maxDistanceKm": { $gte: d.km } })),
			{ university: { $nin: distances.map(d => d.name) }, "searchCriteria.maxDistanceKm": { $gte: fallback } }
		] });
	}
	return clauses;
}
const RETRY_BATCH = 25;
/** Same per-account Seek AI quota as /ai routes; false means "try later", never an error. */
export async function withinAiQuota(storage: ThrottlerStorage | undefined, userId: string): Promise<boolean> {
	if (!storage) return true;
	for (const { name, ttl, limit } of AI_USER_LIMITS) {
		const hit = await storage.increment(`${name}:${userId}`, ttl, limit, ttl, `${name}:${userId}`);
		if (hit.isBlocked) return false;
	}
	return true;
}

export const REQUIRED: [keyof Listing, string][] = [
	["propertyTitle", "title"],
	["propertyDesc", "description"],
	["propertyType", "property type"],
	["streetAddress", "street address"],
	["cityTown", "town"],
	["postcodeZIP", "postcode"],
	["monthlyRent", "monthly rent"],
	["numOfPeople", "number of tenants"],
	["bedroomsCount", "bedrooms"],
	["availableFrom", "available from date"]
];

const LINK = /(?:https?:\/\/|www\.)\S+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|co\.uk|uk|net|org|io|me|ly)\b/i;

/**
 * The contact or payment detail found in a landlord's text, or null. Narrower than Seek AI's
 * output filter, so honest text passes: "campus.Bills" is not a link and 01/09/26 is a date.
 */
export function unsafeListingDetail(text: string): string | null {
	// IBAN blocks after the bank code are digits, so a postcode district and words ("SE15 with easy tube link") pass under /i.
	// UK phones only (0, +44 or 0044 then 9+ digits), so years, dates, sizes and price ranges pass.
	const found = text.match(/\b[A-Z]{2}\d{2}\s?[A-Z0-9]{4}(?:\s?\d{4}){2,}\b|\bsort code\D{0,5}\d{6}\b|(?<![\w+(])(?:\+44|0044|\(?0)(?:[\s.()-]{0,2}\d){9,}|[\w.+-]+@[\w-]+(?:\.[\w-]+)+/i) ?? text.match(LINK);
	if (found) return found[0];
	// nn-nn-nn sort codes (exactly three pairs, so "12 14 16 18" sizes pass); dd/mm/yy and dd.mm.yy dates are fine.
	for (const [match, day, sep, month] of text.matchAll(/(?<!\d[-. /]?)\b(\d{2})([-. /])(\d{2})\2\d{2}\b(?![-. /]?\d)/g)) {
		const isDate = sep !== "-" && +day >= 1 && +day <= 31 && +month >= 1 && +month <= 12;
		if (!isDate) return match;
	}
	return null;
}

// shortcut: £150–£3000 per person per month is a sanity band for UK student rooms, not market data; widen it if real listings trip it.
const RENT_PER_PERSON = { min: 150, max: 3000 };

// Off-platform payment asks. "transfer" only counts when tied to before viewing / to hold / outside Seek, so "bank transfer accepted for rent" passes.
const OFF_PLATFORM_PAYMENT = new RegExp([
	"\\bwestern\\s+union\\b", "\\bmoney\\s?gram\\b", "\\bwire\\s+transfer\\b", "\\bbitcoin\\b", "\\bcrypto(?:currency)?\\b", "\\busdt\\b", "\\bgift\\s+cards?\\b",
	"\\bpaypal\\b", "\\brevolut\\b", "\\bvenmo\\b", "\\bcash\\s?app\\b", "\\bzelle\\b",
	"\\bpay(?:ing)?\\s[^.\\n]{0,40}?(?:\\b(?:deposit|rent|fees?|pounds?)\\b|£\\s?\\d)[^.\\n]{0,20}\\sbefore\\s+(?:the\\s+|any\\s+|you\\s+)?(?:view|visit)",
	"\\btransfer\\b[^.\\n]{0,40}\\b(?:before\\s+(?:the\\s+|any\\s+)?(?:viewing|visit)|to\\s+(?:hold|reserve|secure)|outside\\s+(?:of\\s+)?seek)"
].join("|"), "i");

// Zero-width chars are dropped; ._- become spaces ("western-union") and are also removed ("b.i.t.c.o.i.n"), testing both.
function offPlatformPayment(text: string): boolean {
	const t = text.normalize("NFKC").replace(/[\u200B-\u200D\uFEFF]/g, "");
	return OFF_PLATFORM_PAYMENT.test(t.replace(/(?<=\p{L})[._-]+(?=\p{L})/gu, " ")) || OFF_PLATFORM_PAYMENT.test(t.replace(/(?<=\p{L})[._-]+(?=\p{L})/gu, ""));
}

/** Deterministic checks; each failure is a sentence telling the landlord what to fix. */
const VIDEO_HOSTS = ["youtube.com", "youtu.be", "vimeo.com", "matterport.com"];

/** The web form takes free text, so "www.youtube.com/..." without a scheme is accepted (as https); any explicit non-https scheme is not. */
function isVideoTourLink(value: string): boolean {
	try {
		const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
		return url.protocol === "https:" && VIDEO_HOSTS.some(h => url.hostname === h || url.hostname.endsWith(`.${h}`));
	} catch {
		return false;
	}
}

export function listingRuleFailures(listing: Partial<Listing>, now: Date, geocodingEnabled: boolean): string[] {
	const reasons: string[] = [];
	const missing = REQUIRED.filter(([key]) => listing[key] === undefined || listing[key] === null || listing[key] === "").map(([, label]) => label);
	if (missing.length) reasons.push(`Add the missing details: ${missing.join(", ")}.`);
	// Without a geocoding key (local development) no listing has a map position, so the check is skipped.
	if (geocodingEnabled && listing.location?.coordinates?.length !== 2) {
		reasons.push("We could not find this address on the map. Check the street address and postcode.");
	}
	for (const [field, label] of [["gasSafetyExpiry", "gas safety certificate"], ["eicrExpiry", "electrical safety report (EICR)"]] as const) {
		const expiry = listing[field];
		if (expiry && new Date(expiry).getTime() + 86_400_000 <= now.getTime()) reasons.push(`Your ${label} has expired. Renew it and update the expiry date.`);
	}
	if (typeof listing.monthlyRent === "number") {
		const perPerson = listing.monthlyRent / Math.max(1, listing.numOfPeople ?? 1);
		if (perPerson < RENT_PER_PERSON.min || perPerson > RENT_PER_PERSON.max) {
			reasons.push(`Rent works out at £${Math.round(perPerson)} per person per month. Check the monthly rent is for the whole property and the number of tenants is right.`);
		}
	}
	if ((listing.photos?.length ?? 0) < 3) reasons.push("Add at least 3 photos.");
	// Contact or payment details let a scammer take students off the platform. Amenities are free text shown to students too.
	const text = [listing.propertyTitle, listing.propertyDesc, ...(listing.amenities ?? []), ...(listing.requirements ?? []).flatMap(r => [r?.name, r?.desc])].filter(Boolean).join("\n");
	const unsafe = unsafeListingDetail(text);
	if (unsafe) {
		reasons.push(`Remove phone numbers, e-mail addresses, links and bank details from the title, description, amenities and requirements (we found "${unsafe.slice(0, 60)}"): students contact you and pay through Seek.`);
	}
	if (offPlatformPayment(text)) {
		reasons.push("Remove any request to pay rent, deposits or fees outside Seek, or before a viewing (wire transfers, gift cards, crypto): students pay through Seek.");
	}
	if (listing.videoTourLink?.trim() && !isVideoTourLink(listing.videoTourLink.trim())) reasons.push("Video tour must be a YouTube, Vimeo or Matterport link.");
	return reasons;
}

@Injectable()
export class ListingModerationService implements OnApplicationBootstrap, OnModuleDestroy {
	private readonly logger = new Logger(ListingModerationService.name);
	private interval?: NodeJS.Timeout;
	private running = false;

	constructor(
		@InjectModel(Listing.name) private readonly listingModel: Model<Listing>,
		private readonly gateway: ListingsGateway,
		private readonly config: ConfigService,
		@Optional() private readonly notifications?: NotificationsService,
		@Optional() @InjectModel(User.name) private readonly userModel?: Model<User>,
		@Optional() @InjectModel(Tenancy.name) private readonly tenancyModel?: Model<Tenancy>
	) {}

	/** Re-decides listings left PENDING (by the old AI check), the old admin queue (never checked) and live listings with an expired certificate. Disabled under NODE_ENV=test. */
	onApplicationBootstrap() {
		if (this.config.get<string>("NODE_ENV") === "test" || process.env.NODE_ENV === "test") return;
		this.interval = setInterval(() => void this.retryPending(), RETRY_MS);
		this.interval.unref();
	}

	onModuleDestroy() {
		if (this.interval) clearInterval(this.interval);
	}

	async retryPending(): Promise<void> {
		if (this.running) return;
		this.running = true;
		try {
			// The expiry date is the last valid day: expired only from the day after.
			const expiredBefore = new Date(Date.now() - 86_400_000);
			const pending = await this.listingModel
				.find({
					isDraft: false,
					$or: [
						{ isVerified: false, moderationStatus: { $in: [ModerationStatus.PENDING, null] } },
						// A live listing whose gas or EICR certificate has since expired goes back through the rules (and offline).
						{ isVerified: true, $or: [{ gasSafetyExpiry: { $lt: expiredBefore } }, { eicrExpiry: { $lt: expiredBefore } }] }
					]
				})
				.select("_id")
				.sort({ moderatedAt: 1 })
				.limit(RETRY_BATCH)
				.lean()
				.exec();
			for (const { _id } of pending) await this.moderate(_id);
		} catch (error) {
			this.logger.error(`Listing moderation retry failed: ${(error as Error)?.message}`);
		} finally {
			this.running = false;
		}
	}

	/**
	 * Checks a published listing against the rules only (no AI) and sets isVerified.
	 */
	async moderate(listingId: Types.ObjectId | string): Promise<Listing | null> {
		const listing = await this.listingModel.findById(listingId).lean().exec();
		if (!listing || listing.isDraft) return null;
		const key = this.config.get<string>("GOOGLE_GEOCODING_API_KEY");
		const reasons = listingRuleFailures(listing, new Date(), Boolean(key && key !== "local-placeholder"));
		// A suspended landlord's listing never goes back online, whoever edited it.
		const owner = await this.userModel?.findById(listing.landlord).select("suspendedAt deletedAt").lean().exec();
		if (owner?.deletedAt) reasons.unshift("This account was deleted.");
		else if (owner?.suspendedAt) reasons.unshift("This account is suspended.");
		const status = reasons.length ? ModerationStatus.NEEDS_CHANGES : ModerationStatus.APPROVED;
		// Only if nothing changed since it was read: a newer edit runs its own check.
		const updated = await this.listingModel.findOneAndUpdate(
			{ _id: listing._id, isDraft: false, ...(listing.lastUpdated ? { lastUpdated: listing.lastUpdated } : {}) },
			{ $set: { isVerified: status === ModerationStatus.APPROVED, moderationStatus: status, moderationReasons: reasons, moderatedAt: new Date() } },
			{ new: true }
		).exec();
		if (!updated) return null;
		this.gateway.emitListingUpdated(updated);
		// In the background: the landlord's save never waits on, or fails because of, the student alerts.
		if (status === ModerationStatus.APPROVED) void this.alertNewListing(listing._id);
		if (status === ModerationStatus.NEEDS_CHANGES) {
			await this.notifications?.notify({
				user: listing.landlord,
				kind: NotificationKind.LISTING_NEEDS_CHANGES,
				title: `${listing.propertyTitle || "Your listing"} needs changes before it goes live`,
				body: reasons.join(" "),
				link: "/listings",
				dedupeKey: `listing-moderation:${listing._id.toString()}:${new Date(listing.lastUpdated ?? 0).getTime()}`
			});
		}
		return updated;
	}

	/**
	 * Tells eligible students a new home is on the market, once per listing: only a listing whose
	 * draft was published (newListingAlertDue) and that is now public, claimed before any send. Never throws.
	 */
	async alertNewListing(listingId: Types.ObjectId | string): Promise<number> {
		if (!this.userModel || !this.notifications) return 0;
		try {
			// A draft can already have a tenancy made by hand: a let home is not on the market.
			if (this.tenancyModel && (await manualLetListingIds(this.tenancyModel, { listing: listingId })).length > 0) return 0;
			// Same rule as the public lists (isVerified, not a draft, still available); a never-public listing has no accepted application.
			const listing = await this.listingModel.findOneAndUpdate(
				{ _id: listingId, isDraft: false, isVerified: true, newListingAlertDue: true, newListingAlertSentAt: null, $and: [stillAvailable()] },
				{ $set: { newListingAlertSentAt: new Date() }, $unset: { newListingAlertDue: 1 } },
				{ new: true }
			).lean().exec();
			if (!listing) return 0;
			const { lat, lng, rentPerPerson } = withCoordinates(listing as Listing);
			const distances = lat === null || lng === null ? [] : UNIVERSITIES.map(u => ({ name: u.name, km: haversineKm(u, { lat, lng }) }));
			// Students at a known university far from the home are skipped; no or unknown university gets every alert.
			const far = distances.filter(d => d.km > ALERT_RADIUS_KM).map(d => d.name);
			const owner = await this.userModel.findById(listing.landlord).select("team.user").lean().exec();
			const excluded = [listing.landlord, ...(owner?.team ?? []).map(member => member.user)].filter(Boolean);
			const town = listing.cityTown?.trim();
			const name = listing.propertyTitle?.trim() || listing.streetAddress?.trim() || "a new home";
			const from = listing.availableFrom
				? new Date(listing.availableFrom).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" })
				: null;
			const body = [
				rentPerPerson !== null ? `£${rentPerPerson} per person` : null,
				listing.bedroomsCount ? `${listing.bedroomsCount} bedroom${listing.bedroomsCount === 1 ? "" : "s"}` : null,
				from ? `available from ${from}` : null
			].filter(Boolean).join(" · ");
			const criteria = searchCriteriaMatch(listing.bedroomsCount, rentPerPerson, distances);
			let sent = 0;
			await this.userModel
				.find({
					role: Role.STUDENT,
					isVerified: true,
					suspendedAt: null,
					deletedAt: null,
					"notificationPrefs.newListingAlerts": { $ne: false },
					_id: { $nin: excluded },
					...(far.length ? { university: { $nin: far } } : {}),
					...(criteria.length ? { $and: criteria } : {})
				})
				.select("_id")
				.lean()
				.cursor()
				.eachAsync(async student => {
					const ok = await this.notifications!.notify({
						user: student._id,
						kind: NotificationKind.NEW_LISTING,
						title: town ? `New home in ${town}: ${name}` : `New home: ${name}`,
						body: body || undefined,
						...notificationTarget("student", NotificationTargetKind.LISTING, listing._id),
						dedupeKey: `new-listing:${listing._id.toString()}`
					});
					if (ok) sent++;
				}, { parallel: ALERT_CONCURRENCY });
			this.logger.log(`New-home alert for listing ${listing._id.toString()} sent to ${sent} students`);
			return sent;
		} catch (error) {
			this.logger.error(`New-home alert failed for listing ${listingId.toString()}: ${(error as Error)?.message}`);
			return 0;
		}
	}
}

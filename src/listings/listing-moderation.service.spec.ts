import { Types } from "mongoose";
import { ListingModerationService, listingRuleFailures, unsafeListingDetail, withinAiQuota } from "./listing-moderation.service";
import { normaliseVideoLink } from "./dto/create-listing.dto";
import { ModerationStatus } from "./enums/moderation-status.enum";

const NOW = new Date("2026-11-12T12:00:00Z");

function goodListing(overrides: Record<string, unknown> = {}) {
	return {
		_id: new Types.ObjectId(),
		landlord: new Types.ObjectId(),
		isDraft: false,
		isVerified: false,
		lastUpdated: new Date("2026-11-12T11:00:00Z"),
		propertyTitle: "Bright 3-bed flat on Market Street",
		propertyDesc: "Five minutes from the Quad, furnished, gas central heating.",
		propertyType: "FLAT",
		streetAddress: "12 Market Street",
		cityTown: "St Andrews",
		postcodeZIP: "KY16 9NS",
		monthlyRent: 1800,
		numOfPeople: 3,
		bedroomsCount: 3,
		availableFrom: new Date("2027-09-01"),
		photos: ["a.jpg", "b.jpg", "c.jpg"],
		location: { type: "Point", coordinates: [-2.79, 56.34] },
		gasSafetyExpiry: new Date("2027-06-01"),
		eicrExpiry: new Date("2029-01-01"),
		...overrides
	};
}

describe("listingRuleFailures", () => {
	it("passes a complete listing", () => {
		expect(listingRuleFailures(goodListing() as never, NOW, true)).toEqual([]);
	});

	it("says what to fix for each failed rule", () => {
		const reasons = listingRuleFailures(goodListing({
			propertyDesc: "",
			postcodeZIP: undefined,
			location: undefined,
			gasSafetyExpiry: new Date("2026-01-01"),
			monthlyRent: 15000,
			numOfPeople: 3,
			photos: ["a.jpg"]
		}) as never, NOW, true);
		expect(reasons).toEqual([
			"Add the missing details: description, postcode.",
			expect.stringContaining("could not find this address"),
			expect.stringContaining("gas safety certificate has expired"),
			expect.stringContaining("£5000 per person"),
			"Add at least 3 photos."
		]);
	});

	it("skips the map check without a geocoding key and flags contact details in the text", () => {
		const reasons = listingRuleFailures(goodListing({ location: undefined, propertyDesc: "WhatsApp me on 07700 900123" }) as never, NOW, false);
		expect(reasons).toEqual([expect.stringContaining('Remove phone numbers, e-mail addresses, links and bank details from the title, description, amenities and requirements (we found "07700 900123")')]);
	});

	it("checks the landlord's requirements students see, for contact details and off-platform payment asks", () => {
		const reasons = listingRuleFailures(goodListing({ requirements: [{ name: "Holding fee", desc: "Pay £300 by Western Union before viewing, WhatsApp 07700 900123", required: true }] }) as never, NOW, true);
		expect(reasons).toEqual([expect.stringContaining('"07700 900123"'), expect.stringContaining("outside Seek")]);
	});

	it("checks the free-text amenities students see, not only the title and description", () => {
		const reasons = listingRuleFailures(goodListing({ amenities: ["Wifi", "Deposit by transfer 12-34-56"] }) as never, NOW, true);
		expect(reasons).toEqual([expect.stringContaining('"12-34-56"')]);
	});

	it("accepts YouTube, Vimeo and Matterport video tours, with or without https://", () => {
		for (const videoTourLink of ["https://www.youtube.com/watch?v=abc", "https://youtu.be/abc", "www.youtube.com/watch?v=abc", "https://vimeo.com/1", "https://my.matterport.com/show/?m=x"]) {
			expect(listingRuleFailures(goodListing({ videoTourLink }) as never, NOW, true)).toEqual([]);
		}
	});

	it("rejects a video tour that is not a video-site https link", () => {
		for (const videoTourLink of ["https://wa.me/447700900123", "http://youtube.com/x", "https://youtube.com.evil.io/x", "javascript:alert(1)", "https://evilyoutube.com/x"]) {
			expect(listingRuleFailures(goodListing({ videoTourLink }) as never, NOW, true)).toEqual(["Video tour must be a YouTube, Vimeo or Matterport link."]);
		}
	});
});

describe("unsafeListingDetail", () => {
	it("passes honest text: a missing space after a full stop, and dd/mm/yy dates", () => {
		expect(unsafeListingDetail("Close to campus.Bills included")).toBeNull();
		expect(unsafeListingDetail("Available from 01/09/26 or 01.09.26, 1 Sept 2026, rent £1,800")).toBeNull();
		expect(unsafeListingDetail("Five minutes from the Quad. Postcode KY16 9NS.")).toBeNull();
		expect(unsafeListingDetail("Available for the 2026-2027 academic year, £1200-1500 a month")).toBeNull();
		expect(unsafeListingDetail("Call 0207-946-0000")).toBe("0207-946-0000");
		expect(unsafeListingDetail("Flat in SE15 with easy tube link")).toBeNull();
		expect(unsafeListingDetail("Located in LS12 near main road and park")).toBeNull();
	});

	it("only flags UK phone formats, not years, spaced dates or sizes", () => {
		expect(unsafeListingDetail("Tenancy for the 2026 2027 academic year")).toBeNull();
		expect(unsafeListingDetail("Available 01 09 2026")).toBeNull();
		expect(unsafeListingDetail("Rooms: 12 14 16 18 sq m")).toBeNull();
		expect(unsafeListingDetail("Text +44 7700-900123")).toBe("+44 7700-900123");
		expect(unsafeListingDetail("Ring 0044 7700 900123")).toBe("0044 7700 900123");
		expect(unsafeListingDetail("Office (020) 7946 0000")).toBe("(020) 7946 0000");
		expect(unsafeListingDetail("Call 07700.900.123")).toBe("07700.900.123");
		expect(unsafeListingDetail("Available 01.09.2026 - 30.06.2027")).toBeNull();
		expect(unsafeListingDetail("Tenancy 01.09.26 - 30.06.27")).toBeNull();
	});

	it("catches phones, e-mails, links, sort codes and IBANs", () => {
		expect(unsafeListingDetail("WhatsApp 07700 900123 to view")).toBe("07700 900123");
		expect(unsafeListingDetail("mail me: jo@example.com")).toBe("jo@example.com");
		expect(unsafeListingDetail("see www.myflat.example")).toBe("www.myflat.example");
		expect(unsafeListingDetail("photos at myflat.co.uk")).toBe("myflat.co.uk");
		expect(unsafeListingDetail("sort code 12-34-56")).toBe("12-34-56");
		expect(unsafeListingDetail("pay to 20 45 99")).toBe("20 45 99");
		expect(unsafeListingDetail("IBAN GB29 NWBK 6016 1331 9268 19")).toMatch(/^GB29 NWBK/);
		expect(unsafeListingDetail("iban gb29 nwbk 6016 1331 9268 19")).toMatch(/^gb29 nwbk/);
	});
});

describe("withinAiQuota", () => {
	it("reports blocked when the shared Seek AI quota is used up", async () => {
		const storage = { increment: jest.fn().mockResolvedValue({ isBlocked: true }) };
		await expect(withinAiQuota(storage as never, "u1")).resolves.toBe(false);
		expect(storage.increment).toHaveBeenCalledWith("ai-min:u1", 60_000, 10, 60_000, "ai-min:u1");
	});
});

describe("scam rule", () => {
	it("flags off-platform payment asks, not an ordinary bank transfer", () => {
		const flagged = listingRuleFailures(goodListing({ propertyDesc: "Pay the deposit before the viewing by Western Union." }) as never, NOW, true);
		expect(flagged).toEqual([expect.stringContaining("outside Seek")]);
		expect(listingRuleFailures(goodListing({ amenities: ["western union"] }) as never, NOW, true)).toEqual([expect.stringContaining("outside Seek")]);
		expect(listingRuleFailures(goodListing({ propertyDesc: "Pay in bit\u200bcoin or b.i.t.c.o.i.n or western-union" }) as never, NOW, true)).toEqual([expect.stringContaining("outside Seek")]);
		for (const desc of ["Please pay the first month's rent before viewing", "Send 200 pounds to hold the room via PayPal", "Pay by Revolut or Venmo before you visit", "pay a 200 pound deposit before viewing", "pay the holding deposit before the viewing"]) {
			expect(listingRuleFailures(goodListing({ propertyDesc: desc }) as never, NOW, true)).toEqual([expect.stringContaining("outside Seek")]);
		}
		expect(listingRuleFailures(goodListing({ propertyDesc: "Bank transfer accepted for rent, paid monthly through Seek." }) as never, NOW, true)).toEqual([]);
	});
});

describe("ListingModerationService.moderate", () => {
	function setup(listing: Record<string, unknown>) {
		const listingModel = {
			findById: jest.fn().mockReturnValue({ lean: () => ({ exec: jest.fn().mockResolvedValue(listing) }) }),
			findOneAndUpdate: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue({ ...listing }) })
		};
		const config = { get: jest.fn((key: string) => (key === "GOOGLE_GEOCODING_API_KEY" ? "real-key" : undefined)) };
		const notifications = { notify: jest.fn().mockResolvedValue(true) };
		const service = new ListingModerationService(listingModel as never, { emitListingUpdated: jest.fn() } as never, config as never, notifications as never);
		return { service, notifications, written: () => listingModel.findOneAndUpdate.mock.calls[0] };
	}

	it("approves a clean listing by the rules alone and guards the write on lastUpdated", async () => {
		const listing = goodListing();
		const { service, written } = setup(listing);
		await service.moderate(listing._id);
		const [filter, update] = written();
		expect(filter).toEqual({ _id: listing._id, isDraft: false, lastUpdated: listing.lastUpdated });
		expect(update.$set).toEqual(expect.objectContaining({ isVerified: true, moderationStatus: ModerationStatus.APPROVED, moderationReasons: [] }));
	});

	it("sends a failing listing back to the landlord, never PENDING", async () => {
		const listing = goodListing({ photos: [] });
		const { service, written, notifications } = setup(listing);
		await service.moderate(listing._id);
		expect(written()[1].$set).toEqual(expect.objectContaining({ isVerified: false, moderationStatus: ModerationStatus.NEEDS_CHANGES, moderationReasons: ["Add at least 3 photos."] }));
		expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ user: listing.landlord, kind: "LISTING_NEEDS_CHANGES" }));
	});

	it("treats the printed expiry day as still valid", () => {
		const expiry = new Date("2026-06-01T00:00:00Z");
		const failures = (at: string) => listingRuleFailures(goodListing({ gasSafetyExpiry: expiry }) as never, new Date(at), false).filter(r => r.includes("expired"));
		expect(failures("2026-06-01T15:00:00Z")).toHaveLength(0);
		expect(failures("2026-06-02T00:00:00Z")).toHaveLength(1);
	});

	it("retries every pending or never-checked live listing", async () => {
		const ids = [new Types.ObjectId(), new Types.ObjectId()];
		const sort = jest.fn().mockReturnValue({ limit: () => ({ lean: () => ({ exec: jest.fn().mockResolvedValue(ids.map(_id => ({ _id }))) }) }) });
		const find = jest.fn().mockReturnValue({ select: () => ({ sort }) });
		const service = new ListingModerationService({ find } as never, {} as never, {} as never);
		const moderate = jest.spyOn(service, "moderate").mockResolvedValue(null);
		await service.retryPending();
		const filter = find.mock.calls[0][0];
		expect(filter.isDraft).toBe(false);
		expect(filter.$or[0]).toEqual({ isVerified: false, moderationStatus: { $in: [ModerationStatus.PENDING, null] } });
		// A live listing whose gas or EICR certificate expired since approval is re-checked too.
		expect(filter.$or[1]).toEqual({ isVerified: true, $or: [{ gasSafetyExpiry: { $lt: expect.any(Date) } }, { eicrExpiry: { $lt: expect.any(Date) } }] });
		expect(moderate.mock.calls.map(call => call[0])).toEqual(ids);
		expect(sort).toHaveBeenCalledWith({ moderatedAt: 1 });
	});

	it.each([
		[{ suspendedAt: new Date() }, "This account is suspended."],
		[{ deletedAt: new Date() }, "This account was deleted."]
	])("keeps a suspended or deleted landlord's listing offline even when it passes every check (%o)", async (owner, reason) => {
		const listing = goodListing();
		const listingModel = {
			findById: jest.fn().mockReturnValue({ lean: () => ({ exec: jest.fn().mockResolvedValue(listing) }) }),
			findOneAndUpdate: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(listing) })
		};
		const userModel = { findById: jest.fn().mockReturnValue({ select: () => ({ lean: () => ({ exec: jest.fn().mockResolvedValue({ _id: "landlord", ...owner }) }) }) }) };
		const config = { get: jest.fn((key: string) => (key === "GOOGLE_GEOCODING_API_KEY" ? "real-key" : undefined)) };
		const service = new ListingModerationService(listingModel as never, { emitListingUpdated: jest.fn() } as never, config as never, undefined, userModel as never);
		await service.moderate(listing._id);
		const $set = listingModel.findOneAndUpdate.mock.calls[0][1].$set;
		expect($set).toEqual(expect.objectContaining({ isVerified: false, moderationStatus: ModerationStatus.NEEDS_CHANGES }));
		expect($set.moderationReasons[0]).toBe(reason);
	});
});

describe("ListingModerationService.alertNewListing", () => {
	// sift is the matcher mongoose itself uses: the user filter is checked with real Mongo semantics.
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	const sift = require("sift").default as (query: object) => (doc: object) => boolean;
	const LANDLORD = "landlord-1";
	const STUDENTS = [
		{ _id: "ok", role: "STUDENT", isVerified: true },
		{ _id: "st-andrews", role: "STUDENT", isVerified: true, university: "University of St Andrews", notificationPrefs: { newListingAlerts: true } },
		{ _id: "unknown-uni", role: "STUDENT", isVerified: true, university: "Some College" },
		{ _id: "far", role: "STUDENT", isVerified: true, university: "UCL" },
		{ _id: "opted-out", role: "STUDENT", isVerified: true, notificationPrefs: { newListingAlerts: false } },
		{ _id: "suspended", role: "STUDENT", isVerified: true, suspendedAt: new Date() },
		{ _id: "deleted", role: "STUDENT", isVerified: true, deletedAt: new Date() },
		{ _id: "unverified", role: "STUDENT", isVerified: false },
		{ _id: "landlord", role: "LANDLORD_AGENCY", isVerified: true },
		{ _id: "team-member", role: "STUDENT", isVerified: true }
	];

	/** A listing store that applies the claim filter and update for real, so a second claim fails. */
	function setup(stored: Record<string, unknown>, students: Record<string, unknown>[] = STUDENTS) {
		const doc: Record<string, unknown> = { ...stored };
		const claim = jest.fn((filter: Record<string, unknown>, update: { $set: object; $unset: Record<string, 1> }) => ({
			lean: () => ({
				exec: async () => {
					const { _id, ...rest } = filter;
					if (_id !== doc._id || !sift(rest)(doc)) return null;
					Object.assign(doc, update.$set);
					for (const key of Object.keys(update.$unset)) delete doc[key];
					return { ...doc };
				}
			})
		}));
		const find = jest.fn((filter: object) => ({
			select: () => ({ lean: () => ({ cursor: () => ({
				eachAsync: async (fn: (s: { _id: string }) => Promise<void>) => {
					for (const student of students.filter(sift(filter))) await fn({ _id: student._id as string });
				}
			}) }) })
		}));
		const userModel = {
			findById: jest.fn().mockReturnValue({ select: () => ({ lean: () => ({ exec: jest.fn().mockResolvedValue({ team: [{ user: "team-member" }] }) }) }) }),
			find
		};
		const notifications = { notify: jest.fn().mockResolvedValue(true) };
		const service = new ListingModerationService({ findOneAndUpdate: claim } as never, {} as never, {} as never, notifications as never, userModel as never);
		const notified = () => notifications.notify.mock.calls.map(call => call[0].user);
		return { service, notifications, notified, doc, find };
	}

	const published = (overrides: Record<string, unknown> = {}) => goodListing({ landlord: LANDLORD, isVerified: true, newListingAlertDue: true, ...overrides });

	it("fires once on publish, to eligible students near the home, with a link to its public page", async () => {
		const listing = published();
		const { service, notifications, notified, doc } = setup(listing);
		await expect(service.alertNewListing(listing._id)).resolves.toBe(3);
		expect(notified()).toEqual(["ok", "st-andrews", "unknown-uni"]);
		expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
			kind: "NEW_LISTING",
			title: "New home in St Andrews: Bright 3-bed flat on Market Street",
			body: "£600 per person · 3 bedrooms · available from 1 September 2027",
			link: `/link/location/${listing._id.toString()}/details`,
			target: { kind: "LISTING", screen: "listing", id: listing._id.toString(), mobile: `/(app)/location/${listing._id.toString()}/details` }
		}));
		expect(doc.newListingAlertSentAt).toBeInstanceOf(Date);
		expect(doc.newListingAlertDue).toBeUndefined();
	});

	it("doesn't fire twice on re-approval or after an edit", async () => {
		const listing = published();
		const { service, notifications } = setup(listing);
		await service.alertNewListing(listing._id);
		await expect(service.alertNewListing(listing._id)).resolves.toBe(0);
		expect(notifications.notify).toHaveBeenCalledTimes(3);
	});

	it.each([
		["a draft", { isDraft: true }],
		["a listing pending moderation", { isVerified: false, moderationStatus: ModerationStatus.PENDING }],
		["a listing live before alerts existed (no due marker)", { newListingAlertDue: undefined }],
		["a listing past its availableUntil", { availableUntil: new Date("2020-01-01") }]
	])("doesn't fire for %s", async (_label, overrides) => {
		const listing = published(overrides);
		const { service, notifications, find } = setup(listing);
		await expect(service.alertNewListing(listing._id)).resolves.toBe(0);
		expect(find).not.toHaveBeenCalled();
		expect(notifications.notify).not.toHaveBeenCalled();
	});

	it("alerts every university when the home has no map position", async () => {
		const listing = published({ location: undefined });
		const { service, notified } = setup(listing);
		await service.alertNewListing(listing._id);
		expect(notified()).toEqual(["ok", "st-andrews", "unknown-uni", "far"]);
	});

	it("is triggered in the background by an approval, never by a failed check", async () => {
		for (const [listing, calls] of [[goodListing(), 1], [goodListing({ photos: [] }), 0]] as const) {
			const listingModel = {
				findById: jest.fn().mockReturnValue({ lean: () => ({ exec: jest.fn().mockResolvedValue(listing) }) }),
				findOneAndUpdate: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue({ ...listing }) })
			};
			const config = { get: jest.fn((key: string) => (key === "GOOGLE_GEOCODING_API_KEY" ? "real-key" : undefined)) };
			const service = new ListingModerationService(listingModel as never, { emitListingUpdated: jest.fn() } as never, config as never, { notify: jest.fn() } as never);
			const alert = jest.spyOn(service, "alertNewListing").mockReturnValue(new Promise(() => undefined));
			await service.moderate(listing._id);
			expect(alert).toHaveBeenCalledTimes(calls);
		}
	});

	describe("search criteria", () => {
		const student = (_id: string, searchCriteria?: object, university?: string) => ({ _id, role: "STUDENT", isVerified: true, university, searchCriteria });
		// ~3.2 km north of the University of St Andrews; £600 per person, 3 bedrooms.
		const nearStAndrews = { type: "Point", coordinates: [-2.79, 56.37] };

		it("only alerts students whose bedrooms, rent and distance match; no criteria or a skip gets everything", async () => {
			const listing = published({ location: nearStAndrews });
			const { service, notified, find } = setup(listing, [
				student("no-criteria"),
				student("skipped", { bedrooms: [], maxRentPerPerson: null, maxDistanceKm: null, savedAt: new Date() }),
				student("match", { bedrooms: [2, 3], maxRentPerPerson: 650, maxDistanceKm: 5 }, "University of St Andrews"),
				student("wrong-beds", { bedrooms: [1, 2] }),
				student("too-dear", { maxRentPerPerson: 550 }),
				student("exact-rent", { maxRentPerPerson: 600 }),
				student("too-far", { maxDistanceKm: 1 }, "University of St Andrews"),
				student("no-uni-close", { maxDistanceKm: 5 }),
				student("no-uni-far", { maxDistanceKm: 1 })
			]);
			await expect(service.alertNewListing(listing._id)).resolves.toBe(5);
			expect(notified()).toEqual(["no-criteria", "skipped", "match", "exact-rent", "no-uni-close"]);
			expect((find.mock.calls[0][0] as { $and: object[] }).$and[0]).toEqual({ $or: [
				{ "searchCriteria.bedrooms": { $exists: false } }, { "searchCriteria.bedrooms": { $size: 0 } }, { "searchCriteria.bedrooms": 3 }
			] });
		});

		it("puts 6 bedrooms in the 5+ bucket", async () => {
			const listing = published({ bedroomsCount: 6, monthlyRent: 3600, numOfPeople: 6 });
			const { service, notified } = setup(listing, [student("five-plus", { bedrooms: [5] }), student("four", { bedrooms: [4] })]);
			await service.alertNewListing(listing._id);
			expect(notified()).toEqual(["five-plus"]);
		});

		it("doesn't filter on what the listing lacks (bedrooms, rent, map position)", async () => {
			const listing = published({ bedroomsCount: undefined, monthlyRent: undefined, location: undefined });
			const { service, notified, find } = setup(listing, [
				student("four", { bedrooms: [4] }), student("too-dear", { maxRentPerPerson: 50 }), student("too-far", { maxDistanceKm: 0.5 })
			]);
			await service.alertNewListing(listing._id);
			expect(notified()).toEqual(["four", "too-dear", "too-far"]);
			expect(find.mock.calls[0][0]).not.toHaveProperty("$and");
		});

		it("measures distance from the student's own university, St Andrews when they have none", async () => {
			const listing = published({ location: { type: "Point", coordinates: [-3.1892, 55.9445] } }); // University of Edinburgh
			const { service, notified } = setup(listing, [
				student("edinburgh", { maxDistanceKm: 2 }, "University of Edinburgh"),
				student("no-uni", { maxDistanceKm: 2 }),
				student("unknown-uni", { maxDistanceKm: 2 }, "Some College")
			]);
			await service.alertNewListing(listing._id);
			expect(notified()).toEqual(["edinburgh"]);
		});
	});

	it("logs and never throws when sending fails", async () => {
		const listing = published();
		const { service, notifications } = setup(listing);
		notifications.notify.mockRejectedValue(new Error("boom"));
		await expect(service.alertNewListing(listing._id)).resolves.toBe(0);
	});
});

describe("normaliseVideoLink", () => {
	it("stores a scheme-less or upper-case-scheme link as https://", () => {
		expect(normaliseVideoLink(" www.youtube.com/watch?v=abc ")).toBe("https://www.youtube.com/watch?v=abc");
		expect(normaliseVideoLink("youtu.be/abc")).toBe("https://youtu.be/abc");
		expect(normaliseVideoLink("HTTPS://youtube.com/x")).toBe("https://youtube.com/x");
		expect(normaliseVideoLink("https://vimeo.com/1")).toBe("https://vimeo.com/1");
	});
	it("leaves other schemes and non-strings for the moderation rule to reject", () => {
		expect(normaliseVideoLink("HTTP://youtube.com/x")).toBe("http://youtube.com/x");
		expect(normaliseVideoLink("")).toBe("");
		expect(normaliseVideoLink(undefined)).toBeUndefined();
	});
});

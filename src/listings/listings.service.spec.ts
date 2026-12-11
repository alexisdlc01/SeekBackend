import { BadRequestException, ConflictException } from "@nestjs/common";
import { Types } from "mongoose";
import { ConfigService } from "@nestjs/config";
import axios from "axios";
import { ListingsGateway } from "./listings.gateway";
import { ListingsService } from "./listings.service";
import { Listing } from "./listings.schema";
import { User } from "../users/users.schema";
import { ApplicationService } from "../application/application.service";

describe("ListingsService", () => {
	let service: ListingsService;
	let listingModel: Record<string, jest.Mock>;
	let gateway: Record<string, jest.Mock>;
	let applicationModel: Record<string, jest.Mock>;
	let tenancyModel: Record<string, jest.Mock>;
	let applicationService: { releaseDeletedListing: jest.Mock };
	let moduleRef: { get: jest.Mock };

	beforeEach(() => {
		listingModel = {
			create: jest.fn(),
			findById: jest.fn(),
			findByIdAndUpdate: jest.fn(),
			deleteOne: jest.fn()
		};
		applicationModel = {
			aggregate: jest.fn().mockResolvedValue([]),
			distinct: jest.fn().mockResolvedValue([]),
			exists: jest.fn().mockResolvedValue(null)
		};
		tenancyModel = {
			exists: jest.fn().mockResolvedValue(null),
			distinct: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue([]) })
		};
		gateway = {
			emitListingCreated: jest.fn(),
			emitListingUpdated: jest.fn(),
			emitListingDeleted: jest.fn()
		};
		applicationService = { releaseDeletedListing: jest.fn().mockResolvedValue(undefined) };
		moduleRef = { get: jest.fn().mockReturnValue(applicationService) };
		service = new ListingsService(
			listingModel as any,
			gateway as unknown as ListingsGateway,
			{ get: jest.fn() } as unknown as ConfigService,
			applicationModel as any,
			tenancyModel as any,
			moduleRef as any
		);
	});

	it("counts places left per viewing slot", async () => {
		const first = new Date(Math.ceil(Date.now() / 3600000) * 3600000 + 7 * 86400000);
		const second = new Date(first.getTime() + 3600000);
		applicationModel.aggregate.mockResolvedValue([{ _id: first, count: 2 }]);
		await expect(service.viewingSlotAvailability({
			_id: new Types.ObjectId(),
			viewingSlots: [first, second],
			viewingSlotCapacity: 2
		})).resolves.toEqual([{ at: first, remaining: 0 }, { at: second, remaining: 2 }]);
	});

	it("reports a listing as closed when let or past availableUntil", async () => {
		const _id = new Types.ObjectId();
		expect(await service.isClosed({ _id, availableUntil: new Date(Date.now() - 1000) })).toBe(true);
		expect(await service.isClosed({ _id, availableUntil: new Date(Date.now() + 86400000) })).toBe(false);
		applicationModel.exists.mockResolvedValueOnce({ _id: new Types.ObjectId() });
		expect(await service.isClosed({ _id })).toBe(true);
	});

	it("counts a listing let by a hand-made tenancy as let until that tenancy is cancelled or ended", async () => {
		const _id = new Types.ObjectId();
		const tenancies: any[] = [];
		// Like Mongo distinct: null matches a missing field, $in a list, anything else equality.
		tenancyModel.distinct.mockImplementation((field: string, filter: Record<string, any>) => ({
			exec: jest.fn().mockResolvedValue(tenancies.filter(t => Object.entries(filter).every(([key, value]) =>
				value === null ? t[key] == null : value?.$in ? value.$in.includes(t[key]) : String(t[key]) === String(value))).map(t => t[field]))
		}));
		const letIds = async () => ((await (service as any).letListingIds()) as Types.ObjectId[]).map(String);

		tenancies.push({ listing: _id, application: null, status: "ACTIVE", cancelledAt: null });
		expect(await letIds()).toEqual([String(_id)]);
		expect(await service.isClosed({ _id })).toBe(true);

		for (const ended of [{ status: "ENDED", cancelledAt: new Date() }, { status: "ENDED", cancelledAt: null }]) {
			tenancies.splice(0, 1, { listing: _id, application: null, ...ended });
			expect(await letIds()).toEqual([]);
			expect(await service.isClosed({ _id })).toBe(false);
		}
	});

	it("drops past viewing slots", async () => {
		applicationModel.aggregate.mockResolvedValue([]);
		const future = new Date(Date.now() + 86400000);
		await expect(service.viewingSlotAvailability({
			_id: new Types.ObjectId(),
			viewingSlots: [new Date(Date.now() - 86400000), future],
			viewingSlotCapacity: 1
		})).resolves.toEqual([{ at: future, remaining: 1 }]);
	});

	it("passes the created draft to the owner-scoped gateway", async () => {
		const listing = makeListing(true);
		listingModel.create.mockResolvedValue(listing);

		await service.createDraft(makeLandlord());

		expect(gateway.emitListingCreated).toHaveBeenCalledWith(listing);
	});

	it("passes the deleted listing to the gateway so it can derive the owner room", async () => {
		const listing = makeListing(true);
		listingModel.findById.mockResolvedValue(listing);
		listingModel.deleteOne.mockResolvedValue({ deletedCount: 1 });

		await service.deleteListing(listing._id.toString(), makeLandlord());

		expect(gateway.emitListingDeleted).toHaveBeenCalledWith(listing);
	});

	it("releases the listing's applications before deleting it", async () => {
		const listing = makeListing(false);
		listingModel.findById.mockResolvedValue(listing);
		listingModel.deleteOne.mockResolvedValue({ deletedCount: 1 });

		await service.deleteListing(listing._id.toString(), makeLandlord());

		expect(moduleRef.get).toHaveBeenCalledWith(ApplicationService, { strict: false });
		expect(applicationService.releaseDeletedListing).toHaveBeenCalledWith(listing._id);
		expect(applicationService.releaseDeletedListing.mock.invocationCallOrder[0]).toBeLessThan(listingModel.deleteOne.mock.invocationCallOrder[0]);
	});

	it("keeps the listing when releasing an application fails", async () => {
		const listing = makeListing(false);
		listingModel.findById.mockResolvedValue(listing);
		applicationService.releaseDeletedListing.mockRejectedValue(new Error("refund failed"));

		await expect(service.deleteListing(listing._id.toString(), makeLandlord())).rejects.toThrow("refund failed");
		expect(listingModel.deleteOne).not.toHaveBeenCalled();
		expect(gateway.emitListingDeleted).not.toHaveBeenCalled();
	});

	it.each([
		["an accepted or signed application", "application"],
		["a tenancy", "tenancy"]
	])("refuses to delete a listing with %s", async (_label, kind) => {
		const listing = makeListing(false);
		listingModel.findById.mockResolvedValue(listing);
		(kind === "application" ? applicationModel : tenancyModel).exists.mockResolvedValue({ _id: new Types.ObjectId() });

		await expect(service.deleteListing(listing._id.toString(), makeLandlord())).rejects.toThrow("cannot be deleted");
		expect(listingModel.deleteOne).not.toHaveBeenCalled();
		expect(gateway.emitListingDeleted).not.toHaveBeenCalled();
		expect(applicationService.releaseDeletedListing).not.toHaveBeenCalled();
	});

	describe("availableFrom in the past", () => {
		const yesterday = new Date(Date.now() - 86_400_000).toISOString();
		const found = (doc: object) => ({
			select: () => ({ lean: () => ({ exec: jest.fn().mockResolvedValue(doc) }) })
		});

		it("refuses to publish a draft dated yesterday", async () => {
			listingModel.findOne = jest.fn().mockReturnValue(found({ isDraft: true, availableFrom: new Date(yesterday) }));
			await expect(service.publishDraft(new Types.ObjectId().toString(), makeLandlord())).rejects.toThrow(
				"Available-from date is in the past. Pick today or a later date."
			);
		});

		it("refuses to move a published listing's date into the past", async () => {
			listingModel.findOne = jest.fn().mockReturnValue(found({ isDraft: false, availableFrom: new Date("2030-01-01") }));
			await expect(
				service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { availableFrom: yesterday } as never)
			).rejects.toThrow("in the past");
		});

		it("lets a published listing keep an old date it already had", async () => {
			listingModel.findOne = jest.fn().mockReturnValue(found({ isDraft: false, availableFrom: new Date(yesterday) }));
			listingModel.findOneAndUpdate = jest.fn().mockResolvedValue(makeListing(false));
			await expect(
				service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { availableFrom: yesterday } as never)
			).resolves.toBeDefined();
		});
	});

	describe("availableUntil window", () => {
		const found = (doc: object) => ({
			select: () => ({ lean: () => ({ exec: jest.fn().mockResolvedValue(doc) }) })
		});

		it.each([
			["before availableFrom", "2099-09-01", "2099-06-01"],
			["already past", "2099-09-01", "2020-01-01"]
		])("refuses to publish a draft whose availableUntil is %s", async (_l, from, until) => {
			listingModel.findOne = jest
				.fn()
				.mockReturnValue(found({ isDraft: true, availableFrom: new Date(from), availableUntil: new Date(until) }));
			await expect(service.publishDraft(new Types.ObjectId().toString(), makeLandlord())).rejects.toThrow(
				"Available-until date"
			);
		});

		it("refuses to move a live listing's availableUntil before its availableFrom", async () => {
			listingModel.findOne = jest.fn().mockReturnValue(found({ isDraft: false, availableFrom: new Date("2099-09-01") }));
			await expect(
				service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { availableUntil: "2099-06-01" } as never)
			).rejects.toThrow("Available-until date");
		});
	});

	it.each([
		[true, { newListingAlertDue: true }],
		[false, {}]
	])("new-home alert: publishing (isDraft=%s) marks only a draft as owing it", async (isDraft, extra) => {
		listingModel.findOne = jest.fn().mockReturnValue({
			select: () => ({ lean: () => ({ exec: jest.fn().mockResolvedValue({ isDraft, availableFrom: new Date("2099-09-01") }) }) })
		});
		listingModel.findOneAndUpdate = jest.fn().mockResolvedValue(makeListing(false));
		await service.publishDraft(new Types.ObjectId().toString(), makeLandlord());
		expect(listingModel.findOneAndUpdate.mock.calls[0][1].$set).toEqual({ isDraft: false, lastUpdated: expect.any(Date), ...extra });
	});

	it("rejects a Scottish holding deposit above one week of per-room rent when the landlord sets it", async () => {
		const id = new Types.ObjectId();
		listingModel.findOne = jest.fn().mockReturnValue({
			select: () => ({ lean: () => ({ exec: jest.fn().mockResolvedValue({ monthlyRent: 650, numOfPeople: 1, nation: "SCOTLAND" }) }) })
		});
		listingModel.findOneAndUpdate = jest.fn();

		await expect(service.updateDraft(id.toString(), makeLandlord(), { holdingDeposit: 150.01 } as never))
			.rejects.toThrow("one-week cap of £150.00 per room");
		expect(listingModel.findOneAndUpdate).not.toHaveBeenCalled();
	});

	describe("deposit cap on step saves", () => {
		// Five weeks of £1000 in England is £1153.85; Northern Ireland caps at one month (£1000).
		const stored = { isDraft: true, monthlyRent: 1000, numOfPeople: 1, securityDeposit: 1150, nation: "ENGLAND" };
		beforeEach(() => {
			listingModel.findOne = jest.fn().mockReturnValue({
				select: () => ({ lean: () => ({ exec: jest.fn().mockResolvedValue(stored) }) })
			});
			listingModel.findOneAndUpdate = jest.fn().mockResolvedValue(makeListing(true));
		});

		it("saves step 1 when only the nation change puts the stored deposit over the cap", async () => {
			await service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { nation: "NORTHERN_IRELAND", draftStep: 1 } as never);
			expect(listingModel.findOneAndUpdate).toHaveBeenCalled();
		});

		it("saves step 1 when the unchanged deposit is resent with the nation change", async () => {
			await service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), {
				nation: "NORTHERN_IRELAND", securityDeposit: 1150, monthlyRent: 1000, draftStep: 1
			} as never);
			expect(listingModel.findOneAndUpdate).toHaveBeenCalled();
		});

		it("still refuses a step save that sets the deposit over the cap", async () => {
			await expect(service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), {
				nation: "NORTHERN_IRELAND", securityDeposit: 1100, draftStep: 1
			} as never)).rejects.toThrow("Lower it before letting");
			expect(listingModel.findOneAndUpdate).not.toHaveBeenCalled();
		});

		it("refuses a nation change alone on a live listing that would put its deposit over the cap, saying what to do", async () => {
			listingModel.findOne = jest.fn().mockReturnValue({
				select: () => ({ lean: () => ({ exec: jest.fn().mockResolvedValue({ ...stored, isDraft: false }) }) })
			});
			const saving = service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { nation: "NORTHERN_IRELAND", draftStep: 1 } as never);
			await expect(saving).rejects.toBeInstanceOf(BadRequestException);
			await expect(saving).rejects.toThrow("Lower the deposit first, then change the nation or number of people.");
			expect(listingModel.findOneAndUpdate).not.toHaveBeenCalled();
		});

		it("still refuses to publish with the deposit over the cap, even with no money field sent", async () => {
			await expect(service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), {
				nation: "NORTHERN_IRELAND", holdingDeposit: undefined
			} as never)).rejects.toThrow("Lower it before letting");
		});
	});

	describe("nation change", () => {
		beforeEach(() => {
			listingModel.findOne = jest.fn().mockReturnValue({
				select: () => ({ lean: () => ({ exec: jest.fn().mockResolvedValue({ isDraft: false, nation: "SCOTLAND" }) }) })
			});
			listingModel.findOneAndUpdate = jest.fn().mockResolvedValue(makeListing(false));
		});

		it("refuses to change the nation of a listing with a tenancy", async () => {
			tenancyModel.exists.mockResolvedValue({ _id: new Types.ObjectId() });
			await expect(service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { nation: "ENGLAND", draftStep: 1 } as never))
				.rejects.toThrow("The nation cannot change once a tenancy or accepted application exists.");
			expect(applicationModel.exists.mock.calls[0][0].stage.$in).toEqual(["ACCEPTED", "SIGNED"]);
			expect(listingModel.findOneAndUpdate).not.toHaveBeenCalled();
		});

		it("a null nation counts as ENGLAND: allowed on a let England listing, refused on a let Scotland one", async () => {
			tenancyModel.exists.mockResolvedValue({ _id: new Types.ObjectId() });
			listingModel.findOne = jest.fn().mockReturnValue({
				select: () => ({ lean: () => ({ exec: jest.fn().mockResolvedValue({ isDraft: false, nation: "ENGLAND" }) }) })
			});
			await service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { nation: null, draftStep: 1 } as never);
			expect(listingModel.findOneAndUpdate).toHaveBeenCalled();

			listingModel.findOne = jest.fn().mockReturnValue({
				select: () => ({ lean: () => ({ exec: jest.fn().mockResolvedValue({ isDraft: false, nation: "SCOTLAND" }) }) })
			});
			await expect(service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { nation: null, draftStep: 1 } as never))
				.rejects.toThrow("The nation cannot change once a tenancy or accepted application exists.");
		});

		it("changes the nation of a listing with no tenancy or accepted application", async () => {
			await service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { nation: "ENGLAND", draftStep: 1 } as never);
			expect(listingModel.findOneAndUpdate.mock.calls[0][1].$set.nation).toBe("ENGLAND");
		});
	});

	describe("terms frozen while an offer is open", () => {
		const stored = { isDraft: false, monthlyRent: 1000, securityDeposit: 1000, numOfPeople: 2, nation: "ENGLAND", availableFrom: new Date("2099-09-01T00:00:00Z") };
		beforeEach(() => {
			listingModel.findOne = jest.fn().mockReturnValue({
				select: () => ({ lean: () => ({ exec: jest.fn().mockResolvedValue(stored) }) })
			});
			listingModel.findOneAndUpdate = jest.fn().mockResolvedValue(makeListing(false));
		});

		it.each([
			["rent", { monthlyRent: 1200 }],
			["deposit", { securityDeposit: 900 }],
			["number of tenants", { numOfPeople: 3 }],
			["available-from date", { availableFrom: "2099-10-01T00:00:00.000Z" }]
		])("refuses to change the %s while an offer is open", async (_label, change) => {
			applicationModel.exists.mockResolvedValue({ _id: new Types.ObjectId() });
			const saving = service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { ...change, draftStep: 3 } as never);
			await expect(saving).rejects.toBeInstanceOf(ConflictException);
			await expect(saving).rejects.toThrow("An offer is open on this property.");
			expect(applicationModel.exists.mock.calls[0][0]).toMatchObject({ stage: "OFFERED", offerExpiresAt: { $gt: expect.any(Date) } });
			expect(listingModel.findOneAndUpdate).not.toHaveBeenCalled();
		});

		it("saves when the same terms are resent with an offer open", async () => {
			applicationModel.exists.mockResolvedValue({ _id: new Types.ObjectId() });
			await service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), {
				monthlyRent: 1000, securityDeposit: 1000, numOfPeople: 2, availableFrom: "2099-09-01T00:00:00.000Z", draftStep: 3
			} as never);
			expect(listingModel.findOneAndUpdate).toHaveBeenCalled();
		});

		it("saves a rent change when the offer has expired (no open offer found)", async () => {
			await service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { monthlyRent: 1100, draftStep: 3 } as never);
			expect(applicationModel.exists.mock.calls[0][0].offerExpiresAt.$gt.getTime()).toBeLessThanOrEqual(Date.now());
			expect(listingModel.findOneAndUpdate).toHaveBeenCalled();
		});

		it("refuses while an accepted application still has no tenancy, allows once it has one", async () => {
			const accepted = new Types.ObjectId();
			applicationModel.distinct.mockResolvedValue([accepted]);
			await expect(service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { monthlyRent: 1100, draftStep: 3 } as never))
				.rejects.toThrow("An offer is open on this property.");
			expect(applicationModel.distinct).toHaveBeenCalledWith("_id", expect.objectContaining({ stage: "ACCEPTED" }));

			tenancyModel.distinct.mockReturnValue({ exec: jest.fn().mockResolvedValue([accepted]) });
			await service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { monthlyRent: 1100, draftStep: 3 } as never);
			expect(listingModel.findOneAndUpdate).toHaveBeenCalled();
		});
	});

	describe("viewing slots", () => {
		const found = (doc: object | null) => ({
			select: () => ({ lean: () => ({ exec: jest.fn().mockResolvedValue(doc) }) })
		});
		const past = new Date(Date.now() - 86400000);
		const future = new Date(Date.now() + 7 * 86400000);

		beforeEach(() => {
			listingModel.findOne = jest.fn().mockReturnValue(found({ viewingSlots: [past, future] }));
			listingModel.findOneAndUpdate = jest.fn().mockResolvedValue(makeListing(false));
		});

		it("drops a stored slot that has passed instead of rejecting the save", async () => {
			await service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), {
				viewingSlots: [past.toISOString(), future.toISOString()]
			} as never);
			expect(listingModel.findOneAndUpdate.mock.calls[0][1].$set.viewingSlots).toEqual([future]);
		});

		it("still refuses a newly added slot in the past", async () => {
			await expect(
				service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), {
					viewingSlots: [new Date(Date.now() - 3600000).toISOString()]
				} as never)
			).rejects.toThrow("Viewing times must be in the future.");
		});
	});

	describe("reviewed fields", () => {
		const found = (doc: object | null) => ({
			select: () => ({ lean: () => ({ exec: jest.fn().mockResolvedValue(doc) }) })
		});
		const uuid = "123e4567-e89b-12d3-a456-426614174000";
		const ownKey = `private/64b64b64b64b64b64b64b64b/${uuid}.pdf`;
		const updateOf = () => listingModel.findOneAndUpdate.mock.calls[0][1].$set;

		beforeEach(() => {
			listingModel.findOneAndUpdate = jest.fn().mockResolvedValue(makeListing(false));
		});

		it("refuses a register-of-title key minted for someone else, such as an applicant's passport", async () => {
			listingModel.findOne = jest.fn().mockReturnValue(found({ isDraft: true }));
			const studentKey = `private/${new Types.ObjectId().toHexString()}/${uuid}.pdf`;
			await expect(
				service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { registerOfTitleKey: studentKey } as never)
			).rejects.toThrow("Document key was not issued to this account.");
			expect(listingModel.findOneAndUpdate).not.toHaveBeenCalled();
		});

		it("accepts the landlord's own key and an unchanged legacy key", async () => {
			listingModel.findOne = jest.fn().mockReturnValue(found({ isDraft: true, registerOfTitleKey: "private/old.pdf" }));
			await service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { registerOfTitleKey: "private/old.pdf" } as never);
			await service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { registerOfTitleKey: ownKey } as never);
			expect(listingModel.findOneAndUpdate).toHaveBeenCalledTimes(2);
		});

		it("accepts only new photos and floor plans uploaded to the public bucket under the listing owner, and keeps stored ones", async () => {
			(service as any).configService.get.mockImplementation((name: string) => ({ AWS_PUBLIC_BUCKET: "seek-public", AWS_S3_REGION: "eu-west-2" })[name]);
			const bucketUrl = (owner: string) => `https://seek-public.s3.eu-west-2.amazonaws.com/public/${owner}/${uuid}.jpg`;
			const own = bucketUrl("64b64b64b64b64b64b64b64b");
			listingModel.findOne = jest.fn().mockReturnValue(found({ isDraft: false, photos: ["https://legacy.example/a.jpg"] }));
			const save = (data: object) => service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), data as never);

			await expect(save({ photos: ["https://legacy.example/a.jpg", "https://tracker.example/public/64b64b64b64b64b64b64b64b/" + `${uuid}.jpg`] })).rejects.toThrow(BadRequestException);
			await expect(save({ photos: [bucketUrl(new Types.ObjectId().toHexString())] })).rejects.toThrow(BadRequestException);
			await expect(save({ floorPlanImage: "https://tracker.example/plan.png" })).rejects.toThrow(BadRequestException);
			expect(listingModel.findOneAndUpdate).not.toHaveBeenCalled();

			await save({ photos: ["https://legacy.example/a.jpg", own], floorPlanImage: own });
			expect(listingModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
		});

		it("re-geocodes a live listing when only the postcode changes, filling the rest from the stored address", async () => {
			listingModel.findOne = jest.fn().mockReturnValue(found({ isDraft: false, streetAddress: "1 Road", cityTown: "St Andrews", postcodeZIP: "KY16 9AA", country: "UK" }));
			const geocode = jest.spyOn(service, "getCoordinates").mockResolvedValue({ formatted_address: "1 Road, KY16 9XX", lat: 56.3, lng: -2.8 });
			await service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { postcodeZIP: "KY16 9XX" } as never);
			expect(geocode).toHaveBeenCalledWith("1 Road", "St Andrews", "KY16 9XX", "UK");
			expect(updateOf().location).toEqual({ type: "Point", coordinates: [-2.8, 56.3] });
		});

		it("sends a verified live listing back to moderation when its address changes", async () => {
			listingModel.findOne = jest.fn().mockReturnValue(found({ isDraft: false, streetAddress: "1 Old Road" }));
			await service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { streetAddress: "9 New Road" } as never);
			expect(updateOf().isVerified).toBe(false);
		});

		it("sends a verified live listing back to moderation when a certificate expiry date changes", async () => {
			listingModel.findOne = jest.fn().mockReturnValue(found({ isDraft: false, gasSafetyExpiry: new Date("2027-06-01T00:00:00Z") }));
			await service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { gasSafetyExpiry: "2026-01-01T00:00:00Z" } as never);
			expect(updateOf().isVerified).toBe(false);
		});

		it("keeps verification when the same certificate date is resent", async () => {
			listingModel.findOne = jest.fn().mockReturnValue(found({ isDraft: false, eicrExpiry: new Date("2027-06-01T00:00:00Z") }));
			await service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { eicrExpiry: "2027-06-01T00:00:00Z" } as never);
			expect(updateOf().isVerified).toBeUndefined();
		});

		it("sends a live listing back to moderation when its requirements text changes, not when the same ones are resent", async () => {
			const stored = [{ _id: new Types.ObjectId(), name: "Guarantor", desc: "UK guarantor needed", required: true }];
			listingModel.findOne = jest.fn().mockReturnValue(found({ isDraft: false, requirements: stored }));
			await service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { requirements: [{ name: "Guarantor", desc: "UK guarantor needed", required: true }] } as never);
			expect(updateOf().isVerified).toBeUndefined();
			await service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { requirements: [{ name: "Holding fee", desc: "Pay by Western Union before viewing", required: true }] } as never);
			expect(listingModel.findOneAndUpdate.mock.calls[1][1].$set.isVerified).toBe(false);
		});

		it("keeps verification when only an unreviewed field is sent, even with reviewed keys present as undefined", async () => {
			listingModel.findOne = jest.fn().mockReturnValue(found({ isDraft: false, photos: ["a.jpg"] }));
			await service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { availableUntil: "2027-09-01T00:00:00Z", photos: undefined } as never);
			expect(updateOf().isVerified).toBeUndefined();
		});

		it("keeps verification when the reviewed fields are resent unchanged", async () => {
			listingModel.findOne = jest.fn().mockReturnValue(found({ isDraft: false, streetAddress: "1 Old Road", photos: ["a.jpg"] }));
			await service.updateDraft(new Types.ObjectId().toString(), makeLandlord(), { streetAddress: "1 Old Road", photos: ["a.jpg"] } as never);
			expect(updateOf().isVerified).toBeUndefined();
		});
	});

	describe("filters", () => {
		let query: Record<string, jest.Mock>;

		beforeEach(() => {
			query = {
				select: jest.fn(),
				sort: jest.fn(),
				skip: jest.fn(),
				limit: jest.fn(),
				lean: jest.fn(),
				exec: jest.fn().mockResolvedValue([])
			};
			for (const step of ["select", "sort", "skip", "limit", "lean"]) {
				query[step].mockReturnValue(query);
			}
			listingModel.find = jest.fn().mockReturnValue(query);
		});

		it("sorts nearest first without a distance cutoff unless a radius is given", async () => {
			await service.filters({ lat: 56.34, lng: -2.79 } as never);

			const [mongoQuery] = listingModel.find.mock.calls[0];
			expect(mongoQuery.location.$near.$geometry.coordinates).toEqual([
				-2.79, 56.34
			]);
			expect(mongoQuery.location.$near.$maxDistance).toBeUndefined();
		});

		it("keeps an explicit radius", async () => {
			await service.filters({ lat: 56.34, lng: -2.79, radius: 2000 } as never);

			const [mongoQuery] = listingModel.find.mock.calls[0];
			expect(mongoQuery.location.$near.$maxDistance).toBe(2000);
		});

		it("returns one page of results when a page size is given", async () => {
			await service.filters({ lat: 56.34, lng: -2.79, page: 3, limit: 5 } as never);

			expect(query.skip).toHaveBeenCalledWith(10);
			expect(query.limit).toHaveBeenCalledWith(5);
			// $near already orders by distance; a sort would override it.
			expect(query.sort).not.toHaveBeenCalled();
		});

		it("pages in a stable order when there is no location", async () => {
			await service.filters({ page: 1, limit: 5 } as never);

			expect(query.sort).toHaveBeenCalledWith({ _id: -1 });
			expect(query.skip).toHaveBeenCalledWith(0);
			expect(query.limit).toHaveBeenCalledWith(5);
		});

		it("hides listings a household has already accepted from public search", async () => {
			const let_ = new Types.ObjectId();
			applicationModel.distinct.mockResolvedValue([let_]);
			await service.filters({} as never);

			expect(applicationModel.distinct.mock.calls[0][1].stage.$in).toEqual(["ACCEPTED", "SIGNED"]);
			expect(listingModel.find.mock.calls[0][0]._id).toEqual({ $nin: [let_] });
		});

		it("puts a listing back in public search once its tenancy has ended, keeps it hidden while the tenancy runs", async () => {
			const endedApplication = new Types.ObjectId();
			const ended = { application: endedApplication, listing: new Types.ObjectId() };
			const running = { application: new Types.ObjectId(), listing: new Types.ObjectId() };
			// No hand-made tenancy here: only the ended-application lookup returns rows.
			tenancyModel.distinct.mockImplementation((field: string) => ({ exec: jest.fn().mockResolvedValue(field === "application" ? [endedApplication, null] : []) }));
			// Like Mongo: accepted applications minus those the query leaves out.
			applicationModel.distinct.mockImplementation(async (_field: string, filter: any) => [ended, running]
				.filter(row => !filter._id.$nin.some((id: Types.ObjectId) => id.equals(row.application)))
				.map(row => row.listing));
			await service.filters({} as never);

			expect(tenancyModel.distinct).toHaveBeenCalledWith("application", { status: "ENDED" });
			expect(listingModel.find.mock.calls[0][0]._id).toEqual({ $nin: [running.listing] });
		});

		it("hides listings whose availableUntil has passed, alongside a text search", async () => {
			await service.filters({ text: "flat" } as never);

			const [mongoQuery] = listingModel.find.mock.calls[0];
			expectStillAvailable(mongoQuery);
			expect(mongoQuery.$or).toHaveLength(6);
		});

		it("returns everything when no page size is given", async () => {
			await service.filters({} as never);

			expect(query.skip).not.toHaveBeenCalled();
			expect(query.limit).not.toHaveBeenCalled();
		});
	});

	describe("public lists skip listings whose availableUntil has passed", () => {
		beforeEach(() => {
			const query = { select: jest.fn().mockReturnThis(), exec: jest.fn().mockResolvedValue([]) };
			listingModel.find = jest.fn().mockReturnValue(query);
			listingModel.findOne = jest.fn().mockReturnValue({ select: jest.fn().mockReturnThis(), exec: jest.fn().mockResolvedValue(null) });
		});

		it("all verified listings", async () => {
			await service.getAllVerifiedListings();
			expectStillAvailable(listingModel.find.mock.calls[0][0]);
		});

		it("liked listings", async () => {
			await service.getLiked(makeLandlord());
			expectStillAvailable(listingModel.find.mock.calls[0][0]);
		});

		it("liked listings leave out a property another household already let", async () => {
			const let_ = new Types.ObjectId();
			applicationModel.distinct.mockResolvedValue([let_]);
			await service.getLiked(makeLandlord());
			expect(listingModel.find.mock.calls[0][0]._id).toEqual({ $nin: [let_] });
		});

		it("but one published listing stays readable for households that already applied", async () => {
			await expect(service.findPublishedListingById(new Types.ObjectId().toString())).rejects.toThrow("Listing not found");
			const [mongoQuery] = listingModel.findOne.mock.calls[0];
			expect(mongoQuery.$and).toBeUndefined();
			expect(mongoQuery.availableUntil).toBeUndefined();
		});
	});

	describe("landlord registration on public adverts (s.92B, Scotland only)", () => {
		let userModel: { findById: jest.Mock };
		let withUsers: ListingsService;
		const owner = (registrations: unknown[]) => ({ select: jest.fn().mockReturnThis(), lean: jest.fn().mockReturnThis(), exec: jest.fn().mockResolvedValue({ registrations }) });

		beforeEach(() => {
			userModel = { findById: jest.fn() };
			withUsers = new ListingsService(listingModel as any, gateway as unknown as ListingsGateway, { get: jest.fn() } as unknown as ConfigService, applicationModel as any, tenancyModel as any, moduleRef as any, undefined, userModel as any);
		});

		it("returns the owner's declared Landlord Registration Scotland number, reading only registrations", async () => {
			const query = owner([
				{ kind: "HMO_LICENCE", number: "HMO-123", status: "DECLARED" },
				{ kind: "LANDLORD_REGISTRATION_SCOTLAND", number: "123456/789/12345", status: "DECLARED" }
			]);
			userModel.findById.mockReturnValue(query);
			const landlord = new Types.ObjectId();
			await expect(withUsers.landlordRegistration({ nation: "SCOTLAND", landlord } as never)).resolves.toEqual({ landlordRegistration: "123456/789/12345" });
			expect(userModel.findById).toHaveBeenCalledWith(landlord);
			expect(query.select).toHaveBeenCalledWith("registrations");
		});

		it("never returns the owner's postal address or phone on the public listing", async () => {
			const query = { select: jest.fn().mockReturnThis(), lean: jest.fn().mockReturnThis(), exec: jest.fn().mockResolvedValue({
				registrations: [{ kind: "LANDLORD_REGISTRATION_SCOTLAND", number: "123456/789/12345", status: "DECLARED" }],
				phone: "07700 900123",
				postalAddress: { line1: "2 Park Row", town: "Bristol", postcode: "BS1 5LJ" }
			}) };
			userModel.findById.mockReturnValue(query);
			const result = await withUsers.landlordRegistration({ nation: "SCOTLAND", landlord: new Types.ObjectId() } as never);
			expect(JSON.stringify(result)).not.toMatch(/Park Row|07700|postalAddress|phone/);
		});

		it("ignores a number with an invalid format", async () => {
			userModel.findById.mockReturnValue(owner([{ kind: "LANDLORD_REGISTRATION_SCOTLAND", number: "AB123456", status: "INVALID_FORMAT" }]));
			await expect(withUsers.landlordRegistration({ nation: "SCOTLAND", landlord: new Types.ObjectId() } as never)).resolves.toEqual({});
		});

		it("a pending application gives pending:true and never the application reference", async () => {
			userModel.findById.mockReturnValue(owner([{ kind: "LANDLORD_REGISTRATION_SCOTLAND", number: "APP-REF-1", status: "PENDING", pending: true }]));
			await expect(withUsers.landlordRegistration({ nation: "SCOTLAND", landlord: new Types.ObjectId() } as never)).resolves.toEqual({ landlordRegistrationPending: true });
		});

		it("does not look it up outside Scotland", async () => {
			for (const nation of ["ENGLAND", "WALES", undefined]) {
				await expect(withUsers.landlordRegistration({ nation, landlord: new Types.ObjectId() } as never)).resolves.toEqual({});
			}
			expect(userModel.findById).not.toHaveBeenCalled();
		});

		it("the public fetch never returns the listing's registrationNumber (a title number)", async () => {
			const select = jest.fn().mockReturnThis();
			listingModel.findOne = jest.fn().mockReturnValue({ select, exec: jest.fn().mockResolvedValue({ _id: new Types.ObjectId(), nation: "SCOTLAND" }) });
			await service.findPublishedListingById(new Types.ObjectId().toString());
			expect(select.mock.calls[0][0]).toContain("-registrationNumber");
			expect(select.mock.calls[0][0]).toContain("-registerOfTitleKey");
		});
	});

	function expectStillAvailable(mongoQuery: { $and?: { $or: Record<string, unknown>[] }[] }) {
		const [condition] = mongoQuery.$and ?? [];
		expect(condition.$or).toEqual([{ availableUntil: null }, { availableUntil: { $gt: expect.any(Date) } }]);
		const after = (condition.$or[1].availableUntil as { $gt: Date }).$gt;
		expect(Math.abs(after.getTime() - Date.now())).toBeLessThan(5000);
	}

	function makeLandlord(): User {
		return { _id: new Types.ObjectId("64b64b64b64b64b64b64b64b") } as User;
	}

	function makeListing(isDraft: boolean): Listing {
		return {
			_id: new Types.ObjectId(),
			landlord: new Types.ObjectId("64b64b64b64b64b64b64b64b"),
			isDraft,
			isVerified: false
		} as Listing;
	}
});

describe("ListingsService.lookupAddress", () => {
	const make = (key?: string) =>
		new ListingsService(
			{} as any,
			{} as unknown as ListingsGateway,
			{ get: jest.fn().mockReturnValue(key) } as unknown as ConfigService,
			{} as any,
			{} as any,
			{} as any
		);
	afterEach(() => jest.restoreAllMocks());

	it("maps Google address components and asks for UK results only", async () => {
		const get = jest.spyOn(axios, "get").mockResolvedValue({
			data: {
				status: "OK",
				results: [{
					formatted_address: "12 North St, St Andrews KY16 9PW, UK",
					address_components: [
						{ long_name: "12", types: ["street_number"] },
						{ long_name: "North Street", types: ["route"] },
						{ long_name: "St Andrews", types: ["postal_town"] },
						{ long_name: "Fife", types: ["administrative_area_level_2"] },
						{ long_name: "KY16 9PW", types: ["postal_code"] },
						{ long_name: "United Kingdom", short_name: "GB", types: ["country", "political"] }
					]
				}, {
					formatted_address: "Market St, Edinburgh, UK",
					address_components: [
						{ long_name: "Market Street", types: ["route"] },
						{ long_name: "Edinburgh", types: ["locality"] },
						{ long_name: "United Kingdom", types: ["country"] }
					]
				}]
			}
		});
		await expect(make("k").lookupAddress("12 North St")).resolves.toEqual([
			{
				formattedAddress: "12 North St, St Andrews KY16 9PW, UK",
				streetAddress: "12 North Street",
				cityTown: "St Andrews",
				postcode: "KY16 9PW",
				country: "United Kingdom"
			},
			{
				formattedAddress: "Market St, Edinburgh, UK",
				streetAddress: "Market Street",
				cityTown: "Edinburgh",
				postcode: "",
				country: "United Kingdom"
			}
		]);
		expect(get.mock.calls[0][1]).toMatchObject({
			params: { address: "12 North St", components: "country:GB", region: "uk", bounds: "56.30,-2.88|56.37,-2.74", key: "k" }
		});
	});

	it("returns [] without a key or on ZERO_RESULTS, and hides other errors", async () => {
		const get = jest.spyOn(axios, "get");
		await expect(make(undefined).lookupAddress("abc")).resolves.toEqual([]);
		await expect(make("local-placeholder").lookupAddress("abc")).resolves.toEqual([]);
		expect(get).not.toHaveBeenCalled();
		get.mockResolvedValueOnce({ data: { status: "ZERO_RESULTS", results: [] } });
		await expect(make("k").lookupAddress("abc")).resolves.toEqual([]);
		get.mockResolvedValueOnce({ data: { status: "REQUEST_DENIED", error_message: "bad key k" } });
		await expect(make("k").lookupAddress("abc")).rejects.toThrow("Address lookup is unavailable");
		get.mockRejectedValueOnce(new Error("timeout https://...key=k"));
		await expect(make("k").lookupAddress("abc")).rejects.toThrow("Address lookup is unavailable");
	});
});

describe("ListingsService.onModuleInit (old draft TTL index)", () => {
	const make = (dropIndex: jest.Mock) => new ListingsService(
		{ collection: { dropIndex } } as any,
		{} as ListingsGateway,
		{ get: jest.fn() } as unknown as ConfigService,
		{} as any,
		{} as any,
		{} as any
	);

	it("drops createdAt_1 and swallows IndexNotFound", async () => {
		const dropIndex = jest.fn().mockRejectedValue(Object.assign(new Error("index not found"), { code: 27 }));
		const service = make(dropIndex);
		const error = jest.spyOn((service as any).logger, "error");
		await expect(service.onModuleInit()).resolves.toBeUndefined();
		expect(dropIndex).toHaveBeenCalledWith("createdAt_1");
		expect(error).not.toHaveBeenCalled();
	});

	it("logs other errors without throwing", async () => {
		const service = make(jest.fn().mockRejectedValue(Object.assign(new Error("boom"), { code: 13 })));
		const error = jest.spyOn((service as any).logger, "error").mockImplementation(() => undefined);
		await expect(service.onModuleInit()).resolves.toBeUndefined();
		expect(error).toHaveBeenCalled();
	});
});

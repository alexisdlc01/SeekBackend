import { Types } from "mongoose";
import { ApplicationService } from "./application.service";
import { holdingDepositCapPence } from "../tenancies/compliance";
import { User } from "../users/users.schema";
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { ApplicationStage, CLOSED_STAGES } from "./enums/application-stage.enum";
import { TenancyStatus } from "../tenancies/tenancy.enums";
import { hashToken } from "../shared/tokens";
import { StripeApiError, StripeClient } from "../payments/stripe";
import { ApplicationSchema } from "./application.schema";
import { reapplyFrom, reapplyMessage } from "./reapply";

function documentFrom(value: Record<string, unknown>) {
	return {
		...value,
		toObject: () => value,
	};
}

// No tenancy has ended unless a test says so.
const tenancyModel = { distinct: jest.fn(() => ({ exec: jest.fn().mockResolvedValue([] as Types.ObjectId[]) })) };

describe("ApplicationService", () => {
	const listingId = new Types.ObjectId();
	const userId = new Types.ObjectId();
	const landlordId = new Types.ObjectId();
	const conversationId = new Types.ObjectId();
	const applicationId = new Types.ObjectId();
	const listing = {
		_id: listingId,
		landlord: landlordId,
		propertyTitle: "Market Street Flat",
	};
	const user = {
		_id: userId,
		name: "Student",
	} as User;

	let applicationModel: {
		findOne: jest.Mock;
		findById: jest.Mock;
		findOneAndUpdate: jest.Mock;
		create: jest.Mock;
		exists: jest.Mock;
		updateMany: jest.Mock;
	};
	let conversationModel: {
		create: jest.Mock;
		deleteOne: jest.Mock;
		updateOne: jest.Mock;
	};
	let listingService: {
		findPublishedListingById: jest.Mock;
	};
	let conversationAccessService: {
		assertCanAccess: jest.Mock;
	};
	let sharesService: { shareForApplication: jest.Mock; revokeForApplication: jest.Mock };
	let usersRepository: { getUserById: jest.Mock };
	let service: ApplicationService;

	beforeEach(() => {
		applicationModel = {
			// No earlier rejection unless a test says so.
			findOne: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(null) }),
			findById: jest.fn(),
			findOneAndUpdate: jest.fn(),
			create: jest.fn(),
			exists: jest.fn().mockResolvedValue(null),
			updateMany: jest.fn().mockResolvedValue({ modifiedCount: 0 }),
		};
		conversationModel = {
			create: jest.fn(),
			deleteOne: jest.fn().mockResolvedValue(undefined),
			updateOne: jest.fn(),
		};
		listingService = {
			findPublishedListingById: jest.fn().mockResolvedValue(listing),
		};
		conversationAccessService = {
			assertCanAccess: jest.fn().mockResolvedValue(undefined),
		};
		sharesService = {
			shareForApplication: jest.fn().mockResolvedValue(undefined),
			revokeForApplication: jest.fn().mockResolvedValue(undefined),
		};
		usersRepository = { getUserById: jest.fn().mockResolvedValue({ documents: [] }) };
		service = new ApplicationService(
			applicationModel as never,
			conversationModel as never,
			listingService as never,
			usersRepository as never,
			conversationAccessService as never,
			sharesService as never,
			{} as never,
			{} as never,
			{} as never,
			tenancyModel as never,
		);
	});

	it("create returns the household application the user already joined instead of a duplicate", async () => {
		const joined = documentFrom({ _id: applicationId, listing: listingId, owner: new Types.ObjectId(), applicants: [userId] });
		applicationModel.findOne.mockReturnValue({ exec: jest.fn().mockResolvedValue(joined) });

		await service.create(listingId.toString(), user);

		expect(applicationModel.findOne.mock.calls[0][0].$or).toContainEqual({ listing: listingId, applicants: userId });
		expect(applicationModel.create).not.toHaveBeenCalled();
	});

	it("enforces one open application per listing per student with a unique index that leaves closed and accepted ones out", () => {
		const index = ApplicationSchema.indexes().find(([keys]) => keys.listing === 1 && keys.applicants === 1);
		expect(index?.[1]).toEqual(expect.objectContaining({ unique: true, name: "listing_1_applicants_1_pending" }));
		const indexed = index?.[1]?.partialFilterExpression?.stage.$in;
		expect(indexed).toEqual([ApplicationStage.NOT_SENT, ApplicationStage.SENT, ApplicationStage.VIEWED, ApplicationStage.OFFERED]);
	});

	it("drops both earlier (listing, applicants) indexes at startup, ignoring ones already gone", async () => {
		const dropIndex = jest.fn().mockRejectedValue(Object.assign(new Error("index not found"), { code: 27 }));
		(applicationModel as any).collection = { dropIndex };

		await service.onModuleInit();

		expect(dropIndex.mock.calls.map(([name]) => name)).toEqual(["listing_1_applicants_1", "listing_1_applicants_1_open"]);
	});

	it("create makes a new application for a former tenant once their household's tenancy has ended", async () => {
		const endedId = new Types.ObjectId();
		const accepted = documentFrom({ _id: endedId, listing: listingId, owner: userId, applicants: [userId], stage: ApplicationStage.ACCEPTED });
		tenancyModel.distinct.mockReturnValueOnce({ exec: jest.fn().mockResolvedValue([endedId]) });
		// The old accepted application only matches a lookup that doesn't leave out ended tenancies.
		applicationModel.findOne.mockImplementation((filter: any) => ({
			exec: jest.fn().mockResolvedValue(filter._id?.$nin?.some((id: Types.ObjectId) => id.equals(endedId)) ? null : accepted),
		}));
		conversationModel.create.mockResolvedValue({ _id: conversationId });
		applicationModel.create.mockResolvedValue(documentFrom({
			_id: applicationId, listing: listingId, owner: userId, conversation: conversationId, applicants: [userId], landlord: landlordId,
		}));

		const result = await service.create(listingId.toString(), user);

		expect(result._id).toBe(applicationId.toString());
		expect(applicationModel.create).toHaveBeenCalledTimes(1);
		// The ended one hands over its unique key too.
		expect(applicationModel.updateMany).toHaveBeenCalledWith(
			{ applicationKey: `${listingId.toString()}:${userId.toString()}`, $or: [{ stage: { $in: [ApplicationStage.REJECTED, ApplicationStage.WITHDRAWN] } }, { _id: { $in: [endedId] } }] },
			{ $unset: { applicationKey: 1 } },
		);
	});

	it("create makes a new application when the student's earlier one for the listing was rejected", async () => {
		const rejected = documentFrom({ _id: new Types.ObjectId(), listing: listingId, owner: userId, applicants: [userId], stage: ApplicationStage.REJECTED });
		// The rejected application only matches a lookup that doesn't skip closed stages.
		applicationModel.findOne.mockImplementation((filter: any) => ({
			exec: jest.fn().mockResolvedValue(filter.stage?.$nin?.includes(ApplicationStage.REJECTED) ? null : rejected),
		}));
		conversationModel.create.mockResolvedValue({ _id: conversationId });
		applicationModel.create.mockResolvedValue(documentFrom({
			_id: applicationId, listing: listingId, owner: userId, conversation: conversationId, applicants: [userId], landlord: landlordId,
		}));

		const result = await service.create(listingId.toString(), user);

		expect(result._id).toBe(applicationId.toString());
		expect(applicationModel.create).toHaveBeenCalledTimes(1);
		// The rejected one is kept as history but hands over its unique key.
		const applicationKey = `${listingId.toString()}:${userId.toString()}`;
		expect(applicationModel.updateMany).toHaveBeenCalledWith(
			{ applicationKey, $or: [{ stage: { $in: [ApplicationStage.REJECTED, ApplicationStage.WITHDRAWN] } }, { _id: { $in: [] } }] },
			{ $unset: { applicationKey: 1 } },
		);
		expect(applicationModel.create).toHaveBeenCalledWith(expect.objectContaining({ applicationKey }));
	});

	it("create returns the household the user joined concurrently when the unique index rejects the insert", async () => {
		const household = documentFrom({ _id: applicationId, listing: listingId, owner: new Types.ObjectId(), applicants: [new Types.ObjectId(), userId] });
		applicationModel.findOne
			.mockReturnValueOnce({ exec: jest.fn().mockResolvedValue(null) })
			.mockImplementation((filter: any) => ({
				exec: jest.fn().mockResolvedValue(filter.applicants?.equals(userId) ? household : null),
			}));
		applicationModel.exists.mockResolvedValue(null);
		conversationModel.create.mockResolvedValue({ _id: conversationId });
		applicationModel.create.mockRejectedValue({ code: 11000 });

		const result = await service.create(listingId.toString(), user);

		expect(result._id).toBe(applicationId.toString());
		expect(conversationModel.deleteOne).toHaveBeenCalledWith({ _id: conversationId });
	});

	it("rejects a new application when a required document is missing", async () => {
		applicationModel.findOne.mockReturnValue({
			exec: jest.fn().mockResolvedValue(null),
		});
		listingService.findPublishedListingById.mockResolvedValue({
			...listing,
			requirements: [
				{
					name: "Identification",
					desc: "National ID or Passport",
					required: true,
				},
			],
		});

		await expect(service.create(listingId.toString(), user)).rejects.toThrow(
			"Missing required documents: Identification",
		);
		expect(conversationModel.create).not.toHaveBeenCalled();
	});

	it("does not count an expired document as the required one", async () => {
		applicationModel.findOne.mockReturnValue({ exec: jest.fn().mockResolvedValue(null) });
		listingService.findPublishedListingById.mockResolvedValue({
			...listing,
			requirements: [{ name: "Identification", desc: "National ID or Passport", required: true }],
		});
		const expired = { ...user, documents: [{ type: "IDENTIFICATION", status: "PROVIDED", expiresAt: new Date(Date.now() - 3 * 86400000) }] } as unknown as User;

		await expect(service.create(listingId.toString(), expired)).rejects.toThrow("Missing required documents: Identification");
		expect(conversationModel.create).not.toHaveBeenCalled();
	});

	it("refuses a new application once the listing's available-until date has passed", async () => {
		applicationModel.findOne.mockReturnValue({ exec: jest.fn().mockResolvedValue(null) });
		listingService.findPublishedListingById.mockResolvedValue({ ...listing, availableUntil: new Date(Date.now() - 1000) });

		await expect(service.create(listingId.toString(), user)).rejects.toThrow("This property is no longer available for the dates listed.");
		expect(conversationModel.create).not.toHaveBeenCalled();
		expect(applicationModel.create).not.toHaveBeenCalled();
	});

	it("refuses any application to an example listing", async () => {
		listingService.findPublishedListingById.mockResolvedValue({ ...listing, isExample: true });

		await expect(service.create(listingId.toString(), user)).rejects.toThrow("This is an example listing: it is not open to applications.");
		expect(applicationModel.create).not.toHaveBeenCalled();
	});

	it("does not ask for a guarantor when the listing's criterion is \"No guarantor needed\"", async () => {
		applicationModel.findOne.mockReturnValue({ exec: jest.fn().mockResolvedValue(null) });
		listingService.findPublishedListingById.mockResolvedValue({
			...listing,
			criteria: { guarantor: "NONE" },
			requirements: [{ name: "Guarantor", desc: "UK guarantor", required: true }],
		});
		conversationModel.create.mockResolvedValue({ _id: conversationId });
		applicationModel.create.mockResolvedValue(documentFrom({ _id: applicationId, listing: listingId, owner: userId, applicants: [userId] }));

		await expect(service.create(listingId.toString(), user)).resolves.toBeDefined();
		expect(applicationModel.create).toHaveBeenCalled();
	});

	it("refuses to apply to a property another household has already accepted (409)", async () => {
		applicationModel.findOne.mockReturnValue({ exec: jest.fn().mockResolvedValue(null) });
		applicationModel.exists.mockResolvedValue({ _id: new Types.ObjectId() });

		const applying = service.create(listingId.toString(), user);
		await expect(applying).rejects.toThrow(ConflictException);
		await expect(applying).rejects.toThrow("Another household has already accepted this property.");
		expect(applicationModel.exists.mock.calls[0][0]).toEqual({
			_id: { $nin: [] },
			listing: listingId,
			stage: { $in: [ApplicationStage.ACCEPTED, ApplicationStage.SIGNED] },
		});
		expect(conversationModel.create).not.toHaveBeenCalled();
	});

	it("lets a property again once the accepted household's tenancy has ended, but not while it runs", async () => {
		const endedApplication = new Types.ObjectId();
		const ended = { exec: jest.fn().mockResolvedValue([endedApplication]) };
		// Read twice by the first create: its own existing-application lookup, then assertNotLet.
		tenancyModel.distinct.mockClear().mockReturnValueOnce(ended).mockReturnValueOnce(ended);
		applicationModel.findOne.mockReturnValue({ exec: jest.fn().mockResolvedValue(null) });
		// Like Mongo: only the ended household's application is accepted, and the query leaves it out.
		applicationModel.exists.mockImplementation(async (filter: any) =>
			filter._id.$nin.some((id: Types.ObjectId) => id.equals(endedApplication)) ? null : { _id: endedApplication });
		conversationModel.create.mockResolvedValue({ _id: conversationId });
		applicationModel.create.mockResolvedValue(documentFrom({ _id: applicationId, listing: listingId, owner: userId, applicants: [userId] }));

		await expect(service.create(listingId.toString(), user)).resolves.toBeDefined();
		expect(tenancyModel.distinct).toHaveBeenCalledWith("application", { listing: listingId, status: "ENDED" });

		// Tenancy still ACTIVE, PENDING_ACCEPTANCE or under notice: not ENDED, so the listing stays let.
		await expect(service.create(listingId.toString(), user)).rejects.toThrow("Another household has already accepted this property.");
	});

	it("treats a listing let by a hand-made tenancy as taken until that tenancy is cancelled or ended", async () => {
		const tenancies: any[] = [];
		// Like Mongo distinct: null matches a missing field, $in a list, anything else equality.
		const distinct = (field: string, filter: Record<string, any>) => ({
			exec: jest.fn().mockResolvedValue(tenancies.filter(t => Object.entries(filter).every(([key, value]) =>
				value === null ? t[key] == null : value?.$in ? value.$in.includes(t[key]) : String(t[key]) === String(value))).map(t => t[field]))
		});
		tenancyModel.distinct.mockImplementationOnce(distinct as any).mockImplementationOnce(distinct as any);

		tenancies.push({ listing: listingId, application: null, status: "ACTIVE", cancelledAt: null });
		await expect((service as any).assertNotLet({ listing: listingId })).rejects.toThrow(ConflictException);

		tenancyModel.distinct.mockImplementationOnce(distinct as any).mockImplementationOnce(distinct as any);
		tenancies.splice(0, 1, { listing: listingId, application: null, status: "ENDED", cancelledAt: new Date() });
		await expect((service as any).assertNotLet({ listing: listingId })).resolves.toBeUndefined();

		tenancyModel.distinct.mockImplementationOnce(distinct as any).mockImplementationOnce(distinct as any);
		tenancies.splice(0, 1, { listing: listingId, application: null, status: "ENDED", cancelledAt: null });
		await expect((service as any).assertNotLet({ listing: listingId })).resolves.toBeUndefined();
	});

	it("refuses to send an application once another household has accepted the property (409)", async () => {
		applicationModel.findById.mockReturnValue({
			lean: () => ({ exec: jest.fn().mockResolvedValue({ _id: applicationId, listing: listingId, stage: ApplicationStage.NOT_SENT }) }),
		});
		applicationModel.exists.mockResolvedValue({ _id: new Types.ObjectId() });

		const sending = service.send(applicationId.toString());
		await expect(sending).rejects.toThrow(ConflictException);
		await expect(sending).rejects.toThrow("Another household has already accepted this property.");
		expect(applicationModel.findOneAndUpdate).not.toHaveBeenCalled();
	});

	it("refuses to send a draft once its listing was hidden, and shares nothing", async () => {
		applicationModel.findById.mockReturnValue({
			lean: () => ({ exec: jest.fn().mockResolvedValue({ _id: applicationId, listing: listingId, stage: ApplicationStage.NOT_SENT }) }),
		});
		listingService.findPublishedListingById.mockRejectedValue(new NotFoundException("Listing not found"));

		await expect(service.send(applicationId.toString())).rejects.toThrow(new BadRequestException("This property is no longer available."));
		expect(applicationModel.findOneAndUpdate).not.toHaveBeenCalled();
		expect(sharesService.shareForApplication).not.toHaveBeenCalled();
	});

	it("rejects applications for listings that are not published and verified", async () => {
		listingService.findPublishedListingById.mockRejectedValue(
			new NotFoundException("Listing not found"),
		);

		await expect(service.create(listingId.toString(), user)).rejects.toThrow(
			"Listing not found",
		);
		expect(applicationModel.findOne).not.toHaveBeenCalled();
		expect(conversationModel.create).not.toHaveBeenCalled();
	});

	it("returns the existing application without creating another chat", async () => {
		const existing = documentFrom({
			_id: applicationId,
			listing: listingId,
			owner: userId,
			conversation: conversationId,
			applicants: [userId],
			landlord: landlordId,
		});
		applicationModel.findOne.mockReturnValue({
			exec: jest.fn().mockResolvedValue(existing),
		});

		const result = await service.create(listingId.toString(), user);

		expect(result._id).toBe(applicationId.toString());
		expect(conversationModel.create).not.toHaveBeenCalled();
		expect(applicationModel.create).not.toHaveBeenCalled();
	});

	it("refuses to return an existing application once another household has accepted the property (409)", async () => {
		const existing = documentFrom({
			_id: applicationId,
			listing: listingId,
			owner: userId,
			conversation: conversationId,
			applicants: [userId],
			landlord: landlordId,
		});
		applicationModel.findOne.mockReturnValue({ exec: jest.fn().mockResolvedValue(existing) });
		applicationModel.exists.mockResolvedValue({ _id: new Types.ObjectId() });

		await expect(service.create(listingId.toString(), user)).rejects.toThrow(ConflictException);
		expect(applicationModel.exists.mock.calls[0][0]).toEqual({
			_id: { $nin: [applicationId] },
			listing: listingId,
			stage: { $in: [ApplicationStage.ACCEPTED, ApplicationStage.SIGNED] },
		});
	});

	it("creates one keyed application and one conversation", async () => {
		applicationModel.findOne.mockReturnValue({
			exec: jest.fn().mockResolvedValue(null),
		});
		conversationModel.create.mockResolvedValue({ _id: conversationId });
		applicationModel.create.mockResolvedValue(
			documentFrom({
				_id: applicationId,
				listing: listingId,
				owner: userId,
				conversation: conversationId,
				applicants: [userId],
				landlord: landlordId,
			}),
		);

		await service.create(listingId.toString(), user);

		expect(conversationModel.create).toHaveBeenCalledTimes(1);
		expect(applicationModel.create).toHaveBeenCalledWith(
			expect.objectContaining({
				applicationKey: `${listingId.toString()}:${userId.toString()}`,
			}),
		);
	});

	it("returns the winner and removes its unused chat when requests race", async () => {
		const winner = documentFrom({
			_id: applicationId,
			listing: listingId,
			owner: userId,
			conversation: conversationId,
			applicants: [userId],
			landlord: landlordId,
		});
		applicationModel.findOne
			.mockReturnValueOnce({ exec: jest.fn().mockResolvedValue(null) })
			// No earlier rejection on this listing.
			.mockReturnValueOnce({ exec: jest.fn().mockResolvedValue(null) })
			.mockReturnValueOnce({ exec: jest.fn().mockResolvedValue(winner) });
		conversationModel.create.mockResolvedValue({ _id: conversationId });
		applicationModel.create.mockRejectedValue({ code: 11000 });

		const result = await service.create(listingId.toString(), user);

		expect(result._id).toBe(applicationId.toString());
		expect(conversationModel.deleteOne).toHaveBeenCalledWith({
			_id: conversationId,
		});
	});

	it("returns a linked application to an authorized conversation participant", async () => {
		applicationModel.findOne.mockReturnValue({
			exec: jest.fn().mockResolvedValue(documentFrom({
				_id: applicationId,
				listing: {
					_id: listingId,
					propertyTitle: "Market Street Flat",
					registerOfTitleKey: "private-title-key",
					registrationNumber: "private-registration",
					likedBy: [userId],
				},
				conversation: conversationId,
				owner: userId,
				applicants: [userId],
				landlord: landlordId,
			})),
		});

		const result = await service.getByConversation(
			conversationId.toString(),
			userId.toString(),
		);

		expect(conversationAccessService.assertCanAccess).toHaveBeenCalledWith(
			conversationId.toString(),
			userId.toString(),
		);
		expect(result.listing.registerOfTitleKey).toBeUndefined();
		expect(result.listing.registrationNumber).toBeUndefined();
		expect(result.listing.likedBy).toBeUndefined();
	});

	it("does not return a linked application to a conversation outsider", async () => {
		applicationModel.findOne.mockReturnValue({
			exec: jest.fn().mockResolvedValue(documentFrom({
				_id: applicationId,
				listing: listingId,
				conversation: conversationId,
				owner: userId,
				applicants: [userId],
				landlord: landlordId,
			})),
		});
		conversationAccessService.assertCanAccess.mockRejectedValue(
			new ForbiddenException("You are not a member of this conversation"),
		);

		await expect(service.getByConversation(
			conversationId.toString(),
			new Types.ObjectId().toString(),
		)).rejects.toBeInstanceOf(ForbiddenException);
	});

	describe("join", () => {
		const VALID_INVITE = "a".repeat(64);

		function mockApplication(overrides: Record<string, unknown> = {}) {
			applicationModel.findById.mockResolvedValue({
				_id: applicationId,
				listing: listingId,
				conversation: conversationId,
				applicants: [],
				stage: ApplicationStage.NOT_SENT,
				inviteTokenHash: hashToken(VALID_INVITE),
				inviteTokenExpires: new Date(Date.now() + 60_000),
				...overrides,
			});
			const stage = (overrides.stage ?? ApplicationStage.NOT_SENT) as ApplicationStage;
			applicationModel.findOneAndUpdate.mockImplementation((filter: any) => Promise.resolve(
				filter.stage.$in.includes(stage) ? { _id: applicationId, stage } : null,
			));
			conversationModel.updateOne.mockReturnValue({
				exec: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
			});
			return jest.spyOn(service as any, "notifyIfQualified").mockResolvedValue(undefined);
		}

		it("adds a joined applicant to both the application and conversation", async () => {
			const joinedUserId = new Types.ObjectId();
			mockApplication();

			await service.join(
				applicationId.toString(),
				joinedUserId.toString(),
				VALID_INVITE,
			);

			expect(conversationModel.updateOne).toHaveBeenCalledWith(
				{ _id: conversationId },
				{ $addToSet: { users: joinedUserId } },
			);
		});

		it("refuses to join when already in another application for the same listing", async () => {
			mockApplication({ listing: listingId });
			applicationModel.exists.mockResolvedValue({ _id: new Types.ObjectId() });

			await expect(
				service.join(applicationId.toString(), new Types.ObjectId().toString(), VALID_INVITE),
			).rejects.toThrow("already have an application");
			expect(applicationModel.findOneAndUpdate).not.toHaveBeenCalled();
		});

		it("joins a new household when the student's earlier application for the listing was withdrawn", async () => {
			const joinedUserId = new Types.ObjectId();
			mockApplication({ listing: listingId });
			// The withdrawn application only matches a lookup that doesn't skip closed stages.
			applicationModel.exists.mockImplementation((filter: any) => Promise.resolve(
				filter.applicants && !filter.stage?.$nin?.includes(ApplicationStage.WITHDRAWN) ? { _id: new Types.ObjectId() } : null,
			));

			await service.join(applicationId.toString(), joinedUserId.toString(), VALID_INVITE);

			expect(applicationModel.findOneAndUpdate).toHaveBeenCalledWith(
				expect.objectContaining({ _id: applicationId.toString() }),
				{ $addToSet: { applicants: joinedUserId } },
			);
		});

		it("lets a former tenant join a new household once their old household's tenancy has ended", async () => {
			const endedId = new Types.ObjectId();
			mockApplication({ listing: listingId });
			tenancyModel.distinct.mockReturnValueOnce({ exec: jest.fn().mockResolvedValue([endedId]) });

			await service.join(applicationId.toString(), new Types.ObjectId().toString(), VALID_INVITE);

			expect(applicationModel.exists.mock.calls[0][0]._id).toEqual({ $nin: [applicationId, endedId] });
		});

		it("refuses to join when a concurrent create or join wins the unique (listing, applicant) index", async () => {
			mockApplication({ listing: listingId });
			applicationModel.findOneAndUpdate.mockRejectedValue({ code: 11000 });

			await expect(
				service.join(applicationId.toString(), new Types.ObjectId().toString(), VALID_INVITE),
			).rejects.toThrow(new BadRequestException("You already have an application for this listing."));
			expect(conversationModel.updateOne).not.toHaveBeenCalled();
		});

		it("refuses to join on the application id alone", async () => {
			mockApplication();

			// The id travels in shareable chat URLs, so knowing it must not be
			// enough to join and read the conversation.
			await expect(service.join(
				applicationId.toString(),
				new Types.ObjectId().toString(),
				"b".repeat(64),
			)).rejects.toBeInstanceOf(ForbiddenException);
			expect(conversationModel.updateOne).not.toHaveBeenCalled();
		});

		it("refuses an expired invite", async () => {
			mockApplication({ inviteTokenExpires: new Date(Date.now() - 1) });

			await expect(service.join(
				applicationId.toString(),
				new Types.ObjectId().toString(),
				VALID_INVITE,
			)).rejects.toBeInstanceOf(ForbiddenException);
			expect(conversationModel.updateOne).not.toHaveBeenCalled();
		});

		it("lets an invited user join after the application has been sent", async () => {
			const joinedUserId = new Types.ObjectId();
			mockApplication({ stage: ApplicationStage.SENT });

			await service.join(
				applicationId.toString(),
				joinedUserId.toString(),
				VALID_INVITE,
			);

			expect(conversationModel.updateOne).toHaveBeenCalledWith(
				{ _id: conversationId },
				{ $addToSet: { users: joinedUserId } },
			);
			// The landlord already has the group's documents; the newcomer's follow.
			expect(sharesService.shareForApplication).toHaveBeenCalledWith(
				expect.objectContaining({ ownerIds: [joinedUserId.toString()], application: applicationId, reconsent: true }),
			);
		});

		it("tells the landlord when a newcomer completes a household that already applied", async () => {
			const notifyIfQualified = mockApplication({ stage: ApplicationStage.SENT });
			await service.join(applicationId.toString(), new Types.ObjectId().toString(), VALID_INVITE);
			expect(notifyIfQualified).toHaveBeenCalledWith(expect.objectContaining({ _id: applicationId }));
		});

		it("does not tell the landlord about a household that has not applied yet", async () => {
			const notifyIfQualified = mockApplication();
			await service.join(applicationId.toString(), new Types.ObjectId().toString(), VALID_INVITE);
			expect(notifyIfQualified).not.toHaveBeenCalled();
		});

		it("shares the newcomer's documents once a viewing is booked", async () => {
			const joinedUserId = new Types.ObjectId();
			mockApplication({ stage: ApplicationStage.VIEWED });
			await service.join(applicationId.toString(), joinedUserId.toString(), VALID_INVITE);
			expect(sharesService.shareForApplication).toHaveBeenCalledWith(
				expect.objectContaining({ ownerIds: [joinedUserId.toString()] }),
			);
		});

		it("refuses to change the household once an offer is made", async () => {
			mockApplication({ stage: ApplicationStage.OFFERED });
			await expect(service.join(applicationId.toString(), new Types.ObjectId().toString(), VALID_INVITE))
				.rejects.toBeInstanceOf(BadRequestException);
			expect(conversationModel.updateOne).not.toHaveBeenCalled();
		});

		it("refuses to join a household whose listing has expired", async () => {
			mockApplication({ stage: ApplicationStage.SENT });
			listingService.findPublishedListingById.mockResolvedValue({ ...listing, availableUntil: new Date(Date.now() - 1000) });
			await expect(service.join(applicationId.toString(), new Types.ObjectId().toString(), VALID_INVITE))
				.rejects.toThrow("no longer available");
			expect(applicationModel.findOneAndUpdate).not.toHaveBeenCalled();
			expect(sharesService.shareForApplication).not.toHaveBeenCalled();
		});

		it("refuses to join a household that already fills the property", async () => {
			mockApplication({ stage: ApplicationStage.SENT, applicants: [new Types.ObjectId(), new Types.ObjectId()] });
			listingService.findPublishedListingById.mockResolvedValue({ ...listing, numOfPeople: 2 });
			await expect(service.join(applicationId.toString(), new Types.ObjectId().toString(), VALID_INVITE))
				.rejects.toThrow(new BadRequestException("This household is already full for this property."));
			expect(applicationModel.findOneAndUpdate).not.toHaveBeenCalled();
		});

		it("puts the household cap in the atomic write, so two simultaneous joins can't both fit", async () => {
			const members = [new Types.ObjectId()];
			mockApplication({ stage: ApplicationStage.SENT, applicants: members });
			listingService.findPublishedListingById.mockResolvedValue({ ...listing, numOfPeople: 2 });
			// The other invitee got in first: the conditional write matches nothing, and the re-read shows a full household.
			applicationModel.findOneAndUpdate.mockResolvedValue(null);
			applicationModel.findById
				.mockResolvedValueOnce(await applicationModel.findById())
				.mockResolvedValueOnce({ stage: ApplicationStage.SENT, applicants: [...members, new Types.ObjectId()] });
			await expect(service.join(applicationId.toString(), new Types.ObjectId().toString(), VALID_INVITE))
				.rejects.toThrow(new BadRequestException("This household is already full for this property."));
			expect(applicationModel.findOneAndUpdate.mock.calls[0][0].$expr).toEqual({ $lt: [{ $size: "$applicants" }, 2] });
			expect(conversationModel.updateOne).not.toHaveBeenCalled();
		});

		it("refuses a joiner missing the listing's required documents", async () => {
			mockApplication({ stage: ApplicationStage.SENT });
			listingService.findPublishedListingById.mockResolvedValue({
				...listing,
				requirements: [{ name: "Identification", desc: "National ID or Passport", required: true }],
			});
			await expect(service.join(applicationId.toString(), new Types.ObjectId().toString(), VALID_INVITE))
				.rejects.toThrow("Missing required documents: Identification");
			expect(applicationModel.findOneAndUpdate).not.toHaveBeenCalled();
		});

		it("refuses a joiner whose required document has expired", async () => {
			mockApplication({ stage: ApplicationStage.SENT });
			listingService.findPublishedListingById.mockResolvedValue({
				...listing,
				requirements: [{ name: "Identification", desc: "National ID or Passport", required: true }],
			});
			Object.assign(service, { userSevice: { getUserById: jest.fn().mockResolvedValue({
				documents: [{ type: "IDENTIFICATION", status: "VERIFIED", expiresAt: new Date(Date.now() - 3 * 86400000) }],
			}) } });
			await expect(service.join(applicationId.toString(), new Types.ObjectId().toString(), VALID_INVITE))
				.rejects.toThrow("Missing required documents: Identification");
			expect(applicationModel.findOneAndUpdate).not.toHaveBeenCalled();
		});

		it("refuses when no invite has ever been issued", async () => {
			mockApplication({ inviteTokenHash: undefined, inviteTokenExpires: undefined });

			await expect(service.join(
				applicationId.toString(),
				new Types.ObjectId().toString(),
				VALID_INVITE,
			)).rejects.toBeInstanceOf(ForbiddenException);
			expect(conversationModel.updateOne).not.toHaveBeenCalled();
		});
	});
	describe("createInvite", () => {
		it("mints an invite after the application has been sent", async () => {
			applicationModel.findOneAndUpdate.mockResolvedValue({ _id: applicationId });

			const { inviteToken } = await service.createInvite(applicationId.toString());

			expect(inviteToken).toHaveLength(64);
			const [filter, update] = applicationModel.findOneAndUpdate.mock.calls[0];
			expect(filter).toEqual({ _id: applicationId.toString() });
			expect(update.$set.inviteTokenHash).toBe(hashToken(inviteToken));
		});

		it("reports a missing application", async () => {
			applicationModel.findOneAndUpdate.mockResolvedValue(null);

			await expect(
				service.createInvite(applicationId.toString()),
			).rejects.toBeInstanceOf(NotFoundException);
		});
	});

	describe("leave", () => {
		const memberId = new Types.ObjectId();

		function mockApplication(overrides: Record<string, unknown> = {}) {
			applicationModel.findById.mockResolvedValue({
				_id: applicationId,
				conversation: conversationId,
				owner: userId,
				stage: "SENT",
				applicants: [userId, memberId],
				...overrides,
			});
			applicationModel.findOneAndUpdate.mockResolvedValue({ _id: applicationId });
			conversationModel.updateOne.mockReturnValue({
				exec: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
			});
		}

		it("removes a member from the application and its conversation", async () => {
			mockApplication();

			await service.leave(applicationId.toString(), memberId.toString());

			expect(applicationModel.findOneAndUpdate).toHaveBeenCalledWith(
				{ _id: applicationId.toString(), stage: { $in: ["NOT_SENT", "SENT", "VIEWED"] } },
				{ $pull: { applicants: memberId } },
			);
			expect(conversationModel.updateOne).toHaveBeenCalledWith(
				{ _id: conversationId },
				{ $pull: { users: memberId } },
			);
		});

		it("refuses (409) a leave that raced an offer, before touching shares or the chat", async () => {
			mockApplication();
			// The offer landed between the stage check and the write.
			applicationModel.findOneAndUpdate.mockResolvedValue(null);

			await expect(service.leave(applicationId.toString(), memberId.toString())).rejects.toBeInstanceOf(ConflictException);
			expect(sharesService.revokeForApplication).not.toHaveBeenCalled();
			expect(conversationModel.updateOne).not.toHaveBeenCalled();
		});

		it.each(["OFFERED", "ACCEPTED", "SIGNED", "REJECTED"])("does not let a member leave once %s", async (stage) => {
			mockApplication({ stage });

			await expect(
				service.leave(applicationId.toString(), memberId.toString()),
			).rejects.toBeInstanceOf(BadRequestException);
			expect(applicationModel.findOneAndUpdate).not.toHaveBeenCalled();
			expect(conversationModel.updateOne).not.toHaveBeenCalled();
		});

		it("hands a deleted owner's household to the next member and drops the deleted user", async () => {
			const find = jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue([{ _id: applicationId, conversation: conversationId, owner: userId, applicants: [userId, memberId] }]) });
			Object.assign(applicationModel, { find, updateOne: jest.fn().mockResolvedValue({}) });
			conversationModel.updateOne.mockReturnValue({ exec: jest.fn().mockResolvedValue({}) });
			Object.assign(service, { userSevice: { getUserById: jest.fn().mockResolvedValue({ deletedAt: null }) } });

			await service.releaseDeletedMember(userId);

			expect(find.mock.calls[0][0]).toMatchObject({ applicants: userId, stage: { $in: ["NOT_SENT", "SENT", "VIEWED", "OFFERED"] } });
			expect((applicationModel as any).updateOne).toHaveBeenCalledWith(
				{ _id: applicationId },
				{ $pull: { applicants: { $in: [userId] } }, $set: { owner: memberId } },
			);
			expect(conversationModel.updateOne).toHaveBeenCalledWith({ _id: conversationId }, { $pull: { users: { $in: [userId] } } });
		});

		it("skips members deleted earlier when handing over a deleted owner's household, and drops them too", async () => {
			const deletedEarlier = new Types.ObjectId();
			const find = jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue([{ _id: applicationId, conversation: conversationId, owner: userId, applicants: [userId, deletedEarlier, memberId] }]) });
			Object.assign(applicationModel, { find, updateOne: jest.fn().mockResolvedValue({}) });
			conversationModel.updateOne.mockReturnValue({ exec: jest.fn().mockResolvedValue({}) });
			const getUserById = jest.fn(async (id: string) => ({ deletedAt: id === memberId.toString() ? null : new Date() }));
			Object.assign(service, { userSevice: { getUserById } });

			await service.releaseDeletedMember(userId);

			expect((applicationModel as any).updateOne).toHaveBeenCalledWith(
				{ _id: applicationId },
				{ $pull: { applicants: { $in: [userId, deletedEarlier] } }, $set: { owner: memberId } },
			);
			expect(sharesService.revokeForApplication).toHaveBeenCalledWith(applicationId.toString(), [userId, deletedEarlier]);
		});

		it("deletes a household left with only deleted accounts", async () => {
			const row = { _id: applicationId, conversation: conversationId, owner: userId, applicants: [userId, memberId], stage: ApplicationStage.SENT };
			const find = jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue([row]) });
			Object.assign(applicationModel, {
				find,
				findById: jest.fn().mockReturnValue({ lean: () => ({ exec: jest.fn().mockResolvedValue(row) }) }),
				updateOne: jest.fn(),
				findOneAndDelete: jest.fn().mockResolvedValue(row)
			});
			conversationModel.updateOne.mockReturnValue({ exec: jest.fn().mockResolvedValue({}) });
			jest.spyOn(service as any, "notifyWithdrawn").mockResolvedValue(undefined);
			Object.assign(service, { userSevice: { getUserById: jest.fn().mockResolvedValue({ deletedAt: new Date() }) } });

			await service.releaseDeletedMember(userId);

			expect((applicationModel as any).findOneAndDelete).toHaveBeenCalledWith({ _id: applicationId.toString(), stage: ApplicationStage.SENT });
			expect((applicationModel as any).updateOne).not.toHaveBeenCalled();
		});

		it("declines a deleted landlord's open applications, closes their chats and keeps going after a failure", async () => {
			const failing = new Types.ObjectId();
			const find = jest.fn().mockReturnValue({ lean: () => ({ exec: jest.fn().mockResolvedValue([
				{ _id: failing, conversation: new Types.ObjectId() },
				{ _id: applicationId, conversation: conversationId }
			]) }) });
			Object.assign(applicationModel, { find });
			conversationModel.updateOne.mockReturnValue({ exec: jest.fn().mockResolvedValue({}) });
			const reject = jest.spyOn(service, "reject").mockImplementation(async id => {
				if (id === failing.toString()) throw new BadRequestException("Only open applications can be declined.");
			});

			await service.releaseDeletedLandlord(userId);

			expect(find.mock.calls[0][0]).toEqual({ landlord: userId, stage: { $in: ["SENT", "VIEWED", "OFFERED"] } });
			expect(reject).toHaveBeenCalledWith(applicationId.toString(), "The landlord has left Seek");
			expect(conversationModel.updateOne).toHaveBeenCalledTimes(1);
			expect(conversationModel.updateOne).toHaveBeenCalledWith({ _id: conversationId }, { $set: { closedAt: expect.any(Date) } });
			reject.mockRestore();
		});

		it("declines a deleted listing's offered and sent applications, closes their chats and deletes its drafts", async () => {
			const listing = new Types.ObjectId();
			const offered = { _id: new Types.ObjectId(), stage: "OFFERED", conversation: new Types.ObjectId() };
			const sent = { _id: new Types.ObjectId(), stage: "SENT", conversation: conversationId };
			const draft = { _id: new Types.ObjectId(), stage: "NOT_SENT", conversation: new Types.ObjectId() };
			const find = jest.fn().mockReturnValue({ lean: () => ({ exec: jest.fn().mockResolvedValue([offered, sent, draft]) }) });
			Object.assign(applicationModel, { find });
			conversationModel.updateOne.mockReturnValue({ exec: jest.fn().mockResolvedValue({}) });
			const reject = jest.spyOn(service, "reject").mockResolvedValue();
			const remove = jest.spyOn(service, "delete").mockResolvedValue();

			await service.releaseDeletedListing(listing);

			expect(find.mock.calls[0][0]).toEqual({ listing, stage: { $in: ["SENT", "VIEWED", "OFFERED", "NOT_SENT"] } });
			expect(reject.mock.calls).toEqual([
				[offered._id.toString(), "The landlord removed this listing"],
				[sent._id.toString(), "The landlord removed this listing"]
			]);
			expect(conversationModel.updateOne).toHaveBeenCalledWith({ _id: offered.conversation }, { $set: { closedAt: expect.any(Date) } });
			expect(conversationModel.updateOne).toHaveBeenCalledWith({ _id: conversationId }, { $set: { closedAt: expect.any(Date) } });
			expect(remove).toHaveBeenCalledWith(draft._id.toString(), false);
			reject.mockRestore();
			remove.mockRestore();
		});

		it("stops at the first failed decline so the listing is not deleted", async () => {
			const find = jest.fn().mockReturnValue({ lean: () => ({ exec: jest.fn().mockResolvedValue([
				{ _id: applicationId, stage: "OFFERED", conversation: conversationId }
			]) }) });
			Object.assign(applicationModel, { find });
			const reject = jest.spyOn(service, "reject").mockRejectedValue(new BadRequestException("Only open applications can be declined."));

			await expect(service.releaseDeletedListing(new Types.ObjectId())).rejects.toBeInstanceOf(BadRequestException);
			expect(conversationModel.updateOne).not.toHaveBeenCalled();
			reject.mockRestore();
		});

		it("does not let the creator leave their own application", async () => {
			mockApplication();

			await expect(
				service.leave(applicationId.toString(), userId.toString()),
			).rejects.toBeInstanceOf(BadRequestException);
			expect(conversationModel.updateOne).not.toHaveBeenCalled();
		});
	});

	describe("reapply cooldown after a landlord's rejection", () => {
		const DAY = 86_400_000;
		const VALID_INVITE = "b".repeat(64);

		// Open-application lookups find nothing; the rejection lookup finds `closed` when it matches.
		function withHistory(closed: { stage: ApplicationStage; rejectedAt?: Date | null } | null) {
			applicationModel.findOne.mockImplementation((filter: any) => ({
				exec: jest.fn().mockResolvedValue(
					closed && filter.stage === closed.stage && (closed.rejectedAt ?? null) !== null ? { _id: new Types.ObjectId(), ...closed } : null,
				),
			}));
			conversationModel.create.mockResolvedValue({ _id: conversationId });
			applicationModel.create.mockResolvedValue(documentFrom({
				_id: applicationId, listing: listingId, owner: userId, conversation: conversationId, applicants: [userId], landlord: landlordId,
			}));
		}

		it("refuses a new application within 6 months of a landlord's rejection", async () => {
			const rejectedAt = new Date(Date.now() - 30 * DAY);
			withHistory({ stage: ApplicationStage.REJECTED, rejectedAt });

			const attempt = service.create(listingId.toString(), user);

			await expect(attempt).rejects.toBeInstanceOf(ConflictException);
			await expect(attempt).rejects.toThrow(reapplyMessage(reapplyFrom(rejectedAt)));
			expect(applicationModel.create).not.toHaveBeenCalled();
			expect(applicationModel.findOne).toHaveBeenCalledWith(
				expect.objectContaining({ listing: listingId, stage: ApplicationStage.REJECTED, rejectedAt: { $ne: null } }),
				expect.anything(),
				{ sort: { rejectedAt: -1 } },
			);
		});

		it("allows a new application 7 months after the rejection", async () => {
			withHistory({ stage: ApplicationStage.REJECTED, rejectedAt: new Date(Date.now() - 214 * DAY) });

			await service.create(listingId.toString(), user);

			expect(applicationModel.create).toHaveBeenCalledTimes(1);
		});

		it("does not hold back a student who withdrew yesterday", async () => {
			withHistory({ stage: ApplicationStage.WITHDRAWN, rejectedAt: new Date(Date.now() - DAY) });

			await service.create(listingId.toString(), user);

			expect(applicationModel.create).toHaveBeenCalledTimes(1);
		});

		it("does not hold back a student whose application was closed without a rejection date (automatic or legacy)", async () => {
			withHistory({ stage: ApplicationStage.REJECTED, rejectedAt: null });

			await service.create(listingId.toString(), user);

			expect(applicationModel.create).toHaveBeenCalledTimes(1);
		});

		it("refuses to join another household for the listing within the cooldown", async () => {
			const rejectedAt = new Date(Date.now() - 10 * DAY);
			withHistory({ stage: ApplicationStage.REJECTED, rejectedAt });
			applicationModel.findById.mockResolvedValue({
				_id: applicationId,
				listing: listingId,
				conversation: conversationId,
				applicants: [new Types.ObjectId()],
				stage: ApplicationStage.NOT_SENT,
				inviteTokenHash: hashToken(VALID_INVITE),
				inviteTokenExpires: new Date(Date.now() + 60_000),
			});

			await expect(service.join(applicationId.toString(), userId.toString(), VALID_INVITE))
				.rejects.toThrow(new ConflictException(reapplyMessage(reapplyFrom(rejectedAt))));
			expect(applicationModel.findOneAndUpdate).not.toHaveBeenCalled();
		});

		it("stamps rejectedAt only on the landlord's explicit rejection, not on an automatic close", async () => {
			const exec = jest.fn().mockResolvedValue(null);
			applicationModel.findOneAndUpdate.mockReturnValue({ populate: () => ({ exec }) });

			await expect(service.reject(applicationId.toString(), "No", true)).rejects.toBeInstanceOf(BadRequestException);
			await expect(service.reject(applicationId.toString(), "Property let")).rejects.toBeInstanceOf(BadRequestException);

			expect(applicationModel.findOneAndUpdate.mock.calls[0][1].$set.rejectedAt).toEqual(expect.any(Date));
			expect(applicationModel.findOneAndUpdate.mock.calls[1][1].$set).not.toHaveProperty("rejectedAt");
		});

		it("adds 6 calendar months and formats the London day", () => {
			expect(reapplyFrom(new Date("2026-12-10T12:00:00Z")).toISOString()).toBe("2027-06-10T12:00:00.000Z");
			expect(reapplyFrom(new Date("2026-08-31T12:00:00Z")).toISOString()).toBe("2027-02-28T12:00:00.000Z");
			// 23:30 UTC on 9 June is already 10 June in London (BST).
			expect(reapplyMessage(new Date("2027-06-09T23:30:00Z"))).toBe("You can apply to this home again from 10 June 2027.");
		});
	});
});

describe("ApplicationService.getAllByListing", () => {
	const doc = (plain: any) => ({ ...plain, toObject: () => plain });
	const listing = new Types.ObjectId();
	const conversation = new Types.ObjectId();
	const landlord = new Types.ObjectId();
	const applicant = {
		_id: new Types.ObjectId(),
		name: "Emma Smith",
		password: "$2a$10$hashedsecret",
		refreshToken: "should-not-leak"
	};

	const query = {
		populate: jest.fn().mockReturnThis(),
		sort: jest.fn().mockReturnThis(),
		exec: jest.fn().mockResolvedValue([
			doc({
				_id: new Types.ObjectId(),
				listing,
				conversation,
				landlord,
				applicants: [applicant],
				owner: applicant._id,
				createdAt: new Date(),
				stage: ApplicationStage.SENT
			})
		])
	};
	const applicationModel = { find: jest.fn().mockReturnValue(query) };

	const listingService = { findListingById: jest.fn().mockResolvedValue({ numOfPeople: 1 }) };
	const sharesService = { activeOwnersFor: jest.fn().mockResolvedValue(new Map()) };
	const service = new ApplicationService(
		applicationModel as never,
		{} as never,
		listingService as never,
		{} as never,
		{} as never,
		sharesService as never,
		{} as never,
		{} as never,
		{} as never,
		tenancyModel as never
	);

	it("only returns applications the student has actually sent", async () => {
		await service.getAllByListing(listing.toHexString());

		const [filter] = applicationModel.find.mock.calls[0];
		expect(filter.listing).toBe(listing.toHexString());
		// Everything from SENT through SIGNED; only drafts stay hidden.
		expect(filter.stage).toEqual({ $ne: "NOT_SENT" });
	});

	it("exposes populated applicants safely and keeps applicant ids intact", async () => {
		const [application] = await service.getAllByListing(listing.toHexString());

		expect(query.populate).toHaveBeenCalledWith({
			path: "applicants",
			select: "name profilePicUrl documents universityDetails studentVerifiedAt universityEmail"
		});
		// The landlord's inbox never loads an applicant's login email.
		expect(query.populate.mock.calls[0][0].select).not.toMatch(/(^| )email( |$)/);
		// Ids must survive serialisation as the *same* ids (class-transformer
		// otherwise re-instantiates ObjectIds into fresh random ones).
		expect(application.applicants).toEqual([applicant._id.toHexString()]);
		expect(application.owner).toBe(applicant._id.toHexString());
		expect(application.landlord).toBe(landlord.toHexString());

		const [user] = application.applicantUsers! as any[];
		expect(user._id).toBe(applicant._id.toHexString());
		expect(user.name).toBe("Emma Smith");
		expect(user.email).toBeUndefined();
		expect(user.password).toBeUndefined();
		expect(user.refreshToken).toBeUndefined();

		expect(application.conversation._id).toBe(conversation.toHexString());
		expect(application.stage).toBe(ApplicationStage.SENT);
	});

	it("flags an accepted household whose tenancy has ended", async () => {
		const ended = new Types.ObjectId();
		const base = { listing, conversation, landlord, applicants: [applicant], owner: applicant._id, createdAt: new Date() };
		query.exec.mockResolvedValueOnce([
			doc({ ...base, _id: ended, stage: ApplicationStage.ACCEPTED }),
			doc({ ...base, _id: new Types.ObjectId(), stage: ApplicationStage.ACCEPTED }),
		]);
		tenancyModel.distinct.mockReturnValueOnce({ exec: jest.fn().mockResolvedValue([ended]) });

		const applications = await service.getAllByListing(listing.toHexString());

		expect(tenancyModel.distinct).toHaveBeenLastCalledWith("application", { listing: listing.toHexString(), status: "ENDED" });
		expect(applications.map(application => [application._id.toString(), application.tenancyEnded])).toEqual(
			expect.arrayContaining([[ended.toHexString(), true], [expect.any(String), false]])
		);
	});
});

describe("ApplicationService pipeline", () => {
	const listingId = new Types.ObjectId();
	const landlordId = new Types.ObjectId();
	const studentId = new Types.ObjectId();
	const applicationId = new Types.ObjectId();
	const future = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000);
	const otherSlot = new Date(Date.now() + 6 * 24 * 60 * 60 * 1000);

	let applicationModel: Record<string, jest.Mock>;
	let listingService: { findListingById: jest.Mock; findPublishedListingById: jest.Mock };
	let notifications: { notifyMany: jest.Mock; notify: jest.Mock };
	let paymentModel: Record<string, jest.Mock>;
	let sharesService: { revokeForApplication: jest.Mock; shareForApplication: jest.Mock };
	let usersRepository: { getUserById: jest.Mock };
	let service: ApplicationService;

	const exec = (value: unknown) => ({ exec: jest.fn().mockResolvedValue(value), populate: jest.fn().mockReturnThis() });

	beforeEach(() => {
		applicationModel = {
			findById: jest.fn(),
			findOneAndUpdate: jest.fn(),
			countDocuments: jest.fn().mockResolvedValue(0),
			exists: jest.fn().mockResolvedValue(null),
			updateOne: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue({}) }),
			find: jest.fn().mockReturnValue({ lean: () => ({ exec: jest.fn().mockResolvedValue([]) }) }),
		};
		paymentModel = {
			deleteMany: jest.fn().mockResolvedValue({}),
			updateMany: jest.fn().mockResolvedValue({ matchedCount: 0 }),
			updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
			find: jest.fn().mockReturnValue({ lean: () => ({ exec: jest.fn().mockResolvedValue([]) }) }),
			insertMany: jest.fn().mockResolvedValue([]),
			exists: jest.fn().mockResolvedValue(null),
		};
		listingService = {
			findListingById: jest.fn().mockResolvedValue({
				_id: listingId,
				landlord: landlordId,
				propertyTitle: "Cotham Flat",
				holdingDeposit: 150,
				viewingSlots: [future],
			}),
			findPublishedListingById: jest.fn((id: string) => listingService.findListingById(id)),
		};
		notifications = { notifyMany: jest.fn().mockResolvedValue(undefined), notify: jest.fn() };
		sharesService = { revokeForApplication: jest.fn().mockResolvedValue(undefined), shareForApplication: jest.fn().mockResolvedValue(undefined) };
		usersRepository = { getUserById: jest.fn().mockResolvedValue({ _id: landlordId, deletedAt: null, suspendedAt: null }) };
		service = new ApplicationService(
			applicationModel as never,
			{} as never,
			listingService as never,
			usersRepository as never,
			{} as never,
			sharesService as never,
			{ createFromApplication: jest.fn().mockResolvedValue({ _id: new Types.ObjectId() }), assertNoCurrentTenancy: jest.fn() } as never,
			notifications as never,
			paymentModel as never,
			tenancyModel as never,
		);
	});

	function stored(stage: ApplicationStage, extra: Record<string, unknown> = {}) {
		const value: Record<string, any> = {
			_id: applicationId,
			listing: listingId,
			landlord: landlordId,
			applicants: [studentId],
			stage,
			save: jest.fn().mockResolvedValue(undefined),
			...extra,
		};
		value.toObject = () => value;
		return value;
	}

	/** Stubs the listing queue: entries in the order they applied. */
	function queue(...entries: { id: Types.ObjectId; qualified: boolean; stage?: ApplicationStage; offerExpiresAt?: Date; offerExpiredAt?: Date }[]) {
		const all = entries.map(entry => ({
			id: entry.id.toString(),
			qualified: entry.qualified,
			members: [],
			application: { _id: entry.id, stage: entry.stage ?? ApplicationStage.SENT, offerExpiresAt: entry.offerExpiresAt ?? null, offerExpiredAt: entry.offerExpiredAt ?? null },
		}));
		return jest.spyOn(service as any, "queueFor").mockResolvedValue({ all, qualified: all.filter(entry => entry.qualified), listing: null });
	}

	describe("delete", () => {
		it.each([ApplicationStage.ACCEPTED, ApplicationStage.SIGNED])("refuses to delete a %s application", async stage => {
			applicationModel.findById.mockReturnValue({ lean: () => exec(stored(stage)) });
			applicationModel.findOneAndDelete = jest.fn();

			await expect(service.delete(applicationId.toString())).rejects.toThrow(ConflictException);

			expect(applicationModel.findOneAndDelete).not.toHaveBeenCalled();
			expect(sharesService.revokeForApplication).not.toHaveBeenCalled();
		});

		it.each([ApplicationStage.REJECTED, ApplicationStage.WITHDRAWN])("refuses to delete a %s application: it stays as history (reapply cooldown)", async stage => {
			applicationModel.findById.mockReturnValue({ lean: () => exec(stored(stage, { rejectedAt: new Date() })) });
			applicationModel.findOneAndDelete = jest.fn();

			await expect(service.delete(applicationId.toString())).rejects.toThrow("This application is closed and stays in your history.");

			expect(applicationModel.findOneAndDelete).not.toHaveBeenCalled();
			expect(sharesService.revokeForApplication).not.toHaveBeenCalled();
		});

		it("deletes an application that is still open", async () => {
			const conversationId = new Types.ObjectId();
			const conversationModel = { updateOne: jest.fn().mockReturnValue({ exec: jest.fn() }) };
			(service as any).converstaionModel = conversationModel;
			applicationModel.findById.mockReturnValue({ lean: () => exec(stored(ApplicationStage.NOT_SENT)) });
			applicationModel.findOneAndDelete = jest.fn().mockResolvedValue(stored(ApplicationStage.NOT_SENT, { conversation: conversationId }));

			await service.delete(applicationId.toString());

			expect(applicationModel.findOneAndDelete).toHaveBeenCalledWith({ _id: applicationId.toString(), stage: ApplicationStage.NOT_SENT });
			// Closed to new messages, members kept (history + reporting). A draft never had the landlord in it.
			expect(conversationModel.updateOne).toHaveBeenCalledWith({ _id: conversationId }, { $set: { closedAt: expect.any(Date) } });
		});

		it.each([ApplicationStage.SENT, ApplicationStage.VIEWED])("removes the landlord from the chat of a deleted %s application, so the housemates' chat before sending stays hidden", async stage => {
			const conversationId = new Types.ObjectId();
			const conversationModel = { updateOne: jest.fn().mockReturnValue({ exec: jest.fn() }) };
			(service as any).converstaionModel = conversationModel;
			applicationModel.findById.mockReturnValue({ lean: () => exec(stored(stage)) });
			applicationModel.findOneAndDelete = jest.fn().mockResolvedValue(stored(stage, { conversation: conversationId }));

			await service.delete(applicationId.toString());

			expect(conversationModel.updateOne).toHaveBeenCalledWith(
				{ _id: conversationId },
				{ $set: { closedAt: expect.any(Date) }, $pull: { users: landlordId } },
			);
		});

		it("refuses (409) a delete that raced an offer, and leaves its shares alone", async () => {
			applicationModel.findById.mockReturnValue({ lean: () => exec(stored(ApplicationStage.VIEWED)) });
			// The offer landed between the stage check and the delete.
			applicationModel.findOneAndDelete = jest.fn().mockResolvedValue(null);

			await expect(service.delete(applicationId.toString())).rejects.toThrow(ConflictException);
			expect(sharesService.revokeForApplication).not.toHaveBeenCalled();
			expect(notifications.notifyMany).not.toHaveBeenCalled();
		});

		it("tells the landlord (with the booked viewing) and the housemates when the owner deletes a viewed application", async () => {
			const housemate = new Types.ObjectId();
			(service as any).converstaionModel = { updateOne: jest.fn().mockReturnValue({ exec: jest.fn() }) };
			const row = stored(ApplicationStage.VIEWED, { owner: studentId, applicants: [studentId, housemate], viewingAt: future });
			applicationModel.findById.mockReturnValue({ lean: () => exec(row) });
			applicationModel.findOneAndDelete = jest.fn().mockResolvedValue(row);

			await service.delete(applicationId.toString());

			const [inputs] = notifications.notifyMany.mock.calls[0];
			expect(inputs.map((input: any) => input.user)).toEqual([landlordId, housemate]);
			expect(inputs[0]).toMatchObject({ kind: "OFFER_WITHDRAWN", title: "A household withdrew its application for Cotham Flat", body: expect.stringMatching(/viewing booked for .* is cancelled/), dedupeKey: `application-withdrawn:${applicationId}` });
			// The row is gone: the landlord link opens the applicants list, not the deleted application.
			expect(inputs[0].link).toBe("/applicants");

			notifications.notifyMany.mockClear();
			await service.delete(applicationId.toString(), false);
			expect(notifications.notifyMany.mock.calls[0][0].map((input: any) => input.user)).toEqual([landlordId]);
		});

		it("withdraws an offered household and immediately records its simulated holding-deposit refund", async () => {
			const conversation = new Types.ObjectId();
			const paid = {
				_id: new Types.ObjectId(), amount: 15000, status: "PAID", provider: "simulated",
				providerRef: "sim_paid", refundedAt: null, refundedAmount: 0
			};
			applicationModel.findById.mockReturnValue({ lean: () => exec(stored(ApplicationStage.OFFERED, { conversation })) });
			applicationModel.findOneAndUpdate.mockReturnValue(exec(stored(ApplicationStage.WITHDRAWN)));
			paymentModel.updateMany.mockResolvedValue({ matchedCount: 1 });
			paymentModel.find.mockImplementation((filter: any) => ({ lean: () => ({ exec: jest.fn().mockResolvedValue(filter.refundDue ? [paid] : []) }) }));
			const conversationModel = { updateOne: jest.fn().mockReturnValue({ exec: jest.fn() }) };
			(service as any).converstaionModel = conversationModel;
			queue();

			await service.delete(applicationId.toString());

			expect(applicationModel.findOneAndUpdate).toHaveBeenCalledWith(
				{ _id: applicationId, stage: ApplicationStage.OFFERED },
				expect.objectContaining({ $set: expect.objectContaining({ stage: ApplicationStage.WITHDRAWN }) }),
				{ new: true }
			);
			expect(paymentModel.updateOne).toHaveBeenCalledWith(
				{ _id: paid._id, refundedAt: null },
				expect.objectContaining({ $set: expect.objectContaining({ refundDue: false, refundedAmount: 15000, refundRef: `sim_refund_${paid._id}` }) })
			);
		});

		it("tells the landlord an offered household withdrew and points at the next one in line", async () => {
			const next = new Types.ObjectId();
			applicationModel.findById.mockReturnValue({ lean: () => exec(stored(ApplicationStage.OFFERED)) });
			applicationModel.findOneAndUpdate.mockReturnValue(exec(stored(ApplicationStage.WITHDRAWN)));
			queue({ id: next, qualified: true });

			await service.delete(applicationId.toString());

			const [withdrawn] = notifications.notify.mock.calls[0];
			expect(withdrawn).toMatchObject({ user: landlordId, kind: "OFFER_WITHDRAWN", dedupeKey: `offer-withdrawn:${applicationId}` });
			const [nextUp, pref] = notifications.notify.mock.calls[1];
			expect(nextUp).toMatchObject({ user: landlordId, kind: "NEW_QUALIFIED_HOUSEHOLD", target: expect.objectContaining({ id: next.toString() }) });
			expect(pref).toBe("newQualifiedHousehold");
		});

		it("tells the other members when the owner turns down an offer", async () => {
			const housemate = new Types.ObjectId();
			applicationModel.findById.mockReturnValue({ lean: () => exec(stored(ApplicationStage.OFFERED, { owner: studentId, applicants: [studentId, housemate] })) });
			applicationModel.findOneAndUpdate.mockReturnValue(exec(stored(ApplicationStage.WITHDRAWN)));
			queue();

			await service.delete(applicationId.toString());

			const [inputs] = notifications.notifyMany.mock.calls[0];
			expect(inputs.map((input: any) => input.user)).toEqual([housemate]);
			expect(inputs[0]).toMatchObject({ kind: "OFFER_WITHDRAWN", dedupeKey: `offer-withdrawn-household:${applicationId}` });
		});

		it("tells joined housemates, but not the landlord, when the owner deletes an unsent draft", async () => {
			const housemate = new Types.ObjectId();
			(service as any).converstaionModel = { updateOne: jest.fn().mockReturnValue({ exec: jest.fn() }) };
			const row = stored(ApplicationStage.NOT_SENT, { owner: studentId, applicants: [studentId, housemate] });
			applicationModel.findById.mockReturnValue({ lean: () => exec(row) });
			applicationModel.findOneAndDelete = jest.fn().mockResolvedValue(row);

			await service.delete(applicationId.toString());
			expect(notifications.notifyMany.mock.calls[0][0].map((input: any) => input.user)).toEqual([housemate]);

			notifications.notifyMany.mockClear();
			applicationModel.findOneAndDelete.mockResolvedValue({ ...row, applicants: [studentId] });
			await service.delete(applicationId.toString());
			expect(notifications.notifyMany).not.toHaveBeenCalled();
		});

		it("releases a closing member of an offered household: the leaver's holding deposit is refunded and the offer withdrawn", async () => {
			const memberId = new Types.ObjectId();
			const conversation = new Types.ObjectId();
			const paid = { _id: new Types.ObjectId(), tenant: studentId, amount: 15000, status: "PAID", provider: "simulated", providerRef: "sim_paid", refundedAt: null, refundedAmount: 0 };
			const offered = stored(ApplicationStage.OFFERED, { conversation, owner: studentId, applicants: [studentId, memberId] });
			applicationModel.find.mockReturnValue({ exec: jest.fn().mockResolvedValue([offered]) });
			usersRepository.getUserById.mockImplementation(async (id: string) => ({ deletedAt: id === memberId.toString() ? null : new Date() }));
			paymentModel.find.mockImplementation((filter: any) => ({ lean: () => ({ exec: jest.fn().mockResolvedValue(filter.refundDue ? [paid] : []) }) }));
			(service as any).converstaionModel = { updateOne: jest.fn().mockReturnValue({ exec: jest.fn() }) };
			applicationModel.findOneAndUpdate.mockReturnValue(exec(stored(ApplicationStage.WITHDRAWN)));
			queue();

			await service.releaseDeletedMember(studentId);

			expect(applicationModel.find.mock.calls[0][0].stage.$in).toContain(ApplicationStage.OFFERED);
			expect(applicationModel.updateOne).toHaveBeenCalledWith({ _id: applicationId }, { $pull: { applicants: { $in: [studentId] } }, $set: { owner: memberId } });
			expect(paymentModel.deleteMany).toHaveBeenCalledWith(expect.objectContaining({ application: applicationId, tenant: { $in: [studentId] } }));
			expect(paymentModel.updateMany).toHaveBeenCalledWith(expect.objectContaining({ tenant: { $in: [studentId] } }), { $set: { refundDue: true, autoRefund: true } });
			expect(paymentModel.updateOne).toHaveBeenCalledWith({ _id: paid._id, refundedAt: null }, expect.objectContaining({ $set: expect.objectContaining({ refundedAmount: 15000 }) }));
			expect(applicationModel.findOneAndUpdate).toHaveBeenCalledWith(
				{ _id: applicationId, stage: ApplicationStage.OFFERED },
				expect.objectContaining({ $set: expect.objectContaining({ stage: ApplicationStage.WITHDRAWN }) }),
				{ new: true }
			);
			applicationModel.findOneAndUpdate.mockClear();
			notifications.notify.mockClear();

			// Alone in the household: the offer is withdrawn through the usual path.
			const lone = stored(ApplicationStage.OFFERED, { conversation, owner: studentId, applicants: [studentId] });
			applicationModel.find.mockReturnValue({ exec: jest.fn().mockResolvedValue([lone]) });
			applicationModel.findById.mockReturnValue({ lean: () => exec(lone) });
			applicationModel.findOneAndUpdate.mockReturnValue(exec(stored(ApplicationStage.WITHDRAWN)));
			queue();

			await service.releaseDeletedMember(studentId);

			expect(applicationModel.findOneAndUpdate).toHaveBeenCalledWith(
				{ _id: applicationId, stage: ApplicationStage.OFFERED },
				expect.objectContaining({ $set: expect.objectContaining({ stage: ApplicationStage.WITHDRAWN }) }),
				{ new: true }
			);
			expect(notifications.notify.mock.calls[0][0]).toMatchObject({ user: landlordId, kind: "OFFER_WITHDRAWN" });
		});

		it("withdraws an offer when a deleted member leaves a household smaller than the home, refunding the others", async () => {
			const memberA = new Types.ObjectId();
			const memberB = new Types.ObjectId();
			const conversation = new Types.ObjectId();
			const paid = { _id: new Types.ObjectId(), tenant: memberA, amount: 15000, status: "PAID", provider: "simulated", providerRef: "sim_paid", refundedAt: null, refundedAmount: 0 };
			listingService.findListingById.mockResolvedValue({ _id: listingId, landlord: landlordId, propertyTitle: "Cotham Flat", numOfPeople: 3 });
			applicationModel.find.mockReturnValue({ exec: jest.fn().mockResolvedValue([stored(ApplicationStage.OFFERED, { conversation, owner: studentId, applicants: [studentId, memberA, memberB] })]) });
			applicationModel.findOneAndUpdate.mockReturnValue(exec(stored(ApplicationStage.WITHDRAWN)));
			usersRepository.getUserById.mockImplementation(async (id: string) => ({ deletedAt: id === studentId.toString() ? new Date() : null }));
			paymentModel.find.mockImplementation((filter: any) => ({ lean: () => ({ exec: jest.fn().mockResolvedValue(filter.refundDue ? [paid] : []) }) }));
			(service as any).converstaionModel = { updateOne: jest.fn().mockReturnValue({ exec: jest.fn() }) };
			queue();

			await service.releaseDeletedMember(studentId);

			expect(applicationModel.findOneAndUpdate).toHaveBeenCalledWith(
				{ _id: applicationId, stage: ApplicationStage.OFFERED },
				expect.objectContaining({ $set: expect.objectContaining({ stage: ApplicationStage.WITHDRAWN }) }),
				{ new: true }
			);
			// Every remaining member's holding deposit is flagged and refunded, not only the leaver's.
			expect(paymentModel.updateMany).toHaveBeenCalledWith(
				{ application: applicationId, kind: "HOLDING_DEPOSIT", refundDue: { $ne: true }, autoRefund: { $ne: true }, refundedAt: null },
				{ $set: { refundDue: true, autoRefund: true } }
			);
			expect(paymentModel.updateOne).toHaveBeenCalledWith({ _id: paid._id, refundedAt: null }, expect.objectContaining({ $set: expect.objectContaining({ refundedAmount: 15000 }) }));
			expect(notifications.notify.mock.calls[0][0]).toMatchObject({ user: landlordId, kind: "OFFER_WITHDRAWN", title: "Your offer for the property was withdrawn", dedupeKey: `offer-withdrawn:${applicationId}` });
			const household = notifications.notifyMany.mock.calls.find(([inputs]) => inputs[0]?.dedupeKey === `offer-withdrawn-household:${applicationId}`);
			expect(household?.[0].map((input: any) => input.user)).toEqual([memberA, memberB]);
		});

		it("withdraws the offer even when the household still fills the home: its rent split was frozen for every member", async () => {
			// maxHousehold 5 > numOfPeople 4: a household of 5 was offered; 4 remain, which would otherwise pass acceptOffer and split by 4.
			const others = [1, 2, 3, 4].map(() => new Types.ObjectId());
			listingService.findListingById.mockResolvedValue({ _id: listingId, landlord: landlordId, numOfPeople: 4, criteria: { maxHousehold: 5 } });
			applicationModel.find.mockReturnValue({ exec: jest.fn().mockResolvedValue([stored(ApplicationStage.OFFERED, { owner: studentId, applicants: [studentId, ...others] })]) });
			applicationModel.findOneAndUpdate.mockReturnValue(exec(stored(ApplicationStage.WITHDRAWN)));
			usersRepository.getUserById.mockImplementation(async (id: string) => ({ deletedAt: id === studentId.toString() ? new Date() : null }));
			(service as any).converstaionModel = { updateOne: jest.fn().mockReturnValue({ exec: jest.fn() }) };
			queue();

			await service.releaseDeletedMember(studentId);

			expect(applicationModel.findOneAndUpdate).toHaveBeenCalledWith(
				{ _id: applicationId, stage: ApplicationStage.OFFERED },
				expect.objectContaining({ $set: expect.objectContaining({ stage: ApplicationStage.WITHDRAWN }) }),
				{ new: true }
			);
		});
	});

	it("refuses to accept an offer once the household is smaller than the home it was offered, before any money moves", async () => {
		listingService.findListingById.mockResolvedValue({ _id: listingId, landlord: landlordId, numOfPeople: 3 });
		applicationModel.findById.mockReturnValue({ lean: () => exec(stored(ApplicationStage.OFFERED, { offerExpiresAt: future, applicants: [studentId, new Types.ObjectId()] })) });

		const accepting = service.acceptOffer(applicationId.toString());
		await expect(accepting).rejects.toThrow(ConflictException);
		await expect(accepting).rejects.toThrow("Your household no longer matches the number of tenants this home was offered for.");
		expect(applicationModel.findOneAndUpdate).not.toHaveBeenCalled();
		expect(paymentModel.deleteMany).not.toHaveBeenCalled();
		expect((service as any).tenanciesService.createFromApplication).not.toHaveBeenCalled();
	});

	describe("offer queue rules", () => {
		const earlier = new Types.ObjectId();
		beforeEach(() => {
			applicationModel.findById.mockReturnValue(exec(stored(ApplicationStage.VIEWED)));
			applicationModel.findOneAndUpdate.mockReturnValue(exec(stored(ApplicationStage.OFFERED, { offeredAt: new Date() })));
		});

		it("refuses a household whose passports are not all complete", async () => {
			queue({ id: applicationId, qualified: false });
			await expect(service.offer(applicationId.toString())).rejects.toThrow("Only a qualified household");
			expect(applicationModel.findOneAndUpdate).not.toHaveBeenCalled();
		});

		it("lets the landlord offer to a qualified household that applied after another qualified one", async () => {
			queue({ id: new Types.ObjectId(), qualified: false }, { id: earlier, qualified: true }, { id: applicationId, qualified: true });
			await expect(service.offer(applicationId.toString())).resolves.toBeDefined();
			expect(applicationModel.findOneAndUpdate).toHaveBeenCalled();
		});

		it("skips an earlier household whose offer lapsed", async () => {
			queue({ id: earlier, qualified: true, offerExpiredAt: new Date(Date.now() - 1000) }, { id: applicationId, qualified: true });
			await expect(service.offer(applicationId.toString())).resolves.toBeDefined();
		});

		it("refuses to offer once another household has accepted (no double let)", async () => {
			queue({ id: applicationId, qualified: true });
			applicationModel.exists.mockResolvedValue({ _id: new Types.ObjectId() });
			await expect(service.offer(applicationId.toString())).rejects.toThrow(ConflictException);
			expect(applicationModel.exists.mock.calls[0][0].stage).toEqual({ $in: [ApplicationStage.ACCEPTED, ApplicationStage.SIGNED] });
			expect(applicationModel.findOneAndUpdate).not.toHaveBeenCalled();
		});

		it("refuses to offer to a household that already has a tenancy for these dates, before any write", async () => {
			queue({ id: applicationId, qualified: true });
			const assertNoCurrentTenancy = (service as any).tenanciesService.assertNoCurrentTenancy as jest.Mock;
			assertNoCurrentTenancy.mockRejectedValueOnce(new ConflictException("A member already has a tenancy for these dates."));
			await expect(service.offer(applicationId.toString())).rejects.toThrow(ConflictException);
			expect(assertNoCurrentTenancy).toHaveBeenCalledWith([studentId], listingId);
			expect(applicationModel.findOneAndUpdate).not.toHaveBeenCalled();
			expect(paymentModel.insertMany).not.toHaveBeenCalled();
		});

		it("declines the other open applications once an accepted offer lets the property", async () => {
			const other = new Types.ObjectId();
			applicationModel.findById.mockReturnValue({ lean: () => exec(stored(ApplicationStage.OFFERED, { offerExpiresAt: future })) });
			applicationModel.find.mockReturnValue({ lean: () => ({ exec: jest.fn().mockResolvedValue([{ _id: other }]) }) });
			applicationModel.findOneAndUpdate
				.mockReturnValueOnce(exec(stored(ApplicationStage.ACCEPTED)))
				.mockReturnValueOnce(exec(stored(ApplicationStage.REJECTED, { _id: other, rejectReason: "Property let" })));
			await service.acceptOffer(applicationId.toString());
			const rejected = applicationModel.findOneAndUpdate.mock.calls.find(([filter]) => filter._id === other.toString());
			expect(rejected?.[1].$set).toEqual({ stage: ApplicationStage.REJECTED, rejectReason: "Property let" });
			expect(sharesService.revokeForApplication).toHaveBeenCalledWith(other);
		});

		it("withdraws the household's other offers for the same dates once it accepts, and keeps next year's", async () => {
			const friend = new Types.ObjectId();
			const clashing = { _id: new Types.ObjectId(), listing: new Types.ObjectId(), applicants: [studentId, friend], stage: ApplicationStage.OFFERED };
			const nextYear = { _id: new Types.ObjectId(), listing: new Types.ObjectId(), applicants: [studentId], stage: ApplicationStage.OFFERED };
			applicationModel.findById.mockReturnValue({ lean: () => exec(stored(ApplicationStage.OFFERED, { offerExpiresAt: future })) });
			applicationModel.findOneAndUpdate.mockReturnValueOnce(exec(stored(ApplicationStage.ACCEPTED)));
			applicationModel.find
				.mockReturnValueOnce({ lean: () => ({ exec: jest.fn().mockResolvedValue([]) }) })
				.mockReturnValueOnce({ lean: () => ({ exec: jest.fn().mockResolvedValue([clashing, nextYear]) }) });
			const assertNoCurrentTenancy = (service as any).tenanciesService.assertNoCurrentTenancy as jest.Mock;
			assertNoCurrentTenancy.mockImplementation(async (_ids: unknown, listing: Types.ObjectId) => {
				if (listing === clashing.listing) throw new ConflictException("A student in this household already has a tenancy for these dates.");
			});
			const withdrawOffer = jest.spyOn(service as any, "withdrawOffer").mockResolvedValue(undefined);
			const reject = jest.spyOn(service, "reject");

			await service.acceptOffer(applicationId.toString());

			expect(applicationModel.find.mock.calls[1][0]).toEqual({ _id: { $ne: applicationId }, applicants: { $in: [studentId] }, stage: ApplicationStage.OFFERED });
			expect(withdrawOffer).toHaveBeenCalledTimes(1);
			expect(withdrawOffer).toHaveBeenCalledWith(clashing, false);
			// No landlord rejection: no reapply cooldown.
			expect(reject).not.toHaveBeenCalled();
			const housed = notifications.notifyMany.mock.calls.find(([inputs]) => inputs[0]?.dedupeKey === `offer-withdrawn-housed:${clashing._id}`);
			expect(housed?.[0].map((input: any) => input.user)).toEqual([friend]);
		});

		it("still accepts when withdrawing another offer fails", async () => {
			const tenancyId = new Types.ObjectId();
			applicationModel.findById.mockReturnValue({ lean: () => exec(stored(ApplicationStage.OFFERED, { offerExpiresAt: future })) });
			applicationModel.findOneAndUpdate.mockReturnValueOnce(exec(stored(ApplicationStage.ACCEPTED)));
			applicationModel.find
				.mockReturnValueOnce({ lean: () => ({ exec: jest.fn().mockResolvedValue([]) }) })
				.mockReturnValueOnce({ lean: () => ({ exec: jest.fn().mockResolvedValue([{ _id: new Types.ObjectId(), listing: new Types.ObjectId(), applicants: [studentId] }]) }) });
			(service as any).tenanciesService.createFromApplication.mockResolvedValue({ _id: tenancyId });
			((service as any).tenanciesService.assertNoCurrentTenancy as jest.Mock)
				.mockResolvedValueOnce(undefined)
				.mockRejectedValueOnce(new ConflictException("clash"));
			jest.spyOn(service as any, "withdrawOffer").mockRejectedValue(new Error("Stripe down"));

			await expect(service.acceptOffer(applicationId.toString())).resolves.toEqual({ tenancy: tenancyId.toString() });
		});

		it("refuses a second open offer on the same listing", async () => {
			queue({ id: earlier, qualified: true, stage: ApplicationStage.OFFERED, offerExpiresAt: future }, { id: applicationId, qualified: true });
			await expect(service.offer(applicationId.toString())).rejects.toThrow("already holds an open offer");
		});
	});

	it("sets a 30 day deadline and copies the holding deposit when an offer is made", async () => {
		queue({ id: applicationId, qualified: true });
		applicationModel.findById.mockReturnValue(exec(stored(ApplicationStage.VIEWED)));
		applicationModel.findOneAndUpdate.mockReturnValue(exec(stored(ApplicationStage.OFFERED, { offeredAt: new Date() })));

		await service.offer(applicationId.toString());

		const [filter, update] = applicationModel.findOneAndUpdate.mock.calls[0];
		expect(filter.stage).toBe(ApplicationStage.VIEWED);
		const { offeredAt, offerExpiresAt, holdingDeposit, stage } = update.$set;
		expect(stage).toBe(ApplicationStage.OFFERED);
		expect(holdingDeposit).toBe(150);
		expect(offerExpiresAt.getTime() - offeredAt.getTime()).toBe(30 * 24 * 60 * 60 * 1000);
		expect(notifications.notifyMany).toHaveBeenCalled();
		expect(sharesService.shareForApplication).toHaveBeenCalledWith({ ownerIds: [studentId], viewer: landlordId, listing: listingId, application: applicationId });
		// One holding-deposit payment per member, in pence. Seek's fee is on rent only.
		const [docs] = paymentModel.insertMany.mock.calls[0];
		expect(docs).toHaveLength(1);
		expect(docs[0]).toMatchObject({ kind: "HOLDING_DEPOSIT", amount: 15000, seekFee: 0, payout: 15000 });
	});

	it("refuses an offer once the listing's available-until date has passed, before any write", async () => {
		queue({ id: applicationId, qualified: true });
		listingService.findListingById.mockResolvedValue({
			_id: listingId, landlord: landlordId, propertyTitle: "Cotham Flat", holdingDeposit: 150, availableUntil: new Date(Date.now() - 1000)
		});
		applicationModel.findById.mockReturnValue(exec(stored(ApplicationStage.VIEWED)));

		await expect(service.offer(applicationId.toString())).rejects.toThrow("This listing's available-until date has passed. Edit the dates before making an offer.");
		expect(applicationModel.findOneAndUpdate).not.toHaveBeenCalled();
		expect(paymentModel.insertMany).not.toHaveBeenCalled();
	});

	it("caps an existing listing's holding deposit at one week of rent when offering", async () => {
		queue({ id: applicationId, qualified: true });
		listingService.findListingById.mockResolvedValue({
			_id: listingId, landlord: landlordId, propertyTitle: "Cotham Flat",
			monthlyRent: 520, holdingDeposit: 150, viewingSlots: [future]
		});
		applicationModel.findById.mockReturnValue(exec(stored(ApplicationStage.VIEWED)));
		applicationModel.findOneAndUpdate.mockReturnValue(exec(stored(ApplicationStage.OFFERED, { offeredAt: new Date() })));

		await service.offer(applicationId.toString());

		expect(applicationModel.findOneAndUpdate.mock.calls[0][1].$set.holdingDeposit).toBe(120);
		expect(paymentModel.insertMany.mock.calls[0][0][0]).toMatchObject({ amount: 12000, payout: 12000 });
	});

	it("caps the offer holding deposit at one person's weekly rent", async () => {
		queue({ id: applicationId, qualified: true });
		listingService.findListingById.mockResolvedValue({
			_id: listingId, landlord: landlordId, propertyTitle: "Cotham Flat",
			monthlyRent: 520, numOfPeople: 2, holdingDeposit: 150, viewingSlots: [future]
		});
		applicationModel.findById.mockReturnValue(exec(stored(ApplicationStage.VIEWED)));
		applicationModel.findOneAndUpdate.mockReturnValue(exec(stored(ApplicationStage.OFFERED, { offeredAt: new Date() })));

		await service.offer(applicationId.toString());

		expect(applicationModel.findOneAndUpdate.mock.calls[0][1].$set.holdingDeposit).toBe(60);
		expect(paymentModel.insertMany.mock.calls[0][0][0]).toMatchObject({ amount: 6000, payout: 6000 });
	});

	it("keeps the household's total holding deposit within one week's rent when more people join than the listing is for", async () => {
		queue({ id: applicationId, qualified: true });
		listingService.findListingById.mockResolvedValue({
			_id: listingId, landlord: landlordId, propertyTitle: "Cotham Flat",
			monthlyRent: 2000, numOfPeople: 4, holdingDeposit: 500, viewingSlots: [future]
		});
		const household = [studentId, ...Array.from({ length: 4 }, () => new Types.ObjectId())];
		applicationModel.findById.mockReturnValue(exec(stored(ApplicationStage.VIEWED, { applicants: household })));
		applicationModel.findOneAndUpdate.mockReturnValue(exec(stored(ApplicationStage.OFFERED, { offeredAt: new Date(), applicants: household })));

		await service.offer(applicationId.toString());

		const [filter, update] = applicationModel.findOneAndUpdate.mock.calls[0];
		expect(filter.applicants).toEqual({ $size: 5 });
		const [docs] = paymentModel.insertMany.mock.calls[0];
		expect(docs).toHaveLength(5);
		const total = docs.reduce((sum: number, doc: { amount: number }) => sum + doc.amount, 0);
		expect(total).toBeLessThanOrEqual(holdingDepositCapPence(200000));
		expect(update.$set.holdingDeposit * 100).toBe(docs[0].amount);
	});

	it("keeps one payable holding deposit per member when an offer is renewed", async () => {
		queue({ id: applicationId, qualified: true });
		applicationModel.findById.mockReturnValue(exec(stored(ApplicationStage.VIEWED)));
		applicationModel.findOneAndUpdate.mockReturnValue(exec(stored(ApplicationStage.OFFERED, { offeredAt: new Date() })));
		const withSession = { _id: new Types.ObjectId(), tenant: studentId, amount: 15000, status: "SCHEDULED", providerRef: "cs_test_old" };
		const duplicate = { _id: new Types.ObjectId(), tenant: studentId, amount: 15000, status: "SCHEDULED", providerRef: null };
		paymentModel.find.mockReturnValue({ lean: () => ({ exec: jest.fn().mockResolvedValue([duplicate, withSession]) }) });
		paymentModel.updateOne = jest.fn().mockResolvedValue({});

		await service.offer(applicationId.toString());

		expect(paymentModel.deleteMany).toHaveBeenCalledWith(expect.objectContaining({ _id: { $in: [duplicate._id] } }));
		expect(paymentModel.updateOne.mock.calls[0][0]._id).toBe(withSession._id);
		expect(paymentModel.updateOne.mock.calls[0][1].$set).not.toHaveProperty("providerRef");
		expect(paymentModel.insertMany).not.toHaveBeenCalled();
	});

	it("charges a new holding deposit when the old one is owed back from a lapsed offer", async () => {
		queue({ id: applicationId, qualified: true });
		applicationModel.findById.mockReturnValue(exec(stored(ApplicationStage.VIEWED)));
		applicationModel.findOneAndUpdate.mockReturnValue(exec(stored(ApplicationStage.OFFERED, { offeredAt: new Date() })));
		const owedBack = { _id: new Types.ObjectId(), tenant: studentId, amount: 15000, status: "PAID", providerRef: "cs_test_first", refundDue: true };
		paymentModel.find.mockReturnValue({ lean: () => ({ exec: jest.fn().mockResolvedValue([owedBack]) }) });
		paymentModel.updateOne = jest.fn().mockResolvedValue({});

		await service.offer(applicationId.toString());

		// The refund-due row stays for the landlord to refund; it isn't touched or counted as paid.
		expect(paymentModel.updateOne).not.toHaveBeenCalled();
		expect(paymentModel.deleteMany).not.toHaveBeenCalledWith(expect.objectContaining({ _id: { $in: [owedBack._id] } }));
		const [docs] = paymentModel.insertMany.mock.calls[0];
		expect(docs).toHaveLength(1);
		expect(docs[0]).toMatchObject({ tenant: studentId, kind: "HOLDING_DEPOSIT", amount: 15000, status: "SCHEDULED" });
	});

	it("charges a new holding deposit on a renewed offer when the old one's refund failed", async () => {
		queue({ id: applicationId, qualified: true });
		applicationModel.findById.mockReturnValue(exec(stored(ApplicationStage.VIEWED)));
		applicationModel.findOneAndUpdate.mockReturnValue(exec(stored(ApplicationStage.OFFERED, { offeredAt: new Date() })));
		// markRefundFailed: refundDue cleared, the landlord refunds it by hand, so it no longer counts as paid for this offer.
		const failed = { _id: new Types.ObjectId(), tenant: studentId, amount: 15000, status: "PAID", providerRef: "cs_test_first", refundDue: false, autoRefund: true, refundFailed: true };
		paymentModel.find.mockReturnValue({ lean: () => ({ exec: jest.fn().mockResolvedValue([failed]) }) });
		paymentModel.updateOne = jest.fn().mockResolvedValue({});

		await service.offer(applicationId.toString());

		expect(paymentModel.updateOne).not.toHaveBeenCalled();
		const [docs] = paymentModel.insertMany.mock.calls[0];
		expect(docs).toHaveLength(1);
		expect(docs[0]).toMatchObject({ tenant: studentId, kind: "HOLDING_DEPOSIT", amount: 15000, status: "SCHEDULED" });
	});

	it("on renewal closes the open session of a dropped or repriced deposit, and keeps one Stripe already took", async () => {
		const previousKey = process.env.STRIPE_SECRET_KEY;
		process.env.STRIPE_SECRET_KEY = "sk_test_x";
		const expire = jest.spyOn(StripeClient.prototype, "expireCheckoutSession").mockImplementation(async (id: string) => {
			if (id === "cs_test_paid") throw new StripeApiError("not open", 400);
			return {} as never;
		});
		const retrieve = jest.spyOn(StripeClient.prototype, "retrieveCheckoutSession").mockResolvedValue({ status: "complete", payment_status: "paid" } as never);
		try {
			queue({ id: applicationId, qualified: true });
			applicationModel.findById.mockReturnValue(exec(stored(ApplicationStage.VIEWED)));
			applicationModel.findOneAndUpdate.mockReturnValue(exec(stored(ApplicationStage.OFFERED, { offeredAt: new Date() })));
			// The member's old session was for a different amount and was paid; a co-applicant who left had one open.
			const repriced = { _id: new Types.ObjectId(), tenant: studentId, amount: 10000, status: "SCHEDULED", providerRef: "cs_test_paid" };
			const leaver = { _id: new Types.ObjectId(), tenant: new Types.ObjectId(), amount: 15000, status: "SCHEDULED", providerRef: "cs_test_leaver" };
			paymentModel.find.mockReturnValue({ lean: () => ({ exec: jest.fn().mockResolvedValue([repriced, leaver]) }) });
			paymentModel.updateOne = jest.fn().mockResolvedValue({});

			await service.offer(applicationId.toString());

			expect(expire.mock.calls.map(call => call[0]).sort()).toEqual(["cs_test_leaver", "cs_test_paid"]);
			expect(paymentModel.deleteMany).toHaveBeenCalledWith(expect.objectContaining({ _id: { $in: [leaver._id] } }));
			expect(paymentModel.updateOne).not.toHaveBeenCalled();
			expect(paymentModel.insertMany).not.toHaveBeenCalled();
		} finally {
			expire.mockRestore();
			retrieve.mockRestore();
			if (previousKey === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = previousKey;
		}
	});

	it("puts a lapsed offer back in the queue and tells the household", async () => {
		const lapsed = stored(ApplicationStage.OFFERED, { offerExpiresAt: new Date(Date.now() - 1000), viewingAt: future });
		applicationModel.find = jest.fn()
			.mockReturnValueOnce({ exec: jest.fn().mockResolvedValue([lapsed]) })
			.mockReturnValue({
				populate: jest.fn().mockReturnThis(),
				sort: jest.fn().mockReturnThis(),
				lean: jest.fn().mockReturnThis(),
				exec: jest.fn().mockResolvedValue([]),
			});
		applicationModel.findOneAndUpdate.mockReturnValue(exec(lapsed));

		await expect(service.expireOffers()).resolves.toBe(1);

		const [, update] = applicationModel.findOneAndUpdate.mock.calls[0];
		expect(update.$set).toMatchObject({ stage: ApplicationStage.VIEWED, offerExpiresAt: null, offerExpiredAt: lapsed.offerExpiresAt, lapseCleanupPending: true });
		expect(applicationModel.updateOne).toHaveBeenCalledWith({ _id: applicationId, lapseCleanupPending: true }, { $set: { lapseCleanupPending: false } });
		expect(paymentModel.deleteMany).toHaveBeenCalledWith(expect.objectContaining({ kind: "HOLDING_DEPOSIT", status: { $ne: "PAID" } }));
		// Back in the queue: the Passport shares stay live until their own expiry, so the student can renew them.
		expect(sharesService.revokeForApplication).not.toHaveBeenCalled();
		expect(notifications.notifyMany.mock.calls[0][0][0].kind).toBe("OFFER_EXPIRED");
		// Nobody else is waiting: the landlord still hears the offer lapsed, once.
		expect(notifications.notify).toHaveBeenCalledTimes(1);
		expect(notifications.notify.mock.calls[0][0]).toMatchObject({
			user: landlordId,
			kind: "OFFER_EXPIRED",
			title: expect.stringMatching(/^Your offer for .+ expired$/),
			// The mocked claim returns the row unchanged, so the lapse key itself is not checked here.
			dedupeKey: expect.stringMatching(new RegExp(`^offer-expired-landlord:${applicationId.toString()}:`))
		});
	});

	it("flags a paid holding deposit for refund and tells the landlord when an offer lapses", async () => {
		const lapsed = stored(ApplicationStage.OFFERED, { offerExpiresAt: new Date(Date.now() - 1000) });
		applicationModel.find = jest.fn()
			.mockReturnValueOnce({ exec: jest.fn().mockResolvedValue([lapsed]) })
			.mockReturnValue({
				populate: jest.fn().mockReturnThis(),
				sort: jest.fn().mockReturnThis(),
				lean: jest.fn().mockReturnThis(),
				exec: jest.fn().mockResolvedValue([]),
			});
		applicationModel.findOneAndUpdate.mockReturnValue(exec(lapsed));
		paymentModel.updateMany.mockResolvedValue({ matchedCount: 1 });
		paymentModel.find.mockReturnValue({ lean: () => ({ exec: jest.fn().mockResolvedValue([{
			_id: new Types.ObjectId(), amount: 15000, status: "PAID", provider: "simulated",
			providerRef: "sim_paid", refundedAt: null, refundedAmount: 0
		}]) }) });

		await service.expireOffers();

		expect(paymentModel.updateMany).toHaveBeenCalledWith(
			{ application: applicationId, kind: "HOLDING_DEPOSIT", refundDue: { $ne: true }, autoRefund: { $ne: true }, refundedAt: null },
			{ $set: { refundDue: true, autoRefund: true } },
		);
		const [refund] = notifications.notify.mock.calls[0];
		expect(refund.user).toBe(landlordId);
		expect(refund.body).toContain("automatic refund");
		// The refund message already told the landlord: no second "offer expired".
		expect(notifications.notify).toHaveBeenCalledTimes(1);
	});

	it("claims a lapsed offer first, and a later sweep finishes the clean-up and flags the refund when closing a Checkout session timed out", async () => {
		const previousKey = process.env.STRIPE_SECRET_KEY;
		process.env.STRIPE_SECRET_KEY = "sk_test_x";
		const expire = jest.spyOn(StripeClient.prototype, "expireCheckoutSession")
			.mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"))
			.mockResolvedValue({} as never);
		try {
			queue({ id: applicationId, qualified: true });
			const expiresAt = new Date(Date.now() - 1000);
			const lapsed = stored(ApplicationStage.OFFERED, { offerExpiresAt: expiresAt });
			const claimed = stored(ApplicationStage.SENT, { offerExpiresAt: null, offerExpiredAt: expiresAt, lapseCleanupPending: true });
			applicationModel.find = jest.fn()
				.mockReturnValueOnce({ exec: jest.fn().mockResolvedValue([lapsed]) })
				.mockReturnValueOnce({ exec: jest.fn().mockResolvedValue([claimed]) });
			applicationModel.findOneAndUpdate.mockReturnValue(exec(claimed));
			paymentModel.find.mockReturnValue({ lean: () => ({ exec: jest.fn().mockResolvedValue([{ _id: new Types.ObjectId(), providerRef: "cs_test_open" }]) }) });
			paymentModel.updateMany.mockResolvedValue({ matchedCount: 1 });

			await expect(service.expireOffers()).rejects.toThrow("timed out");

			// Claimed (so a landlord can no longer accept or renew it) but the marker stays for the retry.
			expect(applicationModel.findOneAndUpdate.mock.calls[0][1].$set.lapseCleanupPending).toBe(true);
			expect(paymentModel.updateMany).not.toHaveBeenCalled();
			expect(applicationModel.updateOne).not.toHaveBeenCalled();

			await expect(service.expireOffers()).resolves.toBe(0);

			expect(applicationModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
			expect(paymentModel.updateMany).toHaveBeenCalledWith(
				{ application: applicationId, kind: "HOLDING_DEPOSIT", refundDue: { $ne: true }, autoRefund: { $ne: true }, refundedAt: null },
				{ $set: { refundDue: true, autoRefund: true } }
			);
			expect(applicationModel.updateOne).toHaveBeenCalledWith({ _id: applicationId, lapseCleanupPending: true }, { $set: { lapseCleanupPending: false } });
		} finally {
			expire.mockRestore();
			if (previousKey === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = previousKey;
		}
	});

	it("finishes a pending lapse clean-up without telling a household the landlord has since declined it is back in the queue", async () => {
		queue({ id: applicationId, qualified: true });
		const rejected = stored(ApplicationStage.REJECTED, { offerExpiresAt: null, offerExpiredAt: new Date(Date.now() - 1000), lapseCleanupPending: true });
		applicationModel.find = jest.fn().mockReturnValueOnce({ exec: jest.fn().mockResolvedValue([rejected]) });
		paymentModel.updateMany.mockResolvedValue({ matchedCount: 1 });
		applicationModel.exists.mockImplementation((filter: { stage?: unknown }) => Promise.resolve(filter.stage ? { _id: applicationId } : null));

		await expect(service.expireOffers()).resolves.toBe(0);

		// Money and shares still cleaned up (idempotent: the application is closed now), marker cleared, no student notification.
		expect(applicationModel.exists).toHaveBeenCalledWith({ _id: applicationId, stage: { $in: CLOSED_STAGES } });
		expect(sharesService.revokeForApplication).toHaveBeenCalledWith(applicationId);
		expect(paymentModel.updateMany).toHaveBeenCalledWith(
			{ application: applicationId, kind: "HOLDING_DEPOSIT", refundDue: { $ne: true }, autoRefund: { $ne: true }, refundedAt: null },
			{ $set: { refundDue: true, autoRefund: true } }
		);
		expect(applicationModel.updateOne).toHaveBeenCalledWith({ _id: applicationId, lapseCleanupPending: true }, { $set: { lapseCleanupPending: false } });
		expect(notifications.notifyMany).not.toHaveBeenCalled();
	});

	it("leaves an offer the landlord accepted or renewed mid-sweep untouched", async () => {
		const lapsed = stored(ApplicationStage.OFFERED, { offerExpiresAt: new Date(Date.now() - 1000) });
		applicationModel.find = jest.fn().mockReturnValueOnce({ exec: jest.fn().mockResolvedValue([lapsed]) });
		// The conditional claim matches nothing: acceptOffer() or offer() moved the application first.
		applicationModel.findOneAndUpdate.mockReturnValue(exec(null));

		await expect(service.expireOffers()).resolves.toBe(0);

		expect(paymentModel.updateMany).not.toHaveBeenCalled();
		expect(paymentModel.deleteMany).not.toHaveBeenCalled();
		expect(sharesService.revokeForApplication).not.toHaveBeenCalled();
		expect(notifications.notify).not.toHaveBeenCalled();
		expect(notifications.notifyMany).not.toHaveBeenCalled();
	});

	describe("dropOrphanHoldingDeposits", () => {
		const row = { _id: new Types.ObjectId(), application: applicationId, providerRef: "cs_test_orphan" };
		let previousKey: string | undefined;

		/** One past-due unpaid holding row; `stillOffered` decides whether its application is still OFFERED. */
		function orphan(stillOffered = false) {
			paymentModel.find.mockReturnValue({
				sort: () => ({ limit: () => ({ lean: () => ({ exec: jest.fn().mockResolvedValue([row]) }) }) }),
				lean: () => ({ exec: jest.fn().mockResolvedValue([row]) }),
			});
			applicationModel.find = jest.fn().mockReturnValue({ lean: () => ({ exec: jest.fn().mockResolvedValue(stillOffered ? [] : [{ _id: applicationId }]) }) });
			paymentModel.deleteMany.mockImplementation(async (filter: any) => ({ deletedCount: filter._id.$nin.length ? 0 : 1 }));
		}

		beforeEach(() => {
			previousKey = process.env.STRIPE_SECRET_KEY;
			process.env.STRIPE_SECRET_KEY = "sk_test_x";
			jest.spyOn(StripeClient.prototype, "expireCheckoutSession").mockRejectedValue(new StripeApiError("not open", 400));
		});

		afterEach(() => {
			jest.restoreAllMocks();
			if (previousKey === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = previousKey;
		});

		it("drops a past-due unpaid holding row of an accepted application whose session expired unpaid", async () => {
			orphan();
			jest.spyOn(StripeClient.prototype, "retrieveCheckoutSession").mockResolvedValue({ status: "expired", payment_status: "unpaid" } as never);

			await expect(service.dropOrphanHoldingDeposits()).resolves.toBe(1);

			const [filter] = paymentModel.find.mock.calls[0];
			expect(filter).toMatchObject({ kind: "HOLDING_DEPOSIT", status: { $nin: ["PAID", "CANCELLED"] }, dueDate: { $lt: expect.any(Date) } });
			expect(applicationModel.find.mock.calls[0][0]).toMatchObject({ stage: { $ne: ApplicationStage.OFFERED } });
			expect(paymentModel.deleteMany).toHaveBeenCalledWith(expect.objectContaining({ application: applicationId, _id: { $nin: [] } }));
		});

		it("only deletes rows already past due, so a fresh re-offer's holding row survives", async () => {
			orphan();
			jest.spyOn(StripeClient.prototype, "retrieveCheckoutSession").mockResolvedValue({ status: "expired", payment_status: "unpaid" } as never);
			const now = new Date("2026-01-01T00:00:00Z");

			await service.dropOrphanHoldingDeposits(now);

			expect(paymentModel.deleteMany).toHaveBeenCalledWith(expect.objectContaining({ dueDate: { $lt: now } }));
		});

		it("keeps the row when Stripe says the session was paid", async () => {
			orphan();
			jest.spyOn(StripeClient.prototype, "retrieveCheckoutSession").mockResolvedValue({ status: "complete", payment_status: "paid" } as never);

			await expect(service.dropOrphanHoldingDeposits()).resolves.toBe(0);

			expect(paymentModel.deleteMany).toHaveBeenCalledWith(expect.objectContaining({ _id: { $nin: [row._id] } }));
		});

		it("keeps the row when the session can't be retrieved", async () => {
			orphan();
			jest.spyOn(StripeClient.prototype, "retrieveCheckoutSession").mockRejectedValue(new StripeApiError("No such checkout session", 404));

			await expect(service.dropOrphanHoldingDeposits()).resolves.toBe(0);

			expect(paymentModel.deleteMany).toHaveBeenCalledWith(expect.objectContaining({ _id: { $nin: [row._id] } }));
		});

		it("leaves rows of an application that is still OFFERED untouched", async () => {
			orphan(true);
			const retrieve = jest.spyOn(StripeClient.prototype, "retrieveCheckoutSession");

			await expect(service.dropOrphanHoldingDeposits()).resolves.toBe(0);

			expect(retrieve).not.toHaveBeenCalled();
			expect(paymentModel.deleteMany).not.toHaveBeenCalled();
		});

		/** One not-yet-due unpaid holding row of a non-OFFERED application; `let` decides whether a tenancy exists for it. */
		function notYetDue(isLet: boolean) {
			const empty = { sort: () => ({ limit: () => ({ lean: () => ({ exec: jest.fn().mockResolvedValue([]) }) }) }) };
			const found = { sort: () => ({ limit: () => ({ lean: () => ({ exec: jest.fn().mockResolvedValue([row]) }) }) }) };
			paymentModel.find.mockReset()
				.mockReturnValueOnce(empty)
				.mockReturnValueOnce(found)
				.mockReturnValue({ lean: () => ({ exec: jest.fn().mockResolvedValue([row]) }) });
			applicationModel.find = jest.fn().mockReturnValue({ lean: () => ({ exec: jest.fn().mockResolvedValue([{ _id: applicationId }]) }) });
			tenancyModel.distinct.mockClear().mockReturnValueOnce({ exec: jest.fn().mockResolvedValue(isLet ? [applicationId] : []) });
			paymentModel.deleteMany.mockImplementation(async (filter: any) => ({ deletedCount: filter._id.$nin.length ? 0 : 1 }));
		}

		it("drops a not-yet-due unpaid holding row once the application has a tenancy", async () => {
			notYetDue(true);
			jest.spyOn(StripeClient.prototype, "retrieveCheckoutSession").mockResolvedValue({ status: "expired", payment_status: "unpaid" } as never);

			await expect(service.dropOrphanHoldingDeposits()).resolves.toBe(1);

			expect(paymentModel.find.mock.calls[1][0]).toMatchObject({ kind: "HOLDING_DEPOSIT", dueDate: { $not: { $lt: expect.any(Date) } } });
			expect(tenancyModel.distinct).toHaveBeenCalledWith("application", { application: { $in: [applicationId] } });
			const [filter] = paymentModel.deleteMany.mock.calls[0];
			expect(filter).toMatchObject({ application: applicationId, _id: { $nin: [] } });
			expect(filter).not.toHaveProperty("dueDate");
		});

		it("leaves a not-yet-due row alone while the application has no tenancy (accept may still roll back to OFFERED)", async () => {
			notYetDue(false);
			const retrieve = jest.spyOn(StripeClient.prototype, "retrieveCheckoutSession");

			await expect(service.dropOrphanHoldingDeposits()).resolves.toBe(0);

			expect(retrieve).not.toHaveBeenCalled();
			expect(paymentModel.deleteMany).not.toHaveBeenCalled();
		});
	});

	it("refuses to renew or accept while the last offer's lapse clean-up is pending", async () => {
		applicationModel.findById.mockReturnValue(exec(stored(ApplicationStage.VIEWED, { lapseCleanupPending: true })));
		await expect(service.offer(applicationId.toString())).rejects.toThrow(ConflictException);
		expect(applicationModel.findOneAndUpdate).not.toHaveBeenCalled();
	});

	it("does not offer twice while the first offer is still open", async () => {
		applicationModel.findById.mockReturnValue(
			exec(stored(ApplicationStage.OFFERED, { offerExpiresAt: future })),
		);
		await expect(service.offer(applicationId.toString())).rejects.toThrow(BadRequestException);
	});

	it("only lets a household accept an offer that has not expired", async () => {
		applicationModel.findOneAndUpdate.mockReturnValue(exec(null));
		applicationModel.findById.mockReturnValue({ lean: () => exec(stored(ApplicationStage.OFFERED)) });
		await expect(service.acceptOffer(applicationId.toString())).rejects.toThrow("may have expired");
		const [filter] = applicationModel.findOneAndUpdate.mock.calls[0];
		expect(filter.stage).toBe(ApplicationStage.OFFERED);
		expect(filter.offerExpiresAt.$gt).toBeInstanceOf(Date);
	});

	it("refuses to accept, before any write, when the listing cannot be loaded", async () => {
		applicationModel.findById.mockReturnValue({ lean: () => exec(stored(ApplicationStage.OFFERED, { offerExpiresAt: future })) });
		listingService.findListingById.mockRejectedValueOnce(new NotFoundException("Listing not found"));
		await expect(service.acceptOffer(applicationId.toString())).rejects.toThrow(NotFoundException);
		expect(applicationModel.findOneAndUpdate).not.toHaveBeenCalled();
		expect((service as any).tenanciesService.createFromApplication).not.toHaveBeenCalled();
	});

	it("guards the household size in the accept write and reports a shrink that raced it as a 409", async () => {
		const offered = stored(ApplicationStage.OFFERED, { offerExpiresAt: future, applicants: [new Types.ObjectId(), new Types.ObjectId()] });
		listingService.findListingById.mockResolvedValue({ _id: listingId, landlord: landlordId, numOfPeople: 2 });
		applicationModel.findById
			.mockReturnValueOnce({ lean: () => exec(offered) })
			.mockReturnValueOnce({ lean: () => exec({ ...offered, applicants: [offered.applicants[0]] }) });
		applicationModel.findOneAndUpdate.mockReturnValue(exec(null));
		await expect(service.acceptOffer(applicationId.toString())).rejects.toThrow("no longer matches the number of tenants");
		expect(applicationModel.findOneAndUpdate.mock.calls[0][0].$expr).toEqual({ $gte: [{ $size: "$applicants" }, 2] });
	});

	it("refuses to accept an offer once another household has accepted the property (no double let)", async () => {
		applicationModel.findById.mockReturnValue({ lean: () => exec(stored(ApplicationStage.OFFERED, { offerExpiresAt: future })) });
		applicationModel.exists.mockResolvedValue({ _id: new Types.ObjectId() });
		const accepting = service.acceptOffer(applicationId.toString());
		await expect(accepting).rejects.toThrow(ConflictException);
		await expect(accepting).rejects.toThrow("Another household has already accepted this property");
		expect(applicationModel.findOneAndUpdate).not.toHaveBeenCalled();
	});

	it("rolls back an acceptance that raced another household's on the same listing", async () => {
		applicationModel.findById.mockReturnValue({ lean: () => exec(stored(ApplicationStage.OFFERED, { offerExpiresAt: future })) });
		applicationModel.exists.mockResolvedValueOnce(null).mockResolvedValueOnce({ _id: new Types.ObjectId() });
		applicationModel.findOneAndUpdate.mockReturnValue(exec(stored(ApplicationStage.ACCEPTED)));
		const updateOne = jest.fn().mockResolvedValue({});
		(applicationModel as unknown as { updateOne: jest.Mock }).updateOne = updateOne;
		await expect(service.acceptOffer(applicationId.toString())).rejects.toThrow(ConflictException);
		expect(updateOne).toHaveBeenCalledWith(
			{ _id: applicationId, stage: ApplicationStage.ACCEPTED },
			{ $set: { stage: ApplicationStage.OFFERED } },
		);
		expect(paymentModel.deleteMany).not.toHaveBeenCalled();
	});

	it("reopens the offer when a member's other tenancy lands while the accept waits on Stripe", async () => {
		applicationModel.findById.mockReturnValue({ lean: () => exec(stored(ApplicationStage.OFFERED, { offerExpiresAt: future })) });
		applicationModel.findOneAndUpdate.mockReturnValue(exec(stored(ApplicationStage.ACCEPTED)));
		const updateOne = jest.fn().mockResolvedValue({});
		(applicationModel as unknown as { updateOne: jest.Mock }).updateOne = updateOne;
		(service as any).tenanciesService.createFromApplication.mockRejectedValue(new ConflictException("already has a tenancy"));
		await expect(service.acceptOffer(applicationId.toString())).rejects.toThrow(ConflictException);
		expect(updateOne).toHaveBeenCalledWith(
			{ _id: applicationId, stage: ApplicationStage.ACCEPTED },
			{ $set: { stage: ApplicationStage.OFFERED } },
		);
	});

	it("keeps the unpaid holding deposits payable when the accept is reopened by a 409", async () => {
		applicationModel.findById.mockReturnValue({ lean: () => exec(stored(ApplicationStage.OFFERED, { offerExpiresAt: future })) });
		applicationModel.findOneAndUpdate.mockReturnValue(exec(stored(ApplicationStage.ACCEPTED)));
		(applicationModel as unknown as { updateOne: jest.Mock }).updateOne = jest.fn().mockResolvedValue({});
		(service as any).tenanciesService.createFromApplication.mockRejectedValue(new ConflictException("already has a tenancy"));
		await expect(service.acceptOffer(applicationId.toString())).rejects.toThrow(ConflictException);
		expect(paymentModel.deleteMany).not.toHaveBeenCalled();
	});

	it.each([
		["deleted", { deletedAt: new Date() }],
		["suspended", { suspendedAt: new Date() }],
		["missing", null],
	])("refuses to accept an offer from a %s landlord, before any write", async (_label, landlord) => {
		applicationModel.findById.mockReturnValue({ lean: () => exec(stored(ApplicationStage.OFFERED, { offerExpiresAt: future })) });
		usersRepository.getUserById.mockResolvedValue(landlord && { _id: landlordId, ...landlord });
		await expect(service.acceptOffer(applicationId.toString())).rejects.toThrow("no longer active on Seek");
		expect(usersRepository.getUserById).toHaveBeenCalledWith(landlordId.toString());
		expect(applicationModel.findOneAndUpdate).not.toHaveBeenCalled();
		expect((service as any).tenanciesService.createFromApplication).not.toHaveBeenCalled();
	});

	it.each([
		["suspended", { suspendedAt: new Date() }],
		["deleted", { deletedAt: new Date() }],
	])("refuses an offer and its acceptance when a household member is %s, before any write", async (_label, member) => {
		usersRepository.getUserById.mockImplementation(async (id: string) => (id === studentId.toString() ? { _id: studentId, ...member } : { _id: landlordId }));
		jest.spyOn(service as any, "assertCanOffer").mockResolvedValue(undefined);
		applicationModel.findById.mockReturnValueOnce(exec(stored(ApplicationStage.VIEWED)));
		await expect(service.offer(applicationId.toString())).rejects.toThrow("A member of this household can no longer use Seek.");
		applicationModel.findById.mockReturnValueOnce({ lean: () => exec(stored(ApplicationStage.OFFERED, { offerExpiresAt: future })) });
		await expect(service.acceptOffer(applicationId.toString())).rejects.toThrow(ConflictException);
		expect(applicationModel.findOneAndUpdate).not.toHaveBeenCalled();
		expect((service as any).tenanciesService.createFromApplication).not.toHaveBeenCalled();
	});

	it("tells the landlord once when a household accepts the offer", async () => {
		const tenancyId = new Types.ObjectId();
		applicationModel.findById.mockReturnValue({ lean: () => exec(stored(ApplicationStage.OFFERED, { offerExpiresAt: future })) });
		applicationModel.findOneAndUpdate.mockReturnValue(exec(stored(ApplicationStage.ACCEPTED)));
		(service as any).tenanciesService.createFromApplication.mockResolvedValue({ _id: tenancyId });

		await expect(service.acceptOffer(applicationId.toString())).resolves.toEqual({ tenancy: tenancyId.toString() });

		expect(notifications.notify).toHaveBeenCalledTimes(1);
		expect(notifications.notify.mock.calls[0][0]).toMatchObject({
			user: landlordId,
			kind: "OFFER_ACCEPTED",
			title: "Your offer for Cotham Flat was accepted",
			target: expect.objectContaining({ kind: "TENANCY", id: tenancyId.toString() }),
			dedupeKey: `offer-accepted:${applicationId}`,
		});
	});

	it("stores the reason and tells the household when an application is declined", async () => {
		applicationModel.findOneAndUpdate.mockReturnValue(
			exec(stored(ApplicationStage.REJECTED, { rejectReason: "Room filled" })),
		);
		await service.reject(applicationId.toString(), "  Room filled ", true);
		const [, update] = applicationModel.findOneAndUpdate.mock.calls[0];
		expect(update.$set).toEqual({ stage: ApplicationStage.REJECTED, rejectReason: "Room filled", rejectedAt: expect.any(Date) });
		expect(notifications.notifyMany.mock.calls[0][0][0].body).toContain("Room filled");
	});

	it("ends the landlord's document access when an application is declined", async () => {
		applicationModel.findOneAndUpdate.mockReturnValue(exec(stored(ApplicationStage.REJECTED)));
		await service.reject(applicationId.toString());
		expect(sharesService.revokeForApplication).toHaveBeenCalledWith(applicationId);
	});

	it("on decline drops unpaid holding deposits, flags paid ones for refund and tells the landlord", async () => {
		applicationModel.findOneAndUpdate.mockReturnValue(
			exec(stored(ApplicationStage.REJECTED, { listing: { _id: listingId, propertyTitle: "Cotham Flat" } })),
		);
		paymentModel.updateMany.mockResolvedValue({ matchedCount: 1 });
		paymentModel.find.mockReturnValue({ lean: () => ({ exec: jest.fn().mockResolvedValue([{
			_id: new Types.ObjectId(), amount: 15000, status: "PAID", provider: "simulated",
			providerRef: "sim_paid", refundedAt: null, refundedAmount: 0
		}]) }) });
		await service.reject(applicationId.toString());
		expect(paymentModel.deleteMany).toHaveBeenCalledWith(expect.objectContaining({ application: applicationId, status: { $ne: "PAID" } }));
		expect(paymentModel.updateMany).toHaveBeenCalledWith(
			{ application: applicationId, kind: "HOLDING_DEPOSIT", refundDue: { $ne: true }, autoRefund: { $ne: true }, refundedAt: null },
			{ $set: { refundDue: true, autoRefund: true } },
		);
		const [refund] = notifications.notify.mock.calls[0];
		expect(refund.user).toBe(landlordId);
		expect(refund.body).toContain("automatic refund");
		expect(refund.link).not.toContain("/student");
	});

	it("on decline flags for refund a deposit Stripe took just before the decline (webhook not in yet)", async () => {
		const previousKey = process.env.STRIPE_SECRET_KEY;
		process.env.STRIPE_SECRET_KEY = "sk_test_x";
		const expire = jest.spyOn(StripeClient.prototype, "expireCheckoutSession").mockRejectedValue(new StripeApiError("not open", 400));
		const retrieve = jest.spyOn(StripeClient.prototype, "retrieveCheckoutSession").mockResolvedValue({ status: "complete", payment_status: "paid" } as never);
		try {
			const paying = { _id: new Types.ObjectId(), providerRef: "cs_test_paid" };
			paymentModel.find.mockReturnValue({ lean: () => ({ exec: jest.fn().mockResolvedValue([paying]) }) });
			applicationModel.findOneAndUpdate.mockReturnValue(exec(stored(ApplicationStage.REJECTED)));
			paymentModel.updateMany.mockResolvedValue({ matchedCount: 1 });

			await service.reject(applicationId.toString());

			expect(paymentModel.deleteMany).toHaveBeenCalledWith(expect.objectContaining({ _id: { $nin: [paying._id] } }));
			const [filter, update] = paymentModel.updateMany.mock.calls[0];
			expect(filter).not.toHaveProperty("status");
			expect(filter.refundedAt).toBeNull();
			expect(update).toEqual({ $set: { refundDue: true, autoRefund: true } });
			expect(notifications.notify).not.toHaveBeenCalled();
		} finally {
			expire.mockRestore();
			retrieve.mockRestore();
			if (previousKey === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = previousKey;
		}
	});

	it("cancels an unpaid holding deposit's PaymentIntent (POST /pay) and keeps the row only if Stripe is already taking the money", async () => {
		const previousKey = process.env.STRIPE_SECRET_KEY;
		process.env.STRIPE_SECRET_KEY = "sk_test_x";
		const open = { _id: new Types.ObjectId(), providerRef: "pi_test_open" };
		const processing = { _id: new Types.ObjectId(), providerRef: "pi_test_processing" };
		const cancel = jest.spyOn(StripeClient.prototype, "cancelPaymentIntent").mockImplementation(async (id: string) => {
			if (id === processing.providerRef) throw new StripeApiError("cannot cancel", 400);
			return {} as never;
		});
		const retrieve = jest.spyOn(StripeClient.prototype, "retrievePaymentIntent").mockResolvedValue({ status: "processing" } as never);
		try {
			paymentModel.find.mockReturnValue({ lean: () => ({ exec: jest.fn().mockResolvedValue([open, processing]) }) });
			applicationModel.findOneAndUpdate.mockReturnValue(exec(stored(ApplicationStage.REJECTED)));
			paymentModel.updateMany.mockResolvedValue({ matchedCount: 1 });

			await service.reject(applicationId.toString());

			expect(paymentModel.find.mock.calls[0][0].providerRef.test("pi_test_open")).toBe(true);
			expect(cancel.mock.calls.map(([id]) => id)).toEqual([open.providerRef, processing.providerRef]);
			expect(paymentModel.deleteMany).toHaveBeenCalledWith(expect.objectContaining({ _id: { $nin: [processing._id] } }));
		} finally {
			cancel.mockRestore();
			retrieve.mockRestore();
			if (previousKey === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = previousKey;
		}
	});

	it("backs out a viewing booking that raced another household past the slot's capacity", async () => {
		const student = { _id: studentId, name: "Student" } as User;
		applicationModel.findById.mockReturnValue(exec(stored(ApplicationStage.SENT)));
		applicationModel.countDocuments.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
		await expect(service.scheduleViewing(applicationId.toString(), future.toISOString(), student)).rejects.toThrow("already booked");
		expect((applicationModel as unknown as { updateOne: jest.Mock }).updateOne).toHaveBeenCalledWith(
			{ _id: applicationId, viewingAt: future },
			{ $set: { viewingAt: null, stage: ApplicationStage.SENT } },
		);
		expect(notifications.notifyMany).not.toHaveBeenCalled();
	});

	it("sends the landlord a landlord link when a student books a viewing", async () => {
		const student = { _id: studentId, name: "Student" } as User;
		applicationModel.findById.mockReturnValue(exec(stored(ApplicationStage.SENT)));
		await service.scheduleViewing(applicationId.toString(), future.toISOString(), student);
		const [inputs] = notifications.notifyMany.mock.calls[0];
		const toLandlord = inputs.find((input: any) => input.user === landlordId);
		expect(toLandlord.link).not.toContain("/student");
		expect(toLandlord.target.listing).toBe(listingId.toString());
		// Moving back to a time booked before must notify again, so no dedupe on this user action.
		expect(toLandlord.dedupeKey).toBeUndefined();
	});

	it("refuses a viewing time the landlord did not offer, but lets the landlord move it", async () => {
		const student = { _id: studentId, name: "Student" } as User;
		const landlord = { _id: landlordId, name: "Landlord" } as User;
		applicationModel.findById.mockImplementation(() => exec(stored(ApplicationStage.SENT)));

		await expect(
			service.scheduleViewing(applicationId.toString(), otherSlot.toISOString(), student),
		).rejects.toThrow("not offered");
		await expect(
			service.scheduleViewing(applicationId.toString(), otherSlot.toISOString(), landlord),
		).resolves.toBeDefined();
	});

	it("refuses a viewing on a listing past its available-until date", async () => {
		const student = { _id: studentId, name: "Student" } as User;
		listingService.findListingById.mockResolvedValueOnce({
			_id: listingId, landlord: landlordId, viewingSlots: [future], availableUntil: new Date(Date.now() - 1000),
		});
		applicationModel.findById.mockReturnValue(exec(stored(ApplicationStage.SENT)));
		await expect(
			service.scheduleViewing(applicationId.toString(), future.toISOString(), student),
		).rejects.toThrow("no longer available");
		expect(notifications.notifyMany).not.toHaveBeenCalled();
	});

	it("refuses a student's viewing on a hidden or unpublished listing, but lets the landlord move one", async () => {
		const student = { _id: studentId, name: "Student" } as User;
		const landlord = { _id: landlordId, name: "Landlord" } as User;
		listingService.findPublishedListingById.mockRejectedValue(new NotFoundException("Listing not found"));
		applicationModel.findById.mockImplementation(() => exec(stored(ApplicationStage.SENT)));
		await expect(
			service.scheduleViewing(applicationId.toString(), future.toISOString(), student),
		).rejects.toThrow("no longer available");
		expect(notifications.notifyMany).not.toHaveBeenCalled();
		await expect(
			service.scheduleViewing(applicationId.toString(), future.toISOString(), landlord),
		).resolves.toBeDefined();
	});

	it("lets a student propose any time once every offered slot has passed", async () => {
		const student = { _id: studentId, name: "Student" } as User;
		listingService.findListingById.mockResolvedValueOnce({
			_id: listingId, landlord: landlordId, viewingSlots: [new Date(Date.now() - 24 * 60 * 60 * 1000)],
		});
		applicationModel.findById.mockReturnValue(exec(stored(ApplicationStage.SENT)));
		await expect(
			service.scheduleViewing(applicationId.toString(), otherSlot.toISOString(), student),
		).resolves.toBeDefined();
	});

	it("moves a sent application to VIEWED once a slot is picked, and refuses a slot another household holds", async () => {
		const student = { _id: studentId, name: "Student" } as User;
		const record = stored(ApplicationStage.SENT);
		applicationModel.findById.mockReturnValue(exec(record));
		await service.scheduleViewing(applicationId.toString(), future.toISOString(), student);
		expect(record.stage).toBe(ApplicationStage.VIEWED);

		applicationModel.countDocuments.mockResolvedValue(1);
		applicationModel.findById.mockReturnValue(exec(stored(ApplicationStage.SENT)));
		await expect(
			service.scheduleViewing(applicationId.toString(), future.toISOString(), student),
		).rejects.toThrow("already booked");

		// A slot that holds two households takes a second booking.
		listingService.findListingById.mockResolvedValueOnce({
			_id: listingId, landlord: landlordId, viewingSlots: [future], viewingSlotCapacity: 2,
		});
		applicationModel.findById.mockReturnValue(exec(stored(ApplicationStage.SENT)));
		await expect(
			service.scheduleViewing(applicationId.toString(), future.toISOString(), student),
		).resolves.toBeDefined();
	});
});

describe("ApplicationService.getAllMyApplications", () => {
	const listingId = new Types.ObjectId();
	const applicationId = new Types.ObjectId();
	const own = { _id: applicationId, listing: listingId, applicants: [], stage: ApplicationStage.SENT };
	let service: ApplicationService;
	let queueFor: jest.SpyInstance;

	function setup(qualified: boolean, stage = ApplicationStage.SENT) {
		const chain = { populate: jest.fn().mockReturnThis(), sort: jest.fn().mockReturnThis(), exec: jest.fn().mockResolvedValue([documentFrom({ ...own, stage, listing: { _id: listingId } })]) };
		const applicationModel = {
			find: jest.fn().mockReturnValue(chain),
			findById: jest.fn().mockReturnValue({ populate: jest.fn().mockReturnThis(), lean: jest.fn().mockReturnThis(), exec: jest.fn().mockResolvedValue(own) }),
		};
		const listingService = { findListingById: jest.fn().mockResolvedValue({ _id: listingId }), viewingSlotAvailability: jest.fn().mockResolvedValue([]) };
		service = new ApplicationService(applicationModel as never, {} as never, listingService as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, tenancyModel as never);
		jest.spyOn(service as any, "householdEntry").mockReturnValue({ id: applicationId.toString(), qualified, readiness: qualified ? 100 : 50, criteria: [], members: [] });
		const earlier = { id: new Types.ObjectId().toString(), qualified: true };
		const mine = { id: applicationId.toString(), qualified: true };
		queueFor = jest.spyOn(service as any, "queueFor").mockResolvedValue({ all: [earlier, mine], qualified: [earlier, mine], listing: null });
	}

	it("does not load the listing's whole queue for a household that is not qualified", async () => {
		setup(false);
		const [dto] = await service.getAllMyApplications(new Types.ObjectId().toString());
		expect(queueFor).not.toHaveBeenCalled();
		expect(dto.queuePosition).toBeNull();
	});

	it("gives a qualified household its place in line", async () => {
		setup(true);
		const [dto] = await service.getAllMyApplications(new Types.ObjectId().toString());
		expect(queueFor).toHaveBeenCalledTimes(1);
		expect(dto.queuePosition).toBe(2);
		expect(dto.queueSize).toBe(2);
	});

	it("flags an accepted application whose tenancy has ended, so a former tenant can apply again", async () => {
		setup(false, ApplicationStage.ACCEPTED);
		tenancyModel.distinct.mockReturnValueOnce({ exec: jest.fn().mockResolvedValue([applicationId]) });
		const [ended] = await service.getAllMyApplications(new Types.ObjectId().toString());
		expect(ended.tenancyEnded).toBe(true);
		expect(tenancyModel.distinct).toHaveBeenLastCalledWith("application", expect.objectContaining({ status: TenancyStatus.ENDED }));

		const [live] = await service.getAllMyApplications(new Types.ObjectId().toString());
		expect(live.tenancyEnded).toBe(false);
	});

	it("shows a newer rejection, not an older accepted application whose tenancy ended, so the cooldown is visible", async () => {
		setup(false);
		const rejectedAt = new Date();
		const rejected = documentFrom({ _id: applicationId, listing: { _id: listingId }, applicants: [], stage: ApplicationStage.REJECTED, rejectedAt });
		const formerId = new Types.ObjectId();
		const former = documentFrom({ _id: formerId, listing: { _id: listingId }, applicants: [], stage: ApplicationStage.ACCEPTED });
		// Sorted newest first, as the query does.
		(service as any).applicationModel.find().exec.mockResolvedValueOnce([rejected, former]);
		tenancyModel.distinct.mockReturnValueOnce({ exec: jest.fn().mockResolvedValue([formerId]) });
		const list = await service.getAllMyApplications(new Types.ObjectId().toString());
		expect(list).toHaveLength(1);
		expect(list[0].stage).toBe(ApplicationStage.REJECTED);
	});

	it("puts a household whose offer lapsed behind everyone else in the queue", async () => {
		const lapsed = { _id: new Types.ObjectId(), applicants: [], stage: ApplicationStage.VIEWED, offerExpiredAt: new Date(Date.now() - 1000) };
		const waiting = { _id: new Types.ObjectId(), applicants: [], stage: ApplicationStage.SENT, offerExpiredAt: null };
		// The database order: the lapsed household applied first.
		const chain = { populate: jest.fn().mockReturnThis(), sort: jest.fn().mockReturnThis(), lean: jest.fn().mockReturnThis(), exec: jest.fn().mockResolvedValue([lapsed, waiting]) };
		const applicationModel = { find: jest.fn().mockReturnValue(chain), exists: jest.fn().mockResolvedValue(null) };
		const listingService = { findListingById: jest.fn().mockResolvedValue({ _id: listingId }) };
		const queueService = new ApplicationService(applicationModel as never, {} as never, listingService as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, tenancyModel as never);
		jest.spyOn(queueService as any, "householdEntry").mockImplementation((application: any) => ({ id: application._id.toString(), application, qualified: true }));

		const { qualified } = await (queueService as any).queueFor(listingId, new Date());
		expect(qualified.map((entry: { id: string }) => entry.id)).toEqual([waiting._id.toString(), lapsed._id.toString()]);
	});
});

describe("ApplicationService.getAllByListing per-application consent", () => {
	it("opens a student's documents only through a live share for this application, not another one with the same landlord", async () => {
		const owner = new Types.ObjectId();
		const [stopped, otherHome] = [new Types.ObjectId(), new Types.ObjectId()];
		const viewer = new Types.ObjectId().toString();
		const plain = { _id: stopped, listing: new Types.ObjectId(), landlord: new Types.ObjectId(), applicants: [{ _id: owner, name: "Emma" }], owner, createdAt: new Date(), stage: ApplicationStage.SENT };
		const query = { populate: jest.fn().mockReturnThis(), sort: jest.fn().mockReturnThis(), exec: jest.fn().mockResolvedValue([{ ...plain, toObject: () => plain }]) };
		const future = new Date(Date.now() + 86_400_000);
		const sharesService = { activeOwnersFor: jest.fn().mockResolvedValue(new Map([[`${otherHome}:${owner}`, future]])) };
		const service = new ApplicationService({ find: jest.fn().mockReturnValue(query) } as never, {} as never, { findListingById: jest.fn().mockResolvedValue({ numOfPeople: 1 }) } as never, {} as never, {} as never, sharesService as never, {} as never, {} as never, {} as never, tenancyModel as never);

		const [dto] = await service.getAllByListing(plain.listing.toString(), viewer);
		expect(sharesService.activeOwnersFor).toHaveBeenCalledWith(viewer, [owner], [stopped], expect.any(Date));
		expect((dto as any).members[0].shareExpiresAt).toBeNull();

		sharesService.activeOwnersFor.mockResolvedValue(new Map([[`${stopped}:${owner}`, future]]));
		const [open] = await service.getAllByListing(plain.listing.toString(), viewer);
		expect((open as any).members[0].shareExpiresAt).toBe(future);
	});
});

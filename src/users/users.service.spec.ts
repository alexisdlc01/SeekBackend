import { BadRequestException, ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { DocumentType } from "./types/document-type";
import UsersService from "./users.service";
import { Role } from "../auth/role.enum";
import { renameProperty } from "../conversation/application-chat-name";

describe("UsersService", () => {
	let service: UsersService;
	let userModel: {
		findByIdAndUpdate: jest.Mock;
		updateOne: jest.Mock;
	};

	beforeEach(() => {
		userModel = {
			findByIdAndUpdate: jest.fn(),
			updateOne: jest.fn().mockResolvedValue({})
		};
		service = new UsersService(userModel as never, {} as never, {} as never);
	});

	it("emails a referee before saving the pending request, and saves nothing when the email fails", async () => {
		const updateOne = jest.fn().mockResolvedValue({});
		const sendReferenceRequest = jest.fn().mockResolvedValue(undefined);
		const model = { updateOne, findById: () => ({ lean: () => ({ exec: async () => ({ documents: [], referenceRequests: [] }) }) }) };
		const users = new UsersService(model as never, {} as never, { sendReferenceRequest } as never);
		const student = { _id: "u1", name: "Sam", email: "sam@example.com" } as never;
		const body = { type: DocumentType.AGENT_REFERENCE, name: " Bristol Lets ", email: "Lets@Agent.co.uk" } as const;

		await users.requestReference(student, body);
		expect(sendReferenceRequest).toHaveBeenCalledWith(
			{ name: "Bristol Lets", email: "lets@agent.co.uk" }, { name: "Sam", email: "sam@example.com" },
			"Letting agent reference for Sam", expect.any(String)
		);
		expect(updateOne).toHaveBeenLastCalledWith({ _id: "u1" }, {
			$push: { referenceRequests: { type: DocumentType.AGENT_REFERENCE, name: "Bristol Lets", email: "lets@agent.co.uk", requestedAt: expect.any(Date) } }
		});

		updateOne.mockClear();
		sendReferenceRequest.mockRejectedValue(new Error("mailgun down"));
		await expect(users.requestReference(student, body)).rejects.toBeInstanceOf(ServiceUnavailableException);
		expect(updateOne).not.toHaveBeenCalled();
		await expect(users.requestReference(student, { ...body, email: "SAM@example.com" })).rejects.toBeInstanceOf(BadRequestException);
	});

	it("should be defined", () => {
		expect(service).toBeDefined();
	});

	it("saves a landlord's postal address with a tidy postcode, clears it with null, and refuses it for students", async () => {
		userModel.findByIdAndUpdate.mockResolvedValue({ name: "Priya", toObject: () => ({ _id: "user-1", name: "Priya" }) });
		await service.updateProfile("user-1", { postalAddress: { line1: " 2 Park Row ", line2: " ", town: " Bristol ", postcode: " bs15lj " } }, Role.LANDLORD_AGENCY);
		expect(userModel.findByIdAndUpdate).toHaveBeenLastCalledWith(
			"user-1",
			{ $set: { postalAddress: { line1: "2 Park Row", town: "Bristol", postcode: "BS1 5LJ" } } },
			expect.anything()
		);
		await service.updateProfile("user-1", { postalAddress: null }, Role.LANDLORD_AGENCY);
		expect(userModel.findByIdAndUpdate).toHaveBeenLastCalledWith("user-1", { $unset: { postalAddress: 1 } }, expect.anything());
		await expect(
			service.updateProfile("user-1", { postalAddress: { line1: "1 Hall", town: "St Andrews", postcode: "KY16 9AJ" } }, Role.STUDENT)
		).rejects.toBeInstanceOf(BadRequestException);
	});

	it("normalizes and updates the current user's profile", async () => {
		const saved = {
			toObject: () => ({
				_id: "user-1",
				name: "Rinat",
				email: "rinat@example.com",
				username: "rinat.dev",
				phone: "+44 1234",
				dateOfBirth: new Date("2001-03-04"),
				universityDetails: "University of St Andrews"
			})
		};
		userModel.findByIdAndUpdate.mockResolvedValue(saved);

		const result = await service.updateProfile("user-1", {
			name: "  Rinat  ",
			username: "  Rinat.Dev ",
			phone: " +44 1234 ",
			dateOfBirth: "2001-03-04",
			universityDetails: " University of St Andrews "
		});

		expect(userModel.findByIdAndUpdate).toHaveBeenCalledWith(
			"user-1",
			{
				$set: {
					name: "Rinat",
					username: "rinat.dev",
					phone: "+44 1234",
					dateOfBirth: new Date("2001-03-04"),
					universityDetails: "University of St Andrews"
				}
			},
			{ new: true, runValidators: true, upsert: false }
		);
		expect(result.username).toBe("rinat.dev");
	});

	it("unsets optional fields when they are cleared", async () => {
		userModel.findByIdAndUpdate.mockResolvedValue({
			toObject: () => ({
				_id: "user-1",
				name: "Rinat",
				email: "rinat@example.com"
			})
		});

		await service.updateProfile("user-1", {
			username: "",
			phone: "",
			dateOfBirth: "",
			universityDetails: ""
		});

		expect(userModel.findByIdAndUpdate).toHaveBeenCalledWith(
			"user-1",
			{
				$unset: {
					username: 1,
					phone: 1,
					dateOfBirth: 1,
					universityDetails: 1
				}
			},
			{ new: true, runValidators: true, upsert: false }
		);
	});

	it("replaces the whole search criteria and stamps savedAt", async () => {
		userModel.findByIdAndUpdate.mockResolvedValue({
			toObject: () => ({ _id: "user-1", name: "Rinat", searchCriteria: { bedrooms: [2], maxRentPerPerson: null, maxDistanceKm: null, savedAt: new Date() }, documents: [] })
		});

		const result = await service.updateProfile("user-1", { searchCriteria: { bedrooms: [2] } });

		const [, update] = userModel.findByIdAndUpdate.mock.calls[0];
		expect(update.$set).toEqual({ searchCriteria: { bedrooms: [2], maxRentPerPerson: null, maxDistanceKm: null, savedAt: expect.any(Date) } });
		expect(result.searchCriteria).toEqual({ bedrooms: [2], maxRentPerPerson: null, maxDistanceKm: null, savedAt: expect.any(Date) });

		await service.updateProfile("user-1", { searchCriteria: {} });
		expect(userModel.findByIdAndUpdate.mock.calls[1][1].$set.searchCriteria).toEqual({ bedrooms: [], maxRentPerPerson: null, maxDistanceKm: null, savedAt: expect.any(Date) });
	});

	it("returns a useful conflict for duplicate usernames", async () => {
		userModel.findByIdAndUpdate.mockRejectedValue({
			code: 11000,
			keyPattern: { username: 1 }
		});

		await expect(
			service.updateProfile("user-1", { username: "already.used" })
		).rejects.toThrow(new ConflictException("Username already in use."));
	});

	it("never writes email through the profile update path", async () => {
		userModel.findByIdAndUpdate.mockResolvedValue({
			toObject: () => ({ _id: "user-1", name: "Rinat" })
		});

		// Email changes must go through the confirmation flow in AuthService,
		// so even a caller that smuggles the field past validation cannot take
		// ownership of an address it has not proven.
		await service.updateProfile("user-1", {
			name: "Rinat",
			email: "victim@example.com"
		} as never);

		const [, update] = userModel.findByIdAndUpdate.mock.calls[0];
		expect(update.$set).not.toHaveProperty("email");
		expect(update.$unset).toBeUndefined();
	});

	it("renames the student's application chats when their name changes, and only those", async () => {
		const userId = "507f1f77bcf86cd799439011";
		const model = {
			findById: () => ({ lean: () => ({ exec: async () => ({ name: "Jo.Smith" }) }) }),
			findByIdAndUpdate: jest.fn().mockResolvedValue({ name: "Jo Brown", toObject: () => ({ _id: userId, name: "Jo Brown" }) })
		};
		const updateMany = jest.fn(() => ({ exec: async () => ({ modifiedCount: 1 }) }));
		const users = new UsersService(model as never, {} as never, {} as never, undefined, { updateMany } as never);

		await users.updateProfile(userId, { name: " Jo Brown " });

		const [filter, update] = updateMany.mock.calls[0] as unknown as [{ name: { $regex: string }; createdBy: unknown }, unknown];
		expect(String(filter.createdBy)).toBe(userId);
		// Escaped: "JoXSmith's application to …" must not match.
		const pattern = new RegExp(filter.name.$regex);
		expect(pattern.test("Jo.Smith's application to Flat 2")).toBe(true);
		expect(pattern.test("JoXSmith's application to Flat 2")).toBe(false);
		expect(update).toEqual([{ $set: { name: { $concat: [
			{ $literal: "Jo Brown's application to " },
			{ $substrCP: ["$name", "Jo.Smith's application to ".length, { $strLenCP: "$name" }] }
		] } } }]);

		// Same name: no chat is touched.
		updateMany.mockClear();
		model.findByIdAndUpdate.mockResolvedValue({ name: "Jo.Smith", toObject: () => ({ _id: userId, name: "Jo.Smith" }) });
		await users.updateProfile(userId, { name: "Jo.Smith" });
		expect(updateMany).not.toHaveBeenCalled();

		// The listing side matches the escaped old title at the end only.
		const [byTitle] = renameProperty("Flat (2)", "Flat 3");
		expect(new RegExp(byTitle.name.$regex).test("Jo's application to Flat (2)")).toBe(true);
		expect(new RegExp(byTitle.name.$regex).test("Jo's application to Flat (2) annex")).toBe(false);
	});

	describe("addDocument", () => {
		const OWNED_KEY =
			"private/507f1f77bcf86cd799439011/123e4567-e89b-12d3-a456-426614174000.pdf";

		beforeEach(() => {
			(userModel as Record<string, unknown>).bulkWrite = jest
				.fn()
				.mockResolvedValue({ matchedCount: 1 });
			(userModel as Record<string, unknown>).findById = jest.fn().mockReturnValue({
				lean: () => ({ exec: async () => ({ documents: [{ type: "IDENTIFICATION", key: "private/507f1f77bcf86cd799439011/old.pdf" }] }) })
			});
		});

		it("returns the replaced file's key so it can be erased", async () => {
			await expect(service.addDocument("507f1f77bcf86cd799439011", "IDENTIFICATION" as never, "https://example.com/doc.pdf", OWNED_KEY))
				.resolves.toMatchObject({ replacedKey: "private/507f1f77bcf86cd799439011/old.pdf" });
			await expect(service.addDocument("507f1f77bcf86cd799439011", DocumentType.PROOF_OF_FUNDS, "https://example.com/doc.pdf", OWNED_KEY))
				.resolves.toMatchObject({ replacedKey: undefined });
		});

		it("accepts a key issued to the calling user", async () => {
			await expect(
				service.addDocument(
					"507f1f77bcf86cd799439011",
					"IDENTIFICATION" as never,
					"https://example.com/doc.pdf",
					OWNED_KEY
				)
			).resolves.toMatchObject({ message: "Document added successfully" });
		});

		it("marks every document type PROVIDED, never PENDING", async () => {
			await service.addDocument("507f1f77bcf86cd799439011", DocumentType.PROOF_OF_FUNDS, "https://example.com/doc.pdf", OWNED_KEY);
			const pushed = (userModel as unknown as { bulkWrite: jest.Mock }).bulkWrite.mock.calls.at(-1)[0][1].updateOne.update.$push.documents.status;
			expect(pushed).toBe("PROVIDED");
		});

		it("rejects a key issued to a different user", async () => {
			await expect(
				service.addDocument(
					"507f1f77bcf86cd799439012",
					"IDENTIFICATION" as never,
					"https://example.com/doc.pdf",
					OWNED_KEY
				)
			).rejects.toThrow("Document key was not issued to this account.");
		});

		it("rejects a public/ key even when it is owned by the user", async () => {
			await expect(
				service.addDocument(
					"507f1f77bcf86cd799439011",
					"IDENTIFICATION" as never,
					"https://example.com/doc.pdf",
					OWNED_KEY.replace("private/", "public/")
				)
			).rejects.toThrow("Documents must be uploaded privately.");
		});

		it("rejects an unscoped legacy-shaped key", async () => {
			await expect(
				service.addDocument(
					"507f1f77bcf86cd799439011",
					"IDENTIFICATION" as never,
					"https://example.com/doc.pdf",
					"private/1750000000000-passport.pdf"
				)
			).rejects.toThrow("Document key was not issued to this account.");
		});
	});

	it("lists PENDING uploads oldest first with a signed private link only", async () => {
		const find = jest.fn().mockReturnValue({ lean: () => ({ exec: async () => [
			{ _id: { toString: () => "u1" }, name: "Maya", email: "maya@ucl.ac.uk", documents: [
				{ type: DocumentType.PASSPORT, status: "PENDING", key: "private/u1/a.pdf", url: "https://bucket/private/u1/a.pdf", uploadedAt: new Date("2026-11-05") },
				{ type: DocumentType.RIGHT_TO_RENT, status: "VERIFIED", key: "private/u1/b.pdf", uploadedAt: new Date("2026-11-01") }
			] },
			{ _id: { toString: () => "u2" }, name: "Sam", email: "sam@kcl.ac.uk", documents: [
				{ type: DocumentType.PROOF_OF_FUNDS, status: "PENDING", key: "public/old.pdf", url: "https://bucket/public/old.pdf", uploadedAt: new Date("2026-11-02") }
			] }
		] }) });
		const getPresignedDownloadUrl = jest.fn().mockResolvedValue("https://signed");
		const users = new UsersService({ find } as never, {} as never, {} as never, { getPresignedDownloadUrl } as never);

		const pending = await users.listPendingDocuments();

		expect(find.mock.calls[0][0]).toEqual({ deletedAt: null, documents: { $elemMatch: { status: "PENDING" } } });
		expect(pending.map(p => [p.userId, p.type, p.url])).toEqual([
			["u2", DocumentType.PROOF_OF_FUNDS, null],
			["u1", DocumentType.PASSPORT, "https://signed"]
		]);
		expect(pending[1]).toMatchObject({ name: "Maya", email: "maya@ucl.ac.uk" });
		expect(getPresignedDownloadUrl).toHaveBeenCalledTimes(1);
		expect(getPresignedDownloadUrl).toHaveBeenCalledWith("private/u1/a.pdf", "private", 600);
	});

	it("refuses a suspended account's session, so open sockets are cut at their next revalidation", async () => {
		const session = { sessionId: "s1", expiresAt: new Date(Date.now() + 60_000) };
		const getUserById = jest.fn().mockResolvedValue({ _id: "u1", refreshSessions: [session], suspendedAt: new Date() });
		const users = new UsersService({} as never, { getUserById } as never, {} as never);
		await expect(users.getUserForSession("u1", "s1")).rejects.toThrow("Session not found.");
		getUserById.mockResolvedValue({ _id: "u1", refreshSessions: [session], suspendedAt: null });
		await expect(users.getUserForSession("u1", "s1")).resolves.toMatchObject({ _id: "u1" });
	});

	describe("setProfilePic", () => {
		const id = "65a1b2c3d4e5f6a7b8c9d0e1";
		const s3 = (key: string) => `https://b.s3.eu-west-2.amazonaws.com/${key}`;
		const oldKey = `public/${id}/11111111-1111-1111-1111-111111111111.jpg`;
		const newKey = `public/${id}/22222222-2222-2222-2222-222222222222.jpg`;
		function setup(previous: string | undefined) {
			const findByIdAndUpdate = jest.fn().mockResolvedValue({ profilePicUrl: previous, toObject: () => ({ _id: id, name: "Sam", profilePicUrl: previous }) });
			const deletePublicObject = jest.fn().mockResolvedValue(undefined);
			const users = new UsersService({ findByIdAndUpdate } as never, {} as never, {} as never, { deletePublicObject } as never);
			return { users, findByIdAndUpdate, deletePublicObject };
		}

		it("erases the replaced uploaded avatar and returns the new one", async () => {
			const { users, findByIdAndUpdate, deletePublicObject } = setup(s3(oldKey));
			const result = await users.setProfilePic(s3(newKey), { _id: id } as never);
			expect(findByIdAndUpdate).toHaveBeenCalledWith(id, { $set: { profilePicUrl: s3(newKey) } }, { new: false, upsert: false });
			expect(deletePublicObject).toHaveBeenCalledWith(oldKey);
			expect(result.profilePicUrl).toBe(s3(newKey));
		});

		it("erases the avatar when the picture is cleared", async () => {
			const { users, deletePublicObject } = setup(s3(oldKey));
			await users.setProfilePic("", { _id: id } as never);
			expect(deletePublicObject).toHaveBeenCalledWith(oldKey);
		});

		it("keeps a Google avatar, someone else's file, and the same file set again", async () => {
			const other = `public/65a1b2c3d4e5f6a7b8c9d0ff/11111111-1111-1111-1111-111111111111.jpg`;
			for (const previous of ["https://lh3.googleusercontent.com/a/abc", s3(other), s3(newKey), undefined]) {
				const { users, deletePublicObject } = setup(previous);
				await users.setProfilePic(s3(newKey), { _id: id } as never);
				expect(deletePublicObject).not.toHaveBeenCalled();
			}
		});

		it("erases a team member's replaced avatar from the owner's folder, but never the owner's listing photo or avatar", async () => {
			const owner = "65a1b2c3d4e5f6a7b8c9d0ff";
			const memberPic = `public/${owner}/33333333-3333-3333-3333-333333333333.jpg`;
			const run = async (listingShows: boolean, otherUserShows: boolean) => {
				const findByIdAndUpdate = jest.fn().mockResolvedValue({ profilePicUrl: s3(memberPic), toObject: () => ({ _id: id, profilePicUrl: s3(memberPic) }) });
				const exists = jest.fn(async (filter: Record<string, unknown>) => (filter["team.user"] ? { _id: owner } : otherUserShows ? { _id: owner } : null));
				const listingModel = { exists: jest.fn().mockResolvedValue(listingShows ? { _id: "l1" } : null) };
				const deletePublicObject = jest.fn().mockResolvedValue(undefined);
				const users = new UsersService({ findByIdAndUpdate, exists } as never, {} as never, {} as never, { deletePublicObject } as never, undefined, listingModel as never);
				await users.setProfilePic(s3(newKey), { _id: id } as never);
				return { deletePublicObject, listingModel };
			};
			const erased = await run(false, false);
			expect(erased.deletePublicObject).toHaveBeenCalledWith(memberPic);
			// Matched on the key, so another spelling of the listing photo's URL is still caught.
			expect(erased.listingModel.exists.mock.calls[0][0].$or[0].photos.test(`http://other.host/${memberPic}?v=2`)).toBe(true);
			expect((await run(true, false)).deletePublicObject).not.toHaveBeenCalled();
			expect((await run(false, true)).deletePublicObject).not.toHaveBeenCalled();
		});

		it("still saves the new picture when S3 refuses the delete", async () => {
			const { users, deletePublicObject } = setup(s3(oldKey));
			deletePublicObject.mockRejectedValue(new Error("S3 down"));
			await expect(users.setProfilePic(s3(newKey), { _id: id } as never)).resolves.toMatchObject({ profilePicUrl: s3(newKey) });
		});
	});
});

describe("UsersService.setContractors", () => {
	it("refuses a contractor with neither phone nor email, and saves nothing", async () => {
		const updateOne = jest.fn();
		const users = new UsersService({ updateOne } as never, {} as never, {} as never);
		await expect(users.setContractors("u1", [{ trade: "Plumber", name: " Fife Plumbing ", phone: " ", email: "" }])).rejects.toThrow("Add a phone number or an email for Fife Plumbing.");
		expect(updateOne).not.toHaveBeenCalled();
	});
});

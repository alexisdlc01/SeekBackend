import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import { Types } from "mongoose";
import { AccountService } from "./account.service";
import { TeamScope } from "./types/team-scope";
import { Role } from "../auth/role.enum";
import { PaymentStatus } from "../payments/payment.enums";

const lean = <T>(value: T) => ({ lean: () => ({ exec: () => Promise.resolve(value) }) });
const selectLean = <T>(value: T) => ({ select: () => lean(value) });

function setup() {
	const userModel = {
		findById: jest.fn((): unknown => selectLean(null)),
		find: jest.fn((): unknown => lean([])),
		findOne: jest.fn((): unknown => selectLean(null)),
		updateOne: jest.fn().mockResolvedValue({ matchedCount: 1, modifiedCount: 1 }),
		updateMany: jest.fn().mockResolvedValue({})
	};
	const tenancyModel = {
		find: jest.fn((): unknown => selectLean([])),
		distinct: jest.fn().mockResolvedValue([]),
		updateMany: jest.fn().mockResolvedValue({})
	};
	const paymentModel = { exists: jest.fn().mockResolvedValue(null) };
	const shareModel = { updateMany: jest.fn().mockResolvedValue({}) };
	const connectionModel = { find: jest.fn((): unknown => selectLean([])), deleteMany: jest.fn().mockResolvedValue({}) };
	const connectors = { disconnect: jest.fn().mockResolvedValue({}) };
	const uploads = {
		deletePrivateObject: jest.fn().mockResolvedValue(undefined),
		deletePublicObject: jest.fn().mockResolvedValue(undefined),
		deletePublicPrefix: jest.fn().mockResolvedValue(undefined)
	};
	const listingModel = { updateMany: jest.fn().mockResolvedValue({}), findById: jest.fn((): unknown => selectLean(null)) };
	const contractModel = { distinct: jest.fn().mockResolvedValue([]) };
	const messageModel = { distinct: jest.fn().mockResolvedValue([]) };
	const chatMessageModel = {
		distinct: jest.fn().mockResolvedValue([]),
		deleteMany: jest.fn().mockResolvedValue({}),
		findOne: jest.fn((_filter: { conversation: string }): unknown => ({ sort: () => selectLean(null) }))
	};
	const conversationModel = { updateOne: jest.fn().mockResolvedValue({}), updateMany: jest.fn((): unknown => ({ exec: () => Promise.resolve({}) })) };
	const applicationModel = { find: jest.fn((): unknown => selectLean([])) };
	const contracts = {
		referencedDocumentKeys: jest.fn().mockResolvedValue([]),
		settleForDeletedTenant: jest.fn().mockResolvedValue(undefined)
	};
	const applications = { releaseDeletedMember: jest.fn().mockResolvedValue(undefined), releaseDeletedLandlord: jest.fn().mockResolvedValue(undefined) };
	const tenancies = { callOffForDeletedAccount: jest.fn().mockResolvedValue(undefined) };
	const mail = { sendTeamInviteEmail: jest.fn().mockResolvedValue(undefined) };
	const notifications = { notifyMany: jest.fn().mockResolvedValue(undefined), eraseForDeletedUser: jest.fn().mockResolvedValue(undefined) };
	const service = new AccountService(
		userModel as any,
		tenancyModel as any,
		paymentModel as any,
		shareModel as any,
		connectionModel as any,
		connectors as any,
		uploads as any,
		listingModel as any,
		messageModel as any,
		chatMessageModel as any,
		conversationModel as any,
		applicationModel as any,
		contractModel as any,
		{ get: (token: { name: string }) => ({ ApplicationService: applications, TenanciesService: tenancies } as any)[token.name] ?? contracts } as any,
		mail as any,
		notifications as any
	);
	return { service, userModel, tenancyModel, paymentModel, shareModel, connectionModel, connectors, uploads, listingModel, messageModel, chatMessageModel, conversationModel, applicationModel, contractModel, contracts, applications, tenancies, mail, notifications };
}

describe("AccountService team", () => {
	const owner = { _id: new Types.ObjectId(), email: "landlord@example.com" };

	it("invites by email with scopes and never exposes payouts", async () => {
		const { service, userModel } = setup();
		userModel.updateOne.mockResolvedValueOnce({ matchedCount: 0 }).mockResolvedValueOnce({ matchedCount: 1 });
		const member = { _id: new Types.ObjectId(), email: "sam@example.com", scopes: [TeamScope.VIEWINGS_INBOX], user: null, invitedAt: new Date() };
		userModel.findById.mockReturnValue(selectLean({ team: [member] }));

		const result = await service.invite(owner as any, { email: " Sam@Example.com ", scopes: [TeamScope.VIEWINGS_INBOX] });
		expect(userModel.updateOne.mock.calls[1][1].$push.team).toMatchObject({ email: "sam@example.com", scopes: [TeamScope.VIEWINGS_INBOX] });
		expect(result).toMatchObject({ email: "sam@example.com", name: null, canSeePayouts: false, hasAccount: false });
		expect(Object.values(TeamScope)).not.toContain("PAYOUTS");
	});

	it("emails only new invites, and a mail failure does not fail the invite", async () => {
		const { service, userModel, mail } = setup();
		const named = { ...owner, name: "Lee Landlord" };
		userModel.findById.mockReturnValue(selectLean({ team: [] }));

		await service.invite(named as any, { email: "a@example.com", scopes: [TeamScope.REPAIRS] }); // existing member: scopes updated
		expect(mail.sendTeamInviteEmail).not.toHaveBeenCalled();

		userModel.updateOne.mockResolvedValueOnce({ matchedCount: 0 }).mockResolvedValueOnce({ matchedCount: 1 });
		mail.sendTeamInviteEmail.mockRejectedValueOnce(new Error("mailgun down"));
		await expect(service.invite(named as any, { email: "B@example.com", scopes: [TeamScope.REPAIRS] })).resolves.toBeUndefined();
		expect(mail.sendTeamInviteEmail).toHaveBeenCalledWith("b@example.com", "Lee Landlord");
	});

	it("refuses an email that belongs to a student account, which could never accept", async () => {
		const { service, userModel } = setup();
		userModel.findOne.mockReturnValue(selectLean({ _id: new Types.ObjectId(), role: Role.STUDENT }));
		await expect(service.invite(owner as any, { email: "kim@example.com", scopes: [TeamScope.REPAIRS] })).rejects.toThrow("student account");
		expect(userModel.updateOne).not.toHaveBeenCalled();
	});

	it("refuses an invite from a team member, whose invitee would join the member's empty account", async () => {
		const { service, userModel } = setup();
		const member = { ...owner, teamOf: { ownerId: new Types.ObjectId().toString(), ownerName: "Owner", scopes: [] } };
		await expect(service.invite(member as any, { email: "kim@example.com", scopes: [TeamScope.REPAIRS] })).rejects.toBeInstanceOf(ForbiddenException);
		expect(userModel.updateOne).not.toHaveBeenCalled();
	});

	it("refuses inviting yourself", async () => {
		const { service } = setup();
		await expect(service.invite(owner as any, { email: "LANDLORD@example.com", scopes: [TeamScope.REPAIRS] })).rejects.toBeInstanceOf(
			BadRequestException
		);
	});
});

describe("AccountService team invites", () => {
	const ownerId = new Types.ObjectId();
	const invitee = { _id: new Types.ObjectId(), email: "b@example.com", isVerified: true };

	it("keeps an invite to an existing account pending instead of binding it", async () => {
		const { service, userModel } = setup();
		userModel.updateOne.mockResolvedValueOnce({ matchedCount: 0 }).mockResolvedValueOnce({ matchedCount: 1 });
		userModel.findById.mockReturnValue(selectLean({ team: [] }));
		userModel.findOne.mockReturnValue(selectLean({ _id: invitee._id, role: Role.LANDLORD_AGENCY }));
		await service.invite({ _id: ownerId, email: "a@example.com" } as any, { email: invitee.email, scopes: [TeamScope.REPAIRS] }).catch(() => null);
		expect(userModel.updateOne.mock.calls[1][1].$push.team.user).toBeNull();
	});

	it("refuses to accept with an unverified email", async () => {
		const { service, userModel } = setup();
		await expect(service.acceptInvite({ ...invitee, isVerified: false } as any, ownerId.toString())).rejects.toBeInstanceOf(ForbiddenException);
		expect(userModel.updateOne).not.toHaveBeenCalled();
	});

	it("binds only the pending invite addressed to the caller's email", async () => {
		const { service, userModel } = setup();
		(userModel as any).exists = jest.fn().mockResolvedValue(null);
		await service.acceptInvite(invitee as any, ownerId.toString());
		const [filter, update] = userModel.updateOne.mock.calls[0];
		expect(filter).toMatchObject({ _id: ownerId, team: { $elemMatch: { email: "b@example.com", user: null } } });
		expect(update).toEqual({ $set: { "team.$.user": invitee._id } });
	});

	it("refuses a second team", async () => {
		const { service, userModel } = setup();
		(userModel as any).exists = jest.fn().mockResolvedValue({ _id: ownerId });
		await expect(service.acceptInvite(invitee as any, ownerId.toString())).rejects.toBeInstanceOf(ConflictException);
	});

	it("ignores suspended owners when listing, checking membership and accepting", async () => {
		const { service, userModel } = setup();
		(userModel as any).exists = jest.fn().mockResolvedValue(null);
		await service.acceptInvite(invitee as any, ownerId.toString());
		expect((userModel as any).exists).toHaveBeenCalledWith({ "team.user": invitee._id, deletedAt: null, suspendedAt: null, role: Role.LANDLORD_AGENCY });
		expect(userModel.updateOne.mock.calls[0][0]).toMatchObject({ suspendedAt: null });
		expect(userModel.updateMany).toHaveBeenCalledWith({ "team.user": invitee._id, suspendedAt: { $ne: null } }, { $pull: { team: { user: invitee._id } } });
	});

	it("leaving pulls the caller from every team", async () => {
		const { service, userModel } = setup();
		userModel.updateMany.mockResolvedValue({ modifiedCount: 1 });
		await service.leaveTeam(invitee._id);
		expect(userModel.updateMany).toHaveBeenCalledWith({ "team.user": invitee._id }, { $pull: { team: { user: invitee._id } } });
	});
});

describe("AccountService deleteAccount", () => {
	it("refuses while an active tenancy has unpaid rent", async () => {
		const { service, tenancyModel, paymentModel, userModel } = setup();
		tenancyModel.find.mockReturnValue(selectLean([{ _id: new Types.ObjectId() }]));
		paymentModel.exists.mockResolvedValue({ _id: new Types.ObjectId() });
		await expect(service.deleteAccount(new Types.ObjectId())).rejects.toBeInstanceOf(ConflictException);
		expect(userModel.updateOne).not.toHaveBeenCalled();
	});

	describe("tenants left behind", () => {
		// Only the guard's query (landlord: id) returns tenancies; the unpaid-rent query sees none.
		const lets = (tenancyModel: any, tenancies: object[]) =>
			tenancyModel.find.mockImplementation((filter: any) => selectLean(filter.landlord ? tenancies : []));

		it("refuses a landlord whose tenancy is still ACTIVE, naming the property", async () => {
			const { service, tenancyModel, listingModel, userModel } = setup();
			const id = new Types.ObjectId();
			lets(tenancyModel, [{ _id: new Types.ObjectId(), status: "ACTIVE", listing: new Types.ObjectId() }]);
			listingModel.findById.mockReturnValue(selectLean({ streetAddress: "12 North Street" }));
			await expect(service.deleteAccount(id)).rejects.toThrow("You still have tenants in 12 North Street.");
			// The landlord field only: a team member is never refused for the owner's tenancies.
			expect(tenancyModel.find).toHaveBeenCalledWith(expect.objectContaining({ landlord: id }));
			expect(userModel.updateOne).not.toHaveBeenCalled();
		});

		it("refuses after the end while the deposit has no accepted deductions", async () => {
			const { service, tenancyModel, contractModel, userModel } = setup();
			const tenancy = new Types.ObjectId();
			lets(tenancyModel, [{ _id: tenancy, status: "ENDED", listing: new Types.ObjectId() }]);
			contractModel.distinct.mockImplementation(async (_field: string, filter: any) => (filter.status === "SIGNED" ? [tenancy] : []));
			await expect(service.deleteAccount(new Types.ObjectId())).rejects.toThrow("The deposit for one of your properties is not settled yet.");
			expect(userModel.updateOne).not.toHaveBeenCalled();
		});

		it("allows it once the deductions are accepted, or when no agreement was signed in Seek", async () => {
			const { service, tenancyModel, contractModel } = setup();
			const settled = new Types.ObjectId();
			const offSeek = new Types.ObjectId();
			lets(tenancyModel, [{ _id: settled, status: "ENDED" }, { _id: offSeek, status: "ENDED" }]);
			// Signed and accepted for `settled`; `offSeek` has no Seek agreement, so Seek cannot track its deposit.
			contractModel.distinct.mockResolvedValue([settled]);
			await expect(service.deleteAccount(new Types.ObjectId())).resolves.toHaveProperty("deletedAt");
			// No deposit taken: the ENDED tenancy is not even looked at.
			expect(tenancyModel.find).toHaveBeenCalledWith(expect.objectContaining({ $or: expect.arrayContaining([{ status: "ENDED", depositAmount: { $gt: 0 } }]) }));
		});
	});

	it("refuses while Seek still holds rent collected for the landlord, which a deleted account could never receive", async () => {
		const { service, paymentModel, userModel } = setup();
		const id = new Types.ObjectId();
		paymentModel.exists.mockImplementation(async (filter: any) => (filter.payoutStatus === "HELD" ? { _id: new Types.ObjectId() } : null));
		await expect(service.deleteAccount(id)).rejects.toBeInstanceOf(ConflictException);
		expect(paymentModel.exists).toHaveBeenCalledWith(expect.objectContaining({ landlord: id, status: "PAID", payoutStatus: "HELD" }));
		expect(userModel.updateOne).not.toHaveBeenCalled();
	});

	it("refuses while a payment to the landlord is still in progress, which could complete after deletion", async () => {
		const { service, paymentModel, userModel } = setup();
		const id = new Types.ObjectId();
		paymentModel.exists.mockImplementation(async (filter: any) => (filter.status === "PENDING" ? { _id: new Types.ObjectId() } : null));
		await expect(service.deleteAccount(id)).rejects.toBeInstanceOf(ConflictException);
		expect(paymentModel.exists).toHaveBeenCalledWith(expect.objectContaining({ landlord: id, status: "PENDING", providerRef: /^(cs_|pi_)/ }));
		expect(userModel.updateOne).not.toHaveBeenCalled();
	});

	it("soft deletes: signs out, clears the password and frees the email", async () => {
		const { service, userModel } = setup();
		const id = new Types.ObjectId();
		const result = await service.deleteAccount(id);
		expect(result.deletedAt).toBeInstanceOf(Date);
		const [filter, update] = userModel.updateOne.mock.calls[0];
		expect(filter).toEqual({ _id: id, deletedAt: null });
		expect(update.$set).toMatchObject({ refreshSessions: [], pushTokens: [], email: `deleted-${id.toString()}@deleted.invalid` });
		expect(update.$unset.password).toBe(1);
	});

	it("re-checks co-tenants' contracts once the account is deleted, and a failure there does not fail the deletion", async () => {
		const { service, userModel, contracts } = setup();
		const id = new Types.ObjectId();
		contracts.settleForDeletedTenant.mockRejectedValue(new Error("Mongo blip"));
		await expect(service.deleteAccount(id)).resolves.toHaveProperty("deletedAt");
		expect(contracts.settleForDeletedTenant).toHaveBeenCalledWith(id);
		// After the soft delete, so the deleted tenant is no longer counted nor emailed.
		expect(contracts.settleForDeletedTenant.mock.invocationCallOrder[0]).toBeGreaterThan(userModel.updateOne.mock.invocationCallOrder[0]);
	});

	it("removes the deleted account from its open households, after the soft delete", async () => {
		const { service, userModel, applications } = setup();
		const id = new Types.ObjectId();
		await service.deleteAccount(id);
		expect(applications.releaseDeletedMember).toHaveBeenCalledWith(id);
		expect(applications.releaseDeletedMember.mock.invocationCallOrder[0]).toBeGreaterThan(userModel.updateOne.mock.invocationCallOrder[0]);
	});

	it("declines the deleted landlord's open applications", async () => {
		const { service, applications } = setup();
		const id = new Types.ObjectId();
		await service.deleteAccount(id);
		expect(applications.releaseDeletedLandlord).toHaveBeenCalledWith(id);
	});

	it("disconnects every mailbox and revokes landlord shares before closing the account", async () => {
		const { service, connectionModel, connectors, shareModel } = setup();
		const id = new Types.ObjectId();
		const gmail = new Types.ObjectId();
		const imap = new Types.ObjectId();
		connectionModel.find.mockReturnValue(selectLean([{ _id: gmail }, { _id: imap }]));
		await service.deleteAccount(id);
		expect(connectionModel.find).toHaveBeenCalledWith({ user: id, status: { $ne: "DISCONNECTED" } });
		expect(connectors.disconnect).toHaveBeenCalledWith({ _id: id }, gmail.toString());
		expect(connectors.disconnect).toHaveBeenCalledWith({ _id: id }, imap.toString());
		expect(connectionModel.deleteMany).toHaveBeenCalledWith({ user: id });
		expect(connectionModel.deleteMany.mock.invocationCallOrder[0]).toBeGreaterThan(connectors.disconnect.mock.invocationCallOrder[1]);
		expect(shareModel.updateMany).toHaveBeenCalledWith(
			{ owner: id, revokedAt: null },
			{ $set: { revokedAt: expect.any(Date) } }
		);
	});

	it("takes the landlord's published listings offline so nobody applies to a deleted account", async () => {
		const { service, listingModel } = setup();
		const id = new Types.ObjectId();
		await service.deleteAccount(id);
		expect(listingModel.updateMany).toHaveBeenCalledWith(
			{ landlord: id, isDraft: false },
			{ $set: expect.objectContaining({ isVerified: false, moderationStatus: "NEEDS_CHANGES" }) }
		);
	});

	it("calls off tenancies still waiting on invites, so they never stay stuck or bill a deleted account", async () => {
		const { service, tenancies } = setup();
		const id = new Types.ObjectId();
		await service.deleteAccount(id);
		expect(tenancies.callOffForDeletedAccount).toHaveBeenCalledWith(id);
	});

	it("refuses a landlord who still owes a tenant a refund by hand", async () => {
		const { service, paymentModel, userModel } = setup();
		const id = new Types.ObjectId();
		paymentModel.exists.mockImplementation(async (filter: any) => (filter.$or?.[0]?.refundDue === true ? { _id: new Types.ObjectId() } : null));
		await expect(service.deleteAccount(id)).rejects.toThrow("You still owe a refund to a tenant.");
		expect(paymentModel.exists).toHaveBeenCalledWith({
			landlord: id,
			status: PaymentStatus.PAID,
			refundedAt: null,
			$or: [{ refundDue: true }, { refundFailed: true }]
		});
		expect(userModel.updateOne).not.toHaveBeenCalled();
	});

	// Runs the refund-owed filter against one stored row.
	const refundOwedBy = (row: Record<string, unknown>) => async (filter: any) => {
		if (!filter.$or?.some((clause: any) => clause.refundFailed)) return null;
		const matches = (filter.status === undefined || filter.status === row.status) && (row.refundedAt ?? null) === null
			&& filter.$or.some((clause: Record<string, unknown>) => Object.entries(clause).every(([key, value]) => row[key] === value));
		return matches ? { _id: new Types.ObjectId() } : null;
	};

	it("refuses a landlord whose card refund Stripe turned down (refundFailed, refundDue cleared)", async () => {
		const { service, paymentModel, userModel } = setup();
		paymentModel.exists.mockImplementation(refundOwedBy({ status: PaymentStatus.PAID, refundFailed: true, refundDue: false, refundedAt: null }));
		await expect(service.deleteAccount(new Types.ObjectId())).rejects.toThrow("You still owe a refund to a tenant.");
		expect(userModel.updateOne).not.toHaveBeenCalled();
	});

	it("lets a landlord go when refundDue sits on rent that was never charged", async () => {
		const { service, paymentModel, userModel } = setup();
		paymentModel.exists.mockImplementation(refundOwedBy({ status: PaymentStatus.CANCELLED, refundDue: true, refundedAt: null }));
		await service.deleteAccount(new Types.ObjectId());
		expect(userModel.updateOne).toHaveBeenCalled();
	});

	it("erases passport files and identity fields but keeps a file filed on a tenancy", async () => {
		const { service, userModel, tenancyModel, uploads } = setup();
		const id = new Types.ObjectId();
		const passport = `private/${id.toString()}/a.pdf`;
		const agreement = `private/${id.toString()}/b.pdf`;
		userModel.findById.mockReturnValue(selectLean({ documents: [{ key: passport }, { key: agreement }, { key: undefined }] }));
		tenancyModel.distinct.mockResolvedValue([agreement]);
		await service.deleteAccount(id);
		expect(uploads.deletePrivateObject).toHaveBeenCalledTimes(1);
		expect(uploads.deletePrivateObject).toHaveBeenCalledWith(passport);
		const update = userModel.updateOne.mock.calls[0][1];
		expect(update.$set).toMatchObject({ name: "Deleted user", documents: [], referenceRequests: [] });
		expect(update.$unset).toMatchObject({
			dateOfBirth: 1, profilePicUrl: 1, universityDetails: 1, university: 1,
			companyName: 1, registrations: 1, notificationPrefs: 1, rentReminderSchedule: 1,
			connectorSettings: 1, payoutBank: 1
		});
	});

	it("never deletes a repair photo: repairs stay with the property history and the user shows as Deleted user", async () => {
		const { service, userModel, uploads } = setup();
		const id = new Types.ObjectId();
		const passport = `private/${id.toString()}/a.pdf`;
		const repairPhoto = `private/${id.toString()}/repairs/x.jpg`;
		userModel.findById.mockReturnValue(selectLean({ documents: [{ key: passport }] }));
		await service.deleteAccount(id);
		expect(uploads.deletePrivateObject).not.toHaveBeenCalledWith(repairPhoto);
		expect(uploads.deletePrivateObject).toHaveBeenCalledTimes(1);
		expect(userModel.updateOne.mock.calls[0][1].$set).toMatchObject({ name: "Deleted user" });
	});

	it("renames the student's application chats so the old name does not outlive the account", async () => {
		const { service, userModel, conversationModel } = setup();
		const id = new Types.ObjectId();
		userModel.findById.mockReturnValue(selectLean({ name: "Alice Smith" }));
		await service.deleteAccount(id);
		const [filter, update] = conversationModel.updateMany.mock.calls[0] as unknown as [{ name: { $regex: string }; createdBy: unknown }, any[]];
		expect(String(filter.createdBy)).toBe(id.toString());
		const stored = "Alice Smith's application to 12 North St";
		expect(new RegExp(filter.name.$regex).test(stored)).toBe(true);
		// Apply the $set pipeline to the stored name, as MongoDB would.
		const evaluate = (expr: any): any =>
			typeof expr === "string" ? (expr === "$name" ? stored : expr)
				: typeof expr === "number" ? expr
					: "$literal" in expr ? expr.$literal
						: "$concat" in expr ? expr.$concat.map(evaluate).join("")
							: "$strLenCP" in expr ? [...evaluate(expr.$strLenCP)].length
								: [...evaluate(expr.$substrCP[0])].slice(evaluate(expr.$substrCP[1]), evaluate(expr.$substrCP[1]) + evaluate(expr.$substrCP[2])).join("");
		const renamed = evaluate(update[0].$set.name);
		expect(renamed).toBe("Deleted user's application to 12 North St");
		expect(renamed).not.toContain("Alice");
	});

	it("deletes unfiled imported email attachments but keeps one referenced by a tenancy", async () => {
		const { service, messageModel, tenancyModel, uploads } = setup();
		const id = new Types.ObjectId();
		const unfiled = `private/${id}/mail.pdf`;
		const filed = `private/${id}/agreement.pdf`;
		messageModel.distinct.mockResolvedValueOnce([unfiled, filed, null]).mockResolvedValueOnce([]);
		tenancyModel.distinct.mockResolvedValue([filed]);

		await service.deleteAccount(id);

		expect(messageModel.distinct).toHaveBeenCalledWith("attachments.key", { user: id, "attachments.key": { $type: "string" } });
		expect(uploads.deletePrivateObject).toHaveBeenCalledTimes(1);
		expect(uploads.deletePrivateObject).toHaveBeenCalledWith(unfiled);
	});

	it("keeps private objects still referenced by a contract or another email message", async () => {
		const { service, userModel, messageModel, contracts, uploads } = setup();
		const id = new Types.ObjectId();
		const contractKey = `private/${id}/contract.pdf`;
		const sharedEmailKey = `private/${id}/shared.pdf`;
		const orphanKey = `private/${id}/orphan.pdf`;
		userModel.findById.mockReturnValue(selectLean({
			documents: [{ key: contractKey }, { key: sharedEmailKey }, { key: orphanKey }]
		}));
		contracts.referencedDocumentKeys.mockResolvedValue([contractKey]);
		messageModel.distinct
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([sharedEmailKey]);

		await service.deleteAccount(id);

		expect(uploads.deletePrivateObject).toHaveBeenCalledTimes(1);
		expect(uploads.deletePrivateObject).toHaveBeenCalledWith(orphanKey);
	});

	it("erases the uploaded avatar from S3 but not a foreign avatar URL", async () => {
		const { service, userModel, uploads } = setup();
		const id = new Types.ObjectId();
		const key = `public/${id.toString()}/11111111-1111-1111-1111-111111111111.png`;
		userModel.findById.mockReturnValue(selectLean({ profilePicUrl: `https://b.s3.eu-west-2.amazonaws.com/${key}` }));
		await service.deleteAccount(id);
		expect(uploads.deletePublicObject).toHaveBeenCalledWith(key);
		userModel.findById.mockReturnValue(selectLean({ profilePicUrl: "https://lh3.googleusercontent.com/a/abc" }));
		await service.deleteAccount(id);
		expect(uploads.deletePublicObject).toHaveBeenCalledTimes(1);
	});

	it("erases a team member's avatar minted under the owner's folder, unless a listing or another account shows it", async () => {
		const { service, userModel, uploads, listingModel } = setup();
		const member = new Types.ObjectId();
		const owner = new Types.ObjectId();
		const key = `public/${owner.toString()}/11111111-1111-1111-1111-111111111111.jpg`;
		const url = `https://b.s3.eu-west-2.amazonaws.com/${key}`;
		const exists = jest.fn(async (filter: Record<string, unknown>) => (filter["team.user"] ? { _id: owner } : null));
		Object.assign(userModel, { exists });
		Object.assign(listingModel, { exists: jest.fn().mockResolvedValue(null) });
		userModel.findById.mockReturnValue(selectLean({ profilePicUrl: url }));
		await service.deleteAccount(member);
		expect(exists).toHaveBeenCalledWith({ _id: owner.toString(), "team.user": member });
		expect(uploads.deletePublicObject).toHaveBeenCalledWith(key);

		uploads.deletePublicObject.mockClear();
		(listingModel as any).exists.mockResolvedValue({ _id: new Types.ObjectId() }); // the owner's listing photo
		await service.deleteAccount(member);
		expect(uploads.deletePublicObject).not.toHaveBeenCalled();

		(listingModel as any).exists.mockResolvedValue(null);
		exists.mockResolvedValue(null); // not on this owner's team
		await service.deleteAccount(member);
		expect(uploads.deletePublicObject).not.toHaveBeenCalled();
	});

	it("erases the leaver's chat messages outside a tenancy, keeps a tenancy's chat, and repoints lastMessage", async () => {
		const { service, chatMessageModel, conversationModel, applicationModel, tenancyModel } = setup();
		const id = new Types.ObjectId();
		const [leasedChat, rejectedChat, directChat] = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()];
		const [leasedApp, rejectedApp] = [new Types.ObjectId(), new Types.ObjectId()];
		const remaining = new Types.ObjectId();
		chatMessageModel.distinct.mockResolvedValue([leasedChat, rejectedChat, directChat]);
		applicationModel.find.mockReturnValue(selectLean([{ _id: leasedApp, conversation: leasedChat }, { _id: rejectedApp, conversation: rejectedChat }]));
		tenancyModel.distinct.mockImplementation(async (field: string) => (field === "application" ? [leasedApp] : []));
		chatMessageModel.findOne.mockImplementation(({ conversation }: { conversation: string }) =>
			({ sort: () => selectLean(conversation === rejectedChat.toString() ? { _id: remaining } : null) }));
		await service.deleteAccount(id);
		expect(chatMessageModel.distinct).toHaveBeenCalledWith("conversation", { sender: id });
		expect(chatMessageModel.deleteMany).toHaveBeenCalledWith({ sender: id, conversation: { $in: [rejectedChat.toString(), directChat.toString()] } });
		expect(conversationModel.updateOne).toHaveBeenCalledWith({ _id: rejectedChat.toString() }, { $set: { lastMessage: remaining } });
		expect(conversationModel.updateOne).toHaveBeenCalledWith({ _id: directChat.toString() }, { $unset: { lastMessage: 1 } });
		expect(conversationModel.updateOne).not.toHaveBeenCalledWith(expect.objectContaining({ _id: leasedChat.toString() }), expect.anything());
	});

	it("sweeps a student's public folder (old avatars) but never a landlord's (listing photos); a failed sweep does not block", async () => {
		const { service, userModel, uploads } = setup();
		const id = new Types.ObjectId();
		userModel.findById.mockReturnValue(selectLean({ role: Role.LANDLORD_AGENCY }));
		await service.deleteAccount(id);
		expect(uploads.deletePublicPrefix).not.toHaveBeenCalled();
		userModel.findById.mockReturnValue(selectLean({ role: Role.STUDENT }));
		uploads.deletePublicPrefix.mockRejectedValue(new Error("AccessDenied"));
		await expect(service.deleteAccount(id)).resolves.toHaveProperty("deletedAt");
		expect(uploads.deletePublicPrefix).toHaveBeenCalledWith(id.toString());
	});

	it("erases the leaver's notifications and the previews of erased chats, before the soft delete", async () => {
		const { service, userModel, chatMessageModel, applicationModel, tenancyModel, notifications } = setup();
		const id = new Types.ObjectId();
		const [leasedChat, directChat] = [new Types.ObjectId(), new Types.ObjectId()];
		const leasedApp = new Types.ObjectId();
		chatMessageModel.distinct.mockResolvedValue([leasedChat, directChat]);
		applicationModel.find.mockReturnValue(selectLean([{ _id: leasedApp, conversation: leasedChat }]));
		tenancyModel.distinct.mockImplementation(async (field: string) => (field === "application" ? [leasedApp] : []));
		await service.deleteAccount(id);
		expect(notifications.eraseForDeletedUser).toHaveBeenCalledWith(id, [directChat.toString()]);
		expect(notifications.eraseForDeletedUser.mock.invocationCallOrder[0]).toBeLessThan(userModel.updateOne.mock.invocationCallOrder[0]);
		// No chat at all: the leaver's own notifications still go.
		notifications.eraseForDeletedUser.mockClear();
		chatMessageModel.distinct.mockResolvedValue([]);
		await service.deleteAccount(id);
		expect(notifications.eraseForDeletedUser).toHaveBeenCalledWith(id, []);
	});

	it("leaves the account untouched when erasing a file fails, so it can be retried", async () => {
		const { service, userModel, uploads } = setup();
		const id = new Types.ObjectId();
		userModel.findById.mockReturnValue(selectLean({ documents: [{ key: `private/${id.toString()}/a.pdf` }] }));
		uploads.deletePrivateObject.mockRejectedValue(new Error("S3 down"));
		await expect(service.deleteAccount(id)).rejects.toThrow("S3 down");
		expect(userModel.updateOne).not.toHaveBeenCalled();
	});
});

describe("AccountService eraseReplacedDocument", () => {
	it("erases a replaced passport file only when nothing still uses it", async () => {
		const { service, userModel, tenancyModel, messageModel, uploads } = setup();
		const id = new Types.ObjectId();
		const key = `private/${id}/0c9a1e52-8f3b-4d2e-9a1b-7c6d5e4f3a2b.pdf`;
		Object.assign(userModel, { exists: jest.fn().mockResolvedValue(null) });

		await service.eraseReplacedDocument(id, key);
		expect(uploads.deletePrivateObject).toHaveBeenCalledWith(key);
		// Any account's synced email counts, the uploader's own included: that account is not being deleted.
		expect(messageModel.distinct).toHaveBeenCalledWith("attachments.key", { "attachments.key": { $in: [key] } });

		tenancyModel.distinct.mockResolvedValueOnce([key]);
		await service.eraseReplacedDocument(id, key);
		(userModel as any).exists.mockResolvedValueOnce({ _id: id });
		await service.eraseReplacedDocument(id, key);
		await service.eraseReplacedDocument(id, undefined);
		expect(uploads.deletePrivateObject).toHaveBeenCalledTimes(1);
	});

	it("never erases a key owned by another user", async () => {
		const { service, uploads } = setup();
		const id = new Types.ObjectId();
		const other = new Types.ObjectId();
		await service.eraseReplacedDocument(id, `private/${other}/0c9a1e52-8f3b-4d2e-9a1b-7c6d5e4f3a2b.pdf`);
		expect(uploads.deletePrivateObject).not.toHaveBeenCalled();
	});

	it("erases an old-format key (no owner segment) unless another account holds it", async () => {
		const { service, userModel, uploads } = setup();
		const id = new Types.ObjectId();
		const key = "private/1700000000000-passport.pdf";
		Object.assign(userModel, { exists: jest.fn().mockResolvedValue(null) });

		await service.eraseReplacedDocument(id, key);
		expect(uploads.deletePrivateObject).toHaveBeenCalledWith(key);
		expect((userModel as any).exists).toHaveBeenCalledWith({ _id: { $ne: id }, "documents.key": key });

		uploads.deletePrivateObject.mockClear();
		(userModel as any).exists.mockImplementation((filter: any) => Promise.resolve(filter._id?.$ne ? { _id: new Types.ObjectId() } : null));
		await service.eraseReplacedDocument(id, key);
		expect(uploads.deletePrivateObject).not.toHaveBeenCalled();
	});
});

describe("AccountService eraseStaleIdentityDocuments", () => {
	const now = new Date("2026-11-20T03:00:00Z");
	const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 3_600_000);
	const found = <T>(value: T) => ({ select: () => ({ limit: () => lean(value) }) });

	function withUser(documents: object[]) {
		const ctx = setup();
		const user = { _id: new Types.ObjectId(), documents };
		ctx.userModel.find.mockReturnValue(found([user]));
		return { ...ctx, user };
	}

	it("erases an identity file shared over 30 days ago and drops its entry, keeping fresh and never-shared ones", async () => {
		const id = new Types.ObjectId();
		// Owner-scoped key format: private/<userId>/<uuid>.<ext>.
		const key = (n: string) => `private/${id}/0c9a1e52-8f3b-4d2e-9a1b-7c6d5e4f3a${n}.pdf`;
		const { service, userModel, uploads, user } = withUser([
			{ type: "PASSPORT", key: key("01"), lastSharedAt: daysAgo(31) },
			{ type: "RIGHT_TO_RENT", key: key("02"), lastSharedAt: daysAgo(29) },
			{ type: "VISA", key: key("03") },
			{ type: "PROOF_OF_FUNDS", key: key("04"), lastSharedAt: daysAgo(90) }
		]);
		user._id = id;

		await expect(service.eraseStaleIdentityDocuments(now)).resolves.toBe(1);
		const cutoff = daysAgo(30);
		expect(userModel.find).toHaveBeenCalledWith({
			documents: { $elemMatch: { type: { $in: ["PASSPORT", "IDENTIFICATION", "VISA", "RIGHT_TO_RENT"] }, lastSharedAt: { $lt: cutoff } } }
		});
		expect(uploads.deletePrivateObject.mock.calls).toEqual([[key("01")]]);
		expect(userModel.updateOne).toHaveBeenCalledWith({ _id: id }, { $pull: { documents: { type: "PASSPORT", lastSharedAt: { $lt: cutoff } } } });
		expect(userModel.updateOne).toHaveBeenCalledTimes(1);
	});

	it("tells each student once that their identity documents were erased", async () => {
		const id = new Types.ObjectId();
		const key = (n: string) => `private/${id}/0c9a1e52-8f3b-4d2e-9a1b-7c6d5e4f3a${n}.pdf`;
		const { service, user, notifications } = withUser([
			{ type: "PASSPORT", key: key("01"), lastSharedAt: daysAgo(31) },
			{ type: "VISA", key: key("02"), lastSharedAt: daysAgo(31) }
		]);
		user._id = id;

		await expect(service.eraseStaleIdentityDocuments(now)).resolves.toBe(2);
		const sent = notifications.notifyMany.mock.calls[0][0];
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({
			user: id.toString(),
			kind: "IDENTITY_DOCUMENTS_ERASED",
			title: "We deleted your identity documents",
			dedupeKey: "identity-erased:2026-11-20"
		});
	});

	it("keeps the file a tenancy still references, but still drops the passport entry", async () => {
		const id = new Types.ObjectId();
		const key = `private/${id}/0c9a1e52-8f3b-4d2e-9a1b-7c6d5e4f3a2b.pdf`;
		const { service, user, uploads, userModel, tenancyModel } = withUser([{ type: "PASSPORT", key, lastSharedAt: daysAgo(40) }]);
		user._id = id;
		tenancyModel.distinct.mockResolvedValue([key]);

		await service.eraseStaleIdentityDocuments(now);
		expect(uploads.deletePrivateObject).not.toHaveBeenCalled();
		expect(userModel.updateOne).toHaveBeenCalledTimes(1);
	});

	it("never deletes a file minted for another account", async () => {
		const { service, uploads } = withUser([{ type: "PASSPORT", key: `private/${new Types.ObjectId()}/0c9a1e52-8f3b-4d2e-9a1b-7c6d5e4f3a2b.pdf`, lastSharedAt: daysAgo(40) }]);
		await service.eraseStaleIdentityDocuments(now);
		expect(uploads.deletePrivateObject).not.toHaveBeenCalled();
	});

	it("erases an old-format file (no owner segment) that no other account holds", async () => {
		const key = "private/1700000000000-passport.pdf";
		const { service, uploads, userModel, user } = withUser([{ type: "PASSPORT", key, lastSharedAt: daysAgo(40) }]);
		Object.assign(userModel, { exists: jest.fn().mockResolvedValue(null) });
		await expect(service.eraseStaleIdentityDocuments(now)).resolves.toBe(1);
		expect(uploads.deletePrivateObject).toHaveBeenCalledWith(key);
		expect((userModel as any).exists).toHaveBeenCalledWith({ _id: { $ne: user._id }, "documents.key": key });
	});

	it("keeps an old-format file another account still holds, but drops the entry", async () => {
		const key = "private/1700000000000-passport.pdf";
		const { service, uploads, userModel } = withUser([{ type: "PASSPORT", key, lastSharedAt: daysAgo(40) }]);
		Object.assign(userModel, { exists: jest.fn().mockResolvedValue({ _id: new Types.ObjectId() }) });
		await expect(service.eraseStaleIdentityDocuments(now)).resolves.toBe(1);
		expect(uploads.deletePrivateObject).not.toHaveBeenCalled();
		expect(userModel.updateOne).toHaveBeenCalledTimes(1);
	});

	it("keeps the entry for the next run when the S3 delete fails", async () => {
		const id = new Types.ObjectId();
		const { service, user, uploads, userModel, notifications } = withUser([{ type: "PASSPORT", key: `private/${id}/0c9a1e52-8f3b-4d2e-9a1b-7c6d5e4f3a2b.pdf`, lastSharedAt: daysAgo(40) }]);
		user._id = id;
		uploads.deletePrivateObject.mockRejectedValueOnce(new Error("S3 down"));
		await expect(service.eraseStaleIdentityDocuments(now)).resolves.toBe(0);
		expect(userModel.updateOne).not.toHaveBeenCalled();
		expect(notifications.notifyMany).toHaveBeenCalledWith([]);
	});
});

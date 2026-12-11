import {
	BadRequestException,
	ForbiddenException,
} from "@nestjs/common";
import { Types } from "mongoose";
import { ConversationAccessService, visibleMessages } from "./conversation-access.service";
import { ApplicationStage } from "../application/enums/application-stage.enum";

describe("ConversationAccessService", () => {
	const conversationId = new Types.ObjectId();
	const userId = new Types.ObjectId();
	let conversationModel: { exists: jest.Mock };
	let applicationModel: { exists: jest.Mock; find: jest.Mock };
	let service: ConversationAccessService;

	beforeEach(() => {
		conversationModel = { exists: jest.fn().mockResolvedValue(null) };
		applicationModel = { exists: jest.fn().mockResolvedValue(null), find: jest.fn() };
		service = new ConversationAccessService(
			conversationModel as never,
			applicationModel as never,
		);
	});

	it("allows a user listed directly on the conversation", async () => {
		conversationModel.exists.mockResolvedValue({ _id: conversationId });

		await expect(service.assertCanAccess(
			conversationId.toString(),
			userId.toString(),
		)).resolves.toBeUndefined();
	});

	it("allows linked applicants, owners, and landlords of sent applications", async () => {
		applicationModel.exists.mockResolvedValue({ _id: new Types.ObjectId() });

		await expect(service.assertCanAccess(
			conversationId.toString(),
			userId.toString(),
		)).resolves.toBeUndefined();

		expect(applicationModel.exists).toHaveBeenCalledWith({
			conversation: conversationId,
			$or: [
				{ applicants: userId },
				{ owner: userId },
				{
					landlord: userId,
					stage: {
						$in: [
							ApplicationStage.SENT,
							ApplicationStage.ACCEPTED,
							ApplicationStage.REJECTED,
						]
					}
				},
			],
		});
	});

	it("forbids an authenticated outsider", async () => {
		await expect(service.assertCanAccess(
			conversationId.toString(),
			userId.toString(),
		)).rejects.toBeInstanceOf(ForbiddenException);
	});

	it("rejects malformed identifiers without querying the database", async () => {
		await expect(service.assertCanAccess(
			"not-an-object-id",
			userId.toString(),
		)).rejects.toBeInstanceOf(BadRequestException);
		expect(conversationModel.exists).not.toHaveBeenCalled();
		expect(applicationModel.exists).not.toHaveBeenCalled();
	});

	it("limits the history of anyone outside the household (landlord or acting team member) to sentAt", async () => {
		const sentAt = new Date("2026-05-01T10:00:00Z");
		const exec = jest.fn().mockResolvedValue([{ conversation: conversationId, sentAt }]);
		applicationModel.find.mockReturnValue({ select: () => ({ lean: () => ({ exec }) }) });

		const from = await service.historyFrom([conversationId], userId.toString());

		// No landlord match: a team member passing their own id is still cut off, not let through.
		expect(applicationModel.find).toHaveBeenCalledWith({ conversation: { $in: [conversationId] }, applicants: { $ne: userId }, owner: { $ne: userId } });
		expect(from.get(conversationId.toString())).toEqual(sentAt);
	});

	it("shows a team member nothing of a household chat that was never sent", async () => {
		const exec = jest.fn().mockResolvedValue([{ conversation: conversationId, sentAt: null }]);
		applicationModel.find.mockReturnValue({ select: () => ({ lean: () => ({ exec }) }) });

		const from = await service.historyFrom([conversationId], new Types.ObjectId().toString());

		expect(from.get(conversationId.toString())!.getTime()).toBeGreaterThan(Date.now() + 1e12);
	});

	it("builds a message filter that keeps unlimited chats whole and cuts the others", () => {
		const other = new Types.ObjectId();
		const sentAt = new Date("2026-05-01T10:00:00Z");

		expect(visibleMessages([conversationId, other], new Map())).toEqual({ conversation: { $in: [conversationId, other] } });
		expect(visibleMessages([conversationId, other], new Map([[conversationId.toString(), sentAt]]))).toEqual({
			$or: [{ conversation: { $in: [other] } }, { conversation: conversationId, createdAt: { $gte: sentAt } }]
		});
	});
});

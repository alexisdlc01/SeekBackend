import { Types } from "mongoose";
import { InboxService } from "./inbox.service";

const chain = (value: unknown) => {
	const q: any = { sort: () => q, populate: () => q, select: () => q, lean: () => q, exec: () => Promise.resolve(value) };
	return q;
};

describe("InboxService.getThread (seek thread)", () => {
	const build = (conversation: Record<string, unknown>) => {
		const messageModel = { find: jest.fn(() => chain([])), updateMany: jest.fn().mockResolvedValue({}) };
		const emailModel = { find: jest.fn(() => chain([])), updateMany: jest.fn().mockResolvedValue({}) };
		const conversationModel = { findById: jest.fn(() => chain(conversation)) };
		const access = { assertCanAccess: jest.fn().mockResolvedValue(undefined), historyFrom: jest.fn().mockResolvedValue(new Map()) };
		const notifications = { markReadByKey: jest.fn().mockResolvedValue(undefined) };
		const service = new InboxService(conversationModel as any, messageModel as any, {} as any, {} as any, {} as any, {} as any, emailModel as any, {} as any, {} as any, {} as any, access as any, {} as any, notifications as any);
		jest.spyOn(service, "listThreads").mockResolvedValue([]);
		Object.assign(service, { replyFrom: jest.fn().mockResolvedValue(null), suggestedReply: jest.fn().mockResolvedValue(null), rentSummary: jest.fn().mockResolvedValue(null) });
		return service;
	};

	it("offers the Seek reply box only while the conversation is open", async () => {
		const user = { _id: new Types.ObjectId(), name: "A", role: "STUDENT" } as any;
		const thread = `seek-${new Types.ObjectId()}`;
		expect((await build({ name: "Chat" }).getThread(user, thread)).canReplyBySeek).toBe(true);
		expect((await build({ name: "Chat", closedAt: new Date() }).getThread(user, thread)).canReplyBySeek).toBe(false);
	});

	it("frees the grouped chat notification so later messages notify again", async () => {
		const conversationId = new Types.ObjectId();
		const userId = new Types.ObjectId();
		const messageModel = { find: jest.fn(() => chain([])), updateMany: jest.fn().mockResolvedValue({}) };
		const emailModel = { find: jest.fn(() => chain([])), updateMany: jest.fn().mockResolvedValue({}) };
		const conversationModel = { findById: jest.fn(() => chain({ name: "Chat" })) };
		const access = { assertCanAccess: jest.fn().mockResolvedValue(undefined), historyFrom: jest.fn().mockResolvedValue(new Map()) };
		const notifications = { markReadByKey: jest.fn().mockResolvedValue(undefined) };
		const service = new InboxService(
			conversationModel as any,
			messageModel as any,
			{} as any,
			{} as any,
			{} as any,
			{} as any,
			emailModel as any,
			{} as any,
			{} as any,
			{} as any,
			access as any,
			{} as any,
			notifications as any
		);
		jest.spyOn(service, "listThreads").mockResolvedValue([]);
		Object.assign(service, {
			replyFrom: jest.fn().mockResolvedValue(null),
			suggestedReply: jest.fn().mockResolvedValue(null),
			rentSummary: jest.fn().mockResolvedValue(null)
		});

		await service.getThread({ _id: userId, name: "A", role: "LANDLORD_AGENCY" } as any, `seek-${conversationId}`);

		expect(notifications.markReadByKey).toHaveBeenCalledWith(userId.toString(), `message:${conversationId}`);
	});

	it("gives the landlord only the messages posted since the application was sent, and marks only those seen", async () => {
		const conversationId = new Types.ObjectId();
		const userId = new Types.ObjectId();
		const sentAt = new Date("2026-05-01T10:00:00Z");
		const messageModel = { find: jest.fn(() => chain([])), updateMany: jest.fn().mockResolvedValue({}) };
		const emailModel = { find: jest.fn(() => chain([])), updateMany: jest.fn().mockResolvedValue({}) };
		const conversationModel = { findById: jest.fn(() => chain({ name: "Chat" })) };
		const access = { assertCanAccess: jest.fn().mockResolvedValue(undefined), historyFrom: jest.fn().mockResolvedValue(new Map([[conversationId.toString(), sentAt]])) };
		const notifications = { markReadByKey: jest.fn().mockResolvedValue(undefined) };
		const service = new InboxService(conversationModel as any, messageModel as any, {} as any, {} as any, {} as any, {} as any, emailModel as any, {} as any, {} as any, {} as any, access as any, {} as any, notifications as any);
		jest.spyOn(service, "listThreads").mockResolvedValue([]);
		Object.assign(service, { replyFrom: jest.fn().mockResolvedValue(null), suggestedReply: jest.fn().mockResolvedValue(null), rentSummary: jest.fn().mockResolvedValue(null) });

		await service.getThread({ _id: userId, name: "L", role: "LANDLORD_AGENCY" } as any, `seek-${conversationId}`);

		expect(messageModel.find).toHaveBeenCalledWith({ conversation: conversationId, createdAt: { $gte: sentAt } });
		expect(messageModel.updateMany).toHaveBeenCalledWith(
			{ conversation: conversationId, createdAt: { $gte: sentAt }, sender: { $ne: userId }, seenUsers: { $ne: userId } },
			{ $addToSet: { seenUsers: userId } }
		);
	});
});

describe("InboxService.seekMeta", () => {
	it.each([
		["ENDED", "Tenants · Seek", "Landlord · Seek"],
		["PENDING_ACCEPTANCE", "Applicant · Seek", "Seek group"]
	])("labels a %s tenancy thread correctly", async (status, landlordLabel, studentLabel) => {
		const landlord = new Types.ObjectId();
		const student = new Types.ObjectId();
		const conversation = new Types.ObjectId();
		const app = { _id: new Types.ObjectId(), conversation, listing: new Types.ObjectId(), landlord, owner: student, applicants: [student] };
		const tenancy = { _id: new Types.ObjectId(), application: app._id, tenants: [student], landlord, status };
		const find = (value: unknown) => jest.fn(() => chain(value));
		const service = new InboxService({} as any, {} as any, { find: find([app]) } as any, { find: find([tenancy]) } as any, { find: find([]) } as any, { find: find([]) } as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
		const meta = (viewer: object) => (service as any).seekMeta(viewer, [conversation]).then((m: Map<string, any>) => m.get(conversation.toString()));
		expect((await meta({ _id: landlord, role: "LANDLORD_AGENCY" })).label).toBe(landlordLabel);
		expect((await meta({ _id: student, role: "STUDENT" })).label).toBe(studentLabel);
	});
});

describe("InboxService.reply by email in a Seek conversation", () => {
	it("answers the landlord, not the housemate who emailed last", async () => {
		const conversation = new Types.ObjectId();
		const fromLandlord = { _id: new Types.ObjectId(), from: "landlord@example.test", outgoing: false };
		const fromHousemate = { _id: new Types.ObjectId(), from: "housemate@example.test", outgoing: false };
		const emailModel = { findOne: jest.fn((filter: any) => chain(filter.from?.$in.includes("landlord@example.test") ? fromLandlord : fromHousemate)) };
		const byEmail = new Map([
			["landlord@example.test", { role: "LANDLORD", email: "landlord@example.test", conversationId: conversation.toString() }],
			["housemate@example.test", { role: "HOUSEHOLD", email: "housemate@example.test", conversationId: conversation.toString() }]
		]);
		const connectors = { contactBook: jest.fn().mockResolvedValue({ byEmail }), sendReply: jest.fn().mockResolvedValue(undefined) };
		const access = { assertCanAccess: jest.fn().mockResolvedValue(undefined), historyFrom: jest.fn().mockResolvedValue(new Map()) };
		const service = new InboxService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, emailModel as any, {} as any, {} as any, {} as any, access as any, connectors as any, {} as any);
		jest.spyOn(service, "getThread").mockResolvedValue(null as any);

		await service.reply({ _id: new Types.ObjectId(), name: "Maya", role: "STUDENT" } as any, `seek-${conversation}`, { text: "Hi", via: "email" } as any);
		expect(connectors.sendReply).toHaveBeenCalledWith(expect.anything(), fromLandlord, "Hi");
	});
});

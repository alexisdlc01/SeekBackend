import { ForbiddenException } from "@nestjs/common";
import { Types } from "mongoose";
import { ConversationService } from "./conversation.service";

describe("ConversationService authorization", () => {
	const conversationId = new Types.ObjectId();
	const userId = new Types.ObjectId();
	let conversationModel: {
		findById: jest.Mock;
		updateOne: jest.Mock;
		exists: jest.Mock;
	};
	let messageModel: { create: jest.Mock };
	let gateway: { emitNewMessage: jest.Mock };
	let access: { assertCanAccess: jest.Mock; historyFrom: jest.Mock };
	let notifications: { notifyMany: jest.Mock; readSince: jest.Mock };
	let readAt: Record<string, Date>;
	let service: ConversationService;

	beforeEach(() => {
		conversationModel = {
			findById: jest.fn().mockReturnValue({ populate: () => ({ lean: () => ({ exec: async () => null }) }) }),
			updateOne: jest.fn().mockResolvedValue(undefined),
			exists: jest.fn().mockResolvedValue(null),
		};
		messageModel = { create: jest.fn() };
		gateway = { emitNewMessage: jest.fn() };
		access = { assertCanAccess: jest.fn().mockResolvedValue(undefined), historyFrom: jest.fn().mockResolvedValue(new Map()) };
		readAt = {};
		notifications = {
			notifyMany: jest.fn().mockResolvedValue(undefined),
			readSince: jest.fn(async (ids: string[], _key: string, since: Date) => new Set(ids.filter(id => readAt[id] && readAt[id] >= since))),
		};
		service = new ConversationService(
			conversationModel as never,
			messageModel as never,
			gateway as never,
			access as never,
			notifications as never,
		);
	});

	it("checks membership before creating a message", async () => {
		access.assertCanAccess.mockRejectedValue(
			new ForbiddenException("You are not a member of this conversation"),
		);

		await expect(service.sendMessage(
			{ message: "Private message" },
			conversationId.toString(),
			userId.toString(),
		)).rejects.toBeInstanceOf(ForbiddenException);
		expect(messageModel.create).not.toHaveBeenCalled();
		expect(conversationModel.updateOne).not.toHaveBeenCalled();
		expect(gateway.emitNewMessage).not.toHaveBeenCalled();
	});

	it("refuses new messages in a closed conversation (application deleted)", async () => {
		conversationModel.exists.mockResolvedValue({ _id: conversationId });

		await expect(service.sendMessage(
			{ message: "Still there?" },
			conversationId.toString(),
			userId.toString(),
		)).rejects.toThrow("This conversation is closed.");
		expect(conversationModel.exists).toHaveBeenCalledWith({ _id: conversationId.toString(), closedAt: { $ne: null } });
		expect(messageModel.create).not.toHaveBeenCalled();
		expect(gateway.emitNewMessage).not.toHaveBeenCalled();
	});

	it("refuses new messages when every other member deleted their account", async () => {
		const other = new Types.ObjectId();
		conversationModel.findById.mockReturnValue({
			populate: () => ({ lean: () => ({ exec: async () => ({ users: [{ _id: userId }, { _id: other, deletedAt: new Date() }] }) }) }),
		});

		await expect(service.sendMessage(
			{ message: "Hello?" },
			conversationId.toString(),
			userId.toString(),
		)).rejects.toThrow("This conversation is closed.");
		expect(messageModel.create).not.toHaveBeenCalled();
	});

	it("checks membership before loading conversation contents", async () => {
		access.assertCanAccess.mockRejectedValue(
			new ForbiddenException("You are not a member of this conversation"),
		);

		await expect(service.getById(
			conversationId.toString(),
			userId.toString(),
		)).rejects.toBeInstanceOf(ForbiddenException);
		expect(conversationModel.findById).not.toHaveBeenCalled();
	});

	it("returns a conversation's messages newest first, as the mobile chat's inverted list expects", async () => {
		const populate = jest.fn();
		const chain = { populate, exec: jest.fn().mockResolvedValue(null) };
		populate.mockReturnValue(chain);
		conversationModel.findById.mockReturnValue(chain);

		await expect(service.getById(conversationId.toString(), userId.toString())).rejects.toThrow("no such conversation exists");
		expect(populate).toHaveBeenCalledWith(expect.objectContaining({ path: "messages", options: { sort: { createdAt: -1 } } }));
	});

	it("shows the landlord only the messages posted since the household sent the application", async () => {
		const sentAt = new Date("2026-05-01T10:00:00Z");
		access.historyFrom.mockResolvedValue(new Map([[conversationId.toString(), sentAt]]));
		const populate = jest.fn();
		const chain = { populate, exec: jest.fn().mockResolvedValue(null) };
		populate.mockReturnValue(chain);
		conversationModel.findById.mockReturnValue(chain);

		await expect(service.getById(conversationId.toString(), userId.toString())).rejects.toThrow("no such conversation exists");
		expect(access.historyFrom).toHaveBeenCalledWith([conversationId], userId.toString());
		expect(populate).toHaveBeenCalledWith(expect.objectContaining({ path: "messages", match: { createdAt: { $gte: sentAt } } }));
	});

	it("shows a student (no limit) the whole history", async () => {
		const populate = jest.fn();
		const chain = { populate, exec: jest.fn().mockResolvedValue(null) };
		populate.mockReturnValue(chain);
		conversationModel.findById.mockReturnValue(chain);

		await expect(service.getById(conversationId.toString(), userId.toString())).rejects.toThrow("no such conversation exists");
		expect(populate.mock.calls.find(([arg]) => arg?.path === "messages")[0]).not.toHaveProperty("match");
	});

	it.each(["STUDENT", "LANDLORD"])(
		"includes the %s sender's name in the live message without a conversation reload",
		async (role) => {
			const sender = {
				_id: userId,
				name: role === "LANDLORD" ? "Landlord" : "Student",
				email: "sender@example.com",
				role,
				password: "private-password-hash",
				refreshToken: "private-refresh-token",
			};
			const plainMessage = {
				_id: new Types.ObjectId(),
				sender: userId as unknown,
				conversation: conversationId,
				messageType: "Text",
				data: "Hello from another member",
				createdAt: new Date(),
				deliveredTo: [],
				seenUsers: [],
			};
			messageModel.create.mockResolvedValue({
				_id: plainMessage._id,
				populate: jest.fn().mockImplementation(async () => {
					await Promise.resolve();
					plainMessage.sender = sender;
				}),
				toObject: () => plainMessage,
			});

			await service.sendMessage(
				{ message: plainMessage.data },
				conversationId.toString(),
				userId.toString(),
			);

			expect(gateway.emitNewMessage).toHaveBeenCalledTimes(1);
			const [room, payload] = gateway.emitNewMessage.mock.calls[0];
			expect(room).toBe(conversationId.toString());
			expect(payload).toMatchObject({
				_id: plainMessage._id.toString(),
				conversation: conversationId.toString(),
				data: plainMessage.data,
				sender: { _id: userId.toString(), name: sender.name, role },
			});
			expect(payload.sender.password).toBeUndefined();
			expect(payload.sender.refreshToken).toBeUndefined();
		},
	);

	describe("message notifications", () => {
		const landlordId = new Types.ObjectId();
		const studentId = new Types.ObjectId();

		const send = (text: string, members: unknown[]) => {
			const chain = {
				populate: jest.fn().mockReturnThis(),
				lean: jest.fn().mockReturnThis(),
				exec: jest.fn().mockResolvedValue({ _id: conversationId, users: members }),
			};
			conversationModel.findById.mockReturnValue(chain);
			const plain = { _id: new Types.ObjectId(), sender: { _id: userId, name: "Alice Martin" } as unknown, conversation: conversationId, messageType: "Text", data: text, createdAt: new Date(), deliveredTo: [], seenUsers: [] };
			messageModel.create.mockResolvedValue({ ...plain, populate: jest.fn(), toObject: () => plain });
			return service.sendMessage({ message: text }, conversationId.toString(), userId.toString());
		};

		it("notifies every other member, grouped per conversation, never the sender", async () => {
			await send("Hi! Is the room still free?", [
				{ _id: userId, role: "STUDENT" },
				{ _id: landlordId, role: "LANDLORD_AGENCY" },
				{ _id: studentId, role: "STUDENT" },
			]);

			const [inputs] = notifications.notifyMany.mock.calls[0];
			expect(inputs).toHaveLength(2);
			expect(inputs[0]).toMatchObject({
				user: landlordId,
				kind: "NEW_MESSAGE",
				title: "New message from Alice Martin",
				body: "Hi! Is the room still free?",
				link: `/chat?conversation=${conversationId.toString()}`,
				dedupeKey: `message:${conversationId.toString()}`,
				dedupeUntilRead: true,
			});
			expect(inputs[0].target.mobile).toBeUndefined();
			expect(inputs[1]).toMatchObject({
				user: studentId,
				link: "/student/inbox",
				target: { kind: "CONVERSATION", screen: "conversation", mobile: `/(app)/chat/${conversationId.toString()}` },
				dedupeKey: `message:${conversationId.toString()}`,
			});
		});

		it("sends no push or email to a member who saw the thread under 2 minutes ago", async () => {
			readAt[landlordId.toString()] = new Date(Date.now() - 30_000);
			readAt[studentId.toString()] = new Date(Date.now() - 10 * 60_000);
			const thirdId = new Types.ObjectId(); // never saw it
			await send("Still there?", [
				{ _id: landlordId, role: "LANDLORD_AGENCY" },
				{ _id: studentId, role: "STUDENT" },
				{ _id: thirdId, role: "STUDENT" },
			]);

			expect(notifications.readSince.mock.calls[0][1]).toBe(`message:${conversationId.toString()}`);
			const [inputs] = notifications.notifyMany.mock.calls[0];
			expect(inputs).toHaveLength(3);
			expect(inputs[0]).toMatchObject({ user: landlordId, push: false, email: false, quiet: true });
			for (const input of inputs.slice(1)) {
				expect(input).not.toHaveProperty("push");
				expect(input).not.toHaveProperty("quiet");
				expect(input.email).toBeUndefined();
			}
		});

		it("notifies as before when the seen lookup fails", async () => {
			notifications.readSince.mockRejectedValue(new Error("db down"));
			await send("Still there?", [{ _id: landlordId, role: "LANDLORD_AGENCY" }]);
			const [[input]] = notifications.notifyMany.mock.calls[0];
			expect(input).not.toHaveProperty("push");
			expect(input.email).toBeUndefined();
		});

		it("previews at most 80 characters", async () => {
			await send("x".repeat(200), [{ _id: landlordId, role: "LANDLORD_AGENCY" }]);
			const [[input]] = notifications.notifyMany.mock.calls[0];
			expect(input.body).toHaveLength(80);
			expect(input.body.endsWith("…")).toBe(true);
		});

		it("still sends the message when the notification lookup fails", async () => {
			const open = { populate: () => ({ lean: () => ({ exec: async () => null }) }) };
			conversationModel.findById.mockImplementationOnce(() => open).mockImplementation(() => { throw new Error("db down"); });
			const plain = { _id: new Types.ObjectId(), sender: userId, conversation: conversationId, messageType: "Text", data: "hello", createdAt: new Date(), deliveredTo: [], seenUsers: [] };
			messageModel.create.mockResolvedValue({ ...plain, populate: jest.fn(), toObject: () => plain });

			await expect(service.sendMessage({ message: "hello" }, conversationId.toString(), userId.toString())).resolves.toBeUndefined();
			expect(gateway.emitNewMessage).toHaveBeenCalledTimes(1);
			expect(notifications.notifyMany).not.toHaveBeenCalled();
		});
	});
});

// Mimics a populated mongoose document: toObject() returns the plain shape,
// including populated sub-documents with fields that must not leak.
const doc = (plain: any) => ({ ...plain, toObject: () => plain });

describe("ConversationService.getAllForUser", () => {
	const me = new Types.ObjectId();
	const other = new Types.ObjectId();
	const convA = new Types.ObjectId();
	const convB = new Types.ObjectId();

	const otherUser = {
		_id: other,
		name: "Alice",
		email: "alice@example.com",
		role: "STUDENT",
		password: "$2a$10$hashedsecret",
		refreshToken: "should-not-leak",
		phone: "07000 000000",
		dateOfBirth: new Date("1980-01-01"),
		notificationPrefs: { weeklySummary: true },
		registrations: [{ kind: "HMO", number: "123" }],
		payoutBank: { last4: "1234", bankName: "Bank", verified: true },
		profilePicUrl: "https://example.test/alice.png"
	};

	const conversations = [
		doc({
			_id: convA,
			name: "Older",
			createdAt: new Date("2026-01-01T00:00:00Z"),
			groupDescription: "",
			users: [{ _id: me, name: "Me", email: "me@example.com" }, otherUser],
			lastMessage: {
				_id: new Types.ObjectId(),
				sender: otherUser,
				messageType: "Text",
				data: "hello",
				createdAt: new Date("2026-01-02T00:00:00Z"),
				conversation: convA,
				seenUsers: [],
				deliveredTo: []
			}
		}),
		doc({
			_id: convB,
			name: "Newer",
			createdAt: new Date("2026-03-01T00:00:00Z"),
			groupDescription: "",
			users: [{ _id: me, name: "Me", email: "me@example.com" }]
		})
	];

	const conversationModel = {
		find: jest.fn().mockReturnValue({
			populate: jest.fn().mockReturnThis(),
			exec: jest.fn().mockResolvedValue(conversations)
		})
	};
	const messageModel = {
		aggregate: jest.fn().mockResolvedValue([{ _id: convA, count: 3 }])
	};

	const access = { historyFrom: jest.fn().mockResolvedValue(new Map()) };
	const service = new ConversationService(
		conversationModel as never,
		messageModel as never,
		{} as never,
		access as never,
		{} as never
	);

	it("returns the user's conversations with unread counts, newest first", async () => {
		const result = await service.getAllForUser(me.toHexString());

		expect(conversationModel.find).toHaveBeenCalledWith({ users: me });
		expect(result.map(c => c.name)).toEqual(["Newer", "Older"]);
		expect(result.find(c => c.name === "Older")!.unreadCount).toBe(3);
		expect(result.find(c => c.name === "Newer")!.unreadCount).toBe(0);
		expect(result.every(c => Array.isArray(c.messages))).toBe(true);
	});

	it("only counts unseen messages sent by other people", async () => {
		await service.getAllForUser(me.toHexString());

		const [pipeline] = messageModel.aggregate.mock.calls[0];
		expect(pipeline[0].$match).toEqual({
			conversation: { $in: [convA, convB] },
			sender: { $ne: me },
			seenUsers: { $ne: me }
		});
	});

	it("hides from the landlord the unread count and preview of messages from before the application was sent", async () => {
		const sentAt = new Date("2026-01-03T00:00:00Z");
		access.historyFrom.mockResolvedValueOnce(new Map([[convA.toString(), sentAt]]));
		messageModel.aggregate.mockClear();

		const result = await service.getAllForUser(me.toHexString());

		const [pipeline] = messageModel.aggregate.mock.calls[0];
		expect(pipeline[0].$match).toEqual({
			$or: [{ conversation: { $in: [convB] } }, { conversation: convA, createdAt: { $gte: sentAt } }],
			sender: { $ne: me },
			seenUsers: { $ne: me }
		});
		expect(result.find(c => c.name === "Older")!.lastMessage).toBeUndefined();
	});

	it("strips sensitive user fields from populated members and lastMessage sender", async () => {
		const [, older] = await service.getAllForUser(me.toHexString());

		const member = older.users.find(u => u.name === "Alice") as any;
		expect(member._id).toBe(other.toHexString());
		expect(member.password).toBeUndefined();
		expect(member.refreshToken).toBeUndefined();

		const sender = older.lastMessage!.sender as any;
		expect(sender.name).toBe("Alice");
		expect(sender.password).toBeUndefined();
		expect(sender.refreshToken).toBeUndefined();
	});

	it("hides contact details, birth date, prefs and payout bank from other members", async () => {
		const [, older] = await service.getAllForUser(me.toHexString());

		for (const user of [older.users.find(u => u.name === "Alice"), older.lastMessage!.sender] as any[]) {
			expect(user).toMatchObject({ name: "Alice", role: "STUDENT", profilePicUrl: "https://example.test/alice.png" });
			for (const key of ["email", "phone", "dateOfBirth", "notificationPrefs", "registrations", "payoutBank", "payoutsConnected", "teamOf"]) {
				expect(user).not.toHaveProperty(key);
			}
		}
	});

	it("serialises message ObjectId references as the same hex ids", async () => {
		const [, older] = await service.getAllForUser(me.toHexString());

		expect(older._id).toBe(convA.toHexString());
		expect(older.lastMessage!.conversation).toBe(convA.toHexString());
		expect(older.lastMessage!.sender._id).toBe(other.toHexString());
	});
});

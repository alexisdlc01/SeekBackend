import { validate } from "class-validator";
import { Types } from "mongoose";
import { NotificationsService } from "./notifications.service";
import { NotificationKind } from "./notification-kind.enum";
import { PushTokenDto } from "./dto/push-token.dto";
import { NotificationTargetKind, notificationTarget } from "./links";

const userId = new Types.ObjectId();
const flush = () => new Promise(resolve => setImmediate(resolve));

describe("push notifications", () => {
	const realFetch = global.fetch;
	let user: { notificationPrefs?: Record<string, boolean>; pushTokens?: string[] };
	let userModel: { findById: jest.Mock; updateOne: jest.Mock; updateMany: jest.Mock };
	let notificationModel: { create: jest.Mock; updateOne: jest.Mock };
	let service: NotificationsService;
	let fetchMock: jest.Mock;

	beforeEach(() => {
		user = { pushTokens: ["ExponentPushToken[a]"] };
		userModel = {
			findById: jest.fn(() => ({ lean: () => ({ exec: async () => user }) })),
			updateOne: jest.fn(async () => ({})),
			updateMany: jest.fn(async () => ({}))
		};
		notificationModel = {
			create: jest.fn(async () => ({ _id: new Types.ObjectId("65f000000000000000000001") })),
			updateOne: jest.fn(async () => ({ upsertedCount: 0 }))
		};
		service = new NotificationsService(notificationModel as never, userModel as never, { sendNotificationEmail: jest.fn() } as never);
		fetchMock = jest.fn(async () => ({ json: async () => ({ data: [{ status: "ok" }] }) }));
		global.fetch = fetchMock as never;
	});
	afterEach(() => {
		global.fetch = realFetch;
	});

	const input = { user: userId, kind: NotificationKind.RENT_RECEIPT, title: "Paid", body: "Rent received", link: "/rent" };

	it("validates token format", async () => {
		const check = async (token: string) => (await validate(Object.assign(new PushTokenDto(), { token }))).length;
		expect(await check("ExponentPushToken[abc]")).toBe(0);
		expect(await check("ExpoPushToken[abc]")).toBe(0);
		expect(await check("abc")).toBe(1);
		expect(await check("ExponentPushToken[]")).toBe(1);
	});

	it("sends no push to a suspended account", async () => {
		user = { pushTokens: ["ExponentPushToken[a]"], suspendedAt: new Date() } as never;
		await service.notify(input as never);
		await flush();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("registers and removes a token", async () => {
		await service.addPushToken("u1", "ExponentPushToken[b]");
		// moved from another account: pulled from every other user first
		expect(userModel.updateMany).toHaveBeenCalledWith(
			{ _id: { $ne: "u1" }, pushTokens: "ExponentPushToken[b]" },
			{ $pull: { pushTokens: "ExponentPushToken[b]" } }
		);
		const pipeline = JSON.stringify(userModel.updateOne.mock.calls[0][1]);
		expect(pipeline).toContain("$filter"); // dedupe
		expect(pipeline).toContain("-10"); // cap
		expect(userModel.updateOne.mock.calls[0][0]).toEqual({ _id: "u1" });
		expect(JSON.stringify(userModel.updateOne.mock.calls[0][1])).toContain("ExponentPushToken[b]");
		await service.removePushToken("u1", "ExponentPushToken[b]");
		expect(userModel.updateOne.mock.calls[1][1]).toEqual({ $pull: { pushTokens: "ExponentPushToken[b]" } });
	});

	it("sends one push with the notification text", async () => {
		await service.notify(input);
		await flush();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe("https://exp.host/--/api/v2/push/send");
		expect(JSON.parse(init.body)).toEqual([
			{
				to: "ExponentPushToken[a]",
				title: "Paid",
				body: "Rent received",
				data: { notificationId: "65f000000000000000000001", link: "/rent" },
				sound: "default"
			}
		]);
	});

	it("opens the notified tenancy's deposit page from a deposit push", async () => {
		await service.notify({ ...input, ...notificationTarget("student", NotificationTargetKind.COMPLIANCE, "t/1") });
		await flush();
		expect(JSON.parse(fetchMock.mock.calls[0][1].body)[0].data.path).toBe("/(app)/deposit?tenancy=t%2F1");
	});

	it("opens the payment's tenancy on the rent tab from a rent push", async () => {
		await service.notify({ ...input, ...notificationTarget("student", NotificationTargetKind.PAYMENTS, "t1") });
		await flush();
		expect(JSON.parse(fetchMock.mock.calls[0][1].body)[0].data.path).toBe("/(app)/(tabs)/rent?tenancy=t1");
	});

	it("opens the notified tenancy's contract from a contract push", async () => {
		await service.notify({ ...input, ...notificationTarget("student", NotificationTargetKind.CONTRACTS, "t1") });
		await flush();
		expect(JSON.parse(fetchMock.mock.calls[0][1].body)[0].data.path).toBe("/(app)/contract?tenancy=t1");
	});

	it("opens the listing's details screen from a new-home push", async () => {
		await service.notify({ ...input, kind: NotificationKind.NEW_LISTING, ...notificationTarget("student", NotificationTargetKind.LISTING, "665f1c2e8f1b2a0012345678") });
		await flush();
		expect(JSON.parse(fetchMock.mock.calls[0][1].body)[0].data.path).toBe("/(app)/location/665f1c2e8f1b2a0012345678/details");
	});

	it("sends no push when the preference is off", async () => {
		user.notificationPrefs = { receiptEveryPayment: false };
		await service.notify(input, "receiptEveryPayment");
		await flush();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("removes DeviceNotRegistered tokens", async () => {
		fetchMock.mockResolvedValue({
			json: async () => ({ data: [{ status: "error", details: { error: "DeviceNotRegistered" } }] })
		});
		await service.notify(input);
		await flush();
		expect(userModel.updateOne).toHaveBeenCalledWith(
			{ _id: userId },
			{ $pull: { pushTokens: { $in: ["ExponentPushToken[a]"] } } }
		);
	});

	it("does not throw when fetch fails", async () => {
		fetchMock.mockRejectedValue(new Error("network"));
		const warn = jest.spyOn((service as never as { logger: { warn: () => void } }).logger, "warn").mockImplementation();
		await expect(service.notify(input)).resolves.toBe(true);
		await flush();
		expect(warn).toHaveBeenCalled();
	});

	it("stores the notification but sends no push with push: false", async () => {
		await service.notify({ ...input, push: false });
		await flush();
		expect(notificationModel.create).toHaveBeenCalledTimes(1);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("sends no push when the dedupe path creates nothing", async () => {
		await service.notify({ ...input, dedupeKey: "k" });
		await flush();
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe("grouped notifications (dedupeUntilRead)", () => {
	const realFetch = global.fetch;
	type Row = Record<string, any>;
	let rows: Row[];
	let service: NotificationsService;
	let account: { email: string; name: string; pushTokens: string[]; notificationPrefs?: Record<string, boolean> };
	let mail: { sendNotificationEmail: jest.Mock };
	let fetchMock: jest.Mock;

	// In-memory stand-in for the collection, with the unique partial { user, dedupeKey } index.
	const matches = (row: Row, filter: Row) =>
		Object.entries(filter).every(([key, value]) => {
			if (value && typeof value === "object" && "$ne" in value) return row[key] !== value.$ne;
			return String(row[key]) === String(value);
		});
	const notificationModel = {
		updateOne: jest.fn(async (filter: Row, update: Row, options?: { upsert?: boolean }) => {
			const row = rows.find(r => matches(r, filter));
			if (row) {
				for (const key of Object.keys(update.$unset ?? {})) delete row[key];
				Object.assign(row, update.$set ?? {});
				return { upsertedCount: 0, modifiedCount: 1 };
			}
			if (!options?.upsert) return { upsertedCount: 0, modifiedCount: 0 };
			const created = { _id: new Types.ObjectId(), ...filter, ...update.$setOnInsert };
			if (rows.some(r => typeof r.dedupeKey === "string" && String(r.user) === String(created.user) && r.dedupeKey === created.dedupeKey)) {
				throw Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
			}
			rows.push(created);
			return { upsertedCount: 1, upsertedId: created._id };
		}),
		findOneAndUpdate: jest.fn(async (filter: Row, update: Row) => {
			const row = rows.find(r => matches(r, filter));
			if (row) for (const key of Object.keys(update.$unset ?? {})) delete row[key];
			return row ?? null;
		}),
		create: jest.fn()
	};

	beforeEach(() => {
		rows = [];
		account = { email: "a@example.test", name: "Alice", pushTokens: ["ExponentPushToken[a]"] };
		const userModel = { findById: jest.fn(() => ({ lean: () => ({ exec: async () => account }) })) };
		mail = { sendNotificationEmail: jest.fn(async () => undefined) };
		service = new NotificationsService(notificationModel as never, userModel as never, mail as never);
		fetchMock = jest.fn(async () => ({ json: async () => ({ data: [{ status: "ok" }] }) }));
		global.fetch = fetchMock as never;
	});
	afterEach(() => {
		global.fetch = realFetch;
	});

	const message = { user: userId, kind: NotificationKind.NEW_MESSAGE, title: "New message from Alice", dedupeKey: "message:c1", dedupeUntilRead: true };

	it("stores and pushes once while unread, then again after it is read", async () => {
		expect(await service.notify(message)).toBe(true);
		expect(await service.notify(message)).toBe(false);
		await flush();
		expect(rows).toHaveLength(1);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		await service.markReadByKey(userId.toString(), "message:c1");
		expect(rows[0].readAt).toBeInstanceOf(Date);

		expect(await service.notify(message)).toBe(true);
		await flush();
		expect(rows).toHaveLength(2);
		expect(rows[0].dedupeKey).toBeUndefined();
		expect(rows[1]).toMatchObject({ dedupeKey: "message:c1", readAt: null });
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("alerts once with the first message after a silent row stored while the user was reading", async () => {
		const quiet = { ...message, push: false as const, email: false as const, quiet: true as const };
		expect(await service.notify(quiet)).toBe(true); // read 30 s ago: stored silent, no push
		expect(await service.notify(quiet)).toBe(false); // still reading: nothing
		await flush();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ silent: true, readAt: null });
		expect(fetchMock).not.toHaveBeenCalled();
		expect(mail.sendNotificationEmail).not.toHaveBeenCalled();

		await service.notify({ ...message, body: "Offer details" }); // user left: one push + email
		await flush();
		expect(rows).toHaveLength(1);
		expect(rows[0].silent).toBeUndefined();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(mail.sendNotificationEmail).toHaveBeenCalledTimes(1);

		await service.notify(message); // normal dedupe
		await flush();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(mail.sendNotificationEmail).toHaveBeenCalledTimes(1);
	});

	it("never re-sends for a row muted only by email: false from a caller that emails itself", async () => {
		await service.notify({ ...message, email: false });
		await service.notify(message);
		await flush();
		expect(rows[0]).not.toHaveProperty("silent");
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(mail.sendNotificationEmail).not.toHaveBeenCalled();
	});

	it("keeps plain dedupeKey notifications stored once, even after they are read", async () => {
		const once = { user: userId, kind: NotificationKind.PAYMENT_FAILED, title: "Autopay skipped", dedupeKey: "autopay-skipped:p1" };
		expect(await service.notify(once)).toBe(true);
		rows[0].readAt = new Date();
		expect(await service.notify(once)).toBe(false);
		await flush();
		expect(rows).toHaveLength(1);
		expect(rows[0].dedupeKey).toBe("autopay-skipped:p1");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("emails a new notification once, unless the pref or the caller turns it off", async () => {
		expect(await service.notify(message)).toBe(true);
		expect(await service.notify(message)).toBe(false); // deduplicated: no second email
		await flush();
		expect(mail.sendNotificationEmail).toHaveBeenCalledTimes(1);
		expect(mail.sendNotificationEmail).toHaveBeenCalledWith("a@example.test", "Alice", "New message from Alice", undefined, undefined);

		await service.notify({ ...message, dedupeKey: "message:c2", email: false });
		account.notificationPrefs = { emailNotifications: false };
		await service.notify({ ...message, dedupeKey: "message:c3" });
		await flush();
		expect(rows).toHaveLength(3);
		expect(fetchMock).toHaveBeenCalledTimes(3); // push still goes out
		expect(mail.sendNotificationEmail).toHaveBeenCalledTimes(1);
	});
});

describe("account deletion", () => {
	it("deletes the leaver's notifications and the chat previews of erased conversations, read or not", async () => {
		const deleteMany = jest.fn().mockResolvedValue({});
		const service = new NotificationsService({ deleteMany } as never, {} as never, {} as never);
		const chat = new Types.ObjectId().toString();
		await service.eraseForDeletedUser(userId, [chat]);
		expect(deleteMany).toHaveBeenCalledWith({ user: userId });
		expect(deleteMany).toHaveBeenCalledWith({
			kind: NotificationKind.NEW_MESSAGE,
			$or: [{ dedupeKey: { $in: [`message:${chat}`] } }, { "target.id": { $in: [chat] } }]
		});
		deleteMany.mockClear();
		await service.eraseForDeletedUser(userId, []);
		expect(deleteMany).toHaveBeenCalledTimes(1);
	});
});

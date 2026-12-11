import { Injectable, Logger, NotFoundException } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model, Types } from "mongoose";
import { Notification } from "./notification.schema";
import { NotificationKind } from "./notification-kind.enum";
import { NotificationTarget } from "./links";
import { NotificationPrefs, User } from "../users/users.schema";
import { TeamScope } from "../users/types/team-scope";
import { MailService } from "../auth/mail.service";

/** What a team member sees of the owner's notifications. Rent, payment, deposit and payout kinds are never listed. */
const TEAM_SCOPE_KINDS: Record<TeamScope, NotificationKind[]> = {
	[TeamScope.VIEWINGS_INBOX]: [NotificationKind.NEW_MESSAGE, NotificationKind.VIEWING_SCHEDULED],
	[TeamScope.APPLICATIONS]: [
		NotificationKind.NEW_MESSAGE,
		NotificationKind.VIEWING_SCHEDULED,
		NotificationKind.NEW_QUALIFIED_HOUSEHOLD,
		NotificationKind.OFFER_MADE,
		NotificationKind.OFFER_EXPIRED,
		NotificationKind.OFFER_WITHDRAWN,
		NotificationKind.APPLICATION_REJECTED,
		NotificationKind.REPORT_ACTIONED
	],
	[TeamScope.LISTINGS]: [NotificationKind.LISTING_NEEDS_CHANGES],
	[TeamScope.REPAIRS]: [NotificationKind.REPAIR_REPORTED, NotificationKind.REPAIR_UPDATED],
	[TeamScope.TENANCIES]: [
		NotificationKind.OFFER_ACCEPTED,
		NotificationKind.TENANCY_CREATED,
		NotificationKind.TENANCY_INVITE,
		NotificationKind.TENANCY_ENDED,
		NotificationKind.CONTRACT_SENT,
		NotificationKind.CONTRACT_SIGNED,
		NotificationKind.INVENTORY_RECORDED
	]
};

export function teamNotificationKinds(scopes: TeamScope[]): NotificationKind[] {
	return [...new Set(scopes.flatMap(scope => TEAM_SCOPE_KINDS[scope] ?? []))];
}

export interface NotificationInput {
	user: Types.ObjectId | string;
	kind: NotificationKind;
	title: string;
	body?: string;
	link?: string;
	target?: NotificationTarget;
	/** Same user + key is stored once, so retries and sweeps never duplicate. */
	dedupeKey?: string;
	/** With dedupeKey: once that notification is read, the next notify stores and pushes a fresh one. */
	dedupeUntilRead?: boolean;
	/** false when the caller already sends its own email for this event. */
	email?: false;
	/** false when the user is already looking at it (e.g. an open chat). */
	push?: false;
	/** With dedupeUntilRead: the user is reading, so the row is stored silent and the next non-quiet notify alerts once. */
	quiet?: true;
}

/** One unread chat notification per user and conversation. */
export function conversationDedupeKey(conversationId: { toString(): string }) {
	return `message:${conversationId.toString()}`;
}

type BooleanPref = {
	[K in keyof NotificationPrefs]: NotificationPrefs[K] extends boolean ? K : never;
}[keyof NotificationPrefs];

/** Defaults used when a user has never saved their preferences. */
const PREF_DEFAULTS: Record<BooleanPref, boolean> = {
	receiptEveryPayment: true,
	landlordEveryPayment: true,
	newQualifiedHousehold: true,
	complianceDue: true,
	weeklySummary: false,
	emailNotifications: true,
	newListingAlerts: true
};

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const MAX_PUSH_TOKENS = 10;

const TENANCY_SCOPED_MOBILE = new Set(["/(app)/(tabs)/rent", "/(app)/deposit", "/(app)/contract", "/(app)/(tabs)/my-home", "/(app)/repairs"]);

@Injectable()
export class NotificationsService {
	private readonly logger = new Logger(NotificationsService.name);

	constructor(
		@InjectModel(Notification.name)
		private readonly notificationModel: Model<Notification>,
		@InjectModel(User.name)
		private readonly userModel: Model<User>,
		private readonly mailService: MailService
	) {}

	/**
	 * Stores an in-app notification. When `pref` is given the user's
	 * notification preferences decide whether it is sent. Never throws:
	 * a failed notification must not fail the payment or action behind it.
	 */
	async notify(input: NotificationInput, pref?: BooleanPref): Promise<boolean> {
		try {
			if (pref && !(await this.allows(input.user, pref))) return false;
			const user = new Types.ObjectId(input.user.toString());
			const doc = {
				user,
				kind: input.kind,
				title: input.title,
				body: input.body,
				link: input.link,
				target: input.target,
				readAt: null,
				...(input.quiet ? { silent: true } : {})
			};
			if (input.dedupeKey) {
				if (input.dedupeUntilRead) {
					// The unique { user, dedupeKey } index holds one row per key: a read row gives its key up.
					await this.notificationModel.updateOne(
						{ user, dedupeKey: input.dedupeKey, readAt: { $ne: null } },
						{ $unset: { dedupeKey: 1 } }
					);
				}
				const result = await this.notificationModel.updateOne(
					{ user, dedupeKey: input.dedupeKey },
					{ $setOnInsert: { ...doc, dedupeKey: input.dedupeKey } },
					{ upsert: true }
				);
				if (result.upsertedCount > 0) {
					void this.push(user, input, result.upsertedId?.toString());
					void this.email(user, input);
				} else if (input.dedupeUntilRead && !input.quiet) {
					// A row stored while the user was reading: the first message after they left alerts them once.
					const muted = await this.notificationModel.findOneAndUpdate(
						{ user, dedupeKey: input.dedupeKey, readAt: null, silent: true },
						{ $unset: { silent: 1 } },
						{ projection: { _id: 1 } }
					);
					if (muted) {
						void this.push(user, input, muted._id?.toString());
						void this.email(user, input);
					}
				}
				return result.upsertedCount > 0;
			}
			const created = await this.notificationModel.create(doc);
			void this.push(user, input, created._id?.toString());
			void this.email(user, input);
			return true;
		} catch (error) {
			if ((error as { code?: number })?.code === 11000) return false;
			this.logger.warn(`Notification not stored: ${(error as Error)?.message}`);
			return false;
		}
	}

	async notifyMany(inputs: NotificationInput[], pref?: BooleanPref): Promise<void> {
		await Promise.all(inputs.map(input => this.notify(input, pref)));
	}

	async addPushToken(userId: string, token: string) {
		// A device belongs to one account: drop the token from any other user first.
		await this.userModel.updateMany(
			{ _id: { $ne: userId }, pushTokens: token },
			{ $pull: { pushTokens: token } }
		);
		// One atomic update: drop any copy, append, keep the newest MAX_PUSH_TOKENS.
		await this.userModel.updateOne({ _id: userId }, [
			{
				$set: {
					pushTokens: {
						$slice: [
							{
								$concatArrays: [
									{
										$filter: {
											input: { $ifNull: ["$pushTokens", []] },
											cond: { $ne: ["$$this", token] }
										}
									},
									[token]
								]
							},
							-MAX_PUSH_TOKENS
						]
					}
				}
			}
		]);
	}

	async removePushToken(userId: string, token: string) {
		await this.userModel.updateOne({ _id: userId }, { $pull: { pushTokens: token } });
	}

	/** Fire-and-forget Expo push; never throws. Drops tokens Expo reports as unregistered. */
	private async push(userId: Types.ObjectId, input: NotificationInput, notificationId?: string) {
		if (input.push === false) return;
		try {
			const user = await this.userModel.findById(userId, { pushTokens: 1, suspendedAt: 1, deletedAt: 1 }).lean().exec();
			if (user?.suspendedAt || user?.deletedAt) return;
			const tokens = user?.pushTokens ?? [];
			if (!tokens.length) return;
			const mobile = input.target?.mobile;
			// Tenancy-scoped screens (same set as seek-mobile TENANCY_SCOPED) open the notified tenancy, not the current one.
			const path = mobile && TENANCY_SCOPED_MOBILE.has(mobile) && input.target?.id ? `${mobile}?tenancy=${encodeURIComponent(input.target.id)}` : mobile;
			const data = { notificationId, link: input.link, path };
			const headers: Record<string, string> = {
				"Content-Type": "application/json",
				Accept: "application/json"
			};
			if (process.env.EXPO_ACCESS_TOKEN) {
				headers.Authorization = `Bearer ${process.env.EXPO_ACCESS_TOKEN}`;
			}
			// At most MAX_PUSH_TOKENS per user, well under Expo's 100-message limit.
			const response = await fetch(EXPO_PUSH_URL, {
				method: "POST",
				headers,
				body: JSON.stringify(
					tokens.map(to => ({ to, title: input.title, body: input.body, data, sound: "default" }))
				),
				signal: AbortSignal.timeout(10_000)
			});
			const json = (await response.json()) as {
				data?: { status?: string; details?: { error?: string } }[];
			};
			const dead = tokens.filter(
				(_, index) => json.data?.[index]?.details?.error === "DeviceNotRegistered"
			);
			if (dead.length) {
				await this.userModel.updateOne({ _id: userId }, { $pull: { pushTokens: { $in: dead } } });
			}
		} catch (error) {
			this.logger.warn(`Push not sent: ${(error as Error)?.message}`);
		}
	}

	/** Fire-and-forget email copy (web users get no push); never throws. */
	private async email(userId: Types.ObjectId, input: NotificationInput) {
		if (input.email === false) return;
		try {
			const user = await this.userModel
				.findById(userId, { email: 1, name: 1, notificationPrefs: 1, suspendedAt: 1, deletedAt: 1 })
				.lean()
				.exec();
			if (!user?.email || user.suspendedAt || user.deletedAt) return;
			if (user.notificationPrefs?.emailNotifications === false) return;
			await this.mailService.sendNotificationEmail(user.email, user.name || "there", input.title, input.body, input.link);
		} catch (error) {
			this.logger.warn(`Notification email not sent: ${(error as Error)?.message}`);
		}
	}

	/** `kinds` limits a team member to the owner's notifications their scopes cover. */
	async listForUser(userId: string, limit = 50, kinds?: NotificationKind[]) {
		return this.notificationModel
			.find({ user: new Types.ObjectId(userId), ...(kinds ? { kind: { $in: kinds } } : {}) }, { dedupeKey: 0, __v: 0 })
			.sort({ createdAt: -1 })
			.limit(limit)
			.lean()
			.exec();
	}

	async markRead(userId: string, notificationId: string, kinds?: NotificationKind[]) {
		const notification = await this.notificationModel
			.findOneAndUpdate(
				{ _id: notificationId, user: new Types.ObjectId(userId), ...(kinds ? { kind: { $in: kinds } } : {}) },
				[{ $set: { readAt: { $ifNull: ["$readAt", "$$NOW"] } } }],
				{ new: true, projection: { dedupeKey: 0, __v: 0 } }
			)
			.lean()
			.exec();
		if (!notification) {
			throw new NotFoundException("Notification not found.");
		}
		return notification;
	}

	/**
	 * Account deletion: the user's own notifications, and every chat preview others got from the
	 * conversations whose messages were erased. Throws, so the deletion stops and can be retried.
	 */
	async eraseForDeletedUser(userId: Types.ObjectId, erasedConversations: string[]) {
		await this.notificationModel.deleteMany({ user: userId });
		if (!erasedConversations.length) return;
		await this.notificationModel.deleteMany({
			kind: NotificationKind.NEW_MESSAGE,
			$or: [
				{ dedupeKey: { $in: erasedConversations.map(conversationDedupeKey) } },
				// A read preview gives its key up when the next message arrives, but keeps its target.
				{ "target.id": { $in: erasedConversations } }
			]
		});
	}

	/** Marks the user's unread notification with this key as read. Never throws. */
	/** Users among `userIds` whose `dedupeKey` notification was read at or after `since`. */
	async readSince(userIds: string[], dedupeKey: string, since: Date): Promise<Set<string>> {
		const rows = await this.notificationModel
			.find({ user: { $in: userIds.map(id => new Types.ObjectId(id)) }, dedupeKey, readAt: { $gte: since } }, { user: 1 })
			.lean()
			.exec();
		return new Set(rows.map(row => row.user.toString()));
	}

	async markReadByKey(userId: string, dedupeKey: string) {
		try {
			await this.notificationModel.updateOne(
				{ user: new Types.ObjectId(userId), dedupeKey, readAt: null },
				{ $set: { readAt: new Date() } }
			);
		} catch (error) {
			this.logger.warn(`Notification not marked read: ${(error as Error)?.message}`);
		}
	}

	private async allows(userId: Types.ObjectId | string, pref: BooleanPref) {
		const user = await this.userModel
			.findById(userId, { notificationPrefs: 1 })
			.lean()
			.exec();
		const value = user?.notificationPrefs?.[pref];
		return typeof value === "boolean" ? value : PREF_DEFAULTS[pref];
	}
}

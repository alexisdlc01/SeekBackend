import { ConflictException, Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { RefreshSession, User } from "./users.schema";
import { Model, Types } from "mongoose";
import { TeamScope } from "./types/team-scope";
import { Role } from "../auth/role.enum";

type CreateUserData = Pick<User, "email" | "name"> & Partial<User>;

@Injectable()
export class UsersRepository {
	constructor(@InjectModel(User.name) private readonly userModel: Model<User>) { }

	async getUserById(id: string): Promise<User | null> {
		return await this.userModel.findById(id);
	}

	/** The landlord whose team this user belongs to, with the member's scopes. */
	async findTeamOwner(userId: Types.ObjectId): Promise<{ owner: User; scopes: TeamScope[] } | null> {
		// shortcut: someone on several landlords' teams acts for the first one found; add an owner picker if that happens.
		const owner = await this.userModel
			// A suspended owner's team can no longer act for them.
			.findOne({ "team.user": userId, deletedAt: null, suspendedAt: null, role: Role.LANDLORD_AGENCY })
			.exec();
		const member = owner?.team.find(entry => entry.user?.equals(userId));
		return owner && member ? { owner, scopes: member.scopes } : null;
	}

	async getUserByEmail(email: string): Promise<User | null> {
		return await this.userModel.findOne({
			email: email.trim().toLowerCase(),
		});
	}

	async create(data: CreateUserData): Promise<User | null> {
		try {
			return await this.userModel.create(data);
		} catch (err) {
			if (err.code === 11000 && err.keyPattern?.email) {
				throw new ConflictException("Email already in use.");
			}
			return null;
		}
	}

	/**
	 * Overwrites an unverified account with a new signup in one update. Filtered on isVerified: false and on
	 * the last send time read by the caller, so a verification or a concurrent signup in between wins.
	 */
	async replaceUnverified(existing: User, data: CreateUserData): Promise<User | null> {
		const set = Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined));
		const unset: Record<string, 1> = data.otpVerificationCode ? { emailVerificationToken: 1 } : { otpVerificationCode: 1 };
		if (data.profilePicUrl === undefined) unset.profilePicUrl = 1; // the squatter's picture goes too
		return await this.userModel.findOneAndUpdate(
			{
				_id: existing._id,
				isVerified: false,
				emailVerificationLastSentAt: existing.emailVerificationLastSentAt ?? null
			},
			{
				$set: { ...set, refreshSessions: [], pushTokens: [], team: [] },
				$unset: unset
			},
			{ new: true }
		);
	}

	async createPaswordless(data: CreateUserData): Promise<User | null> {
		return await this.userModel.create(data);
	}

	async addRefreshSession(
		userId: string,
		session: RefreshSession,
		maxSessions: number
	): Promise<boolean> {
		await this.userModel.updateOne(
			{ _id: userId },
			{ $pull: { refreshSessions: { expiresAt: { $lte: new Date() } } } }
		);

		const result = await this.userModel.updateOne(
			{ _id: userId },
			{
				$push: {
					refreshSessions: {
						$each: [session],
						$slice: -maxSessions
					}
				}
			}
		);

		return result.matchedCount === 1;
	}

	async rotateRefreshSession(
		userId: string,
		sessionId: string,
		previousTokenHash: string,
		nextTokenHash: string,
		expiresAt: Date
	): Promise<boolean> {
		const updated = await this.userModel.findOneAndUpdate(
			{
				_id: userId,
				refreshSessions: {
					$elemMatch: {
						sessionId,
						tokenHash: previousTokenHash,
						expiresAt: { $gt: new Date() }
					}
				}
			},
			{
				$set: {
					"refreshSessions.$.tokenHash": nextTokenHash,
					"refreshSessions.$.previousTokenHash": previousTokenHash,
					"refreshSessions.$.expiresAt": expiresAt,
					"refreshSessions.$.lastUsedAt": new Date()
				}
			},
			{ new: true }
		);

		return updated !== null;
	}

	async removeRefreshSession(userId: string, sessionId: string): Promise<void> {
		await this.userModel.updateOne(
			{ _id: userId },
			{ $pull: { refreshSessions: { sessionId } } }
		);
	}

	async clearRefreshSessions(userId: string): Promise<void> {
		await this.userModel.updateOne(
			{ _id: userId },
			{ $set: { refreshSessions: [], pushTokens: [] } }
		);
	}

	/**
	 * Promotes a pending address to the account's real email in one atomic
	 * update, gated on the confirmation token still matching and being unexpired.
	 * All refresh sessions are dropped, since the account's identity changed.
	 *
	 * Returns "conflict" when the address was claimed by somebody else between
	 * the request and the confirmation.
	 */
	async consumeEmailChange(
		userId: string,
		pendingEmailTokenHash: string,
		newEmail: string
	): Promise<"ok" | "invalid" | "conflict"> {
		try {
			const updated = await this.userModel.findOneAndUpdate(
				{
					_id: userId,
					pendingEmailToken: pendingEmailTokenHash,
					pendingEmail: newEmail,
					pendingEmailExpires: { $gt: new Date() }
				},
				{
					$set: {
						email: newEmail,
						isVerified: true,
						refreshSessions: [],
						pushTokens: []
					},
					$unset: {
						pendingEmail: 1,
						pendingEmailToken: 1,
						pendingEmailExpires: 1,
						pendingEmailLastSentAt: 1,
						pendingEmailWindowStartedAt: 1,
						pendingEmailSendCount: 1,
						resetPasswordToken: 1,
						resetPasswordExpires: 1
					}
				}
			);

			return updated !== null ? "ok" : "invalid";
		} catch (err) {
			if (err.code === 11000 && err.keyPattern?.email) {
				return "conflict";
			}
			throw err;
		}
	}

	async consumePasswordReset(
		userId: string,
		resetTokenHash: string,
		passwordHash: string,
		dropTeam = false
	): Promise<boolean> {
		const updated = await this.userModel.findOneAndUpdate(
			{
				_id: userId,
				resetPasswordToken: resetTokenHash,
				resetPasswordExpires: { $gt: new Date() }
			},
			{
				$set: {
					password: passwordHash,
					// A consumed reset link proves the mailbox, so this also frees an
					// address squatted by an unverified signup.
					isVerified: true,
					refreshSessions: [],
					pushTokens: [],
					...(dropTeam ? { team: [] } : {})
				},
				$unset: {
					resetPasswordToken: 1,
					resetPasswordExpires: 1
				}
			}
		);

		return updated !== null;
	}
}

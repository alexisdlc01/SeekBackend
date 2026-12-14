import {
	BadRequestException,
	ConflictException,
	Injectable,
	Logger,
	NotFoundException,
	ServiceUnavailableException
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { FilterQuery, Model, Types, UpdateQuery } from "mongoose";
import { User } from "./users.schema";
import { CreateUserDto } from "./dto/create-user.dto";
import { hash } from "bcryptjs";
import { GoogleUserDto } from "../auth/dto/google-user.dto";
import { DocumentStatus, DocumentType } from "./types/document-type";
import { buildPassport, Passport } from "./passport";
import { plainToInstance } from "class-transformer";
import { UserDto } from "./dto/user.dto";
import { UsersRepository } from "./users.repository";
import { DocumentTypesDto } from "./dto/provided-docs.dto";
import { UpdateUserProfileDto } from "./dto/update-user-profile.dto";
import { Role } from "../auth/role.enum";
import { isKeyOwnedBy, publicKeyFromUrl } from "../upload/object-key";
import { erasableAvatarKey } from "./avatar-key";
import { Listing } from "../listings/listings.schema";
import { MailService } from "../auth/mail.service";
import { RequestReferenceDto } from "./dto/passport.dto";
import { ContractorDto, ContractorInputDto } from "./dto/contractor.dto";
import { PendingDocumentDto } from "./dto/pending-document.dto";
import { UploadService } from "../upload/upload.service";
import { Conversation } from "../conversation/converstaion.schema";
import { renameStudent } from "../conversation/application-chat-name";

const REFERENCE_ASK = "Could you write a short reference about them as a tenant (dates, whether rent was paid on time, how they looked after the property)? Please attach it to your reply as a PDF.";

/** Subject and ask for each request. Reference subjects contain "reference" so a connected inbox files the reply. */
const REFERENCE_EMAILS: Record<RequestReferenceDto["type"], (student: string) => { subject: string; ask: string }> = {
	[DocumentType.GUARANTOR_AGREEMENT]: student => ({
		subject: `${student} asked you to be their UK guarantor`,
		ask: `Would you be ${student}'s UK guarantor? A guarantor agrees to pay the rent if the tenant can't. If you agree, please reply with a signed guarantor letter or agreement attached as a PDF.`
	}),
	[DocumentType.LANDLORD_REFERENCE]: student => ({ subject: `Landlord reference for ${student}`, ask: REFERENCE_ASK }),
	[DocumentType.AGENT_REFERENCE]: student => ({ subject: `Letting agent reference for ${student}`, ask: REFERENCE_ASK }),
	[DocumentType.RECOMMENDATION]: student => ({
		subject: `Character reference for ${student}'s housing application`,
		ask: "Could you write a short character reference for their housing application? Please attach it to your reply as a PDF."
	})
};

@Injectable()
class UsersService {
	constructor(
		@InjectModel(User.name) private readonly userModel: Model<User>,
		private readonly userRepo: UsersRepository,
		private readonly mailService: MailService,
		private readonly uploads?: UploadService,
		@InjectModel(Conversation.name) private readonly conversationModel?: Model<Conversation>,
		@InjectModel(Listing.name) private readonly listingModel?: Model<Listing>
	) { }

	/** The stored name before a rename, so the student's application chats can follow it. */
	private async nameBefore(userId: string, name: string | undefined) {
		if (name === undefined || !this.conversationModel) return null;
		return (await this.userModel.findById(userId, { name: 1 }).lean().exec())?.name ?? null;
	}

	/** Application chats are named after the student who opened them (ApplicationService.create). */
	private async renameApplicationChats(userId: string, from: string | null, to: string) {
		if (!this.conversationModel || !from || from === to) return;
		const [filter, update] = renameStudent(from, to);
		await this.conversationModel.updateMany({ ...filter, createdBy: new Types.ObjectId(userId) }, update).exec();
	}

	private readonly logger = new Logger(UsersService.name);

	async create(data: CreateUserDto) {
		try {
			const result = await new this.userModel({
				name: data.name.trim(),
				email: data.email.trim().toLowerCase(),
				role: data.role ?? Role.STUDENT,
				profilePicUrl: data.imageUrl,
				isVerified: true,
				password: await hash(data.password, 12)
			}).save();

			return plainToInstance(UserDto, result.toObject(), {
				excludeExtraneousValues: true
			});
		} catch (err) {
			if (err.code === 11000 && err.keyPattern?.email) {
				throw new ConflictException("Email already in use.");
			}
			throw err;
		}
	}

	async createGoogleUser(data: GoogleUserDto) {
		const result = await new this.userModel({
			...data
		}).save();
		return plainToInstance(UserDto, result.toObject(), {
			excludeExtraneousValues: true
		});
	}

	async getUserById(id: string) {
		const result = await this.userRepo.getUserById(id);
		if (!result) {
			throw new NotFoundException("User not found.");
		}

		return plainToInstance(UserDto, result, {
			excludeExtraneousValues: true
		});
	}

	async getUserByEmail(email: string) {
		const result = await this.userRepo.getUserByEmail(email);
		if (!result) {
			throw new NotFoundException("User not found.");
		}
		return plainToInstance(UserDto, result, {
			excludeExtraneousValues: true
		});
	}

	async getUserForSession(userId: string, sessionId: string) {
		const user = await this.userRepo.getUserById(userId);
		const activeSession = user?.refreshSessions?.some(
			session =>
				session.sessionId === sessionId && session.expiresAt > new Date()
		);
		// Suspended too: socket revalidation goes through here, so an open socket is cut at the next check.
		if (!user || !activeSession || user.suspendedAt) {
			throw new NotFoundException("Session not found.");
		}
		return user;
	}



	async setProfilePic(url: string, user: User) {
		const before = await this.userModel.findByIdAndUpdate(
			user._id,
			{ $set: { profilePicUrl: url } },
			{ new: false, upsert: false }
		);

		if (!before) {
			throw new NotFoundException("User not found.");
		}
		await this.erasePreviousPic(String(user._id), before.profilePicUrl, url);

		return plainToInstance(UserDto, { ...before.toObject(), profilePicUrl: url }, {
			excludeExtraneousValues: true
		});
	}

	/** The replaced (or cleared) uploaded avatar is erased from S3. A Google URL is not ours; a failure only logs. */
	private async erasePreviousPic(userId: string, previous: string | undefined, next: string) {
		if (!this.uploads || (previous && publicKeyFromUrl(previous) === publicKeyFromUrl(next))) return;
		const key = await erasableAvatarKey(userId, previous, { userModel: this.userModel, listingModel: this.listingModel });
		if (!key) return;
		try {
			await this.uploads.deletePublicObject(key);
		} catch (error) {
			this.logger.warn(`Erasing previous profile picture for ${userId} failed: ${(error as Error).message}`);
		}
	}

	async setUsername(newName: string, user: User) {
		const before = await this.nameBefore(String(user._id), newName);
		const updated = await this.userModel.findByIdAndUpdate(
			user._id,
			{ $set: { name: newName } },
			{ new: true, upsert: false }
		);

		if (!updated) {
			throw new NotFoundException("User not found.");
		}
		await this.renameApplicationChats(String(user._id), before, updated.name);

		return plainToInstance(UserDto, updated.toObject(), {
			excludeExtraneousValues: true
		});
	}

	async updateProfile(userId: string, data: UpdateUserProfileDto, role?: Role) {
		const set: Record<string, unknown> = {};
		const unset: Record<string, 1> = {};
		const isLandlord = role === Role.LANDLORD_AGENCY;

		if (
			!isLandlord &&
			(data.companyName !== undefined || data.registrations !== undefined || data.postalAddress !== undefined)
		) {
			throw new BadRequestException(
				"Company name, postal address and registrations are only available to landlords."
			);
		}

		if (data.postalAddress === null) unset.postalAddress = 1;
		else if (data.postalAddress) {
			const { line1, line2, town, postcode } = data.postalAddress;
			set.postalAddress = {
				line1: line1.trim(),
				...(line2?.trim() && { line2: line2.trim() }),
				town: town.trim(),
				postcode: postcode.replace(/\s+/g, "").toUpperCase().replace(/(.{3})$/, " $1")
			};
		}

		if (data.companyName !== undefined) {
			const companyName = data.companyName.trim();
			if (companyName.length === 0) unset.companyName = 1;
			else set.companyName = companyName;
		}

		if (data.registrations !== undefined) {
			// Verification is done by Seek, so a landlord editing the list keeps
			// the verified flag only on numbers that did not change.
			const current = await this.userModel
				.findById(userId, { registrations: 1 })
				.lean()
				.exec();
			const verified = new Set(
				(current?.registrations ?? [])
					.filter(registration => registration.verified)
					.map(registration => `${registration.kind}:${registration.number}`)
			);
			set.registrations = data.registrations.map(registration => {
				const number = registration.number.trim();
				return {
					kind: registration.kind,
					number,
					pending: registration.pending === true,
					verified: verified.has(`${registration.kind}:${number}`)
				};
			});
		}

		if (data.notificationPrefs) {
			for (const [key, value] of Object.entries(data.notificationPrefs)) {
				if (value !== undefined) set[`notificationPrefs.${key}`] = value;
			}
		}

		if (data.searchCriteria) {
			// Replaced whole, unlike prefs: a field left out means "any".
			const { bedrooms, maxRentPerPerson, maxDistanceKm } = data.searchCriteria;
			set.searchCriteria = { bedrooms: bedrooms ?? [], maxRentPerPerson: maxRentPerPerson ?? null, maxDistanceKm: maxDistanceKm ?? null, savedAt: new Date() };
		}

		if (data.name !== undefined) {
			set.name = data.name.trim();
		}

		const optionalTextFields = [
			"username",
			"phone",
			"universityDetails"
		] as const;
		for (const field of optionalTextFields) {
			const value = data[field];
			if (value === undefined) continue;

			const normalized = value.trim();
			if (normalized.length === 0) {
				unset[field] = 1;
			} else {
				set[field] = field === "username"
					? normalized.toLowerCase()
					: normalized;
			}
		}

		if (data.dateOfBirth !== undefined) {
			if (data.dateOfBirth === "") {
				unset.dateOfBirth = 1;
			} else {
				set.dateOfBirth = new Date(data.dateOfBirth);
			}
		}

		const update: UpdateQuery<User> = {};
		if (Object.keys(set).length > 0) update.$set = set;
		if (Object.keys(unset).length > 0) update.$unset = unset;

		const before = await this.nameBefore(userId, set.name as string | undefined);
		try {
			const updated = await this.userModel.findByIdAndUpdate(userId, update, {
				new: true,
				runValidators: true,
				upsert: false
			});

			if (!updated) {
				throw new NotFoundException("User not found.");
			}
			await this.renameApplicationChats(userId, before, updated.name);

			return plainToInstance(UserDto, updated.toObject(), {
				excludeExtraneousValues: true
			});
		} catch (error) {
			if (error?.code === 11000) {
				if (error.keyPattern?.username) {
					throw new ConflictException("Username already in use.");
				}
				if (error.keyPattern?.email) {
					throw new ConflictException("Email already in use.");
				}
			}
			throw error;
		}
	}

	async getAllUsers() {
		const users = await this.userModel.find({}).exec();
		return users.map(user => plainToInstance(UserDto, user.toObject(), {
			excludeExtraneousValues: true
		}));
	}

	async updateUser(query: FilterQuery<User>, data: UpdateQuery<User>) {
		const update = await this.userModel.findOneAndUpdate(query, data);
		if (!update) {
			throw new NotFoundException("User not found.");
		}

		return plainToInstance(UserDto, update.toObject(), {
			excludeExtraneousValues: true
		});
	}

	async addDocument(
		userId: string,
		documentType: DocumentType,
		url: string,
		key: string,
		extras: { label?: string; expiresAt?: string } = {}
	) {
		// Document access is resolved by looking up who holds a key, so a user
		// must not be able to record a key that was issued to somebody else.
		// Only keys minted for this user by the presign endpoint are accepted.
		if (!isKeyOwnedBy(key, userId)) {
			throw new BadRequestException(
				"Document key was not issued to this account."
			);
		}
		// Personal documents are never public.
		if (!key.startsWith("private/")) {
			throw new BadRequestException("Documents must be uploaded privately.");
		}

		const previous = await this.userModel.findById(userId, { documents: 1 }).lean().exec();
		const replacedKey = previous?.documents?.find(doc => doc.type === documentType)?.key;
		const result = await this.userModel.bulkWrite([
			{
				updateOne: {
					filter: { _id: userId },
					update: { $pull: { documents: { type: documentType } } }
				}
			},
			{
				updateOne: {
					filter: { _id: userId },
					update: {
						$push: {
							documents: {
								type: documentType,
								url,
								key,
								// Every document is provided as-is: the landlord checks it through the share.
								status: DocumentStatus.PROVIDED,
								label: extras.label?.trim() || undefined,
								expiresAt: extras.expiresAt ? new Date(extras.expiresAt) : null,
								uploadedAt: new Date()
							}
						}
					}
				}
			}
		])

		if (result.matchedCount === 0) {
			throw new BadRequestException(
				`Document ${documentType} already exists`
			);
		}

		return {
			message: "Document added successfully",
			documentType,
			url,
			// The file this upload replaced, for the caller to erase once nothing else uses it.
			replacedKey: replacedKey && replacedKey !== key ? replacedKey : undefined
		};
	}

	async getPassport(userId: string): Promise<Passport> {
		const user = await this.userModel
			.findById(userId, { documents: 1, studentVerifiedAt: 1, universityEmail: 1, referenceRequests: 1 })
			.lean()
			.exec();
		if (!user) {
			throw new NotFoundException("User not found.");
		}
		return buildPassport(user.documents, new Date(), user);
	}

	async getContractors(userId: Types.ObjectId | string): Promise<ContractorDto[]> {
		const user = await this.userModel.findById(userId, { contractors: 1 }).lean().exec();
		return (user?.contractors ?? []).map(c => ({ _id: c._id.toString(), trade: c.trade, name: c.name, phone: c.phone || undefined, email: c.email || undefined }));
	}

	async setContractors(userId: Types.ObjectId | string, list: ContractorInputDto[]): Promise<ContractorDto[]> {
		const contractors = list.map(c => {
			const phone = c.phone?.trim();
			const email = c.email?.trim().toLowerCase();
			if (!phone && !email) throw new BadRequestException(`Add a phone number or an email for ${c.name.trim()}.`);
			return { trade: c.trade.trim(), name: c.name.trim(), ...(phone ? { phone } : {}), ...(email ? { email } : {}) };
		});
		await this.userModel.updateOne({ _id: userId }, { $set: { contractors } }).exec();
		return this.getContractors(userId);
	}

	/** Seek emails a guarantor or referee; the passport row reads "pending" until a document arrives. */
	async requestReference(user: User, body: RequestReferenceDto): Promise<Passport> {
		const email = body.email.trim().toLowerCase();
		if (email === user.email?.toLowerCase()) {
			throw new BadRequestException("Ask someone else: this is your own email address.");
		}
		const referee = { name: body.name.trim(), email };
		const { subject, ask } = REFERENCE_EMAILS[body.type](user.name);
		// Send first, so the passport never says "invite sent" for an email that didn't go.
		try {
			await this.mailService.sendReferenceRequest(referee, { name: user.name, email: user.email }, subject, ask);
		} catch (error) {
			this.logger.error(`Reference request email failed: ${(error as Error).message}`);
			throw new ServiceUnavailableException("We couldn't send the email. Try again in a few minutes.");
		}
		// One request per type: asking again replaces the previous one.
		await this.userModel.updateOne({ _id: user._id }, { $pull: { referenceRequests: { type: body.type } } });
		await this.userModel.updateOne({ _id: user._id }, {
			$push: { referenceRequests: { type: body.type, ...referee, requestedAt: new Date() } }
		});
		return this.getPassport(user._id.toString());
	}

	/** Monitoring only (no one acts on it): every PENDING upload, oldest first, with a short-lived signed link. */
	async listPendingDocuments(): Promise<PendingDocumentDto[]> {
		const users = await this.userModel
			.find(
				{ deletedAt: null, documents: { $elemMatch: { status: DocumentStatus.PENDING } } },
				{ name: 1, email: 1, documents: 1 }
			)
			.lean()
			.exec();
		const pending = users.flatMap(user =>
			(user.documents ?? [])
				.filter(doc => doc.status === DocumentStatus.PENDING)
				.map(doc => ({ user, doc }))
		);
		pending.sort((a, b) => new Date(a.doc.uploadedAt ?? 0).getTime() - new Date(b.doc.uploadedAt ?? 0).getTime());
		return Promise.all(
			pending.map(async ({ user, doc }) => ({
				userId: user._id.toString(),
				name: user.name ?? null,
				email: user.email,
				type: doc.type,
				uploadedAt: doc.uploadedAt ?? null,
				// Only private-bucket keys are signed; never hand out the stored public-style URL.
				url: doc.key?.startsWith("private/") && this.uploads
					? await this.uploads.getPresignedDownloadUrl(doc.key, "private", 600) // staff open these minutes after the list loads
					: null
			}))
		);
	}

	async documentTypes(user: User): Promise<DocumentTypesDto> {
		return {
			data: (user.documents ?? []).map(el => el.type),
		}
	}
}

export default UsersService

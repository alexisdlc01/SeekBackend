import {
	BadRequestException,
	ConflictException,
	ForbiddenException,
	HttpException,
	HttpStatus,
	Injectable,
	Logger,
	NotFoundException
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectModel } from "@nestjs/mongoose";
import { Model, Types } from "mongoose";
import { Contract, ContractStatus, ContractTemplateKind, DeductionResponse, DeductionStatus } from "./contract.schema";
import { CreateContractDto } from "./dto/create-contract.dto";
import { TenanciesService, TenancyLean, isTenant } from "../tenancies/tenancies.service";
import { DocumentSource, TenancyDocumentType, TenancyStatus } from "../tenancies/tenancy.enums";
import { NotificationsService } from "../notifications/notifications.service";
import { NotificationKind } from "../notifications/notification-kind.enum";
import { notificationTarget, NotificationTargetKind } from "../notifications/links";
import { PostalAddress, User } from "../users/users.schema";
import { RegistrationKind } from "../users/types/landlord-registration";
import { MailService } from "../auth/mail.service";
import { isKeyOwnedBy } from "../upload/object-key";
import { allTenantsSigned, unsignedTenants } from "./signing";
import { ContractTemplate } from "./contract-template.schema";
import { CreateContractTemplateDto } from "./dto/create-contract-template.dto";
import { Application } from "../application/application.schema";
import { ApplicationStage } from "../application/enums/application-stage.enum";
import { Tenancy } from "../tenancies/tenancy.schema";
import { Nation } from "../listings/enums/nation.enum";
import { Listing } from "../listings/listings.schema";
import {
	ContractDocument,
	ContractDocumentData,
	documentSignature,
	isValidSignature,
	renderAgreement,
	renderPrescribedInformation
} from "./contract-documents";
import { DeductionsDto, InventoryDto, RespondDeductionsDto } from "./dto/contract-extras.dto";

type Viewer = Pick<User, "_id" | "role">;
type SnapshotSigner = { user: string; name?: string; email?: string };
/** Contract.snapshot: the terms frozen at the first signature, plus signer names added when the contract became SIGNED. */
type DocumentSnapshot = Omit<ContractDocumentData, "signatures"> & { signers?: SnapshotSigner[] };
const DAY_MS = 24 * 60 * 60 * 1000;
/** The daily sweep stops after this many reminders; the landlord can still remind by hand. */
const MAX_AUTO_REMINDERS = 3;
export const MISSING_LANDLORD_CONTACT = "Add your postal address and phone number in Account before creating or sending a Seek contract.";
const TENANCY_NOT_ACTIVE = "This tenancy has ended: its contract can no longer be signed or reminded.";
// $not also matches contracts saved before the counter existed.
const UNDER_AUTO_LIMIT = { autoReminderCount: { $not: { $gte: MAX_AUTO_REMINDERS } } };
const DEDUCTIONS_TOO_EARLY = "Deposit deductions open once the tenancy has ended or every tenant has agreed or given notice for its end.";
const INVENTORY_LOCKED = "The check-in inventory can no longer change once the tenancy has ended or deposit deductions were proposed, as it is the evidence for them.";

/** Deductions are for move-out: an ENDED tenancy, or an ACTIVE one whose end is fixed. A landlord's end proposal alone does not count. */
function moveOutFixed(tenancy: Pick<TenancyLean, "status" | "endAgreedAt" | "noticeGivenAt">) {
	return tenancy.status === TenancyStatus.ENDED || (tenancy.status === TenancyStatus.ACTIVE && Boolean(tenancy.endAgreedAt || tenancy.noticeGivenAt));
}

@Injectable()
export class ContractsService {
	private readonly logger = new Logger(ContractsService.name);
	constructor(
		@InjectModel(Contract.name) private readonly contractModel: Model<Contract>,
		@InjectModel(ContractTemplate.name) private readonly templateModel: Model<ContractTemplate>,
		@InjectModel(Application.name) private readonly applicationModel: Model<Application>,
		@InjectModel(Tenancy.name) private readonly tenancyModel: Model<Tenancy>,
		@InjectModel(Listing.name) private readonly listingModel: Model<Listing>,
		private readonly tenancies: TenanciesService,
		private readonly notifications: NotificationsService,
		private readonly config: ConfigService,
		@InjectModel(User.name) private readonly userModel?: Model<User>,
		private readonly mail?: MailService
	) {}

	/** S3 keys that contracts still reference, regardless of who uploaded them. */
	async referencedDocumentKeys(keys: string[]): Promise<string[]> {
		return keys.length
			? (await this.contractModel.distinct("key", { key: { $in: keys } })).map(String)
			: [];
	}

	/** The agreement's address for notices (LTA 1987 s.48) and the prescribed information need both. Reads the tenancy's owner, never the acting team member. */
	private async assertLandlordContact(owner: Types.ObjectId) {
		const user = await this.userModel?.findById(owner, { postalAddress: 1, phone: 1 }).lean().exec();
		if (!user?.postalAddress || !user.phone) throw new ConflictException(MISSING_LANDLORD_CONTACT);
	}

	/** Drafts Seek's own agreement for the tenancy, following the law of the nation the home is in. */
	async createDefault(tenancyId: string, landlord: Viewer) {
		const tenancy = await this.tenancies.findForLandlord(tenancyId, landlord);
		const listing = await this.listingModel.findById(tenancy.listing, { nation: 1 }).lean().exec();
		const nation = listing?.nation ?? Nation.ENGLAND;
		if (nation !== Nation.ENGLAND && nation !== Nation.WALES) {
			throw new BadRequestException(
				"Seek's agreement covers homes in England and Wales. Upload your own agreement for this property."
			);
		}
		await this.assertLandlordContact(tenancy.landlord);
		const wales = nation === Nation.WALES;
		const _id = new Types.ObjectId();
		const contract = await this.contractModel.create({
			_id,
			tenancy: tenancy._id,
			landlord: tenancy.landlord,
			title: wales ? "Standard occupation contract (Wales)" : "Assured periodic tenancy agreement",
			url: this.documentUrl(_id.toString(), "agreement"),
			prescribedInformationUrl: tenancy.depositAmount ? this.documentUrl(_id.toString(), "prescribed-information") : null,
			templateKind: wales ? ContractTemplateKind.WALES_STANDARD_OCCUPATION : ContractTemplateKind.ENGLAND_ASSURED_PERIODIC,
			source: DocumentSource.SEEK,
			status: ContractStatus.DRAFT
		});
		return contract.toObject();
	}

	/** HTML of a Seek agreement or its prescribed information, for whoever holds the signed link. */
	async renderDocument(contractId: string, doc: ContractDocument, signature: string) {
		if (!isValidSignature(this.secret(), contractId, doc, signature)) {
			throw new ForbiddenException("This document link is not valid.");
		}
		const contract = await this.find(contractId);
		if (!contract.templateKind) throw new NotFoundException("This contract was uploaded, so Seek has no copy to show.");
		const live = await this.documentData(contract, contract.templateKind);
		const signatures = contract.signatures ?? [];
		const { signers: frozen = [], ...terms } = (contract.snapshot as DocumentSnapshot | null | undefined) ?? (live as DocumentSnapshot);
		const signers = await this.signers(signatures);
		const data: ContractDocumentData = {
			// A signed agreement keeps the terms it was signed on; contracts signed before snapshots existed render live.
			...terms,
			// Prescribed information is completed after signing, so deposit protection and the landlord's contact details stay live.
			// The agreement keeps the scheme it was signed on (unsigned: terms are already live).
			...(doc === "prescribed-information" && {
				landlord: { ...terms.landlord, phone: live.landlord.phone ?? terms.landlord.phone, address: live.landlord.address ?? terms.landlord.address },
				depositScheme: live.depositScheme,
				depositReference: live.depositReference,
				depositReceivedAt: live.depositReceivedAt,
				depositProtectedAt: live.depositProtectedAt
			}),
			// Names as they were when everyone signed, so a later rename or account deletion does not show here.
			signatures: signatures.map(s => {
				const signer = frozen.find(u => u.user === s.user.toString()) ?? signers.find(u => u.user === s.user.toString());
				return { name: signer?.name, email: signer?.email, signedAt: s.signedAt };
			})
		};
		return doc === "agreement" ? renderAgreement(data) : renderPrescribedInformation(data);
	}

	/** Current name and email of each signer. */
	private async signers(signatures: { user: Types.ObjectId }[]): Promise<SnapshotSigner[]> {
		if (!signatures.length || !this.userModel) return [];
		const users = await this.userModel.find({ _id: { $in: signatures.map(s => s.user) } }, { name: 1, email: 1 }).lean().exec();
		return users.map(u => ({ user: u._id.toString(), name: u.name, email: u.email }));
	}

	/** The agreement's terms from the live tenancy, listing and users, without signatures. */
	private async documentData(contract: Pick<Contract, "tenancy" | "title">, kind: ContractTemplateKind): Promise<Omit<ContractDocumentData, "signatures">> {
		const tenancy = await this.tenancyModel
			.findById(contract.tenancy)
			.populate({ path: "listing", select: "streetAddress cityTown postcodeZIP billsIncluded licenceNumber" })
			.populate({ path: "landlord", select: "name email companyName phone postalAddress registrations" })
			.populate({ path: "tenants", select: "name email phone" })
			.lean()
			.exec();
		if (!tenancy) throw new NotFoundException("Tenancy not found.");
		const listing = tenancy.listing as unknown as {
			streetAddress?: string;
			cityTown?: string;
			postcodeZIP?: string;
			billsIncluded?: boolean;
			licenceNumber?: string;
		} | null;
		const landlord = tenancy.landlord as unknown as
			| (ContractDocumentData["landlord"] & { postalAddress?: PostalAddress; registrations?: { kind: string; number: string }[] })
			| null;
		const tenants = (tenancy.tenants as unknown as ContractDocumentData["tenants"]) ?? [];
		return {
			kind,
			title: contract.title,
			landlord: landlord
				? {
					name: landlord.name,
					email: landlord.email,
					companyName: landlord.companyName,
					phone: landlord.phone,
					address: landlord.postalAddress
						? [landlord.postalAddress.line1, landlord.postalAddress.line2, landlord.postalAddress.town, landlord.postalAddress.postcode].filter(Boolean).join(", ")
						: undefined
				}
				: {},
			tenants: tenants.map(t => ({ name: t.name, email: t.email, phone: t.phone })),
			address: [listing?.streetAddress, listing?.cityTown, listing?.postcodeZIP].filter(Boolean).join(", "),
			startDate: tenancy.startDate,
			monthlyRent: tenancy.monthlyRent,
			depositAmount: tenancy.depositAmount,
			depositScheme: tenancy.depositScheme,
			depositReference: tenancy.depositReference,
			depositReceivedAt: tenancy.depositReceivedAt,
			depositProtectedAt: tenancy.depositProtectedAt,
			billsIncluded: listing?.billsIncluded,
			licenceNumber: listing?.licenceNumber,
			rentSmartWales: landlord?.registrations?.find(r => r.kind === RegistrationKind.RENT_SMART_WALES)?.number
		};
	}

	/** Records the check-in inventory and tells the tenants it is ready to check. */
	async setInventory(contractId: string, dto: InventoryDto, landlord: Viewer) {
		const contract = await this.find(contractId);
		const tenancy = await this.tenancies.findForLandlord(contract.tenancy.toString(), landlord);
		if (tenancy.status === TenancyStatus.ENDED || contract.deductions) throw new ConflictException(INVENTORY_LOCKED);
		const updated = await this.contractModel
			.findByIdAndUpdate(
				contract._id,
				{
					$set: {
						inventory: {
							items: dto.items.map(item => ({ ...item, photoUrls: item.photoUrls ?? [] })),
							recordedAt: new Date()
						}
					}
				},
				{ new: true }
			)
			.lean()
			.exec();
		await this.notifications.notifyMany(
			tenancy.tenants.map(tenant => ({
				user: tenant,
				kind: NotificationKind.INVENTORY_RECORDED,
				title: "Your check-in inventory is ready",
				body: `${dto.items.length} items recorded. Tell your landlord now if anything is missing or wrong.`,
				...notificationTarget("student", NotificationTargetKind.CONTRACTS, tenancy._id),
				dedupeKey: `inventory:${contract._id.toString()}:${updated!.inventory!.recordedAt.getTime()}`
			}))
		);
		return updated;
	}

	/**
	 * Proposes end-of-tenancy deductions from the joint deposit. They can never
	 * exceed the deposit, and every earlier answer is cleared.
	 */
	async proposeDeductions(contractId: string, dto: DeductionsDto, landlord: Viewer) {
		const contract = await this.find(contractId);
		const tenancy = await this.tenancies.findForLandlord(contract.tenancy.toString(), landlord);
		if (contract.status !== ContractStatus.SIGNED) {
			throw new BadRequestException("Deductions can only be proposed on a signed agreement.");
		}
		if (!moveOutFixed(tenancy)) throw new ConflictException(DEDUCTIONS_TOO_EARLY);
		// Only a first proposal or one after a dispute: accepted deductions are settled, open ones await the tenants.
		if (contract.deductions && contract.deductions.status !== DeductionStatus.DISPUTED) {
			throw new BadRequestException(`These deductions are already ${contract.deductions.status.toLowerCase()}.`);
		}
		// One deposit per tenancy: tenants only see the first agreement with deductions, so a second set would be hidden and could exceed the deposit.
		const elsewhere = await this.contractModel.exists({
			tenancy: contract.tenancy,
			_id: { $ne: contract._id },
			"deductions.status": { $in: Object.values(DeductionStatus) }
		});
		if (elsewhere) {
			throw new BadRequestException("Deductions were already proposed on another agreement for this tenancy. Update them there.");
		}
		const total = dto.items.reduce((sum, item) => sum + item.amount, 0);
		const deposit = tenancy.depositAmount * tenancy.tenants.length;
		if (total > deposit) {
			throw new BadRequestException(
				`Deductions total £${(total / 100).toFixed(2)}, more than the £${(deposit / 100).toFixed(2)} deposit.`
			);
		}
		const proposedAt = new Date();
		const updated = await this.contractModel
			.findByIdAndUpdate(
				contract._id,
				{ $set: { deductions: { items: dto.items, total, status: DeductionStatus.PROPOSED, responses: [], proposedAt } } },
				{ new: true }
			)
			.lean()
			.exec();
		await this.notifications.notifyMany(
			tenancy.tenants.map(tenant => ({
				user: tenant,
				kind: NotificationKind.DEPOSIT_DEDUCTIONS,
				title: total ? "Your landlord proposed deposit deductions" : "Your landlord will return the whole deposit",
				body: total
					? `£${(total / 100).toFixed(2)} from the £${(deposit / 100).toFixed(2)} deposit. Accept or dispute them in Seek.`
					: "Confirm in Seek so the scheme can release it.",
				...notificationTarget("student", NotificationTargetKind.COMPLIANCE, tenancy._id),
				dedupeKey: `deductions:${contract._id.toString()}:${proposedAt.getTime()}`
			}))
		);
		return updated;
	}

	/** A tenant accepts or disputes the deductions: one dispute settles it as DISPUTED, everyone's yes as ACCEPTED. */
	async respondToDeductions(contractId: string, dto: RespondDeductionsDto, tenant: Viewer) {
		const contract = await this.find(contractId);
		const tenancy = await this.tenancies.findForTenant(contract.tenancy.toString(), tenant);
		if (!contract.deductions) throw new BadRequestException("Your landlord has not proposed any deductions.");
		if (contract.deductions.status !== DeductionStatus.PROPOSED) {
			throw new BadRequestException(`These deductions are already ${contract.deductions.status.toLowerCase()}.`);
		}
		// A proposal made before the end (older data) can be disputed, never accepted: accepting it would settle the deposit early.
		if (dto.accept && !moveOutFixed(tenancy)) throw new ConflictException(DEDUCTIONS_TOO_EARLY);
		const responses = [
			...contract.deductions.responses.filter(response => !response.user.equals(tenant._id)),
			{ user: tenant._id, accepted: dto.accept, note: dto.note?.trim() || undefined, at: new Date() }
		];
		const updated = await this.settleDeductions(contract, tenancy, responses);
		if (!updated) throw new BadRequestException("The deductions changed. Reload and check them again.");
		return updated;
	}

	/**
	 * Saves the responses and settles the deductions: one dispute makes them DISPUTED, every live tenant's yes ACCEPTED.
	 * Null when another answer landed first.
	 */
	private async settleDeductions(
		contract: Pick<Contract, "deductions"> & { _id: Types.ObjectId },
		tenancy: TenancyLean,
		responses: DeductionResponse[]
	) {
		const deductions = contract.deductions!;
		const agreed = new Set(responses.filter(response => response.accepted).map(response => response.user.toString()));
		const live = await this.liveTenants(tenancy.tenants);
		const status = responses.some(response => !response.accepted)
			? DeductionStatus.DISPUTED
			: live.length && live.every(id => agreed.has(id.toString())) && moveOutFixed(tenancy)
				? DeductionStatus.ACCEPTED
				: DeductionStatus.PROPOSED;
		const updated = await this.contractModel
			.findOneAndUpdate(
				// Only answers to the proposal and responses this tenant saw count: a concurrent answer makes this one retry.
				{
					_id: contract._id,
					"deductions.proposedAt": deductions.proposedAt,
					"deductions.status": DeductionStatus.PROPOSED,
					"deductions.responses": deductions.responses
				},
				{ $set: { "deductions.responses": responses, "deductions.status": status } },
				{ new: true }
			)
			.lean()
			.exec();
		if (!updated) return null;
		if (status !== DeductionStatus.PROPOSED) {
			await this.notifications.notify({
				user: tenancy.landlord,
				kind: NotificationKind.DEPOSIT_DEDUCTIONS,
				title: status === DeductionStatus.ACCEPTED ? "Tenants accepted the deductions" : "A tenant disputed the deductions",
				body:
					status === DeductionStatus.ACCEPTED
						? "Ask the deposit scheme to release the deposit."
						: "Talk it through with them, or the deposit scheme's free dispute service will decide.",
				...notificationTarget("landlord", NotificationTargetKind.CONTRACTS, tenancy._id),
				dedupeKey: `deductions-${status}:${contract._id.toString()}:${deductions.proposedAt.getTime()}`
			});
		}
		return updated;
	}

	private secret() {
		const secret = this.config.get<string>("JWT_ACCESS_TOKEN_SECRET");
		if (!secret) throw new Error("JWT_ACCESS_TOKEN_SECRET is required to sign document links.");
		return secret;
	}

	private documentUrl(contractId: string, doc: ContractDocument) {
		const base = (
			this.config.get<string>("API_URL") ||
			this.config.get<string>("CONNECTORS_CALLBACK_BASE_URL") ||
			`http://localhost:${this.config.get<string>("PORT") ?? 3000}`
		).replace(/\/$/, "");
		const path = doc === "agreement" ? "document" : "prescribed-information";
		return `${base}/contracts/${contractId}/${path}?sig=${documentSignature(this.secret(), contractId, doc)}`;
	}

	async create(dto: CreateContractDto, landlord: Viewer) {
		const tenancy = await this.tenancies.findForLandlord(dto.tenancy, landlord);
		if (dto.key && !isKeyOwnedBy(dto.key, landlord._id.toString())) {
			throw new BadRequestException("Document key was not issued to this account.");
		}
		const contract = await this.contractModel.create({
			tenancy: tenancy._id,
			landlord: tenancy.landlord,
			title: dto.title.trim(),
			url: dto.url,
			key: dto.key,
			source: dto.source ?? DocumentSource.UPLOAD,
			status: ContractStatus.DRAFT
		});
		return contract.toObject();
	}

	async createTemplate(dto: CreateContractTemplateDto, landlord: Viewer) {
		if (dto.key && !isKeyOwnedBy(dto.key, landlord._id.toString())) {
			throw new BadRequestException("Document key was not issued to this account.");
		}
		const template = await this.templateModel.create({
			landlord: landlord._id,
			title: dto.title.trim(),
			url: dto.url,
			key: dto.key
		});
		return template.toObject();
	}

	async listTemplates(landlordId: string) {
		return this.templateModel
			.find({ landlord: new Types.ObjectId(landlordId) })
			.sort({ createdAt: -1 })
			.lean()
			.exec();
	}

	async deleteTemplate(id: string, landlord: Viewer): Promise<void> {
		const result = await this.templateModel
			.deleteOne({ _id: new Types.ObjectId(id), landlord: landlord._id })
			.exec();
		if (result.deletedCount === 0) throw new NotFoundException("Template not found.");
	}

	async listForTenancy(tenancyId: string, viewer: Viewer) {
		const tenancy = await this.tenancies.findForMember(tenancyId, viewer);
		// Tenants see a contract once it is sent; the landlord and their team keep the drafts.
		const sentOnly = isTenant(tenancy, viewer._id.toString()) ? { status: { $ne: ContractStatus.DRAFT } } : {};
		return this.contractModel
			.find({ tenancy: new Types.ObjectId(tenancyId), ...sentOnly })
			.populate({ path: "signatures.user", select: "name profilePicUrl" })
			.sort({ createdAt: -1 })
			.lean()
			.exec();
	}

	async listForLandlord(landlordId: string) {
		return this.contractModel
			.find({ landlord: new Types.ObjectId(landlordId) })
			.populate({
				path: "tenancy",
				select: "listing tenants startDate status",
				populate: [
					{ path: "listing", select: "propertyTitle streetAddress cityTown" },
					{ path: "tenants", select: "name profilePicUrl" }
				]
			})
			.populate({ path: "signatures.user", select: "name profilePicUrl" })
			.sort({ createdAt: -1 })
			.lean()
			.exec();
	}

	async send(contractId: string, landlord: Viewer) {
		const contract = await this.find(contractId);
		const tenancy = await this.tenancies.findForLandlord(contract.tenancy.toString(), landlord);
		if (contract.status !== ContractStatus.DRAFT) {
			throw new BadRequestException("Only a draft contract can be sent.");
		}
		// Only accepted tenants can see and sign, and they are told on send.
		if (tenancy.status !== TenancyStatus.ACTIVE) {
			throw new ConflictException("A contract can only be sent on an active tenancy: every invited student must accept it first.");
		}
		// A draft made before the rule, or after the address was cleared, must not go out without it. Uploaded agreements have no templateKind.
		if (contract.templateKind) await this.assertLandlordContact(tenancy.landlord);
		const updated = await this.contractModel
			.findOneAndUpdate(
				{ _id: contract._id, status: ContractStatus.DRAFT },
				{ $set: { status: ContractStatus.SENT, sentAt: new Date() } },
				{ new: true }
			)
			.lean()
			.exec();
		if (!updated) throw new BadRequestException("Only a draft contract can be sent.");
		await this.notifications.notifyMany(
			tenancy.tenants.map(tenant => ({
				user: tenant,
				kind: NotificationKind.CONTRACT_SENT,
				title: "Your tenancy agreement is ready to sign",
				body: contract.title,
				...notificationTarget("student", NotificationTargetKind.CONTRACTS, tenancy._id),
				dedupeKey: `contract-sent:${contract._id.toString()}`,
				email: false as const // emailContractSent below
			}))
		);
		await this.emailContractSent(tenancy.tenants, contract.title, tenancy._id);
		return updated;
	}

	/** A tenant who deleted their account stays on the tenancy as a record but can never sign or answer, so they must not block signing or deductions. */
	private async liveTenants(tenants: Types.ObjectId[]) {
		if (!this.userModel) return tenants;
		const gone = await this.userModel.find({ _id: { $in: tenants }, deletedAt: { $ne: null } }, { _id: 1 }).lean().exec();
		return tenants.filter(id => !gone.some(user => user._id.equals(id)));
	}

	/** The agreement also reaches each tenant's inbox. A mail failure never undoes the send. */
	private async emailContractSent(tenantIds: Types.ObjectId[], title: string, tenancyId: Types.ObjectId) {
		if (!this.mail || !this.userModel) return;
		const users = await this.userModel.find({ _id: { $in: tenantIds }, deletedAt: null }, { email: 1, name: 1 }).lean().exec();
		const { link } = notificationTarget("student", NotificationTargetKind.CONTRACTS, tenancyId);
		await Promise.all(
			users.map(user =>
				this.mail!.sendContractSentEmail(user.email, user.name ?? "there", title, link).catch(error =>
					this.logger.warn(`Contract email to ${user._id.toString()} failed: ${(error as Error).message}`)
				)
			)
		);
	}

	/** The landlord nudges the tenants who have not signed yet: one reminder per contract per 24 hours. */
	async remind(contractId: string, landlord: Viewer) {
		const contract = await this.find(contractId);
		const tenancy = await this.tenancies.findForLandlord(contract.tenancy.toString(), landlord);
		if (contract.status !== ContractStatus.SENT) {
			throw new BadRequestException("Only a contract waiting for signatures can be reminded.");
		}
		if (tenancy.status !== TenancyStatus.ACTIVE) throw new ConflictException(TENANCY_NOT_ACTIVE);
		// Not checked at the last signature: a tenant could not fix it and the contract would stay stuck.
		if (contract.templateKind) await this.assertLandlordContact(tenancy.landlord);
		const claimed = await this.claimReminder(contract._id, new Date(Date.now() - DAY_MS));
		if (!claimed) throw new HttpException("A reminder was already sent in the last 24 hours.", HttpStatus.TOO_MANY_REQUESTS);
		await this.emailContractSent(unsignedTenants(tenancy.tenants, claimed.signatures), contract.title, tenancy._id);
		return claimed;
	}

	/** Daily: contracts SENT over 3 days ago and not reminded in the last 72 hours, at most MAX_AUTO_REMINDERS times. The atomic claim keeps reruns idempotent. */
	async remindStale(now = new Date()) {
		const cutoff = new Date(now.getTime() - 3 * DAY_MS);
		const stale = await this.contractModel
			.find(
				{ status: ContractStatus.SENT, sentAt: { $lte: cutoff }, ...UNDER_AUTO_LIMIT, $or: [{ lastRemindedAt: null }, { lastRemindedAt: { $lte: cutoff } }] },
				{ _id: 1 }
			)
			.lean()
			.exec();
		let reminded = 0;
		for (const { _id } of stale) {
			const claimed = await this.claimReminder(_id, cutoff, now, true);
			if (!claimed) continue;
			const tenancy = await this.tenancyModel.findById(claimed.tenancy, { tenants: 1, status: 1 }).lean().exec();
			// An ended tenancy's agreement is moot: stop nudging its tenants.
			if (!tenancy || tenancy.status !== TenancyStatus.ACTIVE) continue;
			await this.emailContractSent(unsignedTenants(tenancy.tenants, claimed.signatures), claimed.title, tenancy._id);
			reminded += 1;
		}
		return reminded;
	}

	/** Stamps lastRemindedAt only if the contract is still SENT and was not reminded after `notSince`. `auto` also counts toward the sweep's limit. */
	private claimReminder(id: Types.ObjectId, notSince: Date, now = new Date(), auto = false) {
		return this.contractModel
			.findOneAndUpdate(
				{ _id: id, status: ContractStatus.SENT, ...(auto ? UNDER_AUTO_LIMIT : {}), $or: [{ lastRemindedAt: null }, { lastRemindedAt: { $lte: notSince } }] },
				{ $set: { lastRemindedAt: now }, ...(auto ? { $inc: { autoReminderCount: 1 } } : {}) },
				{ new: true }
			)
			.lean()
			.exec();
	}

	/** Every tenant and the landlord get the fully signed agreement by email. A mail failure never undoes the signature. */
	private async emailContractSigned(tenancy: Pick<Tenancy, "landlord" | "tenants"> & { _id: Types.ObjectId }, title: string) {
		if (!this.mail || !this.userModel) return;
		const landlordId = tenancy.landlord.toString();
		const users = await this.userModel
			.find({ _id: { $in: [...tenancy.tenants, tenancy.landlord] }, deletedAt: null }, { email: 1, name: 1 })
			.lean()
			.exec();
		await Promise.all(
			users.map(user => {
				const { link } =
					user._id.toString() === landlordId
						? notificationTarget("landlord", NotificationTargetKind.CONTRACTS, tenancy._id)
						: notificationTarget("student", NotificationTargetKind.CONTRACTS, tenancy._id);
				return this.mail!.sendContractSignedEmail(user.email, user.name ?? "there", title, link).catch(error =>
					this.logger.warn(`Signed-contract email to ${user._id.toString()} failed: ${(error as Error).message}`)
				);
			})
		);
	}

	async sign(contractId: string, tenant: Viewer) {
		const contract = await this.find(contractId);
		const tenancy = await this.tenancies.findForTenant(contract.tenancy.toString(), tenant);
		if (contract.status === ContractStatus.DRAFT) {
			throw new BadRequestException("The landlord has not sent this contract yet.");
		}
		if (contract.status === ContractStatus.SIGNED) {
			return contract;
		}
		if (!isTenant(tenancy, tenant._id.toString())) {
			throw new ForbiddenException("Only a tenant of this tenancy can sign.");
		}
		if (tenancy.status !== TenancyStatus.ACTIVE) throw new ConflictException(TENANCY_NOT_ACTIVE);

		const now = new Date();
		// The first signer freezes the terms, so later signers and the filed agreement show exactly what they signed.
		if (contract.templateKind && !contract.snapshot) {
			const terms = await this.documentData(contract, contract.templateKind);
			await this.contractModel
				.findOneAndUpdate({ _id: contract._id, status: ContractStatus.SENT, snapshot: null }, { $set: { snapshot: terms } })
				.lean()
				.exec();
		}
		const withSignature = await this.contractModel
			.findOneAndUpdate(
				{
					_id: contract._id,
					status: ContractStatus.SENT,
					"signatures.user": { $ne: tenant._id }
				},
				{ $push: { signatures: { user: tenant._id, signedAt: now } } },
				{ new: true }
			)
			.lean()
			.exec();
		const current = withSignature ?? (await this.find(contractId));
		return (await this.completeSigning(current, tenancy, now)) ?? this.find(contractId);
	}

	/** Flips a SENT contract to SIGNED once every live tenant has signed, then files and announces it. Null otherwise. */
	private async completeSigning(
		contract: Pick<Contract, "status" | "signatures" | "title" | "url" | "key" | "tenancy" | "templateKind" | "snapshot"> & { _id: Types.ObjectId },
		tenancy: TenancyLean,
		now = new Date()
	) {
		if (contract.status === ContractStatus.SENT && tenancy.status === TenancyStatus.ACTIVE && allTenantsSigned({ ...tenancy, tenants: await this.liveTenants(tenancy.tenants) }, contract.signatures)) {
			// Keep the terms frozen at the first signature (live only for contracts signed before that existed) and freeze signer names.
			const snapshot: DocumentSnapshot | null = contract.templateKind
				? {
					...((contract.snapshot as DocumentSnapshot | null | undefined) ?? (await this.documentData(contract, contract.templateKind))),
					signers: await this.signers(contract.signatures ?? [])
				}
				: null;
			const signed = await this.contractModel
				.findOneAndUpdate(
					{ _id: contract._id, status: ContractStatus.SENT },
					{ $set: { status: ContractStatus.SIGNED, signedAt: now, ...(snapshot && { snapshot }) } },
					{ new: true }
				)
				.lean()
				.exec();
			// Only the request that flips the status files the agreement.
			if (signed) {
				await this.tenancies.appendDocument(tenancy._id, {
					type: TenancyDocumentType.TENANCY_AGREEMENT,
					title: contract.title,
					url: contract.url,
					key: contract.key,
					source: DocumentSource.SEEK,
					confirmedByLandlord: true
				});
				await this.notifications.notify({
					user: tenancy.landlord,
					kind: NotificationKind.CONTRACT_SIGNED,
					title: "Everyone has signed",
					body: contract.title,
					...notificationTarget("landlord", NotificationTargetKind.CONTRACTS, tenancy._id),
					dedupeKey: `contract-signed:${contract._id.toString()}`,
					email: false // emailContractSigned below
				});
				await this.notifications.notifyMany(
					(await this.liveTenants(tenancy.tenants)).map(tenant => ({
						user: tenant,
						kind: NotificationKind.CONTRACT_SIGNED,
						title: "Everyone has signed",
						body: contract.title,
						...notificationTarget("student", NotificationTargetKind.CONTRACTS, tenancy._id),
						dedupeKey: `contract-signed:${contract._id.toString()}`,
						email: false as const // emailContractSigned below
					}))
				);
				// The pipeline ends here: an accepted household with a signed agreement.
				if (tenancy.application) {
					await this.applicationModel
						.updateOne(
							{ _id: tenancy.application, stage: ApplicationStage.ACCEPTED },
							{ $set: { stage: ApplicationStage.SIGNED } }
						)
						.exec();
				}
				await this.emailContractSigned(tenancy, contract.title).catch(error =>
					this.logger.warn(`Signed-contract emails for ${contract._id.toString()} failed: ${(error as Error).message}`)
				);
				return signed;
			}
		}
		return null;
	}

	/**
	 * Once a tenant deletes their account, signing and deductions stop waiting for them:
	 * re-checks their tenancies' contracts. Run after the soft delete, so nothing is sent to them.
	 */
	async settleForDeletedTenant(userId: Types.ObjectId) {
		const tenancies = await this.tenancyModel.find({ tenants: userId }).lean().exec();
		for (const tenancy of tenancies) {
			const contracts = await this.contractModel
				.find({ tenancy: tenancy._id, $or: [{ status: ContractStatus.SENT }, { "deductions.status": DeductionStatus.PROPOSED }] })
				.lean()
				.exec();
			for (const contract of contracts) {
				await this.completeSigning(contract, tenancy);
				if (contract.deductions?.status === DeductionStatus.PROPOSED) {
					await this.settleDeductions(contract, tenancy, contract.deductions.responses);
				}
			}
		}
	}

	private async find(contractId: string) {
		if (!Types.ObjectId.isValid(contractId)) throw new BadRequestException("Invalid contract id.");
		const contract = await this.contractModel.findById(contractId).lean().exec();
		if (!contract) throw new NotFoundException("Contract not found.");
		return contract;
	}
}

import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Role } from "../auth/role.enum";
import { InjectModel } from "@nestjs/mongoose";
import { Model, Types } from "mongoose";
import { Bill, BillCategory, BillSource, BillStatus } from "./bill.schema";
import { CreateBillDto } from "./dto/create-bill.dto";
import { TenanciesService } from "../tenancies/tenancies.service";
import { TenancyStatus } from "../tenancies/tenancy.enums";
import { User } from "../users/users.schema";
import { splitPence } from "./shares";

type Viewer = Pick<User, "_id" | "role"> & { name?: string };
type Allowanced = { energyAllowance?: number | null; tenants?: { toString(): string }[] };

/**
 * Energy fair-use: the tenancy's monthly allowance, scaled to the months the
 * bill covers, against what the bill used. Anything over is split between the tenants.
 */
export function allowanceFor(bill: Bill, tenancy: Allowanced) {
	// Only the landlord's bills-included energy bill counts; a housemate's "Energy" expense is not the utility.
	if (bill.category !== BillCategory.ENERGY || !bill.includedInRent || tenancy?.energyAllowance == null) return null;
	// Unknown period: a quarterly bill read as one month would show an overage that does not exist.
	if (!bill.periodStart || !bill.periodEnd) return null;
	// The period end is inclusive (a date at 00:00 or 23:59:59 of the last day): count whole calendar days.
	const day = (d: Date | string) => {
		const t = new Date(d);
		return Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate());
	};
	const start = new Date(day(bill.periodStart));
	const end = day(bill.periodEnd) + 86_400_000; // exclusive
	// Whole calendar months first (1-31 Oct and 1-30 Nov are both exactly one), then the leftover days pro rata.
	let months = 0;
	while (Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + months + 1, start.getUTCDate()) <= end) months++;
	const rest = end - Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + months, start.getUTCDate());
	const allowance = Math.round(tenancy.energyAllowance * (months + rest / 86_400_000 / 30.44));
	const used = bill.amount;
	const overage = Math.max(0, used - allowance);
	const members = (tenancy.tenants ?? []).map(id => id.toString());
	return {
		utility: bill.category,
		allowance,
		used,
		percentUsed: allowance > 0 ? Math.round((used / allowance) * 100) : used > 0 ? 100 : 0,
		overage,
		overagePerMember: splitPence(overage, members)
	};
}

@Injectable()
export class BillsService {
	constructor(
		@InjectModel(Bill.name) private readonly billModel: Model<Bill>,
		private readonly tenancies: TenanciesService
	) {}

	/** Bills for a tenancy with each tenant's share and the viewer's own share. */
	async listForTenancy(tenancyId: string, viewer: Viewer) {
		const tenancy = await this.tenancies.findForMember(tenancyId, viewer);
		const bills = await this.billModel
			.find({ tenancy: new Types.ObjectId(tenancyId), removedAt: null })
			.sort({ dueDate: -1, createdAt: -1 })
			.populate("paidBy", "name")
			.populate("addedBy", "name")
			.lean()
			.exec();
		const viewerId = viewer._id.toString();
		return bills.map(bill => this.withShares(bill, viewerId, tenancy));
	}

	async create(dto: CreateBillDto, viewer: Viewer) {
		const tenancy = await this.tenancies.findForMember(dto.tenancy, viewer);
		const tenantIds = tenancy.tenants.map(tenant => tenant.toString());
		// The landlord may still add a final bill; a former tenant may not.
		if (tenancy.status === TenancyStatus.ENDED && tenantIds.includes(viewer._id.toString())) throw new ConflictException("This tenancy has ended.");
		// Only the landlord side declares a bill covered by the rent; a tenant could otherwise fake a fair-use overage.
		if (dto.includedInRent && tenantIds.includes(viewer._id.toString())) {
			throw new ForbiddenException("Only the landlord can mark a bill as included in the rent.");
		}
		const split = dto.splitBetween?.length ? [...new Set(dto.splitBetween)] : tenantIds;
		if (split.some(id => !tenantIds.includes(id))) {
			throw new BadRequestException("A bill can only be split between tenants of this tenancy.");
		}
		// A tenant adding a manual expense has fronted it: their own share is paid in the same write.
		// Never trust a client-sent source: only the mailbox sync creates EMAIL bills, so a housemate can't pass a request off as a utility.
		const source = BillSource.MANUAL;
		const viewerId = viewer._id.toString();
		const payer = !dto.includedInRent && source === BillSource.MANUAL && tenantIds.includes(viewerId) ? viewerId : null;
		const paidShares = payer && split.includes(payer) ? [payer] : [];
		const settled = dto.includedInRent || (split.length > 0 && split.every(id => paidShares.includes(id)));
		const bill = await this.billModel.create({
			tenancy: tenancy._id,
			provider: dto.provider.trim(),
			category: dto.category,
			amount: dto.amount,
			periodStart: dto.periodStart ? new Date(dto.periodStart) : null,
			periodEnd: dto.periodEnd ? new Date(dto.periodEnd) : null,
			dueDate: dto.dueDate ? new Date(dto.dueDate) : null,
			includedInRent: dto.includedInRent ?? false,
			splitBetween: split.map(id => new Types.ObjectId(id)),
			paidBy: payer ? new Types.ObjectId(payer) : null,
			paidShares: paidShares.map(id => new Types.ObjectId(id)),
			// Bills already covered by the rent (or fronted by their only sharer) have nothing left to pay.
			status: settled ? BillStatus.PAID : BillStatus.DUE,
			paidAt: settled && !dto.includedInRent ? new Date() : null,
			source
		});
		return this.withShares({ ...bill.toObject(), paidBy: payer ? { _id: bill.paidBy, name: viewer.name } : null } as never, viewerId, tenancy);
	}

	/**
	 * A tenant who shares the bill marks only their own share as paid; the bill
	 * turns PAID once every share is. Anyone else on the tenancy (the landlord)
	 * settles the whole bill, as before.
	 */
	async markPaid(billId: string, viewer: Viewer) {
		if (!Types.ObjectId.isValid(billId)) throw new BadRequestException("Invalid bill id.");
		const bill = await this.billModel.findOne({ _id: billId, removedAt: null }).populate("paidBy", "name").lean().exec();
		if (!bill) throw new NotFoundException("Bill not found.");
		const tenancy = await this.tenancies.findForMember(bill.tenancy.toString(), viewer);
		const viewerId = viewer._id.toString();
		const sharer = !bill.includedInRent && (bill.splitBetween ?? []).some(id => id.toString() === viewerId);
		// Only the landlord (or support) settles the whole bill; a flatmate outside the split can't clear others' shares.
		const settlesAll = tenancy.landlord?.toString() === viewerId || viewer.role === Role.SUPERUSER;
		if (!sharer && !bill.includedInRent && !settlesAll) {
			throw new ForbiddenException("You are not part of this bill's split.");
		}
		let updated = sharer
			? await this.billModel
					.findOneAndUpdate({ _id: bill._id, removedAt: null }, { $addToSet: { paidShares: viewer._id } }, { new: true })
					.populate("paidBy", "name")
					.lean()
					.exec()
			: bill;
		if (!updated) throw new NotFoundException("Bill not found.");
		const paid = new Set((updated?.paidShares ?? []).map(id => id.toString()));
		const everyone = !sharer || (updated?.splitBetween ?? []).every(id => paid.has(id.toString()));
		if (everyone && updated?.status !== BillStatus.PAID) {
			updated = await this.billModel
				.findOneAndUpdate(
					{ _id: bill._id, removedAt: null },
					{ $set: { status: BillStatus.PAID, paidAt: bill.paidAt ?? new Date() } },
					{ new: true }
				)
				.populate("paidBy", "name")
				.lean()
				.exec();
			if (!updated) throw new NotFoundException("Bill not found.");
		}
		return this.withShares(updated, viewerId, tenancy);
	}

	/**
	 * Removes a wrong bill (a typo, a misread email). A tenant may remove their own fronted
	 * bill or one the mailbox sync filed, while nobody else has paid towards it.
	 */
	async remove(billId: string, viewer: Viewer) {
		const bill = await this.billModel.findOne({ _id: billId, removedAt: null }).lean().exec();
		if (!bill) throw new NotFoundException("Bill not found.");
		const tenancy = await this.tenancies.findForMember(bill.tenancy.toString(), viewer);
		const viewerId = viewer._id.toString();
		const tenantIds = tenancy.tenants.map(tenant => tenant.toString());
		const email = bill.source === BillSource.EMAIL;
		if (!tenantIds.includes(viewerId) || bill.includedInRent || (!email && bill.paidBy?.toString() !== viewerId)) {
			throw new ForbiddenException("Only the housemate who added this bill can remove it.");
		}
		const me = new Types.ObjectId(viewerId);
		const onlyMe = { $not: { $elemMatch: { $ne: me } } };
		// Same rule as canRemove, in the delete itself: a share paid meanwhile wins.
		const filter = {
			_id: bill._id,
			removedAt: null,
			includedInRent: { $ne: true },
			...(email ? { source: BillSource.EMAIL } : { paidBy: me }),
			paidShares: onlyMe,
			$or: [{ status: BillStatus.DUE }, { splitBetween: onlyMe }]
		};
		// An EMAIL bill is only hidden: fileBill's duplicate check must still find it, or a flatmate's later sync refiles it.
		const done = email
			? (await this.billModel.updateOne(filter, { $set: { removedAt: new Date() } })).modifiedCount
			: (await this.billModel.deleteOne(filter)).deletedCount;
		if (!done) throw new ConflictException("A housemate has already paid their share. Ask them to undo it first.");
		return { deleted: true };
	}

	/** Undoes the viewer's own share. Whoever fronted the bill keeps theirs: they paid it all. */
	async markUnpaid(billId: string, viewer: Viewer) {
		const bill = await this.billModel.findOne({ _id: billId, removedAt: null }).lean().exec();
		if (!bill) throw new NotFoundException("Bill not found.");
		const tenancy = await this.tenancies.findForMember(bill.tenancy.toString(), viewer);
		const viewerId = viewer._id.toString();
		if (bill.paidBy?.toString() === viewerId) throw new ForbiddenException("You paid this bill up front, so your share stays paid.");
		const me = new Types.ObjectId(viewerId);
		const updated = await this.billModel
			.findOneAndUpdate(
				{
					_id: bill._id,
					removedAt: null,
					includedInRent: { $ne: true },
					paidBy: { $ne: me },
					paidShares: me,
					// A bill the landlord settled as a whole stays settled: undoing one share would put the others back in debt.
					$or: [{ status: BillStatus.DUE }, { $expr: { $setIsSubset: ["$splitBetween", "$paidShares"] } }]
				},
				{ $pull: { paidShares: me }, $set: { status: BillStatus.DUE, paidAt: null } },
				{ new: true }
			)
			.populate("paidBy", "name")
			.populate("addedBy", "name")
			.lean()
			.exec();
		if (!updated) throw new ConflictException("Your share can't be undone.");
		return this.withShares(updated, viewerId, tenancy);
	}

	/** paidBy arrives populated with the payer's name; the API returns the id plus paidByName. */
	private withShares(bill: Bill, viewerId: string, tenancy?: Allowanced) {
		const payer = bill.paidBy as unknown as { _id?: Types.ObjectId; name?: string } | Types.ObjectId | null;
		const payerId = payer && "_id" in payer && payer._id ? payer._id : (payer as Types.ObjectId | null);
		const people = (bill.splitBetween ?? []).map(id => id.toString());
		const paid = new Set((bill.paidShares ?? []).map(id => id.toString()));
		// A bill marked PAID before per-share tracking counts as settled for everyone.
		const settled = (user: string) => bill.includedInRent || bill.status === BillStatus.PAID || paid.has(user);
		const shares = (bill.includedInRent ? people.map(user => ({ user, amount: 0 })) : splitPence(bill.amount, people)).map(
			share => ({ ...share, paid: settled(share.user) })
		);
		const others = (ids?: { toString(): string }[]) => (ids ?? []).some(id => id.toString() !== viewerId);
		const tenant = (tenancy?.tenants ?? []).some(id => id.toString() === viewerId);
		const adder = bill.addedBy as unknown as { _id?: Types.ObjectId; name?: string } | Types.ObjectId | null;
		return {
			...bill,
			addedBy: adder && "_id" in adder && adder._id ? adder._id.toString() : (adder?.toString() ?? null),
			addedByName: (adder && "name" in adder ? adder.name : null) ?? null,
			paidBy: payerId ? payerId.toString() : null,
			paidByName: (payer && "name" in payer ? payer.name : null) ?? null,
			shares,
			myShare: shares.find(share => share.user === viewerId)?.amount ?? 0,
			myPaid: settled(viewerId),
			// Mirrors the filters in remove() and markUnpaid().
			canRemove:
				tenant &&
				!bill.includedInRent &&
				(bill.source === BillSource.EMAIL || payerId?.toString() === viewerId) &&
				!others(bill.paidShares) &&
				(bill.status === BillStatus.DUE || !others(bill.splitBetween)),
			canUndo:
				!bill.includedInRent &&
				payerId?.toString() !== viewerId &&
				paid.has(viewerId) &&
				(bill.status === BillStatus.DUE || people.every(user => paid.has(user))),
			allowance: tenancy ? allowanceFor(bill, tenancy) : null
		};
	}
}

import { ConflictException, ForbiddenException } from "@nestjs/common";
import { Types } from "mongoose";
import { BillsService, allowanceFor } from "./bills.service";
import { BillSource, BillStatus } from "./bill.schema";

const lean = <T>(value: T) => ({
	populate() {
		return this;
	},
	lean: () => ({ exec: () => Promise.resolve(value) })
});

describe("BillsService.markPaid", () => {
	const maya = new Types.ObjectId();
	const tom = new Types.ObjectId();
	const landlord = new Types.ObjectId();
	const base = {
		_id: new Types.ObjectId(),
		tenancy: new Types.ObjectId(),
		amount: 3001,
		includedInRent: false,
		splitBetween: [maya, tom],
		paidShares: [] as Types.ObjectId[],
		status: BillStatus.DUE,
		paidAt: null
	};

	function setup(bill: typeof base) {
		let stored = { ...bill };
		const billModel = {
			findOne: jest.fn(() => lean(stored)),
			findOneAndUpdate: jest.fn((_filter, update: any) => {
				if (update.$addToSet) stored = { ...stored, paidShares: [...stored.paidShares, update.$addToSet.paidShares] };
				if (update.$set) stored = { ...stored, ...update.$set };
				return lean(stored);
			})
		};
		const service = new BillsService(billModel as any, { findForMember: jest.fn().mockResolvedValue({ landlord }) } as any);
		return { service, billModel };
	}

	it("marks only the caller's share, then the whole bill once everyone has paid", async () => {
		const { service } = setup(base);
		const first = await service.markPaid(base._id.toString(), { _id: maya } as any);
		expect(first.status).toBe(BillStatus.DUE);
		expect(first.myPaid).toBe(true);
		expect(first.shares.map(share => [share.amount, share.paid])).toEqual([
			[1501, true],
			[1500, false]
		]);

		const second = await service.markPaid(base._id.toString(), { _id: tom } as any);
		expect(second.status).toBe(BillStatus.PAID);
		expect(second.shares.every(share => share.paid)).toBe(true);
	});

	it("lets the landlord settle the whole bill", async () => {
		const { service } = setup(base);
		const result = await service.markPaid(base._id.toString(), { _id: landlord } as any);
		expect(result.status).toBe(BillStatus.PAID);
		expect(result.myPaid).toBe(true);
	});

	it("refuses a flatmate outside the split", async () => {
		const { service, billModel } = setup(base);
		await expect(service.markPaid(base._id.toString(), { _id: new Types.ObjectId() } as any)).rejects.toBeInstanceOf(ForbiddenException);
		expect(billModel.findOneAndUpdate).not.toHaveBeenCalled();
	});
});

describe("BillsService.create", () => {
	const maya = new Types.ObjectId();
	const tom = new Types.ObjectId();
	const tenancy = { _id: new Types.ObjectId(), tenants: [maya, tom] };

	function setup() {
		const billModel = {
			create: jest.fn((doc: any) => Promise.resolve({ ...doc, toObject: () => ({ ...doc }) }))
		};
		const service = new BillsService(billModel as any, { findForMember: jest.fn().mockResolvedValue(tenancy) } as any);
		return { service, billModel };
	}

	it("records the tenant who fronted a shared extra and marks their share paid in the same write", async () => {
		const { service, billModel } = setup();
		const view = await service.create(
			{ tenancy: tenancy._id.toString(), provider: "Cleaner", category: "OTHER" as any, amount: 6000 },
			{ _id: tom, name: "Tom" } as any
		);
		expect(billModel.create).toHaveBeenCalledTimes(1);
		expect(view.paidBy).toBe(tom.toString());
		expect(view.paidByName).toBe("Tom");
		expect(view.status).toBe(BillStatus.DUE);
		expect(view.shares.map(share => [share.user, share.amount, share.paid])).toEqual([
			[maya.toString(), 3000, false],
			[tom.toString(), 3000, true]
		]);
	});

	it("ignores a client-sent EMAIL source: stored MANUAL with the sender as payer", async () => {
		const { service, billModel } = setup();
		const view = await service.create(
			{ tenancy: tenancy._id.toString(), provider: "Octopus", category: "ENERGY" as any, amount: 6000, source: "EMAIL" as any },
			{ _id: maya, name: "Maya" } as any
		);
		expect(billModel.create).toHaveBeenCalledWith(expect.objectContaining({ source: "MANUAL", paidBy: maya }));
		expect(view.paidBy).toBe(maya.toString());
	});

	it("refuses a former tenant's bill on an ended tenancy (409), but the landlord can still add a final one", async () => {
		const landlord = new Types.ObjectId();
		const ended = { ...tenancy, landlord, status: "ENDED" };
		const billModel = { create: jest.fn((doc: any) => Promise.resolve({ ...doc, toObject: () => ({ ...doc }) })) };
		const service = new BillsService(billModel as any, { findForMember: jest.fn().mockResolvedValue(ended) } as any);
		const dto = { tenancy: tenancy._id.toString(), provider: "Octopus", category: "ENERGY" as any, amount: 6000 };
		await expect(service.create(dto, { _id: maya } as any)).rejects.toThrow("This tenancy has ended.");
		expect(billModel.create).not.toHaveBeenCalled();
		await service.create(dto, { _id: landlord } as any);
		expect(billModel.create).toHaveBeenCalledTimes(1);
	});
});

describe("BillsService energy allowance", () => {
	it("reports allowance, usage and the overage split between the tenants", async () => {
		const tenants = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()];
		const tenancyId = new Types.ObjectId();
		const energy = {
			_id: new Types.ObjectId(),
			tenancy: tenancyId,
			category: "ENERGY",
			amount: 21401,
			periodStart: new Date("2026-10-01"),
			periodEnd: new Date("2026-10-31"),
			includedInRent: true,
			splitBetween: tenants,
			paidShares: [],
			status: BillStatus.PAID
		};
		const water = { ...energy, _id: new Types.ObjectId(), category: "WATER", amount: 4000 };
		const billModel = { find: jest.fn(() => ({ sort: () => lean([energy, water]) })) };
		const service = new BillsService(billModel as any, {
			findForMember: jest.fn().mockResolvedValue({ _id: tenancyId, tenants, energyAllowance: 20000 })
		} as any);

		const [energyView, waterView] = await service.listForTenancy(tenancyId.toString(), { _id: tenants[0] } as any);
		expect(energyView.allowance).toEqual({
			utility: "ENERGY",
			allowance: 20000,
			used: 21401,
			percentUsed: 107,
			overage: 1401,
			overagePerMember: tenants.map((user, index) => ({ user: user.toString(), amount: index === 0 ? 351 : 350 }))
		});
		expect(waterView.allowance).toBeNull();
	});

	it("shows 100% used and the whole bill as overage when the energy allowance is £0", () => {
		const bill = {
			category: "ENERGY",
			amount: 5000,
			includedInRent: true,
			periodStart: new Date("2026-10-01"),
			periodEnd: new Date("2026-10-31"),
			splitBetween: [],
			paidShares: []
		} as any;
		expect(allowanceFor(bill, { energyAllowance: 0, tenants: [] })).toMatchObject({ percentUsed: 100, overage: 5000 });
	});

	it("computes no allowance for a bill whose period is unknown (a quarterly bill is not one month)", () => {
		const bill = { category: "ENERGY", amount: 17000, includedInRent: true, periodStart: null, periodEnd: null } as any;
		expect(allowanceFor(bill, { energyAllowance: 6000, tenants: [] })).toBeNull();
		const quarter = { ...bill, periodStart: new Date("2026-10-01"), periodEnd: new Date("2026-12-31T23:59:59Z") };
		expect(allowanceFor(quarter, { energyAllowance: 6000, tenants: [] })).toMatchObject({ allowance: 18000, overage: 0 });
	});

	it("scales the allowance by the real days: a 44-day bill, a single full month, a quarter", () => {
		const base = { category: "ENERGY", includedInRent: true, splitBetween: [], paidShares: [] } as any;
		const t = { energyAllowance: 10000, tenants: [] };
		const at = (a: string, b: string, amount = 14500) => allowanceFor({ ...base, amount, periodStart: new Date(a), periodEnd: new Date(b) }, t);
		// 18 Sep to 31 Oct: 1 month + 14 days, not "1 month"
		expect(at("2026-09-18", "2026-10-31")).toMatchObject({ allowance: 14599, overage: 0 });
		expect(at("2026-10-01", "2026-10-31T23:59:59Z")?.allowance).toBe(10000);
		expect(at("2026-11-01", "2026-11-30")?.allowance).toBe(10000);
		expect(at("2026-10-01", "2026-12-31T23:59:59Z")?.allowance).toBe(30000);
		// a 46-day bill is 1.53 months, not rounded up to 2
		expect(at("2026-09-18", "2026-11-02", 18000)).toMatchObject({ allowance: 15256, overage: 2744 });
	});

	it("ignores a housemate's manual Energy expense", () => {
		const expense = { category: "ENERGY", amount: 5000, includedInRent: false } as any;
		expect(allowanceFor(expense, { energyAllowance: 20000, tenants: [] })).toBeNull();
	});
});

describe("BillsService.create includedInRent", () => {
	const tom = new Types.ObjectId();
	const landlord = new Types.ObjectId();
	const tenancy = { _id: new Types.ObjectId(), tenants: [tom], landlord, status: "ACTIVE" };
	const dto = { tenancy: tenancy._id.toString(), provider: "Octopus", category: "ENERGY", amount: 50000, includedInRent: true } as any;

	it("refuses a tenant's bill flagged as included in the rent", async () => {
		const billModel = { create: jest.fn() };
		const service = new BillsService(billModel as any, { findForMember: jest.fn().mockResolvedValue(tenancy) } as any);
		await expect(service.create(dto, { _id: tom } as any)).rejects.toBeInstanceOf(ForbiddenException);
		expect(billModel.create).not.toHaveBeenCalled();
	});

	it("lets the landlord add it", async () => {
		const billModel = { create: jest.fn().mockResolvedValue({ toObject: () => ({ includedInRent: true, amount: 50000, splitBetween: [] }), paidBy: null }) };
		const service = new BillsService(billModel as any, { findForMember: jest.fn().mockResolvedValue(tenancy) } as any);
		await service.create(dto, { _id: landlord } as any);
		expect(billModel.create).toHaveBeenCalledWith(expect.objectContaining({ includedInRent: true }));
	});
});

describe("BillsService.remove and markUnpaid", () => {
	// sift is mongoose's own query matcher: the atomic filters are checked as Mongo would.
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	const sift = require("sift").default;
	const matches = (filter: any, doc: any) => {
		const { $or, ...rest } = filter;
		const subset = () => doc.splitBetween.every((id: Types.ObjectId) => doc.paidShares.some((p: Types.ObjectId) => p.equals(id)));
		return sift(rest)(doc) && (!$or || $or.some((clause: any) => (clause.$expr ? subset() : sift(clause)(doc))));
	};
	const maya = new Types.ObjectId();
	const tom = new Types.ObjectId();
	const landlord = new Types.ObjectId();
	const manual = {
		_id: new Types.ObjectId(),
		tenancy: new Types.ObjectId(),
		amount: 120000,
		includedInRent: false,
		splitBetween: [maya, tom],
		paidShares: [maya],
		paidBy: maya,
		status: BillStatus.DUE,
		source: BillSource.MANUAL,
		paidAt: null as Date | null
	};

	function setup(bill: any) {
		let stored: any = { ...bill };
		const billModel = {
			findOne: jest.fn(() => lean(stored)),
			deleteOne: jest.fn(async (filter: any) => {
				if (!stored || !matches(filter, stored)) return { deletedCount: 0 };
				stored = null;
				return { deletedCount: 1 };
			}),
			updateOne: jest.fn(async (filter: any, update: any) => {
				if (!matches(filter, stored)) return { modifiedCount: 0 };
				stored = { ...stored, ...update.$set };
				return { modifiedCount: 1 };
			}),
			find: jest.fn((filter: any) => ({ sort: () => lean(matches(filter, stored) ? [stored] : []) })),
			findOneAndUpdate: jest.fn((filter: any, update: any) => {
				if (!matches(filter, stored)) return lean(null);
				stored = {
					...stored,
					...update.$set,
					paidShares: stored.paidShares.filter((id: Types.ObjectId) => !id.equals(update.$pull.paidShares))
				};
				return lean(stored);
			})
		};
		const tenancies = { findForMember: jest.fn().mockResolvedValue({ landlord, tenants: [maya, tom] }) };
		const service = new BillsService(billModel as any, tenancies as any);
		return { service, billModel, stored: () => stored };
	}

	it("lets the tenant who added a manual bill remove it", async () => {
		const { service, stored } = setup(manual);
		await expect(service.remove(manual._id.toString(), { _id: maya } as any)).resolves.toEqual({ deleted: true });
		expect(stored()).toBeNull();
	});

	it("refuses another tenant removing a manual bill", async () => {
		const { service, billModel } = setup(manual);
		await expect(service.remove(manual._id.toString(), { _id: tom } as any)).rejects.toBeInstanceOf(ForbiddenException);
		expect(billModel.deleteOne).not.toHaveBeenCalled();
	});

	it("refuses (409) once another tenant's share is paid", async () => {
		const { service, stored } = setup({ ...manual, paidShares: [maya, tom] });
		await expect(service.remove(manual._id.toString(), { _id: maya } as any)).rejects.toBeInstanceOf(ConflictException);
		expect(stored()).not.toBeNull();
	});

	it("refuses (409) a bill the landlord settled as a whole", async () => {
		const { service } = setup({ ...manual, status: BillStatus.PAID });
		await expect(service.remove(manual._id.toString(), { _id: maya } as any)).rejects.toBeInstanceOf(ConflictException);
	});

	it("lets any tenant remove a bill filed from email, but not the landlord; it is hidden, not deleted", async () => {
		const email = { ...manual, paidBy: null, paidShares: [], source: BillSource.EMAIL, addedBy: maya, removedAt: null };
		const { service, billModel, stored } = setup(email);
		await expect(service.remove(email._id.toString(), { _id: landlord } as any)).rejects.toBeInstanceOf(ForbiddenException);
		await expect(service.remove(email._id.toString(), { _id: tom } as any)).resolves.toEqual({ deleted: true });
		// Kept for fileBill's duplicate check, gone from the household's list.
		expect(billModel.deleteOne).not.toHaveBeenCalled();
		expect(stored().removedAt).toBeInstanceOf(Date);
		await expect(service.listForTenancy(email.tenancy.toString(), { _id: maya } as any)).resolves.toEqual([]);
	});

	it("shows Remove only to whoever may remove the bill", async () => {
		const billModel = { find: jest.fn(() => ({ sort: () => lean([manual]) })) };
		const service = new BillsService(billModel as any, { findForMember: jest.fn().mockResolvedValue({ tenants: [maya, tom] }) } as any);
		const [forMaya] = await service.listForTenancy(manual.tenancy.toString(), { _id: maya } as any);
		const [forTom] = await service.listForTenancy(manual.tenancy.toString(), { _id: tom } as any);
		expect([forMaya.canRemove, forTom.canRemove]).toEqual([true, false]);
	});

	it("undoes the viewer's share and puts a paid bill back to DUE", async () => {
		const { service } = setup({ ...manual, paidShares: [maya, tom], status: BillStatus.PAID, paidAt: new Date() });
		const view = await service.markUnpaid(manual._id.toString(), { _id: tom } as any);
		expect(view.status).toBe(BillStatus.DUE);
		expect(view.paidAt).toBeNull();
		expect(view.shares.map(share => share.paid)).toEqual([true, false]);
		expect(view.myPaid).toBe(false);
	});

	it("refuses to undo the share of the tenant who fronted the bill", async () => {
		const { service, billModel } = setup(manual);
		await expect(service.markUnpaid(manual._id.toString(), { _id: maya } as any)).rejects.toBeInstanceOf(ForbiddenException);
		expect(billModel.findOneAndUpdate).not.toHaveBeenCalled();
	});

	it("refuses (409) to undo a share on a bill the landlord settled as a whole", async () => {
		const { service } = setup({ ...manual, paidBy: null, paidShares: [tom], status: BillStatus.PAID });
		await expect(service.markUnpaid(manual._id.toString(), { _id: tom } as any)).rejects.toBeInstanceOf(ConflictException);
	});
});

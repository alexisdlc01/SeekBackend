import { Types } from "mongoose";
import { ConnectorsService } from "./connectors.service";
import { allowanceFor } from "../bills/bills.service";
import { BillCategory } from "../bills/bill.schema";

describe("fileBill", () => {
	const tenancy = { _id: new Types.ObjectId(), tenants: [], startDate: new Date("2026-01-01T00:00:00Z") };
	const owner = new Types.ObjectId();
	const classification = { counterpartName: "Hyperoptic" } as any;
	const email = (id: string, receivedAt: string, internetMessageId: string | null = null) =>
		({ providerMessageId: id, internetMessageId, from: "bills@hyperoptic.test", fromName: "Hyperoptic", subject: "Your broadband invoice", body: "Total: £30.00", receivedAt: new Date(receivedAt) }) as any;

	const matches = (r: any, q: any): boolean =>
		Object.entries(q).every(([k, v]: [string, any]) =>
			k === "$or" ? v.some((sub: any) => matches(r, sub)) : v?.$gte ? r[k] >= v.$gte : v === null ? r[k] == null : String(r[k]) === String(v)
		);

	function setup() {
		const rows: any[] = [];
		const service = Object.create(ConnectorsService.prototype) as any;
		service.billModel = {
			exists: jest.fn(async (q: any) => rows.find(r => matches(r, q)) ?? null),
			create: jest.fn(async (doc: any) => rows.push({ ...doc, createdAt: new Date() }))
		};
		return { rows, file: (mail: any, on: any = tenancy) => service.fileBill({ tenancy: on, listing: null }, classification, mail, owner) };
	}

	it("files a fixed monthly bill whose subject has no month, every month", async () => {
		const { rows, file } = setup();
		await file(email("m1", "2026-09-01T09:00:00Z"));
		await file(email("m2", "2026-10-01T09:00:00Z"));
		expect(rows).toHaveLength(2);
	});

	it("records the mailbox owner as addedBy", async () => {
		const { rows, file } = setup();
		await file(email("m1", "2026-09-01T09:00:00Z"));
		expect(rows[0]).toMatchObject({ source: "EMAIL", addedBy: owner });
	});

	it("does not file the same email twice (two attachments)", async () => {
		const { rows, file } = setup();
		await file(email("m1", "2026-09-01T09:00:00Z"));
		await expect(file(email("m1", "2026-09-01T09:00:00Z"))).resolves.toBe(true);
		expect(rows).toHaveLength(1);
	});

	it("never refiles an email bill a tenant removed, when a flatmate's mailbox syncs it later", async () => {
		const { rows, file } = setup();
		await file(email("alice-gmail-1", "2026-09-01T09:00:00Z", "<inv-7@hyperoptic.test>"));
		rows[0].removedAt = new Date();
		await expect(file(email("bob-outlook-3", "2026-09-01T09:00:00Z", "<inv-7@hyperoptic.test>"))).resolves.toBe(true);
		expect(rows).toHaveLength(1);
	});

	it("files one bill when two flatmates receive the same email", async () => {
		const { rows, file } = setup();
		await file(email("alice-gmail-1", "2026-09-01T09:00:00Z", "<inv-42@hyperoptic.test>"));
		await file(email("bob-outlook-9", "2026-09-01T09:00:00Z", "<inv-42@hyperoptic.test>"));
		expect(rows).toHaveLength(1);
	});

	it("reads the verb 'may' as no month, never as May", async () => {
		const { rows, file } = setup();
		await file({ ...email("m1", "2026-11-03T09:00:00Z"), subject: "Your October energy bill - you may pay by direct debit" });
		await file({ ...email("m2", "2026-11-03T09:00:00Z"), subject: "Your bill: payment may take 3 days" });
		await file({ ...email("m3", "2026-12-03T09:00:00Z"), subject: "Your bill: payment may take 3 days" });
		expect(rows.map(r => r.periodStart?.toISOString() ?? null)).toEqual(["2026-10-01T00:00:00.000Z", null, null]);
		await file({ ...email("m4", "2026-06-03T09:00:00Z"), subject: "Your May statement" });
		expect(rows[3].periodStart.toISOString()).toBe("2026-05-01T00:00:00.000Z");
	});

	it("does not file a bill from before the tenancy (last home's final bill), nor into a home not started yet", async () => {
		const { rows, file } = setup();
		const september = { ...tenancy, startDate: new Date("2026-09-01T00:00:00Z") };
		await expect(file({ ...email("m1", "2026-07-15T09:00:00Z"), subject: "Your June bill" }, september)).resolves.toBe(false);
		// Received after the move-in but for August: still the old home.
		await expect(file({ ...email("m2", "2026-09-10T09:00:00Z"), subject: "Your August bill" }, september)).resolves.toBe(false);
		await expect(file(email("m3", "2026-08-20T09:00:00Z"), september)).resolves.toBe(false);
		await expect(file(email("m4", "2026-09-20T09:00:00Z"), { ...tenancy, startDate: new Date(Date.now() + 86_400_000) })).resolves.toBe(false);
		expect(rows).toHaveLength(0);
		await expect(file({ ...email("m5", "2026-10-03T09:00:00Z"), subject: "Your September bill" }, september)).resolves.toBe(true);
		expect(rows).toHaveLength(1);
	});

	it("reads a quarterly subject as first to last named month, across the new year", async () => {
		const { rows, file } = setup();
		const period = async (subject: string, receivedAt: string) => {
			rows.length = 0;
			await file({ ...email("q", receivedAt), subject });
			const r = rows[0];
			return r.periodStart ? [r.periodStart.toISOString().slice(0, 10), r.periodEnd.toISOString().slice(0, 10)] : null;
		};
		expect(await period("Your bill for October to December", "2027-01-05T09:00:00Z")).toEqual(["2026-10-01", "2026-12-31"]);
		expect(await period("Statement: December - February", "2027-03-02T09:00:00Z")).toEqual(["2026-12-01", "2027-02-28"]);
		expect(await period("Your bill, March to May", "2026-06-02T09:00:00Z")).toEqual(["2026-03-01", "2026-05-31"]);
		// The verb "May" is not a range end.
		expect(await period("Your October bill: May we remind you", "2026-11-02T09:00:00Z")).toEqual(["2026-10-01", "2026-10-31"]);
		// Months too far apart to be one billing period: unknown, not a year-long bill.
		expect(await period("Your October bill (September readings)", "2026-11-02T09:00:00Z")).toBeNull();
	});

	it("never lets a payment date in the subject move the period (a later month is not the bill's)", async () => {
		const { rows, file } = setup();
		const period = async (subject: string, receivedAt: string) => {
			rows.length = 0;
			await expect(file({ ...email("p", receivedAt), subject }, { ...tenancy, startDate: new Date("2026-09-01T00:00:00Z") })).resolves.toBe(true);
			return [rows[0].periodStart.toISOString(), rows[0].periodEnd.toISOString()];
		};
		expect(await period("Your November bill - payment collected on 1 December", "2026-11-20T09:00:00Z")).toEqual(["2026-11-01T00:00:00.000Z", "2026-11-30T23:59:59.000Z"]);
		expect(await period("Your December bill, Direct Debit on 5 January", "2026-12-18T09:00:00Z")).toEqual(["2026-12-01T00:00:00.000Z", "2026-12-31T23:59:59.000Z"]);
	});

	it("keeps the exact days of a mid-month billing period, so the energy allowance counts one month", async () => {
		const { rows, file } = setup();
		await file({ ...email("d", "2026-11-20T09:00:00Z"), subject: "Your bill for 15 October to 14 November", body: "Total: £110.00" });
		expect([rows[0].periodStart.toISOString(), rows[0].periodEnd.toISOString()]).toEqual(["2026-10-15T00:00:00.000Z", "2026-11-14T23:59:59.000Z"]);
		const bill = { ...rows[0], category: BillCategory.ENERGY, includedInRent: true };
		expect(allowanceFor(bill, { energyAllowance: 6000, tenants: [] })).toMatchObject({ allowance: 6000, overage: 5000 });
	});

	it("does not refile a recent bill saved before emails were keyed (reconnect)", async () => {
		const { rows, file } = setup();
		rows.push({ tenancy: tenancy._id, provider: "Hyperoptic", amount: 3000, periodStart: null, sourceMessageId: null, createdAt: new Date() });
		await file(email("m1", "2026-09-01T09:00:00Z", "<inv-42@hyperoptic.test>"));
		expect(rows).toHaveLength(1);
	});
});

describe("tenancyFor (student, unknown sender)", () => {
	it("files on the home running now, not next year's tenancy", async () => {
		const day = 86_400_000;
		const current = { _id: new Types.ObjectId(), startDate: new Date(Date.now() - 30 * day), endDate: new Date(Date.now() + 200 * day), listing: new Types.ObjectId() };
		const nextYear = { _id: new Types.ObjectId(), startDate: new Date(Date.now() + 300 * day), endDate: null, listing: new Types.ObjectId() };
		const ended = { _id: new Types.ObjectId(), startDate: new Date(Date.now() - 400 * day), endDate: new Date(Date.now() - 40 * day), listing: new Types.ObjectId() };
		const chain = (value: any) => {
			const c: any = { sort: () => c, select: () => c, lean: () => c, exec: async () => value };
			return c;
		};
		const service = Object.create(ConnectorsService.prototype) as any;
		// Returned in startDate order, as the sorted query would.
		service.tenancyModel = { find: jest.fn(() => chain([ended, current, nextYear])), findOne: jest.fn(() => chain(nextYear)) };
		service.listingModel = { findById: jest.fn(() => chain(null)) };
		const user = { _id: new Types.ObjectId(), role: "STUDENT" };
		const target = await service.tenancyFor(user, { category: "BILLS" } as any, { subject: "Bill", body: "" } as any);
		expect(target.tenancy._id).toBe(current._id);
	});
});

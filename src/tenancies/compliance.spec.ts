import { Types } from "mongoose";
import { complianceComplete, depositCapPence, depositProtectionDeadline, holdingDepositCapPence, listingCompliance, sortCompliance, tenancyCompliance } from "./compliance";

const now = new Date("2026-11-06T00:00:00Z");
const days = (n: number) => new Date(now.getTime() + n * 24 * 60 * 60 * 1000);

describe("compliance", () => {
	it("caps deposits at five weeks' rent", () => {
		// £695/month → £160.38/week → £801.92 for five weeks.
		expect(depositCapPence(69500)).toBe(80192);
	});

	it("caps English deposits at six weeks once the tenancy's rent is £50,000 a year, and sets no cap in Wales", () => {
		// £800 a share, 6 tenants: £57,600 a year, so six weeks (£1,107.69 a share).
		expect(depositCapPence(80000, "ENGLAND", 480000)).toBe(110769);
		expect(depositCapPence(80000, "ENGLAND", 400000)).toBe(92307); // £48,000 a year: five weeks
		expect(depositCapPence(80000, undefined, 416667)).toBe(110769); // £50,000.04 a year
		expect(depositCapPence(80000, "WALES")).toBe(Infinity);
		const tenancy = { _id: new Types.ObjectId(), listing: new Types.ObjectId(), startDate: now, monthlyRent: 80000, depositAmount: 110769, depositProtectedAt: now };
		const sixTenants = Array.from({ length: 6 }, () => new Types.ObjectId());
		expect(tenancyCompliance({ ...tenancy, tenants: sixTenants } as never, { _id: new Types.ObjectId(), nation: "ENGLAND" } as never, now)).toEqual([]);
		// Invited tenants count towards the home's rent too.
		expect(tenancyCompliance({ ...tenancy, tenants: [], pendingTenants: sixTenants } as never, { _id: new Types.ObjectId(), nation: "ENGLAND" } as never, now)).toEqual([]);
		const over = tenancyCompliance({ ...tenancy, tenants: sixTenants.slice(0, 2) } as never, { _id: new Types.ObjectId(), nation: "ENGLAND" } as never, now);
		expect(over).toEqual([expect.objectContaining({ kind: "DEPOSIT_OVER_CAP", message: expect.stringContaining("five-week cap") })]);
		expect(tenancyCompliance({ ...tenancy, depositAmount: 500000 } as never, { _id: new Types.ObjectId(), nation: "WALES" } as never, now)).toEqual([]);
		// A listing's rent is the whole home's.
		expect(listingCompliance({ _id: new Types.ObjectId(), nation: "ENGLAND", monthlyRent: 4800, securityDeposit: 6646 } as never, now)).toEqual([]);
		expect(listingCompliance({ _id: new Types.ObjectId(), nation: "WALES", monthlyRent: 1000, securityDeposit: 3000 } as never, now)).toEqual([]);
	});

	it("flags certificates due within 30 days by severity", () => {
		const listing = {
			_id: new Types.ObjectId(),
			propertyTitle: "22 Kingsdown Parade",
			gasSafetyExpiry: days(-2),
			eicrExpiry: days(21),
			epcExpiry: days(10),
			hmoLicenceExpiry: days(200)
		};
		const items = sortCompliance(listingCompliance(listing as never, now));
		expect(items.map(i => [i.kind, i.severity])).toEqual([
			["GAS_SAFETY", "high"],
			["EPC", "medium"],
			["EICR", "low"]
		]);
	});

	it("keeps a certificate valid through its printed expiry day", () => {
		const expiry = new Date("2026-06-01T00:00:00Z");
		const message = (at: string) => listingCompliance({ _id: new Types.ObjectId(), gasSafetyExpiry: expiry } as never, new Date(at))[0].message;
		expect(message("2026-06-01T15:00:00Z")).toContain("expires soon");
		expect(message("2026-06-02T00:00:00Z")).toContain("has expired");
	});

	it("flags an unprotected deposit and one above the cap", () => {
		const tenancy = {
			_id: new Types.ObjectId(),
			listing: new Types.ObjectId(),
			startDate: days(-60),
			depositReceivedAt: days(-26),
			monthlyRent: 69500,
			depositAmount: 90000,
			depositProtectedAt: null
		};
		const items = tenancyCompliance(tenancy as never, undefined, now);
		expect(items.map(i => i.kind).sort()).toEqual(["DEPOSIT_OVER_CAP", "DEPOSIT_UNPROTECTED"]);
		// A scheme and reference alone are not protection: the deadline stays on until the date is recorded.
		expect(tenancyCompliance({ ...tenancy, depositScheme: "DPS", depositReference: "DPS-1" } as never, undefined, now).map(i => i.kind)).toContain("DEPOSIT_UNPROTECTED");
		const unprotected = items.find(i => i.kind === "DEPOSIT_UNPROTECTED")!;
		expect(unprotected.severity).toBe("medium");
		// 30 days from receipt, not from the start date (which would be 30 days ago).
		expect(unprotected.dueDate.toISOString()).toBe(new Date(days(-26).getTime() + 30 * 86_400_000).toISOString());
	});

	it("counts the deposit deadline from depositReceivedAt only", () => {
		expect(depositProtectionDeadline({ depositReceivedAt: null })).toBeNull();
		expect(depositProtectionDeadline({ depositReceivedAt: new Date("2026-10-01T00:00:00Z") })!.toISOString()).toBe(
			"2026-10-31T00:00:00.000Z"
		);
		const items = tenancyCompliance(
			{ _id: new Types.ObjectId(), listing: new Types.ObjectId(), startDate: days(-60), monthlyRent: 69500, depositAmount: 50000, depositProtectedAt: null } as never,
			undefined,
			now
		);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ kind: "DEPOSIT_NOT_YET_RECEIVED", severity: "low" });
	});
});

describe("compliance in Scotland", () => {
	const listing = { _id: new Types.ObjectId(), propertyTitle: "3 North Street", nation: "SCOTLAND" };

	it("caps the deposit at two months' rent and the holding deposit at one week", () => {
		expect(depositCapPence(65000, "SCOTLAND")).toBe(130000);
		expect(holdingDepositCapPence(65000)).toBe(15000);
		const items = listingCompliance({ ...listing, monthlyRent: 650, numOfPeople: 1, securityDeposit: 1300, holdingDeposit: 300 });
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ kind: "HOLDING_DEPOSIT_OVER_CAP" });
	});

	it("counts 30 working days from the start of the tenancy, without a receipt date", () => {
		const tenancy = { _id: new Types.ObjectId(), listing: listing._id, startDate: new Date("2026-09-01T00:00:00Z"), monthlyRent: 65000, depositAmount: 130000 };
		expect(depositProtectionDeadline(tenancy, "SCOTLAND")).toEqual(new Date("2026-10-13T00:00:00Z"));
		const [item] = tenancyCompliance(tenancy, listing, new Date("2026-10-20T00:00:00Z"));
		expect(item.kind).toBe("DEPOSIT_UNPROTECTED");
		expect(item.message).toBe("Deposit is not protected and the 30-working-day deadline has passed.");
	});
});

describe("complianceComplete", () => {
	const full = { registrationNumber: "123456/100/12345", epcRating: "C", epcExpiry: days(100), eicrExpiry: days(100), gasSafetyExpiry: days(100) };

	it("is true when everything is present", () => expect(complianceComplete({ ...full, hmoLicenceExpiry: days(100) }, now)).toBe(true));
	it("is false without a registration number", () => expect(complianceComplete({ ...full, registrationNumber: "  " }, now)).toBe(false));
	it("is true when the EICR expires today", () => expect(complianceComplete({ ...full, eicrExpiry: days(0) }, now)).toBe(true));
	it("is false when the EICR expired yesterday", () => expect(complianceComplete({ ...full, eicrExpiry: days(-1) }, now)).toBe(false));
	it("is true for 3 bedrooms without an HMO licence", () => expect(complianceComplete(full, now)).toBe(true));
	it("is true with only a registration number and an in-date EICR", () => expect(complianceComplete({ registrationNumber: "123456/100/12345", eicrExpiry: days(100) }, now)).toBe(true));
	it("is false without an EICR", () => expect(complianceComplete({ registrationNumber: "123456/100/12345", gasSafetyExpiry: days(100) }, now)).toBe(false));
	it("is false when an entered gas date is expired", () => expect(complianceComplete({ ...full, gasSafetyExpiry: days(-1) }, now)).toBe(false));
	it("is false when an entered EPC or HMO date is expired", () => {
		expect(complianceComplete({ ...full, epcExpiry: days(-1) }, now)).toBe(false);
		expect(complianceComplete({ ...full, hmoLicenceExpiry: days(-1) }, now)).toBe(false);
	});
	it("is true when the gas certificate expires today", () => expect(complianceComplete({ ...full, gasSafetyExpiry: days(0) }, now)).toBe(true));
});

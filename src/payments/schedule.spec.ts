import { BadRequestException } from "@nestjs/common";
import { Nation } from "../listings/enums/nation.enum";
import { Types } from "mongoose";
import { PaymentKind, PaymentStatus, PlanFrequency } from "./payment.enums";
import { RentScheduleService } from "./rent-schedule.service";
import {
	addBusinessDays,
	addMonths,
	allowedFrequencies,
	assertPlanAllowed,
	buildSchedule,
	computeFee,
	SEEK_FEE_RATE,
	estimateNextPayout,
	feeFor,
	firstTrackedDate,
	startOfUtcDay,
	restrictionReason
} from "./schedule";

describe("rent schedule", () => {
	it("takes no Seek fee for now: the landlord gets the whole amount", () => {
		expect(SEEK_FEE_RATE).toBe(0);
		expect(computeFee(69500)).toEqual({ seekFee: 0, payout: 69500 });
		expect(computeFee(100)).toEqual({ seekFee: 0, payout: 100 });
		expect(computeFee(0)).toEqual({ seekFee: 0, payout: 0 });
	});

	it("allows only monthly plans in England, including listings without a nation", () => {
		expect(allowedFrequencies(Nation.ENGLAND)).toEqual([PlanFrequency.MONTHLY]);
		expect(allowedFrequencies(undefined)).toEqual([PlanFrequency.MONTHLY]);
		expect(restrictionReason(Nation.ENGLAND)).toMatch(/law in England/);
		expect(() => assertPlanAllowed(Nation.ENGLAND, PlanFrequency.SIX_MONTHS)).toThrow(BadRequestException);
	});

	it("allows longer plans in Scotland only", () => {
		expect(allowedFrequencies(Nation.SCOTLAND)).toEqual([PlanFrequency.MONTHLY, PlanFrequency.SIX_MONTHS, PlanFrequency.YEARLY]);
		expect(allowedFrequencies(Nation.WALES)).toEqual([PlanFrequency.MONTHLY]);
		expect(allowedFrequencies(Nation.NORTHERN_IRELAND)).toEqual([PlanFrequency.MONTHLY]);
		expect(restrictionReason(Nation.SCOTLAND)).toBeNull();
		expect(restrictionReason(Nation.WALES)).toMatch(/isn't available for homes here yet/);
		expect(restrictionReason(undefined)).toMatch(/isn't available for homes here yet/);
		expect(() => assertPlanAllowed(Nation.WALES, PlanFrequency.SIX_MONTHS)).toThrow(BadRequestException);
		expect(() => assertPlanAllowed(Nation.SCOTLAND, PlanFrequency.SIX_MONTHS)).not.toThrow();
	});

	it("charges today's rate (none) on rent still to collect, keeps what a paid row was charged, and none on holding deposits", () => {
		expect(feeFor({ kind: PaymentKind.RENT, status: PaymentStatus.SCHEDULED, amount: 80000, seekFee: 400, payout: 79600 })).toEqual({ seekFee: 0, payout: 80000 });
		expect(feeFor({ kind: PaymentKind.RENT, status: PaymentStatus.PAID, amount: 80000, seekFee: 400, payout: 79600 })).toEqual({ seekFee: 400, payout: 79600 });
		expect(feeFor({ kind: PaymentKind.HOLDING_DEPOSIT, status: PaymentStatus.SCHEDULED, amount: 15000 })).toEqual({ seekFee: 0, payout: 15000 });
	});

	it("offers only the plans the landlord chose, within the nation's law", () => {
		expect(allowedFrequencies(Nation.SCOTLAND, [PlanFrequency.MONTHLY])).toEqual([PlanFrequency.MONTHLY]);
		expect(allowedFrequencies(Nation.SCOTLAND, null)).toEqual([PlanFrequency.MONTHLY]);
		// Monthly always stays, even when the landlord only ticked the full year.
		expect(allowedFrequencies(Nation.SCOTLAND, [PlanFrequency.YEARLY])).toEqual([PlanFrequency.MONTHLY, PlanFrequency.YEARLY]);
		expect(allowedFrequencies(Nation.WALES, [PlanFrequency.YEARLY])).toEqual([PlanFrequency.MONTHLY]);
		expect(allowedFrequencies(Nation.ENGLAND, [PlanFrequency.YEARLY])).toEqual([PlanFrequency.MONTHLY]);
		expect(() => assertPlanAllowed(Nation.SCOTLAND, PlanFrequency.YEARLY, [PlanFrequency.MONTHLY])).toThrow(BadRequestException);
		expect(() => assertPlanAllowed(Nation.SCOTLAND, PlanFrequency.YEARLY, [PlanFrequency.MONTHLY, PlanFrequency.YEARLY])).not.toThrow();
		expect(() => assertPlanAllowed(Nation.ENGLAND, PlanFrequency.YEARLY, [PlanFrequency.YEARLY])).toThrow(BadRequestException);
	});

	it("never makes a yearly payment due before the first day it covers, nor before the tenancy starts (s.89)", () => {
		const startDate = new Date("2027-09-01T00:00:00Z");
		const check = (from: Date) => {
			const rows = buildSchedule({ startDate, endDate: null, monthlyRent: 60000, frequency: PlanFrequency.YEARLY, from, horizonMonths: 24 });
			for (const row of rows) {
				expect(row.dueDate.getTime()).toBeGreaterThanOrEqual(startDate.getTime());
				expect(row.dueDate.getTime()).toBeGreaterThanOrEqual(from.getTime());
			}
			return rows.map(row => [row.dueDate.toISOString().slice(0, 10), row.amount, row.coversMonths]);
		};
		// Chosen before the tenancy starts: first payment on the start date, not earlier.
		expect(check(new Date("2027-06-15T00:00:00Z"))).toEqual([["2027-09-01", 720000, 12], ["2028-09-01", 720000, 12]]);
		// Switched mid-tenancy (months before December already covered): the rest of the year is due on 1 December.
		expect(check(new Date("2027-12-01T00:00:00Z"))).toEqual([["2027-12-01", 540000, 9], ["2028-09-01", 720000, 12], ["2029-09-01", 720000, 12]]);
	});

	it("clamps month ends", () => {
		expect(addMonths(new Date("2027-01-31T00:00:00Z"), 1).toISOString()).toBe("2027-02-28T00:00:00.000Z");
	});

	it("schedules monthly instalments until the tenancy ends", () => {
		const schedule = buildSchedule({
			startDate: new Date("2026-09-01T00:00:00Z"),
			endDate: new Date("2027-06-30T00:00:00Z"),
			monthlyRent: 69500,
			frequency: PlanFrequency.MONTHLY,
			from: new Date("2026-11-06T00:00:00Z"),
			prorateEnd: true
		});
		expect(schedule[0].dueDate.toISOString()).toBe("2026-12-01T00:00:00.000Z");
		expect(schedule.at(-1)!.dueDate.toISOString()).toBe("2027-06-01T00:00:00.000Z");
		expect(schedule).toHaveLength(7);
		expect(schedule.slice(0, -1).every(i => i.amount === 69500 && i.seekFee === 0)).toBe(true);
		// endDate is exclusive: 30 June is not occupied, so June is 29 of 30 days.
		expect(schedule.at(-1)).toMatchObject({ amount: 69500 - Math.floor(69500 / 30), coversMonths: 1, ...computeFee(69500 - Math.floor(69500 / 30)) });
	});

	it("prorates the last month of a fixed term ending part-way through it", () => {
		const schedule = buildSchedule({
			startDate: new Date("2026-09-01T00:00:00Z"),
			endDate: new Date("2027-06-15T00:00:00Z"),
			monthlyRent: 69500,
			frequency: PlanFrequency.MONTHLY,
			from: new Date("2026-09-01T00:00:00Z"),
			prorateEnd: true
		});
		expect(schedule).toHaveLength(10);
		expect(schedule.slice(0, -1).every(i => i.amount === 69500)).toBe(true);
		// 1-14 June: 14 of 30 days.
		expect(schedule.at(-1)).toEqual({ dueDate: new Date("2027-06-01T00:00:00Z"), coversMonths: 1, amount: 32434, seekFee: 0, payout: 32434 });
	});

	it("prorates a six-month instalment only for the days after the end", () => {
		const schedule = buildSchedule({
			startDate: new Date("2026-09-01T00:00:00Z"),
			endDate: new Date("2027-06-15T00:00:00Z"),
			monthlyRent: 50000,
			frequency: PlanFrequency.SIX_MONTHS,
			from: new Date("2026-09-01T00:00:00Z"),
			prorateEnd: true
		});
		expect(schedule.map(i => i.coversMonths)).toEqual([6, 4]);
		expect(schedule[0].amount).toBe(300000);
		// March-June is 122 days; 15-30 June (16 days) are not billed.
		expect(schedule[1]).toMatchObject({ amount: 173771, ...computeFee(173771) });
	});

	it("bills the last month in full when the end date isn't a real end (no prorateEnd)", () => {
		// An older end date outside Northern Ireland rolls on, so the month it falls in is owed whole.
		const schedule = buildSchedule({
			startDate: new Date("2026-09-01T00:00:00Z"),
			endDate: new Date("2027-06-15T00:00:00Z"),
			monthlyRent: 69500,
			frequency: PlanFrequency.MONTHLY,
			from: new Date("2026-09-01T00:00:00Z")
		});
		expect(schedule).toHaveLength(10);
		expect(schedule.every(i => i.amount === 69500 && i.seekFee === 0)).toBe(true);
	});

	it("leaves a term ending exactly on a due date unprorated", () => {
		const schedule = buildSchedule({
			startDate: new Date("2026-09-01T00:00:00Z"),
			endDate: new Date("2027-07-01T00:00:00Z"),
			monthlyRent: 69500,
			frequency: PlanFrequency.MONTHLY,
			from: new Date("2026-09-01T00:00:00Z"),
			prorateEnd: true
		});
		expect(schedule).toHaveLength(10);
		expect(schedule.every(i => i.amount === 69500)).toBe(true);
	});

	it("shortens the last six-month instalment to the months left", () => {
		const schedule = buildSchedule({
			startDate: new Date("2026-09-01T00:00:00Z"),
			endDate: new Date("2027-06-30T00:00:00Z"),
			monthlyRent: 50000,
			frequency: PlanFrequency.SIX_MONTHS,
			from: new Date("2026-09-01T00:00:00Z"),
			prorateEnd: true
		});
		expect(schedule.map(i => i.coversMonths)).toEqual([6, 4]);
		// endDate 30 June is exclusive: 1 of the 122 days March-June is not billed.
		expect(schedule[1].amount).toBe(200000 - Math.floor(200000 / 122));
	});

	it("starts a schedule for a tenancy that began earlier at the next due date, never in the past", () => {
		const startDate = new Date("2026-09-05T00:00:00Z");
		const now = new Date("2026-11-06T10:00:00Z");
		const from = firstTrackedDate(startDate, now);
		expect(from.toISOString()).toBe("2026-11-06T00:00:00.000Z");
		const schedule = buildSchedule({ startDate, endDate: null, monthlyRent: 69500, frequency: PlanFrequency.MONTHLY, from });
		expect(schedule[0].dueDate.toISOString()).toBe("2026-12-05T00:00:00.000Z");
		expect(schedule.every(i => i.dueDate >= startOfUtcDay(now))).toBe(true);
		// Due today still counts as the next due date.
		expect(
			buildSchedule({ startDate, endDate: null, monthlyRent: 69500, frequency: PlanFrequency.MONTHLY, from: firstTrackedDate(startDate, new Date("2026-11-05T18:00:00Z")) })[0].dueDate.toISOString()
		).toBe("2026-11-05T00:00:00.000Z");
		expect(firstTrackedDate(new Date("2027-01-10T00:00:00Z"), now).toISOString()).toBe("2027-01-10T00:00:00.000Z");
	});

	it("bills the first month of a tenancy that starts now, with seconds", () => {
		const startDate = new Date("2026-11-16T14:37:12.345Z");
		const from = firstTrackedDate(startDate, startDate);
		const schedule = buildSchedule({ startDate, endDate: new Date("2027-06-30T00:00:00Z"), monthlyRent: 69500, frequency: PlanFrequency.MONTHLY, from });
		expect(schedule[0].dueDate.toISOString()).toBe("2026-11-16T14:37:00.000Z");
		expect(schedule).toHaveLength(8);
	});

	it("estimates the next payout two working days after the earliest paid or due rent", () => {
		expect(addBusinessDays(new Date("2026-11-06T00:00:00Z"), 2).toISOString()).toBe("2026-11-10T00:00:00.000Z");
		const now = new Date("2026-11-06T12:00:00Z");
		expect(estimateNextPayout({ paidAt: [], openDueDates: [], now })).toBeNull();
		const next = estimateNextPayout({
			paidAt: [new Date("2026-11-05T09:00:00Z")],
			openDueDates: [new Date("2026-12-01T00:00:00Z")],
			now
		});
		expect(next!.toISOString()).toBe("2026-11-09T09:00:00.000Z");
	});
});

describe("RentScheduleService.regenerate", () => {
	it("keeps an instalment whose Checkout session is open, so paying it is still recorded", async () => {
		const paymentModel = {
			deleteMany: jest.fn().mockResolvedValue({}),
			findOne: jest.fn().mockReturnValue({ sort: () => ({ lean: () => ({ exec: () => Promise.resolve(null) }) }) }),
			insertMany: jest.fn().mockResolvedValue([])
		};
		const service = new RentScheduleService({} as any, paymentModel as any);
		const tenancy = { _id: new Types.ObjectId(), landlord: new Types.ObjectId(), tenants: [], startDate: new Date("2026-09-01T00:00:00Z"), endDate: null, monthlyRent: 69500 };
		await service.regenerate(tenancy, new Types.ObjectId(), PlanFrequency.MONTHLY, new Date("2026-11-07T00:00:00Z"));
		const [notCheckout, lapsed] = paymentModel.deleteMany.mock.calls[0][0].$or;
		expect(notCheckout.providerRef.$not.test("cs_test_1")).toBe(true);
		expect(notCheckout.providerRef.$not.test("pi_1")).toBe(false);
		// A Checkout row is replaced only once its session can no longer be paid (24 hours).
		expect(lapsed.updatedAt.$lt.toISOString()).toBe("2026-11-06T00:00:00.000Z");
	});

	it("prorates the last month only for a Northern Ireland fixed term, looked up from the listing", async () => {
		const paymentModel = {
			deleteMany: jest.fn().mockResolvedValue({}),
			findOne: jest.fn().mockReturnValue({ sort: () => ({ lean: () => ({ exec: () => Promise.resolve(null) }) }) }),
			insertMany: jest.fn().mockResolvedValue([])
		};
		const listingModel = { findById: jest.fn().mockReturnValue({ lean: () => ({ exec: () => Promise.resolve({ nation: Nation.NORTHERN_IRELAND }) }) }) };
		const service = new RentScheduleService({} as any, paymentModel as any, listingModel as any);
		const tenancy = { _id: new Types.ObjectId(), landlord: new Types.ObjectId(), tenants: [], listing: new Types.ObjectId(), startDate: new Date("2026-09-01T00:00:00Z"), endDate: new Date("2027-06-15T00:00:00Z"), monthlyRent: 69500 };
		await service.regenerate(tenancy, new Types.ObjectId(), PlanFrequency.MONTHLY, new Date("2026-11-07T00:00:00Z"));
		expect(paymentModel.insertMany.mock.calls[0][0].at(-1)).toMatchObject({ amount: 32434 });

		listingModel.findById.mockReturnValue({ lean: () => ({ exec: () => Promise.resolve({ nation: Nation.ENGLAND }) }) });
		await service.regenerate(tenancy, new Types.ObjectId(), PlanFrequency.MONTHLY, new Date("2026-11-07T00:00:00Z"));
		expect(paymentModel.insertMany.mock.calls[1][0].at(-1)).toMatchObject({ amount: 69500 });
	});

	it("takes a paid holding deposit off the first rent, once", async () => {
		const application = new Types.ObjectId();
		const find = jest.fn()
			.mockReturnValueOnce({ lean: () => ({ exec: () => Promise.resolve([{ amount: 15000 }]) }) })
			.mockReturnValueOnce({ lean: () => ({ exec: () => Promise.resolve([]) }) });
		const paymentModel = {
			deleteMany: jest.fn().mockResolvedValue({}),
			findOne: jest.fn().mockReturnValue({ sort: () => ({ lean: () => ({ exec: () => Promise.resolve(null) }) }) }),
			find,
			insertMany: jest.fn().mockResolvedValue([])
		};
		const service = new RentScheduleService({} as any, paymentModel as any);
		const tenancy = { _id: new Types.ObjectId(), landlord: new Types.ObjectId(), tenants: [], application, startDate: new Date("2026-12-01T00:00:00Z"), endDate: null, monthlyRent: 80000 };
		await service.regenerate(tenancy, new Types.ObjectId(), PlanFrequency.MONTHLY, new Date("2026-11-07T00:00:00Z"));
		const [first, second] = paymentModel.insertMany.mock.calls[0][0];
		expect(first).toMatchObject({ amount: 65000, holdingDepositCredit: 15000, seekFee: 0, payout: 65000 });
		expect(second).toMatchObject({ amount: 80000, seekFee: 0 });
		expect(second.holdingDepositCredit).toBeUndefined();
		expect(find.mock.calls[0][0]).toMatchObject({ application, kind: "HOLDING_DEPOSIT", status: "PAID" });
	});
});

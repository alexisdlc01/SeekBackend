import { Logger } from "@nestjs/common";
import { PaymentsSweeper } from "./payments.sweeper";

describe("PaymentsSweeper", () => {
	it("still extends schedules when the offer-lapse clean-up fails, and logs the failure", async () => {
		const payments = {
			sweep: jest.fn().mockResolvedValue(undefined),
			sweepLateFlags: jest.fn().mockResolvedValue(undefined),
			refundDuePayments: jest.fn().mockResolvedValue(undefined),
			extendSchedules: jest.fn().mockResolvedValue(undefined)
		};
		const applications = { expireOffers: jest.fn().mockRejectedValue(new Error("timed out")), dropOrphanHoldingDeposits: jest.fn().mockRejectedValue(new Error("orphan timed out")) };
		const logged = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
		const sweeper = new PaymentsSweeper(payments as never, {} as never, applications as never);

		await (sweeper as any).run();

		expect(payments.extendSchedules).toHaveBeenCalledTimes(1);
		expect(payments.refundDuePayments).toHaveBeenCalledTimes(1);
		expect(payments.sweepLateFlags).toHaveBeenCalledTimes(1);
		expect(logged).toHaveBeenCalledWith(expect.stringContaining("timed out"));
		expect(logged).toHaveBeenCalledWith(expect.stringContaining("orphan timed out"));
		logged.mockRestore();
	});

	it("still drops orphan holding deposits and extends schedules when the payments sweep fails", async () => {
		const payments = {
			sweep: jest.fn().mockRejectedValue(new Error("sweep down")),
			sweepLateFlags: jest.fn().mockResolvedValue(undefined),
			refundDuePayments: jest.fn().mockResolvedValue(undefined),
			extendSchedules: jest.fn().mockResolvedValue(undefined)
		};
		const applications = { expireOffers: jest.fn().mockResolvedValue(undefined), dropOrphanHoldingDeposits: jest.fn().mockResolvedValue(0) };
		const logged = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
		const sweeper = new PaymentsSweeper(payments as never, {} as never, applications as never);

		await (sweeper as any).run();

		expect(applications.dropOrphanHoldingDeposits).toHaveBeenCalledTimes(1);
		expect(payments.extendSchedules).toHaveBeenCalledTimes(1);
		expect(logged).toHaveBeenCalledWith(expect.stringContaining("sweep down"));
		logged.mockRestore();
	});
});

import { PlanFrequency } from "../payments/payment.enums";
import { Nation } from "./enums/nation.enum";
import { plansAfterNationChange, resolvePaymentPlans } from "./listing-rules";

describe("payment plans on a listing", () => {
	it("lets a Scottish listing offer the full year, but never outside Scotland", () => {
		expect(resolvePaymentPlans(Nation.SCOTLAND, [PlanFrequency.SIX_MONTHS, PlanFrequency.YEARLY])).toEqual([PlanFrequency.MONTHLY, PlanFrequency.SIX_MONTHS, PlanFrequency.YEARLY]);
		expect(resolvePaymentPlans(Nation.SCOTLAND, [PlanFrequency.MONTHLY, PlanFrequency.SIX_MONTHS])).toEqual([PlanFrequency.MONTHLY, PlanFrequency.SIX_MONTHS]);
		expect(() => resolvePaymentPlans(Nation.ENGLAND, [PlanFrequency.YEARLY])).toThrow();
	});

	it("always keeps monthly, even when only a prepaid plan is requested", () => {
		expect(resolvePaymentPlans(Nation.SCOTLAND, [PlanFrequency.YEARLY])).toEqual(expect.arrayContaining([PlanFrequency.MONTHLY, PlanFrequency.YEARLY]));
	});

	it("drops paying ahead when the nation changes away from Scotland", () => {
		expect(plansAfterNationChange(Nation.SCOTLAND, [PlanFrequency.YEARLY, PlanFrequency.SIX_MONTHS])).toEqual([PlanFrequency.YEARLY, PlanFrequency.SIX_MONTHS]);
		expect(plansAfterNationChange(Nation.ENGLAND, [PlanFrequency.YEARLY, PlanFrequency.SIX_MONTHS])).toEqual([PlanFrequency.MONTHLY]);
	});
});

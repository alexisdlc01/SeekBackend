import { ValidationPipe } from "@nestjs/common";
import { UpdateUserProfileDto } from "./update-user-profile.dto";

// Same options as src/main.ts: server-controlled flags can't ride along in a PATCH body.
describe("UpdateUserProfileDto", () => {
	const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
	const run = (body: object) => pipe.transform(body, { type: "body", metatype: UpdateUserProfileDto });

	it.each(["isVerified", "verified", "studentVerified", "studentVerifiedAt", "university", "universityEmail", "role"])("rejects %s in the body", async field => {
		await expect(run({ [field]: true })).rejects.toThrow();
	});

	// Only connectOnboard may bind a payout account; a PATCH could point payouts at someone else's acct_.
	it("rejects a stripeAccountId in the body", async () => {
		await expect(run({ stripeAccountId: "acct_1AbCdEfGhIjKlMn" })).rejects.toThrow();
	});

	describe("postalAddress", () => {
		const address = { line1: "2 Park Row", town: "Bristol", postcode: "bs15lj" };
		it.each([
			["a non-UK postcode", { ...address, postcode: "75001" }],
			["a blank first line", { ...address, line1: "  " }],
			["no town", { line1: "2 Park Row", postcode: "BS1 5LJ" }],
			["a first line over 100 characters", { ...address, line1: "x".repeat(101) }],
			["an unknown sub-field", { ...address, country: "UK" }]
		])("rejects %s", async (_label, postalAddress) => {
			await expect(run({ postalAddress })).rejects.toThrow();
		});

		it.each([[address], [{ ...address, line2: "Clifton", postcode: " EH1 1YZ " }], [null]])("accepts %j", async postalAddress => {
			await expect(run({ postalAddress })).resolves.toBeDefined();
		});
	});

	describe("searchCriteria", () => {
		it.each([
			["bedrooms [0]", { bedrooms: [0] }],
			["bedrooms [6]", { bedrooms: [6] }],
			["duplicate bedrooms", { bedrooms: [2, 2] }],
			["a decimal bedroom", { bedrooms: [2.5] }],
			["rent below 50", { maxRentPerPerson: 49 }],
			["a decimal rent", { maxRentPerPerson: 500.5 }],
			["distance above 50", { maxDistanceKm: 51 }],
			["an unknown sub-field", { furnished: true }],
			["a client savedAt", { savedAt: "2026-12-10T00:00:00Z" }]
		])("rejects %s", async (_label, searchCriteria) => {
			await expect(run({ searchCriteria })).rejects.toThrow();
		});

		it.each([
			[{}],
			[{ bedrooms: [1, 5], maxRentPerPerson: 700, maxDistanceKm: 1.5 }],
			[{ bedrooms: [], maxRentPerPerson: null, maxDistanceKm: null }]
		])("accepts %j", async searchCriteria => {
			await expect(run({ searchCriteria })).resolves.toBeDefined();
		});
	});

	it("still accepts a normal profile edit", async () => {
		await expect(run({ universityDetails: "UCL" })).resolves.toBeDefined();
	});
});

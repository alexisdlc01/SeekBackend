import { AiService, listingChecks, quickReplies } from "./ai.service";

describe("AiService searchChat with a model answer", () => {
	function setup(text: string) {
		const llm = { isConfigured: () => true, complete: jest.fn().mockResolvedValue({ text, provider: "gemini" }) };
		const none = {} as any;
		const service = new AiService(llm as any, none, none, none, none, none, none, none, none, none, { get: () => undefined } as any);
		const findListings = jest.spyOn(service as any, "findListings").mockResolvedValue({ listings: [{ _id: "l1" }], relaxed: [] });
		return { service, findListings };
	}
	const messages = [{ role: "user" as const, content: "2-bed in Cotham under £700 bills included" }];

	it("ignores debris fields and fills filters the model dropped from what the student wrote", async () => {
		const { service, findListings } = setup(
			'{"reply":"2-bed homes in Bristol under £700.","filters":{"city":"Bristol","maxRent":700,"minBedrooms":2,"moveIn":"","nearUniversity":": null"}}'
		);
		const result = await service.searchChat(messages, new Date("2026-11-07T12:00:00Z"));
		expect(result.provider).toBe("gemini");
		expect(result.filters).toEqual({ city: "Bristol", area: "Cotham", maxRent: 700, minBedrooms: 2, billsIncluded: true });
		expect(findListings).toHaveBeenCalledWith(result.filters, undefined);
		expect(result.suggestions).toEqual([]);
	});

	it("keeps the Scottish town when the model files St Andrews under Bristol", async () => {
		const { service } = setup(
			'{"reply":"2-bed homes in St Andrews, Bristol.","filters":{"city":"Bristol","area":"St Andrews","maxRent":800,"minBedrooms":2,"billsIncluded":true}}'
		);
		const result = await service.searchChat(
			[{ role: "user", content: "2 bed in St Andrews under £800 each, bills included" }],
			new Date("2026-11-07T12:00:00Z")
		);
		expect(result.provider).toBe("rules");
		expect(result.filters).toEqual({ city: "St Andrews", maxRent: 800, minBedrooms: 2, billsIncluded: true });
	});

	it("does not restore a filter the model dropped after an earlier turn", async () => {
		const { service } = setup('{"reply":"Homes in Bristol.","filters":{"city":"Bristol"}}');
		const result = await service.searchChat(
			[
				{ role: "user", content: "2-bed in Bristol under £600" },
				{ role: "assistant", content: "ok" },
				{ role: "user", content: "actually budget and bedrooms don't matter" },
			],
			new Date("2026-11-07T12:00:00Z")
		);
		expect(result.filters.maxRent).toBeUndefined();
		expect(result.filters.minBedrooms).toBeUndefined();
	});

	it("falls back to the rules parser when the answer is not JSON", async () => {
		const { service } = setup("{not json");
		const result = await service.searchChat(messages, new Date("2026-11-07T12:00:00Z"));
		expect(result.provider).toBe("rules");
		expect(result.filters.area).toBe("Cotham");
	});
});

describe("AiService findListings candidate window", () => {
	it("still returns a near-university home that sits beyond the first 60 raw results", async () => {
		const far = Array.from({ length: 70 }, (_, i) => ({ _id: `far${i}`, lat: 51.5, lng: -0.1, bedroomsCount: 2 }));
		const near = { _id: "near", lat: 56.342, lng: -2.794, bedroomsCount: 2 };
		// Like the real query: the DB truncates to `limit`, the near home is the 71st.
		const filters = jest.fn(async (q: any) => [...far, near].slice(0, q.limit));
		const none = {} as any;
		const service = new AiService({} as any, { filters } as any, none, none, none, none, none, none, none, none, { get: () => undefined } as any);
		const { listings } = await (service as any).findListings({ city: "St Andrews", nearUniversity: "University of St Andrews" });
		expect(listings.map((l: any) => l.id)).toEqual(["near"]);
	});

	it("keeps the best match when more than 12 homes fit, not the newest", async () => {
		// Newest first like the DB; only the oldest home has bills included.
		const newer = Array.from({ length: 20 }, (_, i) => ({ _id: `new${i}`, bedroomsCount: 2, rentPerPerson: 650 }));
		const best = { _id: "best", bedroomsCount: 2, rentPerPerson: 650, billsIncluded: true };
		const filters = jest.fn(async () => [...newer, best]);
		const none = {} as any;
		const service = new AiService({} as any, { filters } as any, none, none, none, none, none, none, none, none, { get: () => undefined } as any);
		const { listings } = await (service as any).findListings({ city: "Bristol", maxRent: 700 });
		expect(listings).toHaveLength(12);
		expect(listings[0].id).toBe("best");
		expect(listings[0].match).toBeGreaterThan(listings[1].match);
	});
});

describe("AiService findListings relaxed", () => {
	it("reports no relaxed filters when nothing is found", async () => {
		const none = {} as any;
		const service = new AiService({} as any, { filters: jest.fn(async () => []) } as any, none, none, none, none, none, none, none, none, { get: () => undefined } as any);
		const { listings, relaxed } = await (service as any).findListings({ city: "Bristol", minBedrooms: 3, billsIncluded: true });
		expect(listings).toEqual([]);
		expect(relaxed).toEqual([]);
	});
});

describe("search result checks and quick replies", () => {
	it("asks for what the search still lacks", () => {
		expect(quickReplies({})).toEqual(["Bristol", "Manchester", "Leeds"]);
		expect(quickReplies({ city: "Bristol" })).toEqual(["Under £600", "Under £750", "Under £900"]);
	});

	it("moves past the bills question once the student answers Either, and never offers a neighbourhood chip", () => {
		const filters = { city: "Bristol", maxRent: 750 };
		expect(quickReplies(filters, "Under £750")).toEqual(["Bills included", "Bills not included", "Either"]);
		expect(quickReplies(filters, "Either")).not.toContain("Bills included");
		for (const chips of [quickReplies(filters), quickReplies(filters, "either"), quickReplies({ ...filters, billsIncluded: true })]) {
			expect(chips).not.toContain("Nightlife");
		}
	});

	it("flags budget, EPC and the landlord's criteria", () => {
		const listing = { rentPerPerson: 720, epcRating: "D", criteria: { guarantor: "NONE" as any, referencesRequired: true } };
		const checks = listingChecks(listing, { maxRent: 700 }, { documents: [] });
		expect(checks).toEqual([
			{ kind: "warn", text: "To pass the landlord's checks, finish your Seek Passport and add a verified reference" },
			{ kind: "warn", text: "£20 over your £700 budget" },
			{ kind: "warn", text: "EPC D: heating may cost more in winter" }
		]);
		expect(listingChecks({ rentPerPerson: 650, epcRating: "B" }, { maxRent: 700 })).toEqual([
			{ kind: "pass", text: "Within your £700 budget" },
			{ kind: "pass", text: "EPC B: efficient to heat" }
		]);
	});
});

describe("AiService household advice (topic application + applicationId)", () => {
	const landlordId = "64b000000000000000000001";
	const lean = (value: unknown) => ({ populate() { return this; }, select() { return this; }, lean() { return this; }, exec: async () => value });
	function setup() {
		const application = {
			_id: "64b0000000000000000000a1",
			landlord: landlordId,
			listing: "64b0000000000000000000b1",
			applicants: [{ _id: "64b0000000000000000000c1", name: "Maya", documents: [] }]
		};
		const applicationModel = { findById: () => lean(application) };
		const listingModel = { findById: () => lean({ propertyTitle: "14 Cotham Grove", numOfPeople: 2, criteria: { guarantor: "NONE" } }) };
		const none = {} as any;
		const llm = { isConfigured: () => false };
		return new AiService(llm as any, none, none, none, listingModel as any, none, none, applicationModel as any, none, none, { get: () => undefined } as any);
	}

	it("lists the criteria the household misses and what each member still needs", async () => {
		const result = await setup().advice({ _id: landlordId, role: "LANDLORD_AGENCY" } as any, { topic: "application", applicationId: "64b0000000000000000000a1" });
		expect(result.title).toBe("Not qualified yet");
		expect(result.advice).toContain("This household doesn't qualify for 14 Cotham Grove yet");
		expect(result.advice).toContain("Household fills the property (1 of 2 people)");
		expect(result.advice).toMatch(/Maya: still needs /);
		expect(result.provider).toBe("rules");
	});

	it("refuses anyone outside the household and the listing's landlord", async () => {
		await expect(setup().advice({ _id: "64b0000000000000000000ff", role: "STUDENT" } as any, { topic: "application", applicationId: "64b0000000000000000000a1" }))
			.rejects.toThrow("not part of this application");
	});
});

describe("AiService bills advice", () => {
	it("ignores bills where the student's own share is already paid", async () => {
		const maya = "64b000000000000000000011";
		const tom = "64b000000000000000000012";
		const bills = [
			{ amount: 4000, status: "DUE", includedInRent: false, splitBetween: [maya, tom], paidShares: [maya] },
			{ amount: 6000, status: "DUE", includedInRent: false, splitBetween: [maya, tom], paidShares: [] }
		];
		const billModel = { find: () => ({ sort() { return this; }, lean() { return this; }, exec: async () => bills }) };
		const none = {} as any;
		const service = new AiService({ isConfigured: () => false } as any, none, none, none, none, billModel as any, none, none, none, none, { get: () => undefined } as any);
		const draft = await (service as any).billsAdvice({ _id: maya, role: "STUDENT" }, { _id: "t1", tenants: [maya, tom], documents: [] }, { propertyTitle: "14 Cotham Grove" });
		expect(draft.advice).toContain("1 bill is unpaid; your share is £30.");
	});

	it("quotes the same penny split as the Bills screen", async () => {
		const [a, b, c] = ["64b000000000000000000011", "64b000000000000000000012", "64b000000000000000000013"];
		const bills = [{ amount: 10001, status: "DUE", includedInRent: false, splitBetween: [a, b, c], paidShares: [] }];
		const billModel = { find: () => ({ sort() { return this; }, lean() { return this; }, exec: async () => bills }) };
		const none = {} as any;
		const service = new AiService({ isConfigured: () => false } as any, none, none, none, none, billModel as any, none, none, none, none, { get: () => undefined } as any);
		const draft = await (service as any).billsAdvice({ _id: c, role: "STUDENT" }, { _id: "t1", tenants: [a, b, c], documents: [] }, { propertyTitle: "14 Cotham Grove" });
		expect(draft.advice).toContain("your share is £33.33.");
	});

	it("quotes the energy allowance of the most recent billing period, not the first listed", async () => {
		const a = "64b000000000000000000011";
		const energy = (used: number, periodEnd: string) => ({ amount: used, category: "ENERGY", status: "PAID", includedInRent: true, periodStart: new Date(periodEnd.slice(0, 8) + "01"), periodEnd: new Date(periodEnd), splitBetween: [a], paidShares: [] });
		const bills = [energy(5000, "2026-08-31"), energy(9000, "2026-10-31")];
		const billModel = { find: () => ({ sort() { return this; }, lean() { return this; }, exec: async () => bills }) };
		const none = {} as any;
		const service = new AiService({ isConfigured: () => false } as any, none, none, none, none, billModel as any, none, none, none, none, { get: () => undefined } as any);
		const draft = await (service as any).billsAdvice({ _id: a, role: "STUDENT" }, { _id: "t1", tenants: [a], documents: [], energyAllowance: 6000 }, { propertyTitle: "14 Cotham Grove" });
		expect(draft.advice).toContain("£90");
	});
});

describe("AiService contract advice", () => {
	const none = {} as any;
	const service = new AiService({ isConfigured: () => false } as any, none, none, none, none, none, none, none, none, none, { get: () => undefined } as any);
	const user = { _id: "64b000000000000000000011", role: "STUDENT" };
	const tenancy = {
		startDate: new Date("2026-09-01T00:00:00Z"),
		periodic: true,
		status: "ACTIVE",
		documents: [{ type: "TENANCY_AGREEMENT", confirmedByLandlord: false }]
	};

	it("does not present an unconfirmed mailbox agreement as the tenancy contract", () => {
		const unconfirmed = (service as any).contractAdvice(user, tenancy, { propertyTitle: "14 Cotham Grove" });
		expect(unconfirmed.advice).toContain("No signed agreement is on file yet");

		const future = (service as any).contractAdvice(user, { ...tenancy, startDate: new Date(Date.now() + 864e5) }, { propertyTitle: "14 Cotham Grove" });
		expect(future.advice).toContain("starts on");

		const confirmed = (service as any).contractAdvice(
			user,
			{ ...tenancy, documents: [{ type: "TENANCY_AGREEMENT", confirmedByLandlord: true }] },
			{ propertyTitle: "14 Cotham Grove" }
		);
		expect(confirmed.advice).toContain("The signed agreement is in your documents");
	});

	it("gives Scottish notice rules and the date to give notice by when the landlord hopes to get the home back", () => {
		const scotland = { propertyTitle: "4 South St", nation: "SCOTLAND", availableUntil: new Date("2099-06-30T00:00:00Z") };
		const student = (service as any).contractAdvice(user, tenancy, scotland);
		expect(student.advice).toContain("28 days' notice in writing");
		expect(student.advice).toMatch(/by .*2 June 2099 at the latest/);
		expect(student.actions[1].link).toBe("https://www.gov.scot/policies/private-renting/");
		const landlord = (service as any).contractAdvice({ ...user, role: "LANDLORD_AGENCY" }, tenancy, scotland);
		expect(landlord.advice).toContain("First-tier Tribunal");
		expect(landlord.advice).toContain("that date doesn't end the tenancy");
	});

	it("does not tell tenants to give notice once notice is given or the tenancy has ended", () => {
		const scotland = { propertyTitle: "4 South St", nation: "SCOTLAND", availableUntil: new Date("2099-06-30T00:00:00Z") };
		expect((service as any).contractAdvice(user, tenancy, scotland).advice).toContain("To give notice in Seek");

		const noticed = (service as any).contractAdvice(
			user,
			{ ...tenancy, endDate: new Date("2027-06-30T23:00:00Z"), noticeGivenAt: new Date("2027-05-01T00:00:00Z") },
			scotland
		).advice;
		expect(noticed).toContain("Notice has been given: the tenancy ends on 1 July 2027.");
		expect(noticed).not.toContain("To give notice in Seek");
		expect(noticed).not.toContain("give your written notice");

		const ended = (service as any).contractAdvice(user, { ...tenancy, status: "ENDED", endDate: new Date("2027-06-30T23:00:00Z") }, scotland).advice;
		expect(ended).toContain("This tenancy has ended.");
		expect(ended).not.toContain("To give notice in Seek");
	});

	it("tells a Scottish tenant they can only give notice once they have moved in", () => {
		const scotland = { propertyTitle: "4 South St", nation: "SCOTLAND", availableUntil: new Date("2099-06-30T00:00:00Z") };
		const advice = (service as any).contractAdvice(user, { ...tenancy, startDate: new Date(Date.now() + 30 * 864e5) }, scotland).advice;
		expect(advice).toContain("You can only give notice once you have moved in.");
		expect(advice).not.toContain("28 days' notice");
		expect(advice).not.toContain("To give notice in Seek");
		expect(advice).not.toContain("give your written notice");
	});
});

describe("AiService advice for a home in Scotland", () => {
	const none = {} as any;
	const billModel = { find: () => ({ sort() { return this; }, lean() { return this; }, exec: async () => [] }) };
	const service = new AiService({ isConfigured: () => false } as any, none, none, none, none, billModel as any, none, none, none, none, { get: () => undefined } as any);
	const student = { _id: "64b000000000000000000011", role: "STUDENT" };
	const listing = { propertyTitle: "3 North Street", nation: "SCOTLAND" };

	it("uses the Scottish schemes, the two-month cap and 30 working days from the start", () => {
		// £650 a month, £1,300 deposit: exactly two months, so within the Scottish cap (five weeks would be £750).
		const tenancy = { _id: "t1", tenants: [student._id], documents: [], monthlyRent: 65000, depositAmount: 130000, startDate: new Date("2026-09-01T00:00:00Z") };
		const draft = (service as any).depositAdvice(student, tenancy, listing, new Date("2026-09-02T00:00:00Z"));
		expect(draft.advice).toContain("SafeDeposits Scotland, Letting Protection Service Scotland or mydeposits Scotland by 13 October 2026");
		expect(draft.advice).toContain("within the legal cap of two months' rent (£1300).");
		expect(draft.advice).not.toMatch(/DPS|TDS|five weeks/);
	});

	it("links council tax to mygov.scot, not GOV.UK", async () => {
		const draft = await (service as any).billsAdvice(student, { _id: "t1", tenants: [student._id], documents: [] }, listing);
		expect(draft.actions.map((action: { link: string }) => action.link).join(" ")).toContain("mygov.scot/council-tax");
		expect(JSON.stringify(draft)).not.toContain("gov.uk");
	});
});

describe("AiService advice for a home in Northern Ireland", () => {
	const none = {} as any;
	const billModel = { find: () => ({ sort() { return this; }, lean() { return this; }, exec: async () => [] }) };
	const service = new AiService({ isConfigured: () => false } as any, none, none, none, none, billModel as any, none, none, none, none, { get: () => undefined } as any);
	const student = { _id: "64b000000000000000000011", role: "STUDENT" };
	const landlord = { _id: "64b000000000000000000012", role: "LANDLORD_AGENCY" };
	const listing = { propertyTitle: "9 University St", nation: "NORTHERN_IRELAND" };
	const tenancy = { _id: "t1", tenants: [student._id], documents: [], startDate: new Date("2026-09-01T00:00:00Z"), periodic: true };

	it("talks about domestic rates with a nidirect link, never council tax exemptions or GOV.UK", async () => {
		for (const draft of [
			await (service as any).billsAdvice(student, null, listing),
			await (service as any).billsAdvice(student, tenancy, listing),
			await (service as any).billsAdvice(landlord, tenancy, listing)
		]) {
			expect(draft.advice).toContain("domestic rates");
			expect(draft.advice).toContain("Land & Property Services");
			expect(draft.advice).not.toMatch(/exempt|certificate/);
			expect(draft.actions.map((action: { link: string }) => action.link)).toContain("https://www.nidirect.gov.uk/articles/rates-rental-properties");
			expect(JSON.stringify(draft)).not.toContain("www.gov.uk");
		}
	});

	it("links contract advice to nidirect private renting, not the England-only GOV.UK page", () => {
		const draft = (service as any).contractAdvice(student, tenancy, listing);
		expect(draft.actions[1].link).toBe("https://www.nidirect.gov.uk/articles/private-rent-and-tenancies");
		expect((service as any).contractAdvice(student, tenancy, { ...listing, nation: "ENGLAND" }).actions[1].link).toBe("https://www.gov.uk/private-renting");
	});
});

describe("AiService draftAdvice data loading", () => {
	const chain = (result: unknown) => {
		const q: any = { select: jest.fn(() => q), lean: () => q, exec: async () => result };
		return q;
	};
	const user = { _id: "64b000000000000000000011", role: "STUDENT" };

	it("loads availableUntil so contract advice gives the notice date", async () => {
		// Like Mongo, only return the fields the query selects.
		const doc: any = { propertyTitle: "4 South St", nation: "SCOTLAND", availableUntil: new Date("2099-06-30T00:00:00Z") };
		const listingModel = {
			findById: () => {
				const q: any = { select: (fields: string) => { q.picked = Object.fromEntries(fields.split(" ").map(f => [f, doc[f]])); return q; }, lean: () => q, exec: async () => q.picked };
				return q;
			}
		};
		const none = {} as any;
		const service = new AiService({ isConfigured: () => false } as any, none, none, none, listingModel as any, none, none, none, none, none, { get: () => undefined } as any);
		jest.spyOn(service as any, "findTenancy").mockResolvedValue({ startDate: new Date("2026-09-01T00:00:00Z"), periodic: true, status: "ACTIVE", documents: [] });
		const draft = await (service as any).draftAdvice(user, { topic: "contract", tenancyId: "t1" }, new Date("2026-12-01T00:00:00Z"));
		expect(draft.advice).toMatch(/by .*2 June 2099 at the latest/);
	});

	describe("guarantor advice", () => {
		const required = { name: "Guarantor", desc: "UK guarantor", required: true };
		async function run(listing: object, stage = "SENT", ended: unknown[] = []) {
			const apps = [{ _id: "a1", listing: "l1", stage }];
			const appModel = { find: jest.fn(() => chain(apps.filter(a => !["REJECTED", "WITHDRAWN"].includes(a.stage)))) };
			const listingModel = { find: jest.fn((f: any) => chain(f._id.$in.length ? [{ propertyTitle: "14 Cotham Grove", ...listing }] : [])) };
			const tenancyModel = { distinct: () => ({ exec: async () => ended }) };
			const none = {} as any;
			const service = new AiService({ isConfigured: () => false } as any, none, none, tenancyModel as any, listingModel as any, none, none, appModel as any, none, none, { get: () => undefined } as any);
			const draft = await (service as any).guarantorAdvice(user);
			return { advice: draft.advice as string, appModel, listingModel };
		}

		it("flags a home that requires a guarantor", async () => {
			expect((await run({ requirements: [required] })).advice).toContain("14 Cotham Grove asks for a guarantor");
		});
		it("does not flag criteria NONE, an optional line, or an ended let", async () => {
			expect((await run({ requirements: [required], criteria: { guarantor: "NONE" } })).advice).not.toContain("asks for a guarantor");
			expect((await run({ requirements: [{ ...required, required: false }] })).advice).not.toContain("asks for a guarantor");
			expect((await run({ requirements: [required] }, "SIGNED", ["a1"])).advice).not.toContain("asks for a guarantor");
		});
		it("ignores a rejected application and queries only open stages", async () => {
			const { advice, appModel } = await run({ requirements: [required] }, "REJECTED");
			expect(advice).not.toContain("asks for a guarantor");
			expect(appModel.find).toHaveBeenCalledWith(expect.objectContaining({ stage: { $nin: expect.arrayContaining(["REJECTED", "WITHDRAWN"]) } }));
		});
	});
});

import { ConflictException } from "@nestjs/common";
import { Types } from "mongoose";
import { documentSignature, isValidSignature, renderAgreement, renderPrescribedInformation } from "./contract-documents";
import { ContractStatus, ContractTemplateKind, DeductionStatus } from "./contract.schema";
import { ContractsService } from "./contracts.service";
import { TenancyStatus } from "../tenancies/tenancy.enums";

const data = {
	kind: ContractTemplateKind.ENGLAND_ASSURED_PERIODIC,
	title: "Assured periodic tenancy agreement",
	landlord: { name: "Priya <script>alert(1)</script>", email: "priya@example.com" },
	tenants: [{ name: "Maya" }, { name: "Tom" }],
	address: "14 Cotham Grove, Bristol",
	startDate: new Date("2026-09-01T00:00:00Z"),
	monthlyRent: 69500,
	depositAmount: 80100,
	depositScheme: "DPS"
};

describe("Seek agreement documents", () => {
	it("renders the England agreement with escaped values and household totals", () => {
		const html = renderAgreement(data);
		expect(html).toContain("assured periodic tenancy under the Housing Act 1988");
		expect(html).toContain("£1,390.00 a month");
		expect(html).toContain("On the 1st of each month");
		expect(html).not.toContain("<script>");
		expect(html).toContain("&lt;script&gt;");
	});

	it("uses Welsh law and wording for an occupation contract", () => {
		const html = renderAgreement({ ...data, kind: ContractTemplateKind.WALES_STANDARD_OCCUPATION });
		expect(html).toContain("Renting Homes (Wales) Act 2016");
		expect(html).toContain("Contract-holders");
		// Wales sets no cap on a security deposit.
		expect(html).not.toMatch(/weeks' rent/);
	});

	it("states the English deposit cap: five weeks, six once the home's rent is £50,000 a year", () => {
		expect(renderAgreement(data)).toContain("The deposit is no more than five weeks' rent.");
		// 6 tenants × £700 = £50,400 a year.
		const hmo = { ...data, monthlyRent: 70000, tenants: Array.from({ length: 6 }, (_, i) => ({ name: `T${i}` })) };
		expect(renderAgreement(hmo)).toContain("The deposit is no more than six weeks' rent.");
	});

	it("prints the Rent Smart Wales number and the HMO licence under their own labels in Wales only", () => {
		const html = renderAgreement({ ...data, kind: ContractTemplateKind.WALES_STANDARD_OCCUPATION, rentSmartWales: "RSW-12345", licenceNumber: "HMO-678" });
		expect(html).toContain("<td>Rent Smart Wales registration / licence</td><td>RSW-12345</td>");
		expect(html).toContain("<td>HMO / selective licence</td><td>HMO-678</td>");
		const england = renderAgreement({ ...data, rentSmartWales: "RSW-12345", licenceNumber: "HMO-678" });
		expect(england).not.toContain("RSW-12345");
	});

	it("lists each recorded tenant signature and does not claim the landlord signs", () => {
		const unsigned = renderAgreement(data);
		expect(unsigned).toContain("Each tenant signs this agreement electronically in Seek.");
		expect(unsigned).not.toContain("and the landlord sign");
		expect(unsigned).toContain("No signatures yet.");
		const html = renderAgreement({ ...data, signatures: [{ name: "Maya", signedAt: new Date("2026-09-02T08:05:00Z") }, { email: "tom@example.com", signedAt: new Date("2026-09-03T17:30:00Z") }] });
		expect(html).toContain("<td>Maya</td><td>Signed 2026-09-02 08:05 UTC</td>");
		expect(html).toContain("<td>tom@example.com</td><td>Signed 2026-09-03 17:30 UTC</td>");
		expect(html).not.toContain("No signatures yet.");
	});

	it("lists the deposit scheme in the prescribed information", () => {
		const html = renderPrescribedInformation(data);
		expect(html).toContain("Deposit Protection Service");
		expect(html).toContain("£1,602.00");
	});

	const contact = {
		...data,
		landlord: { name: "Priya", email: "priya@example.com", phone: "07700 900123", address: "2 Park Row, Bristol, BS1 5LJ" },
		tenants: [{ name: "Maya", email: "maya@example.com", phone: "07700 900456" }, { name: "Tom", email: "tom@example.com" }]
	};

	it("gives the postal address for notices in the agreement, with email and phone as extra contacts", () => {
		for (const kind of [ContractTemplateKind.ENGLAND_ASSURED_PERIODIC, ContractTemplateKind.WALES_STANDARD_OCCUPATION]) {
			const html = renderAgreement({ ...contact, kind });
			expect(html).toContain("<td>Landlord&#39;s address for notices</td><td>2 Park Row, Bristol, BS1 5LJ</td>");
			expect(html).toContain("<td>Landlord&#39;s email</td><td>priya@example.com</td>");
			expect(html).toContain("<td>Landlord&#39;s phone</td><td>07700 900123</td>");
		}
		// Contracts drafted before the address existed still render, with the email as before.
		expect(renderAgreement(data)).toContain("<td>Landlord&#39;s address for notices</td><td>priya@example.com</td>");
	});

	it("puts the landlord's and tenants' contact details and a landlord signature line in the prescribed information", () => {
		const html = renderPrescribedInformation(contact);
		expect(html).toContain("<td>Postal address</td><td>2 Park Row, Bristol, BS1 5LJ</td>");
		expect(html).toContain("<td>Phone</td><td>07700 900123</td>");
		expect(html).toContain("<td>Email</td><td>priya@example.com</td>");
		expect(html).toContain("<td>Phone</td><td>07700 900456</td>");
		expect(html).toContain("<td>Contact details at the end of the tenancy:</td><td>maya@example.com, 07700 900456; new address: ____________________</td>");
		expect(html).toContain("<td>Contact details at the end of the tenancy:</td><td>tom@example.com; new address: ____________________</td>");
		expect(html).toContain("<h2>Landlord's certificate</h2>");
		expect(html).toContain("<td>Signature</td><td>______________________________</td>");
		expect(html).toContain("<td>Date</td><td>______________________________</td>");
	});

	it("only accepts the signature for that contract and document", () => {
		const sig = documentSignature("secret", "abc", "agreement");
		expect(isValidSignature("secret", "abc", "agreement", sig)).toBe(true);
		expect(isValidSignature("secret", "abc", "prescribed-information", sig)).toBe(false);
		expect(isValidSignature("other", "abc", "agreement", sig)).toBe(false);
		expect(isValidSignature("secret", "abc", "agreement", "nope")).toBe(false);
	});
});

describe("ContractsService renderDocument", () => {
	const lean = <T>(value: T) => ({ lean: () => ({ exec: () => Promise.resolve(value) }) });

	it("shows who signed and when on the filed agreement", async () => {
		const maya = new Types.ObjectId();
		const contract = {
			_id: new Types.ObjectId(),
			tenancy: new Types.ObjectId(),
			title: "Assured periodic tenancy agreement",
			templateKind: ContractTemplateKind.ENGLAND_ASSURED_PERIODIC,
			signatures: [{ user: maya, signedAt: new Date("2026-09-02T08:05:00Z") }]
		};
		const tenancy = { landlord: { name: "Priya" }, tenants: [{ name: "Maya" }, { name: "Tom" }], startDate: new Date("2026-09-01"), monthlyRent: 50000, depositAmount: 50000 };
		const tenancyQuery: any = { populate: () => tenancyQuery, ...lean(tenancy) };
		const userModel = { find: jest.fn(() => lean([{ _id: maya, name: "Maya" }])) };
		const service = new ContractsService(
			{ findById: () => lean(contract) } as any, {} as any, {} as any, { findById: () => tenancyQuery } as any, {} as any,
			{} as any, {} as any, { get: () => "secret" } as any, userModel as any
		);
		const id = contract._id.toString();
		const html = await service.renderDocument(id, "agreement", documentSignature("secret", id, "agreement"));
		expect(html).toContain("<td>Maya</td><td>Signed 2026-09-02 08:05 UTC</td>");
		expect(html).not.toContain("<td>Tom</td><td>Signed");
		expect(userModel.find).toHaveBeenCalledWith({ _id: { $in: [maya] } }, { name: 1, email: 1 });
	});

	it("keeps the signed terms after the listing or a tenant changes, but reads deposit protection live", async () => {
		const maya = new Types.ObjectId();
		let stored: any = {
			_id: new Types.ObjectId(),
			tenancy: new Types.ObjectId(),
			status: ContractStatus.SENT,
			title: "Assured periodic tenancy agreement",
			templateKind: ContractTemplateKind.ENGLAND_ASSURED_PERIODIC,
			signatures: []
		};
		const populated: any = {
			landlord: { name: "Priya" },
			tenants: [{ name: "Maya" }],
			listing: { streetAddress: "14 Cotham Grove", cityTown: "Bristol", billsIncluded: true },
			startDate: new Date("2026-09-01"),
			monthlyRent: 50000,
			depositAmount: 50000
		};
		const tenancyQuery: any = { populate: () => tenancyQuery, lean: () => ({ exec: () => Promise.resolve(structuredClone(populated)) }) };
		const contractModel = {
			findById: () => lean(stored),
			findOneAndUpdate: jest.fn((_filter: any, update: any) => {
				stored = update.$push
					? { ...stored, signatures: [...stored.signatures, update.$push.signatures] }
					: { ...stored, ...update.$set };
				return lean(stored);
			})
		};
		let mayaName = "Maya";
		const userModel = { find: (filter: any) => lean(filter.deletedAt ? [] : [{ _id: maya, name: mayaName, email: "maya@example.com" }]) };
		const tenancy = { _id: stored.tenancy, landlord: new Types.ObjectId(), tenants: [maya], status: TenancyStatus.ACTIVE };
		const service = new ContractsService(
			contractModel as any, {} as any, {} as any, { findById: () => tenancyQuery } as any, {} as any,
			{ findForTenant: jest.fn().mockResolvedValue(tenancy), appendDocument: jest.fn() } as any,
			{ notify: jest.fn(), notifyMany: jest.fn() } as any, { get: () => "secret" } as any, userModel as any
		);
		const id = stored._id.toString();
		await service.sign(id, { _id: maya } as any);
		expect(stored.status).toBe(ContractStatus.SIGNED);
		expect(stored.snapshot).toEqual(expect.objectContaining({ address: "14 Cotham Grove, Bristol", billsIncluded: true }));
		expect(stored.snapshot.signatures).toBeUndefined();

		populated.listing = { streetAddress: "1 Other Road", cityTown: "Leeds", billsIncluded: false };
		populated.tenants = [{ name: "Deleted user" }];
		mayaName = "Deleted user";
		populated.depositScheme = "DPS";
		const html = await service.renderDocument(id, "agreement", documentSignature("secret", id, "agreement"));
		expect(html).toContain("14 Cotham Grove, Bristol");
		expect(html).toContain("Included in the rent");
		expect(html).not.toContain("1 Other Road");
		expect(html).not.toContain("Deleted user");
		expect(html).toContain("<td>Maya</td><td>Signed");
		// A landlord who adds their address after signing can still serve complete prescribed information.
		populated.landlord = { name: "Priya", phone: "07700 900123", postalAddress: { line1: "2 Park Row", town: "Bristol", postcode: "BS1 5LJ" } };
		expect(await service.renderDocument(id, "agreement", documentSignature("secret", id, "agreement"))).not.toContain("2 Park Row");
		const info = await service.renderDocument(id, "prescribed-information", documentSignature("secret", id, "prescribed-information"));
		expect(info).toContain("Deposit Protection Service");
		expect(info).toContain("<td>Postal address</td><td>2 Park Row, Bristol, BS1 5LJ</td>");
		expect(info).toContain("<td>Phone</td><td>07700 900123</td>");
	});

	it("freezes the terms at the first signature, so a later edit never lands under an earlier signature", async () => {
		const [maya, tom] = [new Types.ObjectId(), new Types.ObjectId()];
		let stored: any = {
			_id: new Types.ObjectId(),
			tenancy: new Types.ObjectId(),
			status: ContractStatus.SENT,
			title: "Assured periodic tenancy agreement",
			templateKind: ContractTemplateKind.ENGLAND_ASSURED_PERIODIC,
			signatures: []
		};
		const populated: any = {
			landlord: { name: "Priya" },
			tenants: [{ name: "Maya" }, { name: "Tom" }],
			listing: { streetAddress: "14 Cotham Grove", cityTown: "Bristol", billsIncluded: true },
			startDate: new Date("2026-09-01"),
			monthlyRent: 50000,
			depositAmount: 50000
		};
		const tenancyQuery: any = { populate: () => tenancyQuery, lean: () => ({ exec: () => Promise.resolve(structuredClone(populated)) }) };
		const contractModel = {
			findById: () => lean(stored),
			findOneAndUpdate: jest.fn((_filter: any, update: any) => {
				stored = update.$push
					? { ...stored, signatures: [...stored.signatures, update.$push.signatures] }
					: { ...stored, ...update.$set };
				return lean(stored);
			})
		};
		const userModel = { find: (filter: any) => lean(filter.deletedAt ? [] : [{ _id: maya, name: "Maya" }, { _id: tom, name: "Tom" }]) };
		const tenancy = { _id: stored.tenancy, landlord: new Types.ObjectId(), tenants: [maya, tom], status: TenancyStatus.ACTIVE };
		const service = new ContractsService(
			contractModel as any, {} as any, {} as any, { findById: () => tenancyQuery } as any, {} as any,
			{ findForTenant: jest.fn().mockResolvedValue(tenancy), appendDocument: jest.fn() } as any,
			{ notify: jest.fn(), notifyMany: jest.fn() } as any, { get: () => "secret" } as any, userModel as any
		);
		const id = stored._id.toString();
		const render = () => service.renderDocument(id, "agreement", documentSignature("secret", id, "agreement"));

		await service.sign(id, { _id: maya } as any);
		expect(stored.status).toBe(ContractStatus.SENT);
		expect(stored.snapshot).toEqual(expect.objectContaining({ billsIncluded: true }));

		populated.listing = { ...populated.listing, billsIncluded: false };
		expect(await render()).toContain("Included in the rent");
		await service.sign(id, { _id: tom } as any);
		expect(stored.status).toBe(ContractStatus.SIGNED);
		expect(stored.snapshot).toEqual(expect.objectContaining({ billsIncluded: true, signers: expect.any(Array) }));
		const html = await render();
		expect(html).toContain("Included in the rent");
		expect(html).not.toContain("Not included");
		// The terms were frozen once, by the first signature only.
		expect(contractModel.findOneAndUpdate.mock.calls.filter(([, update]: any) => update.$set?.snapshot && !update.$set.status)).toHaveLength(1);
	});

	it("keeps the deposit scheme the tenants signed in the agreement, while the prescribed information shows the live one", async () => {
		const maya = new Types.ObjectId();
		const live: any = { landlord: { name: "Priya" }, tenants: [{ name: "Maya" }], startDate: new Date("2026-09-01"), monthlyRent: 50000, depositAmount: 50000, depositScheme: "DPS" };
		const tenancyQuery: any = { populate: () => tenancyQuery, lean: () => ({ exec: () => Promise.resolve(structuredClone(live)) }) };
		const contract: any = {
			_id: new Types.ObjectId(),
			tenancy: new Types.ObjectId(),
			title: "Assured periodic tenancy agreement",
			templateKind: ContractTemplateKind.ENGLAND_ASSURED_PERIODIC,
			signatures: []
		};
		const service = new ContractsService(
			{ findById: () => lean(contract) } as any, {} as any, {} as any, { findById: () => tenancyQuery } as any, {} as any,
			{} as any, {} as any, { get: () => "secret" } as any, { find: () => lean([{ _id: maya, name: "Maya" }]) } as any
		);
		const id = contract._id.toString();
		const render = (doc: "agreement" | "prescribed-information") => service.renderDocument(id, doc, documentSignature("secret", id, doc));

		// Unsigned: the agreement follows the live tenancy.
		expect(await render("agreement")).toContain("Deposit Protection Service");

		contract.snapshot = { ...data, landlord: { name: "Priya" }, tenants: [{ name: "Maya" }], depositScheme: "DPS", signers: [{ user: maya.toString(), name: "Maya" }] };
		contract.signatures = [{ user: maya, signedAt: new Date("2026-09-02T08:05:00Z") }];
		live.depositScheme = "TDS";
		const agreement = await render("agreement");
		expect(agreement).toContain("Deposit Protection Service");
		expect(agreement).not.toContain("Tenancy Deposit Scheme");
		const info = await render("prescribed-information");
		expect(info).toContain("Tenancy Deposit Scheme");
		expect(info).not.toContain("Deposit Protection Service");
	});
});

describe("ContractsService deductions", () => {
	const lean = <T>(value: T) => ({ lean: () => ({ exec: () => Promise.resolve(value) }) });
	const maya = new Types.ObjectId();
	const tom = new Types.ObjectId();
	const id = new Types.ObjectId().toString();
	const tenancy = { _id: new Types.ObjectId(), landlord: new Types.ObjectId(), tenants: [maya, tom], depositAmount: 80000, status: TenancyStatus.ENDED };

	function setup(contract: Record<string, unknown>, deleted: Types.ObjectId[] = [], current: Record<string, unknown> = tenancy) {
		let stored: any = { _id: new Types.ObjectId(), tenancy: tenancy._id, status: ContractStatus.SIGNED, ...contract };
		const contractModel = {
			findById: jest.fn(() => lean(stored)),
			exists: jest.fn().mockResolvedValue(null),
			findByIdAndUpdate: jest.fn((_id, update: any) => lean((stored = { ...stored, ...update.$set }))),
			findOneAndUpdate: jest.fn((filter: any, update: any) => {
				if ("deductions.responses" in filter && JSON.stringify(filter["deductions.responses"]) !== JSON.stringify(stored.deductions.responses)) {
					return lean(null);
				}
				stored = {
					...stored,
					deductions: { ...stored.deductions, responses: update.$set["deductions.responses"], status: update.$set["deductions.status"] }
				};
				return lean(stored);
			})
		};
		const tenancies = { findForLandlord: jest.fn().mockResolvedValue(current), findForTenant: jest.fn().mockResolvedValue(current) };
		const notifications = { notify: jest.fn(), notifyMany: jest.fn() };
		const service = new ContractsService(
			contractModel as any,
			{} as any,
			{} as any,
			{} as any,
			{} as any,
			tenancies as any,
			notifications as any,
			{ get: () => "secret" } as any,
			{ find: jest.fn(() => lean(deleted.map(_id => ({ _id })))) } as any
		);
		return { service, notifications, contractModel, current: () => stored };
	}

	it("refuses deductions above the household's deposit", async () => {
		const { service } = setup({});
		await expect(
			service.proposeDeductions(id, { items: [{ description: "Carpet", amount: 160001 }] }, { _id: tenancy.landlord } as any)
		).rejects.toThrow("more than the £1600.00 deposit");
	});

	it("proposes returning the whole deposit when the list is empty", async () => {
		const { service, current, notifications } = setup({});
		await service.proposeDeductions(id, { items: [] }, { _id: tenancy.landlord } as any);
		expect(current().deductions.total).toBe(0);
		expect(current().deductions.status).toBe(DeductionStatus.PROPOSED);
		expect(notifications.notifyMany).toHaveBeenCalledWith([expect.objectContaining({ title: "Your landlord will return the whole deposit" }), expect.anything()]);
	});

	it("does not wait for a co-tenant who deleted their account", async () => {
		const { service } = setup({}, [tom]);
		await service.proposeDeductions(id, { items: [{ description: "Carpet", amount: 12000 }] }, { _id: tenancy.landlord } as any);
		const accepted = await service.respondToDeductions(id, { accept: true }, { _id: maya } as any);
		expect(accepted!.deductions!.status).toBe(DeductionStatus.ACCEPTED);
	});

	it("is ACCEPTED only once every tenant agrees, and the landlord is told", async () => {
		const { service, notifications } = setup({});
		await service.proposeDeductions(id, { items: [{ description: "Carpet", amount: 12000 }] }, { _id: tenancy.landlord } as any);
		const first = await service.respondToDeductions(id, { accept: true }, { _id: maya } as any);
		expect(first!.deductions!.status).toBe(DeductionStatus.PROPOSED);
		const second = await service.respondToDeductions(id, { accept: true }, { _id: tom } as any);
		expect(second!.deductions!.status).toBe(DeductionStatus.ACCEPTED);
		expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Tenants accepted the deductions" }));
	});

	it("refuses an answer built on a stale read instead of erasing another tenant's", async () => {
		const { service, contractModel, current } = setup({});
		await service.proposeDeductions(id, { items: [{ description: "Carpet", amount: 12000 }] }, { _id: tenancy.landlord } as any);
		const stale = current();
		await service.respondToDeductions(id, { accept: false, note: "Already stained" }, { _id: maya } as any);
		contractModel.findById.mockReturnValueOnce(lean(stale));
		await expect(service.respondToDeductions(id, { accept: true }, { _id: tom } as any)).rejects.toThrow("Reload");
		expect(current().deductions.status).toBe(DeductionStatus.DISPUTED);
	});

	it("lets the landlord re-propose after a dispute, clearing earlier answers", async () => {
		const { service, current } = setup({});
		const landlord = { _id: tenancy.landlord } as any;
		await service.proposeDeductions(id, { items: [{ description: "Carpet", amount: 12000 }] }, landlord);
		await service.respondToDeductions(id, { accept: false, note: "Already stained" }, { _id: maya } as any);
		expect(current().deductions.status).toBe(DeductionStatus.DISPUTED);
		const result = await service.proposeDeductions(id, { items: [{ description: "Carpet", amount: 6000 }] }, landlord);
		expect(result!.deductions!.status).toBe(DeductionStatus.PROPOSED);
		expect(result!.deductions!.responses).toEqual([]);
	});

	it("refuses to re-propose deductions the tenants already accepted", async () => {
		const { service, current } = setup({});
		const landlord = { _id: tenancy.landlord } as any;
		await service.proposeDeductions(id, { items: [{ description: "Carpet", amount: 12000 }] }, landlord);
		await service.respondToDeductions(id, { accept: true }, { _id: maya } as any);
		await service.respondToDeductions(id, { accept: true }, { _id: tom } as any);
		await expect(service.proposeDeductions(id, { items: [{ description: "Carpet", amount: 60000 }] }, landlord))
			.rejects.toThrow("These deductions are already accepted.");
		expect(current().deductions.total).toBe(12000);
	});

	it("refuses deductions when another agreement of the tenancy already has some", async () => {
		const { service, contractModel, current } = setup({});
		contractModel.exists.mockResolvedValueOnce({ _id: new Types.ObjectId() });
		await expect(service.proposeDeductions(id, { items: [{ description: "Carpet", amount: 12000 }] }, { _id: tenancy.landlord } as any))
			.rejects.toThrow("already proposed on another agreement");
		expect(contractModel.exists).toHaveBeenCalledWith({
			tenancy: tenancy._id,
			_id: { $ne: current()._id },
			"deductions.status": { $in: [DeductionStatus.PROPOSED, DeductionStatus.ACCEPTED, DeductionStatus.DISPUTED] }
		});
		expect(contractModel.findByIdAndUpdate).not.toHaveBeenCalled();
	});

	it("refuses deductions mid-tenancy, even with a landlord's end proposal pending", async () => {
		const landlord = { _id: tenancy.landlord } as any;
		for (const state of [{}, { endProposedDate: new Date("2027-06-30") }]) {
			const { service, contractModel } = setup({}, [], { ...tenancy, status: TenancyStatus.ACTIVE, ...state });
			await expect(service.proposeDeductions(id, { items: [] }, landlord)).rejects.toThrow(ConflictException);
			expect(contractModel.findByIdAndUpdate).not.toHaveBeenCalled();
		}
	});

	it("opens deductions once every tenant agreed the end or gave notice", async () => {
		const landlord = { _id: tenancy.landlord } as any;
		for (const state of [{ endAgreedAt: new Date() }, { noticeGivenAt: new Date() }]) {
			const { service, current } = setup({}, [], { ...tenancy, status: TenancyStatus.ACTIVE, ...state });
			await service.proposeDeductions(id, { items: [] }, landlord);
			expect(current().deductions.status).toBe(DeductionStatus.PROPOSED);
		}
	});

	it("lets tenants dispute, never accept, a proposal made before the end", async () => {
		const early = { items: [], total: 0, status: DeductionStatus.PROPOSED, responses: [], proposedAt: new Date() };
		const { service, current } = setup({ deductions: early }, [], { ...tenancy, status: TenancyStatus.ACTIVE });
		await expect(service.respondToDeductions(id, { accept: true }, { _id: maya } as any)).rejects.toThrow(ConflictException);
		expect(current().deductions.status).toBe(DeductionStatus.PROPOSED);
		const disputed = await service.respondToDeductions(id, { accept: false, note: "Not moved out yet" }, { _id: maya } as any);
		expect(disputed!.deductions!.status).toBe(DeductionStatus.DISPUTED);
	});

	it("locks the check-in inventory once the tenancy has ended or deductions exist", async () => {
		const landlord = { _id: tenancy.landlord } as any;
		const inventory = { items: [{ room: "Bedroom", item: "Carpet", condition: "New" }] } as any;
		const early = { items: [], total: 0, status: DeductionStatus.DISPUTED, responses: [], proposedAt: new Date() };
		for (const [contract, state] of [
			[{}, { status: TenancyStatus.ENDED }],
			[{ deductions: early }, { status: TenancyStatus.ACTIVE }]
		] as const) {
			const { service, contractModel } = setup(contract, [], { ...tenancy, ...state });
			await expect(service.setInventory(id, inventory, landlord)).rejects.toThrow(ConflictException);
			expect(contractModel.findByIdAndUpdate).not.toHaveBeenCalled();
		}
		for (const state of [{ endProposedDate: new Date("2027-06-30") }, { noticeGivenAt: new Date("2027-06-30") }, { endAgreedAt: new Date("2027-06-30") }]) {
			const { service, current } = setup({}, [], { ...tenancy, status: TenancyStatus.ACTIVE, ...state });
			await service.setInventory(id, inventory, landlord);
			expect(current().inventory.items).toHaveLength(1);
		}
	});

	it("is DISPUTED as soon as one tenant disagrees", async () => {
		const { service } = setup({});
		await service.proposeDeductions(id, { items: [{ description: "Carpet", amount: 12000 }] }, { _id: tenancy.landlord } as any);
		const result = await service.respondToDeductions(id, { accept: false, note: "Already stained" }, { _id: maya } as any);
		expect(result!.deductions!.status).toBe(DeductionStatus.DISPUTED);
	});
});

describe("ContractsService send", () => {
	const lean = <T>(value: T) => ({ lean: () => ({ exec: () => Promise.resolve(value) }) });
	const maya = new Types.ObjectId();
	const tenancy = { _id: new Types.ObjectId(), landlord: new Types.ObjectId(), tenants: [maya], status: TenancyStatus.ACTIVE };
	const contract = { _id: new Types.ObjectId(), tenancy: tenancy._id, status: ContractStatus.DRAFT, title: "Tenancy agreement" };

	it("emails each tenant as well as notifying them, and a mail failure does not undo the send", async () => {
		const contractModel = {
			findById: () => lean(contract),
			findOneAndUpdate: () => lean({ ...contract, status: ContractStatus.SENT })
		};
		const userModel = { find: () => lean([{ _id: maya, email: "maya@example.com", name: "Maya" }]) };
		const mail = { sendContractSentEmail: jest.fn().mockRejectedValue(new Error("Mailgun down")) };
		const notifications = { notifyMany: jest.fn() };
		const service = new ContractsService(
			contractModel as any, {} as any, {} as any, {} as any, {} as any,
			{ findForLandlord: jest.fn().mockResolvedValue(tenancy) } as any,
			notifications as any, { get: () => "secret" } as any, userModel as any, mail as any
		);
		const sent = await service.send(contract._id.toString(), { _id: tenancy.landlord } as any);
		expect(sent!.status).toBe(ContractStatus.SENT);
		expect(notifications.notifyMany).toHaveBeenCalled();
		// The contract's tenancy, not the student's current one (a next-year agreement).
		expect(mail.sendContractSentEmail).toHaveBeenCalledWith("maya@example.com", "Maya", "Tenancy agreement", `/student/home?tenancy=${tenancy._id}`);
	});

	it("refuses (409) while invited students have not accepted, leaving the draft unsent", async () => {
		const contractModel = { findById: () => lean(contract), findOneAndUpdate: jest.fn() };
		const notifications = { notifyMany: jest.fn() };
		const pending = { ...tenancy, status: TenancyStatus.PENDING_ACCEPTANCE, tenants: [], pendingTenants: [maya] };
		const service = new ContractsService(
			contractModel as any, {} as any, {} as any, {} as any, {} as any,
			{ findForLandlord: jest.fn().mockResolvedValue(pending) } as any,
			notifications as any, { get: () => "secret" } as any, {} as any, {} as any
		);
		await expect(service.send(contract._id.toString(), { _id: tenancy.landlord } as any)).rejects.toBeInstanceOf(ConflictException);
		expect(contractModel.findOneAndUpdate).not.toHaveBeenCalled();
		expect(notifications.notifyMany).not.toHaveBeenCalled();
	});

	const seekDraft = { ...contract, templateKind: ContractTemplateKind.ENGLAND_ASSURED_PERIODIC };
	const withOwner = (doc: Record<string, unknown>, owner: Record<string, unknown> | null) => {
		const contractModel = { findById: () => lean(doc), findOneAndUpdate: jest.fn(() => lean({ ...doc, status: ContractStatus.SENT })) };
		const userModel = { findById: jest.fn(() => lean(owner)), find: () => lean([]) };
		const service = new ContractsService(
			contractModel as any, {} as any, {} as any, {} as any, {} as any,
			{ findForLandlord: jest.fn().mockResolvedValue(tenancy) } as any,
			{ notifyMany: jest.fn() } as any, { get: () => "secret" } as any, userModel as any
		);
		return { service, contractModel, userModel };
	};

	it("refuses (409) to send a Seek draft while the owner has no postal address or phone, and checks the owner, not the team member", async () => {
		for (const owner of [{ phone: "07700 900123" }, { postalAddress: { line1: "2 Park Row" } }, null]) {
			const { service, contractModel, userModel } = withOwner(seekDraft, owner);
			await expect(service.send(contract._id.toString(), { _id: new Types.ObjectId() } as any)).rejects.toThrow("before creating or sending a Seek contract");
			expect(userModel.findById).toHaveBeenCalledWith(tenancy.landlord, { postalAddress: 1, phone: 1 });
			expect(contractModel.findOneAndUpdate).not.toHaveBeenCalled();
		}
		const ok = withOwner(seekDraft, { postalAddress: { line1: "2 Park Row" }, phone: "07700 900123" });
		expect((await ok.service.send(contract._id.toString(), { _id: tenancy.landlord } as any))!.status).toBe(ContractStatus.SENT);
	});

	it("sends the landlord's own uploaded agreement without asking for the address", async () => {
		const { service, userModel } = withOwner({ ...contract, templateKind: null }, null);
		expect((await service.send(contract._id.toString(), { _id: tenancy.landlord } as any))!.status).toBe(ContractStatus.SENT);
		expect(userModel.findById).not.toHaveBeenCalled();
	});

	it("refuses (409) to remind tenants about a Seek contract while the owner's address is missing", async () => {
		const { service, contractModel } = withOwner({ ...seekDraft, status: ContractStatus.SENT }, { phone: "07700 900123" });
		await expect(service.remind(contract._id.toString(), { _id: tenancy.landlord } as any)).rejects.toBeInstanceOf(ConflictException);
		expect(contractModel.findOneAndUpdate).not.toHaveBeenCalled();
	});
});

describe("ContractsService listForTenancy", () => {
	it("hides draft contracts from a tenant but not from the landlord", async () => {
		const maya = new Types.ObjectId();
		const tenancy = { _id: new Types.ObjectId(), landlord: new Types.ObjectId(), tenants: [maya] };
		const find = jest.fn().mockReturnValue({ populate: () => ({ sort: () => ({ lean: () => ({ exec: () => Promise.resolve([]) }) }) }) });
		const service = new ContractsService(
			{ find } as any, {} as any, {} as any, {} as any, {} as any,
			{ findForMember: jest.fn().mockResolvedValue(tenancy) } as any,
			{} as any, { get: () => "secret" } as any, {} as any, {} as any
		);
		await service.listForTenancy(tenancy._id.toString(), { _id: maya } as any);
		await service.listForTenancy(tenancy._id.toString(), { _id: tenancy.landlord } as any);
		expect(find.mock.calls[0][0]).toEqual({ tenancy: tenancy._id, status: { $ne: ContractStatus.DRAFT } });
		expect(find.mock.calls[1][0]).toEqual({ tenancy: tenancy._id });
	});
});

describe("ContractsService signed email", () => {
	const lean = <T>(value: T) => ({ lean: () => ({ exec: () => Promise.resolve(value) }) });
	const maya = new Types.ObjectId();
	const tom = new Types.ObjectId();
	const landlord = new Types.ObjectId();
	const tenancy = { _id: new Types.ObjectId(), landlord, tenants: [maya, tom], status: TenancyStatus.ACTIVE };

	function setup(signedBefore: Types.ObjectId[], mailError?: Error) {
		const contract = {
			_id: new Types.ObjectId(),
			tenancy: tenancy._id,
			status: ContractStatus.SENT,
			title: "Tenancy agreement",
			signatures: signedBefore.map(user => ({ user, signedAt: new Date() }))
		};
		const contractModel = {
			findById: () => lean(contract),
			findOneAndUpdate: jest.fn((_filter: any, update: any) =>
				lean(update.$push
					? { ...contract, signatures: [...contract.signatures, update.$push.signatures] }
					: { ...contract, status: ContractStatus.SIGNED })
			)
		};
		const userModel = {
			find: (filter: any) => lean(filter.deletedAt?.$ne === null ? [] : [
				{ _id: maya, email: "maya@example.com", name: "Maya" },
				{ _id: tom, email: "tom@example.com", name: "Tom" },
				{ _id: landlord, email: "priya@example.com", name: "Priya" }
			])
		};
		const notifications = { notify: jest.fn(), notifyMany: jest.fn() };
		const mail = { sendContractSignedEmail: mailError ? jest.fn().mockRejectedValue(mailError) : jest.fn().mockResolvedValue(undefined) };
		const service = new ContractsService(
			contractModel as any, {} as any, {} as any, {} as any, {} as any,
			{ findForTenant: jest.fn().mockResolvedValue(tenancy), appendDocument: jest.fn() } as any,
			notifications as any, { get: () => "secret" } as any, userModel as any, mail as any
		);
		return { service, contract, mail, notifications };
	}

	it("emails every tenant and the landlord once the last tenant signs, even if mail fails", async () => {
		const { service, contract, mail, notifications } = setup([maya], new Error("Mailgun down"));
		const signed = await service.sign(contract._id.toString(), { _id: tom } as any);
		expect(signed.status).toBe(ContractStatus.SIGNED);
		expect(notifications.notifyMany).toHaveBeenCalledWith([
			expect.objectContaining({ user: maya, title: "Everyone has signed", dedupeKey: `contract-signed:${contract._id}` }),
			expect.objectContaining({ user: tom })
		]);
		expect(mail.sendContractSignedEmail).toHaveBeenCalledTimes(3);
		expect(mail.sendContractSignedEmail).toHaveBeenCalledWith("maya@example.com", "Maya", "Tenancy agreement", `/student/home?tenancy=${tenancy._id}`);
		expect(mail.sendContractSignedEmail).toHaveBeenCalledWith("priya@example.com", "Priya", "Tenancy agreement", `/contracts?tenancy=${tenancy._id}`);
	});

	it("sends nothing on a partial signature", async () => {
		const { service, contract, mail } = setup([]);
		await service.sign(contract._id.toString(), { _id: maya } as any);
		expect(mail.sendContractSignedEmail).not.toHaveBeenCalled();
	});
});

describe("ContractsService after a tenant deletes their account", () => {
	const lean = <T>(value: T) => ({ lean: () => ({ exec: () => Promise.resolve(value) }) });

	it("completes signing and deductions that only waited for them, without emailing them", async () => {
		const [maya, tom, landlord] = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()];
		const tenancy = { _id: new Types.ObjectId(), landlord, tenants: [maya, tom], status: TenancyStatus.ACTIVE, noticeGivenAt: new Date() };
		const sent = { _id: new Types.ObjectId(), tenancy: tenancy._id, status: ContractStatus.SENT, title: "Agreement", signatures: [{ user: maya, signedAt: new Date() }] };
		const deductions = { items: [], total: 12000, status: DeductionStatus.PROPOSED, proposedAt: new Date(), responses: [{ user: maya, accepted: true, at: new Date() }] };
		const signed = { _id: new Types.ObjectId(), tenancy: tenancy._id, status: ContractStatus.SIGNED, title: "Old agreement", signatures: [], deductions };
		const contractModel = {
			find: jest.fn(() => lean([sent, signed])),
			findOneAndUpdate: jest.fn((filter: any, update: any) =>
				lean(filter._id.equals(sent._id) ? { ...sent, ...update.$set } : { ...signed, deductions: { ...deductions, status: update.$set["deductions.status"] } })
			)
		};
		const userModel = {
			// Tom is already soft-deleted when the re-check runs.
			find: (filter: any) => lean(filter.deletedAt?.$ne === null ? [{ _id: tom }] : [
				{ _id: maya, email: "maya@example.com", name: "Maya" },
				{ _id: landlord, email: "priya@example.com", name: "Priya" }
			])
		};
		const notifications = { notify: jest.fn(), notifyMany: jest.fn() };
		const mail = { sendContractSignedEmail: jest.fn().mockResolvedValue(undefined) };
		const service = new ContractsService(
			contractModel as any, {} as any, {} as any, { find: () => lean([tenancy]) } as any, {} as any,
			{ appendDocument: jest.fn() } as any, notifications as any, { get: () => "secret" } as any, userModel as any, mail as any
		);

		await service.settleForDeletedTenant(tom);

		const sets = contractModel.findOneAndUpdate.mock.calls.map(([, update]: any) => update.$set);
		expect(sets).toContainEqual(expect.objectContaining({ status: ContractStatus.SIGNED }));
		expect(sets).toContainEqual(expect.objectContaining({ "deductions.status": DeductionStatus.ACCEPTED }));
		expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ user: landlord, title: "Everyone has signed" }));
		expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ user: landlord, title: "Tenants accepted the deductions" }));
		expect(mail.sendContractSignedEmail.mock.calls.map(([email]: any) => email).sort()).toEqual(["maya@example.com", "priya@example.com"]);
	});
});

describe("ContractsService reminders", () => {
	const lean = <T>(value: T) => ({ lean: () => ({ exec: () => Promise.resolve(value) }) });
	const maya = new Types.ObjectId();
	const tom = new Types.ObjectId();
	const landlord = new Types.ObjectId();
	const tenancy = { _id: new Types.ObjectId(), landlord, tenants: [maya, tom], status: TenancyStatus.ACTIVE };
	const now = new Date("2026-11-12T09:00:00Z");

	function setup(contract: Record<string, unknown>, tenancyStatus = TenancyStatus.ACTIVE) {
		let stored: any = {
			_id: new Types.ObjectId(),
			tenancy: tenancy._id,
			status: ContractStatus.SENT,
			title: "Tenancy agreement",
			signatures: [{ user: maya, signedAt: now }],
			lastRemindedAt: null,
			sentAt: new Date(now.getTime() - 4 * 86_400_000),
			...contract
		};
		const matches = (filter: any) =>
			filter.status === stored.status &&
			(!filter.autoReminderCount || !((stored.autoReminderCount ?? 0) >= filter.autoReminderCount.$not.$gte)) &&
			(!stored.lastRemindedAt || filter.$or[1].lastRemindedAt.$lte >= stored.lastRemindedAt);
		const contractModel = {
			findById: () => lean(stored),
			find: jest.fn((filter: any) => lean(matches(filter) && stored.sentAt <= filter.sentAt.$lte ? [{ _id: stored._id }] : [])),
			findOneAndUpdate: jest.fn((filter: any, update: any) =>
				lean(
					matches(filter)
						? (stored = { ...stored, ...update.$set, ...(update.$inc ? { autoReminderCount: (stored.autoReminderCount ?? 0) + update.$inc.autoReminderCount } : {}) })
						: null
				)
			)
		};
		const userModel = { find: jest.fn((query: any) => lean(query._id.$in.map((id: Types.ObjectId) => ({ _id: id, email: `${id}@example.com`, name: "T" })))) };
		const mail = { sendContractSentEmail: jest.fn().mockResolvedValue(undefined) };
		const current = { ...tenancy, status: tenancyStatus };
		const tenancyModel = { findById: () => lean(current) };
		const service = new ContractsService(
			contractModel as any, {} as any, {} as any, tenancyModel as any, {} as any,
			{ findForLandlord: jest.fn().mockResolvedValue(current), findForTenant: jest.fn().mockResolvedValue(current) } as any,
			{} as any, { get: () => "secret" } as any, userModel as any, mail as any
		);
		return { service, id: stored._id.toString(), mail, userModel };
	}

	it("emails only unsigned tenants, then refuses a second reminder within 24 hours", async () => {
		const { service, id, mail, userModel } = setup({});
		const reminded = await service.remind(id, { _id: landlord } as any);
		expect(reminded!.lastRemindedAt).toBeInstanceOf(Date);
		expect(userModel.find.mock.calls[0][0]._id.$in).toEqual([tom]);
		expect(mail.sendContractSentEmail).toHaveBeenCalledTimes(1);
		expect(mail.sendContractSentEmail.mock.calls[0][3]).toBe(`/student/home?tenancy=${tenancy._id}`);
		await expect(service.remind(id, { _id: landlord } as any)).rejects.toMatchObject({ status: 429 });
	});

	it("only reminds a SENT contract", async () => {
		const { service, id } = setup({ status: ContractStatus.SIGNED });
		await expect(service.remind(id, { _id: landlord } as any)).rejects.toThrow("waiting for signatures");
	});

	it("the daily sweep reminds stale contracts once, and skips recent ones", async () => {
		const stale = setup({});
		expect(await stale.service.remindStale(now)).toBe(1);
		expect(await stale.service.remindStale(now)).toBe(0);
		expect(stale.mail.sendContractSentEmail).toHaveBeenCalledTimes(1);
		expect(stale.mail.sendContractSentEmail.mock.calls[0][3]).toBe(`/student/home?tenancy=${tenancy._id}`);

		const fresh = setup({ sentAt: new Date(now.getTime() - 86_400_000) });
		expect(await fresh.service.remindStale(now)).toBe(0);
	});

	it("stops reminders and signing once the tenancy has ended", async () => {
		const { service, id, mail } = setup({}, TenancyStatus.ENDED);
		expect(await service.remindStale(now)).toBe(0);
		await expect(service.remind(id, { _id: landlord } as any)).rejects.toMatchObject({ status: 409 });
		await expect(service.sign(id, { _id: tom } as any)).rejects.toMatchObject({ status: 409 });
		expect(mail.sendContractSentEmail).not.toHaveBeenCalled();
	});

	it("the daily sweep stops after 3 automatic reminders", async () => {
		const { service, mail } = setup({});
		const sent: number[] = [];
		for (let run = 0; run < 6; run += 1) sent.push(await service.remindStale(new Date(now.getTime() + run * 4 * 86_400_000)));
		expect(sent).toEqual([1, 1, 1, 0, 0, 0]);
		expect(mail.sendContractSentEmail).toHaveBeenCalledTimes(3);
	});
});

describe("Seek agreement with no deposit", () => {
	it("says no deposit is taken and drops the scheme wording", () => {
		const html = renderAgreement({ ...data, depositAmount: 0 });
		expect(html).toContain("No deposit is taken");
		expect(html).not.toContain("deposit scheme");
		expect(html).not.toContain("Protected with");
	});

	const owner = { postalAddress: { line1: "2 Park Row", town: "Bristol", postcode: "BS1 5LJ" }, phone: "07700 900123" };
	const draft = (depositAmount: number, landlord: Record<string, unknown> | null = owner) => {
		const create = jest.fn(async (doc: any) => ({ toObject: () => doc }));
		const tenancy = { _id: new Types.ObjectId(), landlord: new Types.ObjectId(), listing: new Types.ObjectId(), depositAmount };
		const userModel = { findById: jest.fn(() => ({ lean: () => ({ exec: () => Promise.resolve(landlord) }) })) };
		const service = new ContractsService(
			{ create } as any, {} as any, {} as any, {} as any,
			{ findById: () => ({ lean: () => ({ exec: () => Promise.resolve({ nation: "ENGLAND" }) }) }) } as any,
			{ findForLandlord: jest.fn().mockResolvedValue(tenancy) } as any,
			{} as any, { get: () => "secret" } as any, userModel as any
		);
		return { result: service.createDefault(tenancy._id.toString(), {} as any), create, userModel, tenancy };
	};

	it("createDefault sets prescribedInformationUrl only when there is a deposit", async () => {
		expect((await draft(0).result).prescribedInformationUrl).toBeNull();
		expect((await draft(50000).result).prescribedInformationUrl).toContain("prescribed-information");
	});

	it("createDefault refuses until the owner has a postal address and a phone number", async () => {
		const message = "Add your postal address and phone number in Account before creating or sending a Seek contract.";
		for (const landlord of [{ phone: owner.phone }, { postalAddress: owner.postalAddress }, {}, null]) {
			const attempt = draft(50000, landlord);
			await expect(attempt.result).rejects.toThrow(ConflictException);
			await expect(attempt.result).rejects.toThrow(message);
			expect(attempt.create).not.toHaveBeenCalled();
		}
		const ok = draft(50000);
		await ok.result;
		// The tenancy's owner, not the acting team member, must have the details.
		expect(ok.userModel.findById).toHaveBeenCalledWith(ok.tenancy.landlord, { postalAddress: 1, phone: 1 });
	});
});

import { Types } from "mongoose";
import { Role } from "../auth/role.enum";
import { ApplicationStage } from "../application/enums/application-stage.enum";
import { ConnectorsService } from "./connectors.service";

const query = <T>(value: T) => {
	const chain: any = {
		sort: () => chain,
		select: () => chain,
		lean: () => chain,
		exec: () => Promise.resolve(value)
	};
	return chain;
};

describe("ConnectorsService.contactBook for landlords", () => {
	it("keeps applicants through the whole pipeline and links tenants to the application thread", async () => {
		const landlordId = new Types.ObjectId();
		const person = (stage: ApplicationStage) => ({
			_id: new Types.ObjectId(),
			stage,
			email: `${stage.toLowerCase()}@example.test`
		});
		const people = [
			ApplicationStage.SENT,
			ApplicationStage.VIEWED,
			ApplicationStage.OFFERED,
			ApplicationStage.SIGNED
		].map(person);
		const applications = people.map(p => ({
			_id: new Types.ObjectId(),
			stage: p.stage,
			landlord: landlordId,
			applicants: [p._id],
			conversation: new Types.ObjectId(),
			createdAt: new Date()
		}));
		const signed = applications[3];
		const tenancy = {
			_id: new Types.ObjectId(),
			landlord: landlordId,
			tenants: [people[3]._id],
			application: signed._id
		};
		const applicationModel = {
			// Mimics Mongo's `stage: { $in }` filter so the landlord query is exercised.
			find: jest.fn((filter: any) =>
				query(
					applications.filter(
						a => !filter.stage || filter.stage.$in.includes(a.stage)
					)
				)
			)
		};
		const none = {} as any;
		const service = new ConnectorsService(
			none,
			{ find: () => query([]) } as any,
			none,
			{ find: () => query([tenancy]) } as any,
			applicationModel as any,
			{
				find: () =>
					query(
						people.map(p => ({
							_id: p._id,
							name: p.stage,
							email: p.email
						}))
					)
			} as any,
			none,
			none,
			none,
			none,
			none,
			{} as any
		);

		const book = await service.contactBook({
			_id: landlordId,
			role: Role.LANDLORD_AGENCY
		} as any);

		for (const stage of ["sent", "viewed", "offered"]) {
			expect(book.byEmail.get(`${stage}@example.test`)?.role).toBe(
				"APPLICANT"
			);
		}
		expect(book.byEmail.get("signed@example.test")).toMatchObject({
			role: "TENANT",
			conversationId: signed.conversation.toString()
		});
	});
});

describe("ConnectorsService.tenancyFor for students", () => {
	const current = { _id: new Types.ObjectId(), landlord: new Types.ObjectId(), listing: new Types.ObjectId() };
	const none = {} as any;
	const service = new ConnectorsService(
		none,
		none,
		none,
		{ find: () => query([current]), findById: () => query(null) } as any,
		none,
		none,
		{ findById: () => query({ propertyTitle: "Elm Road" }), find: () => query([{ _id: current.listing, propertyTitle: "Elm Road" }]) } as any,
		none,
		none,
		none,
		none,
		{} as any
	);
	const student = { _id: new Types.ObjectId(), role: Role.STUDENT } as any;
	const mail = { subject: "Your new tenancy agreement", body: "" } as any;

	it("does not file mail from next year's landlord into the current tenancy", async () => {
		const nextYear = { role: "LANDLORD", userId: new Types.ObjectId().toString(), tenancyId: null, conversationId: null };
		await expect((service as any).tenancyFor(student, { contact: nextYear }, mail)).resolves.toBeNull();
	});

	it("still files mail with no Seek contact (bills, deposit schemes) into the current tenancy", async () => {
		const target = await (service as any).tenancyFor(student, { contact: null }, mail);
		expect(target.tenancy).toBe(current);
	});

	describe("with this year's and next year's home", () => {
		const day = 86_400_000;
		const landlordId = new Types.ObjectId();
		const home = (startIn: number, endIn: number | null, depositReference?: string) => ({
			_id: new Types.ObjectId(),
			status: "ACTIVE",
			landlord: landlordId,
			listing: new Types.ObjectId(),
			startDate: new Date(Date.now() + startIn * day),
			endDate: endIn === null ? null : new Date(Date.now() + endIn * day),
			depositReference
		});
		const thisYear = home(-30, 200, "DPS-111");
		const nextYear = home(300, null, "DPS-222");
		const serviceWith = (tenancies: object[], openApplications = 0) =>
			new ConnectorsService(
				none, none, none,
				{ find: () => query(tenancies), findById: () => query(thisYear) } as any,
				{ countDocuments: async () => openApplications } as any,
				none,
				{ findById: () => query({ propertyTitle: "Elm Road" }) } as any,
				none, none, none, none, {} as any
			) as any;
		const landlord = { role: "LANDLORD", userId: landlordId.toString(), tenancyId: thisYear._id.toString(), conversationId: null };

		it("leaves the agency's next-year agreement unfiled instead of filing it into the current home", async () => {
			await expect(serviceWith([thisYear, nextYear]).tenancyFor(student, { contact: landlord }, mail)).resolves.toBeNull();
			// An open application for next year with the same agency is just as ambiguous.
			await expect(serviceWith([thisYear], 1).tenancyFor(student, { contact: landlord }, mail)).resolves.toBeNull();
			expect((await serviceWith([thisYear]).tenancyFor(student, { contact: landlord }, mail)).tenancy).toBe(thisYear);
		});

		it("counts next year's tenancy the student is only invited to (pendingTenants) and leaves the file unfiled", async () => {
			const invited = { ...home(300, null), status: "PENDING_ACCEPTANCE", tenants: [], pendingTenants: [student._id] };
			const current = { ...thisYear, tenants: [student._id], pendingTenants: [] };
			const cancelled = { ...invited, _id: new Types.ObjectId(), status: "ENDED", cancelledAt: new Date() };
			// Mimics Mongo's array match on tenants / pendingTenants so the query itself is exercised.
			const has = (ids: Types.ObjectId[], id: Types.ObjectId) => ids.some(x => x.equals(id));
			const find = (all: any[]) => (filter: any) =>
				query(all.filter(t => (filter.$or ?? [filter]).some((c: any) =>
					(c.tenants && has(t.tenants, c.tenants)) || (c.pendingTenants && has(t.pendingTenants, c.pendingTenants)))));
			const serviceOver = (all: any[]) =>
				new ConnectorsService(
					none, none, none,
					{ find: find(all), findById: () => query(current) } as any,
					{ countDocuments: async () => 0 } as any,
					none,
					{ findById: () => query({ propertyTitle: "Elm Road" }) } as any,
					none, none, none, none, {} as any
				) as any;
			await expect(serviceOver([current, invited]).tenancyFor(student, { contact: landlord }, mail)).resolves.toBeNull();
			// A called-off invitation is not a second home.
			expect((await serviceOver([current, cancelled]).tenancyFor(student, { contact: landlord }, mail)).tenancy).toBe(current);
		});

		it("files a deposit scheme's certificate only on the tenancy whose reference it quotes", async () => {
			const scheme = { contact: null, category: "DEPOSIT", reason: "Deposit scheme" };
			const certificate = (body: string) => ({ subject: "Deposit Protection Certificate", body }) as any;
			await expect(serviceWith([thisYear, nextYear]).tenancyFor(student, scheme, certificate("Your deposit is protected."))).resolves.toBeNull();
			expect((await serviceWith([thisYear, nextYear]).tenancyFor(student, scheme, certificate("Reference: dps-222"))).tenancy).toBe(nextYear);
			// One home: no doubt.
			expect((await serviceWith([nextYear]).tenancyFor(student, scheme, certificate(""))).tenancy).toBe(nextYear);
			// A bill still goes to the home running now.
			expect((await serviceWith([thisYear, nextYear]).tenancyFor(student, { contact: null, category: "BILLS" }, certificate(""))).tenancy).toBe(thisYear);
		});
	});

	it("landlord: does not file an applicant's mail into another household's tenancy at the same address", async () => {
		const landlord = { _id: current.landlord, role: Role.LANDLORD_AGENCY } as any;
		const naming = { subject: "Passport for Elm Road", body: "" } as any;
		const applicant = { role: "APPLICANT", userId: new Types.ObjectId().toString(), tenancyId: null, conversationId: null };
		await expect((service as any).tenancyFor(landlord, { contact: applicant }, naming)).resolves.toBeNull();
		expect((await (service as any).tenancyFor(landlord, { contact: null }, naming)).tenancy).toBe(current);
	});

	it("landlord: files only on a whole-word match of one property with one ACTIVE tenancy", async () => {
		const landlordId = new Types.ObjectId();
		const [two, twelve] = [new Types.ObjectId(), new Types.ObjectId()];
		const at = (listing: Types.ObjectId) => ({ _id: new Types.ObjectId(), landlord: landlordId, listing });
		const tenancyFor = (tenancies: object[], subject: string) => {
			const svc = new ConnectorsService(
				none, none, none,
				{ find: () => query(tenancies) } as any,
				none, none,
				{
					findById: () => query({ streetAddress: "2 High Street" }),
					find: () => query([{ _id: two, streetAddress: "2 High Street" }, { _id: twelve, streetAddress: "12 High Street (1.5)" }])
				} as any,
				none, none, none, none, {} as any
			);
			return (svc as any).tenancyFor({ _id: landlordId, role: Role.LANDLORD_AGENCY }, { contact: null }, { subject, body: "" });
		};
		const atTwelve = at(twelve);
		const atTwo = at(two);
		// "2 High Street" is not a match inside "12 High Street"; metacharacters in a name are literal.
		expect((await tenancyFor([atTwo, atTwelve], "Deposit certificate, 12 High Street (1.5)")).tenancy).toBe(atTwelve);
		expect((await tenancyFor([atTwo, atTwelve], "Deposit certificate, 2 High Street")).tenancy).toBe(atTwo);
		// This year's and next year's households are both ACTIVE: the file stays on the email.
		await expect(tenancyFor([atTwo, at(two)], "Deposit certificate, 2 High Street")).resolves.toBeNull();
		// Both properties named: ambiguous.
		await expect(tenancyFor([atTwo, atTwelve], "2 High Street and 12 High Street (1.5)")).resolves.toBeNull();
	});
});

describe("ConnectorsService.contactBook for students", () => {
	it("ignores another user's IMAP mailbox address, which is only the login they typed", async () => {
		const studentId = new Types.ObjectId();
		const housemate = { _id: new Types.ObjectId(), name: "Housemate", email: "housemate@example.test" };
		const application = { _id: new Types.ObjectId(), landlord: null, stage: ApplicationStage.SENT, applicants: [studentId, housemate._id] };
		const mailboxes = [
			{ user: housemate._id, provider: "IMAP", emailAddress: "agent@agency.test" },
			{ user: housemate._id, provider: "GMAIL", emailAddress: "housemate.personal@example.test" }
		];
		const connectionModel = {
			find: jest.fn((filter: any) => query(mailboxes.filter(m => filter.provider.$in.includes(m.provider))))
		};
		const none = {} as any;
		const service = new ConnectorsService(
			none,
			connectionModel as any,
			none,
			{ find: () => query([]) } as any,
			{ find: () => query([application]) } as any,
			{ find: () => query([housemate]) } as any,
			none,
			none,
			none,
			none,
			none,
			{} as any
		);

		const book = await service.contactBook({ _id: studentId, role: Role.STUDENT } as any);

		expect(book.byEmail.has("agent@agency.test")).toBe(false);
		expect(book.byEmail.get("housemate.personal@example.test")?.role).toBe("HOUSEHOLD");
	});

	it("binds a landlord on both this year's tenancy and next year's renewal to the current one", async () => {
		const day = 86_400_000;
		const studentId = new Types.ObjectId();
		const landlord = { _id: new Types.ObjectId(), name: "Landlord", email: "landlord@example.test" };
		const tenancy = (startIn: number, endIn: number | null) => ({
			_id: new Types.ObjectId(),
			status: "ACTIVE",
			landlord: landlord._id,
			tenants: [studentId],
			startDate: new Date(Date.now() + startIn * day),
			endDate: endIn === null ? null : new Date(Date.now() + endIn * day)
		});
		const current = tenancy(-30, 200);
		const nextYear = tenancy(300, null);
		const none = {} as any;
		const service = new ConnectorsService(
			none,
			{ find: () => query([]) } as any,
			none,
			// Mongo's { status: 1, startDate: -1 } order puts next year's first.
			{ find: () => query([nextYear, current]) } as any,
			{ find: () => query([]) } as any,
			{ find: () => query([landlord]) } as any,
			none,
			none,
			none,
			none,
			none,
			{} as any
		);

		const book = await service.contactBook({ _id: studentId, role: Role.STUDENT } as any);

		expect(book.byEmail.get("landlord@example.test")?.tenancyId).toBe(current._id.toString());
	});

	it("keeps a landlord's email out of an unsent draft's chat, but still knows them as the landlord", async () => {
		const studentId = new Types.ObjectId();
		const housemate = { _id: new Types.ObjectId(), name: "Housemate", email: "housemate@example.test" };
		const draftLandlord = { _id: new Types.ObjectId(), name: "Draft", email: "draft@example.test" };
		const sentLandlord = { _id: new Types.ObjectId(), name: "Sent", email: "sent@example.test" };
		const application = (landlord: Types.ObjectId, stage: ApplicationStage) => ({
			_id: new Types.ObjectId(),
			landlord,
			stage,
			applicants: [studentId, housemate._id],
			conversation: new Types.ObjectId()
		});
		const draft = application(draftLandlord._id, ApplicationStage.NOT_SENT);
		const sent = application(sentLandlord._id, ApplicationStage.SENT);
		const none = {} as any;
		const service = new ConnectorsService(
			none,
			{ find: () => query([]) } as any,
			none,
			{ find: () => query([]) } as any,
			{ find: () => query([draft, sent]) } as any,
			{ find: () => query([housemate, draftLandlord, sentLandlord]) } as any,
			none,
			none,
			none,
			none,
			none,
			{} as any
		);

		const book = await service.contactBook({ _id: studentId, role: Role.STUDENT } as any);

		expect(book.byEmail.get("draft@example.test")).toMatchObject({ role: "LANDLORD", conversationId: null });
		expect(book.byEmail.get("sent@example.test")).toMatchObject({ role: "LANDLORD", conversationId: sent.conversation.toString() });
		expect(book.byEmail.get("housemate@example.test")?.conversationId).toBe(draft.conversation.toString());
	});

	it("links a landlord to an older sent application's chat even when a newer draft names them too", async () => {
		const studentId = new Types.ObjectId();
		const landlord = { _id: new Types.ObjectId(), name: "Landlord", email: "landlord@example.test" };
		const application = (stage: ApplicationStage) => ({
			_id: new Types.ObjectId(),
			landlord: landlord._id,
			stage,
			applicants: [studentId],
			conversation: new Types.ObjectId()
		});
		const newerDraft = application(ApplicationStage.NOT_SENT);
		const olderSent = application(ApplicationStage.VIEWED);
		const none = {} as any;
		const service = new ConnectorsService(
			none,
			{ find: () => query([]) } as any,
			none,
			{ find: () => query([]) } as any,
			// createdAt: -1 puts the newer draft first.
			{ find: () => query([newerDraft, olderSent]) } as any,
			{ find: () => query([landlord]) } as any,
			none,
			none,
			none,
			none,
			none,
			{} as any
		);

		const book = await service.contactBook({ _id: studentId, role: Role.STUDENT } as any);

		expect(book.byEmail.get("landlord@example.test")).toMatchObject({ role: "LANDLORD", conversationId: olderSent.conversation.toString() });
	});
	describe("former tenant (ENDED tenancy) who re-applies to the same landlord", () => {
		const studentId = new Types.ObjectId();
		const landlord = { _id: new Types.ObjectId(), name: "Landlord", email: "landlord@example.test" };
		const oldApplication = { _id: new Types.ObjectId(), landlord: landlord._id, stage: ApplicationStage.ACCEPTED, applicants: [studentId], conversation: new Types.ObjectId() };
		const ended = { _id: new Types.ObjectId(), status: "ENDED", landlord: landlord._id, tenants: [studentId], application: oldApplication._id, startDate: new Date("2025-09-01"), endDate: new Date("2026-06-30") };
		const newApplication = { _id: new Types.ObjectId(), landlord: landlord._id, stage: ApplicationStage.SENT, applicants: [studentId], conversation: new Types.ObjectId() };
		const none = {} as any;
		const build = (applications: unknown[]) =>
			new ConnectorsService(
				none,
				{ find: () => query([]) } as any,
				none,
				{ find: () => query([ended]), findById: () => query(ended) } as any,
				{ find: () => query(applications), countDocuments: async () => 0 } as any,
				{ find: () => query([landlord]) } as any,
				{ findById: () => query({ propertyTitle: "Elm Road" }) } as any,
				none,
				none,
				none,
				none,
				{} as any
			);

		it("binds the landlord to the open application and its chat, not the ended home", async () => {
			// createdAt: -1 puts the new application first.
			const book = await build([newApplication, oldApplication]).contactBook({ _id: studentId, role: Role.STUDENT } as any);
			expect(book.byEmail.get("landlord@example.test")).toMatchObject({ role: "LANDLORD", tenancyId: null, conversationId: newApplication.conversation.toString() });
		});

		it("with only the ended tenancy, still knows the landlord but files nothing into the ended home", async () => {
			const service = build([oldApplication]);
			const book = await service.contactBook({ _id: studentId, role: Role.STUDENT } as any);
			const contact = book.byEmail.get("landlord@example.test");
			expect(contact).toMatchObject({ role: "LANDLORD", tenancyId: ended._id.toString() });
			await expect((service as any).tenancyFor({ _id: studentId, role: Role.STUDENT }, { contact }, { subject: "Gas safety", body: "" })).resolves.toBeNull();
		});

		it("landlord side: binds the returning applicant to the new application's chat", async () => {
			const service = new ConnectorsService(
				none,
				{ find: () => query([]) } as any,
				none,
				{ find: () => query([ended]) } as any,
				{ find: () => query([newApplication, oldApplication]) } as any,
				{ find: () => query([{ _id: studentId, name: "Maya", email: "maya@example.test" }]) } as any,
				none,
				none,
				none,
				none,
				none,
				{} as any
			);
			const book = await service.contactBook({ _id: landlord._id, role: Role.LANDLORD_AGENCY } as any);
			expect(book.byEmail.get("maya@example.test")).toMatchObject({ role: "APPLICANT", tenancyId: null, conversationId: newApplication.conversation.toString() });
		});
	});
});

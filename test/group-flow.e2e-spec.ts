/**
 * Group rental flow on an English listing, end to end through the real HTTP API against a throwaway MongoDB:
 * English caps on publish -> two students with Passports -> one applies, invites the other, who joins
 * -> no offer while the household is short -> offer -> both pay a holding deposit -> one member accepts
 * -> one tenancy, two tenants, a rent schedule each with its own credit -> privacy between students.
 *
 * Same harness as core-flow.e2e-spec.ts (duplicated on purpose: the two files stay independent).
 * Needs MongoDB on localhost:27099 and Redis on localhost:6399 (docker). Nothing may leave the machine.
 */
import { randomUUID } from "node:crypto";
import { INestApplication, ValidationPipe } from "@nestjs/common";
import { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import { getConnectionToken } from "@nestjs/mongoose";
import * as request from "supertest";
import * as cookieParser from "cookie-parser";
import helmet from "helmet";
import axios from "axios";
import { json, urlencoded } from "express";
import { S3Client } from "@aws-sdk/client-s3";
import { MailService } from "../src/auth/mail.service";
import { CastErrorFilter } from "../src/shared/cast-error.filter";
import { addMonths, ENGLAND_RENT_IN_ADVANCE_MESSAGE } from "../src/payments/schedule";

const DB_NAME = `seek_e2e_group_${Date.now()}`;
Object.assign(process.env, {
	NODE_ENV: "test",
	MONGODB_URI: `mongodb://localhost:27099/${DB_NAME}`,
	REDIS_URL: "redis://localhost:6399",
	FRONTEND_URL: "http://localhost:5173",
	API_URL: "http://localhost:3000",
	JWT_ACCESS_TOKEN_SECRET: "e2e-access-secret-not-real",
	JWT_REFRESH_TOKEN_SECRET: "e2e-refresh-secret-not-real",
	JWT_ACCESS_TOKEN_EXPIRATION_MS: "900000",
	JWT_REFRESH_TOKEN_EXPIRATION_MS: "604800000",
	AUTH_EMAIL_VERIFICATION_ENABLED: "true",
	AUTH_GOOGLE_ENABLED: "false",
	GOOGLE_CLIENT_ID: "local-placeholder",
	GOOGLE_CLIENT_SECRET: "local-placeholder",
	GOOGLE_CALLBACK_URL: "http://localhost:3000/auth/google/callback",
	GOOGLE_GEOCODING_API_KEY: "local-placeholder",
	MAILGUN_API_KEY: "local-placeholder",
	MAILGUN_DOMAIN: "e2e.invalid",
	MAIL_SEND_OUTSIDE_PRODUCTION: "false",
	AWS_S3_REGION: "eu-west-1",
	AWS_ACCESS_KEY_ID: "local-placeholder",
	AWS_SECRET_ACCESS_KEY: "local-placeholder",
	AWS_PUBLIC_BUCKET: "local-placeholder",
	AWS_PRIVATE_BUCKET: "local-placeholder",
	STRIPE_SECRET_KEY: "",
	STRIPE_WEBHOOK_SECRET: "",
	STRIPE_CONNECT_WEBHOOK_SECRET: "",
	GEMINI_API_KEY: "",
	ANTHROPIC_API_KEY: "",
	GMAIL_CLIENT_ID: "",
	GMAIL_CLIENT_SECRET: "",
	MS_CLIENT_ID: "",
	MS_CLIENT_SECRET: "",
	CONNECTOR_ENCRYPTION_KEY: "",
	EXPO_ACCESS_TOKEN: ""
});

const stripeConstructed = jest.fn();
jest.mock("../src/payments/stripe", () => ({
	...jest.requireActual("../src/payments/stripe"),
	StripeClient: jest.fn().mockImplementation(() => {
		stripeConstructed();
		throw new Error("StripeClient must not be used in the e2e flow");
	})
}));

const blockedFetch = jest.fn(async (input: unknown) => {
	throw new Error(`Outbound fetch blocked in e2e: ${String(input)}`);
});
global.fetch = blockedFetch as unknown as typeof fetch;

jest.setTimeout(60_000);

type Agent = ReturnType<typeof request.agent>;
type User = { email: string; password: string; name: string; id: string };

function dayFromNow(days: number): Date {
	const now = new Date();
	return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + days));
}

const idOf = (value: unknown): string =>
	value && typeof value === "object" && "_id" in value ? String((value as { _id: unknown })._id) : String(value);

describe("Group rental flow in England (e2e)", () => {
	let app: INestApplication;
	let server: ReturnType<INestApplication["getHttpServer"]>;
	let mail: Record<string, jest.Mock>;
	let s3Send: jest.SpyInstance;
	let axiosRequest: jest.SpyInstance;

	const landlord: User = { email: "landlord.group@example.test", password: "Landlord#e2e1", name: "Lee Landlord", id: "" };
	const alice: User = { email: "alice.group@example.test", password: "Student#e2e1", name: "Alice Applicant", id: "" };
	const bob: User = { email: "bob.group@example.test", password: "Student#e2e2", name: "Bob Housemate", id: "" };
	const carol: User = { email: "carol.group@example.test", password: "Student#e2e3", name: "Carol Outsider", id: "" };
	let landlordAgent: Agent;
	let aliceAgent: Agent;
	let bobAgent: Agent;
	let carolAgent: Agent;
	let listingId = "";
	let applicationId = "";
	let tenancyId = "";
	const holdingIds: Record<string, string> = {};
	const firstRentIds: Record<string, string> = {};
	const availableFrom = dayFromNow(45);
	const availableUntil = addMonths(availableFrom, 12);

	// Whole property, in pounds, as the web form sends them. Odd pence so the per-person floor matters.
	const PEOPLE = 2;
	const RENT_GBP = 1200.01; // 120001p
	const DEPOSIT_GBP = 1384.62; // exactly 5 weeks: floor(120001 * 12 / 52 * 5) = 138462p
	const HOLDING_GBP = 138.46; // exactly 1 week of one person's rent: floor(60000.5 * 12 / 52) = 13846p
	// Per tenant, in pence.
	const RENT_SHARE = 60000; // floor(120001 / 2)
	const DEPOSIT_SHARE = 69230; // floor(138462 / 2) = 69231, trimmed to the 5-week cap of the floored share: floor(60000 * 12 / 52 * 5)
	const HOLDING = 13846;
	const FIRST_RENT = RENT_SHARE - HOLDING; // 46154

	beforeAll(async () => {
		const { AppModule } = await import("../src/app.module");

		s3Send = jest.spyOn(S3Client.prototype, "send").mockRejectedValue(new Error("S3 blocked in e2e") as never);
		axiosRequest = jest.spyOn(axios.Axios.prototype, "request").mockRejectedValue(new Error("axios blocked in e2e"));
		mail = Object.fromEntries(
			Object.getOwnPropertyNames(MailService.prototype)
				.filter(name => name !== "constructor")
				.map(name => [name, jest.fn().mockResolvedValue(undefined)])
		);

		const moduleFixture = await Test.createTestingModule({ imports: [AppModule] })
			.overrideProvider(MailService)
			.useValue(mail)
			.compile();

		const nest = moduleFixture.createNestApplication<NestExpressApplication>();
		nest.use(helmet());
		nest.set("trust proxy", 1);
		nest.enableCors({ origin: ["http://localhost:5173"], credentials: true });
		nest.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
		nest.useGlobalFilters(new CastErrorFilter());
		nest.use(cookieParser());
		nest.use(json({
			limit: "100kb",
			verify: (req, _res, buf) => {
				(req as typeof req & { rawBody?: Buffer }).rawBody = buf;
			}
		}));
		nest.use(urlencoded({ extended: true, limit: "100kb" }));
		await nest.init();
		app = nest;
		server = app.getHttpServer();
		[landlordAgent, aliceAgent, bobAgent, carolAgent] = [0, 1, 2, 3].map(() => request.agent(server));
	});

	afterAll(async () => {
		if (!app) return;
		const connection = app.get(getConnectionToken());
		if (connection.name === DB_NAME || connection.db?.databaseName === DB_NAME) await connection.dropDatabase();
		await app.get<{ quit(): Promise<unknown> }>("REDIS_CLIENT").quit();
		await app.close();
	});

	async function signUp(agent: Agent, user: User, role: "LANDLORD_AGENCY" | "STUDENT") {
		const signup = await agent.post("/auth/signup").send({ name: user.name, email: user.email, password: user.password, role }).expect(201);
		user.id = signup.body.userId;
		const call = mail.sendVerificationEmail.mock.calls.find(([to]) => to === user.email);
		expect(call).toBeDefined();
		await agent.post("/auth/verify-email").send({ userId: user.id, token: call![1] }).expect(201);
	}

	/** Verified student e-mail + ID + proof of funds: a ready Seek Passport (same steps as core-flow). */
	async function readyPassport(agent: Agent, user: User, universityEmail: string) {
		await agent.post("/users/me/student-email").send({ email: universityEmail }).expect(204);
		const [, code] = mail.sendStudentVerificationCode.mock.calls.find(([to]) => to === universityEmail)!;
		await agent.post("/users/me/student-email/verify").send({ code }).expect(200);
		for (const documentType of ["PASSPORT", "PROOF_OF_FUNDS"]) {
			const key = `private/${user.id}/${randomUUID()}.pdf`;
			await agent
				.post("/users/addDocument")
				.send({ documentType, key, url: `https://local-placeholder.s3.eu-west-1.amazonaws.com/${key}` })
				.expect(201);
		}
		const passport = await agent.get("/users/me/passport").expect(200);
		expect(passport.body).toMatchObject({ ready: true, missingRequired: [] });
	}

	const listingBody = (overrides: Record<string, unknown> = {}) => ({
		propertyTitle: "Two-bed terrace in Headingley",
		numOfPeople: String(PEOPLE),
		sizeSqMeters: 70,
		propertyType: "HOUSE",
		streetAddress: "8 Cardigan Road",
		cityTown: "Leeds",
		postcodeZIP: "LS6 3AG",
		country: "United Kingdom",
		nation: "ENGLAND",
		bedroomsCount: 2,
		enSuiteBedroomCount: 0,
		bathrooms: 1,
		propertyDesc: "Furnished terrace near the university, two double bedrooms and a garden.",
		monthlyRent: RENT_GBP,
		securityDeposit: DEPOSIT_GBP,
		holdingDeposit: HOLDING_GBP,
		availableFrom: availableFrom.toISOString(),
		availableUntil: availableUntil.toISOString(),
		furnishingStatus: "Furnished",
		photos: ["https://example.test/p1.jpg", "https://example.test/p2.jpg", "https://example.test/p3.jpg"],
		amenities: ["WiFi"],
		requirements: [{ name: "Passport", desc: "Identification for every tenant", required: true }],
		...overrides
	});

	it("1. everyone signs up; both housemates get a ready Passport", async () => {
		await signUp(landlordAgent, landlord, "LANDLORD_AGENCY");
		await signUp(aliceAgent, alice, "STUDENT");
		await signUp(bobAgent, bob, "STUDENT");
		await signUp(carolAgent, carol, "STUDENT");
		await readyPassport(aliceAgent, alice, "aa1@st-andrews.ac.uk");
		await readyPassport(bobAgent, bob, "bb2@st-andrews.ac.uk");
	});

	it("2. English rules on publish: 5-week deposit cap, 1-week holding cap per person, monthly rent only", async () => {
		const draft = await landlordAgent.post("/listings/draft").expect(201);
		listingId = draft.text.replace(/"/g, "");

		// 1p over five weeks of the whole rent.
		const overDeposit = await landlordAgent.post(`/listings/${listingId}/publish`).send(listingBody({ securityDeposit: 1384.63 })).expect(400);
		expect(overDeposit.body.message).toContain("above the five-week cap of £1384.62");
		// 1p over one week of one person's rent.
		const overHolding = await landlordAgent.post(`/listings/${listingId}/publish`).send(listingBody({ holdingDeposit: 138.47 })).expect(400);
		expect(overHolding.body.message).toContain("above the one-week cap of £138.46 per room");
		// Paying ahead is not allowed in England.
		const sixMonths = await landlordAgent.post(`/listings/${listingId}/publish`).send(listingBody({ paymentPlans: ["MONTHLY", "SIX_MONTHS"] })).expect(400);
		expect(sixMonths.body.message).toBe(ENGLAND_RENT_IN_ADVANCE_MESSAGE);

		// At exactly the caps it publishes, still a draft-free public listing.
		const published = await landlordAgent.post(`/listings/${listingId}/publish`).send(listingBody()).expect(201);
		expect(published.body).toMatchObject({
			_id: listingId,
			isDraft: false,
			moderationStatus: "APPROVED",
			nation: "ENGLAND",
			numOfPeople: PEOPLE,
			monthlyRent: RENT_GBP,
			securityDeposit: DEPOSIT_GBP,
			holdingDeposit: HOLDING_GBP,
			paymentPlans: ["MONTHLY"]
		});
		await request(server).get(`/listings/${listingId}`).expect(200);
	});

	it("3. Alice applies alone and sends it; no offer while the household is one short", async () => {
		const created = await aliceAgent.post("/application/create").send({ listingId }).expect(201);
		applicationId = idOf(created.body._id ?? created.body.id);
		await aliceAgent.patch(`/application/${applicationId}/send`).expect(200);

		const inbox = await landlordAgent.get(`/application/listing/${listingId}`).expect(200);
		expect(inbox.body).toHaveLength(1);
		expect(inbox.body[0]).toMatchObject({ stage: "SENT", qualified: false, readiness: 100 });
		const size = inbox.body[0].criteria.find((c: { key: string }) => c.key === "HOUSEHOLD_SIZE");
		expect(size).toMatchObject({ passed: false, detail: "1 of 2 people" });

		const early = await landlordAgent.post(`/application/${applicationId}/offer`).expect(409);
		expect(early.body.message).toContain("Only a qualified household can get an offer");
	});

	it("4. Alice invites Bob; only the invite token lets him join; then the household qualifies", async () => {
		// Only the creator (or the landlord once sent) mints invites.
		await bobAgent.post(`/application/${applicationId}/invite`).expect(403);
		const invite = await aliceAgent.post(`/application/${applicationId}/invite`).expect(201);
		expect(invite.body.inviteToken).toEqual(expect.any(String));

		await bobAgent.patch(`/application/${applicationId}/join`).query({ invite: "0".repeat(64) }).expect(403);
		await bobAgent.patch(`/application/${applicationId}/join`).query({ invite: invite.body.inviteToken }).expect(200);

		const bobsView = await bobAgent.get("/application/mine").expect(200);
		expect(bobsView.body).toHaveLength(1);
		expect(idOf(bobsView.body[0]._id ?? bobsView.body[0].id)).toBe(applicationId);

		const inbox = await landlordAgent.get(`/application/listing/${listingId}`).expect(200);
		expect(inbox.body[0]).toMatchObject({ qualified: true, readiness: 100 });
		expect(inbox.body[0].members.map((m: { user: string }) => m.user).sort()).toEqual([alice.id, bob.id].sort());

		// The house is full: Carol cannot join even with a valid token.
		const again = await aliceAgent.post(`/application/${applicationId}/invite`).expect(201);
		await readyPassport(carolAgent, carol, "cc3@st-andrews.ac.uk");
		const full = await carolAgent.patch(`/application/${applicationId}/join`).query({ invite: again.body.inviteToken }).expect(400);
		expect(full.body.message).toBe("This household is already full for this property.");
	});

	it("5. offer: one holding deposit per member, each pays their own, one member's accept creates the tenancy", async () => {
		const offered = await landlordAgent.post(`/application/${applicationId}/offer`).expect(201);
		expect(offered.body).toMatchObject({ stage: "OFFERED", holdingDeposit: HOLDING_GBP });

		for (const [user, agent] of [[alice, aliceAgent], [bob, bobAgent]] as const) {
			const mine = await agent.get("/payments/mine").expect(200);
			expect(mine.body).toHaveLength(1);
			expect(mine.body[0]).toMatchObject({ kind: "HOLDING_DEPOSIT", status: "SCHEDULED", amount: HOLDING });
			holdingIds[user.id] = mine.body[0]._id;
		}
		expect(holdingIds[alice.id]).not.toBe(holdingIds[bob.id]);

		// Nobody pays a housemate's deposit.
		await bobAgent.post(`/payments/${holdingIds[alice.id]}/pay`).expect(403);
		await aliceAgent.post(`/payments/${holdingIds[alice.id]}/pay`).expect(200);
		await bobAgent.post(`/payments/${holdingIds[bob.id]}/pay`).expect(200);
		for (const user of [alice, bob]) {
			expect(mail.sendPaymentReceiptEmail).toHaveBeenCalledWith(
				user.email, user.name, "Receipt: £138.46 holding deposit paid", expect.stringContaining("£138.46"), expect.any(String)
			);
		}

		// Bob (not the creator) accepts alone: the code needs one member's accept, not everyone's.
		const accepted = await bobAgent.patch(`/application/${applicationId}/accept-offer`).expect(200);
		tenancyId = accepted.body.tenancy;
		expect(tenancyId).toMatch(/^[a-f0-9]{24}$/);
		// Alice accepting afterwards is a no-op returning the same tenancy.
		const again = await aliceAgent.patch(`/application/${applicationId}/accept-offer`).expect(200);
		expect(again.body.tenancy).toBe(tenancyId);
		const app2 = await aliceAgent.get(`/application/${applicationId}`).expect(200);
		expect(app2.body).toMatchObject({ stage: "ACCEPTED" });
	});

	it("6. one tenancy, two tenants, English terms: floored shares, deposit within 5 weeks of the share, periodic", async () => {
		for (const agent of [aliceAgent, bobAgent]) {
			const mine = await agent.get("/tenancies/mine").expect(200);
			expect(mine.body).toHaveLength(1);
			const tenancy = mine.body[0];
			expect(idOf(tenancy._id)).toBe(tenancyId);
			expect(idOf(tenancy.listing)).toBe(listingId);
			expect(tenancy.tenants.map(idOf)).toEqual([alice.id, bob.id]);
			expect(tenancy).toMatchObject({
				status: "ACTIVE",
				monthlyRent: RENT_SHARE,
				depositAmount: DEPOSIT_SHARE,
				// England is periodic since the Renters' Rights Act (hasFixedTerms: Northern Ireland only), so availableUntil is not an end date.
				periodic: true,
				endDate: null
			});
			expect(new Date(tenancy.startDate).getTime()).toBe(availableFrom.getTime());
		}
	});

	it("7. each tenant has their own monthly schedule with their own holding-deposit credit, once", async () => {
		for (const [user, agent] of [[alice, aliceAgent], [bob, bobAgent]] as const) {
			const rent = (await agent.get("/payments/mine").query({ tenancy: tenancyId }).expect(200)).body;
			expect(rent).toHaveLength(12);
			rent.forEach((row: Record<string, unknown>, i: number) => {
				expect(row).toMatchObject({ kind: "RENT", status: "SCHEDULED", coversMonths: 1 });
				expect(new Date(row.dueDate as string).getTime()).toBe(addMonths(availableFrom, i).getTime());
			});
			expect(rent[0]).toMatchObject({ amount: FIRST_RENT, holdingDepositCredit: HOLDING });
			for (const row of rent.slice(1)) {
				expect(row.amount).toBe(RENT_SHARE);
				expect(row.holdingDepositCredit ?? 0).toBe(0);
			}
			firstRentIds[user.id] = rent[0]._id;

			// Only their own rows: rent plus their own paid holding deposit.
			const all = (await agent.get("/payments/mine").expect(200)).body as { _id: string; kind: string; status: string }[];
			expect(all).toHaveLength(13);
			expect(all.filter(row => row.kind === "HOLDING_DEPOSIT")).toEqual([
				expect.objectContaining({ _id: holdingIds[user.id], status: "PAID", provider: "simulated", amount: HOLDING })
			]);

			// Monthly only in England.
			const plan = await agent.get(`/payments/plan/${tenancyId}`).expect(200);
			expect(plan.body).toMatchObject({
				nation: "ENGLAND",
				monthlyRent: RENT_SHARE,
				allowedFrequencies: ["MONTHLY"],
				restrictionReason: ENGLAND_RENT_IN_ADVANCE_MESSAGE,
				mode: "simulated"
			});
			const ahead = await agent.put(`/payments/plan/${tenancyId}`).send({ frequency: "SIX_MONTHS" }).expect(400);
			expect(ahead.body.message).toBe(ENGLAND_RENT_IN_ADVANCE_MESSAGE);
		}
		expect(firstRentIds[alice.id]).not.toBe(firstRentIds[bob.id]);
	});

	it("8. the landlord sees both tenants' rent for the first month", async () => {
		const detail = await landlordAgent.get(`/tenancies/${tenancyId}`).expect(200);
		expect(detail.body).toMatchObject({ monthlyRent: RENT_SHARE, depositAmount: DEPOSIT_SHARE });
		expect(detail.body.tenants.map(idOf)).toEqual([alice.id, bob.id]);

		const month = availableFrom.toISOString().slice(0, 7);
		const landlordMonth = await landlordAgent.get("/payments/landlord").query({ month }).expect(200);
		expect(landlordMonth.body).toMatchObject({ month, expected: 2 * FIRST_RENT, collected: 0 });
		const rows = (landlordMonth.body.rows as { payment: string; amount: number; kind?: string }[]).filter(row => row.kind !== "HOLDING_DEPOSIT");
		expect(rows.map(row => row.payment).sort()).toEqual([firstRentIds[alice.id], firstRentIds[bob.id]].sort());
		expect(rows.map(row => row.amount)).toEqual([FIRST_RENT, FIRST_RENT]);
	});

	it("9. a third student cannot read or pay any of it", async () => {
		await carolAgent.get(`/tenancies/${tenancyId}`).expect(403);
		expect((await carolAgent.get("/tenancies/mine").expect(200)).body).toEqual([]);
		await carolAgent.get(`/payments/plan/${tenancyId}`).expect(403);
		// Filtering by someone else's tenancy returns only the caller's own rows: none.
		expect((await carolAgent.get("/payments/mine").query({ tenancy: tenancyId }).expect(200)).body).toEqual([]);
		await carolAgent.post(`/payments/${firstRentIds[alice.id]}/pay`).expect(403);
		await carolAgent.get(`/application/${applicationId}`).expect(403);
		await carolAgent.get(`/application/listing/${listingId}`).expect(403);
	});

	it("10. agreed end: the landlord proposes, tenants decline / accept, and it ends only when both have accepted", async () => {
		const ymd = (date: Date) => date.toISOString().slice(0, 10);
		const proposed = dayFromNow(60);
		const proposedDay = ymd(proposed);
		const tenancyUrl = `/tenancies/${tenancyId}`;
		const get = async () => {
			const res = await landlordAgent.get(tenancyUrl);
			if (res.status !== 200) throw new Error(`GET ${tenancyUrl} -> ${res.status} ${JSON.stringify(res.body)}`);
			return res.body;
		};

		// Roles: a student cannot propose, a landlord cannot decline.
		await aliceAgent.patch(`${tenancyUrl}/end`).send({ endDate: proposedDay }).expect(403);
		await landlordAgent.post(`${tenancyUrl}/end/decline`).expect(403);

		// 1. A proposal records the date and nothing else.
		await landlordAgent.patch(`${tenancyUrl}/end`).send({ endDate: proposedDay }).expect(200);
		let tenancy = await get();
		expect(tenancy.status).toBe("ACTIVE");
		expect(tenancy.endDate ?? null).toBeNull();
		expect(new Date(tenancy.endProposedDate).getTime()).toBe(proposed.getTime());

		// 2. A different date under 28 days away is still refused (the waiver covers the proposed date only).
		await aliceAgent.post(`${tenancyUrl}/notice`).send({ endDate: ymd(dayFromNow(10)) }).expect(400);

		// 3. A tenant declines: cleared (and a second decline has nothing to decline).
		await bobAgent.post(`${tenancyUrl}/end/decline`).expect(200);
		tenancy = await get();
		expect(tenancy.endProposedDate ?? null).toBeNull();
		await bobAgent.post(`${tenancyUrl}/end/decline`).expect(409);

		// 4. Proposed again, then withdrawn by the landlord.
		await landlordAgent.patch(`${tenancyUrl}/end`).send({ endDate: proposedDay }).expect(200);
		await landlordAgent.delete(`${tenancyUrl}/end`).expect(200);
		tenancy = await get();
		expect(tenancy.endProposedDate ?? null).toBeNull();

		// 5. Proposed once more: the first acceptance does not end it, the second does.
		await landlordAgent.patch(`${tenancyUrl}/end`).send({ endDate: proposedDay }).expect(200);
		await aliceAgent.post(`${tenancyUrl}/notice`).send({ endDate: proposedDay }).expect(201);
		tenancy = await get();
		expect(tenancy.endDate ?? null).toBeNull();
		expect(tenancy.status).toBe("ACTIVE");
		expect(tenancy.endAcceptedBy.map((a: { tenant: unknown }) => idOf(a.tenant))).toEqual([alice.id]);
		await aliceAgent.post(`${tenancyUrl}/notice`).send({ endDate: proposedDay }).expect(409);

		await bobAgent.post(`${tenancyUrl}/notice`).send({ endDate: proposedDay }).expect(201);
		tenancy = await get();
		expect(tenancy.status).toBe("ACTIVE"); // future date: tenants stay until then
		expect(new Date(tenancy.endDate).getTime()).toBe(proposed.getTime());
		expect(tenancy.noticeGivenAt).toBeTruthy();
		expect(tenancy.endAgreedAt).toBeTruthy();
		expect(tenancy.endAcceptedBy.map((a: { tenant: unknown }) => idOf(a.tenant)).sort()).toEqual([alice.id, bob.id].sort());

		// Rent on or after the end date is gone for both tenants; the first month (before it) stays.
		for (const agent of [aliceAgent, bobAgent]) {
			const rent = (await agent.get("/payments/mine").query({ tenancy: tenancyId }).expect(200)).body as { kind: string; status: string; dueDate: string }[];
			const live = rent.filter(row => row.kind === "RENT" && row.status !== "CANCELLED");
			expect(live.length).toBeGreaterThan(0);
			expect(live.every(row => new Date(row.dueDate) < proposed)).toBe(true);
		}

		// 6. Once agreed, a new proposal is refused.
		await landlordAgent.patch(`${tenancyUrl}/end`).send({ endDate: ymd(dayFromNow(50)) }).expect(409);
	});

	it("nothing left the machine", () => {
		expect(blockedFetch).not.toHaveBeenCalled();
		expect(s3Send).not.toHaveBeenCalled();
		expect(axiosRequest).not.toHaveBeenCalled();
		expect(stripeConstructed).not.toHaveBeenCalled();
	});
});

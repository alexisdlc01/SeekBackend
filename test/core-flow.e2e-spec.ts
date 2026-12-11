/**
 * Core rental flow, end to end through the real HTTP API against a throwaway MongoDB:
 * sign-up -> listing -> public search -> Passport -> application -> offer -> holding deposit
 * -> accept -> tenancy + rent schedule -> each side reads it back.
 *
 * Needs MongoDB on localhost:27099 and Redis on localhost:6399 (docker). Nothing may leave the machine:
 * every outbound channel (fetch, axios, S3, Mailgun, Stripe) is mocked and asserted unused at the end.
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

// Env first: ConfigModule and several services read it at import / construction time.
const DB_NAME = `seek_e2e_${Date.now()}`;
Object.assign(process.env, {
	NODE_ENV: "test", // also disables every sweeper/interval (see onApplicationBootstrap guards)
	MONGODB_URI: `mongodb://localhost:27099/${DB_NAME}`,
	REDIS_URL: "redis://localhost:6399",
	FRONTEND_URL: "http://localhost:5173",
	API_URL: "http://localhost:3000",
	JWT_ACCESS_TOKEN_SECRET: "e2e-access-secret-not-real",
	JWT_REFRESH_TOKEN_SECRET: "e2e-refresh-secret-not-real",
	JWT_ACCESS_TOKEN_EXPIRATION_MS: "900000",
	JWT_REFRESH_TOKEN_EXPIRATION_MS: "604800000",
	// On, so sign-up goes through the e-mail link (token read from the mail mock).
	AUTH_EMAIL_VERIFICATION_ENABLED: "true",
	AUTH_GOOGLE_ENABLED: "false",
	GOOGLE_CLIENT_ID: "local-placeholder",
	GOOGLE_CLIENT_SECRET: "local-placeholder",
	GOOGLE_CALLBACK_URL: "http://localhost:3000/auth/google/callback",
	// "local-placeholder" makes ListingsService skip geocoding (no axios call) and the map rule.
	GOOGLE_GEOCODING_API_KEY: "local-placeholder",
	MAILGUN_API_KEY: "local-placeholder",
	MAILGUN_DOMAIN: "e2e.invalid",
	MAIL_SEND_OUTSIDE_PRODUCTION: "false",
	AWS_S3_REGION: "eu-west-1",
	AWS_ACCESS_KEY_ID: "local-placeholder",
	AWS_SECRET_ACCESS_KEY: "local-placeholder",
	AWS_PUBLIC_BUCKET: "local-placeholder",
	AWS_PRIVATE_BUCKET: "local-placeholder",
	// Empty key = PaymentsService "simulated" mode under NODE_ENV=test (no Stripe client is built).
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

// Stripe: any construction of the client fails the flow loudly (simulated mode must not need it).
const stripeConstructed = jest.fn();
jest.mock("../src/payments/stripe", () => ({
	...jest.requireActual("../src/payments/stripe"),
	StripeClient: jest.fn().mockImplementation(() => {
		stripeConstructed();
		throw new Error("StripeClient must not be used in the e2e flow");
	})
}));

// Every fetch (Stripe, Expo push, Gemini, Anthropic, Gmail/Outlook) is refused and recorded.
const blockedFetch = jest.fn(async (input: unknown) => {
	throw new Error(`Outbound fetch blocked in e2e: ${String(input)}`);
});
global.fetch = blockedFetch as unknown as typeof fetch;

jest.setTimeout(60_000);

type Agent = ReturnType<typeof request.agent>;

/** One London calendar day at 00:00 UTC, `days` from today (tenancy dates are stored this way). */
function dayFromNow(days: number): Date {
	const now = new Date();
	return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + days));
}

function addMonthsUtc(date: Date, months: number): Date {
	return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, date.getUTCDate()));
}

const idOf = (value: unknown): string =>
	value && typeof value === "object" && "_id" in value ? String((value as { _id: unknown })._id) : String(value);

describe("Core rental flow (e2e)", () => {
	let app: INestApplication;
	let server: ReturnType<INestApplication["getHttpServer"]>;
	let mail: Record<string, jest.Mock>;
	let s3Send: jest.SpyInstance;
	let axiosRequest: jest.SpyInstance;

	const landlord = { email: "landlord.e2e@example.test", password: "Landlord#e2e1", name: "Lana Landlord", id: "" };
	const student = { email: "student.e2e@example.test", password: "Student#e2e1", name: "Sam Student", id: "" };
	let landlordAgent: Agent;
	let studentAgent: Agent;
	let listingId = "";
	let applicationId = "";
	let tenancyId = "";
	let holdingPaymentId = "";
	const availableFrom = dayFromNow(45);

	// Listing terms, whole property, in pounds (as the web form sends them).
	const RENT_GBP = 650;
	const DEPOSIT_GBP = 650;
	const HOLDING_GBP = 100;

	beforeAll(async () => {
		// Imported after the env is set: ConfigModule.forRoot reads it when app.module loads.
		const { AppModule } = await import("../src/app.module");

		s3Send = jest.spyOn(S3Client.prototype, "send").mockRejectedValue(new Error("S3 blocked in e2e") as never);
		// axios.get/post on any instance go through Axios.prototype.request (geocoding uses axios.get).
		axiosRequest = jest.spyOn(axios.Axios.prototype, "request").mockRejectedValue(new Error("axios blocked in e2e"));

		// Every MailService method becomes a resolved mock; the Mailgun client is never built.
		mail = Object.fromEntries(
			Object.getOwnPropertyNames(MailService.prototype)
				.filter(name => name !== "constructor")
				.map(name => [name, jest.fn().mockResolvedValue(undefined)])
		);

		const moduleFixture = await Test.createTestingModule({ imports: [AppModule] })
			.overrideProvider(MailService)
			.useValue(mail)
			.compile();

		// Same setup as src/main.ts (Swagger left out).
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
		landlordAgent = request.agent(server);
		studentAgent = request.agent(server);
	});

	afterAll(async () => {
		if (!app) return;
		const connection = app.get(getConnectionToken());
		// Only ever drop the throwaway database this run created.
		if (connection.name === DB_NAME || connection.db?.databaseName === DB_NAME) await connection.dropDatabase();
		await app.get<{ quit(): Promise<unknown> }>("REDIS_CLIENT").quit();
		await app.close();
	});

	/** Web sign-up with e-mail verification: the link's token is read from the mail mock, then /auth/verify-email logs in (cookies). */
	async function signUp(agent: Agent, user: typeof landlord, role: "LANDLORD_AGENCY" | "STUDENT") {
		const signup = await agent.post("/auth/signup").send({ name: user.name, email: user.email, password: user.password, role }).expect(201);
		expect(signup.body).toEqual({ verificationRequired: true, userId: expect.any(String) });
		user.id = signup.body.userId;

		const call = mail.sendVerificationEmail.mock.calls.find(([to]) => to === user.email);
		expect(call).toBeDefined();
		const [, token, userId] = call!;
		expect(userId).toBe(user.id);

		await agent.post("/auth/verify-email").send({ userId: user.id, token }).expect(201);
		const me = await agent.get("/users/me/passport");
		// Landlords are not allowed on the student passport: proves the cookie identifies the right role.
		expect(me.status).toBe(role === "STUDENT" ? 200 : 403);
	}

	it("1. landlord and student sign up, verify their e-mail and are logged in by cookie", async () => {
		await signUp(landlordAgent, landlord, "LANDLORD_AGENCY");
		await signUp(studentAgent, student, "STUDENT");
		expect(mail.sendVerificationEmail).toHaveBeenCalledTimes(2);

		// A second login with the password works too (LocalAuthGuard path).
		await request(server).post("/auth/login").send({ email: student.email, password: student.password }).expect(201);
	});

	it("2. landlord creates a Scottish listing in St Andrews and publishing makes it public", async () => {
		const draft = await landlordAgent.post("/listings/draft").expect(201);
		listingId = draft.text.replace(/"/g, "");
		expect(listingId).toMatch(/^[a-f0-9]{24}$/);

		const listing = {
			propertyTitle: "Bright one-bed flat near the Scores",
			numOfPeople: "1", // the publish DTO declares it a string (the web form sends numOfPeople.toString())
			sizeSqMeters: 40,
			propertyType: "FLAT_APARTMENT",
			streetAddress: "12 North Street",
			cityTown: "St Andrews",
			postcodeZIP: "KY16 9AH",
			country: "United Kingdom",
			nation: "SCOTLAND",
			bedroomsCount: 1,
			enSuiteBedroomCount: 0,
			bathrooms: 1,
			propertyDesc: "Quiet furnished flat, five minutes from the quad and the library.",
			monthlyRent: RENT_GBP,
			securityDeposit: DEPOSIT_GBP,
			holdingDeposit: HOLDING_GBP,
			availableFrom: availableFrom.toISOString(),
			furnishingStatus: "Furnished",
			// Images must come from our public bucket under the owner's key (isOwnedImageUrl).
			photos: [1, 2, 3].map(n => `https://local-placeholder.s3.eu-west-1.amazonaws.com/public/${landlord.id}/0000000${n}-0000-4000-8000-000000000000.jpg`),
			amenities: ["WiFi"],
			requirements: [{ name: "Passport", desc: "Identification for every tenant", required: true }]
		};
		const published = await landlordAgent.post(`/listings/${listingId}/publish`).send(listing).expect(201);
		// No admin step: the rules-only moderation (ListingModerationService) approves it in the same request.
		expect(published.body).toMatchObject({
			_id: listingId,
			isDraft: false,
			isVerified: true,
			moderationStatus: "APPROVED",
			moderationReasons: [],
			nation: "SCOTLAND",
			numOfPeople: 1,
			monthlyRent: RENT_GBP,
			holdingDeposit: HOLDING_GBP
		});

		const pub = await request(server).get(`/listings/${listingId}`).expect(200);
		expect(pub.body).toMatchObject({ _id: listingId, closed: false, postcodeZIP: "KY16 9AH" });
		expect(pub.body.requiredDocuments).toEqual([{ label: "Identification", types: ["IDENTIFICATION", "PASSPORT"] }]);
		expect(pub.body.registrationNumber).toBeUndefined();
	});

	it("3. student finds it through the public search", async () => {
		const res = await request(server)
			.get("/listings/filter")
			.query({ city: "st andrews", maxRent: 700, numOfPeople: 1 })
			.expect(200);
		expect(res.body.map((item: { _id: string }) => item._id)).toEqual([listingId]);

		const tooCheap = await request(server).get("/listings/filter").query({ city: "st andrews", maxRent: 600 }).expect(200);
		expect(tooCheap.body).toEqual([]);
	});

	it("4. student completes the Seek Passport and applies", async () => {
		// Applying before the Passport has the required ID is refused.
		const early = await studentAgent.post("/application/create").send({ listingId }).expect(400);
		expect(early.body.message).toContain("Missing required documents: Identification");

		// Student status by university e-mail: the 6-digit code is read from the mail mock.
		await studentAgent.post("/users/me/student-email").send({ email: "ss123@st-andrews.ac.uk" }).expect(204);
		expect(mail.sendStudentVerificationCode).toHaveBeenCalledWith("ss123@st-andrews.ac.uk", expect.stringMatching(/^\d{6}$/));
		const [, code] = mail.sendStudentVerificationCode.mock.calls[0];
		const verified = await studentAgent.post("/users/me/student-email/verify").send({ code }).expect(200);
		expect(verified.body).toEqual({ studentVerified: true, university: "University of St Andrews" });

		// Documents: the key just has to be one presign would mint for this user; nothing is uploaded (no S3 call).
		for (const documentType of ["PASSPORT", "PROOF_OF_FUNDS"]) {
			const key = `private/${student.id}/${randomUUID()}.pdf`;
			await studentAgent
				.post("/users/addDocument")
				.send({ documentType, key, url: `https://local-placeholder.s3.eu-west-1.amazonaws.com/${key}` })
				.expect(201);
		}

		const passport = await studentAgent.get("/users/me/passport").expect(200);
		expect(passport.body).toMatchObject({ ready: true, missingRequired: [] });

		const created = await studentAgent.post("/application/create").send({ listingId }).expect(201);
		applicationId = idOf(created.body._id ?? created.body.id);
		expect(applicationId).toMatch(/^[a-f0-9]{24}$/);
		expect(created.body).toMatchObject({ stage: "NOT_SENT" });

		await studentAgent.patch(`/application/${applicationId}/send`).expect(200);
		const mine = await studentAgent.get("/application/mine").expect(200);
		expect(mine.body).toHaveLength(1);
		expect(mine.body[0]).toMatchObject({ stage: "SENT" });
		expect(idOf(mine.body[0].listing)).toBe(listingId);
	});

	it("5. landlord sees a qualified household, makes an offer, student pays the holding deposit and accepts", async () => {
		const inbox = await landlordAgent.get(`/application/listing/${listingId}`).expect(200);
		expect(inbox.body).toHaveLength(1);
		expect(idOf(inbox.body[0]._id ?? inbox.body[0].id)).toBe(applicationId);
		expect(inbox.body[0]).toMatchObject({ stage: "SENT", qualified: true, readiness: 100 });

		const offered = await landlordAgent.post(`/application/${applicationId}/offer`).expect(201);
		expect(offered.body).toMatchObject({ stage: "OFFERED", holdingDeposit: HOLDING_GBP });
		const offerExpiresAt = new Date(offered.body.offerExpiresAt);
		expect(offerExpiresAt.getTime()).toBeGreaterThan(Date.now());

		// One holding deposit per member, in pence, due when the offer lapses, no Seek fee.
		const before = await studentAgent.get("/payments/mine").expect(200);
		expect(before.body).toHaveLength(1);
		expect(before.body[0]).toMatchObject({ kind: "HOLDING_DEPOSIT", status: "SCHEDULED", amount: HOLDING_GBP * 100 });
		expect(new Date(before.body[0].dueDate).getTime()).toBe(offerExpiresAt.getTime());
		expect(before.body[0].seekFee).toBeUndefined(); // stripped for tenants
		holdingPaymentId = before.body[0]._id;

		// Simulated provider (no Stripe key): paid straight away.
		await studentAgent.post(`/payments/${holdingPaymentId}/pay`).expect(200);
		expect(mail.sendPaymentReceiptEmail).toHaveBeenCalledWith(
			student.email,
			student.name,
			"Receipt: £100.00 holding deposit paid",
			expect.stringContaining("£100.00"),
			expect.any(String)
		);

		const accepted = await studentAgent.patch(`/application/${applicationId}/accept-offer`).expect(200);
		tenancyId = accepted.body.tenancy;
		expect(tenancyId).toMatch(/^[a-f0-9]{24}$/);

		const app2 = await studentAgent.get(`/application/${applicationId}`).expect(200);
		expect(app2.body).toMatchObject({ stage: "ACCEPTED" });

		// Let: no longer in public search.
		const search = await request(server).get("/listings/filter").query({ city: "st andrews" }).expect(200);
		expect(search.body).toEqual([]);
	});

	it("6. the tenancy is built from the application and the rent schedule carries the holding-deposit credit", async () => {
		const tenancies = await studentAgent.get("/tenancies/mine").expect(200);
		expect(tenancies.body).toHaveLength(1);
		const tenancy = tenancies.body[0];
		expect(idOf(tenancy._id)).toBe(tenancyId);
		expect(idOf(tenancy.listing)).toBe(listingId);
		expect(idOf(tenancy.landlord)).toBe(landlord.id);
		expect(idOf(tenancy.application)).toBe(applicationId);
		expect(tenancy.tenants.map(idOf)).toEqual([student.id]);
		expect(tenancy).toMatchObject({
			status: "ACTIVE",
			monthlyRent: RENT_GBP * 100, // pence per tenant, 1 tenant
			depositAmount: DEPOSIT_GBP * 100, // within Scotland's two-month cap
			periodic: true, // Scottish PRT: no end date
			endDate: null
		});
		expect(new Date(tenancy.startDate).getTime()).toBe(availableFrom.getTime());

		const payments = await studentAgent.get("/payments/mine").query({ tenancy: tenancyId }).expect(200);
		const rent = payments.body;
		// 12 monthly rows from the start date (the schedule runs a year ahead).
		expect(rent).toHaveLength(12);
		rent.forEach((row: Record<string, unknown>, i: number) => {
			expect(row).toMatchObject({ kind: "RENT", status: "SCHEDULED", coversMonths: 1 });
			expect(idOf(row.tenancy)).toBe(tenancyId);
			expect(new Date(row.dueDate as string).getTime()).toBe(addMonthsUtc(availableFrom, i).getTime());
		});
		// Paid holding deposit goes towards the first rent, once.
		expect(rent[0]).toMatchObject({ amount: (RENT_GBP - HOLDING_GBP) * 100, holdingDepositCredit: HOLDING_GBP * 100 });
		for (const row of rent.slice(1)) {
			expect(row.amount).toBe(RENT_GBP * 100);
			expect(row.holdingDepositCredit ?? 0).toBe(0);
		}

		const all = await studentAgent.get("/payments/mine").expect(200);
		const holding = all.body.find((row: { _id: string }) => row._id === holdingPaymentId);
		expect(holding).toMatchObject({ kind: "HOLDING_DEPOSIT", status: "PAID", provider: "simulated", amount: HOLDING_GBP * 100 });
	});

	it("7. the landlord sees the tenancy and the rent due in its first month", async () => {
		const list = await landlordAgent.get("/tenancies/landlord").expect(200);
		expect(list.body.map((t: { _id: string }) => idOf(t._id))).toEqual([tenancyId]);

		const detail = await landlordAgent.get(`/tenancies/${tenancyId}`).expect(200);
		expect(detail.body).toMatchObject({ monthlyRent: RENT_GBP * 100, depositAmount: DEPOSIT_GBP * 100 });

		const month = availableFrom.toISOString().slice(0, 7);
		const landlordMonth = await landlordAgent.get("/payments/landlord").query({ month }).expect(200);
		// Rent due that month = first instalment after the holding-deposit credit; holding deposits are reported apart.
		expect(landlordMonth.body).toMatchObject({ month, expected: (RENT_GBP - HOLDING_GBP) * 100, collected: 0 });
		const rows = landlordMonth.body.rows as { amount: number; kind?: string }[];
		expect(rows.filter(row => row.kind !== "HOLDING_DEPOSIT").map(row => row.amount)).toEqual([(RENT_GBP - HOLDING_GBP) * 100]);

		// A stranger cannot read it.
		await request(server).get(`/tenancies/${tenancyId}`).expect(401);
	});

	it("nothing left the machine", () => {
		expect(blockedFetch).not.toHaveBeenCalled();
		expect(s3Send).not.toHaveBeenCalled();
		expect(axiosRequest).not.toHaveBeenCalled();
		expect(stripeConstructed).not.toHaveBeenCalled();
	});
});

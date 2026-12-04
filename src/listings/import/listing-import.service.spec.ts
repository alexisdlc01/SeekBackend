import { BadRequestException, ServiceUnavailableException } from "@nestjs/common";
import { Types } from "mongoose";
import { Nation } from "../enums/nation.enum";
import { importSource, ListingImportService, mapImportedProperty, missingFields, parsePage, websiteUrl } from "./listing-import.service";
import { safeFetch } from "./safe-fetch";

jest.mock("./safe-fetch", () => ({ ...jest.requireActual("./safe-fetch"), safeFetch: jest.fn() }));

const TODAY = new Date("2026-12-04T12:00:00Z");
const COMPLIANCE_KEYS = ["registrationNumber", "registerOfTitleKey", "epcRating", "epcExpiry", "gasSafetyExpiry", "eicrExpiry", "hmoLicenceExpiry", "licenceNumber", "holdingDeposit", "isDraft", "isVerified", "landlord", "photos"];

const house = {
	isResidentialLet: true,
	propertyTitle: "4-bed student house on Market Street",
	propertyDesc: "Bright house near campus.",
	propertyType: "HOUSE",
	streetAddress: "12 Market Street",
	cityTown: "St Andrews",
	postcode: "ky169an",
	numOfPeople: 4,
	bedroomsCount: 4,
	enSuiteBedroomCount: 1,
	bathrooms: 2,
	rentAmount: 150,
	rentPeriod: "PER_PERSON_PER_WEEK",
	depositAmount: 600,
	depositBasis: "PER_PERSON",
	availableFrom: "2027-09-01",
	furnishingStatus: "Furnished",
	billsIncluded: false,
	amenities: ["Wi-Fi", "Garden", "Hot tub"],
	photoIndexes: [1, 0, 1, -2]
};

describe("mapImportedProperty", () => {
	it("converts the rent to a monthly whole-property amount in pounds and reads the nation from the postcode", () => {
		const { data, photoIndexes } = mapImportedProperty(house, TODAY)!;
		expect(data).toEqual({
			propertyTitle: "4-bed student house on Market Street",
			propertyDesc: "Bright house near campus.",
			propertyType: "HOUSE",
			streetAddress: "12 Market Street",
			cityTown: "St Andrews",
			postcodeZIP: "KY16 9AN",
			country: "United Kingdom",
			nation: Nation.SCOTLAND,
			numOfPeople: 4,
			bedroomsCount: 4,
			enSuiteBedroomCount: 1,
			bathrooms: 2,
			monthlyRent: 2600,
			securityDeposit: 2400,
			availableFrom: "2027-09-01",
			furnishingStatus: "Furnished",
			billsIncluded: false,
			amenities: ["Wi-Fi", "Garden"]
		});
		expect(photoIndexes).toEqual([1, 0]);
	});

	it("never sets compliance attestations or a holding deposit, whatever the model returns", () => {
		const { data } = mapImportedProperty({
			...house,
			registrationNumber: "SY123456",
			registerOfTitleKey: "private/0123456789abcdef01234567/0b8f7e2a-1c3d-4e5f-8a9b-0c1d2e3f4a5b.pdf",
			epcRating: "B",
			epcExpiry: "2030-01-01",
			gasSafetyExpiry: "2027-01-01",
			eicrExpiry: "2029-01-01",
			hmoLicenceExpiry: "2028-01-01",
			licenceNumber: "HMO-1",
			holdingDeposit: 100,
			isDraft: false,
			isVerified: true,
			landlord: new Types.ObjectId().toString(),
			photos: ["https://evil.example/x.jpg"]
		}, TODAY)!;
		for (const key of COMPLIANCE_KEYS) expect(data).not.toHaveProperty(key);
	});

	it("drops a deposit above the legal cap, and any deposit when the rent is unknown", () => {
		// England, £1,000 a month: five weeks is £1,153.
		const english = { ...house, postcode: "SW1A 1AA", rentAmount: 1000, rentPeriod: "WHOLE_PROPERTY_PER_MONTH", depositBasis: "WHOLE_PROPERTY" };
		expect(mapImportedProperty({ ...english, depositAmount: 1153 }, TODAY)!.data.securityDeposit).toBe(1153);
		expect(mapImportedProperty({ ...english, depositAmount: 1154 }, TODAY)!.data).not.toHaveProperty("securityDeposit");
		expect(mapImportedProperty({ ...english, rentAmount: null }, TODAY)!.data).not.toHaveProperty("securityDeposit");
	});

	it("clamps counts, refuses implausible rents, bad postcodes and past dates", () => {
		const { data } = mapImportedProperty({
			...house,
			numOfPeople: 2.4,
			bedroomsCount: 99,
			enSuiteBedroomCount: -1,
			bathrooms: "two",
			rentAmount: 150000,
			rentPeriod: "WHOLE_PROPERTY_PER_MONTH",
			postcode: "NOT A CODE",
			availableFrom: "2020-09-01",
			availableUntil: "2027-02-30",
			furnishingStatus: "Fully furnished",
			propertyType: "CASTLE",
			cityTown: "unknown"
		}, TODAY)!;
		expect(data.numOfPeople).toBe(2);
		for (const key of ["bedroomsCount", "enSuiteBedroomCount", "bathrooms", "monthlyRent", "securityDeposit", "postcodeZIP", "country", "nation", "availableFrom", "availableUntil", "furnishingStatus", "propertyType", "cityTown"]) {
			expect(data).not.toHaveProperty(key);
		}
	});

	it("needs the number of tenants to turn a per-person rent into a whole-property rent", () => {
		expect(mapImportedProperty({ ...house, numOfPeople: null }, TODAY)!.data).not.toHaveProperty("monthlyRent");
	});

	it("skips anything that is not a residential let, or has no title nor address", () => {
		expect(mapImportedProperty({ ...house, isResidentialLet: false }, TODAY)).toBeNull();
		expect(mapImportedProperty({ isResidentialLet: true, propertyDesc: "Nice" }, TODAY)).toBeNull();
		expect(mapImportedProperty("text", TODAY)).toBeNull();
	});
});

describe("missingFields", () => {
	it("lists what the landlord still has to fill, photos included", () => {
		const { data } = mapImportedProperty({ isResidentialLet: true, propertyTitle: "Flat", postcode: "EH1 1AA" }, TODAY)!;
		expect(missingFields(data)).toEqual(expect.arrayContaining(["Description", "Monthly rent", "Deposit", "Size (m²)", "Photos (at least 3)"]));
		expect(missingFields(data)).not.toContain("Postcode");
	});
});

describe("importSource (file type)", () => {
	const file = (buffer: Buffer, mimetype: string, originalname: string) => ({ buffer, mimetype, originalname, size: buffer.length });

	it.each([
		["a Word file", Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]), "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "homes.docx"],
		["an Excel file renamed .csv", Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]), "text/csv", "homes.csv"],
		["an HTML file", Buffer.from("<html></html>"), "text/html", "homes.html"],
		["a GIF", Buffer.from("GIF89a"), "image/gif", "x.gif"]
	])("refuses %s with the upload message", (_name, buffer, mimetype, originalname) => {
		expect(() => importSource(file(buffer, mimetype, originalname))).toThrow("Upload a PDF, CSV, text file or photo. For Word or Excel, save as PDF or CSV first.");
	});

	it("refuses a missing or empty file", () => {
		expect(() => importSource(undefined)).toThrow(BadRequestException);
		expect(() => importSource(file(Buffer.alloc(0), "application/pdf", "a.pdf"))).toThrow(BadRequestException);
	});

	it("sends a PDF or photo as a file by its real type, and CSV or text as text", () => {
		expect(importSource(file(Buffer.from("%PDF-1.7 ..."), "application/octet-stream", "x"))).toEqual({ file: { mimeType: "application/pdf", data: Buffer.from("%PDF-1.7 ...").toString("base64") } });
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
		expect(importSource(file(png, "image/png", "a.png"))).toMatchObject({ file: { mimeType: "image/png" } });
		expect(importSource(file(Buffer.from("title,rent\nFlat,900"), "application/vnd.ms-excel", "homes.csv"))).toEqual({ text: "title,rent\nFlat,900" });
		expect(importSource(file(Buffer.from("4 bed house"), "text/plain", "notes"))).toEqual({ text: "4 bed house" });
	});
});

describe("websiteUrl", () => {
	it("accepts https only and never a private address", () => {
		expect(websiteUrl(" https://example.com/homes ").toString()).toBe("https://example.com/homes");
		for (const url of ["http://example.com", "https://192.168.0.1/", "https://[::1]/", "example.com"]) expect(() => websiteUrl(url)).toThrow(BadRequestException);
	});
});

describe("parsePage", () => {
	it("keeps visible text, https images and same-site property links", () => {
		const page = parsePage(`<html><head><title>Lets</title><meta property="og:image" content="/og.jpg"><script>var x = 1</script></head>
			<body><h1>12 Market St &amp; more</h1><p>&pound;150 pppw</p>
			<img src="a.jpg"><img data-src="https://cdn.example.com/b.webp"><img src="http://plain.example.com/c.jpg"><img src="logo.svg">
			<a href="/properties/12-market-st">More</a><a href="/about">About</a><a href="mailto:x@example.com">Mail</a></body></html>`, new URL("https://example.com/"));
		expect(page.text).toContain("12 Market St & more");
		expect(page.text).toContain("£150 pppw");
		expect(page.text).not.toContain("var x");
		expect(page.images).toEqual(["https://example.com/og.jpg", "https://example.com/a.jpg", "https://cdn.example.com/b.webp"]);
		expect(page.links).toEqual(["https://example.com/properties/12-market-st"]);
	});

	it.each([
		["<a", "<a"], ["<!--", "<!--"], ["<script", "<script"], ["<title>", "<title>"], ["<meta", "<meta"], ["no-break spaces", "\u00a0"]
	])("parses a hostile 2 MB page of %s in under a second", (_, chunk) => {
		const html = chunk.repeat(Math.ceil(2_000_000 / chunk.length));
		const started = performance.now();
		parsePage(html, new URL("https://example.com/"));
		expect(performance.now() - started).toBeLessThan(1000);
	});
});

describe("ListingImportService", () => {
	const ownerId = new Types.ObjectId();
	const owner = { _id: ownerId } as never;
	const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

	function setup(answer: string | null, existing: unknown[] = []) {
		const llm = { isConfigured: jest.fn().mockReturnValue(true), complete: jest.fn().mockResolvedValue(answer === null ? null : { text: answer, provider: "gemini" }) };
		let next = 0;
		const listings = {
			findByLandlord: jest.fn().mockResolvedValue(existing),
			createDraft: jest.fn().mockImplementation(async () => `draft${++next}`),
			updateDraft: jest.fn().mockResolvedValue({})
		};
		const upload = {
			putPublicObject: jest.fn().mockImplementation(async (ownerId: string) => ({
				key: `public/${ownerId}/0b8f7e2a-1c3d-4e5f-8a9b-0c1d2e3f4a5b.jpg`,
				url: `https://bucket.s3.eu-west-2.amazonaws.com/public/${ownerId}/0b8f7e2a-1c3d-4e5f-8a9b-0c1d2e3f4a5b.jpg`
			}))
		};
		return { llm, listings, upload, service: new ListingImportService(llm as never, listings as never, upload as never) };
	}

	beforeEach(() => jest.mocked(safeFetch).mockReset());

	it("creates drafts through the normal draft path, skipping existing properties and non-residential lets", async () => {
		const { service, listings } = setup(JSON.stringify({ properties: [
			house,
			{ ...house, streetAddress: "12 market street.", postcode: "KY16 9AN" },
			{ ...house, isResidentialLet: false },
			{ ...house, streetAddress: "1 North Street" }
		] }), [{ postcodeZIP: "KY169AN", streetAddress: "1, North Street" }]);

		const result = await service.importFile(owner, { text: "csv" });

		expect(result.drafts).toEqual([{ _id: "draft1", propertyTitle: house.propertyTitle, missing: ["Size (m²)", "Photos (at least 3)"] }]);
		expect(result.skipped).toBe(3);
		expect(result.message).toMatch(/^3 properties were skipped/);
		expect(listings.createDraft).toHaveBeenCalledWith(owner);
		const saved = listings.updateDraft.mock.calls[0][2];
		expect(saved).toMatchObject({ draftStep: 1, monthlyRent: 2600 });
		expect(saved).not.toHaveProperty("isDraft");
		for (const key of COMPLIANCE_KEYS) expect(saved).not.toHaveProperty(key);
	});

	it("caps one import at 30 drafts", async () => {
		const many = Array.from({ length: 35 }, (_, index) => ({ ...house, streetAddress: `${index + 1} Market Street` }));
		const { service } = setup(JSON.stringify({ properties: many }));
		const result = await service.importFile(owner, { text: "csv" });
		expect(result.drafts).toHaveLength(30);
		expect(result.skipped).toBe(5);
	});

	it("answers 201 with a message when nothing is found", async () => {
		const { service } = setup(JSON.stringify({ properties: [] }));
		await expect(service.importFile(owner, { text: "hello" })).resolves.toEqual({ drafts: [], skipped: 0, message: "We couldn't find any new properties to let in this file." });
	});

	it("answers 503 when no model is configured or the model fails", async () => {
		const down = setup(null);
		await expect(down.service.importFile(owner, { text: "csv" })).rejects.toThrow(ServiceUnavailableException);
		const off = setup("{}");
		off.llm.isConfigured.mockReturnValue(false);
		await expect(off.service.importFile(owner, { text: "csv" })).rejects.toThrow(ServiceUnavailableException);
		expect(off.llm.complete).not.toHaveBeenCalled();
	});

	it("imports a website with the photos the model attributed, stored like listing uploads; a failed photo is skipped", async () => {
		const { service, listings, upload, llm } = setup(JSON.stringify({ properties: [{ ...house, photoIndexes: [0, 1, 2] }] }));
		jest.mocked(safeFetch).mockImplementation(async (url, options) => {
			const href = url.toString();
			if (options.accept.test("text/html")) {
				const body = href.endsWith("/homes")
					? "<h1>Our homes</h1><img src=\"/a.jpg\"><img src=\"/b.jpg\"><img src=\"/c.jpg\"><a href=\"/homes/12-market-street\">12 Market St</a><a href=\"https://other.example.org/rent/1\">x</a>"
					: "<p>4 bed house</p>";
				return { url: href, contentType: "text/html", body: Buffer.from(body) };
			}
			if (href.endsWith("/b.jpg")) throw new Error("timeout");
			return { url: href, contentType: "image/jpeg", body: JPEG };
		});

		const result = await service.importWebsite(owner, new URL("https://example.com/homes"));

		const pages = jest.mocked(safeFetch).mock.calls.map(([url]) => url.toString()).filter(url => !url.endsWith(".jpg"));
		expect(pages).toEqual(["https://example.com/homes", "https://example.com/homes/12-market-street"]);
		expect(llm.complete.mock.calls[0][0].messages[0].content).toContain("[2] https://example.com/c.jpg");
		expect(upload.putPublicObject).toHaveBeenCalledTimes(2);
		expect(upload.putPublicObject).toHaveBeenCalledWith(ownerId.toString(), JPEG, "image/jpeg", "jpg");
		expect(listings.updateDraft.mock.calls[0][2]).not.toHaveProperty("photos");
		expect(listings.updateDraft.mock.calls[1][2]).toEqual({ photos: expect.any(Array) });
		expect(listings.updateDraft.mock.calls[1][2].photos).toHaveLength(2);
		expect(result.drafts[0].missing).toContain("Photos (at least 3)");
	});

	it("refuses a website whose first page cannot be opened", async () => {
		const { service } = setup("{}");
		jest.mocked(safeFetch).mockRejectedValue(new Error("This address is not allowed."));
		await expect(service.importWebsite(owner, new URL("https://example.com/"))).rejects.toThrow(BadRequestException);
	});

	it("stores no photo when the draft update is rejected, so no public S3 object is orphaned", async () => {
		const { service, listings, upload } = setup(JSON.stringify({ properties: [{ ...house, photoIndexes: [0] }] }));
		listings.updateDraft.mockRejectedValueOnce(new Error("deposit over the cap"));
		jest.mocked(safeFetch).mockImplementation(async (url, options) => options.accept.test("text/html")
			? { url: url.toString(), contentType: "text/html", body: Buffer.from("<p>4 bed house</p><img src=\"/a.jpg\">") }
			: { url: url.toString(), contentType: "image/jpeg", body: JPEG });

		const result = await service.importWebsite(owner, new URL("https://example.com/homes"));

		expect(result.drafts).toEqual([]);
		expect(result.skipped).toBe(1);
		expect(upload.putPublicObject).not.toHaveBeenCalled();
		expect(jest.mocked(safeFetch).mock.calls.some(([url]) => url.toString().endsWith(".jpg"))).toBe(false);
	});
});

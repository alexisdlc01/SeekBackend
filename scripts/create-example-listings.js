/**
 * One-off: publishes three example homes in St Andrews, visible to everyone, on a landlord account.
 * They carry isExample: true, so POST /application refuses them (409) and the web shows "Example listing".
 * No photos, no viewing slots, no new-home alert. Runs again without duplicating (matched by title).
 * Dry run unless --apply. Remove one later with scripts/remove-test-listing.js <listingId> --apply.
 *
 *   node scripts/create-example-listings.js <landlord email>
 *   node scripts/create-example-listings.js <landlord email> --apply
 *
 * Env (already set on seek-api): MONGODB_URI.
 */
const mongoose = require("mongoose");

const NOTE = "This is an example listing to show how Seek works. It is not a real home and is not open to applications.";

const HOMES = [
	{
		propertyTitle: "Example: 4-bed student house, Lamond Drive",
		propertyType: "HOUSE", numOfPeople: 4, bedroomsCount: 4, enSuiteBedroomCount: 1, bathrooms: 2, sizeSqMeters: 110,
		streetAddress: "Lamond Drive", postcodeZIP: "KY16 8", monthlyRent: 2600, epcRating: "C", billsIncluded: false,
		amenities: ["WiFi", "Garden", "Washing machine"], coordinates: [-2.8019, 56.3301],
		propertyDesc: `${NOTE}\n\nFour double bedrooms, a big kitchen and a garden, 15 minutes' walk from the centre.`
	},
	{
		propertyTitle: "Example: 2-bed flat near the Scores",
		propertyType: "FLAT_APARTMENT", numOfPeople: 2, bedroomsCount: 2, enSuiteBedroomCount: 0, bathrooms: 1, sizeSqMeters: 65,
		streetAddress: "North Street", postcodeZIP: "KY16 9", monthlyRent: 1500, epcRating: "D", billsIncluded: true,
		amenities: ["WiFi", "Bills included"], coordinates: [-2.7958, 56.3412],
		propertyDesc: `${NOTE}\n\nBright flat with sea views, five minutes from the quad and the library.`
	},
	{
		propertyTitle: "Example: Studio on Market Street",
		propertyType: "STUDIO", numOfPeople: 1, bedroomsCount: 1, enSuiteBedroomCount: 1, bathrooms: 1, sizeSqMeters: 30,
		streetAddress: "Market Street", postcodeZIP: "KY16 9", monthlyRent: 850, epcRating: "C", billsIncluded: false,
		amenities: ["WiFi"], coordinates: [-2.7951, 56.3398],
		propertyDesc: `${NOTE}\n\nCompact furnished studio in the town centre.`
	}
];

async function main() {
	const [email, flag] = process.argv.slice(2);
	const apply = flag === "--apply";
	if (!email || (flag && !apply)) throw new Error("Usage: node scripts/create-example-listings.js <landlord email> [--apply]");
	const uri = process.env.MONGODB_URI;
	if (!uri) throw new Error("MONGODB_URI is not set");

	await mongoose.connect(uri);
	const col = name => mongoose.connection.collection(name);
	const landlord = await col("users").findOne({ email: email.trim().toLowerCase(), role: "LANDLORD_AGENCY" }, { projection: { _id: 1 } });
	if (!landlord) throw new Error(`No landlord account with the email ${email}`);

	const now = new Date();
	for (const { coordinates, monthlyRent, numOfPeople, ...home } of HOMES) {
		const existing = await col("listings").findOne({ landlord: landlord._id, propertyTitle: home.propertyTitle, isExample: true }, { projection: { _id: 1 } });
		if (existing) {
			console.log(`exists  ${existing._id}  ${home.propertyTitle}`);
			continue;
		}
		const doc = {
			...home,
			landlord: landlord._id,
			numOfPeople,
			monthlyRent,
			securityDeposit: Math.floor(monthlyRent / numOfPeople), // one month per tenant: under every UK cap
			cityTown: "St Andrews",
			country: "United Kingdom",
			nation: "SCOTLAND",
			availableFrom: new Date("2027-09-01T00:00:00Z"),
			furnishingStatus: "Furnished",
			paymentPlans: ["MONTHLY", "SIX_MONTHS", "YEARLY"],
			location: { type: "Point", coordinates },
			photos: [],
			requirements: [],
			viewingSlots: [],
			viewingSlotCapacity: 1,
			likedBy: [],
			views: 0,
			isExample: true,
			isDraft: false,
			isVerified: true,
			moderationStatus: "APPROVED",
			moderationReasons: [],
			moderatedAt: now,
			lastUpdated: now,
			createdAt: now,
			updatedAt: now
		};
		if (!apply) {
			console.log(`would create  ${home.propertyTitle}`);
			continue;
		}
		const { insertedId } = await col("listings").insertOne(doc);
		console.log(`created ${insertedId}  ${home.propertyTitle}`);
	}
	if (!apply) console.log("DRY RUN: add --apply to create them.");
}

main()
	.catch(err => {
		console.error(err.message);
		process.exitCode = 1;
	})
	.finally(() => mongoose.disconnect());

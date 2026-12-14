/**
 * One-off: lets one example listing (isExample: true) to a student, so the tenant side of Seek
 * (repairs, bills, documents, deposit, notice) can be shown on a live account.
 * Creates an ACTIVE Scottish tenancy (periodic, started 1 Sept 2026, deposit protected) with no rent
 * schedule: nothing is charged and no rent reminder goes out. The example moves to that landlord.
 * Like any let home, it leaves public search. Runs again without duplicating. Dry run unless --apply.
 *
 *   node scripts/rent-example-listing.js <listing id> <student email> <landlord email> [--apply]
 *
 * Env (already set on seek-api): MONGODB_URI.
 */
const mongoose = require("mongoose");

const START = new Date("2026-09-01T00:00:00Z");
const PROTECTED = new Date("2026-09-10T00:00:00Z");

async function main() {
	const [listingId, studentEmail, landlordEmail, flag] = process.argv.slice(2);
	const apply = flag === "--apply";
	if (!landlordEmail || (flag && !apply) || !mongoose.isValidObjectId(listingId)) {
		throw new Error("Usage: node scripts/rent-example-listing.js <listing id> <student email> <landlord email> [--apply]");
	}
	const uri = process.env.MONGODB_URI;
	if (!uri) throw new Error("MONGODB_URI is not set");

	await mongoose.connect(uri);
	const col = name => mongoose.connection.collection(name);
	const listing = await col("listings").findOne({ _id: new mongoose.Types.ObjectId(listingId), isExample: true });
	if (!listing) throw new Error(`No example listing with the id ${listingId}`);
	const student = await col("users").findOne({ email: studentEmail.trim().toLowerCase(), role: "STUDENT" }, { projection: { _id: 1 } });
	if (!student) throw new Error(`No student account with the email ${studentEmail}`);
	const landlord = await col("users").findOne({ email: landlordEmail.trim().toLowerCase(), role: "LANDLORD_AGENCY" }, { projection: { _id: 1 } });
	if (!landlord) throw new Error(`No landlord account with the email ${landlordEmail}`);

	const live = { status: { $in: ["ACTIVE", "PENDING_ACCEPTANCE"] }, cancelledAt: null };
	const existing = await col("tenancies").findOne({ listing: listing._id, ...live }, { projection: { _id: 1 } });
	if (existing) {
		console.log(`exists  tenancy ${existing._id} on ${listing.propertyTitle}`);
		return;
	}
	const current = await col("tenancies").findOne({ $or: [{ tenants: student._id }, { pendingTenants: student._id }], ...live }, { projection: { _id: 1 } });
	if (current) throw new Error(`${studentEmail} already has a tenancy (${current._id}): not giving them a second home.`);

	const people = listing.numOfPeople || 1;
	const monthlyRent = Math.floor(Math.round(listing.monthlyRent * 100) / people); // pence per tenant
	const depositAmount = Math.min(Math.round((listing.securityDeposit ?? 0) * 100), 2 * monthlyRent); // Scotland: two months at most
	const now = new Date();
	const tenancy = {
		listing: listing._id,
		landlord: landlord._id,
		tenants: [student._id],
		pendingTenants: [],
		application: null,
		startDate: START,
		endDate: null,
		periodic: true,
		noticeEndDate: null,
		noticeFrom: [],
		noticeGivenBy: null,
		noticeGivenAt: null,
		endProposedDate: null,
		endProposedAt: null,
		endAcceptedBy: [],
		endAgreedAt: null,
		monthlyRent,
		depositAmount,
		energyAllowance: null,
		depositScheme: "SAFEDEPOSITS_SCOTLAND",
		depositReference: "EXAMPLE-DEPOSIT",
		depositReceivedAt: START,
		depositProtectedAt: PROTECTED,
		prescribedInfoSentAt: PROTECTED,
		bankTransfer: null,
		documents: [],
		status: "ACTIVE",
		cancelledAt: null,
		createdAt: now,
		updatedAt: now
	};
	const move = listing.landlord.equals(landlord._id) ? "" : ` (example moves to ${landlordEmail})`;
	if (!apply) {
		console.log(`would let  ${listing.propertyTitle} to ${studentEmail}, £${monthlyRent / 100}/month${move}`);
		console.log("DRY RUN: add --apply to create it.");
		return;
	}
	if (move) await col("listings").updateOne({ _id: listing._id }, { $set: { landlord: landlord._id, updatedAt: now } });
	const { insertedId } = await col("tenancies").insertOne(tenancy);
	console.log(`created tenancy ${insertedId}: ${listing.propertyTitle} let to ${studentEmail}${move}`);
}

main()
	.catch(err => {
		console.error(err.message);
		process.exitCode = 1;
	})
	.finally(() => mongoose.disconnect());

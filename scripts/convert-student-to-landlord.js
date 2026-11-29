/**
 * One-off: switch one account from STUDENT to LANDLORD_AGENCY, only if it holds no student data.
 * Dry run by default; nothing is written without --apply.
 *
 *   MONGODB_URI=... node scripts/convert-student-to-landlord.js <email> [--apply]
 */
const mongoose = require("mongoose");

// Every place a student's _id is stored: [collection, filter field(s)] (names from src/**/*.schema.ts).
const REFERENCES = [
	["applications", ["applicants"]],
	["tenancies", ["tenants", "pendingTenants", "noticeFrom", "noticeGivenBy"]],
	["payments", ["tenant"]],
	["rentplans", ["tenant"]],
	["bills", ["splitBetween", "paidShares", "paidBy", "addedBy"]],
	["repairs", ["reportedBy"]],
	["contracts", ["signatures.user", "deductions.responses.user"]],
	["documentshares", ["owner", "viewer"]],
	["documentaccesses", ["owner", "viewer"]],
	["conversations", ["users", "createdBy"]],
	["messages", ["sender"]],
	["notifications", ["user"]],
	["flags", ["reportedUser", "createdBy"]],
	["listings", ["likedBy"]],
	["emailconnections", ["user"]],
	["emailmessages", ["user"]]
];

async function main() {
	const [email, ...flags] = process.argv.slice(2);
	const apply = flags.includes("--apply");
	const uri = process.env.MONGODB_URI;
	if (!email || !uri) {
		console.error("Usage: MONGODB_URI=... node scripts/convert-student-to-landlord.js <email> [--apply]");
		process.exit(1);
	}
	await mongoose.connect(uri);
	try {
		const db = mongoose.connection;
		const users = db.collection("users");
		// The app stores emails trimmed and lowercased (users.schema.ts).
		const user = await users.findOne({ email: email.trim().toLowerCase() });
		if (!user) {
			console.log(`No user with email ${email}.`);
			process.exitCode = 1;
			return;
		}
		if (user.role !== "STUDENT") {
			console.log(`Role of ${email} is ${user.role}, not STUDENT. Nothing changed.`);
			process.exitCode = 1;
			return;
		}

		let total = 0;
		for (const [name, fields] of REFERENCES) {
			const count = await db.collection(name).countDocuments({ $or: fields.map(f => ({ [f]: user._id })) });
			console.log(`${name} (${fields.join(", ")}): ${count}`);
			total += count;
		}
		// Student data stored on the user itself (identity documents, referee requests, university proof).
		const own = {
			documents: user.documents?.length ?? 0,
			referenceRequests: user.referenceRequests?.length ?? 0,
			universityEmail: user.universityEmail ? 1 : 0,
			studentVerifiedAt: user.studentVerifiedAt ? 1 : 0
		};
		for (const [field, count] of Object.entries(own)) {
			console.log(`users.${field}: ${count}`);
			total += count;
		}

		if (total > 0) {
			console.log("Not empty — nothing changed");
			process.exitCode = 1;
			return;
		}
		if (!apply) {
			console.log("Dry run — would set role to LANDLORD_AGENCY");
			return;
		}
		const result = await users.updateOne({ _id: user._id, role: "STUDENT" }, { $set: { role: "LANDLORD_AGENCY" } });
		console.log(`Matched ${result.matchedCount}, modified ${result.modifiedCount}.`);
	} finally {
		await mongoose.disconnect();
	}
}

main().catch(error => {
	console.error(error);
	process.exit(1);
});

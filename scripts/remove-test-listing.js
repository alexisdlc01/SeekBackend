/**
 * One-off: removes ONE test listing and everything hanging off it (applications, tenancies, rent rows,
 * contracts, repairs, bills, chats, document shares, notifications, stored files). User accounts stay.
 * Synced emails linked to the tenancy are unlinked, not deleted: they belong to the landlord's mailbox.
 * Dry run unless --apply.
 *
 *   node scripts/remove-test-listing.js <listingId>
 *   node scripts/remove-test-listing.js <listingId> --apply
 *
 * Env (already set on seek-api): MONGODB_URI, AWS_S3_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY,
 * AWS_PUBLIC_BUCKET, AWS_PRIVATE_BUCKET.
 */
const mongoose = require("mongoose");
const { S3Client, DeleteObjectCommand } = require("@aws-sdk/client-s3");

// Guard against pointing the script at a real listing.
const MAX_TENANCIES = 2;
const MAX_APPLICATIONS = 5;

/** Money moved or is moving (PENDING = charge in flight): deleting the row would erase its only record. */
function movedMoney(p) {
	return p.status === "PAID" || p.status === "PENDING" || !!p.paidAt || p.refundedAmount > 0 || !!p.refundedAt
		|| !!p.refundRef || !!p.transferRef || !!p.payoutStatus;
}

/** Notifications about any deleted document. target.id / target.listing are strings; ids are hex, so safe in a regex. */
function notificationFilter(ids) {
	const strings = ids.map(String);
	const pattern = strings.join("|");
	return { $or: [
		{ "target.id": { $in: strings } },
		{ "target.listing": { $in: strings } },
		{ dedupeKey: { $regex: pattern } },
		{ link: { $regex: pattern } }
	] };
}

/** Our S3 key for a stored value (bare key or bucket URL), or null (external link, API route, empty). */
function s3Key(value, buckets) {
	if (typeof value !== "string" || !value) return null;
	if (/^(public|private)\//.test(value)) return value;
	try {
		const url = new URL(value);
		const key = decodeURIComponent(url.pathname.slice(1));
		const ours = buckets.some(bucket => url.hostname.startsWith(`${bucket}.s3.`) && url.hostname.endsWith(".amazonaws.com"));
		return ours && /^(public|private)\//.test(key) ? key : null;
	} catch {
		return null;
	}
}

const uniqueIds = values => [...new Map(values.filter(Boolean).map(value => [String(value), value])).values()];

function refuse(reason) {
	throw new Error(`REFUSED, nothing deleted: ${reason}`);
}

async function main() {
	const [listingId, flag] = process.argv.slice(2);
	const apply = flag === "--apply";
	if (!/^[0-9a-f]{24}$/.test(listingId ?? "") || (flag && !apply)) {
		throw new Error("Usage: node scripts/remove-test-listing.js <listingId> [--apply]");
	}
	const uri = process.env.MONGODB_URI;
	if (!uri) throw new Error("Set MONGODB_URI.");
	const buckets = { public: process.env.AWS_PUBLIC_BUCKET, private: process.env.AWS_PRIVATE_BUCKET };
	if (!buckets.public || !buckets.private) throw new Error("Set AWS_PUBLIC_BUCKET and AWS_PRIVATE_BUCKET.");
	const bucketNames = [buckets.public, buckets.private];

	await mongoose.connect(uri);
	const col = name => mongoose.connection.collection(name);
	const id = new mongoose.Types.ObjectId(listingId);

	// 1. Read everything and run every refusal before writing anything.
	const listing = await col("listings").findOne({ _id: id });
	if (!listing) refuse(`listing ${listingId} not found.`);
	const tenancies = await col("tenancies").find({ listing: id }).toArray();
	const listingApplicationIds = await col("applications").distinct("_id", { listing: id });
	const applications = await col("applications")
		.find({ _id: { $in: uniqueIds([...listingApplicationIds, ...tenancies.map(t => t.application)]) } })
		.toArray();
	if (tenancies.length > MAX_TENANCIES) refuse(`${tenancies.length} tenancies (max ${MAX_TENANCIES}): not a test listing?`);
	if (applications.length > MAX_APPLICATIONS) refuse(`${applications.length} applications (max ${MAX_APPLICATIONS}): not a test listing?`);
	const tenancyIds = tenancies.map(t => t._id);
	const applicationIds = applications.map(a => a._id);

	const payments = await col("payments")
		.find({ $or: [{ tenancy: { $in: tenancyIds } }, { application: { $in: applicationIds } }] })
		.toArray();
	const moved = payments.filter(movedMoney);
	if (moved.length) {
		refuse(`money moved on ${moved.length} payment(s): ${moved.map(p => `${p._id} ${p.kind} ${p.status} paidAt=${p.paidAt ?? "-"}`).join("; ")}`);
	}

	const conversationIds = uniqueIds(applications.map(a => a.conversation));
	const shareIds = await col("documentshares").distinct("_id", { $or: [{ listing: id }, { application: { $in: applicationIds } }] });
	const contracts = await col("contracts").find({ tenancy: { $in: tenancyIds } }).toArray();
	const repairs = await col("repairs").find({ tenancy: { $in: tenancyIds } }).toArray();
	const billIds = await col("bills").distinct("_id", { tenancy: { $in: tenancyIds } });
	const rentPlanIds = await col("rentplans").distinct("_id", { tenancy: { $in: tenancyIds } });
	const imageMessages = await col("messages")
		.find({ conversation: { $in: conversationIds }, messageType: "Image" }, { projection: { data: 1 } })
		.toArray();
	const docIds = [id, ...tenancyIds, ...applicationIds, ...conversationIds, ...payments.map(p => p._id),
		...contracts.map(c => c._id), ...repairs.map(r => r._id), ...billIds, ...rentPlanIds];

	// Deleted in this order: children first, the listing last.
	const plan = [
		["messages", { conversation: { $in: conversationIds } }],
		["conversations", { _id: { $in: conversationIds } }],
		["documentaccesses", { share: { $in: shareIds } }],
		["documentshares", { _id: { $in: shareIds } }],
		["notifications", notificationFilter(docIds)],
		["payments", { _id: { $in: payments.map(p => p._id) } }],
		["rentplans", { _id: { $in: rentPlanIds } }],
		["contracts", { _id: { $in: contracts.map(c => c._id) } }],
		["repairs", { _id: { $in: repairs.map(r => r._id) } }],
		["bills", { _id: { $in: billIds } }],
		["tenancies", { _id: { $in: tenancyIds } }],
		["applications", { _id: { $in: applicationIds } }],
		["listings", { _id: id }]
	];
	const emailFilter = { $or: [{ tenancy: { $in: tenancyIds } }, { conversation: { $in: conversationIds } }] };

	// Files: raw stored values (key or URL) of everything deleted, then the keys that are ours.
	const values = [
		...contracts.flatMap(c => [c.key, c.url, c.prescribedInformationUrl,
			...(c.inventory?.items ?? []).flatMap(item => item.photoUrls ?? []),
			...(c.deductions?.items ?? []).map(item => item.evidenceUrl)]),
		...tenancies.flatMap(t => (t.documents ?? []).flatMap(doc => [doc.key, doc.url])),
		...payments.map(p => p.dispute?.proofKey),
		...repairs.flatMap(r => r.photoKeys ?? []),
		...imageMessages.map(m => m.data),
		...(listing.photos ?? []), listing.floorPlanImage, listing.registerOfTitleKey
	].filter(value => typeof value === "string" && value);
	const keys = [...new Set(values.map(value => s3Key(value, bucketNames)).filter(Boolean))];

	// A file something we keep still points at (another listing, a Passport, a template, an email...) stays.
	const refs = [...new Set([...keys, ...values])];
	const referenceChecks = [
		["users", ["documents.key", "profilePicUrl"], {}],
		["listings", ["photos", "floorPlanImage", "registerOfTitleKey"], { _id: { $ne: id } }],
		["tenancies", ["documents.key", "documents.url"], { _id: { $nin: tenancyIds } }],
		["contracts", ["key", "url", "prescribedInformationUrl", "inventory.items.photoUrls", "deductions.items.evidenceUrl"], { _id: { $nin: contracts.map(c => c._id) } }],
		["contracttemplates", ["key", "url"], {}],
		["emailmessages", ["attachments.key", "attachments.url"], {}],
		["repairs", ["photoKeys"], { _id: { $nin: repairs.map(r => r._id) } }],
		["messages", ["data"], { conversation: { $nin: conversationIds } }],
		["payments", ["dispute.proofKey"], { _id: { $nin: payments.map(p => p._id) } }]
	];
	const kept = new Set();
	if (refs.length) {
		for (const [name, fields, others] of referenceChecks) {
			for (const field of fields) {
				for (const value of await col(name).distinct(field, { ...others, [field]: { $in: refs } })) {
					const key = s3Key(value, bucketNames);
					if (key && keys.includes(key)) kept.add(key);
				}
			}
		}
	}
	const doomedKeys = keys.filter(key => !kept.has(key));

	// 2. Report.
	console.log(`${apply ? "APPLY" : "DRY RUN (add --apply to delete)"}: listing ${listingId} "${listing.propertyTitle ?? "(no title)"}", landlord ${listing.landlord}`);
	for (const t of tenancies) console.log(`  tenancy ${t._id}: ${t.status}${t.depositReceivedAt ? ", deposit marked received" : ""}`);
	for (const a of applications) console.log(`  application ${a._id}: ${a.stage}`);
	for (const p of payments) {
		console.log(`  payment ${p._id}: ${p.kind} ${p.status} £${(p.amount / 100).toFixed(2)} due ${p.dueDate?.toISOString?.().slice(0, 10)}${p.providerRef ? ` providerRef=${p.providerRef}` : ""}`);
	}
	const counts = {};
	for (const [name, filter] of plan) counts[name] = await col(name).countDocuments(filter);
	counts["emailmessages (unlinked, kept)"] = await col("emailmessages").countDocuments(emailFilter);
	console.table(counts);
	console.log(`S3 files to delete (${doomedKeys.length}):`, doomedKeys);
	if (kept.size) console.log(`S3 files kept, still used elsewhere (${kept.size}):`, [...kept]);
	if (!apply) return;

	// 3. Delete: database first, then files.
	const deleted = {};
	for (const [name, filter] of plan) deleted[name] = (await col(name).deleteMany(filter)).deletedCount;
	deleted["emailmessages (unlinked, kept)"] = (await col("emailmessages").updateMany(
		{ tenancy: { $in: tenancyIds } }, { $set: { tenancy: null } }
	)).modifiedCount + (await col("emailmessages").updateMany(
		{ conversation: { $in: conversationIds } }, { $set: { conversation: null } }
	)).modifiedCount;

	const s3 = new S3Client({
		region: process.env.AWS_S3_REGION,
		credentials: { accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY }
	});
	let filesDeleted = 0;
	for (const key of doomedKeys) {
		try {
			await s3.send(new DeleteObjectCommand({ Bucket: key.startsWith("private/") ? buckets.private : buckets.public, Key: key }));
			filesDeleted++;
		} catch (error) {
			console.warn(`WARNING: S3 delete failed for ${key}: ${error.message}`);
		}
	}
	deleted["S3 files"] = filesDeleted;
	console.log("Deleted:");
	console.table(deleted);
}

if (require.main === module) {
	main()
		.catch(error => {
			console.error(error.message ?? error);
			process.exitCode = 1;
		})
		.finally(() => mongoose.disconnect());
}

module.exports = { movedMoney, notificationFilter, s3Key };

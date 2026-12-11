import { Model, Types } from "mongoose";
import type { User } from "./users.schema";
import type { Listing } from "../listings/listings.schema";
import { isKeyOwnedBy, ownerIdFromKey, publicKeyFromUrl } from "../upload/object-key";

/**
 * The public key of an uploaded avatar its user may erase, or null.
 * A team member's avatar is minted under their owner's folder (GET /upload/presign acts as the owner),
 * so a key there counts too, unless a listing or another account still shows it:
 * setProfilePic takes any URL, and this must never erase the owner's listing photos or avatar.
 */
export async function erasableAvatarKey(
	userId: Types.ObjectId | string,
	url: string | undefined,
	models: { userModel: Model<User>; listingModel?: Model<Listing> }
): Promise<string | null> {
	const key = url ? publicKeyFromUrl(url) : null;
	if (!key || !url) return null;
	if (isKeyOwnedBy(key, userId.toString())) return key;
	const owner = ownerIdFromKey(key);
	if (!owner || !models.listingModel) return null;
	const member = new Types.ObjectId(userId.toString());
	if (!(await models.userModel.exists({ _id: owner, "team.user": member }))) return null;
	// Matched on the key, not the URL: the same object behind another URL spelling is still shown.
	const anyUrl = new RegExp(key.replace(/\./g, "\\."));
	const shown = await models.listingModel.exists({ $or: [{ photos: anyUrl }, { floorPlanImage: anyUrl }] })
		|| await models.userModel.exists({ _id: { $ne: member }, profilePicUrl: anyUrl });
	return shown ? null : key;
}

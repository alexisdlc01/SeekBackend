import {
	BadRequestException,
	ForbiddenException,
	Injectable,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { FilterQuery, Model, Types } from "mongoose";
import { Application } from "../application/application.schema";
import { ApplicationStage } from "../application/enums/application-stage.enum";
import { Conversation } from "./converstaion.schema";
import { Message } from "./message.schema";

/** Messages of these conversations a reader may see, given historyFrom: unrestricted chats whole, the others from their date on. */
export function visibleMessages(conversationIds: Types.ObjectId[], from: Map<string, Date>): FilterQuery<Message> {
	if (!from.size) return { conversation: { $in: conversationIds } };
	return {
		$or: [
			{ conversation: { $in: conversationIds.filter(id => !from.has(id.toString())) } },
			...[...from].map(([id, at]) => ({ conversation: new Types.ObjectId(id), createdAt: { $gte: at } }))
		]
	};
}

@Injectable()
export class ConversationAccessService {
	constructor(
		@InjectModel(Conversation.name)
		private readonly conversationModel: Model<Conversation>,
		@InjectModel(Application.name)
		private readonly applicationModel: Model<Application>,
	) { }

	async assertCanAccess(conversationId: string, userId: string): Promise<void> {
		if (
			!Types.ObjectId.isValid(conversationId) ||
			!Types.ObjectId.isValid(userId)
		) {
			throw new BadRequestException("Invalid conversation or user ID");
		}

		const conversationObjectId = new Types.ObjectId(conversationId);
		const userObjectId = new Types.ObjectId(userId);
		const [directMembership, applicationParticipation] = await Promise.all([
			this.conversationModel.exists({
				_id: conversationObjectId,
				users: userObjectId,
			}),
			this.applicationModel.exists({
				conversation: conversationObjectId,
				$or: [
					{ applicants: userObjectId },
					{ owner: userObjectId },
					{
						landlord: userObjectId,
						stage: {
							$in: [
								ApplicationStage.SENT,
								ApplicationStage.ACCEPTED,
								ApplicationStage.REJECTED,
							]
						}
					},
				],
			}),
		]);

		if (!directMembership && !applicationParticipation) {
			throw new ForbiddenException(
				"You are not a member of this conversation",
			);
		}
	}

	/**
	 * The landlord of an application chat (and a team member acting for them) only sees messages posted from the moment
	 * the household sent it: earlier ones were the housemates talking among themselves. Students and direct chats see
	 * everything. Keyed by conversation id; a conversation absent from the map has no limit.
	 */
	async historyFrom(conversationIds: Types.ObjectId[], userId: string): Promise<Map<string, Date>> {
		if (!conversationIds.length || !Types.ObjectId.isValid(userId)) return new Map();
		const sent = await this.applicationModel
			.find({ conversation: { $in: conversationIds }, landlord: new Types.ObjectId(userId), sentAt: { $ne: null } })
			.select("conversation sentAt")
			.lean()
			.exec();
		return new Map(sent.map(application => [application.conversation!.toString(), application.sentAt!]));
	}
}

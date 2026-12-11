import { Module } from "@nestjs/common";
import { UsersController } from "./users.controller";
import UsersService from "./users.service";
import { MongooseModule } from "@nestjs/mongoose";
import { User, UserSchema } from "./users.schema";
import { SharedModule } from "../shared/shared.module";
import { PresenceService } from './presence.service';
import { RedisModule } from "../redis/redis.module";
import { PresenceGateway } from "./presence.gateway";
import { UsersRepository } from "./users.repository";
import { DocumentShare, DocumentShareSchema } from "./shares/document-share.schema";
import { DocumentSharesService } from "./shares/document-shares.service";
import { AccountService } from "./account.service";
import { StudentVerificationService } from "./student-verification.service";
import { MailService } from "../auth/mail.service";
import { Tenancy, TenancySchema } from "../tenancies/tenancy.schema";
import { Payment, PaymentSchema } from "../payments/payment.schema";
import { UploadModule } from "../upload/upload.module";
import { ConnectorsModule } from "../connectors/connectors.module";
import { DocumentReviewService } from "./document-review.service";
import { Listing, ListingSchema } from "../listings/listings.schema";
import { EmailMessage, EmailMessageSchema } from "../inbox/email-message.schema";
import { NotificationsModule } from "../notifications/notifications.module";
import { Application, ApplicationSchema } from "../application/application.schema";
import { Message, MessageSchema } from "../conversation/message.schema";
import { Conversation, ConversationSchema } from "../conversation/converstaion.schema";
import { Contract, ContractSchema } from "../contracts/contract.schema";

@Module({
	imports: [
		MongooseModule.forFeature([
			{
				name: User.name,
				schema: UserSchema
			},
			{
				name: DocumentShare.name,
				schema: DocumentShareSchema
			},
			{ name: Tenancy.name, schema: TenancySchema },
			{ name: Payment.name, schema: PaymentSchema },
			{ name: Listing.name, schema: ListingSchema },
			{ name: EmailMessage.name, schema: EmailMessageSchema },
			{ name: Application.name, schema: ApplicationSchema },
			{ name: Message.name, schema: MessageSchema },
			{ name: Conversation.name, schema: ConversationSchema },
			{ name: Contract.name, schema: ContractSchema }
		]),
		SharedModule,
		RedisModule,
		UploadModule,
		// Account deletion disconnects the user's mailboxes.
		ConnectorsModule,
		// Tells students when their identity documents are erased.
		NotificationsModule
	],
	controllers: [UsersController],
	providers: [
		UsersService,
		PresenceGateway,
		PresenceService,
		UsersRepository,
		DocumentSharesService,
		AccountService,
		StudentVerificationService,
		// Own instance (stateless Mailgun client): AuthModule imports UsersModule, so importing it back would be circular.
		MailService,
		DocumentReviewService
	],
	exports: [UsersService, UsersRepository, DocumentSharesService]
})
export class UsersModule { }

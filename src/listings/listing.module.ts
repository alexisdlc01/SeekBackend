import { Conversation, ConversationSchema } from "../conversation/converstaion.schema";
import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { Listing, ListingSchema } from "./listings.schema";
import { User, UserSchema } from "../users/users.schema";
import { Application, ApplicationSchema } from "../application/application.schema";
import { Tenancy, TenancySchema } from "../tenancies/tenancy.schema";
import { ListingsController } from "./listings.controller";
import { ListingsService } from "./listings.service";
import { SharedModule } from "../shared/shared.module";
import { AuthModule } from "../auth/auth.module";
import { ListingsGateway } from "./listings.gateway";
import UsersService from "../users/users.service";
import { UsersModule } from "../users/users.module";
import { NotificationsModule } from "../notifications/notifications.module";
import { ListingModerationService } from "./listing-moderation.service";
import { UploadModule } from "../upload/upload.module";
import { GeminiClient } from "../ai/gemini.client";
import { AnthropicClient } from "../ai/anthropic.client";
import { LlmClient } from "../ai/llm.client";
import { ListingImportController } from "./import/listing-import.controller";
import { ListingImportService } from "./import/listing-import.service";

@Module({
	imports: [
		MongooseModule.forFeature([
			{
				name: Listing.name,
				schema: ListingSchema
			},
			{ name: User.name, schema: UserSchema },
			{ name: Application.name, schema: ApplicationSchema },
			{ name: Tenancy.name, schema: TenancySchema },
			{ name: Conversation.name, schema: ConversationSchema }
		]),
		SharedModule,
		AuthModule,
		UsersModule,
		NotificationsModule,
		UploadModule
	],
	controllers: [ListingImportController, ListingsController],
	// The AI clients are provided here, not imported: AiModule imports ListingsModule.
	providers: [ListingsService, ListingsGateway, ListingModerationService, ListingImportService, GeminiClient, AnthropicClient, LlmClient],
	exports: [ListingsService, ListingsGateway]
})
export class ListingsModule {}

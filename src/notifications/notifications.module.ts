import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { SharedModule } from "../shared/shared.module";
import { MailService } from "../auth/mail.service";
import { User, UserSchema } from "../users/users.schema";
import { Notification, NotificationSchema } from "./notification.schema";
import { NotificationsController } from "./notifications.controller";
import { NotificationsService } from "./notifications.service";

@Module({
	imports: [
		MongooseModule.forFeature([
			{ name: Notification.name, schema: NotificationSchema },
			{ name: User.name, schema: UserSchema }
		]),
		SharedModule
	],
	controllers: [NotificationsController],
	// Own MailService (stateless): importing AuthModule would be circular (AuthModule -> UsersModule -> NotificationsModule).
	providers: [NotificationsService, MailService],
	exports: [NotificationsService]
})
export class NotificationsModule {}

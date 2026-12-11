import { Expose, Transform, Type } from "class-transformer";
import { IsOptional } from "class-validator";
import { Role } from "../../auth/role.enum";
import { ApiProperty, PickType } from "@nestjs/swagger";
import { RegistrationKind, RegistrationStatus } from "../types/landlord-registration";
import { TeamScope } from "../types/team-scope";

export class TeamOfDto {
	@ApiProperty()
	ownerId: string;

	@ApiProperty()
	ownerName: string;

	@ApiProperty({ enum: TeamScope, isArray: true, description: "Never includes payouts: payments endpoints answer 403." })
	scopes: TeamScope[];
}

export class PostalAddressDto {
	@ApiProperty()
	@Expose()
	line1: string;

	@ApiProperty({ required: false })
	@Expose()
	line2?: string;

	@ApiProperty()
	@Expose()
	town: string;

	@ApiProperty()
	@Expose()
	postcode: string;
}

export class RegistrationDto {
	@ApiProperty({ enum: RegistrationKind })
	@Expose()
	kind: RegistrationKind;

	@ApiProperty()
	@Expose()
	number: string;

	@ApiProperty({ description: "Always false: Seek does not check numbers against the registers. Use status." })
	@Expose()
	verified: boolean;

	@ApiProperty({ description: "Scottish landlord registration only: application made, not yet decided; number holds the application reference." })
	@Expose()
	pending: boolean;

	@ApiProperty({ enum: RegistrationStatus, description: "Format check only: DECLARED, INVALID_FORMAT or PENDING (Scottish landlord registration applied for, not yet decided)." })
	@Expose()
	status: RegistrationStatus;
}

export class NotificationPrefsDto {
	@ApiProperty({ default: 3 })
	@Expose()
	rentReminderDaysBefore: number;

	@ApiProperty({ default: true })
	@Expose()
	receiptEveryPayment: boolean;

	@ApiProperty({ default: true })
	@Expose()
	landlordEveryPayment: boolean;

	@ApiProperty({ default: true })
	@Expose()
	newQualifiedHousehold: boolean;

	@ApiProperty({ default: true })
	@Expose()
	complianceDue: boolean;

	@ApiProperty({ default: false })
	@Expose()
	weeklySummary: boolean;

	@ApiProperty({ default: true })
	@Expose()
	emailNotifications: boolean;

	@ApiProperty({ default: true, description: "Students: alert when a new home near their university goes on the market." })
	@Expose()
	newListingAlerts: boolean;
}

export class SearchCriteriaDto {
	@ApiProperty({ type: [Number], description: "Bedrooms wanted (1-5, 5 means \"5 or more\"). Empty = any." })
	@Expose()
	bedrooms: number[];

	@ApiProperty({ type: Number, nullable: true, description: "Whole pounds per person per month. null = any." })
	@Expose()
	maxRentPerPerson: number | null;

	@ApiProperty({ type: Number, nullable: true, description: "Km from the student's university (St Andrews when none). null = any." })
	@Expose()
	maxDistanceKm: number | null;

	@ApiProperty({ type: String, format: "date-time", description: "Last save; set once the onboarding step is done." })
	@Expose()
	savedAt: Date;
}

export class UserDto {
	@ApiProperty()
	@Expose()
	@Transform(({ obj }) => obj?._id.toString())
	_id: string;

	@ApiProperty()
	@Expose()
	name: string;

	@ApiProperty({ required: false })
	@IsOptional()
	@Expose()
	username?: string;

	@ApiProperty()
	@Expose()
	email: string;

	@ApiProperty({ required: false })
	@IsOptional()
	@Expose()
	phone?: string;

	@ApiProperty({ required: false, type: String, format: "date" })
	@IsOptional()
	@Expose()
	dateOfBirth?: Date;

	@ApiProperty({ required: false })
	@IsOptional()
	@Expose()
	universityDetails?: string;

	@ApiProperty({ enum: Role })
	@Expose()
	role: Role;

	@ApiProperty({ description: "Proved a university email address (student badge)." })
	@Expose()
	// Reads its own output too: @Serialize transforms an already-built UserDto a second time.
	@Transform(({ obj }) => Boolean(obj?.studentVerifiedAt ?? obj?.studentVerified))
	studentVerified: boolean;

	@ApiProperty({ type: String, nullable: true, description: "University behind the badge, e.g. \"University of St Andrews\"." })
	@Expose()
	@Transform(({ obj }) => ((obj?.studentVerifiedAt ?? obj?.studentVerified) && obj?.university) || null)
	university: string | null;

	@ApiProperty()
	@IsOptional()
	@Expose()
	profilePicUrl?: string;

	@ApiProperty()
	@Expose()
	isVerified: boolean;

	@ApiProperty()
	@Expose()
	lastSeen: Date;

	@ApiProperty({ required: false })
	@IsOptional()
	@Expose()
	companyName?: string;

	@ApiProperty({ type: PostalAddressDto, required: false, description: "Landlords: postal address for notices. Only ever returned to the account itself." })
	@IsOptional()
	@Expose()
	@Type(() => PostalAddressDto)
	postalAddress?: PostalAddressDto;

	@ApiProperty({ type: [RegistrationDto], required: false })
	@IsOptional()
	@Expose()
	@Type(() => RegistrationDto)
	registrations?: RegistrationDto[];

	@ApiProperty({ type: NotificationPrefsDto, required: false })
	@IsOptional()
	@Expose()
	@Type(() => NotificationPrefsDto)
	notificationPrefs?: NotificationPrefsDto;

	@ApiProperty({ type: SearchCriteriaDto, required: false, description: "Students: what they look for. Absent until onboarding saves or skips it." })
	@IsOptional()
	@Expose()
	@Type(() => SearchCriteriaDto)
	searchCriteria?: SearchCriteriaDto;

	@ApiProperty({ required: false, description: "Whether rent payouts are connected (landlords)." })
	@Expose()
	@Transform(({ obj }) => Boolean(obj?.stripeAccountId))
	payoutsConnected?: boolean;

	@ApiProperty({
		required: false,
		nullable: true,
		description: "Where payouts go (landlords): { last4, bankName, verified }. Null until Stripe has a bank account."
	})
	@Expose()
	@Transform(({ obj }) => obj?.payoutBank ?? null)
	payoutBank?: { last4: string | null; bankName: string | null; verified: boolean; status?: string | null } | null;

	@ApiProperty({ type: TeamOfDto, required: false, nullable: true, description: "Set when this account is on a landlord's team: whose account it helps run." })
	@Expose()
	@Transform(({ obj }) => obj?.teamOf ?? null)
	teamOf?: TeamOfDto | null;
}

// What other members of a conversation may see: no contact details, birth date, prefs or payout bank.
export class PublicUserDto extends PickType(UserDto, [
	"_id", "name", "username", "role", "studentVerified", "university", "profilePicUrl", "isVerified", "lastSeen", "companyName"
] as const) {}

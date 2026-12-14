import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform, Type } from "class-transformer";
import { IsBoolean, IsNotEmpty, IsOptional, IsString, Matches, MaxLength, ValidateIf, ValidateNested } from "class-validator";

export class BankTransferDetailsDto {
	@ApiProperty({ maxLength: 70 })
	@Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
	@IsString()
	@IsNotEmpty()
	@MaxLength(70)
	accountName: string;

	@ApiProperty({ example: "12-34-56", description: "6 digits; dashes and spaces are accepted and removed." })
	@Transform(({ value }) => (typeof value === "string" ? value.replace(/[\s-]/g, "") : value))
	@IsString()
	@Matches(/^\d{6}$/, { message: "The sort code must be 6 digits." })
	sortCode: string;

	@ApiProperty({ example: "12345678", description: "8 digits; spaces are accepted and removed." })
	@Transform(({ value }) => (typeof value === "string" ? value.replace(/\s/g, "") : value))
	@IsString()
	@Matches(/^\d{8}$/, { message: "The account number must be 8 digits." })
	accountNumber: string;
}

/** Both fields optional: send only what changes. `bankTransfer: null` removes the account. */
export class UpdateBankTransferInstructionsDto {
	@ApiPropertyOptional({ maxLength: 1000, description: "Free-text note for paying this tenancy by bank transfer." })
	@Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
	@IsOptional()
	@IsString()
	@MaxLength(1000)
	bankTransferInstructions?: string;

	@ApiPropertyOptional({ type: BankTransferDetailsDto, nullable: true, description: "UK account tenants pay into. null removes it." })
	@ValidateIf((_, value) => value !== null && value !== undefined)
	@ValidateNested()
	@Type(() => BankTransferDetailsDto)
	bankTransfer?: BankTransferDetailsDto | null;

	@ApiPropertyOptional({ description: "false: tenants pay the deposit by bank transfer only." })
	@IsOptional()
	@IsBoolean()
	depositByCard?: boolean;
}

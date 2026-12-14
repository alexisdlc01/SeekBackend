import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { ArrayMaxSize, IsArray, IsEmail, IsMongoId, IsOptional, IsString, Matches, MaxLength, MinLength, ValidateIf, ValidateNested } from "class-validator";

export class ContractorInputDto {
	@ApiProperty({ example: "Plumber" })
	@IsString()
	@MinLength(2)
	@MaxLength(40)
	trade: string;

	@ApiProperty({ example: "Fife Plumbing Ltd" })
	@IsString()
	@MinLength(1)
	@MaxLength(80)
	name: string;

	@ApiPropertyOptional({ example: "+44 7700 900123" })
	@IsOptional()
	@ValidateIf((o: ContractorInputDto) => o.phone !== "")
	@Matches(/^\+?[0-9()\-\s]{5,30}$/, { message: "phone must be a valid phone number" })
	phone?: string;

	@ApiPropertyOptional({ example: "jobs@fifeplumbing.co.uk" })
	@IsOptional()
	@ValidateIf((o: ContractorInputDto) => o.email !== "")
	@IsEmail()
	@MaxLength(254)
	email?: string;
}

export class SetContractorsDto {
	@ApiProperty({ type: [ContractorInputDto], description: "Replaces the whole list." })
	@IsArray()
	@ArrayMaxSize(50)
	@ValidateNested({ each: true })
	@Type(() => ContractorInputDto)
	contractors: ContractorInputDto[];
}

export class ContractorDto {
	@ApiProperty()
	_id: string;

	@ApiProperty()
	trade: string;

	@ApiProperty()
	name: string;

	@ApiPropertyOptional()
	phone?: string;

	@ApiPropertyOptional()
	email?: string;
}

export class EmailContractorDto {
	@ApiProperty()
	@IsMongoId()
	contractorId: string;

	@ApiProperty()
	@IsString()
	@MinLength(1)
	@MaxLength(200)
	subject: string;

	@ApiProperty()
	@IsString()
	@MinLength(1)
	@MaxLength(10_000)
	text: string;
}

import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsBoolean, IsString, MaxLength } from "class-validator";

export class ImportWebsiteDto {
	@ApiProperty({ example: "https://www.example-lettings.co.uk/properties" })
	@IsString()
	@MaxLength(2048)
	url: string;

	@ApiProperty({ description: "Must be true: the landlord confirms they own or manage this website." })
	@IsBoolean()
	confirmOwnership: boolean;
}

export class ImportedDraftDto {
	@ApiProperty()
	_id: string;

	@ApiProperty()
	propertyTitle: string;

	@ApiProperty({ type: [String], description: "Fields the landlord must still fill before publishing." })
	missing: string[];
}

export class ImportResultDto {
	@ApiProperty({ type: [ImportedDraftDto] })
	drafts: ImportedDraftDto[];

	@ApiProperty({ description: "Properties found but not created (already listed, not a residential let, or over 30 per import)." })
	skipped: number;

	@ApiPropertyOptional()
	message?: string;
}

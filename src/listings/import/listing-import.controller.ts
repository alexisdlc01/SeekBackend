import { BadRequestException, Body, Controller, HttpException, HttpStatus, Inject, Post, UploadedFile, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { ApiBody, ApiConsumes, ApiOperation, ApiResponse } from "@nestjs/swagger";
import { ThrottlerStorage } from "@nestjs/throttler";
import { CurrentUser } from "../../auth/decorators/current-user.decorator";
import { LandlordAgency } from "../../auth/decorators/role-auth.decorator";
import { TeamAccess } from "../../auth/decorators/team-access.decorator";
import { ErrorDto } from "../../dto/errorDto.dto";
import { TeamScope } from "../../users/types/team-scope";
import { User } from "../../users/users.schema";
import { ImportResultDto, ImportWebsiteDto } from "./listing-import.dto";
import { importSource, ListingImportService, MAX_IMPORT_BYTES, UploadedImportFile, websiteUrl } from "./listing-import.service";

/** Per account (the owner, when a team member imports): each import is a large paid model call. */
export const IMPORT_LIMIT = { name: "listing-import", ttl: 3_600_000, limit: 10 };

@Controller("listings/import")
export class ListingImportController {
	constructor(
		private readonly importer: ListingImportService,
		@Inject(ThrottlerStorage) private readonly storage: ThrottlerStorage
	) {}

	private async capPerUser(user: User) {
		const key = `${IMPORT_LIMIT.name}:${user._id}`;
		const hit = await this.storage.increment(key, IMPORT_LIMIT.ttl, IMPORT_LIMIT.limit, IMPORT_LIMIT.ttl, key);
		if (hit.isBlocked) throw new HttpException("You've reached the limit of 10 imports per hour. Try again later.", HttpStatus.TOO_MANY_REQUESTS);
	}

	@TeamAccess(TeamScope.LISTINGS)
	@Post("file")
	@LandlordAgency()
	@UseInterceptors(FileInterceptor("file", { limits: { fileSize: MAX_IMPORT_BYTES, files: 1 } }))
	@ApiOperation({ summary: "Create draft listings from a PDF, CSV, text file or photo. Drafts are never published automatically." })
	@ApiConsumes("multipart/form-data")
	@ApiBody({ schema: { type: "object", properties: { file: { type: "string", format: "binary" } }, required: ["file"] } })
	@ApiResponse({ status: 201, type: ImportResultDto })
	@ApiResponse({ status: 400, type: ErrorDto })
	@ApiResponse({ status: 429, type: ErrorDto })
	@ApiResponse({ status: 503, type: ErrorDto })
	async importFile(@CurrentUser() user: User, @UploadedFile() file?: UploadedImportFile): Promise<ImportResultDto> {
		// Checked first: a rejected file does not use up the hourly quota.
		const source = importSource(file);
		await this.capPerUser(user);
		return this.importer.importFile(user, source);
	}

	@TeamAccess(TeamScope.LISTINGS)
	@Post("website")
	@LandlordAgency()
	@ApiOperation({ summary: "Create draft listings from the landlord's own website (up to 25 pages, photos included). Drafts are never published automatically." })
	@ApiResponse({ status: 201, type: ImportResultDto })
	@ApiResponse({ status: 400, type: ErrorDto })
	@ApiResponse({ status: 429, type: ErrorDto })
	@ApiResponse({ status: 503, type: ErrorDto })
	async importWebsite(@CurrentUser() user: User, @Body() body: ImportWebsiteDto): Promise<ImportResultDto> {
		if (body.confirmOwnership !== true) throw new BadRequestException("Confirm that you own or manage this website.");
		const url = websiteUrl(body.url);
		await this.capPerUser(user);
		return this.importer.importWebsite(user, url);
	}
}

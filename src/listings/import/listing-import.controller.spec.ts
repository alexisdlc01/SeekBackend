import { BadRequestException, ExecutionContext, HttpException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { Types } from "mongoose";
import { RoleGuard } from "../../auth/guards/role.guard";
import { Role } from "../../auth/role.enum";
import { AccessControlService } from "../../shared/access-control.service";
import { TeamScope } from "../../users/types/team-scope";
import { ListingImportController } from "./listing-import.controller";

describe("ListingImportController", () => {
	function guard(handler: "importFile" | "importWebsite", user: Record<string, unknown>) {
		const request = { user };
		const context = {
			getHandler: () => ListingImportController.prototype[handler],
			getClass: () => ListingImportController,
			switchToHttp: () => ({ getRequest: () => request })
		} as unknown as ExecutionContext;
		// false becomes 403 Forbidden in Nest.
		const allowed = new RoleGuard(new Reflector(), new AccessControlService()).canActivate(context);
		return { allowed, request };
	}

	it.each(["importFile", "importWebsite"] as const)("%s refuses a student or superuser (403) and lets a landlord in", handler => {
		expect(guard(handler, { _id: new Types.ObjectId(), role: Role.STUDENT })).toMatchObject({ allowed: false });
		expect(guard(handler, { _id: new Types.ObjectId(), role: Role.SUPERUSER })).toMatchObject({ allowed: false });
		expect(guard(handler, { _id: new Types.ObjectId(), role: Role.LANDLORD_AGENCY })).toMatchObject({ allowed: true });
	});

	it("lets a LISTINGS team member import as the owner, and refuses other scopes", () => {
		const owner = { _id: new Types.ObjectId(), role: Role.LANDLORD_AGENCY };
		const member = (scopes: TeamScope[]) => ({ _id: new Types.ObjectId(), role: Role.LANDLORD_AGENCY, teamMembership: { owner: { ...owner }, scopes } });
		const { allowed, request } = guard("importWebsite", member([TeamScope.LISTINGS]));
		expect(allowed).toBe(true);
		expect((request.user as { _id: Types.ObjectId })._id).toBe(owner._id);
		expect(() => guard("importFile", member([TeamScope.VIEWINGS_INBOX]))).toThrow("Your team access doesn't cover this.");
	});

	function setup(blocked = false) {
		const importer = { importFile: jest.fn().mockResolvedValue({ drafts: [], skipped: 0 }), importWebsite: jest.fn().mockResolvedValue({ drafts: [], skipped: 0 }) };
		const storage = { increment: jest.fn().mockResolvedValue({ isBlocked: blocked }) };
		return { importer, storage, controller: new ListingImportController(importer as never, storage as never) };
	}
	const user = { _id: new Types.ObjectId() } as never;

	it("refuses a Word file before using the hourly quota", async () => {
		const { controller, storage, importer } = setup();
		const docx = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]);
		await expect(controller.importFile(user, { buffer: docx, mimetype: "application/msword", originalname: "a.docx", size: docx.length }))
			.rejects.toThrow("Upload a PDF, CSV, text file or photo. For Word or Excel, save as PDF or CSV first.");
		expect(storage.increment).not.toHaveBeenCalled();
		expect(importer.importFile).not.toHaveBeenCalled();
	});

	it("needs confirmOwnership true and an https address", async () => {
		const { controller, importer } = setup();
		await expect(controller.importWebsite(user, { url: "https://example.com", confirmOwnership: false })).rejects.toThrow(BadRequestException);
		await expect(controller.importWebsite(user, { url: "http://example.com", confirmOwnership: true })).rejects.toThrow(BadRequestException);
		await controller.importWebsite(user, { url: "https://example.com/homes", confirmOwnership: true });
		expect(importer.importWebsite).toHaveBeenCalledWith(user, new URL("https://example.com/homes"));
	});

	it("allows 10 imports per account per hour, then answers 429", async () => {
		const { controller, storage, importer } = setup(true);
		const error = await controller.importFile(user, { buffer: Buffer.from("a,b"), mimetype: "text/csv", originalname: "a.csv", size: 3 }).catch(e => e);
		expect(error).toBeInstanceOf(HttpException);
		expect((error as HttpException).getStatus()).toBe(429);
		expect(storage.increment).toHaveBeenCalledWith(`listing-import:${(user as { _id: Types.ObjectId })._id}`, 3_600_000, 10, 3_600_000, `listing-import:${(user as { _id: Types.ObjectId })._id}`);
		expect(importer.importFile).not.toHaveBeenCalled();
	});
});

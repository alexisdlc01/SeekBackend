import { randomUUID } from "crypto";
import { BadRequestException, ConflictException, ExecutionContext, ForbiddenException } from "@nestjs/common";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { Reflector } from "@nestjs/core";
import { Types } from "mongoose";
import { applicationTenancyPeriod, depositReceivedDate, earliestNoticeEnd, londonCalendarDay, TenanciesService, withoutBankDetailsFor } from "./tenancies.service";
import { UpdateBankTransferInstructionsDto } from "./dto/update-bank-transfer-instructions.dto";
import { earlyEndRefundAmount } from "../payments/schedule";
import { DocumentSource, InventoryStage, TenancyDocumentType, TenancyStatus } from "./tenancy.enums";
import { ApplicationStage } from "../application/enums/application-stage.enum";
import { Role } from "../auth/role.enum";
import { TenanciesController } from "./tenancies.controller";
import { ROLE_KEY } from "../auth/decorators/role.decorator";
import { TEAM_SCOPES_KEY } from "../auth/decorators/team-access.decorator";
import { TeamScope } from "../users/types/team-scope";
import { RoleGuard } from "../auth/guards/role.guard";
import { AccessControlService } from "../shared/access-control.service";
import { isOfficialInventory } from "./tenancy.schema";
import { EndTenancyDto } from "./dto/end-tenancy.dto";
import { PaymentStatus } from "../payments/payment.enums";
import { teamNotificationKinds } from "../notifications/notifications.service";

const lean = <T>(value: T) => ({ lean: () => ({ exec: () => Promise.resolve(value) }) });

describe("TenanciesService create / accept", () => {
	const landlordId = new Types.ObjectId();
	const listingId = new Types.ObjectId();
	const landlord = { _id: landlordId, role: Role.LANDLORD_AGENCY } as any;
	const listing = { _id: listingId, landlord: landlordId, propertyTitle: "14 Cotham Grove" };

	function setup() {
		const created: Record<string, unknown>[] = [];
		const tenancyModel = {
			create: jest.fn(async (doc: Record<string, unknown>) => {
				const value = { _id: new Types.ObjectId(), ...doc };
				created.push(value);
				return { _id: value._id, toObject: () => value };
			}),
			exists: jest.fn().mockResolvedValue(null),
			// assertNoCurrentTenancy: find(...).populate(...).lean().exec()
			find: jest.fn().mockReturnValue({ populate: () => lean([]) }),
			findById: jest.fn().mockReturnValue(lean(null)),
			updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
			findOneAndUpdate: jest.fn().mockReturnValue(lean(null))
		};
		const listingModel = { findById: jest.fn().mockReturnValue(lean(listing)) };
		const userModel = { countDocuments: jest.fn(async (q: any) => q._id.$in.length), findById: jest.fn().mockReturnValue(lean({ name: "Alice Martin" })) };
		const applicationModel = { findById: jest.fn() };
		const contractModel = { exists: jest.fn().mockResolvedValue(null) };
		const rentSchedule = { ensureDefaultPlans: jest.fn(), syncDeposit: jest.fn() };
		const notifications = { notify: jest.fn(), notifyMany: jest.fn() };
		const paymentModel = {
			deleteMany: jest.fn().mockResolvedValue({}),
			find: jest.fn().mockReturnValue(lean([])),
			findOneAndUpdate: jest.fn().mockReturnValue(lean(null)),
			updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
			updateMany: jest.fn().mockResolvedValue({ modifiedCount: 1 })
		};
		const service = new TenanciesService(
			tenancyModel as any,
			listingModel as any,
			userModel as any,
			applicationModel as any,
			contractModel as any,
			rentSchedule as any,
			notifications as any,
			paymentModel as any,
			{ getOrThrow: (name: string) => ({ AWS_PRIVATE_BUCKET: "seek-private", AWS_S3_REGION: "eu-west-2" })[name] } as any
		);
		jest.spyOn(service, "getDetail").mockResolvedValue({} as any);
		return { service, tenancyModel, listingModel, applicationModel, contractModel, rentSchedule, notifications, paymentModel, created };
	}

	const base = { listing: listingId.toString(), startDate: "2026-12-01", monthlyRent: 69500 };

	describe("tenant notice", () => {
		const alice = new Types.ObjectId();
		const bob = new Types.ObjectId();
		const tenancyId = new Types.ObjectId();
		const student = (id: Types.ObjectId) => ({ _id: id, role: Role.STUDENT }) as any;
		const inDays = (days: number) => new Date(londonCalendarDay().getTime() + days * 86_400_000);
		function noticeSetup(extra: Record<string, unknown> = {}) {
			const ctx = setup();
			const tenancy = { _id: tenancyId, landlord: landlordId, listing: listingId, tenants: [alice, bob], status: TenancyStatus.ACTIVE, periodic: true, startDate: new Date("2026-01-10T00:00:00Z"), endDate: null, noticeFrom: [], noticeEndDate: null, noticeGivenAt: null, ...extra };
			ctx.tenancyModel.findById.mockReturnValue(lean(tenancy));
			ctx.listingModel.findById.mockReturnValue(lean({ ...listing, nation: "SCOTLAND" }));
			return { ...ctx, tenancy };
		}

		it("refuses notice shorter than Scotland's 28 days (400), writing nothing", async () => {
			const { service, tenancyModel } = noticeSetup();
			await expect(service.giveNotice(tenancyId.toString(), inDays(27), student(alice))).rejects.toThrow(BadRequestException);
			expect(tenancyModel.findOneAndUpdate).not.toHaveBeenCalled();
		});

		it("takes effect only once both joint tenants gave notice for the same date, then stops rent and tells the landlord", async () => {
			const end = inDays(30);
			const first = noticeSetup();
			first.tenancyModel.findOneAndUpdate.mockReturnValueOnce(lean({ ...first.tenancy, noticeEndDate: end, noticeFrom: [alice] }));
			await first.service.giveNotice(tenancyId.toString(), end, student(alice));
			expect(first.tenancyModel.findOneAndUpdate.mock.calls[0][1]).toEqual({ $set: { noticeEndDate: end, noticeFrom: [alice], noticeGivenBy: alice } });
			expect(first.tenancyModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
			expect(first.notifications.notify).not.toHaveBeenCalled();

			const second = noticeSetup({ noticeEndDate: end, noticeFrom: [alice], noticeGivenBy: alice });
			second.tenancyModel.findOneAndUpdate
				.mockReturnValueOnce(lean({ ...second.tenancy, noticeFrom: [alice, bob] }))
				.mockReturnValueOnce(lean({ ...second.tenancy, noticeFrom: [alice, bob], endDate: end, noticeGivenAt: new Date() }));
			await second.service.giveNotice(tenancyId.toString(), end, student(bob));
			expect(second.tenancyModel.findOneAndUpdate.mock.calls[0][1]).toEqual({ $addToSet: { noticeFrom: bob } });
			expect(second.tenancyModel.findOneAndUpdate.mock.calls[1][1].$set.endDate).toEqual(end);
			expect(second.paymentModel.deleteMany).toHaveBeenCalledWith(expect.objectContaining({ tenancy: tenancyId, dueDate: { $gte: end } }));
			expect(second.notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ user: landlordId, dedupeKey: `tenancy-notice:${tenancyId.toString()}` }));
		});

		it("refuses (409) a housemate's notice for a different date", async () => {
			const { service, tenancyModel } = noticeSetup({ noticeEndDate: inDays(40), noticeFrom: [alice], noticeGivenBy: alice });
			await expect(service.giveNotice(tenancyId.toString(), inDays(50), student(bob))).rejects.toThrow(ConflictException);
			expect(tenancyModel.findOneAndUpdate).not.toHaveBeenCalled();
		});

		it("lets the first housemate restart once their date has lapsed: the new date replaces it", async () => {
			const end = inDays(40);
			const { service, tenancyModel } = noticeSetup({ noticeEndDate: inDays(10), noticeFrom: [alice], noticeGivenBy: alice });
			tenancyModel.findOneAndUpdate.mockReturnValueOnce(lean({ noticeEndDate: end, noticeFrom: [alice], tenants: [alice, bob] }));
			await service.giveNotice(tenancyId.toString(), end, student(alice));
			expect(tenancyModel.findOneAndUpdate.mock.calls[0][1]).toEqual({ $set: { noticeEndDate: end, noticeFrom: [alice], noticeGivenBy: alice } });
		});

		it("still refuses (409) the first housemate a second notice while their date is live", async () => {
			const { service } = noticeSetup({ noticeEndDate: inDays(40), noticeFrom: [alice], noticeGivenBy: alice });
			await expect(service.giveNotice(tenancyId.toString(), inDays(40), student(alice))).rejects.toThrow("You have already given notice");
		});

		it("is for tenants only: the route is student-only and the landlord gets a 403", async () => {
			expect(Reflect.getMetadata(ROLE_KEY, TenanciesController.prototype.notice)).toEqual([Role.STUDENT]);
			const { service } = noticeSetup();
			await expect(service.giveNotice(tenancyId.toString(), inDays(30), landlord)).rejects.toThrow(ForbiddenException);
		});

		it("refuses (409) a Scottish notice before move-in, and any notice ending on or before the start date", async () => {
			const scot = noticeSetup({ startDate: inDays(60) });
			await expect(scot.service.giveNotice(tenancyId.toString(), inDays(90), student(alice))).rejects.toThrow("In Scotland you can only give notice once your tenancy has started.");
			const wales = noticeSetup({ startDate: inDays(60) });
			wales.listingModel.findById.mockReturnValue(lean({ ...listing, nation: "WALES" }));
			await expect(wales.service.giveNotice(tenancyId.toString(), inDays(30), student(alice))).rejects.toThrow(ConflictException);
			await expect(wales.service.giveNotice(tenancyId.toString(), inDays(60), student(alice))).rejects.toThrow("The end date must be after the tenancy start date.");
			expect(scot.tenancyModel.findOneAndUpdate).not.toHaveBeenCalled();
			expect(wales.tenancyModel.findOneAndUpdate).not.toHaveBeenCalled();
		});

		it("in England needs two months and a rent day", () => {
			const start = new Date("2026-01-10T00:00:00Z");
			expect(earliestNoticeEnd("ENGLAND" as any, start, new Date("2026-03-01T00:00:00Z")).toISOString()).toBe("2026-05-10T00:00:00.000Z");
			expect(earliestNoticeEnd("ENGLAND" as any, start, new Date("2026-03-15T00:00:00Z")).toISOString()).toBe("2026-06-10T00:00:00.000Z");
			expect(earliestNoticeEnd("WALES" as any, start, new Date("2026-03-01T00:00:00Z")).toISOString()).toBe("2026-03-29T00:00:00.000Z");
		});

		describe("landlord's proposed end date", () => {
			const end = inDays(10);

			it("only records the proposal and asks each tenant: nothing ends and no rent changes", async () => {
				const { service, tenancyModel, paymentModel, notifications } = noticeSetup();
				await service.proposeEnd(tenancyId.toString(), end, landlord);
				expect(tenancyModel.updateOne).toHaveBeenCalledWith(
					{ _id: tenancyId, status: TenancyStatus.ACTIVE, endAgreedAt: null },
					{ $set: { endProposedDate: end, endProposedAt: expect.any(Date), endAcceptedBy: [] } }
				);
				expect(tenancyModel.updateOne).toHaveBeenCalledTimes(1);
				expect(paymentModel.deleteMany).not.toHaveBeenCalled();
				const asked = notifications.notifyMany.mock.calls[0][0];
				expect(asked.map((n: any) => n.user)).toEqual([alice, bob]);
				expect(asked[0].title).toMatch(/^Your landlord proposes to end your tenancy on /);
			});

			it("in Scotland refuses (409) to propose or accept an end before the tenants move in", async () => {
				const message = "A Scottish tenancy can only be ended by agreement after the tenants move in.";
				const propose = noticeSetup({ startDate: inDays(30) });
				await expect(propose.service.proposeEnd(tenancyId.toString(), inDays(200), landlord)).rejects.toThrow(message);
				expect(propose.tenancyModel.updateOne).not.toHaveBeenCalled();
				const accept = noticeSetup({ startDate: inDays(30), endProposedDate: inDays(200), endAcceptedBy: [] });
				await expect(accept.service.giveNotice(tenancyId.toString(), inDays(200), student(alice))).rejects.toThrow(message);
				expect(accept.tenancyModel.findOneAndUpdate).not.toHaveBeenCalled();
			});

			it("waits for every tenant, then ends the tenancy on that date, stops rent and records who agreed", async () => {
				const first = noticeSetup({ endProposedDate: end, endAcceptedBy: [] });
				first.tenancyModel.findOneAndUpdate.mockReturnValueOnce(lean({ ...first.tenancy, endAcceptedBy: [{ tenant: alice, at: new Date() }] }));
				await first.service.giveNotice(tenancyId.toString(), end, student(alice));
				expect(first.tenancyModel.findOneAndUpdate.mock.calls[0][1]).toEqual({ $push: { endAcceptedBy: { tenant: alice, at: expect.any(Date) } } });
				expect(first.tenancyModel.updateOne).not.toHaveBeenCalled();

				const accepted = [{ tenant: alice, at: new Date() }];
				const second = noticeSetup({ endProposedDate: end, endAcceptedBy: accepted });
				second.tenancyModel.findOneAndUpdate.mockReturnValueOnce(lean({ ...second.tenancy, endAcceptedBy: [...accepted, { tenant: bob, at: new Date() }] }));
				await second.service.giveNotice(tenancyId.toString(), end, student(bob));
				expect(second.tenancyModel.updateOne).toHaveBeenCalledWith(
					{ _id: tenancyId, status: TenancyStatus.ACTIVE, endAgreedAt: null, endProposedDate: end, $or: [{ endDate: null }, { endDate: { $gte: end } }] },
					{ $set: { endDate: end, endAgreedAt: expect.any(Date), noticeGivenAt: expect.any(Date) } }
				);
				expect(second.paymentModel.deleteMany).toHaveBeenCalledWith(expect.objectContaining({ tenancy: tenancyId, dueDate: { $gte: end } }));
				expect(second.notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ user: landlordId, dedupeKey: `tenancy-agreed-end:${tenancyId.toString()}` }));
			});

			it("refuses (409) the last acceptance when the proposal changed or a notice set an earlier end meanwhile, changing no rent", async () => {
				const { service, tenancy, tenancyModel, paymentModel } = noticeSetup({ endProposedDate: end, endAcceptedBy: [{ tenant: alice, at: new Date() }] });
				tenancyModel.findOneAndUpdate.mockReturnValueOnce(lean({ ...tenancy, endAcceptedBy: [{ tenant: alice, at: new Date() }, { tenant: bob, at: new Date() }] }));
				tenancyModel.updateOne.mockResolvedValueOnce({ modifiedCount: 0 });
				await expect(service.giveNotice(tenancyId.toString(), end, student(bob))).rejects.toThrow("The end proposal changed");
				expect(tenancyModel.updateOne.mock.calls[0][0].$or).toEqual([{ endDate: null }, { endDate: { $gte: end } }]);
				expect(paymentModel.deleteMany).not.toHaveBeenCalled();
			});

			it("is dropped when the tenants' own notice takes effect", async () => {
				const notice = inDays(30);
				const ctx = noticeSetup({ endProposedDate: end, endAcceptedBy: [], noticeEndDate: notice, noticeFrom: [alice], noticeGivenBy: alice });
				ctx.tenancyModel.findOneAndUpdate
					.mockReturnValueOnce(lean({ ...ctx.tenancy, noticeFrom: [alice, bob] }))
					.mockReturnValueOnce(lean({ ...ctx.tenancy, noticeFrom: [alice, bob], endDate: notice, noticeGivenAt: new Date() }));
				await ctx.service.giveNotice(tenancyId.toString(), notice, student(bob));
				expect(ctx.tenancyModel.findOneAndUpdate.mock.calls[1][0]).toMatchObject({ endAgreedAt: null });
				expect(ctx.tenancyModel.findOneAndUpdate.mock.calls[1][1].$set).toMatchObject({ endProposedDate: null, endProposedAt: null, endAcceptedBy: [] });
			});

			it("waives the notice period only for the proposed date", async () => {
				const { service, tenancyModel } = noticeSetup({ endProposedDate: end, endAcceptedBy: [] });
				await expect(service.giveNotice(tenancyId.toString(), inDays(11), student(alice))).rejects.toThrow(BadRequestException);
				expect(tenancyModel.findOneAndUpdate).not.toHaveBeenCalled();
				tenancyModel.findOneAndUpdate.mockReturnValueOnce(lean({ tenants: [alice, bob], endAcceptedBy: [{ tenant: alice, at: new Date() }] }));
				await service.giveNotice(tenancyId.toString(), end, student(alice));
				expect(tenancyModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
			});

			it("is cleared when a tenant declines, and the landlord is told", async () => {
				const { service, tenancyModel, notifications } = noticeSetup({ endProposedDate: end, endAcceptedBy: [{ tenant: alice, at: new Date() }] });
				await service.dropEndProposal(tenancyId.toString(), student(bob));
				expect(tenancyModel.updateOne).toHaveBeenCalledWith(
					{ _id: tenancyId, endAgreedAt: null, endProposedDate: end },
					{ $set: { endProposedDate: null, endProposedAt: null, endAcceptedBy: [] } }
				);
				expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ user: landlordId }));
				expect(notifications.notifyMany).not.toHaveBeenCalled();
			});

			it("can be withdrawn by the landlord, who alone holds that route", async () => {
				expect(Reflect.getMetadata(ROLE_KEY, TenanciesController.prototype.withdrawEnd)).toEqual([Role.LANDLORD_AGENCY]);
				expect(Reflect.getMetadata(ROLE_KEY, TenanciesController.prototype.declineEnd)).toEqual([Role.STUDENT]);
				const { service, tenancyModel, notifications } = noticeSetup({ endProposedDate: end, endAcceptedBy: [] });
				await service.dropEndProposal(tenancyId.toString(), landlord);
				expect(tenancyModel.updateOne.mock.calls[0][1]).toEqual({ $set: { endProposedDate: null, endProposedAt: null, endAcceptedBy: [] } });
				expect(notifications.notifyMany.mock.calls[0][0].map((n: any) => n.user)).toEqual([alice, bob]);

				const agreed = noticeSetup({ endProposedDate: end, endAgreedAt: new Date() });
				await expect(agreed.service.dropEndProposal(tenancyId.toString(), landlord)).rejects.toThrow(ConflictException);
			});
		});
	});

	it("refuses an application on someone else's listing (403)", async () => {
		const { service, applicationModel, listingModel } = setup();
		const otherListing = new Types.ObjectId();
		applicationModel.findById.mockReturnValue(
			lean({ _id: new Types.ObjectId(), listing: otherListing, applicants: [], stage: ApplicationStage.ACCEPTED })
		);
		listingModel.findById
			.mockReturnValueOnce(lean(listing))
			.mockReturnValueOnce(lean({ _id: otherListing, landlord: new Types.ObjectId() }));

		await expect(
			service.create({ ...base, application: new Types.ObjectId().toString() }, landlord)
		).rejects.toBeInstanceOf(ForbiddenException);
	});

	it("refuses an application that is not ACCEPTED (400)", async () => {
		const { service, applicationModel, tenancyModel } = setup();
		applicationModel.findById.mockReturnValue(
			lean({ _id: new Types.ObjectId(), listing: listingId, applicants: [new Types.ObjectId()], stage: ApplicationStage.OFFERED })
		);

		await expect(
			service.create({ ...base, application: new Types.ObjectId().toString() }, landlord)
		).rejects.toBeInstanceOf(BadRequestException);
		expect(tenancyModel.create).not.toHaveBeenCalled();
	});

	it("takes tenants from the application's applicants, never from the body", async () => {
		const { service, applicationModel, rentSchedule, created } = setup();
		const applicant = new Types.ObjectId();
		applicationModel.findById.mockReturnValue(
			lean({ _id: new Types.ObjectId(), listing: listingId, applicants: [applicant], stage: ApplicationStage.ACCEPTED })
		);

		await service.create(
			{ ...base, application: new Types.ObjectId().toString(), tenants: [new Types.ObjectId().toString()] },
			landlord
		);
		expect(created[0].tenants).toEqual([applicant]);
		expect(created[0].status).toBe(TenancyStatus.ACTIVE);
		expect(rentSchedule.ensureDefaultPlans).toHaveBeenCalledTimes(1);
	});

	it("a hand-made tenancy only invites, and schedules no rent", async () => {
		const { service, rentSchedule, notifications, created } = setup();
		const a = new Types.ObjectId().toString();
		const b = new Types.ObjectId().toString();

		await service.create({ ...base, tenants: [a, b] }, landlord);
		expect(created[0].status).toBe(TenancyStatus.PENDING_ACCEPTANCE);
		expect(created[0].tenants).toEqual([]);
		expect((created[0].pendingTenants as Types.ObjectId[]).map(String)).toEqual([a, b]);
		expect(rentSchedule.ensureDefaultPlans).not.toHaveBeenCalled();
		expect(notifications.notifyMany).toHaveBeenCalledTimes(1);
	});

	it("a pending hand-made tenancy with a deposit asks for the receipt date", async () => {
		const { service, created } = setup();
		await service.create({ ...base, tenants: [new Types.ObjectId().toString()], depositAmount: 50000 }, landlord);
		const items = service.complianceFor(created[0] as any, undefined);
		expect(created[0].status).toBe(TenancyStatus.PENDING_ACCEPTANCE);
		expect(items.map(item => item.kind)).toEqual(["DEPOSIT_NOT_YET_RECEIVED"]);
		expect(service.complianceFor({ ...(created[0] as any), status: TenancyStatus.ENDED }, undefined)).toEqual([]);
	});

	it("schedules rent only when the last invited student accepts", async () => {
		const { service, tenancyModel, rentSchedule, notifications } = setup();
		const a = new Types.ObjectId();
		const b = new Types.ObjectId();
		const tenancyId = new Types.ObjectId();
		const pending = {
			_id: tenancyId,
			listing: listingId,
			landlord: landlordId,
			tenants: [],
			pendingTenants: [a, b],
			status: TenancyStatus.PENDING_ACCEPTANCE,
			monthlyRent: 69500,
			depositAmount: 0
		};
		tenancyModel.findById.mockReturnValue(lean(pending));

		// First student: someone is still pending, nothing activates.
		await service.accept(tenancyId.toString(), { _id: a, role: Role.STUDENT } as any);
		expect(tenancyModel.updateOne).toHaveBeenCalledWith(
			{ _id: tenancyId, status: TenancyStatus.PENDING_ACCEPTANCE, cancelledAt: null, pendingTenants: a },
			{ $pull: { pendingTenants: a }, $addToSet: { tenants: a } }
		);
		expect(rentSchedule.ensureDefaultPlans).not.toHaveBeenCalled();
		expect(notifications.notify).not.toHaveBeenCalled();

		// Last student: the guarded update flips the tenancy to ACTIVE.
		tenancyModel.findById.mockReturnValue(lean({ ...pending, tenants: [a], pendingTenants: [b] }));
		tenancyModel.findOneAndUpdate.mockReturnValue(
			lean({ ...pending, tenants: [a, b], pendingTenants: [], status: TenancyStatus.ACTIVE })
		);
		await service.accept(tenancyId.toString(), { _id: b, role: Role.STUDENT } as any);
		expect(tenancyModel.findOneAndUpdate).toHaveBeenLastCalledWith(
			{ _id: tenancyId, status: TenancyStatus.PENDING_ACCEPTANCE, pendingTenants: { $size: 0 } },
			{ $set: { status: TenancyStatus.ACTIVE } },
			{ new: true }
		);
		expect(rentSchedule.ensureDefaultPlans).toHaveBeenCalledTimes(1);
		expect(rentSchedule.ensureDefaultPlans.mock.calls[0][0].tenants).toEqual([a, b]);
		// The landlord learns the contract can now be sent.
		expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
			user: landlordId, link: `/contracts?tenancy=${tenancyId.toString()}`, dedupeKey: `tenancy-active:${tenancyId.toString()}`
		}));
	});

	it("starts an accepted application's tenancy on the listing's available date, not today", async () => {
		const { service, tenancyModel, listingModel, created } = setup();
		(tenancyModel as any).findOne = jest.fn().mockReturnValue(lean(null));
		const availableFrom = new Date(Date.now() + 24 * 24 * 60 * 60 * 1000);
		listingModel.findById.mockReturnValue(lean({ ...listing, monthlyRent: 1200, availableFrom }));

		await service.createFromApplication({
			_id: new Types.ObjectId(), listing: listingId, landlord: landlordId, applicants: [new Types.ObjectId()]
		});

		expect(created[0].startDate).toEqual(availableFrom);
	});

	it("makes a Scottish listing's tenancy rolling: availableUntil is never its end date", async () => {
		const { service, tenancyModel, listingModel, created } = setup();
		(tenancyModel as any).findOne = jest.fn().mockReturnValue(lean(null));
		listingModel.findById.mockReturnValue(lean({ ...listing, nation: "SCOTLAND", monthlyRent: 1200, availableUntil: new Date(Date.now() + 200 * 86_400_000) }));
		await service.createFromApplication({ _id: new Types.ObjectId(), listing: listingId, landlord: landlordId, applicants: [new Types.ObjectId()] });
		expect(created[0]).toMatchObject({ periodic: true, endDate: null });
	});

	it("keeps a Northern Ireland listing's availableUntil as a fixed-term end date", async () => {
		const { service, tenancyModel, listingModel, created } = setup();
		(tenancyModel as any).findOne = jest.fn().mockReturnValue(lean(null));
		const availableUntil = new Date(Date.now() + 200 * 86_400_000);
		listingModel.findById.mockReturnValue(lean({ ...listing, nation: "NORTHERN_IRELAND", monthlyRent: 1200, availableUntil }));
		await service.createFromApplication({ _id: new Types.ObjectId(), listing: listingId, landlord: landlordId, applicants: [new Types.ObjectId()] });
		expect(created[0]).toMatchObject({ periodic: false, endDate: availableUntil });
	});

	it("splits rent and a deposit at the cap without any share going over (no false 'above the cap' notice)", async () => {
		const cases = [
			// Scotland: £1000 rent, £2000 deposit (two months), 3 tenants.
			{ nation: "SCOTLAND", monthlyRent: 1000, securityDeposit: 2000, people: 3, rent: 33333, deposit: 66666 },
			// England: £1200 rent, 2 tenants, deposit at the five-week cap (£1384.61).
			{ nation: "ENGLAND", monthlyRent: 1200, securityDeposit: 1384.61, people: 2, rent: 60000, deposit: 69230 },
			// England: £500 rent, 7 tenants, deposit at the cap (£576.92): 8241p would be 1p over the cap on 7142p, so 8240p.
			{ nation: "ENGLAND", monthlyRent: 500, securityDeposit: 576.92, people: 7, rent: 7142, deposit: 8240 },
			// England, £4800 a month (£57,600 a year), 6 tenants: six weeks (£6646.15) is the cap.
			{ nation: "ENGLAND", monthlyRent: 4800, securityDeposit: 6646.15, people: 6, rent: 80000, deposit: 110769 },
			// Wales: no deposit cap, so three months' rent stays as it is.
			{ nation: "WALES", monthlyRent: 1000, securityDeposit: 3000, people: 2, rent: 50000, deposit: 150000 },
			// Never more than the listing in total: 7 × £142.85 = £999.95, not £1000.02.
			{ nation: "ENGLAND", monthlyRent: 1000, securityDeposit: 0, people: 7, rent: 14285, deposit: 0 }
		];
		for (const { people, rent, deposit, ...home } of cases) {
			const { service, tenancyModel, listingModel, notifications, created } = setup();
			(tenancyModel as any).findOne = jest.fn().mockReturnValue(lean(null));
			listingModel.findById.mockReturnValue(lean({ ...listing, ...home }));
			const applicants = Array.from({ length: people }, () => new Types.ObjectId());
			await service.createFromApplication({ _id: new Types.ObjectId(), listing: listingId, landlord: landlordId, applicants });
			expect(created[0]).toMatchObject({ monthlyRent: rent, depositAmount: deposit });
			// afterCreate's only notify() is the landlord's "deposit above the cap" warning.
			expect(notifications.notify).not.toHaveBeenCalled();
		}
	});

	it("keeps the share of a listing deposit already above the cap, so the landlord is still warned", async () => {
		const { service, tenancyModel, listingModel, notifications, created } = setup();
		(tenancyModel as any).findOne = jest.fn().mockReturnValue(lean(null));
		listingModel.findById.mockReturnValue(lean({ ...listing, nation: "SCOTLAND", monthlyRent: 1000, securityDeposit: 2100 }));
		const applicants = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()];
		await service.createFromApplication({ _id: new Types.ObjectId(), listing: listingId, landlord: landlordId, applicants });
		expect(created[0]).toMatchObject({ monthlyRent: 33333, depositAmount: 70000 });
		expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ user: landlordId, title: expect.stringContaining("above the two-month cap") }), "complianceDue");
	});

	it("records deposit protection on an old row 1p over the cap, but refuses a new amount over it (400)", async () => {
		const { service, tenancyModel, listingModel } = setup();
		const deposit = { depositScheme: "SAFEDEPOSITS_SCOTLAND", depositReference: "S-1" } as any;
		// Created before shares were rounded down: 66667p against a 66666p cap on 33333p rent.
		jest.spyOn(service, "findForLandlord").mockResolvedValue({ _id: new Types.ObjectId(), listing: listingId, monthlyRent: 33333, depositAmount: 66667 } as any);
		listingModel.findById.mockReturnValue(lean({ ...listing, nation: "SCOTLAND" }));
		await service.updateDeposit("t", deposit, landlord);
		expect(tenancyModel.updateOne).toHaveBeenCalledTimes(1);
		// The same 66667p typed as a new amount (the row held 60000p) is over the cap.
		jest.spyOn(service, "findForLandlord").mockResolvedValue({ _id: new Types.ObjectId(), listing: listingId, monthlyRent: 33333, depositAmount: 60000 } as any);
		await expect(service.updateDeposit("t", { ...deposit, depositAmount: 66667 }, landlord)).rejects.toThrow(BadRequestException);
		expect(tenancyModel.updateOne).toHaveBeenCalledTimes(1);
	});

	it("refuses (409) an application tenancy once the listing's availability has ended, writing nothing", async () => {
		const { service, tenancyModel, listingModel, rentSchedule } = setup();
		(tenancyModel as any).findOne = jest.fn().mockReturnValue(lean(null));
		listingModel.findById.mockReturnValue(lean({ ...listing, availableFrom: new Date("2026-01-01"), availableUntil: new Date(Date.now() - 60_000) }));
		const application = { _id: new Types.ObjectId(), listing: listingId, landlord: landlordId, applicants: [new Types.ObjectId()] };

		await expect(service.createFromApplication(application)).rejects.toThrow(ConflictException);
		// The accept/offer pre-check goes through the same period, before the application is flipped.
		await expect(service.assertNoCurrentTenancy(application.applicants, listingId)).rejects.toThrow("availability has ended");
		expect(tenancyModel.create).not.toHaveBeenCalled();
		expect(rentSchedule.ensureDefaultPlans).not.toHaveBeenCalled();
	});

	it("returns the application's tenancy a concurrent accept created after the lookup, instead of a 409", async () => {
		const { service, tenancyModel } = setup();
		const application = { _id: new Types.ObjectId(), listing: listingId, landlord: landlordId, applicants: [new Types.ObjectId()] };
		const winner = { _id: new Types.ObjectId(), application: application._id, status: TenancyStatus.ACTIVE };
		// Lookup sees nothing; the other request then creates it, so the overlap check clashes with it.
		(tenancyModel as any).findOne = jest.fn().mockReturnValueOnce(lean(null)).mockReturnValue(lean(winner));
		tenancyModel.find.mockReturnValue({ populate: () => lean([{ ...winner, startDate: new Date(), endDate: null }]) });

		await expect(service.createFromApplication(application)).resolves.toBe(winner);
		expect(tenancyModel.create).not.toHaveBeenCalled();
	});

	it("refuses a student who was not invited", async () => {
		const { service, tenancyModel } = setup();
		tenancyModel.findById.mockReturnValue(
			lean({ _id: new Types.ObjectId(), tenants: [], pendingTenants: [new Types.ObjectId()], status: TenancyStatus.PENDING_ACCEPTANCE })
		);
		await expect(
			service.accept(new Types.ObjectId().toString(), { _id: new Types.ObjectId(), role: Role.STUDENT } as any)
		).rejects.toBeInstanceOf(ForbiddenException);
	});

	describe("calling off a tenancy still waiting for its tenants", () => {
		const a = new Types.ObjectId();
		const b = new Types.ObjectId();
		const tenancyId = new Types.ObjectId();
		const pending = { _id: tenancyId, listing: listingId, landlord: landlordId, tenants: [a], pendingTenants: [b], status: TenancyStatus.PENDING_ACCEPTANCE };
		const offFilter = (extra = {}) => [
			{ _id: tenancyId, status: TenancyStatus.PENDING_ACCEPTANCE, ...extra },
			{ $set: { status: TenancyStatus.ENDED, cancelledAt: expect.any(Date) } },
			{ new: true }
		];

		it("lets the landlord (and a TENANCIES team member) cancel it, telling tenants and invitees", async () => {
			expect(Reflect.getMetadata(ROLE_KEY, TenanciesController.prototype.cancel)).toEqual([Role.LANDLORD_AGENCY]);
			expect(Reflect.getMetadata(TEAM_SCOPES_KEY, TenanciesController.prototype.cancel)).toEqual([TeamScope.TENANCIES]);
			const { service, tenancyModel, notifications, rentSchedule } = setup();
			tenancyModel.findById.mockReturnValue(lean(pending));
			tenancyModel.findOneAndUpdate.mockReturnValue(lean({ ...pending, status: TenancyStatus.ENDED, cancelledAt: new Date() }));
			await service.cancel(tenancyId.toString(), landlord);
			expect(tenancyModel.findOneAndUpdate).toHaveBeenCalledWith(...offFilter());
			expect(notifications.notifyMany.mock.calls[0][0].map((n: any) => n.user)).toEqual([a, b]);
			expect(notifications.notifyMany.mock.calls[0][0][0].link).toBe("/student/home");
			expect(rentSchedule.ensureDefaultPlans).not.toHaveBeenCalled();
		});

		it("refuses (409) to cancel once it is active, and (403) another landlord", async () => {
			const { service, tenancyModel, notifications } = setup();
			tenancyModel.findById.mockReturnValue(lean({ ...pending, status: TenancyStatus.ACTIVE }));
			await expect(service.cancel(tenancyId.toString(), landlord)).rejects.toThrow(ConflictException);
			await expect(service.cancel(tenancyId.toString(), { _id: new Types.ObjectId(), role: Role.LANDLORD_AGENCY } as any)).rejects.toThrow(ForbiddenException);
			expect(notifications.notifyMany).not.toHaveBeenCalled();
		});

		it("lets an invitee decline: the invitation is called off and the landlord and housemates are told", async () => {
			expect(Reflect.getMetadata(ROLE_KEY, TenanciesController.prototype.decline)).toEqual([Role.STUDENT]);
			const { service, tenancyModel, notifications } = setup();
			tenancyModel.findById.mockReturnValue(lean(pending));
			tenancyModel.findOneAndUpdate.mockReturnValue(lean({ ...pending, status: TenancyStatus.ENDED, cancelledAt: new Date() }));
			await service.decline(tenancyId.toString(), { _id: b, role: Role.STUDENT } as any);
			expect(tenancyModel.findOneAndUpdate).toHaveBeenCalledWith(...offFilter({ pendingTenants: b }));
			expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ user: landlordId, title: expect.stringContaining("Alice Martin declined") }));
			expect(notifications.notifyMany.mock.calls[0][0].map((n: any) => n.user)).toEqual([a]);
		});

		it("refuses a decline from someone not invited (403) or once it is no longer pending (409)", async () => {
			const { service, tenancyModel, notifications } = setup();
			tenancyModel.findById.mockReturnValue(lean(pending));
			await expect(service.decline(tenancyId.toString(), { _id: a, role: Role.STUDENT } as any)).rejects.toThrow(ForbiddenException);
			// findOneAndUpdate answers null: accepted, or already cancelled, in the meantime.
			await expect(service.decline(tenancyId.toString(), { _id: b, role: Role.STUDENT } as any)).rejects.toThrow(ConflictException);
			expect(notifications.notify).not.toHaveBeenCalled();
		});

		it("refuses (409) to accept an invitation already called off, or cancelled while accepting", async () => {
			const { service, tenancyModel, notifications } = setup();
			tenancyModel.findById.mockReturnValue(lean({ ...pending, status: TenancyStatus.ENDED, cancelledAt: new Date() }));
			await expect(service.accept(tenancyId.toString(), { _id: b, role: Role.STUDENT } as any)).rejects.toThrow("This tenancy was cancelled.");
			expect(tenancyModel.updateOne).not.toHaveBeenCalled();
			// The read still saw it pending, but a cancel landed before the write.
			tenancyModel.findById.mockReturnValue(lean(pending));
			tenancyModel.updateOne.mockResolvedValueOnce({ modifiedCount: 0 });
			await expect(service.accept(tenancyId.toString(), { _id: b, role: Role.STUDENT } as any)).rejects.toThrow(ConflictException);
			expect(tenancyModel.findOneAndUpdate).not.toHaveBeenCalled();
			expect(notifications.notify).not.toHaveBeenCalled();
		});

		it("calls off a deleted account's pending tenancies with cancelledAt and tells everyone else", async () => {
			const { service, tenancyModel, notifications } = setup();
			tenancyModel.find.mockReturnValue({ select: () => lean([{ _id: tenancyId }]) });
			tenancyModel.findOneAndUpdate.mockReturnValue(lean({ ...pending, status: TenancyStatus.ENDED, cancelledAt: new Date() }));
			// An invited student (b) closes their account: the landlord and a are told, b is not.
			await service.callOffForDeletedAccount(b);
			expect(tenancyModel.find.mock.calls[0][0]).toEqual({ status: TenancyStatus.PENDING_ACCEPTANCE, $or: [{ tenants: b }, { pendingTenants: b }, { landlord: b }] });
			expect(tenancyModel.findOneAndUpdate).toHaveBeenCalledWith(...offFilter());
			expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ user: landlordId, dedupeKey: `tenancy-cancelled:${tenancyId.toString()}` }));
			expect(notifications.notifyMany.mock.calls[0][0].map((n: any) => n.user)).toEqual([a]);
			// The landlord closes theirs: only the students are told.
			notifications.notify.mockClear();
			notifications.notifyMany.mockClear();
			await service.callOffForDeletedAccount(landlordId);
			expect(notifications.notify).not.toHaveBeenCalled();
			expect(notifications.notifyMany.mock.calls[0][0].map((n: any) => n.user)).toEqual([a, b]);
		});

		it("frees the housemates: a cancelled (ENDED) tenancy no longer counts as current", async () => {
			const { service, tenancyModel } = setup();
			await service.assertNoCurrentTenancy([a], { startDate: new Date(), endDate: null });
			expect(tenancyModel.find.mock.calls[0][0].status).toEqual({ $in: [TenancyStatus.ACTIVE, TenancyStatus.PENDING_ACCEPTANCE] });
		});
	});

	describe("one tenancy at a time (no overlapping dates)", () => {
		const student = new Types.ObjectId();
		const d = (iso: string) => new Date(iso);
		// Evaluates the helper's exists() filter against `others`, like Mongo would.
		const matches = (q: any, t: any) =>
			q.status.$in.includes(t.status)
			&& t.tenants.some((id: Types.ObjectId) => q.tenants.$in.some((x: Types.ObjectId) => x.equals(id)))
			&& (!q._id || !t._id.equals(q._id.$ne))
			&& (!q.startDate || t.startDate < q.startDate.$lt)
			&& (!q.$or || q.$or.some((c: any) => (c.endDate === null ? t.endDate == null : t.endDate != null && t.endDate > c.endDate.$gt)));
		function withExisting(status: TenancyStatus, startDate = d("2030-09-01"), endDate: Date | null = d("2031-06-30"), extra: Record<string, unknown> = {}) {
			const ctx = setup();
			const others = [{ _id: new Types.ObjectId(), tenants: [student], status, startDate, endDate, ...extra }];
			ctx.tenancyModel.find.mockImplementation((q: any) => ({ populate: () => lean(others.filter(t => matches(q, t))) }));
			(ctx.tenancyModel as any).findOne = jest.fn().mockReturnValue(lean(null));
			return ctx;
		}
		const fromApplication = () => ({ _id: new Types.ObjectId(), listing: listingId, landlord: landlordId, applicants: [student] });
		const manual = (startDate: string, endDate?: string) => ({ ...base, startDate, endDate, tenants: [student.toString()] });

		it("refuses a second tenancy whose dates overlap a current one (409)", async () => {
			for (const status of [TenancyStatus.ACTIVE, TenancyStatus.PENDING_ACCEPTANCE]) {
				const { service, tenancyModel, listingModel } = withExisting(status);
				await expect(service.create(manual("2031-01-01", "2031-12-31"), landlord)).rejects.toThrow(ConflictException);
				await expect(service.create(manual("2030-01-01"), landlord)).rejects.toThrow("already has a tenancy for these dates");
				listingModel.findById.mockReturnValue(lean({ ...listing, availableFrom: d("2031-01-01"), availableUntil: d("2031-12-31") }));
				await expect(service.createFromApplication(fromApplication())).rejects.toThrow("Seek allows one tenancy at a time.");
				tenancyModel.findById.mockReturnValue(
					lean({ _id: new Types.ObjectId(), tenants: [], pendingTenants: [student], status: TenancyStatus.PENDING_ACCEPTANCE, startDate: d("2031-03-01"), endDate: null })
				);
				await expect(service.accept(new Types.ObjectId().toString(), { _id: student, role: Role.STUDENT } as any)).rejects.toThrow(ConflictException);
				expect(tenancyModel.create).not.toHaveBeenCalled();
				expect(tenancyModel.updateOne).not.toHaveBeenCalled();
			}
			// No end date = open-ended: it still blocks a home starting within 28 days (too soon to give notice).
			const { service } = withExisting(TenancyStatus.ACTIVE, d("2020-09-01"), null);
			const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();
			await expect(service.create(manual(inDays(10), inDays(300)), landlord)).rejects.toThrow(ConflictException);
		});

		it("lets a student in an open-ended (Scottish) tenancy take next year's home starting 28+ days away", async () => {
			const { service, created } = withExisting(TenancyStatus.ACTIVE, d("2020-09-01"), null, { listing: { nation: "SCOTLAND" } });
			const start = new Date(Date.now() + 35 * 86_400_000);
			await service.assertNoCurrentTenancy([student], { startDate: start, endDate: null });
			await service.create(manual(start.toISOString()), landlord);
			expect(created).toHaveLength(1);
		});

		it("needs two months ending on a rent day before a home after an English open-ended tenancy (409 at 35 days)", async () => {
			const { service } = withExisting(TenancyStatus.ACTIVE, d("2020-09-01"), null, { listing: { nation: "ENGLAND" } });
			const inDays = (n: number) => new Date(londonCalendarDay().getTime() + n * 86_400_000);
			await expect(service.assertNoCurrentTenancy([student], { startDate: inDays(35), endDate: null })).rejects.toThrow("already has a tenancy for these dates");
			// From the earliest notice end, or a notice already given, it is fine.
			const free = earliestNoticeEnd("ENGLAND" as any, d("2020-09-01"), londonCalendarDay());
			await service.assertNoCurrentTenancy([student], { startDate: free, endDate: null });
			const noticed = withExisting(TenancyStatus.ACTIVE, d("2020-09-01"), null, { listing: { nation: "ENGLAND" }, noticeEndDate: inDays(30) });
			await noticed.service.assertNoCurrentTenancy([student], { startDate: inDays(35), endDate: null });
		});

		it("counts the 28 days from move-in for an open-ended Scottish or Welsh tenancy that has not started yet", async () => {
			const day = (n: number) => new Date(londonCalendarDay().getTime() + n * 86_400_000);
			const start = day(270); // accepted home starting in about 9 months
			for (const nation of ["SCOTLAND", "WALES"]) {
				const { service } = withExisting(TenancyStatus.ACTIVE, start, null, { listing: { nation } });
				// A second home starting the same day (or within 28 days of move-in) is a double booking.
				await expect(service.assertNoCurrentTenancy([student], { startDate: start, endDate: null })).rejects.toThrow("already has a tenancy for these dates");
				await expect(service.assertNoCurrentTenancy([student], { startDate: day(297), endDate: null })).rejects.toThrow(ConflictException);
				await service.assertNoCurrentTenancy([student], { startDate: day(298), endDate: null });
				// A notice already given still frees the student from its end.
				const noticed = withExisting(TenancyStatus.ACTIVE, start, null, { listing: { nation }, noticeEndDate: day(280) });
				await noticed.service.assertNoCurrentTenancy([student], { startDate: day(280), endDate: null });
			}
		});

		it("still matches an open-ended tenancy when the new home starts within 28 days", async () => {
			const { service } = withExisting(TenancyStatus.ACTIVE, d("2020-09-01"), null, { listing: { nation: "SCOTLAND" } });
			const start = new Date(Date.now() + 10 * 86_400_000);
			await expect(service.assertNoCurrentTenancy([student], { startDate: start, endDate: null })).rejects.toThrow("already has a tenancy for these dates");
		});

		it("allows next year's home starting on or after the current one ends", async () => {
			const { service, listingModel, created } = withExisting(TenancyStatus.ACTIVE);
			await service.create(manual("2031-06-30", "2032-06-30"), landlord);
			listingModel.findById.mockReturnValue(lean({ ...listing, availableFrom: d("2031-07-01"), availableUntil: d("2032-06-30") }));
			await service.createFromApplication(fromApplication());
			expect(created).toHaveLength(2);
		});

		it("lets an ENDED tenancy's dates be reused", async () => {
			const { service, created } = withExisting(TenancyStatus.ENDED);
			await service.create(manual("2031-01-01", "2031-12-31"), landlord);
			expect(created).toHaveLength(1);
		});
	});

	it("updateDeposit sets, clears or keeps the energy allowance", async () => {
		const { service, tenancyModel } = setup();
		jest.spyOn(service, "findForLandlord").mockResolvedValue({ _id: new Types.ObjectId(), listing: listingId, monthlyRent: 69500, depositAmount: 50000 } as any);
		const deposit = { depositScheme: "DPS", depositReference: "DPS-1" } as any;
		const lastSet = () => tenancyModel.updateOne.mock.calls.at(-1)![1].$set;

		await service.updateDeposit("t", { ...deposit, energyAllowance: 20000 }, landlord);
		expect(lastSet().energyAllowance).toBe(20000);
		await service.updateDeposit("t", { ...deposit, energyAllowance: null }, landlord);
		expect(lastSet()).toHaveProperty("energyAllowance", null);
		await service.updateDeposit("t", deposit, landlord);
		expect(lastSet()).not.toHaveProperty("energyAllowance");
	});

	it("updateDeposit never marks a deposit protected without the scheme's date", async () => {
		const { service, tenancyModel } = setup();
		jest.spyOn(service, "findForLandlord").mockResolvedValue({ _id: new Types.ObjectId(), listing: listingId, monthlyRent: 69500, depositAmount: 50000 } as any);
		const lastSet = () => tenancyModel.updateOne.mock.calls.at(-1)![1].$set;
		// Received, scheme and reference known, protection not confirmed yet: the 30-day deadline must keep running.
		await service.updateDeposit("t", { depositScheme: "DPS", depositReference: "DPS-1", depositReceivedAt: "2026-11-01T00:00:00Z" } as any, landlord);
		expect(lastSet()).not.toHaveProperty("depositProtectedAt");
		await service.updateDeposit("t", { depositScheme: "DPS", depositReference: "DPS-1", depositProtectedAt: "2026-11-10T00:00:00Z" } as any, landlord);
		expect(lastSet().depositProtectedAt).toEqual(new Date("2026-11-10T00:00:00Z"));
		// A future date would mark it protected and silence the 30-day alert.
		const future = new Date(Date.now() + 86_400_000).toISOString();
		await expect(service.updateDeposit("t", { depositScheme: "DPS", depositReference: "DPS-1", depositProtectedAt: future } as any, landlord)).rejects.toThrow("The deposit protection date can't be in the future.");
		expect(tenancyModel.updateOne).toHaveBeenCalledTimes(2);
	});

	it("refuses a deposit scheme from the other side of the Scottish border", async () => {
		const { service, tenancyModel, listingModel } = setup();
		jest.spyOn(service, "findForLandlord").mockResolvedValue({ _id: new Types.ObjectId(), listing: listingId, monthlyRent: 69500, depositAmount: 50000 } as any);
		listingModel.findById.mockReturnValue(lean({ ...listing, nation: "SCOTLAND" }));
		await expect(service.updateDeposit("t", { depositScheme: "DPS", depositReference: "DPS-1" } as any, landlord)).rejects.toThrow(/Scotland/);
		listingModel.findById.mockReturnValue(lean({ ...listing, nation: "ENGLAND" }));
		await expect(service.updateDeposit("t", { depositScheme: "SAFEDEPOSITS_SCOTLAND", depositReference: "S-1" } as any, landlord)).rejects.toThrow(/only covers homes in Scotland/);
		expect(tenancyModel.updateOne).not.toHaveBeenCalled();
	});

	it("allows six weeks' deposit on an English tenancy of £50,000+ a year, and any deposit in Wales", async () => {
		const tenants = (n: number) => Array.from({ length: n }, () => new Types.ObjectId().toString());
		const sixWeeks = { ...base, monthlyRent: 80000, depositAmount: 110769 };
		const { service, listingModel, created } = setup();
		listingModel.findById.mockReturnValue(lean({ ...listing, nation: "ENGLAND" }));
		// 2 × £800 = £19,200 a year: five weeks (£923.07 a share) is the cap.
		await expect(service.create({ ...sixWeeks, tenants: tenants(2) }, landlord)).rejects.toThrow("at most five weeks' rent (£923.07 per tenant)");
		// 6 × £800 = £57,600 a year: six weeks.
		await service.create({ ...sixWeeks, tenants: tenants(6) }, landlord);
		await expect(service.create({ ...sixWeeks, depositAmount: 110770, tenants: tenants(6) }, landlord)).rejects.toThrow("at most six weeks' rent");
		listingModel.findById.mockReturnValue(lean({ ...listing, nation: "WALES" }));
		await service.create({ ...base, depositAmount: 300000, tenants: tenants(1) }, landlord);
		expect(created.map(t => t.depositAmount)).toEqual([110769, 300000]);
	});

	it("keeps Northern Ireland homes on Northern Ireland's schemes, and only them", async () => {
		const { service, tenancyModel, listingModel } = setup();
		jest.spyOn(service, "findForLandlord").mockResolvedValue({ _id: new Types.ObjectId(), listing: listingId, monthlyRent: 69500, depositAmount: 50000 } as any);
		listingModel.findById.mockReturnValue(lean({ ...listing, nation: "NORTHERN_IRELAND" }));
		await expect(service.updateDeposit("t", { depositScheme: "TDS", depositReference: "T-1" } as any, landlord)).rejects.toThrow(/Northern Ireland must/);
		await expect(service.updateDeposit("t", { depositScheme: "LPS_SCOTLAND", depositReference: "L-1" } as any, landlord)).rejects.toThrow(/Northern Ireland must/);
		listingModel.findById.mockReturnValue(lean({ ...listing, nation: "WALES" }));
		await expect(service.updateDeposit("t", { depositScheme: "MYDEPOSITS_NORTHERN_IRELAND", depositReference: "M-1" } as any, landlord)).rejects.toThrow(/Scotland or Northern Ireland/);
		expect(tenancyModel.updateOne).not.toHaveBeenCalled();
		listingModel.findById.mockReturnValue(lean({ ...listing, nation: "NORTHERN_IRELAND" }));
		await service.updateDeposit("t", { depositScheme: "LPS_NORTHERN_IRELAND", depositReference: "L-1" } as any, landlord);
		expect(tenancyModel.updateOne.mock.calls[0][1].$set.depositScheme).toBe("LPS_NORTHERN_IRELAND");
	});

	it("refuses a new deposit amount once the Seek agreement is signed", async () => {
		const { service, tenancyModel, contractModel } = setup();
		jest.spyOn(service, "findForLandlord").mockResolvedValue({ _id: new Types.ObjectId(), listing: listingId, monthlyRent: 69500, depositAmount: 50000 } as any);
		const deposit = { depositScheme: "DPS", depositReference: "DPS-1" } as any;
		contractModel.exists.mockResolvedValue({ _id: new Types.ObjectId() });
		await expect(service.updateDeposit("t", { ...deposit, depositAmount: 60000 }, landlord)).rejects.toThrow(/already signed/);
		expect(tenancyModel.updateOne).not.toHaveBeenCalled();
		// scheme and reference are only known after signing, so an unchanged amount still goes through
		await service.updateDeposit("t", { ...deposit, depositAmount: 50000 }, landlord);
		expect(tenancyModel.updateOne).toHaveBeenCalled();
	});

	it("refuses a new deposit amount once one tenant has signed a SENT Seek agreement", async () => {
		const { service, tenancyModel, contractModel } = setup();
		jest.spyOn(service, "findForLandlord").mockResolvedValue({ _id: new Types.ObjectId(), listing: listingId, monthlyRent: 69500, depositAmount: 50000 } as any);
		// Only a SENT contract with one signature exists: it matches the signatures clause, not status SIGNED.
		contractModel.exists.mockImplementation(async (filter: any) =>
			filter.$or?.some((clause: any) => "signatures.0" in clause) ? { _id: new Types.ObjectId() } : null
		);
		await expect(
			service.updateDeposit("t", { depositScheme: "DPS", depositReference: "DPS-1", depositAmount: 60000 } as any, landlord)
		).rejects.toThrow(/already signed/);
		expect(tenancyModel.updateOne).not.toHaveBeenCalled();
	});

	it("sets or clears only the allowance for the owning landlord", async () => {
		const { service, tenancyModel } = setup();
		jest.spyOn(service, "findForLandlord").mockResolvedValue({ _id: new Types.ObjectId() } as any);
		jest.spyOn(service, "getDetail").mockResolvedValue({} as any);
		await service.updateEnergyAllowance("t", 15000, landlord);
		expect(tenancyModel.updateOne.mock.calls.at(-1)![1]).toEqual({ $set: { energyAllowance: 15000 } });
		await service.updateEnergyAllowance("t", null, landlord);
		expect(tenancyModel.updateOne.mock.calls.at(-1)![1]).toEqual({ $set: { energyAllowance: null } });
	});

	it("keeps bank-transfer instructions landlord-only and changes no deposit fields", async () => {
		const { service, tenancyModel } = setup();
		jest.spyOn(service, "findForLandlord").mockResolvedValue({ _id: new Types.ObjectId(), listing: listingId, monthlyRent: 69500, depositAmount: 50000 } as any);
		const handler = TenanciesController.prototype.bankTransferInstructions;
		expect(Reflect.getMetadata(ROLE_KEY, handler)).toEqual([Role.LANDLORD_AGENCY]);
		expect(Reflect.getMetadata(TEAM_SCOPES_KEY, handler)).toEqual([TeamScope.TENANCIES]);
		const context = {
			getHandler: () => handler,
			getClass: () => TenanciesController,
			switchToHttp: () => ({ getRequest: () => ({ user: { _id: new Types.ObjectId(), role: Role.STUDENT } }) })
		} as unknown as ExecutionContext;
		expect(new RoleGuard(new Reflector(), new AccessControlService()).canActivate(context)).toBe(false);
		await service.updateBankTransferInstructions("t", { bankTransferInstructions: "  Pay account 12345678 with your surname  " }, landlord);
		expect(tenancyModel.updateOne.mock.calls.at(-1)![1]).toEqual({
			$set: { bankTransferInstructions: "Pay account 12345678 with your surname" }
		});
	});

	it("validates and stores structured bank details, normalising the sort code", async () => {
		const ok = plainToInstance(UpdateBankTransferInstructionsDto, { bankTransfer: { accountName: " J Smith ", sortCode: "12-34-56", accountNumber: "1234 5678" } });
		expect(await validate(ok)).toEqual([]);
		expect(ok.bankTransfer).toEqual(expect.objectContaining({ accountName: "J Smith", sortCode: "123456", accountNumber: "12345678" }));
		for (const bad of [{ sortCode: "12345" }, { accountNumber: "1234567" }, { accountName: "" }]) {
			const dto = plainToInstance(UpdateBankTransferInstructionsDto, { bankTransfer: { accountName: "J Smith", sortCode: "123456", accountNumber: "12345678", ...bad } });
			expect((await validate(dto)).length).toBeGreaterThan(0);
		}
		const { service, tenancyModel } = setup();
		jest.spyOn(service, "findForLandlord").mockResolvedValue({ _id: new Types.ObjectId() } as any);
		await service.updateBankTransferInstructions("t", ok, landlord);
		expect(tenancyModel.updateOne.mock.calls.at(-1)![1]).toEqual({ $set: { bankTransfer: { accountName: "J Smith", sortCode: "123456", accountNumber: "12345678" } } });
		await service.updateBankTransferInstructions("t", { bankTransfer: null }, landlord);
		expect(tenancyModel.updateOne.mock.calls.at(-1)![1]).toEqual({ $set: { bankTransfer: null } });
	});

	describe("bank details changes", () => {
		const tenantA = new Types.ObjectId();
		const tenantB = new Types.ObjectId();
		const tenancyId = new Types.ObjectId();
		const current = { accountName: "J Smith", sortCode: "123456", accountNumber: "12345678" };
		function bankSetup() {
			const { service, tenancyModel, notifications } = setup();
			const mail = { sendPaymentReceiptEmail: jest.fn().mockResolvedValue(undefined) };
			(service as any).mail = mail;
			(service as any).userModel.findById = jest.fn().mockReturnValue(lean({ email: "owner@example.test", name: "Owner" }));
			jest.spyOn(service, "findForLandlord").mockResolvedValue({ _id: tenancyId, landlord: landlordId, tenants: [tenantA, tenantB], bankTransfer: current, bankTransferInstructions: "Use your surname" } as any);
			return { service, tenancyModel, notifications, mail };
		}

		it("refuses a team member acting for the owner (403) and writes nothing", async () => {
			const { service, tenancyModel } = bankSetup();
			const member = { ...landlord, actingMember: { _id: new Types.ObjectId(), scopes: [TeamScope.TENANCIES] } };
			const controller = new TenanciesController(service);
			for (const body of [{ bankTransfer: { ...current, accountNumber: "87654321" } }, { bankTransfer: null }, { bankTransferInstructions: "Pay 87654321" }]) {
				await expect(controller.bankTransferInstructions(tenancyId.toString(), body as any, member)).rejects.toThrow(
					new ForbiddenException("Only the account owner can change bank details.")
				);
			}
			expect(tenancyModel.updateOne).not.toHaveBeenCalled();
		});

		it("refuses a team member creating a tenancy with bank instructions, but not without", async () => {
			const { service } = bankSetup();
			const create = jest.spyOn(service, "create").mockResolvedValue({} as any);
			const member = { ...landlord, actingMember: { _id: new Types.ObjectId(), scopes: [TeamScope.TENANCIES] } };
			const controller = new TenanciesController(service);
			await expect(controller.create({ listing: "x", bankTransferInstructions: "Pay 87654321" } as any, member)).rejects.toThrow(
				new ForbiddenException("Only the account owner can change bank details.")
			);
			expect(create).not.toHaveBeenCalled();
			await controller.create({ listing: "x", bankTransferInstructions: "  " } as any, member);
			await controller.create({ listing: "x", bankTransferInstructions: "Pay 87654321" } as any, landlord);
			expect(create).toHaveBeenCalledTimes(2);
		});

		it("warns every tenant and emails the owner when the account changes or is removed", async () => {
			for (const bankTransfer of [{ ...current, accountNumber: "87654321" }, null]) {
				const { service, notifications, mail } = bankSetup();
				await service.updateBankTransferInstructions(tenancyId.toString(), { bankTransfer }, landlord);
				const sent = notifications.notifyMany.mock.calls[0][0];
				expect(sent.map((n: any) => n.user)).toEqual([tenantA, tenantB]);
				expect(sent[0]).toEqual(expect.objectContaining({
					title: "Your landlord's bank details changed",
					body: "Check the new details on your rent page before your next transfer. If you didn't expect this, contact your landlord before paying.",
					dedupeKey: expect.stringMatching(new RegExp(`^bank-changed:${tenancyId.toString()}:\\d+$`))
				}));
				expect(mail.sendPaymentReceiptEmail).toHaveBeenCalledWith("owner@example.test", "Owner", "Your bank details on Seek were changed", expect.any(String), expect.any(String));
			}
		});

		it("sends nothing when the account and the note are unchanged", async () => {
			const { service, notifications, mail } = bankSetup();
			await service.updateBankTransferInstructions(tenancyId.toString(), { bankTransfer: { ...current }, bankTransferInstructions: "  Use your surname " }, landlord);
			expect(notifications.notifyMany).not.toHaveBeenCalled();
			expect(mail.sendPaymentReceiptEmail).not.toHaveBeenCalled();
		});

		it("warns tenants once when the note changes, even alongside the account", async () => {
			for (const body of [{ bankTransferInstructions: "Pay 87654321 instead" }, { bankTransferInstructions: "" }, { bankTransferInstructions: "Pay 87654321", bankTransfer: null }]) {
				const { service, notifications, mail } = bankSetup();
				await service.updateBankTransferInstructions(tenancyId.toString(), body, landlord);
				expect(notifications.notifyMany).toHaveBeenCalledTimes(1);
				expect(notifications.notifyMany.mock.calls[0][0].map((n: any) => n.user)).toEqual([tenantA, tenantB]);
				expect(mail.sendPaymentReceiptEmail).toHaveBeenCalledTimes(1);
			}
		});
	});

	it("shows bank details to the landlord, accepted tenants and staff, never to a pending invitee", () => {
		const accepted = new Types.ObjectId();
		const invited = new Types.ObjectId();
		const tenancy = {
			landlord: { _id: landlordId, name: "L" },
			tenants: [{ _id: accepted, name: "A" }],
			pendingTenants: [{ _id: invited }],
			bankTransfer: { accountName: "L", sortCode: "123456", accountNumber: "12345678" },
			bankTransferInstructions: "Ref: surname"
		};
		const as = (id: Types.ObjectId, role: Role) => withoutBankDetailsFor(tenancy as any, { _id: id, role } as any) as any;
		expect(as(invited, Role.STUDENT).bankTransfer).toBeUndefined();
		expect(as(invited, Role.STUDENT).bankTransferInstructions).toBeUndefined();
		expect(as(invited, Role.STUDENT).tenants).toHaveLength(1);
		expect(as(accepted, Role.STUDENT).bankTransfer.accountNumber).toBe("12345678");
		expect(as(landlordId, Role.LANDLORD_AGENCY).bankTransferInstructions).toBe("Ref: surname");
		expect(as(new Types.ObjectId(), Role.SUPERUSER).bankTransfer).toBeDefined();
	});

	it("strips bank details from an invitee's /tenancies/mine and /tenancies/:id", async () => {
		const { service } = setup();
		(service.getDetail as jest.Mock).mockRestore();
		const invited = new Types.ObjectId();
		const tenancy = { _id: new Types.ObjectId(), landlord: landlordId, tenants: [new Types.ObjectId()], pendingTenants: [invited], bankTransfer: { accountName: "L", sortCode: "123456", accountNumber: "12345678" } };
		jest.spyOn(service as any, "findRaw").mockResolvedValue(tenancy);
		jest.spyOn(service as any, "populated").mockResolvedValue([tenancy]);
		const viewer = { _id: invited, role: Role.STUDENT } as any;
		expect(((await service.getDetail(tenancy._id.toString(), viewer)) as any).bankTransfer).toBeUndefined();
		expect(((await service.listMine(invited.toString()))[0] as any).bankTransfer).toBeUndefined();
		expect(((await service.listMine(tenancy.tenants[0].toString()))[0] as any).bankTransfer).toBeDefined();
	});

	it("strips bank details for a team member acting for the landlord, keeps them for the owner and tenants", async () => {
		const { service } = setup();
		(service.getDetail as jest.Mock).mockRestore();
		const tenant = new Types.ObjectId();
		const bank = { bankTransfer: { accountName: "L", sortCode: "123456", accountNumber: "12345678" }, bankTransferInstructions: "Ref: surname" };
		const tenancy = { _id: new Types.ObjectId(), landlord: landlordId, tenants: [tenant], pendingTenants: [], ...bank };
		jest.spyOn(service as any, "findRaw").mockResolvedValue(tenancy);
		jest.spyOn(service as any, "populated").mockResolvedValue([tenancy]);
		const owner = { _id: landlordId, role: Role.LANDLORD_AGENCY } as any;
		const member = { ...owner, actingMember: { _id: new Types.ObjectId(), scopes: [TeamScope.TENANCIES] } };
		const id = tenancy._id.toString();
		for (const seen of [await service.getDetail(id, member), (await service.listForLandlord(landlordId.toString(), member))[0]] as any[]) {
			expect(seen.bankTransfer).toBeUndefined();
			expect(seen.bankTransferInstructions).toBeUndefined();
		}
		for (const seen of [await service.getDetail(id, owner), (await service.listForLandlord(landlordId.toString(), owner))[0], await service.getDetail(id, { _id: tenant, role: Role.STUDENT } as any), (await service.listMine(tenant.toString()))[0]] as any[]) {
			expect(seen).toEqual(expect.objectContaining(bank));
		}
	});

	describe("early tenancy end refunds", () => {
		const tenancyId = new Types.ObjectId();
		const paid = (amount: number, dueDate: string, coversMonths = 1) => ({
			_id: new Types.ObjectId(), tenancy: tenancyId, amount, dueDate: new Date(dueDate), coversMonths,
			kind: "RENT", status: "PAID", provider: "simulated", providerRef: "sim_paid",
			refundedAt: null, refundedAmount: 0
		});
		// Every tenant accepted the landlord's date: the end runs as the last acceptance runs it.
		const agreeEnd = async (ctx: ReturnType<typeof setup>, end: Date): Promise<boolean> =>
			(ctx.service as any).applyEnd(await ctx.service.findForLandlord(tenancyId.toString(), landlord), end);
		// Rent defaults to an unprorated row's: amount over the months it covers.
		async function ending(payment: ReturnType<typeof paid>, endDate: string, monthlyRent = payment.amount / payment.coversMonths) {
			const ctx = setup();
			jest.spyOn(ctx.service, "findForLandlord").mockResolvedValue({
				_id: tenancyId, landlord: landlordId, startDate: new Date("2027-01-01"), status: TenancyStatus.ACTIVE, monthlyRent
			} as any);
			ctx.paymentModel.find.mockImplementation((filter: any) => lean(filter.status?.$nin ? [] : [payment]));
			ctx.paymentModel.findOneAndUpdate.mockImplementation((_filter: any, update: any) => lean({ ...payment, ...update.$set }));
			await agreeEnd(ctx, new Date(endDate));
			return ctx;
		}

		it("refunds the unused days when the tenancy ends mid-month, and keeps a future end ACTIVE for the hourly sweep to end", async () => {
			const payment = paid(62000, "2027-01-01");
			const { tenancyModel, paymentModel } = await ending(payment, "2027-01-16");
			expect(earlyEndRefundAmount(payment.amount, payment.dueDate, 1, new Date("2027-01-16"))).toBe(32000);
			expect(tenancyModel.updateOne).toHaveBeenCalledWith(
				{ _id: tenancyId, status: TenancyStatus.ACTIVE, endAgreedAt: null, endProposedDate: new Date("2027-01-16T00:00:00.000Z"), $or: [{ endDate: null }, { endDate: { $gte: new Date("2027-01-16T00:00:00.000Z") } }] },
				{ $set: { endDate: new Date("2027-01-16T00:00:00.000Z"), endAgreedAt: expect.any(Date), noticeGivenAt: expect.any(Date) } }
			);
			expect(paymentModel.deleteMany).toHaveBeenCalledWith(expect.objectContaining({ dueDate: { $gte: new Date("2027-01-16T00:00:00.000Z") } }));
			expect(paymentModel.updateOne).toHaveBeenLastCalledWith(
				{ _id: payment._id, refundedAt: null },
				expect.objectContaining({ $set: expect.objectContaining({ refundedAmount: 32000, refundDue: false }) })
			);
		});

		it("ends the tenancy at once when the agreed date is today", async () => {
			const ctx = setup();
			jest.spyOn(ctx.service, "findForLandlord").mockResolvedValue({
				_id: tenancyId, landlord: landlordId, startDate: new Date("2026-01-01"), status: TenancyStatus.ACTIVE
			} as any);
			await agreeEnd(ctx, londonCalendarDay());
			expect(ctx.tenancyModel.updateOne).toHaveBeenCalledWith(
				{ _id: tenancyId, status: TenancyStatus.ACTIVE, endAgreedAt: null, endProposedDate: londonCalendarDay(), $or: [{ endDate: null }, { endDate: { $gte: londonCalendarDay() } }] },
				{ $set: { endDate: londonCalendarDay(), endAgreedAt: expect.any(Date), status: TenancyStatus.ENDED } }
			);
		});

		it("refunds zero when the tenancy ends on the paid period boundary", async () => {
			const payment = paid(62000, "2027-01-01");
			const { paymentModel } = await ending(payment, "2027-02-01");
			expect(earlyEndRefundAmount(payment.amount, payment.dueDate, 1, new Date("2027-02-01"))).toBe(0);
			expect(paymentModel.updateOne).not.toHaveBeenCalled();
		});

		it("refunds full unused months plus the current month's unused days on an upfront plan", async () => {
			const payment = paid(300000, "2027-01-01", 3);
			const { paymentModel } = await ending(payment, "2027-02-15");
			expect(earlyEndRefundAmount(payment.amount, payment.dueDate, 3, new Date("2027-02-15"))).toBe(150000);
			expect(paymentModel.updateOne).toHaveBeenLastCalledWith(
				{ _id: payment._id, refundedAt: null },
				expect.objectContaining({ $set: expect.objectContaining({ refundedAmount: 150000 }) })
			);
		});

		it("refunds the unused days of a full-year payment when the tenancy ends early", async () => {
			const payment = paid(12 * 60000, "2027-01-01", 12);
			const { paymentModel } = await ending(payment, "2027-07-01");
			// 184 of 365 days unused (1 Jul 2027 to 1 Jan 2028), rounded down.
			expect(earlyEndRefundAmount(payment.amount, payment.dueDate, 12, new Date("2027-07-01"))).toBe(362958);
			expect(paymentModel.updateOne).toHaveBeenLastCalledWith(
				{ _id: payment._id, refundedAt: null },
				expect.objectContaining({ $set: expect.objectContaining({ refundedAmount: 362958 }) })
			);
		});

		it("asks the landlord to refund overpaid bank-transfer rent by hand instead of calling Stripe forever", async () => {
			const tenant = new Types.ObjectId();
			// Six months paid upfront by bank transfer, ended after two and a half.
			const payment = { ...paid(6 * 60000, "2027-01-01", 6), provider: "bank_transfer", providerRef: "bank_x", tenant };
			const stripe = jest.spyOn(global, "fetch");
			const { paymentModel, notifications } = await ending(payment, "2027-03-16");
			const refund = earlyEndRefundAmount(6 * 60000, payment.dueDate, 6, new Date("2027-03-16"));
			expect(refund).toBeGreaterThan(0);

			expect(paymentModel.findOneAndUpdate.mock.calls[0][1]).toEqual({ $set: { refundDue: true, autoRefund: false, refundAmount: refund } });
			// No refundPayment: nothing written as refunded or failed, no Stripe call.
			expect(paymentModel.updateOne).not.toHaveBeenCalled();
			expect(stripe).not.toHaveBeenCalled();
			const pounds = `£${(refund / 100).toFixed(2)}`;
			expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
				user: landlordId, title: `Refund ${pounds} to Alice Martin by bank transfer`, link: "/rent", dedupeKey: `rent-manual-refund:${payment._id}:${refund}`
			}));
			expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
				user: tenant, title: `Your landlord owes you ${pounds} back`, link: `/student/home/rent?tenancy=${tenancyId}`, target: expect.objectContaining({ id: tenancyId.toString() }), dedupeKey: `rent-manual-refund:${payment._id}:${refund}`
			}));
			expect(notifications.notify.mock.calls.some(([input]: any[]) => input.email === false)).toBe(false);
		});

		it("atomically leaves an already claimed payment alone even when another date calculates a different refund", async () => {
			const payment = paid(62000, "2027-01-01");
			const ctx = setup();
			jest.spyOn(ctx.service, "findForLandlord").mockResolvedValue({
				_id: tenancyId, landlord: landlordId, startDate: new Date("2027-01-01"), status: TenancyStatus.ACTIVE, monthlyRent: 62000
			} as any);
			ctx.paymentModel.find.mockImplementation((filter: any) => lean(filter.status?.$nin ? [] : [payment]));
			ctx.paymentModel.findOneAndUpdate.mockReturnValue(lean(null));

			await agreeEnd(ctx, new Date("2027-01-20"));

			expect(ctx.paymentModel.findOneAndUpdate.mock.calls[0][0]).toMatchObject({
				_id: payment._id, refundDue: { $ne: true }, autoRefund: { $ne: true }, refundAmount: { $in: [0, null] }
			});
			expect(ctx.paymentModel.updateOne).not.toHaveBeenCalled();
		});

		it("keeps a pending checkout row and flags its future rent for refund after settlement", async () => {
			const payment = { ...paid(62000, "2027-02-01"), status: "PENDING", provider: "stripe", providerRef: "cs_open" };
			const ctx = setup();
			jest.spyOn(ctx.service, "findForLandlord").mockResolvedValue({
				_id: tenancyId, landlord: landlordId, startDate: new Date("2027-01-01"), status: TenancyStatus.ACTIVE
			} as any);
			ctx.paymentModel.find.mockImplementation((filter: any) => lean(filter.status?.$nin || filter.status?.$in ? [] : [payment]));
			ctx.paymentModel.findOneAndUpdate.mockImplementation((_filter: any, update: any) => lean({ ...payment, ...update.$set }));

			await agreeEnd(ctx, new Date("2027-01-16"));

			expect(ctx.paymentModel.updateMany).toHaveBeenCalledWith(
				expect.objectContaining({ status: PaymentStatus.PENDING, dueDate: { $gte: new Date("2027-01-16T00:00:00.000Z") } }),
				[{ $set: { status: PaymentStatus.CANCELLED, refundDue: true, autoRefund: true, refundAmount: "$amount" } }]
			);
			expect(ctx.paymentModel.deleteMany.mock.calls[0][0].status).toEqual({ $nin: ["PAID", "PENDING", "CANCELLED"] });
			expect(ctx.paymentModel.findOneAndUpdate).not.toHaveBeenCalled();
		});

		it("closes the tenant's open Checkout session and intent on the landlord's account before deleting their rows", async () => {
			const ctx = setup();
			jest.spyOn(ctx.service, "findForLandlord").mockResolvedValue({
				_id: tenancyId, landlord: landlordId, startDate: new Date("2027-01-01"), status: TenancyStatus.ACTIVE
			} as any);
			const opened = [
				{ _id: new Types.ObjectId(), providerRef: "cs_open", stripeAccountId: "acct_1" },
				{ _id: new Types.ObjectId(), providerRef: "pi_failed", stripeAccountId: "acct_1" }
			];
			ctx.paymentModel.find.mockImplementation((filter: any) => lean(filter.providerRef ? opened : []));
			const calls: { url: string; account?: string }[] = [];
			const realFetch = global.fetch;
			const realKey = process.env.STRIPE_SECRET_KEY;
			process.env.STRIPE_SECRET_KEY = "sk_test_x";
			global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
				calls.push({ url, account: (init?.headers as Record<string, string>)["Stripe-Account"] });
				// The intent can no longer be cancelled: logged, and the end still goes through.
				const ok = !url.includes("pi_failed");
				return { ok, status: ok ? 200 : 400, json: async () => (ok ? { id: "cs_open" } : { error: { message: "already succeeded" } }) } as Response;
			}) as never;
			try {
				await agreeEnd(ctx, new Date("2027-01-16"));
			} finally {
				global.fetch = realFetch;
				process.env.STRIPE_SECRET_KEY = realKey;
			}

			expect(ctx.paymentModel.find.mock.calls[0][0]).toMatchObject({ status: { $nin: ["PAID", "PENDING", "CANCELLED"] }, providerRef: /^(cs|pi)_/ });
			expect(calls.map(call => [call.url.split("/v1")[1], call.account])).toEqual([
				["/checkout/sessions/cs_open/expire", "acct_1"],
				["/payment_intents/pi_failed/cancel", "acct_1"]
			]);
			expect(ctx.paymentModel.deleteMany).toHaveBeenCalledTimes(1);
		});

		it("tells each tenant once about the new end date", async () => {
			const maya = new Types.ObjectId();
			const tom = new Types.ObjectId();
			const ctx = setup();
			jest.spyOn(ctx.service, "findForLandlord").mockResolvedValue({
				_id: tenancyId, landlord: landlordId, startDate: new Date("2027-01-01"), status: TenancyStatus.ACTIVE, tenants: [maya, tom]
			} as any);

			await agreeEnd(ctx, new Date("2027-01-16"));

			const sent = ctx.notifications.notifyMany.mock.calls[0][0];
			expect(sent.map((n: any) => n.user)).toEqual([maya, tom]);
			expect(sent[0]).toMatchObject({
				kind: "TENANCY_ENDED",
				title: "Your tenancy now ends on 16 January 2027",
				dedupeKey: `tenancy-ended:${tenancyId.toString()}:2027-01-16`
			});
		});

		it("stops before payment changes when another request already ended the tenancy", async () => {
			const ctx = setup();
			jest.spyOn(ctx.service, "findForLandlord").mockResolvedValue({
				_id: tenancyId, landlord: landlordId, startDate: new Date("2027-01-01"), status: TenancyStatus.ACTIVE
			} as any);
			ctx.tenancyModel.updateOne.mockResolvedValue({ modifiedCount: 0 });

			expect(await agreeEnd(ctx, new Date("2027-01-16"))).toBe(false);

			expect(ctx.tenancyModel.updateOne).toHaveBeenCalledWith(
				expect.objectContaining({ _id: tenancyId, status: TenancyStatus.ACTIVE }),
				expect.anything()
			);
			expect(ctx.paymentModel.deleteMany).not.toHaveBeenCalled();
			expect(ctx.paymentModel.find).not.toHaveBeenCalled();
		});

		it("reduces an unpaid period spanning the end date to the days actually used", async () => {
			const payment = { ...paid(62000, "2027-01-01"), status: "SCHEDULED", seekFee: 620, payout: 61380 };
			const ctx = setup();
			jest.spyOn(ctx.service, "findForLandlord").mockResolvedValue({
				_id: tenancyId, landlord: landlordId, startDate: new Date("2027-01-01"), status: TenancyStatus.ACTIVE, monthlyRent: 62000
			} as any);
			ctx.paymentModel.find.mockImplementation((filter: any) => lean(filter.status?.$nin ? [payment] : []));

			await agreeEnd(ctx, new Date("2027-01-16"));

			expect(ctx.paymentModel.updateOne).toHaveBeenCalledWith(
				{ _id: payment._id, status: { $nin: ["PAID", "PENDING"] }, amount: 62000 },
				{ $set: { amount: 30000, seekFee: 0, payout: 30000 } }
			);
		});

		it("closes the open Checkout session of an unpaid period it reprices, so the old amount can't be paid", async () => {
			const payment = { ...paid(62000, "2027-01-01"), status: "SCHEDULED", provider: "stripe", providerRef: "cs_old", stripeAccountId: "acct_1" };
			const ctx = setup();
			jest.spyOn(ctx.service, "findForLandlord").mockResolvedValue({
				_id: tenancyId, landlord: landlordId, startDate: new Date("2027-01-01"), status: TenancyStatus.ACTIVE, monthlyRent: 62000
			} as any);
			ctx.paymentModel.find.mockImplementation((filter: any) => lean(filter.status?.$nin && !filter.providerRef ? [payment] : []));
			const urls: string[] = [];
			const realFetch = global.fetch;
			const realKey = process.env.STRIPE_SECRET_KEY;
			process.env.STRIPE_SECRET_KEY = "sk_test_x";
			global.fetch = jest.fn(async (url: string) => {
				urls.push(url);
				return { ok: true, status: 200, json: async () => ({ id: "cs_old" }) } as Response;
			}) as never;
			try {
				await agreeEnd(ctx, new Date("2027-01-16"));
				expect(urls.map(url => url.split("/v1")[1])).toEqual(["/checkout/sessions/cs_old/expire"]);
				// Nothing repriced (another request already did it): the session is left alone.
				urls.length = 0;
				ctx.paymentModel.updateOne.mockResolvedValue({ modifiedCount: 0 });
				ctx.tenancyModel.updateOne.mockResolvedValue({ modifiedCount: 1 });
				await agreeEnd(ctx, new Date("2027-01-16"));
				expect(urls).toEqual([]);
			} finally {
				global.fetch = realFetch;
				process.env.STRIPE_SECRET_KEY = realKey;
			}
		});

		it("prorates an unpaid period from its full rent when the end date moves earlier twice", async () => {
			// Already reduced to £300 by an end on 16 January; the end now moves to 6 January.
			const payment = { ...paid(30000, "2027-01-01"), status: "SCHEDULED" };
			const ctx = setup();
			jest.spyOn(ctx.service, "findForLandlord").mockResolvedValue({
				_id: tenancyId, landlord: landlordId, startDate: new Date("2027-01-01"), status: TenancyStatus.ACTIVE, monthlyRent: 62000
			} as any);
			ctx.paymentModel.find.mockImplementation((filter: any) => lean(filter.status?.$nin && !filter.providerRef ? [payment] : []));

			await agreeEnd(ctx, new Date("2027-01-06"));

			// 5 of 31 days of £620 is £100, the same as a single shortening to 6 January.
			expect(62000 - earlyEndRefundAmount(62000, payment.dueDate, 1, new Date("2027-01-06"))).toBe(10000);
			expect(ctx.paymentModel.updateOne).toHaveBeenCalledWith(
				{ _id: payment._id, status: { $nin: ["PAID", "PENDING"] }, amount: 30000 },
				{ $set: { amount: 10000, seekFee: 0, payout: 10000 } }
			);
		});

		it("raises a paid period's refund not yet sent to Stripe when the end date moves earlier again", async () => {
			// An end on 16 January claimed £320; the Stripe refund has not run yet. The end now moves to 6 January.
			const payment = { ...paid(62000, "2027-01-01"), refundDue: true, autoRefund: true, refundAmount: 32000, refundRef: null };
			const ctx = setup();
			jest.spyOn(ctx.service, "findForLandlord").mockResolvedValue({
				_id: tenancyId, landlord: landlordId, startDate: new Date("2027-01-01"), status: TenancyStatus.ACTIVE, monthlyRent: 62000
			} as any);
			ctx.paymentModel.find.mockImplementation((filter: any) => lean(filter.status?.$nin ? [] : [payment]));
			ctx.paymentModel.findOneAndUpdate
				.mockReturnValueOnce(lean(null))
				.mockImplementationOnce((_filter: any, update: any) => lean({ ...payment, ...update.$set }));

			await agreeEnd(ctx, new Date("2027-01-06"));

			expect(ctx.paymentModel.findOneAndUpdate.mock.calls[1][0]).toMatchObject({
				_id: payment._id, refundedAt: null, refundRef: null, refundAmount: { $lt: 52000 }
			});
			expect(ctx.paymentModel.findOneAndUpdate.mock.calls[1][1]).toEqual({ $set: { refundAmount: 52000 } });
			expect(ctx.paymentModel.updateOne).toHaveBeenLastCalledWith(
				{ _id: payment._id, refundedAt: null },
				expect.objectContaining({ $set: expect.objectContaining({ refundedAmount: 52000 }) })
			);
		});

		it("raises a bank-transfer refund the landlord was already asked for when the end date moves earlier, and asks again", async () => {
			// An end on 16 January asked the landlord to refund £320 by hand. The end now moves to 6 January.
			const tenant = new Types.ObjectId();
			const payment = { ...paid(62000, "2027-01-01"), provider: "bank_transfer", providerRef: "bank_x", tenant, refundDue: true, autoRefund: false, refundAmount: 32000 };
			const ctx = setup();
			jest.spyOn(ctx.service, "findForLandlord").mockResolvedValue({
				_id: tenancyId, landlord: landlordId, startDate: new Date("2027-01-01"), status: TenancyStatus.ACTIVE, monthlyRent: 62000
			} as any);
			ctx.paymentModel.find.mockImplementation((filter: any) => lean(filter.status?.$nin ? [] : [payment]));
			ctx.paymentModel.findOneAndUpdate
				.mockReturnValueOnce(lean(null))
				.mockImplementationOnce((_filter: any, update: any) => lean({ ...payment, ...update.$set }));

			await agreeEnd(ctx, new Date("2027-01-06"));

			expect(ctx.paymentModel.findOneAndUpdate.mock.calls[1]).toEqual([
				{ _id: payment._id, refundDue: true, autoRefund: { $ne: true }, refundedAt: null, refundAmount: { $lt: 52000 } },
				{ $set: { refundAmount: 52000 } },
				{ new: true }
			]);
			expect(ctx.paymentModel.updateOne).not.toHaveBeenCalled();
			expect(ctx.notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
				user: landlordId, title: "Refund £520.00 to Alice Martin by bank transfer", dedupeKey: `rent-manual-refund:${payment._id}:52000`
			}));
			expect(ctx.notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
				user: tenant, title: "Your landlord owes you £520.00 back", dedupeKey: `rent-manual-refund:${payment._id}:52000`
			}));
		});

		it("raises a card refund Stripe ended failed when the end date moves earlier, and tells landlord and tenant the new amount", async () => {
			// An end on 16 January claimed £320 by card; Stripe ended the refund failed. The end now moves to 6 January.
			const tenant = new Types.ObjectId();
			const payment = {
				...paid(62000, "2027-01-01"), provider: "stripe", providerRef: "pi_1", tenant,
				refundDue: false, autoRefund: true, refundFailed: true, refundAmount: 32000, refundRef: "re_1"
			};
			const stripe = jest.spyOn(global, "fetch");
			const ctx = setup();
			jest.spyOn(ctx.service, "findForLandlord").mockResolvedValue({
				_id: tenancyId, landlord: landlordId, startDate: new Date("2027-01-01"), status: TenancyStatus.ACTIVE, monthlyRent: 62000
			} as any);
			ctx.paymentModel.find.mockImplementation((filter: any) => lean(filter.status?.$nin ? [] : [payment]));
			ctx.paymentModel.findOneAndUpdate
				.mockReturnValueOnce(lean(null))
				.mockImplementationOnce((_filter: any, update: any) => lean({ ...payment, ...update.$set }));

			await agreeEnd(ctx, new Date("2027-01-06"));

			expect(ctx.paymentModel.findOneAndUpdate.mock.calls[1]).toEqual([
				{ _id: payment._id, refundFailed: true, refundedAt: null, refundAmount: { $lt: 52000 } },
				{ $set: { refundAmount: 52000 } },
				{ new: true }
			]);
			expect(ctx.paymentModel.findOneAndUpdate).toHaveBeenCalledTimes(2);
			expect(ctx.paymentModel.updateOne).not.toHaveBeenCalled();
			expect(stripe).not.toHaveBeenCalled();
			const landlordNotice = ctx.notifications.notify.mock.calls.map(([n]: any[]) => n).find((n: any) => n.user === landlordId);
			expect(landlordNotice).toEqual(expect.objectContaining({
				title: "Refund £520.00 to Alice Martin by bank transfer", dedupeKey: `rent-manual-refund:${payment._id}:52000`,
				body: expect.stringContaining("card refund")
			}));
			// Owner-only money: no team scope lists the kind.
			expect(teamNotificationKinds(Object.values(TeamScope))).not.toContain(landlordNotice.kind);
			expect(ctx.notifications.notify).toHaveBeenCalledWith(expect.objectContaining({
				user: tenant, title: "Your landlord owes you £520.00 back", dedupeKey: `rent-manual-refund:${payment._id}:52000`
			}));
		});

		it("refunds a paid, already prorated last month only above the new end's share of the full rent", async () => {
			// Fixed term to 15 June: June was billed 14 of 30 days (32434). The end moves to 10 June.
			const payment = paid(32434, "2027-06-01");
			const { paymentModel } = await ending(payment, "2027-06-10", 69500);
			// Keeps 9 of 30 days of £695 (20850): refunds 32434 - 20850.
			expect(paymentModel.updateOne).toHaveBeenLastCalledWith(
				{ _id: payment._id, refundedAt: null },
				expect.objectContaining({ $set: expect.objectContaining({ refundedAmount: 11584 }) })
			);
		});

		it("refunds a paid credited row without prorating the holding deposit credit", async () => {
			// £1000 rent, £230 holding deposit credit, £770 paid; ends halfway through April (15 of 30 days used).
			const payment = { ...paid(77000, "2027-04-01"), holdingDepositCredit: 23000 };
			const { paymentModel } = await ending(payment, "2027-04-16", 100000);
			// Owes £500 for the days used, £230 of it already covered: refunds 770 - 270.
			expect(paymentModel.updateOne).toHaveBeenLastCalledWith(
				{ _id: payment._id, refundedAt: null },
				expect.objectContaining({ $set: expect.objectContaining({ refundedAmount: 50000 }) })
			);
		});

		it("reprices an unpaid credited row to the rent owed less the whole credit", async () => {
			const payment = { ...paid(77000, "2027-04-01"), status: "SCHEDULED", holdingDepositCredit: 23000 };
			const ctx = setup();
			jest.spyOn(ctx.service, "findForLandlord").mockResolvedValue({
				_id: tenancyId, landlord: landlordId, startDate: new Date("2027-01-01"), status: TenancyStatus.ACTIVE, monthlyRent: 100000
			} as any);
			ctx.paymentModel.find.mockImplementation((filter: any) => lean(filter.status?.$nin && !filter.providerRef ? [payment] : []));

			await agreeEnd(ctx, new Date("2027-04-16"));

			expect(ctx.paymentModel.updateOne).toHaveBeenCalledWith(
				{ _id: payment._id, status: { $nin: ["PAID", "PENDING"] }, amount: 77000 },
				{ $set: { amount: 27000, seekFee: 0, payout: 27000 } }
			);
		});

		it("cancels an unpaid credited row when the credit covers all the rent owed", async () => {
			// Ends on 4 April: owes £100 against a £230 credit, so nothing is left to pay or chase.
			const payment = { ...paid(77000, "2027-04-01"), status: "SCHEDULED", holdingDepositCredit: 23000 };
			const ctx = setup();
			jest.spyOn(ctx.service, "findForLandlord").mockResolvedValue({
				_id: tenancyId, landlord: landlordId, startDate: new Date("2027-01-01"), status: TenancyStatus.ACTIVE, monthlyRent: 100000
			} as any);
			ctx.paymentModel.find.mockImplementation((filter: any) => lean(filter.status?.$nin && !filter.providerRef ? [payment] : []));

			await agreeEnd(ctx, new Date("2027-04-04"));

			expect(ctx.paymentModel.updateOne).toHaveBeenCalledWith(
				{ _id: payment._id, status: { $nin: ["PAID", "PENDING"] }, amount: 77000 },
				{ $set: expect.objectContaining({ amount: 0, status: PaymentStatus.CANCELLED }) }
			);
		});

		it("returns the credit above the rent owed on the tenant's holding deposit", async () => {
			// Ends on 4 April: owes 3 of 30 days (£100) against a £230 credit, so the £770 paid and £130 of the deposit go back.
			const tenant = new Types.ObjectId();
			const application = new Types.ObjectId();
			const payment = { ...paid(77000, "2027-04-01"), tenant, holdingDepositCredit: 23000 };
			const ctx = setup();
			jest.spyOn(ctx.service, "findForLandlord").mockResolvedValue({
				_id: tenancyId, landlord: landlordId, application, startDate: new Date("2027-01-01"), status: TenancyStatus.ACTIVE, monthlyRent: 100000
			} as any);
			ctx.paymentModel.find.mockImplementation((filter: any) => lean(filter.status?.$nin ? [] : [payment]));
			ctx.paymentModel.findOneAndUpdate.mockImplementation((_filter: any, update: any) => lean({ ...payment, ...update.$set }));

			await agreeEnd(ctx, new Date("2027-04-04"));

			expect(ctx.paymentModel.findOneAndUpdate.mock.calls[0][1]).toEqual({ $set: { refundDue: true, autoRefund: true, refundAmount: 77000 } });
			expect(ctx.paymentModel.findOneAndUpdate.mock.calls[1][0]).toMatchObject({
				application, tenant, kind: "HOLDING_DEPOSIT", status: PaymentStatus.PAID, refundedAt: null, refundDue: { $ne: true }
			});
			expect(ctx.paymentModel.findOneAndUpdate.mock.calls[1][1]).toEqual({ $set: { refundDue: true, autoRefund: true, refundAmount: 13000 } });
		});

		it("asks the landlord to refund a holding deposit surplus by hand when it can't be refunded automatically", async () => {
			const tenant = new Types.ObjectId();
			const application = new Types.ObjectId();
			const payment = { ...paid(77000, "2027-04-01"), tenant, holdingDepositCredit: 23000 };
			const holding = {
				_id: new Types.ObjectId(), application, tenant, landlord: landlordId, kind: "HOLDING_DEPOSIT", amount: 23000,
				status: "PAID", provider: "bank_transfer", providerRef: "bank_x", refundedAt: null
			};
			const ctx = setup();
			jest.spyOn(ctx.service, "findForLandlord").mockResolvedValue({
				_id: tenancyId, landlord: landlordId, application, startDate: new Date("2027-01-01"), status: TenancyStatus.ACTIVE, monthlyRent: 100000
			} as any);
			ctx.paymentModel.find.mockImplementation((filter: any) => lean(filter.status?.$nin ? [] : [payment]));
			ctx.paymentModel.findOneAndUpdate.mockImplementation((filter: any, update: any) =>
				lean(filter.kind === "HOLDING_DEPOSIT" ? { ...holding, ...update.$set } : { ...payment, ...update.$set }));
			(ctx.paymentModel as any).exists = jest.fn(async (filter: any) => (filter._id.equals(holding._id) && filter.refundFailed ? { _id: holding._id } : null));

			await agreeEnd(ctx, new Date("2027-04-04"));

			expect(ctx.paymentModel.updateOne).toHaveBeenCalledWith({ _id: holding._id, refundFailed: { $ne: true } }, { $set: { refundFailed: true } });
			expect(ctx.notifications.notify.mock.calls.map(([n]: any[]) => [n.user, n.dedupeKey])).toEqual(expect.arrayContaining([
				[tenant, `holding-refund-failed:${holding._id}`],
				[landlordId, `holding-refund-failed:${holding._id}`]
			]));
		});

		it("uses the tenancy anchor for a short-month due date", () => {
			expect(earlyEndRefundAmount(
				31000,
				new Date("2027-02-28"),
				1,
				new Date("2027-03-15"),
				new Date("2027-01-31")
			)).toBe(16000);
		});

		it("rejects invalid tenancy states and dates while preserving the ownership 403", async () => {
			const ctx = setup();
			const active = { _id: tenancyId, landlord: landlordId, startDate: new Date("2030-01-01"), endDate: new Date("2030-12-01"), status: TenancyStatus.ACTIVE };
			const find = jest.spyOn(ctx.service, "findForLandlord");
			find.mockResolvedValueOnce({ ...active, status: TenancyStatus.ENDED } as any);
			await expect(ctx.service.proposeEnd(tenancyId.toString(), new Date("2030-06-01"), landlord)).rejects.toBeInstanceOf(ConflictException);

			for (const [tenancy, date] of [
				[active, "2029-12-31"],
				[active, "2031-01-01"],
				[{ ...active, startDate: new Date("2020-01-01"), endDate: null }, "2020-02-01"]
			] as const) {
				find.mockResolvedValueOnce(tenancy as any);
				await expect(ctx.service.proposeEnd(tenancyId.toString(), new Date(date), landlord)).rejects.toBeInstanceOf(BadRequestException);
			}

			find.mockRestore();
			ctx.tenancyModel.findById.mockReturnValue(lean({ ...active, landlord: new Types.ObjectId() }));
			await expect(ctx.service.proposeEnd(tenancyId.toString(), new Date("2030-06-01"), landlord)).rejects.toBeInstanceOf(ForbiddenException);
		});

		it("keeps the route landlord-only", () => {
			const handler = TenanciesController.prototype.end;
			expect(Reflect.getMetadata(ROLE_KEY, handler)).toEqual([Role.LANDLORD_AGENCY]);
			expect(Reflect.getMetadata(TEAM_SCOPES_KEY, handler)).toEqual([TeamScope.TENANCIES]);
		});
	});

	it("accepts only a YYYY-MM-DD end date", async () => {
		expect(await validate(plainToInstance(EndTenancyDto, { endDate: "2027-03-15" }))).toHaveLength(0);
		expect(await validate(plainToInstance(EndTenancyDto, { endDate: "2027-03-15T00:00:00Z" }))).not.toHaveLength(0);
	});

	it("files a housemate's agreement or certificate as OTHER, but keeps the landlord's type", async () => {
		const { service, tenancyModel } = setup();
		const student = { _id: new Types.ObjectId(), role: Role.STUDENT } as any;
		jest.spyOn(service, "findForMember").mockResolvedValue({ _id: new Types.ObjectId(), landlord: landlordId, tenants: [student._id] } as any);
		const doc = (type: TenancyDocumentType) => ({ type, title: "Signed tenancy agreement", url: "https://x.example/a", key: `private/${student._id}/${randomUUID()}.pdf` });
		const filedType = () => tenancyModel.updateOne.mock.calls.at(-1)![1].$push.documents.type;

		await service.addDocument("t", doc(TenancyDocumentType.TENANCY_AGREEMENT), student);
		expect(filedType()).toBe(TenancyDocumentType.OTHER);
		await service.addDocument("t", doc(TenancyDocumentType.GAS_SAFETY), student);
		expect(filedType()).toBe(TenancyDocumentType.OTHER);
		await service.addDocument("t", doc(TenancyDocumentType.COUNCIL_TAX_EXEMPTION), student);
		expect(filedType()).toBe(TenancyDocumentType.COUNCIL_TAX_EXEMPTION);
		await service.addDocument("t", { ...doc(TenancyDocumentType.TENANCY_AGREEMENT), key: undefined }, landlord);
		expect(filedType()).toBe(TenancyDocumentType.TENANCY_AGREEMENT);
	});

	it("lets a student add a check-out inventory photo to their own tenancy", async () => {
		const { service, tenancyModel } = setup();
		const student = { _id: new Types.ObjectId(), role: Role.STUDENT } as any;
		jest.spyOn(service, "findForMember").mockResolvedValue({ _id: new Types.ObjectId(), landlord: landlordId, tenants: [student._id] } as any);
		await service.addDocument("t", {
			type: TenancyDocumentType.INVENTORY,
			stage: InventoryStage.CHECK_OUT,
			title: "Bedroom wall",
			url: "https://x.example/wall.jpg",
			key: `private/${student._id}/${randomUUID()}.jpg`
		}, student);
		const stored = tenancyModel.updateOne.mock.calls.at(-1)![1].$push.documents;
		expect(stored).toMatchObject({
			type: TenancyDocumentType.INVENTORY,
			stage: InventoryStage.CHECK_OUT,
			uploadedBy: student._id,
			uploaderRole: Role.STUDENT
		});
		expect(isOfficialInventory(stored)).toBe(false);
	});

	it("defaults an inventory to check-in and never stores a stage on another document type", async () => {
		const { service, tenancyModel } = setup();
		jest.spyOn(service, "findForMember").mockResolvedValue({ _id: new Types.ObjectId(), landlord: landlordId, tenants: [] } as any);
		const baseDocument = { title: "Document", url: "https://x.example/document.pdf" };
		await service.addDocument("t", { ...baseDocument, type: TenancyDocumentType.INVENTORY }, landlord);
		const inventory = tenancyModel.updateOne.mock.calls.at(-1)![1].$push.documents;
		expect(inventory.stage).toBe(InventoryStage.CHECK_IN);
		expect(inventory).toMatchObject({ uploadedBy: landlord._id, uploaderRole: Role.LANDLORD_AGENCY });
		expect(isOfficialInventory(inventory)).toBe(true);
		await service.addDocument("t", { ...baseDocument, type: TenancyDocumentType.GAS_SAFETY, stage: InventoryStage.CHECK_OUT }, landlord);
		expect(tenancyModel.updateOne.mock.calls.at(-1)![1].$push.documents).not.toHaveProperty("stage");
	});

	it("refuses a housemate's document without their own upload key, and never stores the URL they sent", async () => {
		const { service, tenancyModel } = setup();
		const student = { _id: new Types.ObjectId(), role: Role.STUDENT } as any;
		jest.spyOn(service, "findForMember").mockResolvedValue({ _id: new Types.ObjectId(), landlord: landlordId, tenants: [student._id] } as any);
		const phishing = { type: TenancyDocumentType.OTHER, title: "Updated bank details", url: "https://evil.example/login" };

		await expect(service.addDocument("t", phishing, student)).rejects.toThrow(BadRequestException);
		await expect(service.addDocument("t", { ...phishing, key: `public/${student._id}/${randomUUID()}.pdf` }, student)).rejects.toThrow(BadRequestException);
		expect(tenancyModel.updateOne).not.toHaveBeenCalled();

		const key = `private/${student._id}/${randomUUID()}.pdf`;
		await service.addDocument("t", { ...phishing, key }, student);
		expect(tenancyModel.updateOne.mock.calls.at(-1)![1].$push.documents).toMatchObject({
			key,
			url: `https://seek-private.s3.eu-west-2.amazonaws.com/${key}`
		});
	});

	it("stores a housemate's document as an upload whatever source they send; the landlord keeps theirs", async () => {
		const { service, tenancyModel } = setup();
		const student = { _id: new Types.ObjectId(), role: Role.STUDENT } as any;
		jest.spyOn(service, "findForMember").mockResolvedValue({ _id: new Types.ObjectId(), landlord: landlordId, tenants: [student._id] } as any);
		const storedSource = () => tenancyModel.updateOne.mock.calls.at(-1)![1].$push.documents.source;
		const document = { type: TenancyDocumentType.OTHER, title: "Bill", url: "https://x.example/a", key: `private/${student._id}/${randomUUID()}.pdf` };

		await service.addDocument("t", { ...document, source: DocumentSource.SEEK }, student);
		expect(storedSource()).toBe(DocumentSource.UPLOAD);
		await service.addDocument("t", { ...document, source: DocumentSource.EMAIL }, student);
		expect(storedSource()).toBe(DocumentSource.UPLOAD);
		await service.addDocument("t", { ...document, key: undefined, source: DocumentSource.EMAIL }, landlord);
		expect(storedSource()).toBe(DocumentSource.EMAIL);
	});

	it("lets only the owning landlord confirm an imported tenancy agreement", async () => {
		const { service, tenancyModel } = setup();
		const documentId = new Types.ObjectId();
		jest.spyOn(service, "findForLandlord").mockResolvedValue({
			_id: new Types.ObjectId(),
			documents: [{ _id: documentId, type: TenancyDocumentType.TENANCY_AGREEMENT, confirmedByLandlord: false }]
		} as any);

		await service.confirmDocument("t", documentId.toString(), landlord);

		expect(tenancyModel.updateOne).toHaveBeenCalledWith(
			expect.objectContaining({ "documents._id": documentId }),
			{ $set: { "documents.$.confirmedByLandlord": true } }
		);
		const handler = TenanciesController.prototype.confirmDocument;
		expect(Reflect.getMetadata(ROLE_KEY, handler)).toEqual([Role.LANDLORD_AGENCY]);
		expect(Reflect.getMetadata(TEAM_SCOPES_KEY, handler)).toEqual([TeamScope.TENANCIES]);
	});

	it("does not confirm a non-contract document", async () => {
		const { service, tenancyModel } = setup();
		const documentId = new Types.ObjectId();
		jest.spyOn(service, "findForLandlord").mockResolvedValue({
			_id: new Types.ObjectId(),
			documents: [{ _id: documentId, type: TenancyDocumentType.INVENTORY }]
		} as any);

		await expect(service.confirmDocument("t", documentId.toString(), landlord)).rejects.toThrow("Tenancy agreement not found");
		expect(tenancyModel.updateOne).not.toHaveBeenCalled();
	});
});

describe("TenanciesService populated tenants", () => {
	it("never returns an invited (not yet accepted) student's email or university", async () => {
		const populate = jest.fn();
		const query: any = { populate, sort: () => query, lean: () => ({ exec: () => Promise.resolve([]) }) };
		populate.mockReturnValue(query);
		const tenancyModel = { find: jest.fn().mockReturnValue(query) };
		const service = new TenanciesService(tenancyModel as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);

		await service.listForLandlord(new Types.ObjectId().toString());

		const pending = populate.mock.calls.find(([opts]) => opts.path === "pendingTenants")![0].select;
		expect(pending).not.toMatch(/email|universityDetails/);
	});
});

describe("depositReceivedDate", () => {
	const now = new Date("2026-11-07T12:00:00Z");
	it("defaults to now, accepts the past and a few minutes of clock skew, refuses the future", () => {
		expect(depositReceivedDate(undefined, now)).toEqual(now);
		expect(depositReceivedDate("2026-10-12T00:00:00Z", now).toISOString()).toBe("2026-10-12T00:00:00.000Z");
		expect(depositReceivedDate("2026-11-07T12:03:00Z", now).toISOString()).toBe("2026-11-07T12:03:00.000Z");
		expect(() => depositReceivedDate("2026-11-12T12:00:00Z", now)).toThrow(BadRequestException);
	});
});

describe("applicationTenancyPeriod", () => {
	it("starts an already-available tenancy on the London day, at midnight UTC", () => {
		// 00:30 BST on 15 June is 23:30 UTC on 14 June.
		const { startDate } = applicationTenancyPeriod({ availableFrom: new Date("2026-01-01T00:00:00Z") } as never, new Date("2026-06-14T23:30:00Z"));
		expect(startDate.toISOString()).toBe("2026-06-15T00:00:00.000Z");
	});
});

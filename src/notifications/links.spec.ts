import { NOTIFICATION_ROUTES, NotificationTargetKind, notificationTarget } from "./links";

/** Routes the clients actually declare (seek-web router, seek-mobile app/ folder). */
const WEB_ROUTES = ["/link/location/:id/details", "/student/find", "/listings", "/student/home", "/student/home/rent", "/student/home/deposit", "/rent", "/dashboard", "/repairs", "/contracts", "/applicants", "/application", "/student/inbox", "/chat"];
const MOBILE_ROUTES = ["/(app)/location/[id]/details", "/(app)/(tabs)/map", "/(app)/(tabs)/rent", "/(app)/deposit", "/(app)/(tabs)/my-home", "/(app)/contract", "/(app)/repairs", "/(app)/(tabs)/applied", "/(app)/chat/[id]"];

describe("notification links", () => {
	it("every kind maps to a real web and mobile route", () => {
		for (const kind of Object.values(NotificationTargetKind)) {
			for (const audience of ["student", "landlord"] as const) {
				const { link, target } = notificationTarget(audience, kind, "665f1c2e8f1b2a0012345678");
				expect(WEB_ROUTES).toContain(link.split("?")[0].replace(/\/[0-9a-f]{24}(?=\/|$)/, "/:id"));
				expect(target.screen).toBe(NOTIFICATION_ROUTES[kind][audience].screen);
				if (audience === "student") expect(MOBILE_ROUTES).toContain(target.mobile?.replace(/\/[0-9a-f]{24}(?=\/|$)/, "/[id]"));
				else expect(target.mobile).toBeUndefined();
			}
		}
	});

	it("opens one application for a landlord when the listing is known", () => {
		expect(notificationTarget("landlord", NotificationTargetKind.APPLICATION, "a1", { listing: "l1" })).toEqual({
			link: "/application?listing=l1&id=a1",
			target: { kind: "APPLICATION", screen: "application", id: "a1", listing: "l1" }
		});
		expect(notificationTarget("landlord", NotificationTargetKind.APPLICATION, "a1").link).toBe("/applicants");
	});

	it("opens one conversation: landlord web chat, student mobile chat", () => {
		expect(notificationTarget("landlord", NotificationTargetKind.CONVERSATION, "c1")).toEqual({
			link: "/chat?conversation=c1",
			target: { kind: "CONVERSATION", screen: "conversation", id: "c1" }
		});
		expect(notificationTarget("student", NotificationTargetKind.CONVERSATION, "c1")).toEqual({
			link: "/student/inbox",
			target: { kind: "CONVERSATION", screen: "conversation", id: "c1", mobile: "/(app)/chat/c1" }
		});
	});

	it("opens a student's deposit on its tenancy", () => {
		expect(notificationTarget("student", NotificationTargetKind.COMPLIANCE, "t 1")).toMatchObject({
			link: "/student/home/deposit?tenancy=t%201",
			target: { kind: "COMPLIANCE", screen: "deposit", id: "t 1" }
		});
		expect(notificationTarget("student", NotificationTargetKind.COMPLIANCE).link).toBe("/student/home/deposit");
		expect(notificationTarget("landlord", NotificationTargetKind.COMPLIANCE, "t1").link).toBe("/dashboard");
	});

	it("opens a student's rent page on the payment's tenancy (arrears of an ended tenancy)", () => {
		expect(notificationTarget("student", NotificationTargetKind.PAYMENTS, "t 1")).toEqual({
			link: "/student/home/rent?tenancy=t%201",
			target: { kind: "PAYMENTS", screen: "rent", id: "t 1", mobile: "/(app)/(tabs)/rent" }
		});
		expect(notificationTarget("student", NotificationTargetKind.PAYMENTS).link).toBe("/student/home/rent");
		expect(notificationTarget("landlord", NotificationTargetKind.PAYMENTS, "t1").link).toBe("/rent");
	});

	it("opens a landlord's contracts page, or a student's home, on the tenancy it is about", () => {
		expect(notificationTarget("landlord", NotificationTargetKind.CONTRACTS, "t 1").link).toBe("/contracts?tenancy=t%201");
		expect(notificationTarget("landlord", NotificationTargetKind.TENANCY, "t1").link).toBe("/contracts?tenancy=t1");
		expect(notificationTarget("landlord", NotificationTargetKind.CONTRACTS).link).toBe("/contracts");
		expect(notificationTarget("student", NotificationTargetKind.CONTRACTS, "t1")).toMatchObject({ link: "/student/home?tenancy=t1", target: { id: "t1", mobile: "/(app)/contract" } });
		expect(notificationTarget("student", NotificationTargetKind.TENANCY, "t 1")).toMatchObject({ link: "/student/home?tenancy=t%201", target: { id: "t 1", mobile: "/(app)/(tabs)/my-home" } });
		expect(notificationTarget("student", NotificationTargetKind.CONTRACTS).link).toBe("/student/home");
		expect(notificationTarget("student", NotificationTargetKind.REPAIRS, "t1")).toMatchObject({ link: "/student/home?tenancy=t1", target: { id: "t1", mobile: "/(app)/repairs" } });
		expect(notificationTarget("landlord", NotificationTargetKind.REPAIRS, "t1").link).toBe("/repairs");
	});

	it("opens one listing: shared web link, student mobile details screen", () => {
		expect(notificationTarget("student", NotificationTargetKind.LISTING, "l1")).toEqual({
			link: "/link/location/l1/details",
			target: { kind: "LISTING", screen: "listing", id: "l1", mobile: "/(app)/location/l1/details" }
		});
		expect(notificationTarget("student", NotificationTargetKind.LISTING).link).toBe("/student/find");
	});

	it("sends a landlord's repair notification to the Repairs page", () => {
		expect(notificationTarget("landlord", NotificationTargetKind.REPAIRS).link).toBe("/repairs");
	});
});

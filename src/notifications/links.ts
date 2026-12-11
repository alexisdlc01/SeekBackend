/**
 * One vocabulary for where a notification or activity item leads.
 *
 * Every emitter builds its `link` through `notificationTarget`, so the web
 * path and the typed target can never disagree. Each target names a logical
 * `screen` (plus the `id` it is about) that both clients map to a real route:
 * `link` is the seek-web path, `target.mobile` the seek-mobile (Expo Router)
 * path for students. See NOTIFICATION_ROUTES for the full table.
 */
export enum NotificationTargetKind {
	PAYMENTS = "PAYMENTS",
	COMPLIANCE = "COMPLIANCE",
	TENANCY = "TENANCY",
	CONTRACTS = "CONTRACTS",
	REPAIRS = "REPAIRS",
	APPLICATION = "APPLICATION",
	CONVERSATION = "CONVERSATION",
	LISTING = "LISTING"
}

/** Logical client screens a notification can open. */
export enum NotificationScreen {
	/** Student rent: web /student/home/rent (?tenancy=<id> with an id), mobile /(app)/(tabs)/rent. */
	RENT = "rent",
	/** Student deposit: web /student/home/deposit (?tenancy=<id> with an id), mobile /(app)/deposit. */
	DEPOSIT = "deposit",
	/** Student home: web /student/home (?tenancy=<id> with an id), mobile /(app)/(tabs)/my-home. */
	HOME = "home",
	/** Student contract: web /student/home (?tenancy=<id> with an id), mobile /(app)/contract. */
	CONTRACT = "contract",
	/** Student repairs: web /student/home, mobile /(app)/repairs. */
	REPAIRS = "repairs",
	/** Student applications: web /student/home, mobile /(app)/(tabs)/applied. */
	APPLICATIONS = "applications",
	/** Landlord rent: web /rent. */
	LANDLORD_RENT = "landlord-rent",
	/** Landlord dashboard (compliance, repairs): web /dashboard. */
	DASHBOARD = "dashboard",
	/** Landlord contracts and tenancies: web /contracts. */
	CONTRACTS = "contracts",
	/** One application: web /application?listing=<listing>&id=<id>, or /applicants without a listing. */
	APPLICATION = "application",
	/** One chat: web /chat?conversation=<id> (landlord) or /student/inbox (student), mobile /(app)/chat/<id>. */
	CONVERSATION = "conversation",
	/** One listing: web /link/location/<id>/details (redirects by role), mobile /(app)/location/<id>/details. Without an id: web /student/find or /listings, mobile /(app)/(tabs)/map. */
	LISTING = "listing"
}

export type Audience = "student" | "landlord";

export interface NotificationTarget {
	kind: NotificationTargetKind;
	/** Logical screen; see NotificationScreen for the web and mobile routes. */
	screen?: NotificationScreen;
	/** Tenancy, application... the screen is about. Absent for list screens. */
	id?: string;
	/** Listing of an application, needed by the landlord web route. */
	listing?: string;
	/** seek-mobile (Expo Router) path; students only, landlords use the web. */
	mobile?: string;
}

interface Route {
	screen: NotificationScreen;
	web: string;
	mobile?: string;
}

/** Kind × audience → screen and routes. Documented in the Notification DTO. */
export const NOTIFICATION_ROUTES: Record<NotificationTargetKind, Record<Audience, Route>> = {
	[NotificationTargetKind.PAYMENTS]: {
		student: { screen: NotificationScreen.RENT, web: "/student/home/rent", mobile: "/(app)/(tabs)/rent" },
		landlord: { screen: NotificationScreen.LANDLORD_RENT, web: "/rent" }
	},
	[NotificationTargetKind.COMPLIANCE]: {
		student: { screen: NotificationScreen.DEPOSIT, web: "/student/home/deposit", mobile: "/(app)/deposit" },
		landlord: { screen: NotificationScreen.DASHBOARD, web: "/dashboard" }
	},
	[NotificationTargetKind.TENANCY]: {
		student: { screen: NotificationScreen.HOME, web: "/student/home", mobile: "/(app)/(tabs)/my-home" },
		landlord: { screen: NotificationScreen.CONTRACTS, web: "/contracts" }
	},
	[NotificationTargetKind.CONTRACTS]: {
		student: { screen: NotificationScreen.CONTRACT, web: "/student/home", mobile: "/(app)/contract" },
		landlord: { screen: NotificationScreen.CONTRACTS, web: "/contracts" }
	},
	[NotificationTargetKind.REPAIRS]: {
		student: { screen: NotificationScreen.REPAIRS, web: "/student/home", mobile: "/(app)/repairs" },
		landlord: { screen: NotificationScreen.DASHBOARD, web: "/repairs" }
	},
	[NotificationTargetKind.APPLICATION]: {
		student: { screen: NotificationScreen.APPLICATIONS, web: "/student/home", mobile: "/(app)/(tabs)/applied" },
		landlord: { screen: NotificationScreen.APPLICATION, web: "/applicants" }
	},
	[NotificationTargetKind.CONVERSATION]: {
		// The student web inbox has no deep link; it opens on the most recent thread.
		student: { screen: NotificationScreen.CONVERSATION, web: "/student/inbox", mobile: "/(app)/(tabs)/messages" },
		landlord: { screen: NotificationScreen.CONVERSATION, web: "/chat" }
	},
	[NotificationTargetKind.LISTING]: {
		student: { screen: NotificationScreen.LISTING, web: "/student/find", mobile: "/(app)/(tabs)/map" },
		landlord: { screen: NotificationScreen.LISTING, web: "/listings" }
	}
};

export function linkFor(audience: Audience, kind: NotificationTargetKind, id?: string, listing?: string): string {
	if (kind === NotificationTargetKind.APPLICATION && audience === "landlord" && id && listing) {
		return `/application?listing=${encodeURIComponent(listing)}&id=${encodeURIComponent(id)}`;
	}
	// The id is the tenancy (deposit deductions): the deposit page opens on it.
	if (kind === NotificationTargetKind.COMPLIANCE && audience === "student" && id) {
		return `/student/home/deposit?tenancy=${encodeURIComponent(id)}`;
	}
	// The id is the payment's tenancy: arrears of an ended tenancy must not open on the current one.
	if (kind === NotificationTargetKind.PAYMENTS && audience === "student" && id) {
		return `/student/home/rent?tenancy=${encodeURIComponent(id)}`;
	}
	// The id is the tenancy: the contracts page (landlord) or student home opens on it instead of the first one.
	if ((kind === NotificationTargetKind.CONTRACTS || kind === NotificationTargetKind.TENANCY || (kind === NotificationTargetKind.REPAIRS && audience === "student")) && id) {
		return `${audience === "landlord" ? "/contracts" : "/student/home"}?tenancy=${encodeURIComponent(id)}`;
	}
	// seek-web's shared-listing route: a student lands on /student/find?home=<id>, the owner on their listing.
	if (kind === NotificationTargetKind.LISTING && id) return `/link/location/${encodeURIComponent(id)}/details`;
	if (kind === NotificationTargetKind.CONVERSATION && audience === "landlord" && id) {
		return `/chat?conversation=${encodeURIComponent(id)}`;
	}
	return NOTIFICATION_ROUTES[kind][audience].web;
}

/** `{ link, target }` to spread into a notification or activity item. */
export function notificationTarget(
	audience: Audience,
	kind: NotificationTargetKind,
	id?: { toString(): string } | string,
	options: { listing?: { toString(): string } | string | null } = {}
) {
	const value = id === undefined || id === null ? undefined : id.toString();
	const listing = options.listing ? options.listing.toString() : undefined;
	const route = NOTIFICATION_ROUTES[kind][audience];
	// The id sits in the path (push data.path is target.mobile as is).
	const mobile = route.mobile && kind === NotificationTargetKind.CONVERSATION && value
		? `/(app)/chat/${encodeURIComponent(value)}`
		: route.mobile && kind === NotificationTargetKind.LISTING && value
			? `/(app)/location/${encodeURIComponent(value)}/details`
			: route.mobile;
	return {
		link: linkFor(audience, kind, value, listing),
		target: {
			kind,
			screen: route.screen,
			...(value ? { id: value } : {}),
			...(listing ? { listing } : {}),
			...(mobile ? { mobile } : {})
		} as NotificationTarget
	};
}

import { firstValueFrom, of } from "rxjs";
import { ThrottlerStorageService } from "@nestjs/throttler";
import { AuthController } from "./auth.controller";
import { UsersController } from "../users/users.controller";
import { ContactController } from "../contact/contact.controller";
import { SerializeInterceptor } from "../interceptors/serialize.interceptor";
import { UserDto } from "../users/dto/user.dto";
import { ForbiddenException, UnauthorizedException } from "@nestjs/common";
import { GoogleCallbackFilter } from "./google-callback.filter";
import { SUSPENDED_ACCOUNT_MESSAGE } from "./auth.service";

describe("AuthController", () => {
	let controller: AuthController;
	let authService: Record<string, jest.Mock>;
	let response: { cookie: jest.Mock; clearCookie: jest.Mock };

	beforeEach(() => {
		authService = {
			signup: jest.fn(),
			login: jest.fn(),
			verifyEmail: jest.fn(),
			resendOtp: jest.fn(),
			resetPassword: jest.fn(),
			confirmResetPassword: jest.fn(),
			changePassword: jest.fn(),
			clearAuthCookies: jest.fn(),
			logout: jest.fn()
		};
		response = { cookie: jest.fn(), clearCookie: jest.fn() };
		controller = new AuthController(authService as never, {} as never);
	});

	it("currentUser keeps payoutsConnected true after serialization", async () => {
		const user = { _id: "u1", name: "Ada", stripeAccountId: "acct_123" };
		const handled = await controller.currentUser(user as never);
		const out: any = await firstValueFrom(
			new SerializeInterceptor(UserDto).intercept({} as never, { handle: () => of(handled) })
		);
		expect(out.payoutsConnected).toBe(true);
	});

	it("returns tokens immediately for mobile signup when verification is disabled", async () => {
		const user = { _id: "user-1" };
		authService.signup.mockResolvedValue({
			verificationRequired: false,
			user
		});
		authService.login.mockResolvedValue({
			access_token: "access",
			refresh_token: "refresh"
		});

		await expect(controller.signup(
			{ name: "Ada", email: "ada@example.com", password: "Password!1" },
			{ headers: { platform: "mobile" } } as never,
			response as never
		)).resolves.toEqual({
			verificationRequired: false,
			access_token: "access",
			refresh_token: "refresh"
		});
		expect(authService.login).toHaveBeenCalledWith(user, response, true);
	});

	it("does not create a session while verification is pending", async () => {
		authService.signup.mockResolvedValue({
			verificationRequired: true,
			userId: "user-1"
		});

		await expect(controller.signup(
			{ name: "Ada", email: "ada@example.com", password: "Password!1" },
			{ headers: {} } as never,
			response as never
		)).resolves.toEqual({
			verificationRequired: true,
			userId: "user-1"
		});
		expect(authService.login).not.toHaveBeenCalled();
	});

	it("refuses a landlord signing in from the mobile app, but not from the web", async () => {
		const landlord = { _id: "l1", role: "LANDLORD_AGENCY" };
		await expect(controller.login(landlord as never, { headers: { platform: "mobile" } } as never, response as never))
			.rejects.toThrow("Landlords use Seek on the web");
		expect(authService.login).not.toHaveBeenCalled();

		await controller.login(landlord as never, { headers: {} } as never, response as never);
		await controller.login({ _id: "s1", role: "STUDENT" } as never, { headers: { platform: "mobile" } } as never, response as never);
		expect(authService.login).toHaveBeenCalledTimes(2);
	});

	it("verify-email refuses a mobile session to a landlord, but not to a student or the web", async () => {
		const mobile = { headers: { platform: "mobile" } } as never;
		authService.verifyEmail.mockResolvedValueOnce({ _id: "l1", role: "LANDLORD_AGENCY" });
		await expect(controller.verifyEmail({ userId: "l1", token: "123456" }, mobile, response as never))
			.rejects.toThrow("Landlords use Seek on the web");
		expect(authService.login).not.toHaveBeenCalled();

		authService.verifyEmail.mockResolvedValueOnce({ _id: "s1", role: "STUDENT" });
		await controller.verifyEmail({ userId: "s1", token: "123456" }, mobile, response as never);
		authService.verifyEmail.mockResolvedValueOnce({ _id: "l1", role: "LANDLORD_AGENCY" });
		await controller.verifyEmail({ userId: "l1", token: "tok" }, { headers: {} } as never, response as never);
		expect(authService.login).toHaveBeenCalledTimes(2);
	});

	it("binds a web signup to its browser: proof goes to a cookie, never the body, and back to verify-email", async () => {
		authService.setSignupProofCookie = jest.fn();
		authService.signup.mockResolvedValue({ verificationRequired: true, userId: "u1", browserProof: "proof" });
		const body = await controller.signup({ name: "A", email: "a@b.c", password: "x" } as never, { headers: {} } as never, response as never);
		expect(body).toEqual({ verificationRequired: true, userId: "u1" });
		expect(authService.setSignupProofCookie).toHaveBeenCalledWith(response, "proof");

		authService.verifyEmail.mockResolvedValueOnce({ _id: "u1", role: "STUDENT" });
		await controller.verifyEmail({ userId: "u1", token: "tok" }, { headers: {}, cookies: { SignupProof: "proof" } } as never, response as never);
		expect(authService.verifyEmail).toHaveBeenCalledWith("u1", "tok", false, "proof");
	});

	it("selects the mobile reset-link flow from the platform header", async () => {
		authService.resetPassword.mockResolvedValue({ message: "generic" });

		await controller.forgotPassword(
			{ email: "ada@example.com" },
			{ headers: { platform: "mobile" } } as never
		);

		expect(authService.resetPassword).toHaveBeenCalledWith(
			"ada@example.com",
			true
		);
	});

	it("clears browser cookies after a successful password reset", async () => {
		authService.confirmResetPassword.mockResolvedValue({ message: "reset" });

		await controller.confirmPasswordReset(
			{ userId: "507f1f77bcf86cd799439011", token: "token", newPassword: "Password!1" },
			{ headers: {} } as never,
			response as never
		);

		expect(authService.clearAuthCookies).toHaveBeenCalledWith(response);
	});

	it("logout still authenticates from the Refresh cookie once the access token lapsed", async () => {
		const passport = require("passport");
		passport.use("jwt", { authenticate() { (this as any).fail(401); } });
		passport.use("jwt-refresh", { authenticate(req: any) {
			return req.cookies?.Refresh ? (this as any).success({ _id: "u1", authSessionId: "s1" }) : (this as any).fail(401);
		} });
		const [Guard] = Reflect.getMetadata("__guards__", AuthController.prototype.logout);
		const req: any = { headers: {}, cookies: { Refresh: "refresh-token" } };
		const ctx = { switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({}) }) };

		await expect(new Guard().canActivate(ctx)).resolves.toBe(true);
		expect(req.user).toEqual({ _id: "u1", authSessionId: "s1" });
	});

	it("rate-limits password changes like change-email, since each attempt checks the current password", () => {
		const handler = AuthController.prototype.changePassword;
		expect(Reflect.getMetadata("THROTTLER:LIMITauth", handler)).toBe(5);
		expect(Reflect.getMetadata("THROTTLER:TTLauth", handler)).toBe(60 * 60_000);
	});

	it.each(["changePassword", "requestEmailChange"] as const)(
		"%s stays blocked for the whole hour once the 5 tries are used",
		async method => {
			jest.useFakeTimers();
			const handler = AuthController.prototype[method];
			const [limit, ttl, block] = ["LIMIT", "TTL", "BLOCK_DURATION"].map(k => Reflect.getMetadata(`THROTTLER:${k}auth`, handler));
			const storage = new ThrottlerStorageService();
			const hit = () => storage.increment("user-1", ttl, limit, block, "auth");
			for (let i = 0; i < limit; i++) await hit();
			expect((await hit()).isBlocked).toBe(true);
			jest.advanceTimersByTime(5 * 60_000);
			expect((await hit()).isBlocked).toBe(true);
			storage.onApplicationShutdown();
			jest.useRealTimers();
		}
	);
	it("keeps every rate-limited route blocked for its whole window", () => {
		// The storage resets the count when a block ends, so a block shorter than ttl reopens the window early.
		for (const cls of [AuthController, UsersController, ContactController]) {
			for (const key of Object.getOwnPropertyNames(cls.prototype)) {
				const handler = cls.prototype[key];
				for (const name of ["default", "auth"]) {
					const ttl = Reflect.getMetadata("THROTTLER:TTL" + name, handler);
					if (ttl === undefined) continue;
					const block = Reflect.getMetadata("THROTTLER:BLOCK_DURATION" + name, handler) ?? ttl;
					// blockDuration 0 is a sliding window: nothing resets, so it is safe too.
					expect({ route: `${cls.name}.${key}`, block: block === 0 || block >= ttl }).toEqual({ route: `${cls.name}.${key}`, block: true });
				}
			}
		}
	});

	it.each(["signup", "confirmPasswordReset"] as const)("lets a shared IP (halls, CGNAT) use %s 10 times per 5 min, then waits only minutes, never an hour", async method => {
		jest.useFakeTimers();
		const handler = AuthController.prototype[method];
		const [limit, ttl, block] = ["LIMIT", "TTL", "BLOCK_DURATION"].map(k => Reflect.getMetadata(`THROTTLER:${k}auth`, handler));
		const storage = new ThrottlerStorageService();
		const hit = () => storage.increment("ip-1", ttl, limit, block, "auth");
		for (let i = 0; i < 10; i++) expect((await hit()).isBlocked).toBe(false);
		const blocked = await hit();
		expect(blocked.isBlocked).toBe(true);
		expect(blocked.timeToBlockExpire).toBeLessThanOrEqual(5 * 60);
		jest.advanceTimersByTime(5 * 60_000 + 1);
		expect((await hit()).isBlocked).toBe(false);
		storage.onApplicationShutdown();
		jest.useRealTimers();
	});

	describe("Google callback failures", () => {
		const run = (exception: unknown, state?: string) => {
			const redirect = jest.fn();
			const host = {
				switchToHttp: () => ({ getRequest: () => ({ query: { state } }), getResponse: () => ({ redirect }) })
			};
			new GoogleCallbackFilter({ getOrThrow: () => "https://seek.example" } as never).catch(exception, host as never);
			return redirect.mock.calls[0][0];
		};

		it("sends a cancelled or failed Google sign-in back to the landlord sign-in page", () => {
			expect(run(new UnauthorizedException(), "abc.LANDLORD_AGENCY")).toBe("https://seek.example/signin/landlord?error=google");
			expect(run(new Error("oauth"))).toBe("https://seek.example/signin/landlord?error=google");
		});

		it("returns a student flow to the student page", () => {
			expect(run(new UnauthorizedException(), "abc.STUDENT")).toBe("https://seek.example/signin/student?error=google");
		});

		it("says when the account is suspended", () => {
			expect(run(new ForbiddenException(SUSPENDED_ACCOUNT_MESSAGE), "abc.LANDLORD_AGENCY")).toBe("https://seek.example/signin/landlord?error=suspended");
			expect(run(new ForbiddenException("Google authentication is not enabled."))).toBe("https://seek.example/signin/landlord?error=google");
		});

		it("is wired on the callback route", () => {
			expect(Reflect.getMetadata("__exceptionFilters__", AuthController.prototype.googleAuthCallback)).toEqual([GoogleCallbackFilter]);
		});
	});
});

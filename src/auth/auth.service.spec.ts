import {
	BadRequestException,
	ConflictException,
	ForbiddenException,
	NotFoundException,
	UnauthorizedException
} from "@nestjs/common";
import { hash } from "bcryptjs";
import { createHash } from "node:crypto";
import { Types } from "mongoose";
import { AuthenticatedUser, AuthService, SUSPENDED_ACCOUNT_MESSAGE } from "./auth.service";
import { Role } from "./role.enum";
import { User } from "../users/users.schema";
import { UsersRepository } from "../users/users.repository";

const tokenHash = (value: string) =>
	createHash("sha256").update(value).digest("hex");

describe("AuthService", () => {
	let service: AuthService;
	let usersRepo: Record<string, jest.Mock>;
	let usersService: Record<string, jest.Mock>;
	let mailService: Record<string, jest.Mock>;
	let jwtService: { sign: jest.Mock };
	let config: Record<string, string | number | boolean>;

	const makeUser = (overrides: Partial<User> = {}) => ({
		_id: new Types.ObjectId(),
		name: "Student",
		email: "student@example.com",
		password: "password-hash",
		role: Role.STUDENT,
		isVerified: true,
		isGoogle: false,
		refreshSessions: [],
		documents: [],
		emailVerificationAttempts: 0,
		emailVerificationSendCount: 0,
		resetPasswordSendCount: 0,
		...overrides
	}) as User;

	beforeEach(() => {
		config = {
			NODE_ENV: "test",
			JWT_ACCESS_TOKEN_SECRET: "access-secret",
			JWT_REFRESH_TOKEN_SECRET: "refresh-secret",
			JWT_ACCESS_TOKEN_EXPIRATION_MS: 36_000_000_000,
			JWT_REFRESH_TOKEN_EXPIRATION_MS: 604_800_000,
			AUTH_BCRYPT_ROUNDS: 4,
			FRONTEND_URL: "https://seek.example",
			MOBILE_PASSWORD_RESET_URL: "seekapp://link/reset-password"
		};
		usersRepo = {
			create: jest.fn(),
			createPaswordless: jest.fn(),
			getUserByEmail: jest.fn(),
			getUserById: jest.fn(),
			addRefreshSession: jest.fn().mockResolvedValue(true),
			rotateRefreshSession: jest.fn().mockResolvedValue(true),
			removeRefreshSession: jest.fn().mockResolvedValue(undefined),
			clearRefreshSessions: jest.fn().mockResolvedValue(undefined),
			consumePasswordReset: jest.fn().mockResolvedValue(true),
			consumeEmailChange: jest.fn().mockResolvedValue("ok")
		};
		usersService = {
			updateUser: jest.fn().mockResolvedValue({})
		};
		mailService = {
			sendOtpEmail: jest.fn().mockResolvedValue(undefined),
			sendVerificationEmail: jest.fn().mockResolvedValue(undefined),
			sendResetPasswordEmail: jest.fn().mockResolvedValue(undefined),
			sendEmailChangeConfirmation: jest.fn().mockResolvedValue(undefined),
			sendEmailChangeNotice: jest.fn().mockResolvedValue(undefined)
		};
		jwtService = {
			sign: jest.fn().mockImplementation((_payload, options) =>
				options.secret === "access-secret" ? "access-token" : "refresh-token"
			)
		};
		const configService = {
			get: jest.fn((key: string) => config[key]),
			getOrThrow: jest.fn((key: string) => {
				if (config[key] === undefined) throw new Error(`Missing ${key}`);
				return config[key];
			})
		};

		service = new AuthService(
			usersRepo as never,
			usersService as never,
			configService as never,
			mailService as never,
			jwtService as never
		);
	});

	it("creates a normalized student account and requires verification by default", async () => {
		usersRepo.create.mockImplementation(async data => makeUser(data));

		const result = await service.signup({
			name: "  Ada  ",
			email: "  ADA@EXAMPLE.COM ",
			password: "Str0ng!Password"
		}, true);

		// Verification is on unless explicitly disabled, so a deployment that
		// forgets the flag does not silently accept unverified accounts.
		expect(result.verificationRequired).toBe(true);
		expect(usersRepo.create).toHaveBeenCalledWith(expect.objectContaining({
			name: "Ada",
			email: "ada@example.com",
			role: Role.STUDENT,
			isVerified: false
		}));
		expect(usersRepo.create.mock.calls[0][0].password).not.toBe("Str0ng!Password");
		expect(mailService.sendOtpEmail).toHaveBeenCalled();
	});

	it("skips verification only when the flag is explicitly disabled", async () => {
		config.AUTH_EMAIL_VERIFICATION_ENABLED = false;
		usersRepo.create.mockImplementation(async data => makeUser(data));

		const result = await service.signup({
			name: "Ada",
			email: "ada@example.com",
			password: "Str0ng!Password"
		}, true);

		expect(result.verificationRequired).toBe(false);
		expect(usersRepo.create).toHaveBeenCalledWith(expect.objectContaining({
			isVerified: true
		}));
		expect(mailService.sendOtpEmail).not.toHaveBeenCalled();
	});

	it("lets anyone sign up as a landlord", async () => {
		usersRepo.create.mockImplementation(async data => makeUser(data));

		const result = await service.signup({
			name: "Agency",
			email: "agency@example.com",
			password: "Str0ng!Password",
			role: Role.LANDLORD_AGENCY
		}, false);

		expect(result.verificationRequired).toBe(true);
		expect(usersRepo.create).toHaveBeenCalledWith(expect.objectContaining({
			role: Role.LANDLORD_AGENCY,
			isVerified: false
		}));
		expect(mailService.sendVerificationEmail).toHaveBeenCalled();
	});

	it("rejects privileged roles on public signup", async () => {
		await expect(service.signup({
			name: "Admin",
			email: "admin@example.com",
			password: "Str0ng!Password",
			role: Role.SUPERUSER
		}, false)).rejects.toBeInstanceOf(ForbiddenException);
		expect(usersRepo.create).not.toHaveBeenCalled();
	});

	it("stores a hashed five-digit OTP when verification is enabled", async () => {
		config.AUTH_EMAIL_VERIFICATION_ENABLED = true;
		jest.spyOn(service, "generateOtp").mockReturnValue("12345");
		usersRepo.create.mockImplementation(async data => makeUser(data));

		const result = await service.signup({
			name: "Ada",
			email: "ada@example.com",
			password: "Str0ng!Password"
		}, true);

		expect(result).toEqual({
			verificationRequired: true,
			userId: expect.any(String)
		});
		expect(usersRepo.create.mock.calls[0][0].otpVerificationCode)
			.toBe(tokenHash("12345"));
		expect(mailService.sendOtpEmail).toHaveBeenCalledWith(
			"ada@example.com",
			"12345"
		);
	});

	it("verifies the mobile OTP against the correct hashed field", async () => {
		config.AUTH_EMAIL_VERIFICATION_ENABLED = true;
		const pending = makeUser({
			isVerified: false,
			otpVerificationCode: tokenHash("12345"),
			emailVerificationToken: tokenHash("different-web-token"),
			emailVerificationTokenExpires: new Date(Date.now() + 60_000)
		});
		const verified = makeUser({ _id: pending._id, isVerified: true });
		usersRepo.getUserById
			.mockResolvedValueOnce(pending)
			.mockResolvedValueOnce(verified);

		await expect(service.verifyEmail(
			pending._id.toString(),
			"12345",
			true
		)).resolves.toBe(verified);
		expect(usersService.updateUser).toHaveBeenCalledWith(
			{ _id: pending._id },
			expect.objectContaining({
				$set: expect.objectContaining({ isVerified: true })
			})
		);
	});

	it("rejects an invalid OTP and records the failed attempt", async () => {
		config.AUTH_EMAIL_VERIFICATION_ENABLED = true;
		const pending = makeUser({
			isVerified: false,
			otpVerificationCode: tokenHash("12345"),
			emailVerificationTokenExpires: new Date(Date.now() + 60_000)
		});
		usersRepo.getUserById.mockResolvedValue(pending);

		await expect(service.verifyEmail(
			pending._id.toString(),
			"99999",
			true
		)).rejects.toBeInstanceOf(BadRequestException);
		expect(usersService.updateUser).toHaveBeenCalledWith(
			{ _id: pending._id, emailVerificationAttempts: { $not: { $gte: 5 } } },
			{ $inc: { emailVerificationAttempts: 1 } }
		);
	});

	it("does not let parallel guesses exceed the OTP attempt limit", async () => {
		config.AUTH_EMAIL_VERIFICATION_ENABLED = true;
		const pending = makeUser({
			isVerified: false,
			otpVerificationCode: tokenHash("54321"),
			emailVerificationTokenExpires: new Date(Date.now() + 60_000),
			emailVerificationAttempts: 4
		});
		usersRepo.getUserById.mockResolvedValue(pending);
		// Simulates Mongo applying the conditional $inc atomically on the stored counter.
		let storedAttempts = 4;
		usersService.updateUser.mockImplementation(async (filter, update) => {
			if (update.$inc) {
				if (storedAttempts >= filter.emailVerificationAttempts.$not.$gte) {
					throw new NotFoundException("User not found.");
				}
				storedAttempts += 1;
			}
			return {};
		});

		const guesses = ["00001", "00002", "00003", "00004", "00005", "00006", "00007", "00008", "54321"];
		const results = await Promise.allSettled(
			guesses.map(guess => service.verifyEmail(pending._id.toString(), guess, true))
		);

		expect(results.every(result => result.status === "rejected")).toBe(true);
		expect(storedAttempts).toBe(5);
		expect(usersService.updateUser).not.toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ $set: expect.objectContaining({ isVerified: true }) })
		);
	});

	it("resends a fresh hashed OTP with a new expiry", async () => {
		config.AUTH_EMAIL_VERIFICATION_ENABLED = true;
		jest.spyOn(service, "generateOtp").mockReturnValue("54321");
		const pending = makeUser({
			isVerified: false,
			emailVerificationLastSentAt: new Date(Date.now() - 120_000),
			emailVerificationWindowStartedAt: new Date(Date.now() - 120_000),
			emailVerificationSendCount: 1
		});
		usersRepo.getUserById.mockResolvedValue(pending);

		await expect(service.resendOtp(pending._id.toString(), true)).resolves.toEqual({
			message: "Verification code sent.",
			expiresInSeconds: 600
		});
		expect(usersService.updateUser).toHaveBeenCalledWith(
			{ _id: pending._id },
			expect.objectContaining({
				$set: expect.objectContaining({
					otpVerificationCode: tokenHash("54321"),
					emailVerificationTokenExpires: expect.any(Date),
					emailVerificationSendCount: 2
				})
			})
		);
		expect(mailService.sendOtpEmail).toHaveBeenCalledWith(
			pending.email,
			"54321"
		);
	});

	it("enforces the resend cooldown before issuing another OTP", async () => {
		config.AUTH_EMAIL_VERIFICATION_ENABLED = true;
		const pending = makeUser({
			isVerified: false,
			emailVerificationLastSentAt: new Date()
		});
		usersRepo.getUserById.mockResolvedValue(pending);

		await expect(service.resendOtp(pending._id.toString(), false)).rejects
			.toMatchObject({ status: 429 });
		expect(mailService.sendOtpEmail).not.toHaveBeenCalled();
		expect(mailService.sendVerificationEmail).not.toHaveBeenCalled();
	});

	it("resends a fresh hashed verification link on the web", async () => {
		config.AUTH_EMAIL_VERIFICATION_ENABLED = true;
		const pending = makeUser({ isVerified: false });
		usersRepo.getUserById.mockResolvedValue(pending);

		await expect(service.resendOtp(pending._id.toString(), false)).resolves
			.toMatchObject({ message: "Verification email sent." });
		const [email, rawToken, userId] = mailService.sendVerificationEmail.mock.calls[0];
		expect([email, userId]).toEqual([pending.email, pending._id.toString()]);
		expect(usersService.updateUser).toHaveBeenCalledWith(
			{ _id: pending._id },
			expect.objectContaining({
				$set: expect.objectContaining({ emailVerificationToken: tokenHash(rawToken) }),
				$unset: { otpVerificationCode: 1 }
			})
		);
		expect(mailService.sendOtpEmail).not.toHaveBeenCalled();
	});

	it("refuses sign-in and refresh to a suspended account with the suspension message", async () => {
		const password = await hash("Str0ng!Password", 4);
		const suspended = makeUser({ password, suspendedAt: new Date() });
		usersRepo.getUserByEmail.mockResolvedValue(suspended);
		await expect(service.verifyUser("student@example.com", "Str0ng!Password"))
			.rejects.toThrow(new ForbiddenException(SUSPENDED_ACCOUNT_MESSAGE));

		usersRepo.getUserById.mockResolvedValue({
			...suspended,
			refreshSessions: [{ sessionId: "s1", tokenHash: tokenHash("refresh"), expiresAt: new Date(Date.now() + 60_000) }]
		});
		await expect(service.verifyUserRefreshToken("refresh", suspended._id.toString(), "s1"))
			.rejects.toBeInstanceOf(ForbiddenException);
	});

	it("blocks login for an unverified account unless the flag is disabled", async () => {
		const password = await hash("Str0ng!Password", 4);
		usersRepo.getUserByEmail.mockResolvedValue(makeUser({
			password,
			isVerified: false
		}));

		await expect(service.verifyUser(
			"STUDENT@EXAMPLE.COM",
			"Str0ng!Password"
		)).rejects.toBeInstanceOf(UnauthorizedException);
		config.AUTH_EMAIL_VERIFICATION_ENABLED = false;
		await expect(service.verifyUser(
			"student@example.com",
			"Str0ng!Password"
		)).resolves.toBeDefined();
	});

	it("creates a per-device session and caps an unsafe access-token lifetime", async () => {
		const user = makeUser();
		const tokens = await service.login(user, {} as never, true);

		expect(tokens).toEqual({
			access_token: "access-token",
			refresh_token: "refresh-token"
		});
		expect(jwtService.sign).toHaveBeenCalledWith(
			expect.objectContaining({
				userId: user._id.toString(),
				sessionId: expect.any(String)
			}),
			expect.objectContaining({ expiresIn: "900000ms" })
		);
		expect(usersRepo.addRefreshSession).toHaveBeenCalledWith(
			user._id.toString(),
			expect.objectContaining({ tokenHash: tokenHash("refresh-token") }),
			10
		);
	});

	it("rotates only the refresh session that presented the token", async () => {
		const rawRefreshToken = "old-refresh-token";
		const session = {
			sessionId: "session-a",
			tokenHash: tokenHash(rawRefreshToken),
			expiresAt: new Date(Date.now() + 60_000),
			createdAt: new Date(),
			lastUsedAt: new Date()
		};
		const user = makeUser({ refreshSessions: [session] });
		usersRepo.getUserById.mockResolvedValue(user);

		const authenticated = await service.verifyUserRefreshToken(
			rawRefreshToken,
			user._id.toString(),
			session.sessionId
		);
		await service.login(authenticated, {} as never, true);

		expect(usersRepo.rotateRefreshSession).toHaveBeenCalledWith(
			user._id.toString(),
			"session-a",
			session.tokenHash,
			tokenHash("refresh-token"),
			expect.any(Date)
		);
		expect(usersRepo.addRefreshSession).not.toHaveBeenCalled();
	});

	it("rejects a refresh-token reuse when atomic rotation loses the race", async () => {
		usersRepo.rotateRefreshSession.mockResolvedValue(false);
		const user = Object.assign(makeUser(), {
			authSessionId: "session-a",
			refreshTokenHash: tokenHash("old-refresh-token")
		}) as AuthenticatedUser;

		await expect(service.login(user, {} as never, true)).rejects
			.toBeInstanceOf(UnauthorizedException);
	});

	it("revokes the session when an already-rotated refresh token is replayed", async () => {
		const session = {
			sessionId: "session-a",
			tokenHash: tokenHash("r3"),
			previousTokenHash: tokenHash("r2"),
			expiresAt: new Date(Date.now() + 60_000),
			createdAt: new Date(),
			lastUsedAt: new Date()
		};
		const user = makeUser({ refreshSessions: [session] });
		usersRepo.getUserById.mockResolvedValue(user);
		const userId = user._id.toString();

		// The token rotated out a moment ago: a concurrent tab, not a replay.
		await expect(service.verifyUserRefreshToken("r2", userId, "session-a"))
			.rejects.toBeInstanceOf(UnauthorizedException);
		expect(usersRepo.removeRefreshSession).not.toHaveBeenCalled();

		// An older token of the chain is a replay: the session (and the stolen chain) ends.
		await expect(service.verifyUserRefreshToken("r1", userId, "session-a"))
			.rejects.toBeInstanceOf(UnauthorizedException);
		expect(usersRepo.removeRefreshSession).toHaveBeenCalledWith(userId, "session-a");

		// Past the grace window even the previous token counts as a replay.
		usersRepo.removeRefreshSession.mockClear();
		session.lastUsedAt = new Date(Date.now() - 60_000);
		await expect(service.verifyUserRefreshToken("r2", userId, "session-a"))
			.rejects.toBeInstanceOf(UnauthorizedException);
		expect(usersRepo.removeRefreshSession).toHaveBeenCalledWith(userId, "session-a");
	});

	it("returns the userId on the unverified-login 401 so the app can resend the OTP", async () => {
		config.AUTH_EMAIL_VERIFICATION_ENABLED = true;
		const user = makeUser({ isVerified: false }) as AuthenticatedUser;

		await expect(service.login(user, {} as never, true)).rejects
			.toMatchObject({
				status: 401,
				response: {
					message: "Email verification is required.",
					userId: user._id.toString()
				}
			});
	});

	it("returns the same forgot-password response for an unknown account", async () => {
		usersRepo.getUserByEmail.mockResolvedValue(null);

		await expect(service.resetPassword("missing@example.com", true)).resolves
			.toEqual({
				message: "If an account exists, a password reset link has been sent."
			});
		expect(mailService.sendResetPasswordEmail).not.toHaveBeenCalled();
	});

	it("stores a hashed reset token and sends a mobile deep link", async () => {
		const user = makeUser();
		usersRepo.getUserByEmail.mockResolvedValue(user);

		await service.resetPassword(user.email, true);

		const storedHash = usersService.updateUser.mock.calls[0][1].$set
			.resetPasswordToken;
		expect(storedHash).toMatch(/^[a-f0-9]{64}$/);
		const link = mailService.sendResetPasswordEmail.mock.calls[0][1];
		expect(link).toContain("seekapp://link/reset-password?token=");
		expect(link).toContain(`&userId=${user._id.toString()}`);
		expect(link).not.toContain(storedHash);
	});

	it("sends a reset link to a password account that also signed in with Google, but not to a Google-only one", async () => {
		usersRepo.getUserByEmail.mockResolvedValue(makeUser({ isGoogle: true, password: undefined as never }));
		await service.resetPassword("google-only@example.com", true);
		expect(mailService.sendResetPasswordEmail).not.toHaveBeenCalled();

		const linked = makeUser({ isGoogle: true });
		usersRepo.getUserByEmail.mockResolvedValue(linked);
		await service.resetPassword(linked.email, true);
		expect(mailService.sendResetPasswordEmail).toHaveBeenCalledTimes(1);
	});

	it("atomically consumes a reset token and revokes all refresh sessions", async () => {
		const rawToken = "raw-reset-token";
		const user = makeUser({
			resetPasswordToken: tokenHash(rawToken),
			resetPasswordExpires: new Date(Date.now() + 60_000)
		});
		usersRepo.getUserById.mockResolvedValue(user);

		await expect(service.confirmResetPassword(
			user._id.toString(),
			rawToken,
			"An0ther!Password"
		)).resolves.toEqual({ message: "Password successfully reset." });
		expect(usersRepo.consumePasswordReset).toHaveBeenCalledWith(
			user._id.toString(),
			user.resetPasswordToken,
			expect.any(String),
			false
		);
	});

	it("drops the team on reset when the account never proved its address", async () => {
		const rawToken = "raw-reset-token";
		const user = makeUser({
			isVerified: false,
			resetPasswordToken: tokenHash(rawToken),
			resetPasswordExpires: new Date(Date.now() + 60_000)
		});
		usersRepo.getUserById.mockResolvedValue(user);

		await service.confirmResetPassword(user._id.toString(), rawToken, "An0ther!Password");
		expect(usersRepo.consumePasswordReset).toHaveBeenCalledWith(
			user._id.toString(),
			user.resetPasswordToken,
			expect.any(String),
			true
		);
	});

	it("changes a password and clears every session", async () => {
		const user = makeUser({ password: await hash("Old!Password1", 4) });

		await service.changePassword(user, {
			currentPassword: "Old!Password1",
			newPassword: "New!Password2"
		});

		expect(usersService.updateUser).toHaveBeenCalledWith(
			{ _id: user._id },
			expect.objectContaining({
				$set: expect.objectContaining({ refreshSessions: [], pushTokens: [] }),
				$unset: {
					resetPasswordToken: 1,
					resetPasswordExpires: 1,
					pendingEmail: 1,
					pendingEmailToken: 1,
					pendingEmailExpires: 1
				}
			})
		);
	});

	describe("a pending email change dies with the password", () => {
		const emailToken = "f".repeat(64);
		const resetToken = "raw-reset-token";
		// Applies a Mongo $set/$unset to the in-memory user, so getUserById sees the result.
		const apply = (user: User, update: { $set?: object; $unset?: Record<string, 1> }) => {
			Object.assign(user, update.$set);
			for (const key of Object.keys(update.$unset ?? {})) delete (user as never as Record<string, unknown>)[key];
		};
		const pendingChange = () => ({
			pendingEmail: "attacker@example.test",
			pendingEmailToken: tokenHash(emailToken),
			pendingEmailExpires: new Date(Date.now() + 60_000)
		});

		it("refuses the confirmation token after PATCH /auth/password", async () => {
			const user = makeUser({ password: await hash("Old!Password1", 4), ...pendingChange() });
			usersRepo.getUserById.mockResolvedValue(user);
			usersService.updateUser.mockImplementation(async (_q, update) => apply(user, update));

			await service.changePassword(user, { currentPassword: "Old!Password1", newPassword: "New!Password2" });

			await expect(service.confirmEmailChange(user._id.toString(), emailToken)).rejects.toBeInstanceOf(BadRequestException);
			expect(usersRepo.consumeEmailChange).not.toHaveBeenCalled();
		});

		it("refuses the confirmation token after a password reset", async () => {
			const user = makeUser({
				...pendingChange(),
				resetPasswordToken: tokenHash(resetToken),
				resetPasswordExpires: new Date(Date.now() + 60_000)
			});
			usersRepo.getUserById.mockResolvedValue(user);
			// The real repository builds the update; the fake model applies it.
			const findOneAndUpdate = jest.fn(async (_q, update) => (apply(user, update), user));
			const repo = new UsersRepository({ findOneAndUpdate } as never);
			usersRepo.consumePasswordReset.mockImplementation((...args: Parameters<UsersRepository["consumePasswordReset"]>) => repo.consumePasswordReset(...args));

			await service.confirmResetPassword(user._id.toString(), resetToken, "An0ther!Password");

			await expect(service.confirmEmailChange(user._id.toString(), emailToken)).rejects.toBeInstanceOf(BadRequestException);
			expect(usersRepo.consumeEmailChange).not.toHaveBeenCalled();
		});
	});

	it("logs out only the current device session", async () => {
		const user = Object.assign(makeUser(), {
			authSessionId: "session-a"
		}) as AuthenticatedUser;

		await service.logout(user, {} as never, true);

		expect(usersRepo.removeRefreshSession).toHaveBeenCalledWith(
			user._id.toString(),
			"session-a"
		);
		expect(usersRepo.clearRefreshSessions).not.toHaveBeenCalled();
	});
	describe("email change", () => {
		const CURRENT_PASSWORD = "Str0ng!Password";

		async function userWithPassword(overrides: Partial<User> = {}) {
			return makeUser({
				password: await hash(CURRENT_PASSWORD, 4),
				...overrides
			});
		}

		it("stores only a hashed token and mails both addresses", async () => {
			const user = await userWithPassword();
			usersRepo.getUserByEmail.mockResolvedValue(null);

			await service.requestEmailChange(user, {
				currentPassword: CURRENT_PASSWORD,
				newEmail: "  NEW@Example.COM "
			});

			const [, update] = usersService.updateUser.mock.calls[0];
			expect(update.$set.pendingEmail).toBe("new@example.com");
			// The raw token must never be persisted.
			const rawToken = mailService.sendEmailChangeConfirmation.mock.calls[0][1];
			expect(update.$set.pendingEmailToken).toBe(tokenHash(rawToken));
			expect(update.$set.pendingEmailToken).not.toBe(rawToken);
			// The existing address is told, so the real owner learns about it.
			expect(mailService.sendEmailChangeNotice).toHaveBeenCalledWith(
				user.email,
				"new@example.com"
			);
		});

		it("requires the current password, so a borrowed session is not enough", async () => {
			const user = await userWithPassword();
			usersRepo.getUserByEmail.mockResolvedValue(null);

			await expect(service.requestEmailChange(user, {
				currentPassword: "wrong-password",
				newEmail: "new@example.com"
			})).rejects.toBeInstanceOf(UnauthorizedException);
			expect(usersService.updateUser).not.toHaveBeenCalled();
			expect(mailService.sendEmailChangeConfirmation).not.toHaveBeenCalled();
		});

		it("refuses an address already in use", async () => {
			const user = await userWithPassword();
			usersRepo.getUserByEmail.mockResolvedValue(makeUser());

			await expect(service.requestEmailChange(user, {
				currentPassword: CURRENT_PASSWORD,
				newEmail: "taken@example.com"
			})).rejects.toBeInstanceOf(ConflictException);
			expect(mailService.sendEmailChangeConfirmation).not.toHaveBeenCalled();
		});

		it("enforces the resend cooldown", async () => {
			const user = await userWithPassword({
				pendingEmailLastSentAt: new Date()
			});
			usersRepo.getUserByEmail.mockResolvedValue(null);

			await expect(service.requestEmailChange(user, {
				currentPassword: CURRENT_PASSWORD,
				newEmail: "new@example.com"
			})).rejects.toMatchObject({ status: 429 });
		});

		it("refuses to move a Google account with no password", async () => {
			const user = makeUser({ isGoogle: true, password: undefined as never });

			await expect(service.requestEmailChange(user, {
				currentPassword: "",
				newEmail: "new@example.com"
			})).rejects.toBeInstanceOf(BadRequestException);
		});

		it("confirms only with a token matching the stored digest", async () => {
			const rawToken = "f".repeat(64);
			usersRepo.getUserById.mockResolvedValue(makeUser({
				pendingEmail: "new@example.com",
				pendingEmailToken: tokenHash(rawToken),
				pendingEmailExpires: new Date(Date.now() + 60_000)
			}));

			await expect(
				service.confirmEmailChange("user-1", rawToken)
			).resolves.toMatchObject({ message: expect.any(String) });
			expect(usersRepo.consumeEmailChange).toHaveBeenCalledWith(
				"user-1",
				tokenHash(rawToken),
				"new@example.com"
			);
		});

		it("rejects a wrong or expired confirmation token", async () => {
			const rawToken = "f".repeat(64);
			usersRepo.getUserById.mockResolvedValue(makeUser({
				pendingEmail: "new@example.com",
				pendingEmailToken: tokenHash(rawToken),
				pendingEmailExpires: new Date(Date.now() + 60_000)
			}));

			await expect(
				service.confirmEmailChange("user-1", "e".repeat(64))
			).rejects.toBeInstanceOf(BadRequestException);

			usersRepo.getUserById.mockResolvedValue(makeUser({
				pendingEmail: "new@example.com",
				pendingEmailToken: tokenHash(rawToken),
				pendingEmailExpires: new Date(Date.now() - 1)
			}));
			await expect(
				service.confirmEmailChange("user-1", rawToken)
			).rejects.toBeInstanceOf(BadRequestException);
			expect(usersRepo.consumeEmailChange).not.toHaveBeenCalled();
		});

		it("surfaces a conflict when the address is claimed before confirmation", async () => {
			const rawToken = "f".repeat(64);
			usersRepo.getUserById.mockResolvedValue(makeUser({
				pendingEmail: "new@example.com",
				pendingEmailToken: tokenHash(rawToken),
				pendingEmailExpires: new Date(Date.now() + 60_000)
			}));
			usersRepo.consumeEmailChange.mockResolvedValue("conflict");

			await expect(
				service.confirmEmailChange("user-1", rawToken)
			).rejects.toBeInstanceOf(ConflictException);
		});
	});

	describe("Google linking", () => {
		it("creates a new account with the requested role but never changes an existing one", async () => {
			usersRepo.getUserByEmail.mockResolvedValueOnce(null);
			usersRepo.createPaswordless.mockResolvedValue(makeUser({ role: Role.LANDLORD_AGENCY }));
			await service.createGoogleUser({ email: "new@example.com", name: "New" } as never, Role.LANDLORD_AGENCY);
			expect(usersRepo.createPaswordless).toHaveBeenCalledWith(expect.objectContaining({ role: Role.LANDLORD_AGENCY }));

			const student = makeUser({ isGoogle: true });
			usersRepo.getUserByEmail.mockResolvedValueOnce(student);
			await expect(service.createGoogleUser({ email: student.email, name: "S" } as never, Role.LANDLORD_AGENCY))
				.resolves.toBe(student);
			expect(usersRepo.createPaswordless).toHaveBeenCalledTimes(1);
			expect(usersService.updateUser).not.toHaveBeenCalled();
		});

		it("drops a squatter's password and sessions when linking an unverified account", async () => {
			const squatted = makeUser({ isVerified: false, refreshSessions: [{ sessionId: "s" } as never] });
			usersRepo.getUserByEmail.mockResolvedValue(squatted);
			usersRepo.getUserById.mockResolvedValue({ ...squatted, isGoogle: true, isVerified: true });

			await service.createGoogleUser({ email: squatted.email, name: "Victim" } as never);

			expect(usersService.updateUser).toHaveBeenCalledWith(
				{ _id: squatted._id },
				{
					$set: { isGoogle: true, isVerified: true, role: Role.STUDENT, refreshSessions: [], pushTokens: [], team: [] },
					$unset: { password: 1, pendingEmail: 1, pendingEmailToken: 1, pendingEmailExpires: 1 }
				}
			);
		});

		it("keeps a verified landlord's team when e-mail verification is off", async () => {
			config.AUTH_EMAIL_VERIFICATION_ENABLED = false;
			const owner = makeUser({ isVerified: true, team: [{ user: "member" }] as never });
			usersRepo.getUserByEmail.mockResolvedValue(owner);
			usersRepo.getUserById.mockResolvedValue(owner);

			await service.createGoogleUser({ email: owner.email, name: "Owner" } as never);

			expect(usersService.updateUser).toHaveBeenCalledWith(
				{ _id: owner._id },
				{ $set: { isGoogle: true, isVerified: true } }
			);
		});

		it("keeps the password of an already verified account", async () => {
			const owner = makeUser({ isVerified: true });
			usersRepo.getUserByEmail.mockResolvedValue(owner);
			usersRepo.getUserById.mockResolvedValue(owner);

			await service.createGoogleUser({ email: owner.email, name: "Owner" } as never);

			expect(usersService.updateUser).toHaveBeenCalledWith(
				{ _id: owner._id },
				{ $set: { isGoogle: true, isVerified: true } }
			);
		});

		it("gives an unverified (squatted) account the role this Google sign-in asked for", async () => {
			const squatted = makeUser({ isVerified: false, role: Role.STUDENT });
			usersRepo.getUserByEmail.mockResolvedValue(squatted);
			usersRepo.getUserById.mockResolvedValue({ ...squatted, role: Role.LANDLORD_AGENCY, isVerified: true });

			await service.createGoogleUser({ email: squatted.email, name: "Victim" } as never, Role.LANDLORD_AGENCY);

			expect(usersService.updateUser.mock.calls[0][1].$set.role).toBe(Role.LANDLORD_AGENCY);
		});
	});

	describe("signup over an existing address", () => {
		const body = { name: "Attacker", email: "owner@example.com", password: "Str0ng!Password", role: Role.LANDLORD_AGENCY };
		beforeEach(() => {
			usersRepo.create.mockRejectedValue(new ConflictException("Email already in use."));
			jest.spyOn(service, "resetPassword").mockResolvedValue({ message: "ok" });
		});

		it("never overwrites an unverified account: emails the owner a reset link and answers 409", async () => {
			usersRepo.getUserByEmail.mockResolvedValue(makeUser({ email: body.email, isVerified: false, role: Role.STUDENT }));

			await expect(service.signup(body, true)).rejects.toThrow(
				"This email is waiting for verification. We've emailed you a link to set your password and finish signing up."
			);
			expect(service.resetPassword).toHaveBeenCalledTimes(1);
			expect(service.resetPassword).toHaveBeenCalledWith(body.email, true);
			expect(usersService.updateUser).not.toHaveBeenCalled();
			expect(mailService.sendVerificationEmail).not.toHaveBeenCalled();
			expect(mailService.sendOtpEmail).not.toHaveBeenCalled();
		});

		it("takeover: the owner clicking a squatter's verify link never verifies the squatter's password", async () => {
			// Squatter signs up on the web with the owner's address and their own password.
			usersRepo.create.mockImplementationOnce(async data => makeUser(data));
			const signup = await service.signup(body, false);
			const squatted = usersRepo.create.mock.calls[0][0];
			const link = mailService.sendVerificationEmail.mock.calls[0][1];
			expect(signup).toEqual(expect.objectContaining({ browserProof: expect.any(String) }));
			usersRepo.getUserById.mockResolvedValue(makeUser({ ...squatted, isVerified: false }));

			// The owner opens the link in their own browser (no SignupProof cookie).
			await expect(service.verifyEmail("u1", link, false)).rejects.toBeInstanceOf(ConflictException);
			expect(usersService.updateUser).not.toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ $set: expect.objectContaining({ isVerified: true }) })
			);
			expect(service.resetPassword).toHaveBeenCalledWith(body.email, false);

			// A wrong cookie is no better; the signup browser's own cookie verifies.
			await expect(service.verifyEmail("u1", link, false, "forged")).rejects.toBeInstanceOf(ConflictException);
			await service.verifyEmail("u1", link, false, (signup as { browserProof: string }).browserProof);
			expect(usersService.updateUser).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ $set: expect.objectContaining({ isVerified: true }) })
			);
		});

		it("keeps the original 409 for a verified account", async () => {
			usersRepo.getUserByEmail.mockResolvedValue(makeUser({ email: body.email, isVerified: true }));

			await expect(service.signup(body, false)).rejects.toThrow("Email already in use.");
			expect(service.resetPassword).not.toHaveBeenCalled();
		});
	});
});

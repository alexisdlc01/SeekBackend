import { TeamScope } from "../users/types/team-scope";
import {
	BadRequestException,
	ConflictException,
	ForbiddenException,
	HttpException,
	HttpStatus,
	Injectable,
	NotFoundException,
	UnauthorizedException
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { compare, hash } from "bcryptjs";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { Response } from "express";
import UsersService from "../users/users.service";
import { RefreshSession, User } from "../users/users.schema";
import { UsersRepository } from "../users/users.repository";
import { CreateUserDto } from "../users/dto/create-user.dto";
import { ChangePasswordDto } from "./dto/change-password.dto";
import { ChangeEmailDto } from "./dto/change-email.dto";
import { GoogleUserDto } from "./dto/google-user.dto";
import { MailService } from "./mail.service";
import { Role } from "./role.enum";
import { TokenPayload } from "./token-payload.interface";

const ACCESS_TOKEN_TTL_MS = 15 * 60 * 1000;
const MAX_ACCESS_TOKEN_TTL_MS = 15 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const REFRESH_REUSE_GRACE_MS = 10 * 1000;
export const SUSPENDED_ACCOUNT_MESSAGE =
	"Your Seek account is suspended after reports from other users. Contact Seek support if you think this is a mistake.";
const GENERIC_RESET_RESPONSE =
	"If an account exists, a password reset link has been sent.";

/** Set on a landlord's team member: whose account they help run, and how. */
export type TeamMembership = { owner: User; scopes: TeamScope[] };

export type AuthenticatedUser = User & {
	authSessionId?: string;
	refreshTokenHash?: string;
	teamMembership?: TeamMembership;
	/** Public summary for /auth/currentUser. */
	teamOf?: { ownerId: string; ownerName: string; scopes: TeamScope[] } | null;
};

export const SIGNUP_PROOF_COOKIE = "SignupProof";

type SignupResult =
	| { verificationRequired: true; userId: string; browserProof?: string }
	| { verificationRequired: false; user: User };

@Injectable()
export class AuthService {
	constructor(
		private readonly usersRepo: UsersRepository,
		private readonly usersService: UsersService,
		private readonly configService: ConfigService,
		private readonly mailService: MailService,
		private readonly jwtService: JwtService
	) { }

	generateOtp() {
		return randomInt(10000, 100000).toString();
	}

	async signup(body: CreateUserDto, isMobile: boolean): Promise<SignupResult> {
		const role = body.role ?? Role.STUDENT;
		// Anyone may open a student or landlord account; never SUPERUSER.
		if (role !== Role.STUDENT && role !== Role.LANDLORD_AGENCY) {
			throw new ForbiddenException(
				"Public signup is only available for student and landlord accounts."
			);
		}

		const verificationRequired = this.isEmailVerificationEnabled();
		const now = new Date();
		const expiresAt = new Date(now.getTime() + this.verificationTtlMs());
		const password = await hash(body.password, this.bcryptRounds());
		const createData: Pick<User, "email" | "name"> & Partial<User> = {
			name: body.name.trim(),
			email: this.normalizeEmail(body.email),
			password,
			role,
			isVerified: !verificationRequired,
			profilePicUrl: body.imageUrl
		};

		let verificationSecret: string | undefined;
		let browserProof: string | undefined;
		if (verificationRequired) {
			verificationSecret = isMobile
				? this.generateOtp()
				: randomBytes(32).toString("hex");
			// The web link only opens a session in the browser that chose the password (see verifyEmail).
			browserProof = isMobile ? undefined : randomBytes(32).toString("hex");

			Object.assign(createData, {
				emailVerificationTokenExpires: expiresAt,
				emailVerificationAttempts: 0,
				emailVerificationLastSentAt: now,
				emailVerificationWindowStartedAt: now,
				emailVerificationSendCount: 1,
				...(isMobile
					? { otpVerificationCode: this.hashToken(verificationSecret) }
					: {
						emailVerificationToken: this.hashToken(verificationSecret),
						emailVerificationBrowser: this.hashToken(browserProof!)
					})
			});
		}

		const newUser = await this.usersRepo.create(createData).catch(async error => {
			if (!(error instanceof ConflictException) || !verificationRequired) throw error;
			const existing = await this.usersRepo.getUserByEmail(createData.email);
			if (!existing || existing.isVerified) throw error;
			// Never overwrite an unverified account (a second signup could hijack an in-flight one); the mailbox
			// owner proves it with a reset link, which verifies the account and drops a squatter's sessions.
			await this.resetPassword(createData.email, isMobile);
			throw new ConflictException(
				"This email is waiting for verification. We've emailed you a link to set your password and finish signing up."
			);
		});
		if (!newUser) {
			throw new BadRequestException("Unable to create user.");
		}

		if (!verificationRequired) {
			return { verificationRequired: false, user: newUser };
		}

		if (isMobile) {
			await this.mailService.sendOtpEmail(newUser.email, verificationSecret!);
		} else {
			await this.mailService.sendVerificationEmail(
				newUser.email,
				verificationSecret!,
				newUser._id.toString()
			);
		}

		return {
			verificationRequired: true,
			userId: newUser._id.toString(),
			browserProof
		};
	}

	async login(user: AuthenticatedUser, response: Response, isMobile: boolean) {
		this.assertCanAuthenticate(user);

		const accessTokenTtl = this.accessTokenTtlMs();
		const refreshTokenTtl = this.refreshTokenTtlMs();
		const expiresAccessToken = new Date(Date.now() + accessTokenTtl);
		const expiresRefreshToken = new Date(Date.now() + refreshTokenTtl);
		const sessionId = user.authSessionId ?? randomBytes(16).toString("hex");
		const tokenPayload: TokenPayload = {
			userId: user._id.toString(),
			sessionId
		};

		const accessToken = this.jwtService.sign(tokenPayload, {
			secret: this.configService.getOrThrow("JWT_ACCESS_TOKEN_SECRET"),
			expiresIn: `${accessTokenTtl}ms`,
			jwtid: randomBytes(16).toString("hex")
		});
		const refreshToken = this.jwtService.sign(tokenPayload, {
			secret: this.configService.getOrThrow("JWT_REFRESH_TOKEN_SECRET"),
			expiresIn: `${refreshTokenTtl}ms`,
			jwtid: randomBytes(16).toString("hex")
		});
		const refreshTokenHash = this.hashToken(refreshToken);

		if (user.authSessionId) {
			if (!user.refreshTokenHash) {
				throw new UnauthorizedException("Refresh token is not valid.");
			}

			const rotated = await this.usersRepo.rotateRefreshSession(
				user._id.toString(),
				sessionId,
				user.refreshTokenHash,
				refreshTokenHash,
				expiresRefreshToken
			);
			if (!rotated) {
				throw new UnauthorizedException("Refresh token has already been used.");
			}
		} else {
			const session: RefreshSession = {
				sessionId,
				tokenHash: refreshTokenHash,
				expiresAt: expiresRefreshToken,
				createdAt: new Date(),
				lastUsedAt: new Date()
			};
			const stored = await this.usersRepo.addRefreshSession(
				user._id.toString(),
				session,
				this.maxRefreshSessions()
			);
			if (!stored) {
				throw new UnauthorizedException("Unable to create a session.");
			}
		}

		if (!isMobile) {
			this.setAuthCookies(
				response,
				accessToken,
				refreshToken,
				expiresAccessToken,
				expiresRefreshToken
			);
			return;
		}

		return {
			access_token: accessToken,
			refresh_token: refreshToken
		};
	}

	async verifyUser(email: string, password: string) {
		const user = await this.usersRepo.getUserByEmail(this.normalizeEmail(email));
		if (!user?.password) {
			throw new UnauthorizedException("Credentials are not valid.");
		}

		const authenticated = await compare(password, user.password);
		if (!authenticated) {
			throw new UnauthorizedException("Credentials are not valid.");
		}

		this.assertCanAuthenticate(user);
		return user;
	}

	async verifyUserRefreshToken(
		refreshToken: string | undefined,
		userId: string,
		sessionId: string | undefined
	) {
		if (!refreshToken || !sessionId) {
			throw new UnauthorizedException("Refresh token is not valid.");
		}

		const user = await this.usersRepo.getUserById(userId);
		const session = user?.refreshSessions?.find(
			candidate => candidate.sessionId === sessionId
		);
		if (!user || !session || session.expiresAt <= new Date()) {
			throw new UnauthorizedException("Refresh token is not valid.");
		}
		if (!this.tokensMatch(refreshToken, session.tokenHash)) {
			// An already-rotated token is a replay: end the session so a stolen chain dies too.
			// Only the token rotated out in the last few seconds is spared (two tabs refreshing at once).
			const concurrentRefresh =
				!!session.previousTokenHash &&
				this.tokensMatch(refreshToken, session.previousTokenHash) &&
				Date.now() - new Date(session.lastUsedAt).getTime() < REFRESH_REUSE_GRACE_MS;
			if (!concurrentRefresh) {
				await this.usersRepo.removeRefreshSession(userId, sessionId);
			}
			throw new UnauthorizedException("Refresh token is not valid.");
		}

		this.assertCanAuthenticate(user);
		return Object.assign(user, {
			authSessionId: sessionId,
			refreshTokenHash: session.tokenHash
		}) as AuthenticatedUser;
	}

	async verifyEmail(id: string, token: string, isMobile: boolean, browserProof?: string) {
		if (!this.isEmailVerificationEnabled()) {
			throw new BadRequestException("Email verification is currently disabled.");
		}

		const user = await this.usersRepo.getUserById(id);
		if (!user) {
			throw new BadRequestException("Invalid verification request.");
		}
		if (user.isVerified) {
			throw new BadRequestException("Email address is already verified.");
		}

		const storedToken = isMobile
			? user.otpVerificationCode
			: user.emailVerificationToken;
		if (
			!storedToken ||
			!user.emailVerificationTokenExpires ||
			user.emailVerificationTokenExpires <= new Date()
		) {
			throw new BadRequestException("Verification code is invalid or expired.");
		}

		const maximumAttempts = this.verificationMaxAttempts();
		const tooManyAttempts = new BadRequestException(
			"Too many verification attempts. Request a new code."
		);
		if ((user.emailVerificationAttempts ?? 0) >= maximumAttempts) {
			throw tooManyAttempts;
		}
		// Count the attempt atomically before comparing, so parallel guesses cannot all slip under the limit.
		await this.usersService.updateUser(
			{ _id: user._id, emailVerificationAttempts: { $not: { $gte: maximumAttempts } } },
			{ $inc: { emailVerificationAttempts: 1 } }
		).catch(error => {
			throw error instanceof NotFoundException ? tooManyAttempts : error;
		});

		if (!this.tokensMatch(token, storedToken)) {
			if ((user.emailVerificationAttempts ?? 0) + 1 >= maximumAttempts) {
				await this.usersService.updateUser(
					{ _id: user._id },
					{
						$unset: {
							emailVerificationToken: 1,
							otpVerificationCode: 1,
							emailVerificationTokenExpires: 1
						}
					}
				);
			}
			throw new BadRequestException("Verification code is invalid or expired.");
		}

		// A link proves the mailbox, not who chose the password: anyone can sign up with
		// someone else's address, and the owner may click the mail. Opened outside the
		// signup browser, the owner sets their own password instead (reset link), so a
		// squatter's password never survives on an account the owner uses. The mobile OTP
		// is typed on the signup screen itself, so it keeps verifying directly.
		const sameBrowser = Boolean(
			browserProof &&
			user.emailVerificationBrowser &&
			this.tokensMatch(browserProof, user.emailVerificationBrowser)
		);
		if (!isMobile && !sameBrowser) {
			await this.resetPassword(user.email, false);
			throw new ConflictException(
				"To finish signing up, open this link in the browser you signed up in, or use the link we've just emailed you to set your password."
			);
		}

		await this.usersService.updateUser(
			{ _id: user._id },
			{
				$set: {
					isVerified: true,
					emailVerificationAttempts: 0
				},
				$unset: {
					emailVerificationToken: 1,
					otpVerificationCode: 1,
					emailVerificationBrowser: 1,
					emailVerificationTokenExpires: 1,
					emailVerificationLastSentAt: 1,
					emailVerificationWindowStartedAt: 1,
					emailVerificationSendCount: 1
				}
			}
		);

		const verifiedUser = await this.usersRepo.getUserById(id);
		if (!verifiedUser) {
			throw new BadRequestException("Invalid verification request.");
		}
		return verifiedUser;
	}

	/** Mobile gets a new OTP; the web gets a new verification link, like at signup. */
	async resendOtp(userId: string, isMobile: boolean) {
		if (!this.isEmailVerificationEnabled()) {
			throw new BadRequestException("Email verification is currently disabled.");
		}

		const user = await this.usersRepo.getUserById(userId);
		if (!user) {
			throw new BadRequestException("Invalid verification request.");
		}
		if (user.isVerified) {
			throw new BadRequestException("Email address is already verified.");
		}

		const now = new Date();
		const cooldownMs = this.otpResendCooldownMs();
		if (
			user.emailVerificationLastSentAt &&
			now.getTime() - user.emailVerificationLastSentAt.getTime() < cooldownMs
		) {
			throw new HttpException(
				"Please wait before requesting another verification code.",
				HttpStatus.TOO_MANY_REQUESTS
			);
		}

		const windowMs = this.otpRateWindowMs();
		const existingWindowIsActive = Boolean(
			user.emailVerificationWindowStartedAt &&
			now.getTime() - user.emailVerificationWindowStartedAt.getTime() < windowMs
		);
		const sendCount = existingWindowIsActive
			? (user.emailVerificationSendCount ?? 0)
			: 0;
		if (sendCount >= this.otpMaxSendsPerWindow()) {
			throw new HttpException(
				"Too many verification codes requested. Try again later.",
				HttpStatus.TOO_MANY_REQUESTS
			);
		}

		const secret = isMobile ? this.generateOtp() : randomBytes(32).toString("hex");
		const expiresAt = new Date(now.getTime() + this.verificationTtlMs());
		await this.usersService.updateUser(
			{ _id: user._id },
			{
				$set: {
					[isMobile ? "otpVerificationCode" : "emailVerificationToken"]: this.hashToken(secret),
					emailVerificationTokenExpires: expiresAt,
					emailVerificationAttempts: 0,
					emailVerificationLastSentAt: now,
					emailVerificationWindowStartedAt: existingWindowIsActive
						? user.emailVerificationWindowStartedAt
						: now,
					emailVerificationSendCount: sendCount + 1
				},
				$unset: { [isMobile ? "emailVerificationToken" : "otpVerificationCode"]: 1 }
			}
		);
		if (isMobile) {
			await this.mailService.sendOtpEmail(user.email, secret);
		} else {
			await this.mailService.sendVerificationEmail(user.email, secret, user._id.toString());
		}

		return {
			message: isMobile ? "Verification code sent." : "Verification email sent.",
			expiresInSeconds: Math.floor(this.verificationTtlMs() / 1000)
		};
	}

	async resetPassword(email: string, isMobile: boolean) {
		const response = { message: GENERIC_RESET_RESPONSE };
		const user = await this.usersRepo.getUserByEmail(this.normalizeEmail(email));
		// A password account that also linked Google keeps its password, so it can reset it; a Google-only one cannot set one here.
		if (!user || !user.password) {
			return response;
		}

		const now = new Date();
		const cooldownMs = this.passwordResetCooldownMs();
		if (
			user.resetPasswordLastSentAt &&
			now.getTime() - user.resetPasswordLastSentAt.getTime() < cooldownMs
		) {
			return response;
		}

		const windowMs = this.passwordResetRateWindowMs();
		const existingWindowIsActive = Boolean(
			user.resetPasswordWindowStartedAt &&
			now.getTime() - user.resetPasswordWindowStartedAt.getTime() < windowMs
		);
		const sendCount = existingWindowIsActive
			? (user.resetPasswordSendCount ?? 0)
			: 0;
		if (sendCount >= this.passwordResetMaxSendsPerWindow()) {
			return response;
		}

		const rawToken = randomBytes(32).toString("hex");
		const expires = new Date(now.getTime() + this.passwordResetTtlMs());
		await this.usersService.updateUser(
			{ _id: user._id },
			{
				$set: {
					resetPasswordToken: this.hashToken(rawToken),
					resetPasswordExpires: expires,
					resetPasswordLastSentAt: now,
					resetPasswordWindowStartedAt: existingWindowIsActive
						? user.resetPasswordWindowStartedAt
						: now,
					resetPasswordSendCount: sendCount + 1
				}
			}
		);

		// An https App Link is verified against the domain, so only our app can
		// claim it. A custom scheme is first-come on Android and would let any
		// installed app intercept the reset token.
		const baseUrl = isMobile
			? this.configService.get<string>("MOBILE_PASSWORD_RESET_URL") ??
				"https://www.seekapp.uk/link/reset-password"
			: this.configService.get<string>("FRONTEND_PASSWORD_RESET_URL") ??
				`${this.configService.getOrThrow("FRONTEND_URL")}/confirmResetPassword`;
		const separator = baseUrl.includes("?") ? "&" : "?";
		const idParameter = isMobile ? "userId" : "id";
		const resetLink =
			`${baseUrl}${separator}token=${encodeURIComponent(rawToken)}` +
			`&${idParameter}=${encodeURIComponent(user._id.toString())}`;
		await this.mailService.sendResetPasswordEmail(user.email, resetLink);

		return response;
	}

	async confirmResetPassword(
		userId: string,
		token: string,
		newPassword: string
	) {
		const user = await this.usersRepo.getUserById(userId);
		if (
			!user?.resetPasswordToken ||
			!user.resetPasswordExpires ||
			user.resetPasswordExpires <= new Date() ||
			!this.tokensMatch(token, user.resetPasswordToken)
		) {
			throw new BadRequestException("Invalid or expired reset token.");
		}

		const passwordHash = await hash(newPassword, this.bcryptRounds());
		const consumed = await this.usersRepo.consumePasswordReset(
			userId,
			user.resetPasswordToken,
			passwordHash,
			// Unproven account: a squatter's team must not survive the real owner's reset.
			!user.isVerified
		);
		if (!consumed) {
			throw new BadRequestException("Invalid or expired reset token.");
		}

		return { message: "Password successfully reset." };
	}

	/**
	 * Records a requested address and mails a confirmation token to it. Nothing
	 * on the account changes until that token comes back, so a caller can never
	 * take ownership of an address they cannot receive mail at.
	 */
	async requestEmailChange(user: User, body: ChangeEmailDto) {
		if (user.isGoogle && !user.password) {
			throw new BadRequestException(
				"This account signs in with Google. Change the address on your Google account instead."
			);
		}
		// Re-authenticate before a change of identity, so a borrowed session is
		// not enough on its own.
		if (!user.password || !(await compare(body.currentPassword, user.password))) {
			throw new UnauthorizedException("Current password is not valid.");
		}

		const newEmail = this.normalizeEmail(body.newEmail);
		if (newEmail === user.email) {
			throw new BadRequestException(
				"New email must be different from the current email."
			);
		}

		const now = new Date();
		const cooldownMs = this.emailChangeCooldownMs();
		if (
			user.pendingEmailLastSentAt &&
			now.getTime() - user.pendingEmailLastSentAt.getTime() < cooldownMs
		) {
			throw new HttpException(
				"Please wait before requesting another confirmation email.",
				HttpStatus.TOO_MANY_REQUESTS
			);
		}

		const windowMs = this.emailChangeRateWindowMs();
		const existingWindowIsActive = Boolean(
			user.pendingEmailWindowStartedAt &&
			now.getTime() - user.pendingEmailWindowStartedAt.getTime() < windowMs
		);
		const sendCount = existingWindowIsActive
			? (user.pendingEmailSendCount ?? 0)
			: 0;
		if (sendCount >= this.emailChangeMaxSendsPerWindow()) {
			throw new HttpException(
				"Too many email change requests. Try again later.",
				HttpStatus.TOO_MANY_REQUESTS
			);
		}

		// Checked here for a clean error message; the unique index on `email` is
		// what actually decides the race at confirmation time.
		const existing = await this.usersRepo.getUserByEmail(newEmail);
		if (existing) {
			throw new ConflictException("Email already in use.");
		}

		const rawToken = randomBytes(32).toString("hex");
		await this.usersService.updateUser(
			{ _id: user._id },
			{
				$set: {
					pendingEmail: newEmail,
					pendingEmailToken: this.hashToken(rawToken),
					pendingEmailExpires: new Date(
						now.getTime() + this.emailChangeTtlMs()
					),
					pendingEmailLastSentAt: now,
					pendingEmailWindowStartedAt: existingWindowIsActive
						? user.pendingEmailWindowStartedAt
						: now,
					pendingEmailSendCount: sendCount + 1
				}
			}
		);

		await this.mailService.sendEmailChangeConfirmation(
			newEmail,
			rawToken,
			user._id.toString()
		);
		// The current address is told what was requested, so the real owner
		// finds out even if somebody else is driving the session.
		await this.mailService.sendEmailChangeNotice(user.email, newEmail);

		return {
			message:
				"Confirm the change from the link sent to your new email address.",
			expiresInSeconds: Math.floor(this.emailChangeTtlMs() / 1000)
		};
	}

	async confirmEmailChange(userId: string, token: string) {
		const user = await this.usersRepo.getUserById(userId);
		if (
			!user?.pendingEmail ||
			!user.pendingEmailToken ||
			!user.pendingEmailExpires ||
			user.pendingEmailExpires <= new Date() ||
			!this.tokensMatch(token, user.pendingEmailToken)
		) {
			throw new BadRequestException("Invalid or expired confirmation token.");
		}

		const result = await this.usersRepo.consumeEmailChange(
			userId,
			user.pendingEmailToken,
			user.pendingEmail
		);
		if (result === "conflict") {
			throw new ConflictException("Email already in use.");
		}
		if (result === "invalid") {
			throw new BadRequestException("Invalid or expired confirmation token.");
		}

		return {
			message: "Email successfully changed. Please sign in again."
		};
	}

	async changePassword(user: User, body: ChangePasswordDto) {
		if (!user.password || !(await compare(body.currentPassword, user.password))) {
			throw new UnauthorizedException("Current password is not valid.");
		}
		if (await compare(body.newPassword, user.password)) {
			throw new BadRequestException(
				"New password must be different from the current password."
			);
		}

		await this.usersService.updateUser(
			{ _id: user._id },
			{
				$set: {
					password: await hash(body.newPassword, this.bcryptRounds()),
					refreshSessions: [],
					pushTokens: []
				},
				// A pending email change may be an attacker's: kill it with their password.
				$unset: {
					resetPasswordToken: 1,
					resetPasswordExpires: 1,
					pendingEmail: 1,
					pendingEmailToken: 1,
					pendingEmailExpires: 1
				}
			}
		);
		return {
			message: "Password successfully changed. Please sign in again."
		};
	}

	async logout(user: AuthenticatedUser, response: Response, isMobile: boolean) {
		if (user.authSessionId) {
			await this.usersRepo.removeRefreshSession(
				user._id.toString(),
				user.authSessionId
			);
		} else {
			await this.usersRepo.clearRefreshSessions(user._id.toString());
		}

		if (!isMobile) {
			this.clearAuthCookies(response);
		}
		return { message: "Successfully logged out." };
	}

	/** signupRole applies to a new account or an unverified one (a possible squatter's); a verified one keeps its role. */
	async createGoogleUser(user: GoogleUserDto, signupRole: Role.STUDENT | Role.LANDLORD_AGENCY = Role.STUDENT) {
		const email = this.normalizeEmail(user.email);
		let savedUser = await this.usersRepo.getUserByEmail(email);
		if (!savedUser) {
			savedUser = await this.usersRepo.createPaswordless({
				profilePicUrl: user.profilePicUrl,
				name: user.name,
				email,
				role: signupRole,
				isGoogle: true,
				isVerified: true
			});
		} else if (!savedUser.isGoogle) {
			// An unproven password may be a squatter's (pre-account takeover): Google
			// now proves the mailbox, so drop that password, its sessions and any team
			// the squatter built (team members act as the owner via findTeamOwner), and
			// take the role this sign-in asked for instead of the squatter's.
			const unproven = !savedUser.isVerified;
			await this.usersService.updateUser(
				{ _id: savedUser._id },
				unproven
					? {
						$set: { isGoogle: true, isVerified: true, role: signupRole, refreshSessions: [], pushTokens: [], team: [] },
						$unset: { password: 1, pendingEmail: 1, pendingEmailToken: 1, pendingEmailExpires: 1 }
					}
					: { $set: { isGoogle: true, isVerified: true } }
			);
			savedUser = await this.usersRepo.getUserById(savedUser._id.toString());
		}

		if (!savedUser) {
			throw new BadRequestException("Unable to create or find user.");
		}
		return savedUser;
	}

	clearAuthCookies(response: Response) {
		const options = this.cookieOptions();
		response.clearCookie("Authentication", { ...options, path: "/" });
		response.clearCookie("Refresh", { ...options, path: "/auth" });
	}

	private assertCanAuthenticate(user: User) {
		// Checked here too (not only in JwtStrategy) so sign-in and refresh say why instead of minting dead tokens.
		if (user.suspendedAt) {
			throw new ForbiddenException(SUSPENDED_ACCOUNT_MESSAGE);
		}
		if (this.isEmailVerificationEnabled() && !user.isVerified) {
			// userId lets the mobile app reopen the OTP screen (resend-otp needs it).
			throw new UnauthorizedException({
				statusCode: 401,
				message: "Email verification is required.",
				error: "Unauthorized",
				userId: user._id.toString()
			});
		}
	}

	private setAuthCookies(
		response: Response,
		accessToken: string,
		refreshToken: string,
		accessExpires: Date,
		refreshExpires: Date
	) {
		const options = this.cookieOptions();
		response.cookie("Authentication", accessToken, {
			...options,
			path: "/",
			expires: accessExpires
		});
		response.cookie("Refresh", refreshToken, {
			...options,
			path: "/auth",
			expires: refreshExpires
		});
	}

	/** Binds the web verification link to this browser (verifyEmail). */
	setSignupProofCookie(response: Response, browserProof: string) {
		response.cookie(SIGNUP_PROOF_COOKIE, browserProof, {
			...this.cookieOptions(),
			path: "/auth",
			expires: new Date(Date.now() + this.refreshTokenTtlMs())
		});
	}

	private cookieOptions() {
		const production = this.configService.get("NODE_ENV") === "production";
		return {
			httpOnly: true,
			secure: production,
			sameSite: production ? "none" as const : "lax" as const
		};
	}

	private normalizeEmail(email: string) {
		return email.trim().toLowerCase();
	}

	private hashToken(token: string) {
		return createHash("sha256").update(token).digest("hex");
	}

	private tokensMatch(rawToken: string, expectedHash: string) {
		const actual = Buffer.from(this.hashToken(rawToken), "hex");
		const expected = Buffer.from(expectedHash, "hex");
		return actual.length === expected.length && timingSafeEqual(actual, expected);
	}

	private isEmailVerificationEnabled() {
		return this.booleanConfig("AUTH_EMAIL_VERIFICATION_ENABLED", true);
	}

	private booleanConfig(key: string, fallback: boolean) {
		const value = this.configService.get<string | boolean>(key);
		if (value === undefined) return fallback;
		return value === true || value === "true";
	}

	private numericConfig(key: string, fallback: number, maximum?: number) {
		const value = Number(this.configService.get<string | number>(key) ?? fallback);
		if (!Number.isFinite(value) || value <= 0) return fallback;
		return Math.floor(maximum ? Math.min(value, maximum) : value);
	}

	private accessTokenTtlMs() {
		return this.numericConfig(
			"JWT_ACCESS_TOKEN_EXPIRATION_MS",
			ACCESS_TOKEN_TTL_MS,
			MAX_ACCESS_TOKEN_TTL_MS
		);
	}

	private refreshTokenTtlMs() {
		return this.numericConfig(
			"JWT_REFRESH_TOKEN_EXPIRATION_MS",
			REFRESH_TOKEN_TTL_MS,
			MAX_REFRESH_TOKEN_TTL_MS
		);
	}

	private maxRefreshSessions() {
		return this.numericConfig("AUTH_MAX_REFRESH_SESSIONS", 10, 20);
	}

	private bcryptRounds() {
		return this.numericConfig("AUTH_BCRYPT_ROUNDS", 12, 14);
	}

	private verificationTtlMs() {
		return this.numericConfig("AUTH_EMAIL_VERIFICATION_TTL_MS", 10 * 60 * 1000);
	}

	private verificationMaxAttempts() {
		return this.numericConfig("AUTH_EMAIL_VERIFICATION_MAX_ATTEMPTS", 5, 10);
	}

	private otpResendCooldownMs() {
		return this.numericConfig("AUTH_OTP_RESEND_COOLDOWN_MS", 60 * 1000);
	}

	private otpRateWindowMs() {
		return this.numericConfig("AUTH_OTP_RATE_WINDOW_MS", 60 * 60 * 1000);
	}

	private otpMaxSendsPerWindow() {
		return this.numericConfig("AUTH_OTP_MAX_SENDS_PER_WINDOW", 5, 10);
	}

	private passwordResetTtlMs() {
		return this.numericConfig("AUTH_PASSWORD_RESET_TTL_MS", 30 * 60 * 1000);
	}

	private passwordResetCooldownMs() {
		return this.numericConfig("AUTH_PASSWORD_RESET_COOLDOWN_MS", 60 * 1000);
	}

	private passwordResetRateWindowMs() {
		return this.numericConfig("AUTH_PASSWORD_RESET_RATE_WINDOW_MS", 60 * 60 * 1000);
	}

	private passwordResetMaxSendsPerWindow() {
		return this.numericConfig("AUTH_PASSWORD_RESET_MAX_SENDS_PER_WINDOW", 5, 10);
	}

	private emailChangeTtlMs() {
		return this.numericConfig("AUTH_EMAIL_CHANGE_TTL_MS", 30 * 60 * 1000);
	}

	private emailChangeCooldownMs() {
		return this.numericConfig("AUTH_EMAIL_CHANGE_COOLDOWN_MS", 60 * 1000);
	}

	private emailChangeRateWindowMs() {
		return this.numericConfig("AUTH_EMAIL_CHANGE_RATE_WINDOW_MS", 60 * 60 * 1000);
	}

	private emailChangeMaxSendsPerWindow() {
		return this.numericConfig("AUTH_EMAIL_CHANGE_MAX_SENDS_PER_WINDOW", 5, 10);
	}
}

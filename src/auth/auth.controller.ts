import {
	Body,
	Controller,
	ForbiddenException,
	Get,
	Patch,
	Post,
	Req,
	Res,
	UseFilters,
	UseGuards
} from "@nestjs/common";
import { Response, Request } from "express";
import { LocalAuthGuard } from "./guards/local-auth.guard";
import { CurrentUser } from "./decorators/current-user.decorator";
import { User } from "../users/users.schema";
import { AuthService, SIGNUP_PROOF_COOKIE } from "./auth.service";
import { JwtRefreshGuard } from "./guards/jwt-refresh.guard";
import { JwtAuthGuard } from "./guards/jwt-auth.guard";
import { CreateUserDto } from "../users/dto/create-user.dto";
import { Serialize } from "../interceptors/serialize.interceptor";
import { UserDto } from "../users/dto/user.dto";
import { VerifyEmailDto } from "./dto/verify-email.dto";
import { GoogleOauthGuard } from "./guards/google-oauth.guard";
import { ConfigService } from "@nestjs/config";
import { GoogleUserDto } from "./dto/google-user.dto";
import { ConfirmPasswordResetDto } from "./dto/confirm-password-reset.dto";
import { ForgotPasswordDto } from "./dto/forgot-password.dto";
import { ApiTags } from "@nestjs/swagger";
import { AuthGuard } from "@nestjs/passport";
import {
	ApiConfirmPasswordDocs,
	ApiCurrentUserDocs,
	ApiForgotPasswordDocs,
	ApiGoogleCallbackDocs,
	ApiGoogleDocs,
	ApiLoginDocs,
	ApiLogoutDocs,
	ApiRefreshDocs,
	ApiResendOtpDocs,
	ApiChangePasswordDocs,
	ApiSignupDocs,
	ApiVerifyEmailDocs
} from "./swagger/auth-swagger.decorator";
import { Throttle } from "@nestjs/throttler";
import { ResendOtpDto } from "./dto/resend-otp.dto";
import { ChangePasswordDto } from "./dto/change-password.dto";
import { ChangeEmailDto } from "./dto/change-email.dto";
import { ConfirmEmailChangeDto } from "./dto/confirm-email-change.dto";
import { Role } from "./role.enum";
import { signupRoleFromState } from "./strategies/google.strategy";
import { GoogleCallbackFilter } from "./google-callback.filter";

/** The mobile app is the student app: landlords and agencies sign in on the web. */
function assertMobileRole(user: User, isMobile: boolean) {
	if (isMobile && user.role === Role.LANDLORD_AGENCY) {
		throw new ForbiddenException("Landlords use Seek on the web. Please sign in from a browser.");
	}
}

@ApiTags("Auth")
@Controller("auth")
export class AuthController {
	constructor(
		private readonly authService: AuthService,
		private readonly configService: ConfigService
	) { }

	@Post("/login")
	@Throttle({ auth: { limit: 10, ttl: 60_000, blockDuration: 60_000 } })
	@UseGuards(LocalAuthGuard)
	@ApiLoginDocs()
	async login(
		@CurrentUser() user: User,
		@Req() request: Request,
		@Res({ passthrough: true }) response: Response
	) {
		const isMobile = request.headers.platform === "mobile";
		assertMobileRole(user, isMobile);
		return await this.authService.login(user, response, isMobile);
	}

	@Post("/signup")
	// Halls, flats and mobile CGNAT share one IP: a sliding window (blockDuration 0, nothing resets) of 10 per 5 min,
	// so a blocked housemate waits at most 5 minutes ("a few minutes" in the 429 message). Ceiling: 120 signups/hour/IP.
	@Throttle({ auth: { limit: 10, ttl: 5 * 60_000, blockDuration: 0 } })
	@ApiSignupDocs()
	async signup(
		@Body() body: CreateUserDto,
		@Req() request: Request,
		@Res({ passthrough: true }) response: Response
	) {
		const isMobile = request.headers.platform === "mobile";
		assertMobileRole({ role: body.role } as User, isMobile);
		const result = await this.authService.signup(body, isMobile);
		if (result.verificationRequired) {
			const { browserProof, ...pending } = result;
			if (browserProof) this.authService.setSignupProofCookie(response, browserProof);
			return pending;
		}

		const tokens = await this.authService.login(
			result.user,
			response,
			isMobile
		);
		return tokens
			? { verificationRequired: false, ...tokens }
			: { verificationRequired: false };
	}

	@Post("/verify-email")
	@Throttle({ auth: { limit: 10, ttl: 60_000, blockDuration: 60_000 } })
	@ApiVerifyEmailDocs()
	async verifyEmail(
		@Body() body: VerifyEmailDto,
		@Req() request: Request,
		@Res({ passthrough: true }) response: Response
	) {
		const isMobile = request.headers.platform === "mobile";
		const user = await this.authService.verifyEmail(
			body.userId,
			body.token,
			isMobile,
			request.cookies?.[SIGNUP_PROOF_COOKIE]
		);
		assertMobileRole(user, isMobile);
		return this.authService.login(user, response, isMobile);
	}

	@Patch("/resend-otp")
	@Throttle({ auth: { limit: 10, ttl: 5 * 60_000, blockDuration: 0 } })
	@ApiResendOtpDocs()
	async resendOtp(@Body() body: ResendOtpDto, @Req() request: Request) {
		return this.authService.resendOtp(body.userId, request.headers.platform === "mobile");
	}

	@Post("/forgot-password")
	@Throttle({ auth: { limit: 10, ttl: 5 * 60_000, blockDuration: 0 } })
	@ApiForgotPasswordDocs()
	async forgotPassword(
		@Body() body: ForgotPasswordDto,
		@Req() request: Request
	) {
		const isMobile = request.headers.platform === "mobile";
		return this.authService.resetPassword(body.email, isMobile);
	}

	@Post("/confirmPasswordReset")
	// Sliding window like forgot-password: halls share an IP, and the 256-bit single-use token makes guessing pointless.
	@Throttle({ auth: { limit: 10, ttl: 5 * 60_000, blockDuration: 0 } })
	@ApiConfirmPasswordDocs()
	async confirmPasswordReset(
		@Body() body: ConfirmPasswordResetDto,
		@Req() request: Request,
		@Res({ passthrough: true }) response: Response
	) {
		const result = await this.authService.confirmResetPassword(
			body.userId,
			body.token,
			body.newPassword
		);
		if (request.headers.platform !== "mobile") {
			this.authService.clearAuthCookies(response);
		}
		return result;
	}

	@Patch("/password")
	// Block for the whole window: throttler 6 resets the count when the block ends, so a 1-min block allowed ~6 guesses a minute.
	@Throttle({ auth: { limit: 5, ttl: 60 * 60_000, blockDuration: 60 * 60_000 } })
	@UseGuards(JwtAuthGuard)
	@ApiChangePasswordDocs()
	async changePassword(
		@Body() body: ChangePasswordDto,
		@CurrentUser() user: User,
		@Req() request: Request,
		@Res({ passthrough: true }) response: Response
	) {
		const result = await this.authService.changePassword(user, body);
		if (request.headers.platform !== "mobile") {
			this.authService.clearAuthCookies(response);
		}
		return result;
	}

	@Post("/change-email")
	@Throttle({ auth: { limit: 5, ttl: 60 * 60_000, blockDuration: 60 * 60_000 } })
	@UseGuards(JwtAuthGuard)
	async requestEmailChange(
		@Body() body: ChangeEmailDto,
		@CurrentUser() user: User
	) {
		return this.authService.requestEmailChange(user, body);
	}

	@Post("/confirmEmailChange")
	@Throttle({ auth: { limit: 10, ttl: 60 * 60_000, blockDuration: 60 * 60_000 } })
	async confirmEmailChange(
		@Body() body: ConfirmEmailChangeDto,
		@Req() request: Request,
		@Res({ passthrough: true }) response: Response
	) {
		const result = await this.authService.confirmEmailChange(
			body.userId,
			body.token
		);
		// Sessions were dropped server-side; clear the browser's copies too.
		if (request.headers.platform !== "mobile") {
			this.authService.clearAuthCookies(response);
		}
		return result;
	}

	@Get("/google")
	@UseGuards(GoogleOauthGuard)
	@ApiGoogleDocs()
	async googleAuth() { }

	@Get("/google/callback")
	@UseFilters(GoogleCallbackFilter)
	@UseGuards(GoogleOauthGuard)
	@ApiGoogleCallbackDocs()
	async googleAuthCallback(
		@Req() request: Request,
		@Res({ passthrough: true }) response: Response
	) {
		const requestUser = request.user as GoogleUserDto;
		const isMobile = request.headers.platform === "mobile";

		const savedUser = await this.authService.createGoogleUser(requestUser, signupRoleFromState(request.query.state));
		await this.authService.login(savedUser, response, isMobile);
		if (!isMobile) {
			const baseUrl = this.configService.getOrThrow("FRONTEND_URL");
			response.redirect(`${baseUrl}/`);
		}
	}

	@Get("/currentUser")
	@UseGuards(JwtAuthGuard)
	@Serialize(UserDto)
	@ApiCurrentUserDocs()
	async currentUser(@CurrentUser() user: User) {
		return user; // @Serialize(UserDto) does the one transform; doing it here too stripped stripeAccountId.
	}

	@Post("/refresh")
	@Throttle({ auth: { limit: 30, ttl: 60_000, blockDuration: 60_000 } })
	@UseGuards(JwtRefreshGuard)
	@ApiRefreshDocs()
	async refreshToken(
		@CurrentUser() user: User,
		@Req() request: Request,
		@Res({ passthrough: true }) response: Response
	) {
		const isMobile = request.headers.platform === "mobile";
		assertMobileRole(user, isMobile);
		return this.authService.login(user, response, isMobile);
	}

	@Post("logout")
	// The access cookie lapses after 15 min; the Refresh cookie (path /auth) still
	// identifies the session, so logout must not depend on the access token alone.
	@UseGuards(AuthGuard(["jwt", "jwt-refresh"]))
	@ApiLogoutDocs()
	async logout(
		@CurrentUser() user: User,
		@Req() request: Request,
		@Res({ passthrough: true }) response: Response
	) {
		const isMobile = request.headers.platform === "mobile";
		return this.authService.logout(user, response, isMobile);
	}
}

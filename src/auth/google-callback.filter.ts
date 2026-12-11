import { ArgumentsHost, Catch, ExceptionFilter, ForbiddenException, Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Request, Response } from "express";
import { SUSPENDED_ACCOUNT_MESSAGE } from "./auth.service";
import { Role } from "./role.enum";

/**
 * The Google callback is a browser redirect: any failure (cancelled consent, expired state cookie,
 * unverified Google email, suspended account) goes back to the sign-in page instead of raw JSON.
 */
@Catch()
@Injectable()
export class GoogleCallbackFilter implements ExceptionFilter {
	private readonly logger = new Logger(GoogleCallbackFilter.name);

	constructor(private readonly configService: ConfigService) { }

	catch(exception: unknown, host: ArgumentsHost) {
		const http = host.switchToHttp();
		const request = http.getRequest<Request>();
		const suspended = exception instanceof ForbiddenException && exception.message === SUSPENDED_ACCOUNT_MESSAGE;
		if (!suspended) this.logger.warn(`Google sign-in failed: ${(exception as Error)?.message ?? exception}`);
		// The state is unverified here: it only picks which sign-in page to show. Google sign-in starts on the landlord page.
		const state = request.query?.state;
		const page = typeof state === "string" && state.endsWith(`.${Role.STUDENT}`) ? "student" : "landlord";
		const frontend = this.configService.getOrThrow<string>("FRONTEND_URL");
		http.getResponse<Response>().redirect(`${frontend}/signin/${page}?error=${suspended ? "suspended" : "google"}`);
	}
}

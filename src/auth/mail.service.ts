import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import Mailgun from "mailgun.js";

const formData = require("form-data");

/**
 * Escapes a value for interpolation into an HTML email body.
 *
 * Several of these messages carry text supplied by users — contact form
 * submissions, flag reports, display names — into an inbox that staff read and
 * trust. Without escaping, a sender can compose arbitrary markup inside a
 * message that appears to come from our own domain.
 */
function escapeHtml(value: unknown): string {
	return String(value ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

@Injectable()
export class MailService {
	private readonly logger = new Logger(MailService.name);
	private mail: any;
	private readonly domain: string;

	constructor(private readonly configService: ConfigService) {
		this.domain = this.configService.getOrThrow("MAILGUN_DOMAIN");
		// Sandbox domains only exist in Mailgun's US region, so they need api.mailgun.net.
		const url = this.domain.endsWith(".mailgun.org") ? "https://api.mailgun.net" : "https://api.eu.mailgun.net";
		const mailgun = new Mailgun(formData);
		this.mail = mailgun.client({
			username: "api",
			key: this.configService.getOrThrow("MAILGUN_API_KEY"),
			url
		});
	}

	/** Every e-mail goes through here: dev/test accounts use real addresses, so development and test skip sending unless explicitly opted in. */
	private async send(message: { subject: string; [key: string]: unknown }) {
		// Fails open: prod may not set NODE_ENV (npm run start:prod), so only dev/test skip.
		const env = this.configService.get("NODE_ENV");
		const skip = (env === "development" || env === "test") && this.configService.get("MAIL_SEND_OUTSIDE_PRODUCTION") !== "true";
		if (skip) {
			this.logger.log(`e-mail skipped (non-production): ${message.subject}`);
			return;
		}
		await this.mail.messages.create(this.domain, message);
	}

	async sendVerificationEmail(email: string, token: string, userId: string) {
		const link: string = `${this.configService.getOrThrow("FRONTEND_URL")}/verify-email?token=${token}&userId=${userId}`;

		await this.send({
			from: `Seek <noreply@${this.domain}>`,
			to: [email],
			subject: "Verify your email",
			text: `Click this link to verify your email: ${link}`,
			html: `<p>Click <a href="${escapeHtml(link)}">here</a> to verify your email address.</p>`
		});
	}

	async sendOtpEmail(email: string, otp: string) {
		await this.send({
			from: `Seek <noreply@${this.domain}>`,
			to: [email],
			subject: "Activate your account",
			text: `Use this code to verify your account: ${otp}`
		});
	}

	async sendStudentVerificationCode(email: string, code: string) {
		await this.send({
			from: `Seek <noreply@${this.domain}>`,
			to: [email],
			subject: "Your Seek student verification code",
			text: `Your Seek student verification code is ${code}. It expires in 15 minutes. If you didn't ask for it, ignore this email.`,
			html: `<p>Your Seek student verification code is <b>${escapeHtml(code)}</b>.</p><p>It expires in 15 minutes. If you didn't ask for it, ignore this email.</p>`
		});
	}

	/**
	 * Asks a guarantor or referee to reply with the document. Replies go to the
	 * student, and a connected inbox files a reply whose subject says "reference"
	 * into their Seek Passport.
	 */
	async sendReferenceRequest(to: { name: string; email: string }, student: { name: string; email: string }, subject: string, ask: string) {
		const intro = `Hi ${to.name}, ${student.name} is renting a student home through Seek and asked us to contact you.`;
		const outro = `Just reply to this email: your reply goes straight to ${student.name} (${student.email}).`;
		await this.send({
			from: `Seek <noreply@${this.domain}>`,
			"h:Reply-To": student.email,
			to: [to.email],
			subject,
			text: `${intro}\n\n${ask}\n\n${outro}`,
			html: `<p>${escapeHtml(intro)}</p><p>${escapeHtml(ask)}</p><p>${escapeHtml(outro)}</p>`
		});
	}

	async sendResetPasswordEmail(email: string, link: string) {
		await this.send({
			from: `Seek <noreply@${this.domain}>`,
			to: [email],
			subject: "Password reset",
			text: `Click this link to reset your password: ${link}`,
			html: `<p>Click <a href="${escapeHtml(link)}">here</a> to reset your password.</p>`
		});
	}

	/** Sent to the requested new address — proves the requester controls it. */
	async sendEmailChangeConfirmation(
		newEmail: string,
		token: string,
		userId: string
	) {
		const baseUrl = this.configService.get<string>(
			"FRONTEND_EMAIL_CHANGE_URL"
		) ?? `${this.configService.getOrThrow("FRONTEND_URL")}/confirmEmailChange`;
		const separator = baseUrl.includes("?") ? "&" : "?";
		const link =
			`${baseUrl}${separator}token=${encodeURIComponent(token)}` +
			`&userId=${encodeURIComponent(userId)}`;

		await this.send({
			from: `Seek <noreply@${this.domain}>`,
			to: [newEmail],
			subject: "Confirm your new email address",
			text: `Click this link to confirm your new email address: ${link}`,
			html: `<p>Click <a href="${escapeHtml(link)}">here</a> to confirm your new email address.</p>`
		});
	}

	/**
	 * Sent to the address currently on the account, so the real owner is told
	 * about a pending change even if somebody else is driving the session.
	 */
	async sendEmailChangeNotice(currentEmail: string, newEmail: string) {
		const body =
			`A request was made to change the email address on your Seek account to ${newEmail}. ` +
			`If this wasn't you, sign in and change your password immediately.`;

		await this.send({
			from: `Seek <noreply@${this.domain}>`,
			to: [currentEmail],
			subject: "Email change requested on your account",
			text: body,
			html: `<p>${escapeHtml(body)}</p>`
		});
	}

	/** A landlord sent a tenancy agreement through Seek: the tenant reads and signs it in the app. */
	async sendContractSentEmail(email: string, name: string, contractTitle: string, path: string) {
		const link = `${this.configService.getOrThrow<string>("FRONTEND_URL").split(",")[0].trim().replace(/\/$/, "")}${path}`;
		const intro = `Hi ${name}, your landlord sent you "${contractTitle}" to sign on Seek.`;
		await this.send({
			from: `Seek <noreply@${this.domain}>`,
			to: [email],
			subject: "Your tenancy agreement is ready to sign",
			text: `${intro} Read and sign it here: ${link}`,
			html: `<p>${escapeHtml(intro)}</p><p><a href="${escapeHtml(link)}">Read and sign it on Seek</a></p>`
		});
	}

	/** Sent to every tenant and the landlord once the last signature is in. */
	async sendContractSignedEmail(email: string, name: string, contractTitle: string, path: string) {
		const link = `${this.configService.getOrThrow<string>("FRONTEND_URL").split(",")[0].trim().replace(/\/$/, "")}${path}`;
		const intro = `Hi ${name}, everyone has signed "${contractTitle}". A copy is filed in your Seek app.`;
		await this.send({
			from: `Seek <noreply@${this.domain}>`,
			to: [email],
			subject: "Your tenancy agreement is fully signed",
			text: `${intro} View it here: ${link}`,
			html: `<p>${escapeHtml(intro)}</p><p><a href="${escapeHtml(link)}">View it on Seek</a></p>`
		});
	}

	/** A landlord added this address to their team: sign in (or sign up) and accept from the Team card on the profile page. */
	async sendTeamInviteEmail(email: string, rawOwnerName: string) {
		// The name is user-controlled and lands in the subject: no line breaks, bounded length.
		const ownerName = rawOwnerName.replace(/[\r\n]+/g, " ").trim().slice(0, 80);
		const base = this.configService.getOrThrow<string>("FRONTEND_URL").split(",")[0].trim().replace(/\/$/, "");
		const link = `${base}/signin/landlord`;
		const intro = `${ownerName} invited you to help manage their properties on Seek.`;
		await this.send({
			from: `Seek <noreply@${this.domain}>`,
			to: [email],
			subject: `${ownerName} invited you to their team on Seek`,
			text: `${intro} Sign in with this email address, then accept the invite under Team in your profile (Edit profile): ${link}`,
			html: `<p>${escapeHtml(intro)}</p><p><a href="${escapeHtml(link)}">Sign in to Seek</a> with this email address, then accept the invite under Team in your profile.</p>`
		});
	}

	/** A rent reminder (automatic or sent by the landlord) also reaches the tenant's inbox. */
	async sendRentReminderEmail(email: string, name: string, title: string, body: string, path: string) {
		const link = `${this.configService.getOrThrow<string>("FRONTEND_URL").split(",")[0].trim().replace(/\/$/, "")}${path}`;
		await this.send({
			from: `Seek <noreply@${this.domain}>`,
			to: [email],
			subject: title,
			text: `Hi ${name}, ${body} Pay here: ${link}`,
			html: `<p>Hi ${escapeHtml(name)},</p><p>${escapeHtml(title)}. ${escapeHtml(body)}</p><p><a href="${escapeHtml(link)}">Pay on Seek</a></p>`
		});
	}

	/** A rent or holding-deposit receipt also reaches the tenant's inbox. */
	async sendPaymentReceiptEmail(email: string, name: string, title: string, body: string, path: string) {
		const link = `${this.configService.getOrThrow<string>("FRONTEND_URL").split(",")[0].trim().replace(/\/$/, "")}${path}`;
		await this.send({
			from: `Seek <noreply@${this.domain}>`,
			to: [email],
			subject: title,
			text: `Hi ${name}, ${body} View your payments: ${link}`,
			html: `<p>Hi ${escapeHtml(name)},</p><p>${escapeHtml(body)}</p><p><a href="${escapeHtml(link)}">View payments on Seek</a></p>`
		});
	}

	/** Email copy of an in-app notification; `path` is the notification's web link (no /notifications page on the web: home). */
	async sendNotificationEmail(email: string, name: string, title: string, body: string | undefined, path: string | undefined) {
		const base = this.configService.getOrThrow<string>("FRONTEND_URL").split(",")[0].trim().replace(/\/$/, "");
		const link = `${base}${path?.startsWith("/") ? path : "/"}`;
		const settings = `${base}/edit-profile`;
		const footer = "You get this email because of activity on your Seek account. Turn these emails off in your profile settings:";
		await this.send({
			from: `Seek <noreply@${this.domain}>`,
			to: [email],
			subject: title,
			text: `Hi ${name},\n\n${title}${body ? `\n${body}` : ""}\n\nOpen Seek: ${link}\n\n${footer} ${settings}`,
			html: `<p>Hi ${escapeHtml(name)},</p><p><strong>${escapeHtml(title)}</strong>${body ? `<br>${escapeHtml(body)}` : ""}</p><p><a href="${escapeHtml(link)}">Open on Seek</a></p><p style="color:#666;font-size:12px">${escapeHtml(footer)} <a href="${escapeHtml(settings)}">${escapeHtml(settings)}</a></p>`
		});
	}

	/** The landlord's opt-in weekly digest; the caller skips it when `lines` would be empty. */
	async sendWeeklySummaryEmail(email: string, name: string, lines: string[]) {
		await this.send({
			from: `Seek <noreply@${this.domain}>`,
			to: [email],
			subject: "Your Seek week",
			text: `Hi ${name}, your week on Seek:\n${lines.map(line => `- ${line}`).join("\n")}`,
			html: `<p>Hi ${escapeHtml(name)}, your week on Seek:</p><ul>${lines.map(line => `<li>${escapeHtml(line)}</li>`).join("")}</ul>`
		});
	}

	async sendContactEmail(name: string, email: string, message: string) {
		await this.send({
			from: `Seek <noreply@${this.domain}>`,
			// Lets staff reply to the sender without the sender controlling
			// who the message appears to come from.
			"h:Reply-To": email,
			to: ["admin@seekapp.uk"],
			subject: "Message from Seek user",
			text: `Message from ${name} | ${email}: ${message}`,
			html: `<p>Message from ${escapeHtml(name)} | ${escapeHtml(email)}: ${escapeHtml(message)}</p>`
		});
	}

	async sendReportEmail(
		reporterName: string,
		reporterEmail: string,
		message: string,
		reportedAccount?: string
	) {
		const reported = reportedAccount?.trim();
		await this.send({
			from: `Seek <noreply@${this.domain}>`,
			"h:Reply-To": reporterEmail,
			to: ["admin@seekapp.uk"],
			subject: "User report",
			text:
				`Report from ${reporterName} | ${reporterEmail}` +
				`${reported ? ` | Reported account: ${reported}` : ""}\n\n${message}`,
			html:
				`<p><b>Report from</b> ${escapeHtml(reporterName)} | ${escapeHtml(reporterEmail)}` +
				`${reported ? ` | <b>Reported account:</b> ${escapeHtml(reported)}` : ""}</p>` +
				`<p>${escapeHtml(message)}</p>`
		});
	}
}

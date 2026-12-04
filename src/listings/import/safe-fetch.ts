import { BlockList, isIP, LookupFunction } from "node:net";
import { promises as dns } from "node:dns";
import https from "node:https";
import type { IncomingHttpHeaders } from "node:http";

/** Thrown for anything the guard refuses or the server fails to give; callers skip the page or photo. */
export class SafeFetchError extends Error {}

// Private, loopback, link-local (cloud metadata 169.254.169.254), CGNAT, test nets, multicast and reserved.
const BLOCKED_V4 = new BlockList();
for (const [net, prefix] of [
	["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
	["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
	["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]
] as const) BLOCKED_V4.addSubnet(net, prefix, "ipv4");

// IPv6: only global unicast (2000::/3). That excludes ::1, ::, IPv4-mapped, ULA fc00::/7 (fd00:ec2::254 metadata),
// link-local fe80::/10 and multicast ff00::/8. Inside it, Teredo, 6to4 (can embed a private IPv4) and docs are refused.
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet("2000::", 3, "ipv6");
const BLOCKED_V6 = new BlockList();
for (const [net, prefix] of [["2001::", 32], ["2001:db8::", 32], ["2002::", 16]] as const) BLOCKED_V6.addSubnet(net, prefix, "ipv6");

export function isPublicAddress(address: string): boolean {
	const family = isIP(address);
	if (family === 4) return !BLOCKED_V4.check(address, "ipv4");
	if (family === 6) return GLOBAL_V6.check(address, "ipv6") && !BLOCKED_V6.check(address, "ipv6");
	return false;
}

/** https only, no credentials, default port, and an IP literal must be public. Returns the parsed URL. */
export function assertPublicUrl(raw: string | URL): URL {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new SafeFetchError("Not a valid address.");
	}
	if (url.protocol !== "https:") throw new SafeFetchError("Only https addresses are allowed.");
	if (url.username || url.password) throw new SafeFetchError("Addresses with a username or password are not allowed.");
	if (url.port !== "") throw new SafeFetchError("Only the standard https port is allowed.");
	const host = url.hostname.replace(/^\[|\]$/g, "");
	if (!host) throw new SafeFetchError("Not a valid address.");
	if (isIP(host) && !isPublicAddress(host)) throw new SafeFetchError("This address is not allowed.");
	return url;
}

/** Every address the name resolves to must be public, or none is used (a name mixing public and private is refused). */
export async function resolvePublic(hostname: string): Promise<{ address: string; family: number }[]> {
	const addresses = await dns.lookup(hostname, { all: true });
	if (!addresses.length || addresses.some(entry => !isPublicAddress(entry.address))) {
		throw new SafeFetchError("This address is not allowed.");
	}
	return addresses;
}

// Checked when the socket connects, so a DNS answer that changes after the first check (rebinding) is still caught.
const guardedLookup: LookupFunction = (hostname, options, callback) => {
	resolvePublic(hostname).then(
		addresses => options.all
			? (callback as unknown as (error: null, addresses: { address: string; family: number }[]) => void)(null, addresses)
			: callback(null, addresses[0].address, addresses[0].family),
		error => callback(error as NodeJS.ErrnoException, "", 0)
	);
};

export interface RawResponse {
	status: number;
	headers: IncomingHttpHeaders;
	body: AsyncIterable<Buffer>;
	destroy(): void;
}

/** One GET, no redirects followed. Swapped out in tests. */
export type Transport = (url: URL, signal: AbortSignal) => Promise<RawResponse>;

const httpsTransport: Transport = (url, signal) =>
	new Promise((resolve, reject) => {
		const request = https.get(url, {
			lookup: guardedLookup,
			signal,
			headers: { "user-agent": "SeekImport/1.0", accept: "text/html,image/jpeg,image/png,image/webp;q=0.9,*/*;q=0.1" }
		}, response => resolve({
			status: response.statusCode ?? 0,
			headers: response.headers,
			body: response,
			destroy: () => response.destroy()
		}));
		request.on("error", reject);
	});

const MAX_REDIRECTS = 3;

export interface FetchedResource {
	url: string;
	contentType: string;
	body: Buffer;
}

/**
 * GET with SSRF protection: every hop (max 3 redirects) is checked again, the size is capped while
 * streaming, and the content type must match `accept` (e.g. /^text\/html$/).
 */
export async function safeFetch(
	raw: string | URL,
	options: { accept: RegExp; maxBytes: number; timeoutMs?: number },
	transport: Transport = httpsTransport
): Promise<FetchedResource> {
	const signal = AbortSignal.timeout(options.timeoutMs ?? 10_000);
	let url = assertPublicUrl(raw);
	for (let hop = 0; ; hop++) {
		const response = await transport(url, signal).catch(error => {
			throw error instanceof SafeFetchError ? error : new SafeFetchError(`Could not load ${url.hostname}.`);
		});
		if (response.status >= 300 && response.status < 400 && response.headers.location) {
			response.destroy();
			if (hop >= MAX_REDIRECTS) throw new SafeFetchError("Too many redirects.");
			url = assertPublicUrl(new URL(response.headers.location, url));
			continue;
		}
		if (response.status !== 200) {
			response.destroy();
			throw new SafeFetchError(`The page answered ${response.status}.`);
		}
		const contentType = String(response.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
		if (!options.accept.test(contentType)) {
			response.destroy();
			throw new SafeFetchError("Unexpected content type.");
		}
		if (Number(response.headers["content-length"]) > options.maxBytes) {
			response.destroy();
			throw new SafeFetchError("Too large.");
		}
		const chunks: Buffer[] = [];
		let size = 0;
		try {
			for await (const chunk of response.body) {
				size += chunk.length;
				if (size > options.maxBytes) throw new SafeFetchError("Too large.");
				chunks.push(chunk);
			}
		} catch (error) {
			response.destroy();
			throw error instanceof SafeFetchError ? error : new SafeFetchError(`Could not load ${url.hostname}.`);
		}
		return { url: url.toString(), contentType, body: Buffer.concat(chunks) };
	}
}

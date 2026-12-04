import { promises as dns } from "node:dns";
import { assertPublicUrl, isPublicAddress, RawResponse, resolvePublic, safeFetch, SafeFetchError, Transport } from "./safe-fetch";

function response(status: number, headers: Record<string, string>, body = ""): RawResponse {
	return {
		status,
		headers,
		body: (async function* () { if (body) yield Buffer.from(body); })(),
		destroy: jest.fn()
	};
}

describe("SSRF guard", () => {
	it.each([
		"127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
		"224.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fd00:ec2::254", "fc00::1", "ff02::1", "::ffff:127.0.0.1",
		"::ffff:7f00:1", "2002:a00:1::1", "2001:db8::1", "64:ff9b::a00:1"
	])("refuses private, loopback, link-local, CGNAT, multicast and metadata address %s", address => {
		expect(isPublicAddress(address)).toBe(false);
	});

	it.each(["8.8.8.8", "151.101.1.69", "2a00:1450:4009:81f::200e", "2606:4700::6810:84e5"])("allows public address %s", address => {
		expect(isPublicAddress(address)).toBe(true);
	});

	it.each([
		"http://example.com/",
		"ftp://example.com/",
		"https://example.com:8443/",
		"https://user:pass@example.com/",
		"https://127.0.0.1/",
		"https://169.254.169.254/latest/meta-data/",
		"https://[::1]/",
		"https://[fd00:ec2::254]/",
		"https://[::ffff:127.0.0.1]/",
		"https://0x7f.1/",
		"not a url"
	])("refuses the URL %s before any request", url => {
		expect(() => assertPublicUrl(url)).toThrow(SafeFetchError);
	});

	it("accepts a plain https URL on the standard port", () => {
		expect(assertPublicUrl("https://lettings.example.co.uk:443/homes").hostname).toBe("lettings.example.co.uk");
	});

	describe("DNS", () => {
		afterEach(() => jest.restoreAllMocks());

		it("refuses a name that resolves to a private address", async () => {
			jest.spyOn(dns, "lookup").mockResolvedValue([{ address: "10.0.0.5", family: 4 }] as never);
			await expect(resolvePublic("intranet.example.com")).rejects.toThrow(SafeFetchError);
		});

		it("refuses a name with any private IPv6 answer, even next to a public one", async () => {
			jest.spyOn(dns, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }, { address: "fe80::1", family: 6 }] as never);
			await expect(resolvePublic("mixed.example.com")).rejects.toThrow(SafeFetchError);
		});

		it("returns the addresses of a public name", async () => {
			jest.spyOn(dns, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }] as never);
			await expect(resolvePublic("example.com")).resolves.toEqual([{ address: "93.184.216.34", family: 4 }]);
		});
	});

	describe("safeFetch", () => {
		const html = { accept: /^text\/html$/, maxBytes: 1000 };

		it("refuses a redirect to a private IP without requesting it", async () => {
			const transport: Transport = jest.fn().mockResolvedValueOnce(response(302, { location: "https://10.0.0.1/admin" }));
			await expect(safeFetch("https://example.com/", html, transport)).rejects.toThrow(SafeFetchError);
			expect(transport).toHaveBeenCalledTimes(1);
		});

		it("refuses a redirect to the metadata address over IPv6 or plain http", async () => {
			const v6: Transport = jest.fn().mockResolvedValueOnce(response(301, { location: "https://[fd00:ec2::254]/" }));
			await expect(safeFetch("https://example.com/", html, v6)).rejects.toThrow(SafeFetchError);
			const plain: Transport = jest.fn().mockResolvedValueOnce(response(301, { location: "http://example.com/" }));
			await expect(safeFetch("https://example.com/", html, plain)).rejects.toThrow(SafeFetchError);
		});

		it("follows at most 3 redirects", async () => {
			const transport: Transport = jest.fn().mockResolvedValue(response(302, { location: "/next" }));
			await expect(safeFetch("https://example.com/", html, transport)).rejects.toThrow("Too many redirects.");
			expect(transport).toHaveBeenCalledTimes(4);
		});

		it("follows a public redirect and returns the final page", async () => {
			const transport: Transport = jest.fn()
				.mockResolvedValueOnce(response(301, { location: "https://www.example.com/homes" }))
				.mockResolvedValueOnce(response(200, { "content-type": "text/html; charset=utf-8" }, "<p>Hi</p>"));
			await expect(safeFetch("https://example.com/", html, transport)).resolves.toEqual({
				url: "https://www.example.com/homes",
				contentType: "text/html",
				body: Buffer.from("<p>Hi</p>")
			});
		});

		it("refuses the wrong content type and a body over the size cap", async () => {
			await expect(safeFetch("https://example.com/", html, jest.fn().mockResolvedValue(response(200, { "content-type": "application/pdf" }, "x"))))
				.rejects.toThrow("Unexpected content type.");
			await expect(safeFetch("https://example.com/", html, jest.fn().mockResolvedValue(response(200, { "content-type": "text/html" }, "x".repeat(1001)))))
				.rejects.toThrow("Too large.");
		});
	});
});

import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";

// Conservative internet-only policy. Preview verification deliberately uses its
// separate localhost client. Reject special-use and transition ranges even when
// a few addresses in a range have globally reachable exceptions.
const blockedV4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24],
  ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
]) blockedV4.addSubnet(address, prefix, "ipv4");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const blockedV6 = new BlockList();
for (const [address, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
]) blockedV6.addSubnet(address, prefix, "ipv6");

export function isPublicAddress(address) {
  const family = isIP(address);
  return family === 4
    ? !blockedV4.check(address, "ipv4")
    : family === 6 && globalV6.check(address, "ipv6") && !blockedV6.check(address, "ipv6");
}

export function parsePublicUrl(value) {
  if (typeof value !== "string" || !/^https:\/\//i.test(value) || /[\s\\\u0000-\u001f\u007f]/.test(value)) {
    throw new Error("Source URL must be an absolute HTTPS URL");
  }
  let url;
  try { url = new URL(value); } catch { throw new Error("Invalid source URL"); }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) {
    throw new Error("Source URL must use HTTPS port 443 without credentials");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const localName = hostname.replace(/\.$/, "");
  if (!hostname || /(?:^|\.)(?:localhost|local|internal|invalid|test)$/.test(localName) ||
      (isIP(hostname) && !isPublicAddress(hostname))) {
    throw new Error("Source URL destination is not public internet space");
  }
  url.hash = "";
  return url;
}

async function withSignal(promise, signal) {
  signal.throwIfAborted();
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([promise, cancelled]); }
  finally { signal.removeEventListener("abort", abort); }
}

async function destination(url, resolveHost, signal) {
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(hostname);
  const addresses = family
    ? [{ address: hostname, family }]
    : await withSignal(resolveHost(hostname, { all: true, verbatim: true }), signal);
  if (!Array.isArray(addresses) || addresses.length === 0 ||
      addresses.some((entry) => !isPublicAddress(entry.address) || isIP(entry.address) !== entry.family)) {
    throw new Error("Source DNS returned a non-public or invalid address");
  }
  return addresses.find((entry) => entry.family === 4) ?? addresses[0];
}

function requestOnce(url, address, { requestImpl, signal, maxBytes, userAgent }) {
  return new Promise((resolve, reject) => {
    const req = requestImpl(url, {
      method: "GET", agent: false, rejectUnauthorized: true, autoSelectFamily: false, family: address.family, signal,
      // Pin the validated answer: never resolve again between validation and
      // connection. Keeping the URL hostname preserves TLS and Host validation.
      lookup: (_hostname, options, callback) => options.all
        ? callback(null, [address]) : callback(null, address.address, address.family),
      headers: { "User-Agent": userAgent, "Accept-Encoding": "identity" },
    }, (response) => {
      const httpCode = response.statusCode ?? 0;
      const location = response.headers.location;
      if ([301, 302, 303, 307, 308].includes(httpCode) && location) {
        response.destroy();
        resolve({ httpCode, location, contentType: "", sizeBytes: 0 });
        return;
      }
      let sizeBytes = 0;
      response.on("data", (chunk) => {
        sizeBytes += chunk.length;
        if (sizeBytes > maxBytes) response.destroy(new Error("Source response exceeded byte limit"));
      });
      response.once("error", reject);
      response.once("aborted", () => reject(new Error("Source response ended prematurely")));
      response.once("end", () => resolve({
        httpCode, contentType: response.headers["content-type"] ?? "", sizeBytes,
      }));
    });
    req.once("error", reject);
    req.end();
  });
}

export async function probePublicUrl(value, {
  timeoutMs = 25_000, maxRedirects = 5, maxBytes = 32 * 1024 * 1024,
  userAgent = "PakTechPolicySourceAudit/1.0", resolveHost = lookup, requestImpl = request,
} = {}) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Source request timed out")), timeoutMs);
  let finalUrl = null;
  try {
    let url = parsePublicUrl(value);
    for (let redirects = 0; ; redirects += 1) {
      controller.signal.throwIfAborted();
      const address = await destination(url, resolveHost, controller.signal);
      const result = await requestOnce(url, address, {
        requestImpl, signal: controller.signal, maxBytes, userAgent,
      });
      finalUrl = url.href;
      if (!result.location) return { ...result, finalUrl, elapsedMs: Date.now() - started, exitCode: 0, error: null };
      if (redirects >= maxRedirects) throw new Error("Source redirect limit exceeded");
      // Every redirect starts again at the same URL, DNS and address checks.
      url = parsePublicUrl(new URL(result.location, url).href);
    }
  } catch (error) {
    return { httpCode: 0, contentType: "", sizeBytes: 0, finalUrl,
      elapsedMs: Date.now() - started, exitCode: 1,
      error: error instanceof Error ? error.message : "Source request failed" };
  } finally { clearTimeout(timer); }
}

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { readFile } from "node:fs/promises";
import { isPublicAddress, parsePublicUrl, probePublicUrl } from "../tools/public-url-probe.mjs";

const publicV4 = { address: "8.8.8.8", family: 4 };
const publicV6 = { address: "2606:4700:4700::1111", family: 6 };
function transport(responses = [{}]) {
  const calls = [];
  const requestImpl = (url, options, callback) => {
    calls.push({ url: url.href, options });
    const req = new EventEmitter();
    const abort = () => req.emit("error", options.signal.reason);
    options.signal.addEventListener("abort", abort, { once: true });
    req.end = () => queueMicrotask(() => {
      const spec = responses[calls.length - 1] ?? {};
      if (spec.hang) return;
      if (spec.error) { req.emit("error", new Error(spec.error)); return; }
      const response = new PassThrough();
      response.statusCode = spec.status ?? 200;
      response.headers = spec.headers ?? { "content-type": "text/html" };
      callback(response);
      if (!response.destroyed) response.end(Buffer.alloc(spec.bytes ?? 700));
      options.signal.removeEventListener("abort", abort);
    });
    return req;
  };
  return { calls, requestImpl };
}
const noNetwork = () => { throw new Error("Unexpected network access"); };

for (const address of [
  "0.0.0.0", "10.1.2.3", "100.100.100.200", "127.0.0.1", "169.254.169.254",
  "172.16.5.4", "172.31.255.255", "192.168.1.1", "192.0.0.8", "192.0.2.1",
  "192.88.99.1", "198.19.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "255.255.255.255",
  "::", "::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::7f00:1", "fc00::1", "fe80::1",
  "ff02::1", "2001::1", "2001:db8::1", "2002:7f00:1::", "3fff::1", "not-an-ip",
]) test(`reject special address ${address}`, () => assert.equal(isPublicAddress(address), false));

for (const address of ["8.8.8.8", "1.1.1.1", "172.15.255.255", "172.32.0.1", publicV6.address]) {
  test(`accept ordinary public address ${address}`, () => assert.equal(isPublicAddress(address), true));
}

for (const url of [
  "--config=/tmp/config", "file:///etc/passwd", "http://source.example/", "ftp://source.example/",
  "https://user:password@source.example/", "https://source.example:8443/", " https://source.example/",
  "https://source.example/has space", "https://source.example\\@127.0.0.1/",
  "https://localhost/", "https://localhost./", "https://foo.localhost/", "https://metadata.internal/",
  "https://127.0.0.1/", "https://2130706433/", "https://0x7f000001/", "https://0177.0.0.1/",
  "https://[::1]/", "https://[::ffff:127.0.0.1]/", "https://169.254.169.254/", null,
]) test(`reject URL before DNS/request ${String(url)}`, async () => {
  const result = await probePublicUrl(url, { resolveHost: noNetwork, requestImpl: noNetwork });
  assert.equal(result.exitCode, 1);
  assert.notEqual(result.error, "Unexpected network access");
});

test("canonicalize fragment and standard port", () => {
  assert.equal(parsePublicUrl("https://source.example:443/a#x").href, "https://source.example/a");
});

for (const addresses of [[], [{ address: "127.0.0.1", family: 4 }], [publicV4, { address: "fd00::1", family: 6 }], [{ address: "8.8.8.8", family: 6 }]]) {
  test(`reject empty/mixed/private/invalid DNS ${JSON.stringify(addresses)}`, async () => {
    const result = await probePublicUrl("https://source.example/", {
      resolveHost: async () => addresses, requestImpl: noNetwork,
    });
    assert.match(result.error, /DNS returned/);
  });
}

test("pin validated DNS across connection lookup and preserve TLS identity", async () => {
  const fake = transport();
  let resolutions = 0;
  const result = await probePublicUrl("https://source.example/a", {
    resolveHost: async () => { resolutions += 1; return resolutions === 1 ? [publicV4] : [{ address: "127.0.0.1", family: 4 }]; },
    requestImpl: fake.requestImpl,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.sizeBytes, 700);
  assert.equal(resolutions, 1);
  assert.equal(fake.calls[0].url, "https://source.example/a");
  assert.equal(fake.calls[0].options.agent, false);
  assert.equal(fake.calls[0].options.rejectUnauthorized, true);
  const lookup = fake.calls[0].options.lookup;
  lookup("source.example", {}, (error, address, family) => {
    assert.equal(error, null); assert.equal(address, publicV4.address); assert.equal(family, 4);
  });
  lookup("source.example", { all: true }, (error, addresses) => assert.deepEqual(addresses, [publicV4]));
  assert.equal(resolutions, 1);
});

test("public literal IPv6 bypasses DNS but retains validation", async () => {
  const fake = transport();
  const result = await probePublicUrl(`https://[${publicV6.address}]/`, { resolveHost: noNetwork, requestImpl: fake.requestImpl });
  assert.equal(result.exitCode, 0);
  assert.equal(fake.calls[0].options.family, 6);
});

for (const target of ["http://source.example/", "https://127.0.0.1/", "https://[::1]/", "https://user:pass@source.example/", "file:///etc/passwd"]) {
  test(`redirect blocked before second request: ${target}`, async () => {
    const fake = transport([{ status: 302, headers: { location: target } }]);
    const result = await probePublicUrl("https://source.example/", { resolveHost: async () => [publicV4], requestImpl: fake.requestImpl });
    assert.equal(result.exitCode, 1);
    assert.equal(fake.calls.length, 1);
  });
}

test("redirect hostname resolving private is blocked", async () => {
  const fake = transport([{ status: 302, headers: { location: "https://next.example/" } }]);
  const result = await probePublicUrl("https://source.example/", {
    resolveHost: async (host) => host === "source.example" ? [publicV4] : [{ address: "169.254.169.254", family: 4 }],
    requestImpl: fake.requestImpl,
  });
  assert.equal(result.exitCode, 1); assert.equal(fake.calls.length, 1);
});

test("relative public redirect gets a new DNS check and correct final URL", async () => {
  const fake = transport([{ status: 301, headers: { location: "/next" } }, {}]);
  let lookups = 0;
  const result = await probePublicUrl("https://source.example/", {
    resolveHost: async () => { lookups += 1; return [publicV4]; }, requestImpl: fake.requestImpl,
  });
  assert.equal(result.finalUrl, "https://source.example/next");
  assert.equal(result.exitCode, 0); assert.equal(lookups, 2);
});

test("redirect loop, oversized body, timeout and TLS errors fail closed", async () => {
  const resolveHost = async () => [publicV4];
  const redirects = transport(Array.from({ length: 3 }, () => ({ status: 302, headers: { location: "/again" } })));
  assert.match((await probePublicUrl("https://source.example/", { resolveHost, requestImpl: redirects.requestImpl, maxRedirects: 1 })).error, /redirect limit/);
  assert.equal(redirects.calls.length, 2);
  const large = transport([{ bytes: 1024 }]);
  assert.match((await probePublicUrl("https://source.example/", { resolveHost, requestImpl: large.requestImpl, maxBytes: 512 })).error, /byte limit|prematurely/);
  const hanging = transport([{ hang: true }]);
  assert.match((await probePublicUrl("https://source.example/", { resolveHost, requestImpl: hanging.requestImpl, timeoutMs: 10 })).error, /timed out/);
  const tls = transport([{ error: "certificate rejected" }]);
  assert.match((await probePublicUrl("https://source.example/", { resolveHost, requestImpl: tls.requestImpl })).error, /certificate rejected/);
});

test("DNS resolution also obeys the wall clock deadline", async () => {
  const result = await probePublicUrl("https://source.example/", {
    resolveHost: () => new Promise(() => {}), requestImpl: noNetwork, timeoutMs: 10,
  });
  assert.match(result.error, /timed out/);
});

test("all crawler entrypoints use the guarded helper; localhost verifier stays separate", async () => {
  for (const name of ["check-sources", "check-official-sources", "discovery"]) {
    const code = await readFile(new URL(`../tools/${name}.mjs`, import.meta.url), "utf8");
    assert.match(code, /import \{ probePublicUrl \} from "\.\/public-url-probe\.mjs"/);
    assert.doesNotMatch(code, /spawn\("curl"/);
  }
  const verifier = await readFile(new URL("../tools/verify-site.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(verifier, /public-url-probe/);
});

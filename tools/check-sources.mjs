import { probePublicUrl } from "./public-url-probe.mjs";
import { inspectProjectPath, readProjectFile, writeProjectFile } from "./project-files.mjs";
import { resolve } from "node:path";
import { matchAccessProtection } from "./release-contract.mjs";

const root = resolve(import.meta.dirname, "..");
const getFlag = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : fallback;
};
const inputName = getFlag("--file", "data/policies.json");
const outputName = getFlag("--output", "research/source-link-audit.json");
const inputPath = await inspectProjectPath(root, inputName);
const outputPath = await inspectProjectPath(root, outputName, { allowMissing: true });
const policies = JSON.parse(await readProjectFile(root, inputPath));
const allowlist = JSON.parse(
  await readProjectFile(root, "research/access-protection-allowlist.json"),
);

const check = async (policy) => {
  const { httpCode, contentType, finalUrl, sizeBytes, elapsedMs, exitCode, error } =
    await probePublicUrl(policy.primary_source_url, { timeoutMs: 20_000 });
  const supportedContent = /^(application\/pdf|text\/html|application\/octet-stream|binary\/octet-stream|application\/msword|application\/vnd\.openxmlformats)/i.test(contentType);
  const authenticationRedirect = /(?:\/|[?&])(login|sign-?in|auth)(?:\/|[?&#=]|$)/i.test(finalUrl ?? "");
  const reachable = !error && httpCode >= 200 && httpCode < 300 && supportedContent && !authenticationRedirect && sizeBytes >= 512;
  const protection = reachable ? null : matchAccessProtection(policy.primary_source_url, httpCode, allowlist);
  return {
    id: policy.id, verification: policy.verification, url: policy.primary_source_url,
    final_url: finalUrl, http_code: httpCode, content_type: contentType || null,
    size_bytes: sizeBytes, reachable,
    ...(protection ? { access_protected: true, allowlist_rationale: protection.rationale } : {}),
    elapsed_ms: elapsedMs, exit_code: exitCode, error,
  };
};
const results = [];
// Public-sector hosts often throttle or time out under burst traffic. Keep the
// audit deliberately gentle so a transient 5xx response is less likely to be
// mistaken for a broken official source.
const concurrency = 3;
for (let index = 0; index < policies.length; index += concurrency) {
  results.push(...(await Promise.all(policies.slice(index, index + concurrency).map(check))));
}

const audit = {
  checked_at: new Date().toISOString(),
  input: inputName,
  record_count: policies.length,
  reachable_count: results.filter(({ reachable }) => reachable).length,
  results,
};
await writeProjectFile(root, outputPath, `${JSON.stringify(audit, null, 2)}\n`);

const unexpected = results.filter(
  ({ id, reachable, verification, access_protected: accessProtected }) =>
    verification === "Verified" &&
    !reachable &&
    !(accessProtected && allowlist.hosts.some((entry) => (entry.record_ids ?? []).includes(id))),
);
const protectedCount = results.filter(({ access_protected: flag }) => flag).length;
console.log(
  `SOURCE_AUDIT records=${results.length} reachable=${audit.reachable_count} access_protected=${protectedCount} unexpected_failures=${unexpected.length}`,
);
if (unexpected.length) {
  console.error(unexpected.map(({ id, http_code }) => `${id}: HTTP ${http_code}`).join("\n"));
  process.exitCode = 1;
}

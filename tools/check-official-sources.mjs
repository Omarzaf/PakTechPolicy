import { probePublicUrl } from "./public-url-probe.mjs";
import { inspectProjectPath, readProjectFile, writeProjectFile } from "./project-files.mjs";
import { resolve } from "node:path";
import { assertOfficialSources } from "./official-source-contract.mjs";

const root = resolve(import.meta.dirname, "..");
const inputName = "data/official-sources.json";
const outputName = "research/official-sources-link-audit.json";
const outputPath = await inspectProjectPath(root, outputName, { allowMissing: true });
const dataset = JSON.parse(await readProjectFile(root, inputName));
assertOfficialSources(dataset);

const check = async (source) => {
  const { httpCode, contentType, finalUrl, sizeBytes, elapsedMs, exitCode, error } = await probePublicUrl(source.url);
  const authenticationRedirect = /(?:\/|[?&])(login|sign-?in|auth)(?:\/|[?&#=]|$)/i.test(finalUrl ?? "");
  return {
    id: source.id, publisher: source.publisher, declared_status: source.access_status, url: source.url,
    final_url: finalUrl, http_code: httpCode, content_type: contentType || null, size_bytes: sizeBytes,
    reachable: !error && httpCode >= 200 && httpCode < 400 && !authenticationRedirect && sizeBytes >= 256,
    elapsed_ms: elapsedMs, exit_code: exitCode, error,
  };
};
const results = [];
const concurrency = 6;
for (let index = 0; index < dataset.sources.length; index += concurrency) {
  results.push(
    ...(await Promise.all(dataset.sources.slice(index, index + concurrency).map(check))),
  );
}

const audit = {
  checked_at: new Date().toISOString(),
  input: inputName,
  record_count: dataset.sources.length,
  reachable_count: results.filter(({ reachable }) => reachable).length,
  results,
};
await writeProjectFile(root, outputPath, `${JSON.stringify(audit, null, 2)}\n`);

const failures = results.filter(
  ({ reachable, declared_status }) => !reachable && declared_status === "Reachable",
);
console.log(
  `OFFICIAL_SOURCE_AUDIT records=${results.length} reachable=${audit.reachable_count} limited=${
    results.filter(({ declared_status }) => declared_status === "Limited").length
  } failures=${failures.length}`,
);
if (failures.length) {
  console.error(
    failures
      .map(({ id, http_code, error }) => `${id}: HTTP ${http_code}${error ? ` — ${error}` : ""}`)
      .join("\n"),
  );
  process.exitCode = 1;
}

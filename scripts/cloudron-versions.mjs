import { access, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_REPO = "patattzel/rakazo-cloudron";
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const DIGEST_IMAGE_RE = /^[a-z0-9][a-z0-9./:_-]+@sha256:[a-f0-9]{64}$/;
const CATALOG_IMAGE_RE = /^[a-z0-9][a-z0-9./:_-]+(?:@sha256:[a-f0-9]{64}|:[A-Za-z0-9_.-]+)$/;
const COMMIT_RE = /^[a-f0-9]{40}$/;
const VALID_STATES = new Set(["published", "testing", "revoked"]);

const REQUIRED_COMMUNITY_FIELDS = [
  "id",
  "title",
  "description",
  "tagline",
  "website",
  "tags",
  "changelog",
  "mediaLinks",
  "healthCheckPath",
  "iconUrl",
  "packageUrl",
  "packagerName",
  "packagerUrl",
];

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compareCoreVersions(left, right) {
  const lhs = String(left).split("-")[0].split(".").map(Number);
  const rhs = String(right).split("-")[0].split(".").map(Number);
  const width = Math.max(lhs.length, rhs.length);
  for (let i = 0; i < width; i++) {
    const a = lhs[i] || 0;
    const b = rhs[i] || 0;
    if (a > b) return 1;
    if (a < b) return -1;
  }
  return 0;
}

export function extractChangelogSection(markdown, version) {
  const escaped = escapeRegExp(version);
  const headingRe = new RegExp(`^(?:##\\s+)?\\[${escaped}\\](?:\\s+-\\s+.*)?\\s*$`, "m");
  const match = headingRe.exec(markdown);
  if (!match) {
    throw new Error(`CHANGELOG.md is missing a section for version [${version}].`);
  }
  const rest = markdown.slice(match.index + match[0].length);
  const nextHeading = /^(?:##\s+)?\[[^\]]+\]/m.exec(rest);
  const section = (nextHeading ? rest.slice(0, nextHeading.index) : rest).trim();
  if (!section) {
    throw new Error(`CHANGELOG.md section for version [${version}] is empty.`);
  }
  return section;
}

async function resolveFileRef(rootDir, value, version) {
  if (typeof value !== "string" || !value.startsWith("file://")) return value;
  const relPath = value.slice("file://".length);
  const content = await readFile(resolve(rootDir, relPath), "utf8");
  if (relPath.toLowerCase().includes("changelog")) {
    return extractChangelogSection(content, version);
  }
  return content.trim();
}

function pinRawUrl(url, repo, revision) {
  const mainPrefix = `https://raw.githubusercontent.com/${repo}/main/`;
  const refsMainPrefix = `https://raw.githubusercontent.com/${repo}/refs/heads/main/`;
  const pinnedPrefix = `https://raw.githubusercontent.com/${repo}/${revision}/`;
  if (url.startsWith(mainPrefix)) return pinnedPrefix + url.slice(mainPrefix.length);
  if (url.startsWith(refsMainPrefix)) return pinnedPrefix + url.slice(refsMainPrefix.length);
  return url;
}

export function validatePublishedManifest(manifest, expectedVersion) {
  if (!manifest || typeof manifest !== "object") {
    throw new Error("Manifest entry must be an object.");
  }
  if (!SEMVER_RE.test(String(manifest.version ?? ""))) {
    throw new Error(`Manifest version "${manifest.version}" must be valid semver.`);
  }
  if (expectedVersion && manifest.version !== expectedVersion) {
    throw new Error(`Manifest version "${manifest.version}" does not match entry key "${expectedVersion}".`);
  }
  if (compareCoreVersions(manifest.minBoxVersion ?? "0.0.0", "10.0.0") < 0) {
    throw new Error(`Manifest minBoxVersion "${manifest.minBoxVersion}" must be >= 10.0.0.`);
  }
  for (const field of REQUIRED_COMMUNITY_FIELDS) {
    const value = manifest[field];
    if (value === undefined || value === null || value === "") {
      throw new Error(`Cloudron Community App manifest requires "${field}".`);
    }
    if (typeof value === "string" && value.startsWith("file://")) {
      throw new Error(`CloudronVersions.json manifest field "${field}" must inline its content instead of "${value}".`);
    }
  }
  if (!Array.isArray(manifest.tags) || manifest.tags.length === 0) {
    throw new Error("Cloudron Community App manifest requires a non-empty tags array.");
  }
  if (!Array.isArray(manifest.mediaLinks) || manifest.mediaLinks.length === 0) {
    throw new Error("Cloudron Community App manifest requires a non-empty mediaLinks array.");
  }
  for (const link of manifest.mediaLinks) {
    if (typeof link !== "string" || !link.startsWith("https://")) {
      throw new Error(`mediaLinks entry "${link}" must be an HTTPS URL.`);
    }
  }
  if (typeof manifest.iconUrl !== "string" || !manifest.iconUrl.startsWith("https://")) {
    throw new Error(`iconUrl "${manifest.iconUrl}" must be an HTTPS URL.`);
  }
  if (typeof manifest.dockerImage !== "string" || !CATALOG_IMAGE_RE.test(manifest.dockerImage)) {
    throw new Error(`dockerImage "${manifest.dockerImage}" must be a valid registry image reference.`);
  }
}

export function validateCatalog(catalog) {
  if (!catalog || typeof catalog !== "object") {
    throw new Error("CloudronVersions.json must be a JSON object.");
  }
  if (typeof catalog.stable !== "boolean") {
    throw new Error('CloudronVersions.json must define boolean field "stable".');
  }
  if (!catalog.versions || typeof catalog.versions !== "object" || Object.keys(catalog.versions).length === 0) {
    throw new Error('CloudronVersions.json must contain at least one entry in "versions".');
  }
  for (const [version, entry] of Object.entries(catalog.versions)) {
    if (!SEMVER_RE.test(version)) {
      throw new Error(`Catalog version key "${version}" must be valid semver.`);
    }
    if (!entry || typeof entry !== "object") {
      throw new Error(`Catalog entry "${version}" must be an object.`);
    }
    validatePublishedManifest(entry.manifest, version);
    if (!VALID_STATES.has(entry.publishState)) {
      throw new Error(`Catalog entry "${version}" publishState must be published, testing, or revoked.`);
    }
    for (const dateField of ["creationDate", "ts"]) {
      if (typeof entry[dateField] !== "string" || Number.isNaN(Date.parse(entry[dateField]))) {
        throw new Error(`Catalog entry "${version}" ${dateField} must be a valid UTC date string.`);
      }
    }
  }
}

export async function buildCatalogEntry({
  rootDir,
  image,
  revision,
  repo = DEFAULT_REPO,
  publishState = "published",
  existingEntry,
  now = new Date(),
}) {
  if (!image || !DIGEST_IMAGE_RE.test(image)) {
    throw new Error(`Image must be a digest-pinned reference (<repo@sha256:64hex>), got "${image ?? ""}".`);
  }
  if (!revision || !COMMIT_RE.test(revision)) {
    throw new Error(`Revision must be a 40-character git commit SHA, got "${revision ?? ""}".`);
  }
  if (!VALID_STATES.has(publishState)) {
    throw new Error(`publishState must be one of published, testing, revoked; got "${publishState}".`);
  }

  const manifest = JSON.parse(await readFile(resolve(rootDir, "CloudronManifest.json"), "utf8"));
  const { icon, ...communityManifest } = manifest;
  const description = await resolveFileRef(rootDir, communityManifest.description, manifest.version);
  const postInstallMessage = await resolveFileRef(rootDir, communityManifest.postInstallMessage, manifest.version);
  const changelog = await resolveFileRef(rootDir, communityManifest.changelog, manifest.version);

  const rawIconPath = icon || "logo.png";
  const iconUrl = `https://raw.githubusercontent.com/${repo}/${revision}/${rawIconPath}`;
  const mediaLinks = (Array.isArray(communityManifest.mediaLinks) && communityManifest.mediaLinks.length > 0
    ? communityManifest.mediaLinks
    : [iconUrl]
  ).map((url) => pinRawUrl(url, repo, revision));

  const date = now.toUTCString();
  const entry = {
    manifest: {
      ...communityManifest,
      description,
      changelog,
      postInstallMessage,
      iconUrl,
      mediaLinks,
      packageUrl: `https://github.com/${repo}/tree/${revision}`,
      packagerName: communityManifest.packagerName || repo.split("/")[0],
      packagerUrl: communityManifest.packagerUrl || `https://github.com/${repo.split("/")[0]}`,
      dockerImage: image,
    },
    creationDate: existingEntry?.creationDate ?? date,
    ts: date,
    publishState,
  };

  validatePublishedManifest(entry.manifest, manifest.version);
  return { version: manifest.version, entry };
}

export function mergeCatalog({ existingCatalog, version, entry, stable }) {
  const catalog = {
    stable: typeof stable === "boolean" ? stable : (existingCatalog?.stable ?? true),
    versions: {
      ...(existingCatalog?.versions ?? {}),
      [version]: entry,
    },
  };
  validateCatalog(catalog);
  return catalog;
}

export async function verifyProject({ rootDir, tag, catalogPath }) {
  const manifest = JSON.parse(await readFile(resolve(rootDir, "CloudronManifest.json"), "utf8"));
  const pkg = JSON.parse(await readFile(resolve(rootDir, "package.json"), "utf8"));

  if (!SEMVER_RE.test(String(manifest.version ?? ""))) {
    throw new Error(`CloudronManifest.json version "${manifest.version}" must be valid semver.`);
  }
  if (pkg.version !== manifest.version) {
    throw new Error(`package.json version (${pkg.version}) must match CloudronManifest.json version (${manifest.version}).`);
  }
  if (tag) {
    const normalized = tag.startsWith("v") ? tag.slice(1) : tag;
    if (normalized !== manifest.version) {
      throw new Error(`Release tag (${tag}) must match CloudronManifest.json version (${manifest.version}).`);
    }
  }
  if (manifest.icon) {
    await access(resolve(rootDir, manifest.icon));
  }

  const description = await resolveFileRef(rootDir, manifest.description, manifest.version);
  const postInstallMessage = await resolveFileRef(rootDir, manifest.postInstallMessage, manifest.version);
  const changelog = await resolveFileRef(rootDir, manifest.changelog, manifest.version);
  const { icon: _icon, ...rest } = manifest;
  validatePublishedManifest(
    {
      ...rest,
      description,
      postInstallMessage,
      changelog,
      dockerImage: `ghcr.io/${DEFAULT_REPO}:${manifest.version}`,
    },
    manifest.version,
  );

  const resolvedCatalogPath = catalogPath
    ? resolve(rootDir, catalogPath)
    : resolve(rootDir, "CloudronVersions.json");
  const catalogExists = await access(resolvedCatalogPath).then(() => true, () => false);
  if (catalogExists) {
    const catalog = JSON.parse(await readFile(resolvedCatalogPath, "utf8"));
    validateCatalog(catalog);
  } else if (catalogPath) {
    throw new Error(`Catalog file not found: ${resolvedCatalogPath}`);
  }

  return { version: manifest.version, catalogChecked: catalogExists };
}

function parseCliArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--verify" || arg === "--changelog") {
      flags[arg.slice(2)] = true;
    } else if (arg.startsWith("--")) {
      const next = argv[++i];
      if (next === undefined) throw new Error(`Missing value for flag ${arg}`);
      flags[arg.slice(2)] = next;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

async function main() {
  const rootDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const { positional, flags } = parseCliArgs(process.argv.slice(2));

  if (flags.verify) {
    const result = await verifyProject({
      rootDir,
      tag: flags.tag,
      catalogPath: flags.catalog,
    });
    const suffix = result.catalogChecked ? " + CloudronVersions.json" : "";
    console.log(`Verified Cloudron Community App metadata for v${result.version}${suffix}.`);
    return;
  }

  if (flags.changelog) {
    const manifest = JSON.parse(await readFile(resolve(rootDir, "CloudronManifest.json"), "utf8"));
    const version = positional[0] || manifest.version;
    const content = await readFile(resolve(rootDir, "CHANGELOG.md"), "utf8");
    console.log(extractChangelogSection(content, version));
    return;
  }

  const [image, revision] = positional;
  if (!image || !revision) {
    console.error(
      "Usage:\n" +
        "  npm run cloudron:versions -- <image@sha256:digest> <source-commit> [--write CloudronVersions.json] [--state published|testing|revoked] [--stable true|false] [--repo owner/name]\n" +
        "  npm run cloudron:verify [-- --tag vX.Y.Z --catalog CloudronVersions.json]\n" +
        "  npm run cloudron:changelog [-- X.Y.Z]",
    );
    process.exit(1);
  }

  const repo = flags.repo || process.env.GITHUB_REPOSITORY || DEFAULT_REPO;
  const publishState = flags.state || "published";
  const stable = flags.stable === undefined ? undefined : flags.stable === "true";

  let existingCatalog;
  if (flags.write) {
    const targetPath = resolve(rootDir, flags.write);
    const exists = await access(targetPath).then(() => true, () => false);
    if (exists) {
      existingCatalog = JSON.parse(await readFile(targetPath, "utf8"));
    }
  }

  const manifestVersion = JSON.parse(await readFile(resolve(rootDir, "CloudronManifest.json"), "utf8")).version;
  const { version, entry } = await buildCatalogEntry({
    rootDir,
    image,
    revision,
    repo,
    publishState,
    existingEntry: existingCatalog?.versions?.[manifestVersion],
  });

  const catalog = mergeCatalog({ existingCatalog, version, entry, stable });
  const output = JSON.stringify(catalog, null, 2) + "\n";

  if (flags.write) {
    await writeFile(resolve(rootDir, flags.write), output, "utf8");
  } else {
    process.stdout.write(output);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}

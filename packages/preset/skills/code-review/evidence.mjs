#!/usr/bin/env node
// Caller-side evidence capture. Reviewers need only the read tool.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	lstatSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { TextDecoder } from "node:util";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const fail = (message) => {
	throw new Error(message);
};

// Ambient Git settings that change diff bytes; evidence must not depend on them.
const scrubbedEnv = ["GIT_DIFF_OPTS", "GIT_EXTERNAL_DIFF", "GIT_PAGER"];
const pinnedConfig = [
	"diff.noprefix=false",
	"diff.mnemonicPrefix=false",
	"core.quotepath=true",
	"diff.suppressBlankEmpty=false",
	"diff.indentHeuristic=true",
].flatMap((setting) => ["-c", setting]);

const gitEnv = () => {
	const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1" };
	for (const name of scrubbedEnv) delete env[name];
	return env;
};

const git = (repo, ...args) => {
	const result = spawnSync("git", ["--no-pager", ...pinnedConfig, "-C", repo, "--literal-pathspecs", ...args], {
		maxBuffer: 256 * 1024 * 1024,
		env: gitEnv(),
	});
	if (result.error) throw result.error;
	if (result.status !== 0 || result.stderr.length) {
		fail(`git ${args[0]} failed: ${result.stderr.toString().trim() || result.status}`);
	}
	return result.stdout;
};

const text = (bytes) => {
	if (bytes.includes(0)) fail("binary evidence requires explicit review");
	return decoder.decode(bytes);
};

const sha = (repo, ref) => git(repo, "rev-parse", "--verify", `${ref}^{commit}`).toString().trim();

// The caller must take the anchor from native session context or an Agent tool result. The filesystem
// guard proves placement and privacy, not the provenance of a caller-supplied string.
function owned(path, directory, forbiddenMode) {
	const stat = lstatSync(path);
	if (!(directory ? stat.isDirectory() : stat.isFile()) || stat.uid !== process.getuid() || stat.mode & forbiddenMode) {
		fail(`unsafe native task path: ${path}`);
	}
}

function nativeTasks(anchor, requireAnchor = true) {
	const session = process.env.PI_REVIEW_ROOT_SESSION_ID ?? process.env.PI_SESSION_ID;
	if (!session || !/^[a-z0-9][a-z0-9-]*$/i.test(session)) fail("root Pi session ID required");
	const tasksAnchor = basename(anchor) === "tasks";
	const tasks = tasksAnchor ? anchor : dirname(anchor);
	const sessionDir = dirname(tasks);
	if (
		!isAbsolute(anchor) ||
		resolve(anchor) !== anchor ||
		(!tasksAnchor && !/^.+\.output$/.test(basename(anchor))) ||
		basename(tasks) !== "tasks" ||
		basename(sessionDir) !== session
	) {
		fail("expected the absolute root Pi session tasks directory or an Agent Output file inside it");
	}
	const cwdDir = dirname(sessionDir);
	// The owner-only transcript root protects native descendants, which Pi creates
	// with the process umask (often 0755 and 0644, respectively).
	owned(dirname(cwdDir), true, 0o077);
	for (const path of [cwdDir, sessionDir, tasks]) owned(path, true, 0o022);
	if (requireAnchor && !tasksAnchor) owned(anchor, false, 0o022);
	return realpathSync(tasks);
}

const bundlePrefix = "review-evidence-";
const formatVersion = 4;
const axes = ["Standards", "Spec", "critic"];
const templateModes = ["bundle-v3"];
const indexLineLimit = 12000;
const shardLimit = 30000;
const readerLineCountLimit = 2000;
const shardPayloadBudget = 20000;

// A continuation starts at a line boundary, so no individual encoded line may
// exceed the reader's budget, even when the decoded JSON value is small.
function checkReadable(bytes, kind) {
	if (bytes.length > shardLimit) fail(`oversized ${kind}`);
	let start = 0;
	let lines = 0;
	for (let i = 0; i < bytes.length; i++) {
		if (bytes[i] === 10 || i === bytes.length - 1) {
			if (i + 1 - start > indexLineLimit) fail(`oversized ${kind} line`);
			if (++lines > readerLineCountLimit) fail(`oversized ${kind} line count`);
			start = i + 1;
		}
	}
}

function removeBundle(directory) {
	chmodSync(directory, 0o700);
	rmSync(directory, { recursive: true });
}

function cleanup(anchor, directory, receipt) {
	// Cleanup must still work after HEAD/manifest invalidation or loss of the anchor file.
	const tasks = nativeTasks(anchor, false);
	if (
		!isAbsolute(directory) ||
		resolve(directory) !== directory ||
		dirname(directory) !== tasks ||
		!/^review-evidence-[a-z0-9]{6}$/i.test(basename(directory))
	) {
		fail("expected a prepared bundle directly in native tasks");
	}
	owned(directory, true, 0o077);
	if (!/^[0-9a-f]{64}$/.test(receipt || "")) fail("cleanup receipt required");
	const marker = join(directory, "ownership.json");
	owned(marker, false, 0o077);
	if (hash(readFileSync(marker)) !== receipt) fail("cleanup receipt mismatch");
	removeBundle(directory);
}

const diffFlags = [
	"--no-ext-diff",
	"--no-textconv",
	"--no-relative",
	"--ignore-submodules=none",
	"--src-prefix=a/",
	"--dst-prefix=b/",
	// An empty order file overrides any configured `diff.orderFile` without Git rejecting an empty value.
	"-O/dev/null",
];
const patchContext = ["--unified=3", "--inter-hunk-context=0"];

function contextDiff(repo, base, head, lines, path) {
	return git(
		repo,
		"diff",
		...diffFlags,
		"--no-color",
		"--full-index",
		"--binary",
		"--find-renames",
		`-U${lines}`,
		"--inter-hunk-context=0",
		base,
		head,
		"--",
		...(path === undefined ? [] : [path]),
	);
}

function snapshotObject(repo, head, path, error) {
	const record = decoder.decode(git(repo, "ls-tree", "-z", head, "--", path));
	const match = /^(100(?:644|755)) blob ([0-9a-f]{40}|[0-9a-f]{64})\t([^\0]+)\0$/.exec(record);
	if (!match || match[3] !== path) fail(`${error}: ${path}`);
	return { mode: match[1], blob: match[2], bytes: git(repo, "cat-file", "blob", match[2]) };
}

function rangeArtifacts(repo, reviewBase, mergeBase, head, version) {
	return [
		[
			"diff",
			`${mergeBase}..${head}`,
			git(
				repo,
				"diff",
				...diffFlags,
				"--no-color",
				"--full-index",
				"--binary",
				"--find-renames",
				...(version === 4 ? patchContext : []),
				mergeBase,
				head,
				"--",
			),
		],
		["commits", `${reviewBase}..${head}`, git(repo, "log", "--format=%H%n%B", `${reviewBase}..${head}`)],
	];
}

function headArtifacts(repo, mergeBase, head) {
	const artifacts = [];
	const names = git(repo, "diff", ...diffFlags, "--no-renames", "--name-only", "-z", mergeBase, head, "--");
	for (const path of decoder.decode(names).split("\0").filter(Boolean)) {
		// A path can be a file on one side and a directory on the other. Ignore
		// the directory entry itself: the no-renames diff enumerates its files.
		const object = (revision) => {
			const entry = git(repo, "ls-tree", "-z", revision, "--", path).toString();
			return entry.startsWith("040000 tree ") ? "" : entry;
		};
		const before = object(mergeBase);
		const tree = object(head);
		if (before.startsWith("160000 commit ") || tree.startsWith("160000 commit ")) {
			fail(`submodule change requires explicit evidence: ${path}`);
		}
		if ([before, tree].some((entry) => entry && !/^100(644|755) blob /.test(entry))) {
			fail(`unsupported changed object: ${path}`);
		}
		if (tree) artifacts.push(["head-file", path, git(repo, "show", `${head}:${path}`)]);
	}
	return artifacts;
}

function inventoryArtifact(repo, mergeBase, head) {
	const names = decoder.decode(
		git(repo, "diff", ...diffFlags, "--no-renames", "--name-only", "-z", mergeBase, head, "--"),
	);
	const paths = names.split("\0").filter(Boolean);
	const inventory = paths.map((path) => {
		const object = (revision) => {
			const entry = decoder.decode(git(repo, "ls-tree", "-z", "-l", revision, "--", path));
			if (!entry || entry.startsWith("040000 tree ")) return null;
			if (entry.startsWith("160000 commit ")) fail(`submodule change requires explicit evidence: ${path}`);
			const match = /^(100(?:644|755)) blob ([0-9a-f]+)\s+(\d+)\t/.exec(entry);
			if (!match) fail(`unsupported changed object: ${path}`);
			return { mode: match[1], blob: match[2], size: Number(match[3]) };
		};
		const before = object(mergeBase);
		const after = object(head);
		for (const entry of [before, after]) {
			if (entry && git(repo, "cat-file", "blob", entry.blob).includes(0)) {
				fail(`binary change requires explicit evidence: ${path}`);
			}
		}
		const patch = text(
			git(repo, "diff", ...diffFlags, "--no-color", "--no-renames", ...patchContext, mergeBase, head, "--", path),
		);
		return { path, before, after, hunks: (patch.match(/^@@ /gm) ?? []).length };
	});
	return ["inventory", `${mergeBase}..${head}`, Buffer.from(`${JSON.stringify(inventory, null, 2)}\n`), axes];
}

function prepare(repo, baseRef, anchor, sources, pr, priorRef, options = {}) {
	options = { version: formatVersion, contextLines: 40, maxPages: 48, snapshots: [], ...options };
	const tasks = nativeTasks(anchor);
	const resolvedRepo = realpathSync(repo);
	const root = realpathSync(git(resolvedRepo, "rev-parse", "--show-toplevel").toString().trim());
	if (tasks === root || tasks.startsWith(`${root}${sep}`)) {
		fail("evidence directory must be outside the working tree");
	}
	const base = sha(root, baseRef);
	const head = sha(root, "HEAD");
	const prior = priorRef ? sha(root, priorRef) : null;
	const reviewBase = prior ?? base;
	const mergeBase = git(root, "merge-base", reviewBase, head).toString().trim();
	if ((pr || prior) && git(root, "merge-base", base, reviewBase).toString().trim() !== base) {
		fail("original PR base is not an ancestor of review base");
	}
	if ((pr || prior) && mergeBase !== reviewBase) {
		fail(
			pr ? "original PR base is not an ancestor of reviewed HEAD" : "review base is not an ancestor of reviewed HEAD",
		);
	}
	const artifacts = rangeArtifacts(root, reviewBase, mergeBase, head, options.version);
	const diff = artifacts[0][2];
	if (!diff.length) fail("empty diff");
	if (/^GIT binary patch$|^Binary files .* differ$/m.test(text(diff))) {
		fail("binary change requires explicit evidence");
	}
	if (options.version === 4) {
		artifacts[0].push(["Standards", "Spec"]);
		const context = contextDiff(root, mergeBase, head, options.contextLines);
		artifacts.push(["context", `${mergeBase}..${head}`, context, ["critic"]]);
		artifacts.push(inventoryArtifact(root, mergeBase, head));
		const snapshotPaths = new Set();
		for (const snapshot of options.snapshots) {
			const colon = snapshot.indexOf(":");
			const selection = colon < 0 ? "" : snapshot.slice(0, colon);
			const path = colon < 0 ? snapshot : snapshot.slice(colon + 1);
			const audience = !selection ? axes : selection === "optional" ? [] : selection.split(",");
			if (
				!path ||
				isAbsolute(path) ||
				path.split("/").includes("..") ||
				!audience.every((axis, i) => axes.includes(axis) && audience.indexOf(axis) === i)
			)
				fail("invalid snapshot");
			if (snapshotPaths.has(path)) fail(`duplicate snapshot: ${path}`);
			snapshotPaths.add(path);
			const object = snapshotObject(root, head, path, "unsupported snapshot");
			artifacts.push(["head-file", path, object.bytes, audience, object.mode, object.blob]);
		}
	} else artifacts.push(...headArtifacts(root, mergeBase, head));
	for (const source of sources) {
		const separator = source.indexOf("=");
		if (separator < 1 || !isAbsolute(source.slice(separator + 1))) fail("source must be LABEL=/absolute/path");
		const path = source.slice(separator + 1);
		const label = source.slice(0, separator);
		const colon = label.indexOf(":");
		let audience = axes;
		let kind = label;
		if (colon !== -1) {
			const selection = label.slice(0, colon);
			kind = label.slice(colon + 1);
			audience = selection === "optional" ? [] : selection.split(",");
			if (!kind || !audience.every((axis, i) => axes.includes(axis) && audience.indexOf(axis) === i)) {
				fail("invalid source audience");
			}
		}
		if (
			["diff", "commits", "head-file", "context", "inventory"].includes(kind) ||
			Object.hasOwn(Object.prototype, kind)
		)
			fail("reserved source label");
		artifacts.push([kind, path, readFileSync(path), audience]);
	}
	// Validate before creating anything, including oversized and non-UTF-8 inputs.
	const decoded = artifacts.map(([kind, origin, bytes, audience = axes, mode, blob]) => ({
		kind,
		origin,
		bytes,
		audience,
		...(mode === undefined ? {} : { mode, blob }),
		content: text(bytes),
	}));
	let requiredCounts;
	if (options.version === 4) {
		const countPages = (content) => [...splitPages(content)].length;
		requiredCounts = Object.fromEntries(
			axes.map((axis) => [
				axis,
				decoded
					.filter((entry) => entry.audience.includes(axis))
					.reduce((sum, entry) => sum + countPages(entry.content), 0),
			]),
		);
		if (axes.some((axis) => requiredCounts[axis] > options.maxPages)) {
			const details = decoded
				.map((entry) => `${entry.kind} ${entry.origin}: ${countPages(entry.content)} pages`)
				.join("\n");
			const paths = JSON.parse(decoded.find((entry) => entry.kind === "inventory").content).map((entry) => entry.path);
			const groups = new Map();
			for (const path of paths) {
				const parts = path.split("/");
				const group = parts[0] === "packages" && parts.length > 2 ? parts.slice(0, 2).join("/") : parts[0];
				const pages = countPages(text(contextDiff(root, mergeBase, head, options.contextLines, path)));
				const entries = groups.get(group) ?? [];
				entries.push({ path, pages });
				groups.set(group, entries);
			}
			const groupDetails = [...groups]
				.map(
					([group, entries]) =>
						`${group}: ${entries.reduce((sum, entry) => sum + entry.pages, 0)} pages (sum of per-path estimates)\n${entries.map(({ path, pages }) => `  ${JSON.stringify(path)}: ${pages} pages`).join("\n")}`,
				)
				.join("\n");
			fail(
				`page cap ${options.maxPages} exceeded: ${JSON.stringify(requiredCounts)}\n${details}\nPer-group and per-path context:\n${groupDetails}\nSuggested splits by path group: ${[...groups.keys()].join(", ")}`,
			);
		}
	}
	const directory = mkdtempSync(join(tasks, bundlePrefix));
	try {
		return writeBundle(
			directory,
			{
				version: options.version,
				repo: root,
				base,
				reviewBase,
				mode: prior ? "corrective" : "whole",
				mergeBase,
				head,
				...(options.version === 4
					? { contextLines: options.contextLines, maxPages: options.maxPages, required: requiredCounts }
					: {}),
			},
			decoded,
		);
	} catch (error) {
		removeBundle(directory);
		throw error;
	}
}

function nextPageEnd(content, start) {
	let end = start;
	let bytes = 3; // opening quote, closing quote, trailing newline
	while (end < content.length) {
		const code = content.charCodeAt(end);
		let step = 1;
		let width;
		if (
			code === 0x22 ||
			code === 0x5c ||
			code === 0x08 ||
			code === 0x0c ||
			code === 0x0a ||
			code === 0x0d ||
			code === 0x09
		) {
			width = 2;
		} else if (code < 0x20) width = 6;
		else if (code < 0x80) width = 1;
		else if (code < 0x800) width = 2;
		else if (code >= 0xd800 && code <= 0xdbff && end + 1 < content.length) {
			const low = content.charCodeAt(end + 1);
			if (low >= 0xdc00 && low <= 0xdfff) {
				step = 2;
				width = 4;
			} else width = 6;
		} else if (code >= 0xd800 && code <= 0xdfff) width = 6;
		else width = 3;
		if (bytes + width > indexLineLimit) break;
		bytes += width;
		end += step;
	}
	return end;
}

function* splitPages(content) {
	for (let pos = 0; pos < content.length || (pos === 0 && !content.length); ) {
		const end = content.length ? nextPageEnd(content, pos) : 0;
		yield content.slice(pos, end);
		pos = end || 1;
	}
}

function writeBundle(directory, metadata, artifacts) {
	const ownership = Buffer.from(randomBytes(32).toString("hex"));
	writeFileSync(join(directory, "ownership.json"), ownership, { mode: 0o400, flag: "wx" });
	const entries = [];
	for (const artifact of artifacts) {
		const pages = [];
		// JSON string encoding preserves exact content, even long lines and control characters.
		// Pack each page up to the encoded reader line limit instead of fixed worst-case chunks.
		for (const part of splitPages(artifact.content)) {
			const body = Buffer.from(`${JSON.stringify(part)}\n`);
			const name = `page-${String(entries.length).padStart(6, "0")}-${String(pages.length).padStart(6, "0")}.json`;
			checkReadable(body, "page");
			writeFileSync(join(directory, name), body, { mode: 0o400, flag: "wx" });
			pages.push({ name, bytes: body.length, sha256: hash(body) });
		}
		entries.push({
			kind: artifact.kind,
			origin: artifact.origin,
			audience: artifact.audience,
			...(artifact.mode === undefined ? {} : { mode: artifact.mode, blob: artifact.blob }),
			bytes: artifact.bytes.length,
			sha256: hash(artifact.bytes),
			pages,
		});
	}
	// Each index record is independently readable and shards are digest-linked.
	const records = entries.flatMap(({ pages, ...entry }, artifact) => [
		{ type: "artifact", artifact, ...entry },
		...pages.map((page) => ({ type: "page", artifact, ...page })),
	]);
	for (const axis of axes) {
		for (const entry of entries) {
			for (const page of entry.pages) {
				records.push({ type: entry.audience.includes(axis) ? "required" : "optional", axis, name: page.name });
			}
		}
	}
	const groups = [];
	let group = [];
	let payloadBytes = 0;
	for (const record of records) {
		const line = `${JSON.stringify(record)}\n`;
		const lineBytes = Buffer.byteLength(line);
		if (lineBytes > indexLineLimit) fail("oversized index line");
		if (payloadBytes + lineBytes > shardPayloadBudget && group.length) {
			groups.push(group);
			group = [];
			payloadBytes = 0;
		}
		group.push(line);
		payloadBytes += lineBytes;
	}
	groups.push(group);
	let next = null;
	for (let i = groups.length - 1; i >= 0; i--) {
		const name = `index-${String(i).padStart(6, "0")}.jsonl`;
		const body = Buffer.from(`${JSON.stringify({ next })}\n${groups[i].join("")}`);
		checkReadable(body, "index");
		writeFileSync(join(directory, name), body, { mode: 0o400, flag: "wx" });
		next = { name, bytes: body.length, sha256: hash(body) };
	}
	const { repo, base, reviewBase, mode, head } = metadata;
	const manifest = Buffer.from(`${JSON.stringify({ ...metadata, index: next, optional: [] }, null, 2)}\n`);
	checkReadable(manifest, "manifest");
	const manifestPath = join(directory, "manifest.json");
	writeFileSync(manifestPath, manifest, { mode: 0o400, flag: "wx" });
	chmodSync(directory, 0o500);
	if (sha(repo, "HEAD") !== head) fail("HEAD moved during capture; discard bundle");
	const receipt = {
		directory,
		manifest: manifestPath,
		sha256: hash(manifest),
		cleanupReceipt: hash(ownership),
		base,
		reviewBase,
		mode,
		head,
	};
	return receipt;
}

function verify(directory, expected, version = formatVersion) {
	const resolvedDir = resolve(directory);
	if (!/^[0-9a-f]{64}$/.test(expected || "")) fail("expected manifest SHA-256 required");
	const raw = readFileSync(join(resolvedDir, "manifest.json"));
	checkReadable(raw, "manifest");
	if (hash(raw) !== expected) fail("manifest hash mismatch");
	const manifest = JSON.parse(raw);
	if (
		manifest.version !== version ||
		(version === 4 &&
			(!Number.isSafeInteger(manifest.contextLines) ||
				manifest.contextLines < 0 ||
				!Number.isSafeInteger(manifest.maxPages) ||
				manifest.maxPages < 1 ||
				manifest.maxPages > 96)) ||
		!manifest.index ||
		!Array.isArray(manifest.optional) ||
		manifest.optional.length ||
		!["whole", "corrective"].includes(manifest.mode) ||
		![manifest.base, manifest.reviewBase, manifest.mergeBase, manifest.head].every(
			(value) =>
				typeof value === "string" &&
				/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value) &&
				value.length === manifest.head.length,
		) ||
		(manifest.mode === "whole" && manifest.base !== manifest.reviewBase)
	) {
		fail("invalid manifest");
	}
	const names = new Set(["manifest.json", "ownership.json"]);
	const entries = [];
	const required = Object.fromEntries(axes.map((axis) => [axis, []]));
	const optional = Object.fromEntries(axes.map((axis) => [axis, []]));
	let link = manifest.index;
	while (link) {
		if (!/^index-\d{6}\.jsonl$/.test(link.name) || names.has(link.name)) fail("invalid index name");
		names.add(link.name);
		const path = join(resolvedDir, link.name);
		if (!lstatSync(path).isFile()) fail("index is not a regular file");
		const bytes = readFileSync(path);
		checkReadable(bytes, "index");
		if (bytes.length !== link.bytes || hash(bytes) !== link.sha256) fail(`index mismatch: ${link.name}`);
		const lines = text(bytes).trimEnd().split("\n");
		const header = JSON.parse(lines.shift());
		for (const line of lines) {
			const record = JSON.parse(line);
			if (record.type === "artifact" && record.artifact === entries.length) {
				const { type: _type, artifact: _artifact, ...entry } = record;
				entries.push({ ...entry, pages: [] });
			} else if (record.type === "page" && record.artifact === entries.length - 1) {
				const { type: _type, artifact: _artifact, ...page } = record;
				entries.at(-1).pages.push(page);
			} else if ((record.type === "required" || record.type === "optional") && Object.hasOwn(required, record.axis)) {
				(record.type === "required" ? required : optional)[record.axis].push(record.name);
			} else fail("invalid index record");
		}
		link = header.next;
	}
	if (!entries.length) fail("missing entries");
	for (const entry of entries) {
		if (
			!Array.isArray(entry.audience) ||
			!entry.audience.every((axis, i) => axes.includes(axis) && entry.audience.indexOf(axis) === i)
		) {
			fail("invalid artifact audience");
		}
		const fixedAudience =
			version === 4
				? new Map([
						["diff", ["Standards", "Spec"]],
						["commits", axes],
						["context", ["critic"]],
						["inventory", axes],
					]).get(entry.kind)
				: ["diff", "commits", "head-file"].includes(entry.kind)
					? axes
					: undefined;
		if (fixedAudience && JSON.stringify(entry.audience) !== JSON.stringify(fixedAudience)) {
			fail("shared artifact missing audience");
		}
	}
	for (const axis of axes) {
		for (const [type, lists, selected] of [
			["required", required, true],
			["optional", optional, false],
		]) {
			const expectedPages = entries
				.filter((entry) => entry.audience.includes(axis) === selected)
				.flatMap((entry) => entry.pages.map((page) => page.name));
			if (JSON.stringify(lists[axis]) !== JSON.stringify(expectedPages)) fail(`incomplete ${type} pages: ${axis}`);
		}
	}
	if (
		version === 4 &&
		axes.some(
			(axis) => manifest.required?.[axis] !== required[axis].length || required[axis].length > manifest.maxPages,
		)
	)
		fail("invalid required page counts");
	const pageContents = new Map();
	for (const entry of entries) {
		if (!entry.pages.length) fail("missing pages");
		let content = "";
		for (const page of entry.pages) {
			if (!/^page-\d{6}-\d{6}\.json$/.test(page.name) || names.has(page.name)) fail("invalid page name");
			names.add(page.name);
			const path = join(resolvedDir, page.name);
			if (!lstatSync(path).isFile()) fail("page is not a regular file");
			const bytes = readFileSync(path);
			checkReadable(bytes, "page");
			if (bytes.length !== page.bytes || hash(bytes) !== page.sha256) fail(`page mismatch: ${page.name}`);
			const decoded = text(bytes);
			const part = JSON.parse(decoded);
			if (typeof part !== "string") fail("invalid page content");
			pageContents.set(page.name, decoded);
			content += part;
		}
		if (!content.isWellFormed()) fail(`malformed artifact text: ${entry.origin}`);
		const bytes = Buffer.from(content);
		if (bytes.length !== entry.bytes || hash(bytes) !== entry.sha256) fail(`artifact mismatch: ${entry.origin}`);
	}
	if (readdirSync(resolvedDir).some((name) => !names.has(name))) fail("unexpected bundle file");
	if (sha(manifest.repo, "HEAD") !== manifest.head) fail("HEAD moved");
	for (const revision of [manifest.base, manifest.reviewBase, manifest.mergeBase]) {
		if (sha(manifest.repo, revision) !== revision) fail("invalid manifest revision");
	}
	if (
		git(manifest.repo, "merge-base", manifest.reviewBase, manifest.head).toString().trim() !== manifest.mergeBase ||
		(manifest.mode === "corrective" &&
			(manifest.mergeBase !== manifest.reviewBase ||
				git(manifest.repo, "merge-base", manifest.base, manifest.reviewBase).toString().trim() !== manifest.base))
	) {
		fail("invalid manifest ancestry");
	}
	for (const [kind, origin, bytes] of rangeArtifacts(
		manifest.repo,
		manifest.reviewBase,
		manifest.mergeBase,
		manifest.head,
		version,
	)) {
		const matches = entries.filter((entry) => entry.kind === kind);
		if (
			matches.length !== 1 ||
			matches[0].origin !== origin ||
			matches[0].bytes !== bytes.length ||
			matches[0].sha256 !== hash(bytes)
		) {
			fail(`invalid ${kind} range evidence`);
		}
	}
	if (version === 4) {
		const expectedExtra = [
			[
				"context",
				`${manifest.mergeBase}..${manifest.head}`,
				contextDiff(manifest.repo, manifest.mergeBase, manifest.head, manifest.contextLines),
			],
			inventoryArtifact(manifest.repo, manifest.mergeBase, manifest.head),
		];
		for (const [kind, origin, bytes] of expectedExtra) {
			const matches = entries.filter((entry) => entry.kind === kind);
			if (
				matches.length !== 1 ||
				matches[0].origin !== origin ||
				matches[0].bytes !== bytes.length ||
				matches[0].sha256 !== hash(bytes)
			)
				fail(`invalid ${kind} range evidence`);
		}
	}
	const snapshots = entries.filter((entry) => entry.kind === "head-file");
	const expectedSnapshots =
		version === 4
			? snapshots.map((entry) => {
					const object = snapshotObject(manifest.repo, manifest.head, entry.origin, "invalid head-file mode");
					if (entry.mode !== object.mode || entry.blob !== object.blob) fail(`invalid head-file mode: ${entry.origin}`);
					return ["head-file", entry.origin, object.bytes];
				})
			: headArtifacts(manifest.repo, manifest.mergeBase, manifest.head);
	if (snapshots.length !== expectedSnapshots.length) fail("invalid head-file inventory");
	for (const [, origin, bytes] of expectedSnapshots) {
		const matches = snapshots.filter((entry) => entry.origin === origin);
		if (matches.length !== 1 || matches[0].bytes !== bytes.length || matches[0].sha256 !== hash(bytes)) {
			fail(`invalid head-file evidence: ${origin}`);
		}
	}
	return { manifest, required, pageContents };
}

function extractText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part) => part?.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n");
}

function completeRead(args, message, page) {
	if (
		!Array.isArray(message.content) ||
		message.content.length !== 1 ||
		message.content[0]?.type !== "text" ||
		typeof message.content[0].text !== "string"
	) {
		return false;
	}
	if (args.limit != null && !Number.isInteger(args.limit)) return false;
	if ((args.offset ?? 1) !== 1 || message.details?.truncation?.truncated === true) return false;
	// Native read splits on LF and rejoins: a whole read preserves the final LF.
	// A limit that stops before its trailing empty element adds a footer instead.
	if (args.limit != null && args.limit < page.split("\n").length) return false;
	return message.content[0].text === page;
}

const CHECKED_ENTRY_PATTERN = /^-\s+\S.*?\s+--\s+\S.*?\s+--\s+(?:ok|see finding)$/;
const AXIS_FINDING_PATTERN = /^\[(hard|judgement)\]\s+\S+\s+--\s+\S.*?\s+--\s+\S/;
const CRITIC_FINDING_PATTERN = /^\[(high|medium|low)\]\s+\S+\s+--\s+\S/;

function validateReport(axis, manifest, report, templateMode = "bundle-v3") {
	if (!templateModes.includes(templateMode)) fail(`unsupported template mode: ${templateMode}`);
	if (!report.trim()) fail(`missing final ${axis} report`);
	const lines = report.replace(/\r\n/g, "\n").split("\n");
	if (axis === "critic") {
		const binding = `Mode: ${manifest.mode}; Original base: ${manifest.base}; Review base: ${manifest.reviewBase}; HEAD: ${manifest.head}`;
		const bindingLines = lines.map((line, i) => [line.trim(), i]).filter(([line]) => line.startsWith("Mode: "));
		if (bindingLines.length !== 1 || bindingLines[0][0] !== binding) {
			fail("critic report missing or mismatched round binding");
		}
		const bindingIdx = bindingLines[0][1];
		const firstNonEmptyIdx = lines.findIndex((line) => Boolean(line.trim()));
		if (bindingIdx !== firstNonEmptyIdx) fail("critic round binding must be the first non-empty line");
		const noFindingsIdx = lines.findIndex((line) => line.trim() === "No findings.");
		const firstFindingIdx = lines.findIndex((line) => CRITIC_FINDING_PATTERN.test(line.trim()));
		if (noFindingsIdx !== -1 && firstFindingIdx !== -1) {
			fail("critic report contains both No findings. and findings");
		}
		if (noFindingsIdx === -1 && firstFindingIdx === -1) {
			fail("critic report missing findings or No findings.");
		}
		if (noFindingsIdx !== -1 && lines.slice(noFindingsIdx + 1).some((line) => Boolean(line.trim()))) {
			fail("critic report has trailing content after No findings.");
		}
		const bodyIdx = noFindingsIdx !== -1 ? noFindingsIdx : firstFindingIdx;
		const ledgerLines = lines
			.slice(bindingIdx + 1, bodyIdx)
			.map((line) => line.trim())
			.filter(Boolean);
		if (!ledgerLines.length || !ledgerLines.some((line) => /\bmanifest(?:\.json)?\b/i.test(line))) {
			fail("critic report missing portable-evidence read ledger");
		}
		return;
	}
	const requiredHeaders = [
		`Axis: ${axis}`,
		`Mode: ${manifest.mode}`,
		`Original base: ${manifest.base}`,
		`Review base: ${manifest.reviewBase}`,
		`Reviewed HEAD: ${manifest.head}`,
		"Checked:",
	];
	const nonEmpty = lines.map((line, i) => [line.trim(), i]).filter(([line]) => Boolean(line));
	if (nonEmpty.length >= 2 && nonEmpty[0][0] === `Axis: ${axis}` && nonEmpty[1][0].startsWith("Reviewed HEAD: ")) {
		fail(`${axis} report uses legacy 2-line template; expected ${templateMode} template`);
	}
	if (nonEmpty.length < requiredHeaders.length) fail(`${axis} report missing required headers`);
	for (let i = 0; i < requiredHeaders.length; i++) {
		if (nonEmpty[i][0] !== requiredHeaders[i]) {
			fail(`${axis} report missing or out-of-order header: ${requiredHeaders[i]}`);
		}
	}
	const checkedHeaderIdx = nonEmpty[requiredHeaders.length - 1][1];
	const duplicateHeader = lines
		.slice(checkedHeaderIdx + 1)
		.map((line) => line.trimStart())
		.find((line) => /^(?:Axis|Mode|Original base|Review base|Reviewed HEAD|Checked):/.test(line));
	if (duplicateHeader) fail(`${axis} report contains duplicate header: ${duplicateHeader.split(":")[0]}`);
	const findingsIndices = lines
		.map((line, i) => [line.trim(), i])
		.filter(([line, i]) => i > checkedHeaderIdx && line === "Findings:");
	if (findingsIndices.length !== 1) fail(`${axis} report missing standalone Findings: header`);
	const findingsIdx = findingsIndices[0][1];
	const checkedLines = lines
		.slice(checkedHeaderIdx + 1, findingsIdx)
		.map((line) => line.trim())
		.filter(Boolean);
	if (!checkedLines.length) fail(`${axis} report missing Checked: entries`);
	const validChecked =
		(axis === "Spec" && checkedLines.length === 1 && checkedLines[0] === "- No spec available.") ||
		checkedLines.every((line) => CHECKED_ENTRY_PATTERN.test(line));
	if (!validChecked) fail(`${axis} report has malformed Checked: entries`);
	const findingLines = lines
		.slice(findingsIdx + 1)
		.map((line) => line.trim())
		.filter(Boolean);
	if (!findingLines.length) fail(`${axis} report missing Findings: body`);
	const validFindings =
		(findingLines.length === 1 && findingLines[0] === "None.") ||
		findingLines.every((line) => AXIS_FINDING_PATTERN.test(line));
	if (!validFindings) fail(`${axis} report has malformed Findings: entries`);
}

function reconcile(directory, expected, axis, transcriptPath, templateMode = "bundle-v3", version = formatVersion) {
	if (!axes.includes(axis)) fail(`invalid axis: ${axis}`);
	if (!templateModes.includes(templateMode)) fail(`unsupported template mode: ${templateMode}`);
	const { manifest, required, pageContents } = verify(directory, expected, version);
	const resolvedDir = realpathSync(resolve(directory));
	const pages = new Map(
		required[axis].map((name) => [join(resolvedDir, name), { name, content: pageContents.get(name) }]),
	);
	const raw = readFileSync(transcriptPath, "utf8");
	const calls = new Map();
	const seenCalls = new Set();
	const reads = new Map();
	let completeReads = 0;
	let nonRequiredReads = 0;
	let finalReport = "";
	let format;
	let agentId;
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		const record = JSON.parse(line);
		const message = record?.message;
		if (!message || typeof message !== "object") continue;
		const taskOutput = record.type === message.role && ["assistant", "toolResult", "user"].includes(message.role);
		const session = record.type === "message" || record.type === "message_end";
		if (!taskOutput && !session) continue;
		const currentFormat = taskOutput ? "task-output" : "session";
		if (format && format !== currentFormat) fail("mixed transcript formats");
		format = currentFormat;
		if (taskOutput) {
			if (typeof record.agentId !== "string" || !record.agentId.trim()) fail("invalid task-output agentId");
			if (agentId !== undefined && agentId !== record.agentId) fail("ambiguous mixed transcript: multiple agentIds");
			agentId = record.agentId;
		}
		if (message.role === "assistant") {
			let hasToolCall = false;
			if (Array.isArray(message.content)) {
				for (const part of message.content) {
					if (part?.type === "toolCall") {
						hasToolCall = true;
						if (typeof part.id === "string" && part.id) {
							if (!seenCalls.has(part.id)) {
								seenCalls.add(part.id);
								if (part.name === "read") calls.set(part.id, part.arguments ?? {});
							} else {
								calls.delete(part.id);
							}
						}
					}
				}
			}
			const normalStop = message.stopReason === "stop";
			finalReport = !hasToolCall && normalStop ? extractText(message.content) : "";
		} else if (message.role === "toolResult") {
			finalReport = "";
			const toolCallId = typeof message.toolCallId === "string" && message.toolCallId ? message.toolCallId : null;
			const args = toolCallId ? calls.get(toolCallId) : undefined;
			if (toolCallId) {
				calls.delete(toolCallId);
				seenCalls.add(toolCallId);
			}
			if (message.toolName === "read" && !message.isError && toolCallId) {
				if (!args || typeof args.path !== "string") continue;
				let resolvedPath;
				try {
					resolvedPath = realpathSync(args.path);
				} catch {
					resolvedPath = resolve(args.path);
				}
				const page = pages.get(resolvedPath);
				if (page === undefined) nonRequiredReads++;
				else if (completeRead(args, message, page.content)) {
					completeReads++;
					reads.set(resolvedPath, true);
				}
			}
		} else {
			finalReport = "";
		}
	}
	const missing = [...pages].filter(([path]) => !reads.has(path)).map(([, page]) => page.name);
	if (missing.length) fail(`missing required ${axis} reads: ${missing.join(", ")}`);
	validateReport(axis, manifest, finalReport, templateMode);
	return {
		ok: true,
		axis,
		mode: manifest.mode,
		base: manifest.base,
		reviewBase: manifest.reviewBase,
		head: manifest.head,
		pagesRead: completeReads,
		totalRequired: required[axis].length,
		duplicateReads: completeReads - reads.size,
		nonRequiredReads,
	};
}

function main(argv) {
	const [command, ...args] = argv;
	let version = formatVersion;
	let contextLines = 40;
	let maxPages = 48;
	const snapshots = [];
	if (args[0] === "--version") {
		args.shift();
		version = Number(args.shift());
		if (version !== 3 && version !== 4) fail("unsupported evidence version");
	}
	while (command === "prepare" && ["--context-lines", "--snapshot", "--max-pages"].includes(args[0])) {
		const option = args.shift();
		const value = args.shift();
		if (!value) fail(`missing value for ${option}`);
		if (option === "--snapshot") snapshots.push(value);
		else if (option === "--max-pages") maxPages = Number(value);
		else contextLines = Number(value);
	}
	if (
		!Number.isSafeInteger(maxPages) ||
		maxPages < 1 ||
		maxPages > 96 ||
		!Number.isSafeInteger(contextLines) ||
		contextLines < 0 ||
		(version !== 4 && (snapshots.length || contextLines !== 40 || maxPages !== 48))
	)
		fail("invalid v4 options");
	const pr = command === "prepare" && args[0] === "--pr";
	const corrective = command === "prepare" && args[0] === "--corrective";
	if (pr || corrective) args.shift();
	const prior = corrective ? args.shift() : null;
	if (command === "prepare" && args.length >= 3 && (!corrective || prior)) {
		console.log(
			JSON.stringify(
				prepare(args[0], args[1], args[2], args.slice(3), pr, prior, { version, contextLines, maxPages, snapshots }),
			),
		);
	} else if (command === "verify" && args.length === 2) {
		verify(args[0], args[1], version);
		console.log("verified");
	} else if (command === "reconcile") {
		let templateMode = "bundle-v3";
		if (args[0] === "--template") {
			args.shift();
			templateMode = args.shift() ?? "";
		}
		if (args.length !== 4) {
			fail("usage: evidence.mjs reconcile [--version 3|4] [--template MODE] DIRECTORY MANIFEST_SHA256 AXIS TRANSCRIPT");
		}
		console.log(JSON.stringify(reconcile(args[0], args[1], args[2], args[3], templateMode, version)));
	} else if (command === "cleanup" && args.length === 3) {
		cleanup(args[0], args[1], args[2]);
	} else {
		fail(
			"usage: evidence.mjs prepare [--version 3|4] [--context-lines N] [--max-pages N] [--snapshot [AXES:|optional:]PATH ...] [--pr | --corrective PRIOR] REPO BASE ANCHOR [[AXIS[,AXIS]:|optional:]LABEL=/absolute/path ...] | verify [--version 3|4] DIRECTORY MANIFEST_SHA256 | reconcile [--version 3|4] [--template MODE] DIRECTORY MANIFEST_SHA256 AXIS TRANSCRIPT | cleanup ANCHOR DIRECTORY CLEANUP_RECEIPT",
		);
	}
}

function dispatch(isMain, argv) {
	if (!isMain) return;
	try {
		main(argv);
	} catch (error) {
		console.error(`evidence: ${error.message}`);
		process.exitCode = 1;
	}
}

export {
	cleanup,
	completeRead,
	dispatch,
	extractText,
	inventoryArtifact,
	main,
	nativeTasks,
	nextPageEnd,
	prepare,
	reconcile,
	validateReport,
	verify,
};

const isDirectRun =
	Boolean(process.argv[1]) && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
dispatch(isDirectRun, process.argv.slice(2));

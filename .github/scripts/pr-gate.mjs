// sdk is public and cannot invoke the private Cancore-io/CAEF composite action,
// so this standalone gate intentionally mirrors Cancore-io/CAEF/scripts/ci/pr-gate-target.mjs.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

const TICKET_RE = /(?:CAN|BUG)-\d+/i;
const CHECKBOX_RE = /^[ \t>]*[-*+][ \t]+\[([ x])\][ \t]+(.+)$/i;
const KEY_RE = /^\s*([^:\s][^:]*)/;
const WAIVER_RE = /^(.*?)\s\\?~\s*waived:(?:[^\S\n\r]*[\n\r])*([^\n\r]+)$/i;
const RP_KEY = "reportportal launch uploaded";
const RP_API_ORIGIN = "https://reportportal-dev.cancore.app";
const BOT_AUTHORS = new Set(["renovate[bot]", "dependabot[bot]"]);

export function parseArgs(argv) {
  const flags = { project: "sdk" };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith("--") || argv[i + 1] === undefined) throw new Error(`invalid or valueless flag: ${k}`);
    flags[k.slice(2)] = argv[++i];
  }
  for (const req of ["event", "base"]) {
    if (!flags[req]) throw new Error(`missing required flag --${req}`);
  }
  return flags;
}

export function stripFences(text) {
  let out = text;
  let prev;
  // Loop until fixed point so nested or overlapping comments/fences cannot survive.
  do {
    prev = out;
    out = out.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~|<!--[\s\S]*?-->/g, "");
  } while (out !== prev);
  return out;
}

function stripTemplateNoise(body) {
  return stripFences(body)
    .replace(/^[ \t>]*[-*+][ \t]+\[[ xX]\].*$/gm, "")
    .replace(/^[ \t>]*#.*$/gm, "");
}

function normalizeKey(raw) {
  const m = KEY_RE.exec(raw);
  return m ? m[1].replace(/`/g, "").replace(/\s+/g, " ").trim().toLowerCase() : null;
}

export function parseCheckboxes(text) {
  const out = [];
  for (const line of stripFences(text).split("\n")) {
    const m = CHECKBOX_RE.exec(line);
    if (!m) continue;
    const key = normalizeKey(m[2]);
    if (!key) continue;
    const waiver = WAIVER_RE.exec(m[2].trim());
    out.push({ key, done: m[1].toLowerCase() === "x", waived: Boolean(waiver && waiver[2].trim()) });
  }
  return out;
}

function checkChecklist(body, template) {
  const required = template ? parseCheckboxes(template).map((b) => b.key) : [];
  if (required.length === 0) {
    return [{ rule: "template", message: "base PR template is missing or has no checkboxes", hint: "restore .github/pull_request_template.md on the base branch" }];
  }
  const boxes = parseCheckboxes(body);
  const violations = [];
  for (const key of required) {
    const box = boxes.find((b) => b.key === key);
    if (!box) {
      violations.push({ rule: "checklist", message: `missing checklist item "${key}"`, hint: "copy the full checklist from .github/pull_request_template.md" });
    } else if (!box.done && !box.waived) {
      violations.push({ rule: "checklist", message: `unchecked checklist item "${key}"`, hint: "mark [x] or append `~ waived: <reason>`" });
    }
  }
  return violations;
}

export function extractRpMatch(body, project) {
  const escaped = RegExp.escape(project);
  const origin = RegExp.escape(RP_API_ORIGIN);
  // Accept legacy #caef launches alongside #sdk so older PR references still verify cleanly.
  const projects = project.toLowerCase() === "caef" ? escaped : `(?:${escaped}|caef)`;
  const boundary = String.raw`(?=$|[\s)\]>"'\x60?#]|[.,;!](?=$|[\s)\]>"'\x60]))`;
  const re = new RegExp(
    String.raw`(?:^|[\s(<\["'\x60])(${origin}/ui/#(${projects})/launches/(?:all|latest)/(\d+))${boundary}`,
    "i",
  );
  const m = re.exec(stripFences(body));
  if (!m) return null;
  const [, url, launchProject, id] = m;
  return { url, project: launchProject.toLowerCase(), id };
}

export async function fetchPrFiles({ repo, prNumber, token, fetchFn = fetch }) {
  if (!repo || !prNumber || !token) throw new Error("missing GITHUB_REPOSITORY, pull_request.number, or GITHUB_TOKEN");
  const files = [];
  for (let page = 1; ; page++) {
    const res = await fetchFn(`https://api.github.com/repos/${repo}/pulls/${prNumber}/files?per_page=100&page=${page}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`GitHub PR files API returned HTTP ${res.status}`);
    const items = await res.json();
    if (!Array.isArray(items)) throw new Error("GitHub PR files API returned non-array payload");
    for (const item of items) {
      if (typeof item?.filename === "string") files.push(item.filename);
      if (typeof item?.previous_filename === "string") files.push(item.previous_filename);
    }
    if (items.length < 100 || files.some((f) => !f.toLowerCase().endsWith(".md"))) break;
  }
  return files;
}

export async function verifyRpLaunch({ project, id, headSha, token, fetchFn = fetch }) {
  let res, data;
  try {
    res = await fetchFn(`${RP_API_ORIGIN}/api/v1/${project}/launch/${id}`, {
      redirect: "error",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      const hint = res.status >= 500 ? "transient ReportPortal 5xx error; re-run the pr-gate check" : "verify launch ID, project, and RP_API_TOKEN";
      return [{ rule: "rp-api", message: `ReportPortal launch ${id} returned HTTP ${res.status}`, hint }];
    }
    data = await res.json();
  } catch (err) {
    return [{ rule: "rp-api", message: `ReportPortal request failed: ${err.message}`, hint: "transient network or timeout error; re-run the pr-gate check" }];
  }
  const out = [];
  if (String(data?.status ?? "").toUpperCase() !== "PASSED") {
    out.push({ rule: "rp-status", message: `ReportPortal launch ${id} status is ${data?.status ?? "unknown"}, expected PASSED`, hint: "upload a passing ReportPortal launch" });
  }
  if (headSha) {
    const attrs = Array.isArray(data?.attributes) ? data.attributes : [];
    const shaAttr = attrs.find((a) => a?.key === "sha")?.value;
    if (!shaAttr || shaAttr.toLowerCase() !== headSha.toLowerCase()) {
      out.push({ rule: "rp-sha", message: `ReportPortal launch ${id} sha "${shaAttr ?? "missing"}" does not match ${headSha}`, hint: "upload a launch for the current head commit SHA" });
    }
  }
  return out;
}

export async function evaluatePr(facts) {
  if (BOT_AUTHORS.has((facts.author ?? "").toLowerCase())) {
    return { violations: [], warnings: [], note: `Skipped pr-gate for automated dependency PR by \`${facts.author}\`.` };
  }
  const violations = [];
  const warnings = [];
  if (!TICKET_RE.test(`${facts.title}\n${stripTemplateNoise(facts.body)}\n${facts.branch}`)) {
    violations.push({ rule: "ticket-ref", message: "missing CAN-xxx or BUG-xxx ticket reference", hint: "include CAN-xxxx or BUG-xxxx in the PR title, body, or branch" });
  }
  violations.push(...checkChecklist(facts.body, facts.template));
  const docsOnly = facts.files.length > 0 && facts.files.every((f) => f.toLowerCase().endsWith(".md"));
  if (docsOnly) return { violations, warnings };

  const rpBox = parseCheckboxes(facts.body).find((b) => b.key === RP_KEY);
  if (rpBox?.waived) {
    violations.push({ rule: "rp-waiver-forbidden", message: `"${RP_KEY}" cannot be waived for non-docs PRs`, hint: "run tests, upload a ReportPortal launch, and mark [x]" });
  }
  const rp = extractRpMatch(facts.body, facts.project);
  if (!rp) {
    violations.push({ rule: "rp-url", message: `missing ReportPortal launch URL for project "${facts.project}"`, hint: `attach https://reportportal-dev.cancore.app/ui/#${facts.project}/launches/all/<id>` });
    return { violations, warnings };
  }
  if (facts.rpToken) {
    violations.push(...(await verifyRpLaunch({ ...rp, headSha: facts.headSha, token: facts.rpToken, fetchFn: facts.fetchFn })));
  } else {
    warnings.push("`RP_API_TOKEN` is unset: live ReportPortal `PASSED` and `headSha` verification was skipped.");
  }
  return { violations, warnings };
}

export function renderSummary(violations, warnings = [], note = "") {
  const warnBlock = warnings.length ? ["", ...warnings.map((w) => `> **Warning:** ${w}`)] : [];
  if (violations.length === 0) return ["## PR Gate", "", note || "All checks passed.", ...warnBlock, ""].join("\n");
  const esc = (s) => String(s).replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const rows = violations.map((v) => `| \`${v.rule}\` | ${esc(v.message)} | ${esc(v.hint)} |`);
  return ["## PR Gate", "", `Violations: ${violations.length}.`, ...warnBlock, "", "| Rule | Message | Hint |", "|---|---|---|", ...rows, ""].join("\n");
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8" });
}

function readTemplateFromBase(base) {
  const content = git(["show", `${base}:.github/pull_request_template.md`]);
  if (parseCheckboxes(content).length === 0) throw new Error("base .github/pull_request_template.md has 0 checkboxes");
  return content;
}

export async function main(argv, env = process.env, fetchFn = fetch) {
  let flags, pr, files, template;
  try {
    flags = parseArgs(argv);
    const ev = JSON.parse(readFileSync(flags.event, "utf8"));
    pr = ev.pull_request;
    if (!pr) throw new Error("event JSON missing pull_request");
    files = flags.head
      ? git(["-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", flags.base, flags.head]).split("\n").map((s) => s.trim()).filter(Boolean)
      : await fetchPrFiles({ repo: env.GITHUB_REPOSITORY || ev.repository?.full_name, prNumber: pr.number, token: (env.GITHUB_TOKEN ?? "").trim(), fetchFn });
    template = readTemplateFromBase(flags.base);
  } catch (err) {
    process.stderr.write(`pr-gate: ${err.message}\n`);
    return 2;
  }
  const { violations, warnings, note } = await evaluatePr({
    author: pr.user?.login ?? "",
    title: pr.title ?? "",
    body: pr.body ?? "",
    branch: pr.head?.ref ?? "",
    headSha: flags["head-sha"] || pr.head?.sha || "",
    project: flags.project,
    files,
    template,
    rpToken: (env.RP_API_TOKEN ?? "").trim(),
    fetchFn,
  });
  const summary = renderSummary(violations, warnings, note);
  process.stdout.write(summary);
  if (flags.summary) appendFileSync(flags.summary, summary);
  return violations.length > 0 ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exit(await main(process.argv.slice(2)));
}

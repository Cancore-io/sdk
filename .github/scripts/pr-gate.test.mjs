import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluatePr, extractRpMatch, fetchPrFiles, main, parseArgs, parseCheckboxes, renderSummary } from "./pr-gate.mjs";

const TEMPLATE = [
  "## Quality Gates",
  "- [ ] Comments: why-only in English",
  "- [ ] Unit tests & coverage: >= 90%",
  "- [ ] ReportPortal launch uploaded: launch URL attached",
].join("\n");

const VALID_BODY = [
  "Ticket: CAN-4013",
  "- [x] Comments: why-only in English",
  "- [x] Unit tests & coverage: >= 90%",
  "- [x] ReportPortal launch uploaded: https://reportportal-dev.cancore.app/ui/#sdk/launches/all/42",
].join("\n");

const SHA = "abcdef1234567890abcdef1234567890abcdef12";

function mockFetch(status, body) {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
}

describe("pr-gate", () => {
  it("@happy passes for non-docs PR with full checklist, ticket, RP URL, PASSED status, and matching sha", async () => {
    let request;
    const res = await evaluatePr({
      title: "feat(ci): add pr-gate (CAN-4013)",
      body: VALID_BODY,
      branch: "agent/CAN-4013-pr-gate",
      headSha: SHA,
      project: "sdk",
      files: [".github/scripts/pr-gate.mjs"],
      template: TEMPLATE,
      rpToken: "secret-token",
      fetchFn: async (url, options) => {
        request = { url, redirect: options.redirect };
        return mockFetch(200, { status: "PASSED", attributes: [{ key: "sha", value: SHA }] })();
      },
    });
    assert.deepEqual(res, { violations: [], warnings: [] });
    assert.deepEqual(request, {
      url: "https://reportportal-dev.cancore.app/api/v1/sdk/launch/42",
      redirect: "error",
    });
  });

  it("@happy passes for docs-only PR with waived ReportPortal item and no RP URL", async () => {
    const body = [
      "- [x] Comments: why-only in English",
      "- [ ] Unit tests & coverage: ~ waived: docs-only PR",
      "- [ ] ReportPortal launch uploaded: ~ waived: docs-only PR",
    ].join("\n");
    const res = await evaluatePr({
      title: "docs: update README (CAN-4013)",
      body,
      branch: "agent/CAN-4013-docs",
      headSha: SHA,
      project: "sdk",
      files: ["README.md", "docs/guide.md"],
      template: TEMPLATE,
      rpToken: "secret-token",
    });
    assert.deepEqual(res, { violations: [], warnings: [] });
  });

  it("@happy skips RP API verification with warning when RP_API_TOKEN is empty", async () => {
    let called = false;
    const res = await evaluatePr({
      title: "CAN-4013",
      body: VALID_BODY,
      branch: "agent/CAN-4013-pr-gate",
      headSha: SHA,
      project: "sdk",
      files: ["packages/client/src/index.ts"],
      template: TEMPLATE,
      rpToken: "",
      fetchFn: async () => {
        called = true;
        throw new Error("should not call fetch");
      },
    });
    assert.equal(called, false);
    assert.deepEqual(res.violations, []);
    assert.equal(res.warnings.length, 1);
    assert.match(renderSummary(res.violations, res.warnings), /RP_API_TOKEN.*skipped/i);
  });

  it("@negative rejects missing ticket reference", async () => {
    const { violations } = await evaluatePr({
      title: "feat: something",
      body: VALID_BODY.replace("CAN-4013", "no-ticket"),
      branch: "feature/no-ticket",
      headSha: SHA,
      project: "sdk",
      files: ["src/index.ts"],
      template: TEMPLATE,
    });
    assert.ok(violations.some((v) => v.rule === "ticket-ref"));
  });

  it("@negative rejects missing or unchecked checklist items", async () => {
    const body = [
      "CAN-4013",
      "- [ ] Comments: why-only in English",
      "- [x] ReportPortal launch uploaded: https://reportportal-dev.cancore.app/ui/#sdk/launches/all/42",
    ].join("\n");
    const { violations } = await evaluatePr({
      title: "CAN-4013",
      body,
      branch: "agent/CAN-4013-test",
      headSha: SHA,
      project: "sdk",
      files: ["src/index.ts"],
      template: TEMPLATE,
    });
    assert.equal(violations.filter((v) => v.rule === "checklist").length, 2);
  });

  it("@negative forbids waiving ReportPortal launch uploaded on non-docs PR", async () => {
    const body = [
      "CAN-4013",
      "- [x] Comments: why-only in English",
      "- [x] Unit tests & coverage: >= 90%",
      "- [ ] ReportPortal launch uploaded: ~ waived: not needed",
    ].join("\n");
    const { violations } = await evaluatePr({
      title: "CAN-4013",
      body,
      branch: "agent/CAN-4013-test",
      headSha: SHA,
      project: "sdk",
      files: ["src/index.ts"],
      template: TEMPLATE,
    });
    assert.ok(violations.some((v) => v.rule === "rp-waiver-forbidden"));
    assert.ok(violations.some((v) => v.rule === "rp-url"));
  });

  it("@negative rejects empty file list as non-docs-only", async () => {
    const body = [
      "CAN-4013",
      "- [x] Comments: why-only in English",
      "- [x] Unit tests & coverage: >= 90%",
      "- [ ] ReportPortal launch uploaded: ~ waived: empty diff",
    ].join("\n");
    const { violations } = await evaluatePr({
      title: "CAN-4013",
      body,
      branch: "agent/CAN-4013-test",
      headSha: SHA,
      project: "sdk",
      files: [],
      template: TEMPLATE,
    });
    assert.ok(violations.some((v) => v.rule === "rp-waiver-forbidden"));
    assert.ok(violations.some((v) => v.rule === "rp-url"));
  });

  it("@negative rejects RP URL for wrong project", async () => {
    const body = VALID_BODY.replace("#sdk/launches/all/42", "#backend/launches/all/42");
    const { violations } = await evaluatePr({
      title: "CAN-4013",
      body,
      branch: "agent/CAN-4013-test",
      headSha: SHA,
      project: "sdk",
      files: ["src/index.ts"],
      template: TEMPLATE,
    });
    assert.ok(violations.some((v) => v.rule === "rp-url"));
  });

  it("@negative rejects a launch URL outside the configured ReportPortal origin", () => {
    const body = VALID_BODY.replace("reportportal-dev.cancore.app", "reportportal-unconfigured.cancore.app");
    assert.equal(extractRpMatch(body, "sdk"), null);
  });

  it("@edge skips unrelated launch links before a supported link", () => {
    const body = [
      "Other environment: https://reportportal-unconfigured.cancore.app/ui/#sdk/launches/all/70",
      "Other project: https://reportportal-dev.cancore.app/ui/#backend/launches/all/71",
      "Current launch: [report](https://reportportal-dev.cancore.app/ui/#sdk/launches/all/42)",
    ].join("\n");
    assert.deepEqual(extractRpMatch(body, "sdk"), {
      url: "https://reportportal-dev.cancore.app/ui/#sdk/launches/all/42",
      project: "sdk",
      id: "42",
    });
  });

  it("@negative rejects a numeric prefix and continues to a complete launch ID", () => {
    const first = "https://reportportal-dev.cancore.app/ui/#sdk/launches/all/42draft";
    assert.equal(extractRpMatch(first, "sdk"), null);
    const body = `${first}\nSee https://reportportal-dev.cancore.app/ui/#caef/launches/latest/77.`;
    assert.equal(extractRpMatch(body, "sdk")?.id, "77");
  });

  it("@happy accepts legacy #caef RP launch URLs and queries /api/v1/caef/launch/<id>", async () => {
    const body = VALID_BODY.replace("#sdk/launches/all/42", "#caef/launches/all/77");
    let seenUrl = "";
    const res = await evaluatePr({
      title: "CAN-4013",
      body,
      branch: "agent/CAN-4013-test",
      headSha: SHA,
      project: "sdk",
      files: ["src/index.ts"],
      template: TEMPLATE,
      rpToken: "tok",
      fetchFn: async (url) => {
        seenUrl = url;
        return { ok: true, status: 200, json: async () => ({ status: "PASSED", attributes: [{ key: "sha", value: SHA }] }) };
      },
    });
    assert.deepEqual(res.violations, []);
    assert.equal(seenUrl, "https://reportportal-dev.cancore.app/api/v1/caef/launch/77");
  });

  it("@negative rejects FAILED status, sha mismatch, and HTTP error from ReportPortal API", async () => {
    const baseFacts = {
      title: "CAN-4013",
      body: VALID_BODY,
      branch: "agent/CAN-4013-test",
      headSha: SHA,
      project: "sdk",
      files: ["src/index.ts"],
      template: TEMPLATE,
      rpToken: "tok",
    };

    const failedStatus = await evaluatePr({
      ...baseFacts,
      fetchFn: mockFetch(200, { status: "FAILED", attributes: [{ key: "sha", value: SHA }] }),
    });
    assert.ok(failedStatus.violations.some((v) => v.rule === "rp-status"));

    const badSha = await evaluatePr({
      ...baseFacts,
      fetchFn: mockFetch(200, { status: "PASSED", attributes: [{ key: "sha", value: "deadbeef" }] }),
    });
    assert.ok(badSha.violations.some((v) => v.rule === "rp-sha"));

    const httpErr = await evaluatePr({
      ...baseFacts,
      fetchFn: mockFetch(404, {}),
    });
    assert.ok(httpErr.violations.some((v) => v.rule === "rp-api"));
  });

  it("@edge ignores checkboxes inside nested HTML comments and fenced code blocks", () => {
    const md = [
      "```md",
      "- [x] Fake item: inside fence",
      "```",
      "<!<!-- -->-- - [x] Nested item: hidden -->",
      "- [x] Real item: ok",
    ].join("\n");
    const boxes = parseCheckboxes(md);
    assert.deepEqual(boxes, [{ key: "real item", done: true, waived: false }]);
  });

  it("@edge accepts escaped tilde waiver and /launches/latest/<id> URL, rejects empty waiver", async () => {
    const body = [
      "BUG-1905",
      "- [x] Comments: why-only in English",
      "- [ ] Unit tests & coverage: \\~ waived: covered by integration",
      "- [x] ReportPortal launch uploaded: https://reportportal-dev.cancore.app/ui/#sdk/launches/latest/99",
    ].join("\n");
    assert.equal(extractRpMatch(body, "sdk")?.id, "99");
    const { violations } = await evaluatePr({
      title: "fix: edge (BUG-1905)",
      body,
      branch: "agent/BUG-1905-edge",
      headSha: SHA,
      project: "sdk",
      files: ["src/index.ts"],
      template: TEMPLATE,
    });
    assert.deepEqual(violations, []);

    const emptyWaiver = parseCheckboxes("- [ ] Unit tests & coverage: ~ waived:   ");
    assert.equal(emptyWaiver[0].waived, false);
  });

  it("@edge escapes backslashes, pipes, and newlines in renderSummary", () => {
    assert.throws(() => parseArgs(["--event", "a.json"]), /missing required flag --base/);
    assert.match(renderSummary([]), /All checks passed/);
    const rendered = renderSummary([{ rule: "r1", message: "a\\b|c\nd", hint: "e\\f" }]);
    assert.match(rendered, /a\\\\b\\\|c d/);
    assert.match(rendered, /e\\\\f/);
  });

  it("@happy @negative @edge fetches PR files via paginated GitHub REST API and fails closed on error", async () => {
    const docsPages = [
      Array.from({ length: 100 }, (_, i) => ({ filename: `docs/f${i}.md` })),
      [{ filename: "README.md" }],
    ];
    let calls = 0;
    const multiPage = await fetchPrFiles({
      repo: "Cancore-io/sdk",
      prNumber: 364,
      token: "gh-tok",
      fetchFn: async () => ({ ok: true, status: 200, json: async () => docsPages[calls++] }),
    });
    assert.equal(calls, 2);
    assert.equal(multiPage.length, 101);

    let codeCalls = 0;
    const earlyStop = await fetchPrFiles({
      repo: "Cancore-io/sdk",
      prNumber: 364,
      token: "gh-tok",
      fetchFn: async () => {
        codeCalls++;
        return {
          ok: true,
          status: 200,
          json: async () => [...Array.from({ length: 99 }, (_, i) => ({ filename: `d${i}.md` })), { filename: "src/a.ts" }],
        };
      },
    });
    assert.equal(codeCalls, 1);
    assert.equal(earlyStop.length, 100);

    await assert.rejects(
      () => fetchPrFiles({ repo: "Cancore-io/sdk", prNumber: 364, token: "gh-tok", fetchFn: mockFetch(500, {}) }),
      /HTTP 500/,
    );

    const dir = mkdtempSync(join(tmpdir(), "pr-gate-"));
    try {
      const evPath = join(dir, "event.json");
      writeFileSync(evPath, JSON.stringify({ pull_request: { number: 364, title: "CAN-4013", body: "", head: { ref: "agent/CAN-4013", sha: SHA } } }));
      const code = await main(["--event", evPath, "--base", "HEAD"], { GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "Cancore-io/sdk" }, mockFetch(502, {}));
      assert.equal(code, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("@edge includes both rename paths before deciding whether to fetch another page", async () => {
    const firstPage = [
      ...Array.from({ length: 99 }, (_, i) => ({ filename: `docs/${i}.md` })),
      { filename: "docs/guide.md", previous_filename: "src/guide.ts" },
    ];
    let calls = 0;
    const files = await fetchPrFiles({
      repo: "Cancore-io/sdk",
      prNumber: 364,
      token: "gh-tok",
      fetchFn: async () => mockFetch(200, calls++ === 0 ? firstPage : [])(),
    });
    assert.deepEqual(files.slice(-2), ["docs/guide.md", "src/guide.ts"]);
    assert.equal(calls, 1);
  });

  it("@edge enforces workflow security invariants on pr-gate.yml and pr-gate-test.yml", () => {
    const prGateYml = readFileSync(new URL("../workflows/pr-gate.yml", import.meta.url), "utf8");
    assert.doesNotMatch(prGateYml, /git\s+fetch/);
    assert.doesNotMatch(prGateYml, /merge-tree/);
    assert.match(prGateYml, /pull-requests:\s*read/);

    const prGateTestYml = readFileSync(new URL("../workflows/pr-gate-test.yml", import.meta.url), "utf8");
    assert.match(prGateTestYml, /pull_request:/);
    assert.doesNotMatch(prGateTestYml, /pull_request_target/);
    assert.doesNotMatch(prGateTestYml, /secrets\./);
  });

  it("@negative ignores CAN-xxxx inside actual PR template checkbox lines when checking ticket-ref (F-2)", async () => {
    const actualTemplate = readFileSync(new URL("../pull_request_template.md", import.meta.url), "utf8");
    const checkedTemplate = actualTemplate
      .replace("Ticket: `CAN-XXXX`", "Ticket: none")
      .replaceAll("- [ ] ", "- [x] ")
      .replace("https://reportportal-dev.cancore.app/ui/#sdk/launches/all/<id>", "https://reportportal-dev.cancore.app/ui/#sdk/launches/all/42");
    const { violations } = await evaluatePr({
      title: "chore: update something",
      body: checkedTemplate,
      branch: "feature/no-ticket",
      headSha: SHA,
      project: "sdk",
      files: ["src/index.ts"],
      template: actualTemplate,
    });
    assert.ok(violations.some((v) => v.rule === "ticket-ref"));
  });

  it("@negative fails closed when base template is missing or has 0 checkboxes (F-4)", async () => {
    const missing = await evaluatePr({
      title: "CAN-4013",
      body: VALID_BODY,
      branch: "agent/CAN-4013",
      headSha: SHA,
      project: "sdk",
      files: ["README.md"],
      template: null,
    });
    assert.ok(missing.violations.some((v) => v.rule === "template"));

    const empty = await evaluatePr({
      title: "CAN-4013",
      body: VALID_BODY,
      branch: "agent/CAN-4013",
      headSha: SHA,
      project: "sdk",
      files: ["README.md"],
      template: "## Empty template\nNo checkboxes here.\n",
    });
    assert.ok(empty.violations.some((v) => v.rule === "template"));
  });

  it("@negative handles 5xx and res.json() failures with transient re-run hint (F-5)", async () => {
    const baseFacts = {
      title: "CAN-4013",
      body: VALID_BODY,
      branch: "agent/CAN-4013",
      headSha: SHA,
      project: "sdk",
      files: ["src/index.ts"],
      template: TEMPLATE,
      rpToken: "tok",
    };

    const r503 = await evaluatePr({ ...baseFacts, fetchFn: mockFetch(503, {}) });
    assert.match(r503.violations[0].hint, /transient.*re-run/i);

    const badJson = await evaluatePr({
      ...baseFacts,
      fetchFn: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token"); } }),
    });
    assert.equal(badJson.violations[0].rule, "rp-api");
    assert.match(badJson.violations[0].hint, /transient.*re-run/i);
  });

  it("@negative rejects RP URL inside HTML comment or code fence and non-.md files in docs-only check (F-6/F-7)", async () => {
    const commentBody = [
      "CAN-4013",
      "- [x] Comments: why-only in English",
      "- [x] Unit tests & coverage: >= 90%",
      "- [x] ReportPortal launch uploaded: <!-- https://reportportal-dev.cancore.app/ui/#sdk/launches/all/42 -->",
    ].join("\n");
    const commentRes = await evaluatePr({
      title: "CAN-4013",
      body: commentBody,
      branch: "agent/CAN-4013",
      headSha: SHA,
      project: "sdk",
      files: ["docs/foo.ts"],
      template: TEMPLATE,
    });
    assert.ok(commentRes.violations.some((v) => v.rule === "rp-url"));

    const fenceBody = [
      "CAN-4013",
      "- [x] Comments: why-only in English",
      "- [x] Unit tests & coverage: >= 90%",
      "- [x] ReportPortal launch uploaded: see below",
      "```",
      "https://reportportal-dev.cancore.app/ui/#sdk/launches/all/42",
      "```",
    ].join("\n");
    const fenceRes = await evaluatePr({
      title: "CAN-4013",
      body: fenceBody,
      branch: "agent/CAN-4013",
      headSha: SHA,
      project: "sdk",
      files: ["notes.txt"],
      template: TEMPLATE,
    });
    assert.ok(fenceRes.violations.some((v) => v.rule === "rp-url"));
  });

  it("@happy skips gate for renovate[bot] and dependabot[bot] with explicit summary note", async () => {
    for (const author of ["renovate[bot]", "dependabot[bot]"]) {
      const res = await evaluatePr({
        author,
        title: "chore(deps): bump foo",
        body: "",
        branch: "renovate/foo",
        headSha: SHA,
        project: "sdk",
        files: ["package.json"],
        template: TEMPLATE,
      });
      assert.deepEqual(res.violations, []);
      assert.ok(res.note.includes("Skipped pr-gate"));
      assert.ok(res.note.includes(author));
      assert.match(renderSummary(res.violations, res.warnings, res.note), /Skipped pr-gate/);
    }
  });
});

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluatePr, extractRpMatch, main, parseArgs, parseCheckboxes, renderSummary } from "./pr-gate.mjs";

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
    const violations = await evaluatePr({
      title: "feat(ci): add pr-gate (CAN-4013)",
      body: VALID_BODY,
      branch: "agent/CAN-4013-pr-gate",
      headSha: SHA,
      project: "sdk",
      files: [".github/scripts/pr-gate.mjs"],
      template: TEMPLATE,
      rpToken: "secret-token",
      fetchFn: mockFetch(200, { status: "PASSED", attributes: [{ key: "sha", value: SHA }] }),
    });
    assert.deepEqual(violations, []);
  });

  it("@happy passes for docs-only PR with waived ReportPortal item and no RP URL", async () => {
    const body = [
      "- [x] Comments: why-only in English",
      "- [ ] Unit tests & coverage: ~ waived: docs-only PR",
      "- [ ] ReportPortal launch uploaded: ~ waived: docs-only PR",
    ].join("\n");
    const violations = await evaluatePr({
      title: "docs: update README (CAN-4013)",
      body,
      branch: "agent/CAN-4013-docs",
      headSha: SHA,
      project: "sdk",
      files: ["README.md", "docs/guide.md"],
      template: TEMPLATE,
      rpToken: "secret-token",
    });
    assert.deepEqual(violations, []);
  });

  it("@happy skips RP API verification when RP_API_TOKEN is empty", async () => {
    let called = false;
    const violations = await evaluatePr({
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
    assert.deepEqual(violations, []);
  });

  it("@negative rejects missing ticket reference", async () => {
    const violations = await evaluatePr({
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
    const violations = await evaluatePr({
      title: "CAN-4013",
      body,
      branch: "agent/CAN-4013-test",
      headSha: SHA,
      project: "sdk",
      files: ["src/index.ts"],
      template: TEMPLATE,
    });
    const checklist = violations.filter((v) => v.rule === "checklist");
    assert.equal(checklist.length, 2);
  });

  it("@negative forbids waiving ReportPortal launch uploaded on non-docs PR", async () => {
    const body = [
      "CAN-4013",
      "- [x] Comments: why-only in English",
      "- [x] Unit tests & coverage: >= 90%",
      "- [ ] ReportPortal launch uploaded: ~ waived: not needed",
    ].join("\n");
    const violations = await evaluatePr({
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

  it("@negative rejects RP URL for wrong project", async () => {
    const body = VALID_BODY.replace("#sdk/launches/all/42", "#caef/launches/all/42");
    const violations = await evaluatePr({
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
    assert.ok(failedStatus.some((v) => v.rule === "rp-status"));

    const badSha = await evaluatePr({
      ...baseFacts,
      fetchFn: mockFetch(200, { status: "PASSED", attributes: [{ key: "sha", value: "deadbeef" }] }),
    });
    assert.ok(badSha.some((v) => v.rule === "rp-sha"));

    const httpErr = await evaluatePr({
      ...baseFacts,
      fetchFn: mockFetch(404, {}),
    });
    assert.ok(httpErr.some((v) => v.rule === "rp-api"));
  });

  it("@edge ignores checkboxes inside fenced code blocks and HTML comments", () => {
    const md = [
      "```md",
      "- [x] Fake item: inside fence",
      "```",
      "<!--",
      "- [x] Hidden item: inside comment",
      "-->",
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
      "- [x] ReportPortal launch uploaded: https://reportportal.cancore.app/ui/#sdk/launches/latest/99",
    ].join("\n");
    assert.equal(extractRpMatch(body, "sdk")?.id, "99");
    const violations = await evaluatePr({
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

  it("@edge validates CLI args and renderSummary formatting", async () => {
    assert.throws(() => parseArgs(["--event", "a.json"]), /missing required flag --base/);
    assert.match(renderSummary([]), /All checks passed/);
    assert.match(renderSummary([{ rule: "r1", message: "a|b", hint: "c" }]), /a\\\|b/);

    const dir = mkdtempSync(join(tmpdir(), "pr-gate-"));
    try {
      const badEvent = join(dir, "bad.json");
      writeFileSync(badEvent, "{}");
      const code = await main(["--event", badEvent, "--base", "HEAD", "--head", "HEAD"]);
      assert.equal(code, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

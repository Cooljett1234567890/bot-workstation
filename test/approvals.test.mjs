import test from "node:test";
import assert from "node:assert/strict";
import { requestApproval, decideApproval, listApprovals, setApprovalNotifier, clearApprovals } from "../core/approvals.mjs";

test("approval queue waits for allow and deny", async () => {
  const seen = [];
  const resolved = [];
  setApprovalNotifier((a) => seen.push(["pending", a]), (r) => resolved.push(r));
  const p1 = requestApproval({ botId: "bot_test", tool: "bash", title: "bash wants approval", detail: "echo hi" });
  assert.equal(listApprovals().length, 1);
  assert.equal(seen[0][0], "pending");
  assert.equal(seen[0][1].detail, "echo hi");
  const id1 = seen[0][1].id;
  assert.equal(decideApproval(id1, "allow").ok, true);
  assert.equal(await p1, "allow");
  assert.equal(listApprovals().length, 0);
  assert.equal(resolved[0].decision, "allow");

  const p2 = requestApproval({ botId: "bot_test", tool: "write", title: "write", detail: "x" });
  const a2 = listApprovals()[0];
  decideApproval(a2.id, "deny");
  assert.equal(await p2, "deny");
  assert.equal(decideApproval(a2.id, "allow").ok, false);
});

test("approval queue default-denies on timeout and scrubs detail", async () => {
  const prev = process.env.BOTWS_APPROVAL_TIMEOUT_MS;
  process.env.BOTWS_APPROVAL_TIMEOUT_MS = "60";
  try {
    const p = requestApproval({ botId: "bot_x", tool: "bash", title: "bash", detail: "curl -H 'Authorization: Bearer supersecretvalue123'" });
    const a = listApprovals()[0];
    assert.ok(!a.detail.includes("supersecretvalue123"));
    assert.equal(await p, "deny");
  } finally {
    if (prev === undefined) delete process.env.BOTWS_APPROVAL_TIMEOUT_MS;
    else process.env.BOTWS_APPROVAL_TIMEOUT_MS = prev;
    clearApprovals();
  }
});

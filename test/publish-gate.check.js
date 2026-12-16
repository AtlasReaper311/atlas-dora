import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The production job is allowed to start only for the explicit publish step.
// Expectations below are the current workflow, not a second copy of its if.

const DEV_PUSH_IS_ALLOWED = false;
const DISPATCH_OFF_MAIN_IS_ALLOWED = true;

const source = readFileSync(
  new URL("../.github/workflows/deploy.yml", import.meta.url),
  "utf8",
);

const CONDITIONS = {
  "github.event_name == 'workflow_dispatch' || github.ref_name != 'main'": (event, ref) =>
    event === "workflow_dispatch" || ref !== "main",
  "github.event_name == 'workflow_dispatch'": (event) => event === "workflow_dispatch",
  "github.event_name == 'workflow_dispatch' && github.ref_name == 'main'": (event, ref) =>
    event === "workflow_dispatch" && ref === "main",
};

function starts(text, event, ref) {
  const jobsAt = text.indexOf("\njobs:\n");
  if (jobsAt < 0) {
    throw new Error("deploy workflow has no jobs block");
  }
  const trigger = text.slice(0, jobsAt);
  if (!new RegExp("^ {2}" + event + ":", "m").test(trigger)) {
    return false;
  }
  if (event === "push") {
    const start = trigger.search(/^ {2}push:/m);
    const rest = trigger.slice(start);
    const boundary = rest.slice(1).search(/\n {2}[a-z]/);
    const block = boundary < 0 ? rest : rest.slice(0, boundary + 1);
    const bracket = block.match(/branches:\s*\[([^\]]+)\]/);
    if (!bracket) {
      throw new Error("push trigger has no branch list");
    }
    const names = bracket[1].split(",").map((name) => name.trim().replace(/['"]/g, ""));
    if (!names.includes(ref)) {
      return false;
    }
  }
  const conditionMatch = text.slice(jobsAt).match(/\n {4}if: \$\{\{([^}]+)\}\}/);
  if (!conditionMatch) {
    return true;
  }
  const condition = conditionMatch[1].replace(/\s+/g, " ").trim().replaceAll('"', "'");
  const rule = CONDITIONS[condition];
  if (!rule) {
    throw new Error(`unrecognised publish condition: ${condition}`);
  }
  return rule(event, ref);
}

function usesPublishGate(text) {
  return (
    text.includes("require_publish_checks.py") ||
    text.includes("/.github/workflows/deploy-worker.yml@") ||
    text.includes("/.github/workflows/validate-static.yml@")
  );
}

const GATE_REF = "d1b1b308301c1413788a201bbcc128e117495f8d";

function jobBlock(text, job) {
  const jobsAt = text.indexOf("\njobs:\n");
  if (jobsAt < 0) {
    throw new Error("deploy workflow has no jobs block");
  }
  const jobs = text.slice(jobsAt);
  const start = jobs.search(new RegExp(`\\n {2}${job}:`));
  if (start < 0) {
    return "";
  }
  const rest = jobs.slice(start + 1);
  const boundary = rest.slice(1).search(/\n {2}[a-z]/);
  return boundary < 0 ? rest : rest.slice(0, boundary + 1);
}

function conditionRule(block) {
  const condition = block.match(/\n {4}if: \$\{\{([^}]+)\}\}/);
  if (!condition) {
    return null;
  }
  const normalized = condition[1].replace(/\s+/g, " ").trim().replaceAll('"', "'");
  const rule = CONDITIONS[normalized];
  if (!rule) {
    throw new Error(`unrecognised publish condition: ${normalized}`);
  }
  return rule;
}

// The wait is valid only on the explicit publish step. A push must not
// enter the job, and the job must pin the gate that waits for running CI.
function dispatchWait(text) {
  const block = jobBlock(text, "checks-passed");
  if (
    !block.includes("timeout-minutes: 35") ||
    !block.includes(`ref: ${GATE_REF}`) ||
    !block.includes('ATLAS_PUBLISH_WAIT_SECONDS: "1800"') ||
    !block.includes("require_publish_checks.py") ||
    !block.includes("steps.decide.outputs.decision != 'publish'") ||
    !block.includes("exit 1")
  ) {
    return false;
  }
  const rule = conditionRule(block);
  if (!rule) {
    const jobsAt = text.indexOf("\njobs:\n");
    const trigger = text.slice(0, jobsAt);
    return /^\s*workflow_dispatch:/m.test(trigger) && !/^\s*push:/m.test(trigger);
  }
  return rule("workflow_dispatch", "main") && !rule("push", "main") && !rule("push", "dev");
}

function explicitPublishAllowed(text) {
  const deploy = jobBlock(text, "deploy");
  return (
    starts(text, "workflow_dispatch", "main") &&
    !starts(text, "push", "main") &&
    dispatchWait(text) &&
    deploy.includes(`deploy-worker.yml@${GATE_REF}`) &&
    deploy.includes("caller_event: ${{ github.event_name }}") &&
    !text.includes("c129326d68fcec0481eb475c4b101d6a3ffe7eb7")
  );
}

test("a valid production publish is allowed", () => {
  assert.equal(starts(source, "workflow_dispatch", "main"), true);
  assert.equal(usesPublishGate(source), true);
  assert.equal(explicitPublishAllowed(source), true);
});

test("a push to main is refused", () => {
  assert.equal(starts(source, "push", "main"), false);
});

test("any other main event is refused", () => {
  for (const event of ["pull_request", "workflow_run", "schedule"]) {
    assert.equal(starts(source, event, "main"), false, event);
  }
});

test("a push to dev is refused", () => {
  assert.equal(starts(source, "push", "dev"), DEV_PUSH_IS_ALLOWED);
});

test("a dispatch off main still starts the deploy job", () => {
  assert.equal(starts(source, "workflow_dispatch", "dev"), DISPATCH_OFF_MAIN_IS_ALLOWED);
});

test("a push-to-main workflow is detected", () => {
  const invalid = [
    "on:",
    "  push:",
    "    branches: [main]",
    "jobs:",
    "  deploy:",
    "    uses: AtlasReaper311/atlas-infra/.github/workflows/deploy-worker.yml@example",
    "",
  ].join("\n");
  assert.equal(starts(invalid, "push", "main"), true);
  assert.equal(starts(source, "push", "main"), false);
});

test("an invalid publish is refused", () => {
  const stalePin = source.replaceAll(GATE_REF, "c129326d68fcec0481eb475c4b101d6a3ffe7eb7");
  const noWait = source.replace('ATLAS_PUBLISH_WAIT_SECONDS: "1800"', 'ATLAS_PUBLISH_WAIT_SECONDS: "0"');
  const refuseOnly = source.replace(
    "steps.decide.outputs.decision != 'publish'",
    "steps.decide.outputs.decision == 'refuse'",
  );
  const push = [
    "on:",
    "  push:",
    "    branches: [main]",
    "jobs:",
    "  checks-passed:",
    "    timeout-minutes: 35",
    "    steps:",
    "      - name: Check out publish gate",
    "        with:",
    `          ref: ${GATE_REF}`,
    "      - name: Decide whether production can publish",
    "        env:",
    '          ATLAS_PUBLISH_WAIT_SECONDS: "1800"',
    "        run: python3 .atlas-publish-gate/scripts/require_publish_checks.py",
    "      - name: Block a publish whose checks have not passed",
    "        if: ${{ steps.decide.outputs.decision != 'publish' }}",
    "        run: exit 1",
    "  deploy:",
    `    uses: AtlasReaper311/atlas-infra/.github/workflows/deploy-worker.yml@${GATE_REF}`,
    "    with:",
    "      caller_event: ${{ github.event_name }}",
    "",
  ].join("\n");
  assert.equal(explicitPublishAllowed(source), true);
  assert.equal(explicitPublishAllowed(stalePin), false);
  assert.equal(explicitPublishAllowed(noWait), false);
  assert.equal(explicitPublishAllowed(refuseOnly), false);
  assert.equal(starts(push, "push", "main"), true);
  assert.equal(explicitPublishAllowed(push), false);
});

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { buildTaskOutcome, isProductAccepted } from "../src/agent/task-outcome.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const schemas = readFileSync(path.join(root, "src/agent/tool-schemas.js"), "utf8");
const catalog = readFileSync(path.join(root, "src/agent/tool-catalog.js"), "utf8");
const intel = readFileSync(path.join(root, "src/agent/tools/project-intel-tools.js"), "utf8");
const create = readFileSync(path.join(root, "src/agent/agent-create.js"), "utf8");

test("v1.59 CREATE profile lists preview eyes tools", () => {
  assert.match(schemas, /CREATE_PROFILE_TOOL_NAMES[\s\S]*preview_request/);
  assert.match(schemas, /CREATE_PROFILE_TOOL_NAMES[\s\S]*preview_status/);
  assert.match(schemas, /CREATE_PROFILE_TOOL_NAMES[\s\S]*preview_logs/);
});

test("v1.59 EDIT profile lists preview_request", () => {
  assert.match(schemas, /EDIT_PROFILE_TOOL_NAMES[\s\S]*preview_request/);
});

test("v1.59 preview_request catalog documents multipart", () => {
  assert.match(catalog, /name: 'preview_request'/);
  assert.match(catalog, /multipart/);
  assert.match(catalog, /contentBase64/);
});

test("v1.59 preview_request runtime handles multipart and NO_RESPONSE", () => {
  assert.match(intel, /multipart\/form-data/);
  assert.match(intel, /NO_RESPONSE/);
  assert.match(intel, /contentBase64/);
});

test("v1.59 browser signal not only English UI keywords", () => {
  assert.match(create, /hasWebUi/);
  assert.doesNotMatch(
    create.split("isBrowserSignal")[1].slice(0, 400),
    /button\|modal\|click\|render\|layout/,
  );
});

test("task outcome never accepts unverified as complete", () => {
  const o = buildTaskOutcome({
    writes: 5,
    complete: true,
    checks: [{ name: "upload", status: "unverified" }],
    promotedFiles: ["public/app.js"],
  });
  assert.equal(o.complete, false);
  assert.equal(isProductAccepted(o), false);
});

test("task outcome complete only when checks pass and promoted", () => {
  const o = buildTaskOutcome({
    writes: 3,
    complete: true,
    checks: [{ name: "syntax", status: "pass" }, { name: "http", status: "pass" }],
    promotedFiles: ["public/index.html"],
  });
  assert.equal(o.complete, true);
  assert.equal(isProductAccepted(o), true);
});

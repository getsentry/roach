/**
 * The vitest integration of `@sentry/roach` (`@sentry/roach/vitest` and
 * `@sentry/roach/vitest/setup`). Each
 * test runs vitest in a child process on a small project with a
 * `roach.json`, against a service and an upstream in this process.
 */
import { spawn } from "node:child_process";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RoachService } from "../src/service.ts";
import { startTestService, startUpstream, TOKEN } from "./harness.ts";

const TENANT = "acme/vitest";
const ROOT = path.resolve(import.meta.dirname, "..");

let origin: string;
let liveRequests: string[];
let directory: string;
let project: string;
let service: RoachService;

/** A test file of the project. `FAIL` makes its second test fail. */
const testFile = (model: string) => `
import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

const send = async (model) => {
  const response = await fetch(\`\${process.env.UPSTREAM}/v1/messages\`, {
    method: "POST",
    body: JSON.stringify({ model }),
  });
  await response.text();
  return response.headers.get("x-roach");
};

it("passes", async () => {
  const via = await send("${model}");
  // Without Roach the request goes direct, so no proxy marks it.
  if (process.env.EXPECT_DIRECT) expect(via).toBeNull();
  else expect(via).toMatch(/^(live|replayed)$/);
  // A child process sends through the session of its test too.
  execFileSync(process.execPath, [
    "-e",
    \`fetch("\${process.env.UPSTREAM}/v1/messages", { method: "POST", body: JSON.stringify({ model: "${model}-child" }) }).then((r) => r.text())\`,
  ]);
});

it.skipIf(!process.env.FAIL)("fails", async () => {
  await send("${model}-fail");
  throw new Error("expected");
});
`;

/** Run vitest on the project. Returns its exit code and output. */
function runVitest(
  env: Record<string, string>,
): Promise<{ code: number | null; output: string }> {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, "node_modules/vitest/vitest.mjs"), "run"],
    {
      cwd: project,
      env: {
        PATH: process.env.PATH,
        UPSTREAM: origin,
        ROACH_URL: service.url,
        ...env,
      },
    },
  );
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk));
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, output }));
  });
}

/** Write the vitest config of the project, with more setup files after Roach's. */
function writeVitestConfig(setupFiles: string[] = []): Promise<void> {
  const setup = ["@sentry/roach/vitest/setup", ...setupFiles];
  return writeFile(
    path.join(project, "vitest.config.ts"),
    `export default {
  test: {
    include: ["*.fixture.ts"],
    globalSetup: ["@sentry/roach/vitest"],
    setupFiles: ${JSON.stringify(setup)},
  },
};
`,
  );
}

/** The sessions of the recordings of the tenant. */
async function recordedSessions(): Promise<string[]> {
  const rule = path.join(directory, TENANT, "model");
  const files = await readdir(rule).catch(() => []);
  const sessions = await Promise.all(
    files.map(async (file) => {
      const text = await readFile(path.join(rule, file), "utf8");
      return (JSON.parse(text) as { session?: string }).session ?? "";
    }),
  );
  return sessions.toSorted((a, b) => a.localeCompare(b));
}

beforeEach(async () => {
  liveRequests = [];
  ({ origin } = await startUpstream((incoming, outgoing) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      liveRequests.push(Buffer.concat(chunks).toString("utf8"));
      outgoing.writeHead(200, { "content-type": "application/json" });
      outgoing.end(`{"n":${liveRequests.length}}`);
    });
  }));
  ({ service, directory } = await startTestService());

  project = await mkdtemp(path.join(tmpdir(), "roach-vitest-"));
  await symlink(
    path.join(ROOT, "node_modules"),
    path.join(project, "node_modules"),
  );
  await writeFile(
    path.join(project, "roach.json"),
    JSON.stringify({
      tenant: TENANT,
      allow: [origin],
      // The upstream is on loopback, which the default skips.
      noProxy: "none.invalid",
      rules: [{ name: "model", match: { method: "POST", url: `${origin}/` } }],
    }),
  );
  await writeVitestConfig();
  await writeFile(path.join(project, "a.fixture.ts"), testFile("a"));
  await writeFile(path.join(project, "b.fixture.ts"), testFile("b"));
});

afterEach(async () => {
  await rm(project, { recursive: true, force: true });
});

describe("vitest", () => {
  it("records each test in its own session, then replays", async () => {
    const recorded = await runVitest({ ROACH_TOKEN: TOKEN, FAIL: "1" });
    expect(recorded).toMatchObject({ code: 1 });
    expect(recorded.output).toContain("Roach (auto):");
    // Each test file runs in its own worker, at the same time. The failed
    // tests keep their recordings too.
    await expect(recordedSessions()).resolves.toEqual([
      "a.fixture.ts > fails",
      "a.fixture.ts > passes",
      "a.fixture.ts > passes",
      "b.fixture.ts > fails",
      "b.fixture.ts > passes",
      "b.fixture.ts > passes",
    ]);
    expect(liveRequests).toHaveLength(6);

    // The failed tests replay too, so they fail on their assertion only.
    const replayed = await runVitest({
      ROACH_TOKEN: TOKEN,
      ROACH_MODE: "replay",
      FAIL: "1",
    });
    expect(replayed).toMatchObject({ code: 1 });
    expect(replayed.output).toContain("Roach (replay):");
    expect(replayed.output).toContain("model 6 replayed, 0 live");
    expect(replayed.output).not.toContain("had no recording");
    expect(liveRequests).toHaveLength(6);
  });

  it("sends requests direct without the token", async () => {
    const result = await runVitest({ EXPECT_DIRECT: "1" });
    expect(result).toMatchObject({ code: 0 });
    expect(result.output).toContain("no ROACH_TOKEN, so Roach is off");
    expect(liveRequests).toHaveLength(4);
    await expect(recordedSessions()).resolves.toEqual([]);

    // A mode that asks for a run needs the token.
    const replay = await runVitest({ ROACH_MODE: "replay" });
    expect(replay.code).toBe(1);
    expect(replay.output).toContain("ROACH_MODE=replay needs ROACH_TOKEN");
    expect(liveRequests).toHaveLength(4);
  });

  it("sends requests direct in off mode, without the service", async () => {
    const result = await runVitest({
      ROACH_MODE: "off",
      ROACH_URL: "http://127.0.0.1:1",
      EXPECT_DIRECT: "1",
    });
    expect(result).toMatchObject({ code: 0 });
    expect(liveRequests).toHaveLength(4);
    await expect(recordedSessions()).resolves.toEqual([]);
  });

  it("keeps its control calls out of an HTTP mock of the tests", async () => {
    // Like MSW or nock with no handler: the mock refuses every request
    // through node:http and node:https.
    await writeFile(
      path.join(project, "mock.setup.ts"),
      `import http from "node:http";
import https from "node:https";

const refuse = () => {
  throw new Error("mock: unhandled request");
};
http.request = refuse;
https.request = refuse;
`,
    );
    await writeVitestConfig(["./mock.setup.ts"]);
    const result = await runVitest({ ROACH_TOKEN: TOKEN });
    expect(result).toMatchObject({ code: 0 });
    await expect(recordedSessions()).resolves.toHaveLength(4);
  });

  it("fails a test whose request has no recording in replay mode", async () => {
    const result = await runVitest({
      ROACH_TOKEN: TOKEN,
      ROACH_MODE: "replay",
    });
    expect(result.code).toBe(1);
    expect(result.output).toContain("had no recording in replay mode");
    expect(liveRequests).toHaveLength(0);
  });

  it("shows what changed in the request of a miss", async () => {
    await runVitest({ ROACH_TOKEN: TOKEN });
    await writeFile(path.join(project, "a.fixture.ts"), testFile("a-changed"));

    const result = await runVitest({
      ROACH_TOKEN: TOKEN,
      ROACH_MODE: "replay",
    });

    expect(result.code).toBe(1);
    expect(result.output).toMatch(
      /- a\.fixture\.ts > passes: model\/[0-9a-f]{64}\.json\n {2}Changed at character \d+ of the request of model\/[0-9a-f]{64}\.json\. See miss\.recorded and miss\.request on the roach\.request span in Sentry\.\n/,
    );
    // CI logs are public, so the output has no text of either request.
    expect(result.output).not.toContain(String.raw`{\"model\":\"a\"}`);
    expect(result.output).not.toContain("a-changed");
  });
});

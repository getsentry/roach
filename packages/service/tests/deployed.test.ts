/**
 * Roach as it runs in production (`deploy/gcp/`), on one machine.
 *
 * - The service runs from the command line, with a config file, a fixed
 *   certificate authority, a GCS bucket, and Sentry.
 * - A TLS server in front of it does what the load balancer does: it ends
 *   TLS, writes a PROXY protocol v1 header with the address of the client,
 *   and passes the bytes to the service.
 * - A local server plays the GCS JSON API and the metadata server of the
 *   VM. Another one plays Sentry.
 * - Each CI job runs the GitHub Action (`packages/roach/src/action.ts`). Its command sends
 *   HTTPS through the service with only the proxy variables of its run.
 * - The GCS server can fail, so the test sees what the client, the log,
 *   and Sentry get from an unexpected error.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import tls from "node:tls";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RoachServiceConfig } from "../src/service.ts";

const execFileAsync = promisify(execFile);
const ROOT = path.join(import.meta.dirname, "..");
const TOKEN = "roach-write-token";
const TENANT = "getsentry/junior";
const BUCKET = "roach-recordings";
const GCS_TOKEN = "vm-access-token";
/** The body of a failed GCS call. Only Sentry may get it. */
const GCS_FAILURE = "gcs-failure-body-text";
/** A credential in the query of each model request, as some APIs take it. */
const QUERY_KEY = "query-api-key-0123456789";

let directory: string;
let hostCertFile: string;
let caCert: string;
const objects = new Map<string, string>();
const envelopes: string[] = [];
/** A metric or a span that the service sent to Sentry. */
interface TelemetryItem {
  name: string;
  value?: number;
  attributes: Record<string, unknown>;
}
const metrics: TelemetryItem[] = [];
const spans: TelemetryItem[] = [];
/** An error event that the service sent to Sentry. */
interface ErrorEvent {
  event_id: string;
  tags?: Record<string, string>;
  exception: { values: Array<{ type: string; value: string }> };
}
const events: ErrorEvent[] = [];
/** The GCS calls that fail with HTTP 503. */
let failGcs: "read" | "write" | undefined;
/** What the service wrote to stderr. */
let serviceLog = "";
const upstreamHeaders: IncomingHttpHeaders[] = [];
let liveRequests = 0;
let upstreamOrigin: string;
let frontUrl: string;
let service: ChildProcess;
const servers: Array<{ close(callback: () => void): unknown }> = [];

/** The environment of a child process, without proxy variables. */
function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(https?_proxy|no_proxy|all_proxy)$/i.test(name),
    ),
  );
  return { ...env, ...extra };
}

async function listen(server: net.Server, host = "127.0.0.1") {
  servers.push(server);
  server.listen(0, host);
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

/**
 * Keep the metrics, the spans, and the error events of a Sentry envelope.
 * Metrics and spans are lists of items with typed attributes.
 */
function readEnvelope(envelope: string) {
  envelopes.push(envelope);
  // A header line, then a header line and a payload line for each item.
  const [, ...lines] = envelope.split("\n").filter(Boolean);
  for (let index = 0; index + 1 < lines.length; index += 2) {
    const { type } = JSON.parse(lines[index]!) as { type: string };
    if (type === "event") events.push(JSON.parse(lines[index + 1]!));
    const list = { trace_metric: metrics, span: spans }[type];
    if (!list) continue;
    const { items } = JSON.parse(lines[index + 1]!) as {
      items: Array<
        Omit<TelemetryItem, "attributes"> & {
          attributes: Record<string, { value: unknown }>;
        }
      >;
    };
    for (const item of items) {
      list.push({
        ...item,
        attributes: Object.fromEntries(
          Object.entries(item.attributes).map(([name, { value }]) => [
            name,
            value,
          ]),
        ),
      });
    }
  }
}

/**
 * An Anthropic Messages stream with its usage. The first event gives the
 * input tokens, and `message_delta` gives the total output tokens.
 */
const modelStream = (n: number) =>
  [
    {
      type: "message_start",
      message: {
        model: "claude-test",
        usage: {
          input_tokens: 10,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: 20,
          output_tokens: 1,
        },
      },
    },
    { type: "message_delta", n, usage: { output_tokens: 7 } },
    { type: "message_stop" },
  ]
    .map((data) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`)
    .join("");

/** The `gen_ai` attributes of a response of `modelStream`. */
const MODEL_USAGE = {
  "gen_ai.operation.name": "chat",
  "gen_ai.request.model": "anthropic/claude-test",
  "gen_ai.usage.input_tokens": 130,
  "gen_ai.usage.output_tokens": 7,
  "gen_ai.usage.cache_read.input_tokens": 100,
  "gen_ai.usage.cache_creation.input_tokens": 20,
};

/** The metrics of one request of the `model` rule. */
function requestMetrics(mode: string, result: string) {
  const attributes = {
    "roach.tenant": TENANT,
    "roach.mode": mode,
    "roach.rule": "model",
    "roach.origin": upstreamOrigin,
    "roach.result": result,
  };
  return [
    { name: "roach.request", value: 1, attributes },
    {
      name: "roach.request.duration",
      value: expect.any(Number),
      attributes,
    },
  ];
}

/**
 * Run one CI job: the action (`packages/roach/src/action.ts`) with a command that sends
 * one HTTPS request with plain `fetch`. With `refused`, the command then
 * calls an origin that is not in `allow`. Returns the exit code and the
 * stderr of the action, what the command saw, and the job summary.
 */
async function ciJob(job: {
  /** `replay` for a job that must not record. Defaults to `auto`. */
  mode?: "replay";
  /** Run the job without the token, as a fork. */
  noToken?: boolean;
  runId: string;
  prompt: string;
  refused?: string;
  /** The `page` query parameter of the request. Defaults to 1. */
  page?: number;
}): Promise<{
  exitCode: number;
  stderr: string;
  response: { status: number; source: string | null; body: string };
  token: string | null;
  actions: string[];
  trusted: string;
  summary: string;
}> {
  const workspace = await mkdtemp(path.join(directory, "job-"));
  const config = {
    allow: [upstreamOrigin],
    rules: [{ name: "model", match: { method: "POST" } }],
  };
  await writeFile(path.join(workspace, "roach.json"), JSON.stringify(config));
  await writeFile(
    path.join(workspace, "job.mjs"),
    `import { readFileSync } from "node:fs";
const response = await fetch(${JSON.stringify(`${upstreamOrigin}/v1/messages?key=${QUERY_KEY}&page=${job.page ?? 1}`)}, {
  method: "POST",
  body: JSON.stringify({ model: "anthropic/claude-test", prompt: ${JSON.stringify(job.prompt)} }),
});
const body = await response.text();
${job.refused ? `await fetch(${JSON.stringify(job.refused)}).catch(() => {});` : ""}
console.log(JSON.stringify({
  response: { status: response.status, source: response.headers.get("x-roach"), body },
  token: process.env.INPUT_TOKEN ?? null,
  actions: Object.keys(process.env).filter((name) => name.startsWith("ACTIONS_")),
  trusted: readFileSync(process.env.NODE_EXTRA_CA_CERTS, "utf8"),
}));
`,
  );
  const summary = path.join(workspace, "summary.md");
  const action = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      "--disable-warning=ExperimentalWarning",
      path.join(ROOT, "../roach/src/action.ts"),
    ],
    {
      cwd: workspace,
      env: childEnv({
        // The action trusts the TLS certificate of the service, as a CI job
        // trusts a public one.
        NODE_EXTRA_CA_CERTS: hostCertFile,
        GITHUB_REPOSITORY: TENANT,
        GITHUB_RUN_ID: job.runId,
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_JOB: "test",
        GITHUB_REF: "refs/heads/main",
        GITHUB_STEP_SUMMARY: summary,
        // The tokens of the runner. The command must not get them.
        ACTIONS_RUNTIME_TOKEN: "runner-runtime-token",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner-oidc-token",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example/oidc",
        INPUT_RUN: "node job.mjs > result.json",
        INPUT_URL: frontUrl,
        INPUT_TOKEN: job.noToken ? "" : TOKEN,
        ROACH_MODE: job.mode ?? "",
      }),
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let stderr = "";
  action.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
    process.stderr.write(chunk);
  });
  const [exitCode] = (await once(action, "exit")) as [number];
  const result = JSON.parse(
    await readFile(path.join(workspace, "result.json"), "utf8"),
  );
  return {
    exitCode,
    stderr,
    ...result,
    summary: await readFile(summary, "utf8"),
  };
}

beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "roach-deployed-"));
  // A fixed authority, as Terraform makes it, and one certificate for the
  // TLS server and the upstream.
  const caKeyFile = path.join(directory, "ca.key");
  const caCertFile = path.join(directory, "ca.crt");
  hostCertFile = path.join(directory, "host.crt");
  const hostKeyFile = path.join(directory, "host.key");
  await execFileAsync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-keyout",
    caKeyFile,
    "-out",
    caCertFile,
    "-subj",
    "/CN=Test Roach CA",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-addext",
    "keyUsage=critical,keyCertSign,cRLSign",
  ]);
  await execFileAsync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-keyout",
    hostKeyFile,
    "-out",
    hostCertFile,
    "-subj",
    "/CN=localhost",
    "-addext",
    "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:127.0.0.2",
  ]);
  caCert = await readFile(caCertFile, "utf8");
  const host = {
    cert: await readFile(hostCertFile, "utf8"),
    key: await readFile(hostKeyFile, "utf8"),
  };

  // The upstream API. It is not on `localhost`, so `NO_PROXY` keeps it.
  const upstream = https.createServer(host, (incoming, outgoing) => {
    liveRequests += 1;
    upstreamHeaders.push(incoming.headers);
    outgoing.writeHead(200, { "content-type": "text/event-stream" });
    outgoing.end(modelStream(liveRequests));
  });
  upstreamOrigin = `https://127.0.0.2:${await listen(upstream, "127.0.0.2")}`;

  // The GCS JSON API and the metadata server of the VM.
  const gcs = createServer((incoming, outgoing) => {
    const url = new URL(incoming.url!, "http://gcs");
    if (url.pathname.startsWith("/computeMetadata/")) {
      if (incoming.headers["metadata-flavor"] !== "Google") {
        outgoing.writeHead(403).end();
        return;
      }
      outgoing.end(
        JSON.stringify({ access_token: GCS_TOKEN, expires_in: 3600 }),
      );
      return;
    }
    if (incoming.headers.authorization !== `Bearer ${GCS_TOKEN}`) {
      outgoing.writeHead(401).end();
      return;
    }
    const upload = `/upload/storage/v1/b/${BUCKET}/o`;
    const read = `/storage/v1/b/${BUCKET}/o/`;
    const failing = failGcs && { read, write: upload }[failGcs];
    if (failing && url.pathname.startsWith(failing)) {
      incoming.resume();
      outgoing.writeHead(503).end(GCS_FAILURE);
      return;
    }
    if (incoming.method === "POST" && url.pathname === upload) {
      let body = "";
      incoming.on("data", (chunk: Buffer) => (body += chunk.toString()));
      incoming.on("end", () => {
        objects.set(url.searchParams.get("name")!, body);
        outgoing.end("{}");
      });
      return;
    }
    if (incoming.method === "GET" && url.pathname.startsWith(read)) {
      const object = objects.get(
        decodeURIComponent(url.pathname.slice(read.length)),
      );
      if (object === undefined) outgoing.writeHead(404).end();
      else outgoing.end(object);
      return;
    }
    outgoing.writeHead(404).end();
  });
  const gcsHost = `127.0.0.1:${await listen(gcs)}`;

  const sentry = createServer((incoming, outgoing) => {
    let envelope = "";
    incoming.setEncoding("utf8");
    incoming.on("data", (chunk: string) => (envelope += chunk));
    incoming.on("end", () => {
      readEnvelope(envelope);
      outgoing.end("{}");
    });
  });
  const sentryPort = await listen(sentry);

  // The service listens on a free port. The TLS server takes its place.
  const probe = net.createServer();
  const servicePort = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  servers.splice(servers.indexOf(probe), 1);
  const front = tls.createServer(host, (socket) => {
    const backend = net.connect(servicePort, "127.0.0.1");
    backend.write(
      `PROXY TCP4 ${socket.remoteAddress} 127.0.0.1 ${socket.remotePort} 443\r\n`,
    );
    socket.pipe(backend).pipe(socket);
    backend.on("error", () => socket.destroy());
    socket.on("error", () => backend.destroy());
  });
  frontUrl = `https://localhost:${await listen(front)}`;

  const config: RoachServiceConfig = {
    host: "127.0.0.1",
    port: servicePort,
    publicUrl: frontUrl,
    bucket: BUCKET,
    // The upstream is on 127.0.0.2 here. A deployed service has no such
    // option, so runs reach only public addresses.
    privateNetworks: true,
    writeTokenHash: createHash("sha256").update(TOKEN).digest("hex"),
    ca: { cert: caCert, key: await readFile(caKeyFile, "utf8") },
    sentryDsn: `http://public@127.0.0.1:${sentryPort}/1`,
    proxyProtocol: true,
  };
  const configFile = path.join(directory, "config.json");
  await writeFile(configFile, JSON.stringify(config));
  service = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      "--disable-warning=ExperimentalWarning",
      path.join(ROOT, "src/cli.ts"),
      "service",
      configFile,
    ],
    {
      env: childEnv({
        STORAGE_EMULATOR_HOST: `http://${gcsHost}`,
        GCE_METADATA_HOST: gcsHost,
        // The service trusts the upstream, as it trusts public APIs.
        NODE_EXTRA_CA_CERTS: hostCertFile,
      }),
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  service.stderr!.on("data", (chunk: Buffer) => {
    serviceLog += chunk.toString();
    process.stderr.write(chunk);
  });
  const [line] = (await once(service.stdout!, "data")) as [Buffer];
  const { url } = JSON.parse(line.toString()) as { url: string };
  if (url !== frontUrl) throw new Error(`The service printed ${url}`);
});

afterAll(async () => {
  if (service.exitCode === null) {
    service.kill("SIGTERM");
    await once(service, "exit");
  }
  await Promise.all(
    servers.map(
      (server) => new Promise<void>((resolve) => server.close(() => resolve())),
    ),
  );
  await rm(directory, { recursive: true, force: true });
});

describe("deployed roach", () => {
  it("records and replays with the token, and counts in Sentry", async () => {
    const refusedOrigin = "127.0.0.3:8443";
    const writer = await ciJob({
      runId: "writer",
      prompt: "hi",
      refused: `https://${refusedOrigin}/`,
    });
    expect(writer.exitCode).toBe(0);
    expect(writer.response).toEqual({
      status: 200,
      source: "live",
      body: modelStream(1),
    });
    expect(writer.summary).toContain("1 recordings new or changed");
    // The command never sees the token or the tokens of the runner.
    expect(writer.token).toBeNull();
    expect(writer.actions).toEqual([]);
    // It trusts the authority of the service, which a restart keeps, and
    // still trusts the certificates that the job trusted.
    expect(writer.trusted).toContain(caCert.trim());
    expect(writer.trusted).toContain(
      (await readFile(hostCertFile, "utf8")).trim(),
    );
    // The recording, and the sample of its request.
    expect([...objects.keys()]).toEqual([
      expect.stringMatching(/^getsentry\/junior\/model\/[0-9a-f]{64}\.json$/),
      expect.stringMatching(
        /^getsentry\/junior\/_requests\/model\/[0-9a-f]{64}\.json$/,
      ),
    ]);

    // A job in replay mode replays the recording.
    const fork = await ciJob({ mode: "replay", runId: "fork", prompt: "hi" });
    expect(fork.exitCode).toBe(0);
    expect(fork.response).toEqual({
      status: 200,
      source: "replayed",
      body: modelStream(1),
    });
    expect(liveRequests).toBe(1);

    // A request without a recording fails the step, and the summary names it.
    const miss = await ciJob({
      mode: "replay",
      runId: "miss",
      prompt: "hi",
      page: 2,
    });
    expect(miss.response.status).toBe(412);
    expect(miss.exitCode).toBe(1);
    expect(miss.summary).toMatch(/^- test: model\/[0-9a-f]{64}\.json$/m);
    // The summary shows where the request changed, but no text of it. CI
    // logs can be public. Sentry gets the text.
    expect(miss.summary).toContain("Changed at character");
    expect(miss.summary).not.toContain(String.raw`\"prompt\":\"hi\"`);
    expect(liveRequests).toBe(1);

    // A failed GCS read gives the client only the id of the Sentry event,
    // never the body of the GCS response.
    failGcs = "read";
    const brokenRead = await ciJob({
      mode: "replay",
      runId: "broken-read",
      prompt: "hi",
    });
    expect(brokenRead.response.status).toBe(502);
    const readEvent =
      /^Roach error: internal error, Sentry event ([0-9a-f]{32})\n$/.exec(
        brokenRead.response.body,
      )?.[1];
    expect(readEvent).toBeDefined();

    // A failed GCS write at the end of a session fails the control call
    // the same way.
    failGcs = "write";
    const brokenWrite = await ciJob({
      runId: "broken-write",
      prompt: "new",
    });
    failGcs = undefined;
    expect(brokenWrite.response.source).toBe("live");
    expect(brokenWrite.exitCode).not.toBe(0);
    const writeEvent =
      /HTTP 500: \{"error":"internal error, Sentry event ([0-9a-f]{32})"\}/.exec(
        brokenWrite.stderr,
      )?.[1];
    expect(writeEvent).toBeDefined();
    expect(liveRequests).toBe(2);

    // Without the token, the command runs without Roach, and its requests
    // go direct.
    const direct = await ciJob({
      noToken: true,
      runId: "fork-direct",
      prompt: "hi",
    });
    expect(direct.exitCode).toBe(0);
    expect(direct.response).toMatchObject({ status: 200, source: null });
    expect(direct.summary).toContain("no token input, so Roach is off");
    expect(liveRequests).toBe(3);
    for (const text of [
      brokenRead.response.body,
      brokenRead.stderr,
      brokenRead.summary,
      brokenWrite.stderr,
      brokenWrite.summary,
    ]) {
      expect(text).not.toContain(GCS_FAILURE);
    }

    // The service sends its metrics when it stops.
    service.kill("SIGTERM");
    expect(await once(service, "exit")).toEqual([0, null]);
    const [key] = objects.keys();
    const relativeKey = key!.slice(`${TENANT}/`.length);

    // The log has the class and the status of an error, not its message.
    expect(serviceLog).toContain(
      `[roach] Request failed: GcsError HTTP 503, Sentry event ${readEvent}`,
    );
    expect(serviceLog).toContain(
      `[roach] Control failed: GcsError HTTP 503, Sentry event ${writeEvent}`,
    );
    expect(serviceLog).not.toContain(GCS_FAILURE);

    // Sentry gets each unexpected error with its message, and no event for
    // a miss or a refused request.
    expect(
      events.map(({ event_id, tags, exception }) => {
        const { type, value } = exception.values.at(-1)!;
        return { event_id, run: tags?.["roach.run.id"], type, value };
      }),
    ).toEqual([
      {
        event_id: readEvent,
        run: "broken-read-1",
        type: "GcsError",
        value: expect.stringContaining(`HTTP 503: ${GCS_FAILURE}`),
      },
      {
        event_id: writeEvent,
        run: undefined,
        type: "GcsError",
        value: expect.stringContaining(`HTTP 503: ${GCS_FAILURE}`),
      },
    ]);

    // Metrics have only attributes with few values: no key, no run, no
    // session, and no CI job.
    const labels = [
      "roach.tenant",
      "roach.mode",
      "roach.rule",
      "roach.origin",
      "roach.result",
      "roach.reason",
      "roach.key",
      "roach.run.id",
      "roach.session",
      "roach.ci.run_id",
    ];
    expect(
      metrics.map(({ name, value, attributes }) => ({
        name,
        value,
        attributes: Object.fromEntries(
          labels.flatMap((label) =>
            label in attributes ? [[label, attributes[label]]] : [],
          ),
        ),
      })),
    ).toEqual([
      // The live response is written before the request is counted.
      {
        name: "roach.recording.write",
        value: 1,
        attributes: {
          "roach.tenant": TENANT,
          "roach.mode": "auto",
          "roach.rule": "model",
          "roach.result": "written",
        },
      },
      ...requestMetrics("auto", "live"),
      // The client picks an origin that is not in `allow`, so the metric
      // does not name it.
      {
        name: "roach.request",
        value: 1,
        attributes: {
          "roach.tenant": TENANT,
          "roach.mode": "auto",
          "roach.origin": "other",
          "roach.result": "refused",
          "roach.reason": "notAllowed",
        },
      },
      ...requestMetrics("replay", "replayed"),
      ...requestMetrics("replay", "missed"),
      ...requestMetrics("auto", "live"),
    ]);

    // Only the spans of Roach: 5 for each run, 2 for each live request, 1
    // for the refused request, and 4 for request samples: one write, and
    // one read for the first miss of each of the 3 runs that miss.
    const ops = spans.map(({ attributes }) => attributes["sentry.op"]);
    expect(ops).toHaveLength(34);
    expect(new Set(ops)).toEqual(
      new Set([
        "roach.run.start",
        "roach.request",
        "roach.key",
        "roach.store.read",
        "roach.upstream",
        "roach.store.write",
        "roach.run.end",
      ]),
    );
    const span = (op: string, run: string, match: object = {}) =>
      spans.find(
        ({ attributes }) =>
          attributes["sentry.op"] === op &&
          attributes["roach.run.id"] === run &&
          Object.entries(match).every(
            ([name, value]) => attributes[name] === value,
          ),
      )?.attributes;
    expect(span("roach.run.start", "writer-1")).toMatchObject({
      "roach.tenant": TENANT,
      "roach.mode": "auto",
      "roach.ci.run_id": "writer",
      "roach.ci.job": "test",
      "roach.ci.repo": TENANT,
      "roach.ci.ref": "refs/heads/main",
    });
    expect(
      span("roach.request", "writer-1", { "roach.result": "live" }),
    ).toMatchObject({
      "roach.tenant": TENANT,
      "roach.mode": "auto",
      "roach.rule": "model",
      "roach.origin": upstreamOrigin,
      "roach.session": "test",
      "roach.ci.run_id": "writer",
      "http.response.status_code": 200,
      ...MODEL_USAGE,
    });
    // The span of a refused request names its origin.
    expect(
      span("roach.request", "writer-1", { "roach.result": "refused" }),
    ).toMatchObject({
      "roach.reason": "notAllowed",
      "roach.origin": refusedOrigin,
      "http.request.method": "CONNECT",
    });
    // A replay reports the usage of its recording: the call that it saved.
    expect(span("roach.request", "fork-1")).toMatchObject({
      "roach.result": "replayed",
      ...MODEL_USAGE,
    });
    expect(span("roach.request", "miss-1")).toMatchObject({
      "roach.result": "missed",
      "http.response.status_code": 412,
    });
    expect(span("roach.request", "miss-1")).not.toHaveProperty(
      "gen_ai.operation.name",
    );
    expect(span("roach.request", "broken-read-1")).toMatchObject({
      "http.response.status_code": 502,
    });
    // The first miss of each run looks for a request sample. The writer
    // found none. The miss found the writer's, and Sentry gets the redacted
    // text of the change, which its summary does not show. The change
    // is in the query, so the text shows the URL with its key redacted.
    expect(span("roach.request", "writer-1")).toMatchObject({
      "miss.sample": "none",
    });
    expect(span("roach.request", "writer-1")).not.toHaveProperty(
      "miss.changed_at",
    );
    expect(span("roach.request", "miss-1")).toMatchObject({
      "miss.sample": "found",
      "miss.changed_at": expect.any(Number),
      "miss.compared": relativeKey,
      "miss.recorded": expect.stringContaining(
        "/v1/messages?key=<<redacted>>&page=1\n",
      ),
      "miss.request": expect.stringContaining(
        "/v1/messages?key=<<redacted>>&page=2\n",
      ),
    });
    expect(span("roach.key", "writer-1")).toMatchObject({
      "roach.key": relativeKey,
    });
    expect(span("roach.store.read", "writer-1")).toMatchObject({
      "roach.key": relativeKey,
      "roach.result": "missed",
    });
    expect(span("roach.store.read", "fork-1")).toMatchObject({
      "roach.key": relativeKey,
      "roach.result": "replayed",
    });
    expect(span("roach.upstream", "writer-1")).toMatchObject({
      "roach.origin": upstreamOrigin,
      "http.response.status_code": 200,
    });
    expect(span("roach.store.write", "writer-1")).toMatchObject({
      "roach.recordings": 1,
      "roach.written": 1,
    });
    // The end of a run has its totals.
    expect(span("roach.run.end", "writer-1")).toMatchObject({
      "roach.replayed": 0,
      "roach.live": 1,
      "roach.missed": 0,
      "roach.passthrough": 0,
      "roach.refused": 1,
      "roach.written": 1,
      "roach.run.duration_ms": expect.any(Number),
    });
    expect(span("roach.run.end", "miss-1")).toMatchObject({
      "roach.missed": 1,
    });

    // Neither Sentry nor the store gets a credential. Only the text of the
    // change of a miss has a path.
    for (const secret of [TOKEN, GCS_TOKEN, QUERY_KEY, "/__roach/"]) {
      expect(envelopes.join("\n")).not.toContain(secret);
    }
    for (const object of objects.values()) {
      expect(object).not.toContain(QUERY_KEY);
    }
    for (const { attributes } of spans) {
      const { "miss.recorded": _, "miss.request": __, ...rest } = attributes;
      expect(JSON.stringify(rest)).not.toContain("/v1/messages");
    }
    // The upstream gets no trace headers.
    for (const headers of upstreamHeaders) {
      expect(headers).not.toHaveProperty("sentry-trace");
      expect(headers).not.toHaveProperty("baggage");
      expect(headers).not.toHaveProperty("traceparent");
    }
  });
});

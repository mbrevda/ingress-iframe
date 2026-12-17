import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  rm,
  writeFile,
} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {env} from "node:process";
import {after, before, describe, it} from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import {promisify} from "node:util";
import {chromium} from "playwright";
import {
  ADDON_SLUG,
  INGRESS_SESSION,
  INGRESS_TOKEN,
  type MockSupervisorHandle,
  startMockSupervisor,
} from "#test/integration/mockSupervisor.ts";

const execFileAsync = promisify(execFile);

type TokenResponse = {
  access_token: string;
  expires_in: number;
  refresh_token: string;
  token_type: string;
};

type WsMessage = {
  error?: {code?: string; message?: string};
  id?: number;
  result?: unknown;
  success?: boolean;
  type: string;
};

const HA_TAG = env.HA_TAG ?? "stable";
const HA_IMAGE = `ghcr.io/home-assistant/home-assistant:${HA_TAG}`;
const HA_PORT = Number(env.HA_TEST_PORT ?? "18123");
const HA_URL = `http://127.0.0.1:${HA_PORT}`;

async function waitForOnboarding(
  url: string,
  deadline = Date.now() + 120_000,
): Promise<void> {
  try {
    const res = await fetch(`${url}/api/onboarding`);
    if (res.ok) return;
  } catch {
    // Container still booting
  }
  if (Date.now() >= deadline) {
    throw new Error("Home Assistant did not become ready within 120000ms");
  }
  await delay(1000);
  await waitForOnboarding(url, deadline);
}

async function exchangeAuthCode(
  url: string,
  authCode: string,
): Promise<TokenResponse> {
  const body = new URLSearchParams({
    client_id: `${url}/`,
    code: authCode,
    grant_type: "authorization_code",
  });
  const res = await fetch(`${url}/auth/token`, {
    body,
    headers: {"content-type": "application/x-www-form-urlencoded"},
    method: "POST",
  });
  if (res.status !== 200) {
    throw new Error(
      `Token exchange failed (${res.status}): ${await res.text()}`,
    );
  }
  return (await res.json()) as TokenResponse;
}

async function completeOnboarding(
  url: string,
  username: string,
  password: string,
): Promise<TokenResponse> {
  const userRes = await fetch(`${url}/api/onboarding/users`, {
    body: JSON.stringify({
      client_id: `${url}/`,
      language: "en",
      name: "Admin User",
      password,
      username,
    }),
    headers: {"content-type": "application/json"},
    method: "POST",
  });
  if (userRes.status !== 200) {
    throw new Error(
      `Onboarding user creation failed (${userRes.status}): ${await userRes.text()}`,
    );
  }
  const {auth_code: authCode} = (await userRes.json()) as {auth_code: string};
  const tokens = await exchangeAuthCode(url, authCode);

  const authHeaders = {
    authorization: `Bearer ${tokens.access_token}`,
    "content-type": "application/json",
  };
  await fetch(`${url}/api/onboarding/core_config`, {
    headers: authHeaders,
    method: "POST",
  });
  await fetch(`${url}/api/onboarding/analytics`, {
    headers: authHeaders,
    method: "POST",
  });
  await fetch(`${url}/api/onboarding/integration`, {
    body: JSON.stringify({client_id: `${url}/`, redirect_uri: `${url}/`}),
    headers: authHeaders,
    method: "POST",
  });

  return tokens;
}

async function loginViaPassword(
  url: string,
  username: string,
  password: string,
): Promise<TokenResponse> {
  const startRes = await fetch(`${url}/auth/login_flow`, {
    body: JSON.stringify({
      client_id: `${url}/`,
      handler: ["homeassistant", null],
      redirect_uri: `${url}/`,
    }),
    headers: {"content-type": "application/json"},
    method: "POST",
  });
  assert.equal(startRes.status, 200);
  const {flow_id: flowId} = (await startRes.json()) as {flow_id: string};

  const stepRes = await fetch(`${url}/auth/login_flow/${flowId}`, {
    body: JSON.stringify({client_id: `${url}/`, password, username}),
    headers: {"content-type": "application/json"},
    method: "POST",
  });
  assert.equal(stepRes.status, 200);
  const stepData = (await stepRes.json()) as {result?: string; type: string};
  assert.equal(stepData.type, "create_entry");
  assert.ok(stepData.result);

  return exchangeAuthCode(url, stepData.result);
}

async function callWsCommands(
  url: string,
  accessToken: string,
  commands: Record<string, unknown>[],
): Promise<unknown[]> {
  const wsUrl = `${url.replace(/^http/, "ws")}/api/websocket`;
  const ws = new WebSocket(wsUrl);
  const {promise, reject, resolve} = Promise.withResolvers<unknown[]>();

  let nextId = 1;
  let currentIndex = 0;
  const results: unknown[] = [];

  ws.addEventListener("error", () => {
    reject(new Error("WebSocket connection failed"));
  });

  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(String(event.data)) as WsMessage;
    if (msg.type === "auth_required") {
      ws.send(JSON.stringify({access_token: accessToken, type: "auth"}));
      return;
    }
    if (msg.type === "auth_invalid") {
      ws.close();
      reject(new Error(`WebSocket auth invalid: ${JSON.stringify(msg)}`));
      return;
    }
    if (msg.type === "auth_ok") {
      if (commands.length === 0) {
        ws.close();
        resolve(results);
        return;
      }
      ws.send(JSON.stringify({id: nextId, ...commands[currentIndex]}));
      return;
    }
    if (msg.type === "result") {
      if (!msg.success) {
        ws.close();
        reject(
          new Error(
            `WS command ${String(commands[currentIndex]?.type)} failed: ${JSON.stringify(msg.error)}`,
          ),
        );
        return;
      }
      results.push(msg.result);
      currentIndex += 1;
      nextId += 1;
      if (currentIndex >= commands.length) {
        ws.close();
        resolve(results);
        return;
      }
      ws.send(JSON.stringify({id: nextId, ...commands[currentIndex]}));
    }
  });

  return promise;
}

async function verifyDashboardIngress(
  url: string,
  tokens: TokenResponse,
): Promise<void> {
  const browser = await chromium.launch({headless: true});
  try {
    const context = await browser.newContext();
    const page = await context.newPage();

    await page.addInitScript(
      ({hassUrl, tokenData}) => {
        globalThis.localStorage.setItem(
          "hassTokens",
          JSON.stringify({
            access_token: tokenData.access_token,
            clientId: `${hassUrl}/`,
            expires: Date.now() + tokenData.expires_in * 1000,
            expires_in: tokenData.expires_in,
            hassUrl,
            refresh_token: tokenData.refresh_token,
            token_type: tokenData.token_type,
          }),
        );
      },
      {hassUrl: url, tokenData: tokens},
    );

    await page.goto(`${url}/test-ingress/default`, {
      waitUntil: "domcontentloaded",
    });

    let cardHandle: Awaited<ReturnType<typeof page.waitForFunction>>;
    try {
      cardHandle = await page.waitForFunction(
        () => {
          const findInShadows = (
            root: Document | ShadowRoot,
            selector: string,
          ): Element | null => {
            const direct = root.querySelector(selector);
            if (direct) return direct;
            for (const el of root.querySelectorAll("*")) {
              if (el.shadowRoot) {
                const nested = findInShadows(el.shadowRoot, selector);
                if (nested) return nested;
              }
            }
            return null;
          };

          const card = findInShadows(document, "ingress-card");
          if (!card?.shadowRoot) return null;
          const iframe = card.shadowRoot.querySelector("iframe");
          const errorText = card.shadowRoot.textContent ?? "";
          if (iframe) return {error: null, src: iframe.getAttribute("src")};
          if (errorText.includes("Ingress Card Error:")) {
            return {error: errorText.trim(), src: null};
          }
          return null;
        },
        undefined,
        {timeout: 15_000},
      );
    } catch (err) {
      const diag = await page.evaluate(() => ({
        bodyHtml: document.body.innerHTML.slice(0, 500),
        url: globalThis.location.href,
      }));
      throw new Error(
        `Timed out waiting for ingress-card at ${diag.url}: ${diag.bodyHtml}`,
        {cause: err},
      );
    }

    const result = (await cardHandle.jsonValue()) as {
      error: string | null;
      src: string | null;
    };
    assert.equal(result.error, null, `Card rendered an error: ${result.error}`);
    assert.equal(result.src, `/api/hassio_ingress/${INGRESS_TOKEN}/`);

    const cookies = await context.cookies(
      `${url}/api/hassio_ingress/${INGRESS_TOKEN}/`,
    );
    const sessionCookie = cookies.find((c) => c.name === "ingress_session");
    assert.ok(sessionCookie, "Expected ingress_session cookie to be set");
    assert.equal(sessionCookie.value, INGRESS_SESSION);
  } finally {
    await browser.close();
  }
}

void describe(`Home Assistant (${HA_TAG}) ingress integration`, () => {
  let supervisor: MockSupervisorHandle | null = null;
  let configDir = "";
  let containerName = "";
  let adminTokens: TokenResponse;
  let userTokens: TokenResponse;

  before(async () => {
    const bundlePath = path.join(process.cwd(), "dist", "ingress-card.js");
    await access(bundlePath);

    supervisor = await startMockSupervisor(0, "0.0.0.0");
    configDir = await mkdtemp(path.join(tmpdir(), "ha-ingress-test-"));
    const wwwDir = path.join(configDir, "www");
    await mkdir(wwwDir, {recursive: true});
    await copyFile(bundlePath, path.join(wwwDir, "ingress-card.js"));

    await writeFile(
      path.join(configDir, "configuration.yaml"),
      [
        "default_config:",
        "hassio:",
        "http:",
        "  use_x_forwarded_for: true",
        "  trusted_proxies:",
        "    - 127.0.0.1",
        "    - ::1",
        "",
      ].join("\n"),
    );

    containerName = `ha-ingress-test-${Date.now()}`;
    await execFileAsync("docker", [
      "run",
      "-d",
      "--rm",
      "--name",
      containerName,
      "--add-host=host.docker.internal:host-gateway",
      "-p",
      `${HA_PORT}:8123`,
      "-v",
      `${configDir}:/config`,
      "-e",
      `SUPERVISOR=host.docker.internal:${supervisor.port}`,
      "-e",
      "SUPERVISOR_TOKEN=mock-supervisor-token",
      HA_IMAGE,
    ]);

    await waitForOnboarding(HA_URL);
    adminTokens = await completeOnboarding(HA_URL, "admin", "admin1234");

    const [createdUser] = (await callWsCommands(
      HA_URL,
      adminTokens.access_token,
      [
        {
          group_ids: ["system-users"],
          local_only: false,
          name: "Regular User",
          type: "config/auth/create",
        },
        {
          res_type: "module",
          type: "lovelace/resources/create",
          url: "/local/ingress-card.js",
        },
        {
          mode: "storage",
          require_admin: false,
          show_in_sidebar: true,
          title: "Test Ingress",
          type: "lovelace/dashboards/create",
          url_path: "test-ingress",
        },
        {
          config: {
            views: [
              {
                cards: [{type: "custom:ingress-card", url: `/${ADDON_SLUG}`}],
                path: "default",
                title: "Test",
              },
            ],
          },
          type: "lovelace/config/save",
          url_path: "test-ingress",
        },
      ],
    )) as [{user: {id: string}}];

    await callWsCommands(HA_URL, adminTokens.access_token, [
      {
        password: "user1234",
        type: "config/auth_provider/homeassistant/create",
        user_id: createdUser.user.id,
        username: "user",
      },
    ]);

    userTokens = await loginViaPassword(HA_URL, "user", "user1234");
  });

  after(async () => {
    if (containerName) {
      try {
        await execFileAsync("docker", ["rm", "-f", containerName]);
      } catch {
        // Ignore cleanup errors
      }
    }
    if (supervisor) await supervisor.close();
    if (configDir) await rm(configDir, {force: true, recursive: true});
  });

  void it("loads the ingress iframe for an admin user", async () => {
    await verifyDashboardIngress(HA_URL, adminTokens);
  });

  void it("loads the ingress iframe for a non-admin user", async () => {
    await verifyDashboardIngress(HA_URL, userTokens);
  });
});

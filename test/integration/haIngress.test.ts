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
  ADMIN_ADDON_SLUG,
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
  deadline = Date.now() + 90_000,
  lastReason = "unknown",
): Promise<void> {
  let reason = lastReason;
  try {
    const res = await fetch(`${url}/api/onboarding`);
    if (res.ok) return;
    reason = `HTTP ${res.status}`;
  } catch (err) {
    reason = err instanceof Error ? err.message : String(err);
  }
  if (Date.now() >= deadline) {
    throw new Error(
      `Home Assistant did not become ready within 90000ms (${reason})`,
    );
  }
  await delay(1000);
  await waitForOnboarding(url, deadline, reason);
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

async function assertOkResponse(res: Response, step: string): Promise<void> {
  if (!res.ok) {
    throw new Error(`${step} failed (${res.status}): ${await res.text()}`);
  }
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
  await assertOkResponse(userRes, "Onboarding user creation");
  const {auth_code: authCode} = (await userRes.json()) as {auth_code: string};
  const tokens = await exchangeAuthCode(url, authCode);

  const authHeaders = {
    authorization: `Bearer ${tokens.access_token}`,
    "content-type": "application/json",
  };
  await assertOkResponse(
    await fetch(`${url}/api/onboarding/core_config`, {
      headers: authHeaders,
      method: "POST",
    }),
    "Onboarding core_config",
  );
  await assertOkResponse(
    await fetch(`${url}/api/onboarding/analytics`, {
      headers: authHeaders,
      method: "POST",
    }),
    "Onboarding analytics",
  );
  await assertOkResponse(
    await fetch(`${url}/api/onboarding/integration`, {
      body: JSON.stringify({client_id: `${url}/`, redirect_uri: `${url}/`}),
      headers: authHeaders,
      method: "POST",
    }),
    "Onboarding integration",
  );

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
  await assertOkResponse(startRes, "Login flow start");
  const {flow_id: flowId} = (await startRes.json()) as {flow_id: string};

  const stepRes = await fetch(`${url}/auth/login_flow/${flowId}`, {
    body: JSON.stringify({client_id: `${url}/`, password, username}),
    headers: {"content-type": "application/json"},
    method: "POST",
  });
  await assertOkResponse(stepRes, "Login flow submit");
  const stepData = (await stepRes.json()) as {result?: string; type: string};
  assert.equal(stepData.type, "create_entry");
  assert.ok(stepData.result);

  return exchangeAuthCode(url, stepData.result);
}

async function callWsCommands(
  url: string,
  accessToken: string,
  commands: Record<string, unknown>[],
  timeoutMs = 15_000,
): Promise<unknown[]> {
  const wsUrl = `${url.replace(/^http/, "ws")}/api/websocket`;
  const ws = new WebSocket(wsUrl);
  const {promise, reject, resolve} = Promise.withResolvers<unknown[]>();

  let settled = false;
  let nextId = 1;
  let currentIndex = 0;
  const results: unknown[] = [];

  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      ws.close();
      reject(new Error(`WebSocket commands timed out after ${timeoutMs}ms`));
    }
  }, timeoutMs);

  const finish = (fn: () => void): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    fn();
  };

  ws.addEventListener("error", () => {
    finish(() => {
      reject(new Error("WebSocket connection failed"));
    });
  });

  ws.addEventListener("close", (event) => {
    finish(() => {
      reject(
        new Error(
          `WebSocket closed before completing commands (code=${event.code})`,
        ),
      );
    });
  });

  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(String(event.data)) as WsMessage;
    if (msg.type === "auth_required") {
      ws.send(JSON.stringify({access_token: accessToken, type: "auth"}));
      return;
    }
    if (msg.type === "auth_invalid") {
      finish(() => {
        ws.close();
        reject(new Error(`WebSocket auth invalid: ${JSON.stringify(msg)}`));
      });
      return;
    }
    if (msg.type === "auth_ok") {
      if (commands.length === 0) {
        finish(() => {
          ws.close();
          resolve(results);
        });
        return;
      }
      ws.send(JSON.stringify({id: nextId, ...commands[currentIndex]}));
      return;
    }
    if (msg.type === "result") {
      if (!msg.success) {
        finish(() => {
          ws.close();
          reject(
            new Error(
              `WS command ${String(commands[currentIndex]?.type)} failed: ${JSON.stringify(msg.error)}`,
            ),
          );
        });
        return;
      }
      results.push(msg.result);
      currentIndex += 1;
      nextId += 1;
      if (currentIndex >= commands.length) {
        finish(() => {
          ws.close();
          resolve(results);
        });
        return;
      }
      ws.send(JSON.stringify({id: nextId, ...commands[currentIndex]}));
    }
  });

  return promise;
}

type CardRenderResult = {
  error: string | null;
  iframeBody: string | null;
  src: string | null;
};

async function openCardPage(
  url: string,
  dashboardPath: string,
  tokens: TokenResponse,
): Promise<{
  cookies: {name: string; value: string}[];
  result: CardRenderResult;
}> {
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

    await page.goto(`${url}${dashboardPath}`, {waitUntil: "domcontentloaded"});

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
          if (iframe) {
            const iframeBody =
              iframe.contentDocument?.body?.textContent?.trim() ?? "";
            if (!iframeBody) return null;
            return {error: null, iframeBody, src: iframe.getAttribute("src")};
          }
          const haCard = card.shadowRoot.querySelector("ha-card");
          const errorText = haCard?.textContent?.trim() ?? "";
          if (errorText.includes("Ingress Card Error:")) {
            return {error: errorText, iframeBody: null, src: null};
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

    const result = (await cardHandle.jsonValue()) as CardRenderResult;
    const cookies = await context.cookies(
      `${url}/api/hassio_ingress/${INGRESS_TOKEN}/`,
    );
    return {cookies, result};
  } finally {
    await browser.close();
  }
}

async function cleanupConfigDir(dir: string, image: string): Promise<void> {
  try {
    await rm(dir, {force: true, recursive: true});
  } catch {
    // On Linux CI, Home Assistant writes root-owned files inside /config.
    try {
      await execFileAsync("docker", [
        "run",
        "--rm",
        "--entrypoint",
        "sh",
        "-v",
        `${dir}:/cleanup`,
        image,
        "-c",
        "rm -rf /cleanup/* /cleanup/.[!.]* /cleanup/..?*",
      ]);
      await rm(dir, {force: true, recursive: true});
    } catch {
      // Best-effort cleanup
    }
  }
}

void describe(`Home Assistant (${HA_TAG}) ingress integration`, () => {
  let supervisor: MockSupervisorHandle | null = null;
  let configDir = "";
  let containerName = "";
  let adminTokens: TokenResponse;
  let userTokens: TokenResponse;
  let adminUserId = "";
  let nonAdminUserId = "";
  let anyFailure = false;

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
      ["default_config:", "http:", "  server_port: 8123", ""].join("\n"),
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
      `127.0.0.1:${HA_PORT}:8123`,
      "-v",
      `${configDir}:/config`,
      "-e",
      `SUPERVISOR=host.docker.internal:${supervisor.port}`,
      "-e",
      "SUPERVISOR_TOKEN=mock-supervisor-token",
      HA_IMAGE,
    ]);

    try {
      await waitForOnboarding(HA_URL);
      adminTokens = await completeOnboarding(HA_URL, "admin", "admin1234");
    } catch (err) {
      anyFailure = true;
      throw err;
    }

    const [createdUser, currentUser] = (await callWsCommands(
      HA_URL,
      adminTokens.access_token,
      [
        {
          group_ids: ["system-users"],
          local_only: false,
          name: "Regular User",
          type: "config/auth/create",
        },
        {type: "auth/current_user"},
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
              {
                cards: [
                  {type: "custom:ingress-card", url: `/${ADMIN_ADDON_SLUG}`},
                ],
                path: "admin-only",
                title: "Admin Only",
              },
              {
                cards: [
                  {
                    type: "custom:ingress-card",
                    url: `/api/hassio_ingress/${INGRESS_TOKEN}/`,
                  },
                ],
                path: "direct",
                title: "Direct",
              },
              {
                cards: [
                  {
                    allow_open_top_navigation: true,
                    hide_background: true,
                    title: "Styled Add-on",
                    type: "custom:ingress-card",
                    url: `${ADDON_SLUG}?theme=dark`,
                  },
                  {
                    disable_sandbox: true,
                    type: "custom:ingress-card",
                    url: `/${ADDON_SLUG}`,
                  },
                ],
                path: "styled-options",
                title: "Styled Options",
              },
              {
                cards: [{type: "custom:ingress-card", url: `/${ADDON_SLUG}`}],
                path: "panel-layout",
                title: "Panel Layout",
                type: "panel",
              },
            ],
          },
          type: "lovelace/config/save",
          url_path: "test-ingress",
        },
      ],
    )) as [{user: {id: string}}, {id: string}];
    nonAdminUserId = createdUser.user.id;
    adminUserId = currentUser.id;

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
    if (anyFailure && containerName) {
      try {
        const {stderr, stdout} = await execFileAsync("docker", [
          "logs",
          "--tail",
          "50",
          containerName,
        ]);
        console.error("Home Assistant container logs:\n", stdout, stderr);
      } catch {
        // Ignore log read errors
      }
      if (supervisor) {
        console.error(
          "Mock Supervisor requests:\n",
          JSON.stringify(supervisor.requests),
        );
      }
    }
    if (containerName) {
      try {
        await execFileAsync("docker", ["rm", "-f", containerName]);
      } catch {
        // Ignore cleanup errors
      }
    }
    if (supervisor) await supervisor.close();
    if (configDir) await cleanupConfigDir(configDir, HA_IMAGE);
  });

  void it("loads the ingress iframe for an admin user", async () => {
    try {
      const {cookies, result} = await openCardPage(
        HA_URL,
        "/test-ingress/default",
        adminTokens,
      );
      assert.equal(
        result.error,
        null,
        `Card rendered an error: ${result.error}`,
      );
      assert.equal(result.src, `/api/hassio_ingress/${INGRESS_TOKEN}/`);
      assert.ok(
        result.iframeBody?.includes("Mock ESPHome Ingress UI"),
        `Expected proxied iframe UI, got: ${result.iframeBody}`,
      );

      const sessionCookie = cookies.find((c) => c.name === "ingress_session");
      assert.ok(sessionCookie, "Expected ingress_session cookie to be set");
      assert.ok(supervisor?.validSessions.has(sessionCookie.value));
    } catch (err) {
      anyFailure = true;
      throw err;
    }
  });

  void it("loads the ingress iframe for a non-admin user", async () => {
    try {
      const {cookies, result} = await openCardPage(
        HA_URL,
        "/test-ingress/default",
        userTokens,
      );
      assert.equal(
        result.error,
        null,
        `Card rendered an error: ${result.error}`,
      );
      assert.equal(result.src, `/api/hassio_ingress/${INGRESS_TOKEN}/`);
      assert.ok(
        result.iframeBody?.includes("Mock ESPHome Ingress UI"),
        `Expected proxied iframe UI, got: ${result.iframeBody}`,
      );

      const sessionCookie = cookies.find((c) => c.name === "ingress_session");
      assert.ok(sessionCookie, "Expected ingress_session cookie to be set");
      assert.ok(supervisor?.validSessions.has(sessionCookie.value));
    } catch (err) {
      anyFailure = true;
      throw err;
    }
  });

  void it("denies non-admin access to an admin-only ingress add-on", async () => {
    try {
      const {result} = await openCardPage(
        HA_URL,
        "/test-ingress/admin-only",
        userTokens,
      );
      assert.equal(result.src, null);
      assert.ok(
        result.error?.includes("Ingress Card Error:"),
        `Expected Ingress Card Error, got: ${JSON.stringify(result)}`,
      );
    } catch (err) {
      anyFailure = true;
      throw err;
    }
  });

  void it("switches ingress identity when switching accounts in the same browser tab", async () => {
    const browser = await chromium.launch({headless: true});
    try {
      const context = await browser.newContext();
      const page = await context.newPage();

      // Step 1: Seed admin tokens on a static same-origin URL (no auth redirect),
      // then navigate to the dashboard and verify admin identity.
      await page.goto(`${HA_URL}/local/ingress-card.js`, {
        waitUntil: "domcontentloaded",
      });
      await page.evaluate(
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
        {hassUrl: HA_URL, tokenData: adminTokens},
      );
      await page.goto(`${HA_URL}/test-ingress/default`, {
        waitUntil: "domcontentloaded",
      });
      await page.waitForFunction(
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
          const iframe = card?.shadowRoot?.querySelector("iframe");
          const body = iframe?.contentDocument?.body?.textContent?.trim() ?? "";
          return body.includes("Mock ESPHome Ingress UI");
        },
        undefined,
        {timeout: 15_000},
      );

      // Step 2: Switch to non-admin user in the SAME tab (same sessionStorage & cookie jar)
      await page.evaluate(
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
        {hassUrl: HA_URL, tokenData: userTokens},
      );
      await page.reload({waitUntil: "domcontentloaded"});

      const handle = await page.waitForFunction(
        (expectedUserId: string) => {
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
          const iframe = card?.shadowRoot?.querySelector("iframe");
          const body = iframe?.contentDocument?.body?.textContent?.trim() ?? "";
          return body.includes(expectedUserId) ? body : null;
        },
        nonAdminUserId,
        {timeout: 15_000},
      );

      const iframeBody = (await handle.jsonValue()) ?? "";
      assert.ok(iframeBody.includes(nonAdminUserId));
      assert.ok(!iframeBody.includes(adminUserId));
    } catch (err) {
      anyFailure = true;
      throw err;
    } finally {
      await browser.close();
    }
  });

  void it("does not leak prior user identity on direct ingress URL account switch", async () => {
    const browser = await chromium.launch({headless: true});
    try {
      const context = await browser.newContext();
      const page = await context.newPage();

      await page.goto(`${HA_URL}/local/ingress-card.js`, {
        waitUntil: "domcontentloaded",
      });
      await page.evaluate(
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
        {hassUrl: HA_URL, tokenData: adminTokens},
      );
      await page.goto(`${HA_URL}/test-ingress/direct`, {
        waitUntil: "domcontentloaded",
      });
      await page.waitForFunction(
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
          const iframe = card?.shadowRoot?.querySelector("iframe");
          const body = iframe?.contentDocument?.body?.textContent?.trim() ?? "";
          return body.includes("Mock ESPHome Ingress UI");
        },
        undefined,
        {timeout: 15_000},
      );

      // Switch to non-admin user in the same tab and reload direct URL
      await page.evaluate(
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
        {hassUrl: HA_URL, tokenData: userTokens},
      );
      const directBodies: Promise<string>[] = [];
      page.on("response", (res) => {
        if (
          res.url().startsWith(`${HA_URL}/api/hassio_ingress/${INGRESS_TOKEN}/`)
        ) {
          directBodies.push(res.text().catch(() => ""));
        }
      });
      await page.reload({waitUntil: "domcontentloaded"});

      // The non-admin user cannot create a session for a direct URL, so the
      // card shows an error instead of loading the iframe
      await page.waitForFunction(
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
          const html = card?.shadowRoot?.innerHTML ?? "";
          return (
            html.includes("Ingress Card Error:") && !html.includes("<iframe")
          );
        },
        undefined,
        {timeout: 15_000},
      );

      for (const directBody of await Promise.all(directBodies)) {
        assert.ok(
          !directBody.includes("Mock ESPHome Ingress UI"),
          `Non-admin direct URL must not receive prior user's proxied UI, got: ${directBody}`,
        );
        assert.ok(!directBody.includes(adminUserId));
      }
      const cookies = await context.cookies(
        `${HA_URL}/api/hassio_ingress/${INGRESS_TOKEN}/`,
      );
      assert.equal(
        cookies.find((c) => c.name === "ingress_session"),
        undefined,
      );
    } catch (err) {
      anyFailure = true;
      throw err;
    } finally {
      await browser.close();
    }
  });

  void it("ignores pending validate_session if user switches before validation completes", async () => {
    assert.ok(supervisor);
    const browser = await chromium.launch({headless: true});
    try {
      const context = await browser.newContext();
      const page = await context.newPage();

      await page.goto(`${HA_URL}/local/ingress-card.js`, {
        waitUntil: "domcontentloaded",
      });
      await page.evaluate(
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
        {hassUrl: HA_URL, tokenData: adminTokens},
      );
      await page.goto(`${HA_URL}/test-ingress/default`, {
        waitUntil: "domcontentloaded",
      });
      await page.waitForFunction(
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
          const iframe = card?.shadowRoot?.querySelector("iframe");
          const body = iframe?.contentDocument?.body?.textContent?.trim() ?? "";
          return body.includes("Mock ESPHome Ingress UI");
        },
        undefined,
        {timeout: 15_000},
      );

      // Hold the next /ingress/validate_session in mockSupervisor, trigger refresh, then switch hass.user
      const hold = supervisor.holdNextValidate();
      const {promise: userBGate, resolve: releaseUserB} =
        Promise.withResolvers<undefined>();
      try {
        const refreshPromise = page.evaluate(() => {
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
          const card = findInShadows(document, "ingress-card") as
            | (Element & {_refreshIngressSession: () => Promise<string | null>})
            | null;
          if (!card) return Promise.resolve(null);
          return card._refreshIngressSession();
        });

        await Promise.race([
          hold.started,
          refreshPromise.then(() => {
            throw new Error(
              "refreshPromise settled before validate_session was held",
            );
          }),
          delay(10_000).then(() => {
            throw new Error("Timed out waiting for validate_session");
          }),
        ]);

        // Hold user B's session creation briefly to verify admin's cookie is cleared immediately on switch
        await page.exposeFunction("waitForUserBSessionGate", () => userBGate);

        // Switch card.hass to a real non-admin WebSocket session while admin's validate_session is in flight
        await page.evaluate(
          async ({
            accessToken,
            hassUrl,
            newUserId,
          }: {
            accessToken: string;
            hassUrl: string;
            newUserId: string;
          }) => {
            const wsUrl = `${hassUrl.replace(/^http/, "ws")}/api/websocket`;
            const ws = new WebSocket(wsUrl);
            const {
              promise: ready,
              reject: failReady,
              resolve: markReady,
            } = Promise.withResolvers<undefined>();
            let nextId = 1;
            const pending = new Map<
              number,
              {reject: (err: unknown) => void; resolve: (val: unknown) => void}
            >();

            ws.addEventListener("error", () => {
              failReady(new Error("User B WebSocket failed"));
            });
            ws.addEventListener("close", (event) => {
              failReady(
                new Error(`User B WebSocket closed (code=${event.code})`),
              );
            });
            ws.addEventListener("message", (event) => {
              const msg = JSON.parse(String(event.data)) as {
                error?: unknown;
                id?: number;
                result?: unknown;
                success?: boolean;
                type: string;
              };
              if (msg.type === "auth_required") {
                ws.send(
                  JSON.stringify({access_token: accessToken, type: "auth"}),
                );
                return;
              }
              if (msg.type === "auth_invalid") {
                failReady(new Error("User B WebSocket auth invalid"));
                return;
              }
              if (msg.type === "auth_ok") {
                markReady(undefined);
                return;
              }
              if (msg.type === "result" && typeof msg.id === "number") {
                const entry = pending.get(msg.id);
                if (!entry) return;
                pending.delete(msg.id);
                if (msg.success) {
                  entry.resolve(msg.result);
                } else {
                  entry.reject(msg.error);
                }
              }
            });
            const readyTimer = setTimeout(() => {
              failReady(new Error("Timed out waiting for User B WebSocket"));
            }, 10_000);
            try {
              await ready;
            } finally {
              clearTimeout(readyTimer);
            }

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
            const card = findInShadows(document, "ingress-card") as
              | (Element & {
                  _hass?: {user?: {id?: string}; [key: string]: unknown};
                  hass: {user?: {id?: string}; [key: string]: unknown};
                })
              | null;
            if (card?._hass) {
              card.hass = {
                ...card._hass,
                callWS: async (
                  params: Record<string, unknown>,
                ): Promise<unknown> => {
                  if (params.type === "supervisor/ingress/session") {
                    await (
                      globalThis as unknown as {
                        waitForUserBSessionGate: () => Promise<undefined>;
                      }
                    ).waitForUserBSessionGate();
                  }
                  const {promise, reject, resolve} =
                    Promise.withResolvers<unknown>();
                  const id = nextId;
                  nextId += 1;
                  pending.set(id, {reject, resolve});
                  ws.send(JSON.stringify({id, ...params}));
                  return promise;
                },
                user: {id: newUserId},
              };
            }
          },
          {
            accessToken: userTokens.access_token,
            hassUrl: HA_URL,
            newUserId: nonAdminUserId,
          },
        );

        // Before user B's session creation completes, admin's cookie must already be cleared
        const cookiesDuringSwitch = await context.cookies(
          `${HA_URL}/api/hassio_ingress/${INGRESS_TOKEN}/`,
        );
        assert.equal(
          cookiesDuringSwitch.find((c) => c.name === "ingress_session"),
          undefined,
        );

        hold.release();
        const staleRefreshResult = await refreshPromise;
        assert.equal(staleRefreshResult, null);
        const cookiesAfterStaleValidate = await context.cookies(
          `${HA_URL}/api/hassio_ingress/${INGRESS_TOKEN}/`,
        );
        assert.equal(
          cookiesAfterStaleValidate.find((c) => c.name === "ingress_session"),
          undefined,
        );

        // Trigger a proxy request while user B's session gate is still held and confirm user A's identity is not forwarded
        const proxyWhileHeld = await page.evaluate(
          async (proxyPath: string) => {
            const res = await fetch(proxyPath);
            return {body: await res.text(), status: res.status};
          },
          `/api/hassio_ingress/${INGRESS_TOKEN}/`,
        );
        assert.equal(proxyWhileHeld.status, 401);
        assert.ok(!proxyWhileHeld.body.includes(adminUserId));
        assert.ok(!proxyWhileHeld.body.includes("Mock ESPHome Ingress UI"));

        // Now allow user B's session creation to complete and verify the proxied add-on receives nonAdminUserId
        releaseUserB(undefined);

        // Reload the iframe so it fetches /api/hassio_ingress/... with the active cookie
        // and confirm the proxied add-on receives nonAdminUserId (never adminUserId)
        const proxiedHandle = await page.waitForFunction(
          (expectedUserId: string) => {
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
            const iframe = card?.shadowRoot?.querySelector("iframe");
            if (!iframe?.contentWindow) return null;
            const body =
              iframe.contentDocument?.body?.textContent?.trim() ?? "";
            if (body.includes(expectedUserId)) return body;
            iframe.contentWindow.location.reload();
            return null;
          },
          nonAdminUserId,
          {timeout: 15_000},
        );
        const proxiedBody = (await proxiedHandle.jsonValue()) ?? "";
        assert.ok(proxiedBody.includes(nonAdminUserId));
        assert.ok(!proxiedBody.includes(adminUserId));
      } finally {
        hold.release();
        releaseUserB(undefined);
      }
    } catch (err) {
      anyFailure = true;
      throw err;
    } finally {
      await browser.close();
    }
  });

  void it("applies hide_background, sandbox options, iframe title, and bare slug query string", async () => {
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
        {hassUrl: HA_URL, tokenData: adminTokens},
      );

      await page.goto(`${HA_URL}/test-ingress/styled-options`, {
        waitUntil: "domcontentloaded",
      });

      const handle = await page.waitForFunction(
        () => {
          const results: Element[] = [];
          const findAll = (root: Document | ShadowRoot): void => {
            for (const el of root.querySelectorAll("ingress-card")) {
              results.push(el);
            }
            for (const el of root.querySelectorAll("*")) {
              if (el.shadowRoot) findAll(el.shadowRoot);
            }
          };
          findAll(document);
          if (results.length < 2) return false;
          return results.slice(0, 2).every((card) => {
            const iframe = card.shadowRoot?.querySelector("iframe");
            return Boolean(iframe?.contentDocument?.body?.textContent?.trim());
          });
        },
        undefined,
        {timeout: 30_000},
      );
      await handle.dispose();

      const state = await page.evaluate(() => {
        const results: Element[] = [];
        const findAll = (root: Document | ShadowRoot): void => {
          for (const el of root.querySelectorAll("ingress-card")) {
            results.push(el);
          }
          for (const el of root.querySelectorAll("*")) {
            if (el.shadowRoot) findAll(el.shadowRoot);
          }
        };
        findAll(document);
        const firstShadow = results[0].shadowRoot;
        const secondShadow = results[1].shadowRoot;
        if (!firstShadow || !secondShadow) return null;
        const firstCard = firstShadow.querySelector("ha-card");
        const firstIframe = firstShadow.querySelector("iframe");
        const secondIframe = secondShadow.querySelector("iframe");
        if (!firstCard || !firstIframe || !secondIframe) return null;
        return {
          firstBg: getComputedStyle(firstCard).backgroundColor,
          firstBody: firstIframe.contentDocument?.body.textContent ?? "",
          firstHasHideClass: firstCard.classList.contains("hide-background"),
          firstSandbox: firstIframe.getAttribute("sandbox"),
          firstSrc: firstIframe.getAttribute("src"),
          firstTitle: firstIframe.getAttribute("title"),
          secondHasSandbox: secondIframe.hasAttribute("sandbox"),
        };
      });
      assert.ok(state);
      assert.equal(state.firstHasHideClass, true);
      assert.equal(state.firstBg, "rgba(0, 0, 0, 0)");
      assert.equal(state.firstTitle, "Styled Add-on");
      assert.ok(
        state.firstSandbox?.includes("allow-top-navigation-by-user-activation"),
      );
      assert.equal(
        state.firstSrc,
        `/api/hassio_ingress/${INGRESS_TOKEN}/?theme=dark`,
      );
      assert.ok(state.firstBody.includes("?theme=dark"));
      assert.equal(state.secondHasSandbox, false);
    } catch (err) {
      anyFailure = true;
      throw err;
    } finally {
      await browser.close();
    }
  });

  void it("fills available height in panel layout", async () => {
    const browser = await chromium.launch({headless: true});
    try {
      const context = await browser.newContext({
        viewport: {height: 720, width: 1280},
      });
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
        {hassUrl: HA_URL, tokenData: adminTokens},
      );

      await page.goto(`${HA_URL}/test-ingress/panel-layout`, {
        waitUntil: "domcontentloaded",
      });

      const handle = await page.waitForFunction(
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
          const card = findInShadows(document, "ingress-card") as
            | (Element & {layout?: string})
            | null;
          const root = card?.shadowRoot?.querySelector("#root");
          const iframe = card?.shadowRoot?.querySelector("iframe");
          if (!root || !iframe) return null;
          const body = iframe.contentDocument?.body?.textContent?.trim() ?? "";
          if (!body) return null;
          return {
            height: iframe.getBoundingClientRect().height,
            layout: card?.layout ?? null,
          };
        },
        undefined,
        {timeout: 30_000},
      );

      const state = await handle.jsonValue();
      assert.equal(state?.layout, "panel");
      assert.ok(
        (state?.height ?? 0) > 400,
        `Expected panel iframe height > 400, got ${String(state?.height)}`,
      );
    } catch (err) {
      anyFailure = true;
      throw err;
    } finally {
      await browser.close();
    }
  });

  void it("refreshes session and reloads the iframe on WebSocket reconnect", async () => {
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
        {hassUrl: HA_URL, tokenData: adminTokens},
      );

      await page.goto(`${HA_URL}/test-ingress/default`, {
        waitUntil: "domcontentloaded",
      });

      await page.waitForFunction(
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
          const iframe = card?.shadowRoot?.querySelector("iframe");
          const body = iframe?.contentDocument?.body?.textContent?.trim() ?? "";
          return body.includes("Mock ESPHome Ingress UI");
        },
        undefined,
        {timeout: 30_000},
      );

      const ingressHitsBefore =
        supervisor?.requests.filter((r) =>
          r.url.startsWith(`/ingress/${INGRESS_TOKEN}`),
        ).length ?? 0;
      const validateHitsBefore =
        supervisor?.requests.filter(
          (r) => r.url === "/ingress/validate_session",
        ).length ?? 0;

      const reloaded = await page.evaluate(() => {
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
        const card = findInShadows(document, "ingress-card") as
          | (Element & {
              _handleReconnect?: () => Promise<void>;
              _hass?: {
                connection: {
                  addEventListener: (
                    event: "ready",
                    callback: () => void,
                  ) => void;
                  removeEventListener: (
                    event: "ready",
                    callback: () => void,
                  ) => void;
                  subscribeMessage: (...args: unknown[]) => Promise<() => void>;
                };
              };
              hass?: unknown;
            })
          | null;
        if (!card?._hass) return false;

        let readyCallback: (() => void) | null = null;
        const originalConnection = card._hass.connection;
        card.hass = {
          ...card._hass,
          connection: {
            addEventListener: (event: "ready", callback: () => void): void => {
              if (event === "ready") readyCallback = callback;
            },
            removeEventListener: (): void => {
              readyCallback = null;
            },
            subscribeMessage: (...args: unknown[]): Promise<() => void> =>
              originalConnection.subscribeMessage(...args),
          },
        };
        if (!readyCallback) return false;
        const trigger = readyCallback as () => void;
        trigger();
        return true;
      });

      assert.equal(reloaded, true);
      const countHits = (): {ingress: number; validate: number} => ({
        ingress:
          supervisor?.requests.filter((r) =>
            r.url.startsWith(`/ingress/${INGRESS_TOKEN}`),
          ).length ?? 0,
        validate:
          supervisor?.requests.filter(
            (r) => r.url === "/ingress/validate_session",
          ).length ?? 0,
      });
      const deadline = Date.now() + 10_000;
      const waitForHits = async (): Promise<{
        ingress: number;
        validate: number;
      }> => {
        const hits = countHits();
        if (
          (hits.validate > validateHitsBefore &&
            hits.ingress > ingressHitsBefore) ||
          Date.now() >= deadline
        ) {
          return hits;
        }
        await delay(100);
        return waitForHits();
      };
      const {ingress: ingressHitsAfter, validate: validateHitsAfter} =
        await waitForHits();
      assert.ok(
        validateHitsAfter > validateHitsBefore,
        `Expected validate_session call on reconnect (before=${validateHitsBefore}, after=${validateHitsAfter})`,
      );
      assert.ok(
        ingressHitsAfter > ingressHitsBefore,
        `Expected iframe reload on reconnect (before=${ingressHitsBefore}, after=${ingressHitsAfter})`,
      );
    } catch (err) {
      anyFailure = true;
      throw err;
    } finally {
      await browser.close();
    }
  });
});

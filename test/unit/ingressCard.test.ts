import assert from "node:assert/strict";
import {beforeEach, describe, it} from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import {
  DynamicIngressCard,
  type HomeAssistant,
  clearIngressCookie,
  formatError,
  setIngressCookie,
} from "#src/ingressCard.ts";

function createTestCard(): {
  card: DynamicIngressCard;
  refreshSession: () => Promise<string | null>;
  shadow: {innerHTML: string};
} {
  const card = new DynamicIngressCard();
  const shadow = {innerHTML: ""};
  Object.defineProperty(card, "shadowRoot", {value: shadow, writable: true});
  const refresh = Reflect.get(card, "_refreshIngressSession") as () => Promise<
    string | null
  >;
  return {card, refreshSession: () => refresh.call(card), shadow};
}

function createMockHass(
  handler: (params: {type: string; [key: string]: unknown}) => Promise<unknown>,
  userId: string | null = "user-1",
): HomeAssistant {
  return {
    callWS: <T>(params: {type: string; [key: string]: unknown}): Promise<T> =>
      handler(params) as Promise<T>,
    connection: {
      subscribeMessage: (): Promise<() => void> =>
        Promise.resolve(() => {
          /* empty */
        }),
    },
    ...(userId ? {user: {id: userId}} : {}),
  };
}

void describe("DynamicIngressCard", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  void it("handles setIngressCookie safely in node environment", () => {
    assert.doesNotThrow(() => {
      setIngressCookie("test_session_token");
    });
  });

  void it("exports a valid Custom Element class", () => {
    assert.equal(typeof DynamicIngressCard, "function");
    assert.equal(typeof DynamicIngressCard.prototype.setConfig, "function");
    assert.equal(typeof DynamicIngressCard.prototype.getCardSize, "function");
    assert.equal(
      typeof DynamicIngressCard.prototype.getLayoutOptions,
      "function",
    );
  });

  void it("calculates dynamic card size matching official HA iframe card", () => {
    const card = new DynamicIngressCard();
    card.setConfig({type: "custom:ingress-card", url: "/esphome"});
    assert.equal(card.getCardSize(), 4);

    card.setConfig({
      aspect_ratio: "50%",
      type: "custom:ingress-card",
      url: "/esphome",
    });
    // 1 + ceil(50/15) = 5
    assert.equal(card.getCardSize(), 5);

    card.setConfig({
      aspect_ratio: "16:9",
      title: "My Addon",
      type: "custom:ingress-card",
      url: "/esphome",
    });
    // 16:9 -> 56.25% -> 1 + ceil(56.25/15) + 1 = 6
    assert.equal(card.getCardSize(), 6);

    card.setConfig({
      height: "500px",
      type: "custom:ingress-card",
      url: "/esphome",
    });
    // ceil(500 / 50) = 10
    assert.equal(card.getCardSize(), 10);
  });

  void it("returns layout options for Lovelace sections view", () => {
    const card = new DynamicIngressCard();
    card.setConfig({type: "custom:ingress-card", url: "/esphome"});
    assert.deepEqual(card.getLayoutOptions(), {
      grid_min_columns: 1,
      grid_min_rows: 2,
      grid_rows: 8,
    });

    card.setConfig({
      aspect_ratio: "16:9",
      type: "custom:ingress-card",
      url: "/esphome",
    });
    assert.deepEqual(card.getLayoutOptions(), {
      grid_min_columns: 1,
      grid_min_rows: 2,
      grid_rows: "auto",
    });

    card.setConfig({
      grid_options: {columns: 3, rows: 5},
      type: "custom:ingress-card",
      url: "/esphome",
    });
    assert.deepEqual(card.getLayoutOptions(), {
      grid_columns: 3,
      grid_min_columns: 1,
      grid_min_rows: 2,
      grid_rows: 5,
    });
  });

  void it("validates empty configuration", () => {
    const card = new DynamicIngressCard();
    assert.throws(() => {
      // @ts-expect-error test invalid input
      card.setConfig(null);
    }, /Invalid configuration/);
  });

  void it("formats Error instances and Home Assistant WS error objects", () => {
    assert.equal(formatError(new Error("boom")), "boom");
    assert.equal(
      formatError({code: "unauthorized", message: "Unauthorized"}),
      "Unauthorized",
    );
    assert.equal(formatError("plain string"), "plain string");
  });

  void it("uses dedicated supervisor/ingress commands without calling supervisor/api", async () => {
    const calls: Record<string, unknown>[] = [];
    const {card, refreshSession, shadow} = createTestCard();

    card.setConfig({type: "custom:ingress-card", url: "/5c53de3b_esphome"});
    card.hass = createMockHass((params) => {
      calls.push(params);
      if (params.type === "supervisor/ingress/info") {
        return Promise.resolve({
          ingress_url: "/api/hassio_ingress/abc123/",
          slug: "5c53de3b_esphome",
        });
      }
      if (params.type === "supervisor/ingress/session") {
        return Promise.resolve({session: "tok-1"});
      }
      if (params.type === "supervisor/ingress/validate_session") {
        return Promise.resolve(null);
      }
      return Promise.reject(new Error(`Unexpected WS call: ${params.type}`));
    });
    await delay(0);

    assert.deepEqual(calls, [
      {slug: "5c53de3b_esphome", type: "supervisor/ingress/info"},
      {slug: "5c53de3b_esphome", type: "supervisor/ingress/session"},
    ]);
    assert.ok(shadow.innerHTML.includes("/api/hassio_ingress/abc123/"));

    await refreshSession();
    assert.deepEqual(calls[2], {
      session: "tok-1",
      type: "supervisor/ingress/validate_session",
    });
    card.disconnectedCallback();
  });

  void it("re-creates session when validate_session fails", async () => {
    const calls: Record<string, unknown>[] = [];
    let sessionCount = 0;
    const {card, refreshSession} = createTestCard();

    card.setConfig({type: "custom:ingress-card", url: "/5c53de3b_esphome"});
    card.hass = createMockHass((params) => {
      calls.push(params);
      if (params.type === "supervisor/ingress/info") {
        return Promise.resolve({
          ingress_url: "/api/hassio_ingress/abc123/",
          slug: "5c53de3b_esphome",
        });
      }
      if (params.type === "supervisor/ingress/session") {
        sessionCount += 1;
        return Promise.resolve({session: `tok-${sessionCount}`});
      }
      if (params.type === "supervisor/ingress/validate_session") {
        return Promise.reject(new Error("Invalid session"));
      }
      return Promise.reject(new Error(`Unexpected WS call: ${params.type}`));
    });
    await delay(0);

    const refreshed = await refreshSession();
    assert.equal(refreshed, "tok-2");
    assert.deepEqual(calls.slice(2), [
      {session: "tok-1", type: "supervisor/ingress/validate_session"},
      {slug: "5c53de3b_esphome", type: "supervisor/ingress/session"},
    ]);
    card.disconnectedCallback();
  });

  void it("does not fall back to supervisor/api on unauthorized errors", async () => {
    const calls: Record<string, unknown>[] = [];
    const {card, shadow} = createTestCard();

    card.setConfig({type: "custom:ingress-card", url: "/a0d7b954_admin_only"});
    card.hass = createMockHass((params) => {
      calls.push(params);
      return Promise.reject({code: "unauthorized", message: "Unauthorized"});
    });
    await delay(0);

    assert.deepEqual(calls, [
      {slug: "a0d7b954_admin_only", type: "supervisor/ingress/info"},
    ]);
    assert.ok(shadow.innerHTML.includes("Unauthorized"));
    assert.ok(!shadow.innerHTML.includes("[object Object]"));
    card.disconnectedCallback();
  });

  void it("falls back to supervisor/api only on unknown_command", async () => {
    const calls: Record<string, unknown>[] = [];
    const {card, shadow} = createTestCard();

    card.setConfig({type: "custom:ingress-card", url: "/5c53de3b_esphome"});
    card.hass = createMockHass((params) => {
      calls.push(params);
      if (
        params.type === "supervisor/ingress/info" ||
        params.type === "supervisor/ingress/session"
      ) {
        return Promise.reject({
          code: "unknown_command",
          message: "Unknown command",
        });
      }
      if (
        params.type === "supervisor/api" &&
        params.endpoint === "/addons/5c53de3b_esphome/info"
      ) {
        return Promise.resolve({
          ingress_url: "/api/hassio_ingress/legacy123/",
          slug: "5c53de3b_esphome",
        });
      }
      if (
        params.type === "supervisor/api" &&
        params.endpoint === "/ingress/session"
      ) {
        return Promise.resolve({session: "legacy-tok"});
      }
      return Promise.reject(new Error(`Unexpected WS call: ${params.type}`));
    });
    await delay(0);

    assert.deepEqual(calls, [
      {slug: "5c53de3b_esphome", type: "supervisor/ingress/info"},
      {
        endpoint: "/addons/5c53de3b_esphome/info",
        method: "get",
        type: "supervisor/api",
      },
      {slug: "5c53de3b_esphome", type: "supervisor/ingress/session"},
      {endpoint: "/ingress/session", method: "post", type: "supervisor/api"},
    ]);
    assert.ok(shadow.innerHTML.includes("/api/hassio_ingress/legacy123/"));
    card.disconnectedCallback();
  });

  void it("handles direct ingress URLs and recovers after transient errors", async () => {
    const calls: Record<string, unknown>[] = [];
    const {card, shadow} = createTestCard();

    card.setConfig({
      type: "custom:ingress-card",
      url: "/api/hassio_ingress/direct123",
    });
    card.hass = createMockHass((params) => {
      calls.push(params);
      return Promise.resolve({session: "direct-tok"});
    });
    await delay(0);
    assert.ok(shadow.innerHTML.includes("/api/hassio_ingress/direct123/"));

    // Render addon456 first, then fail and recover the exact same URL
    let shouldFail = false;
    card.hass = createMockHass((params) => {
      calls.push(params);
      if (shouldFail) {
        return Promise.reject({
          code: "unknown_error",
          message: "<img src=x onerror=alert(1)>",
        });
      }
      if (params.type === "supervisor/ingress/info") {
        return Promise.resolve({
          ingress_url: "/api/hassio_ingress/addon456/",
          slug: "5c53de3b_esphome",
        });
      }
      if (params.type === "supervisor/ingress/validate_session") {
        return Promise.resolve(null);
      }
      return Promise.resolve({session: "addon-tok"});
    });

    card.setConfig({type: "custom:ingress-card", url: "/5c53de3b_esphome"});
    await delay(0);
    assert.ok(shadow.innerHTML.includes("/api/hassio_ingress/addon456/"));

    shouldFail = true;
    card.setConfig({type: "custom:ingress-card", url: "/5c53de3b_esphome"});
    await delay(0);
    assert.ok(shadow.innerHTML.includes("&lt;img src=x onerror=alert(1)&gt;"));
    assert.ok(!shadow.innerHTML.includes("<img"));

    shouldFail = false;
    card.setConfig({type: "custom:ingress-card", url: "/5c53de3b_esphome"});
    await delay(0);
    assert.ok(shadow.innerHTML.includes("/api/hassio_ingress/addon456/"));
    card.disconnectedCallback();
  });

  void it("does not reuse cached session across different Home Assistant users", async () => {
    const callsUserA: Record<string, unknown>[] = [];
    const cardA = createTestCard();
    cardA.card.setConfig({
      type: "custom:ingress-card",
      url: "/5c53de3b_esphome",
    });
    const hassA = createMockHass((params) => {
      callsUserA.push(params);
      if (params.type === "supervisor/ingress/info") {
        return Promise.resolve({
          ingress_url: "/api/hassio_ingress/abc/",
          slug: "5c53de3b_esphome",
        });
      }
      return Promise.resolve({session: "session-user-a"});
    });
    hassA.user = {id: "user-a"};
    cardA.card.hass = hassA;
    await delay(0);
    cardA.card.disconnectedCallback();

    const callsUserB: Record<string, unknown>[] = [];
    const cardB = createTestCard();
    cardB.card.setConfig({
      type: "custom:ingress-card",
      url: "/5c53de3b_esphome",
    });
    const hassB = createMockHass((params) => {
      callsUserB.push(params);
      if (params.type === "supervisor/ingress/info") {
        return Promise.resolve({
          ingress_url: "/api/hassio_ingress/abc/",
          slug: "5c53de3b_esphome",
        });
      }
      return Promise.resolve({session: "session-user-b"});
    });
    hassB.user = {id: "user-b"};
    cardB.card.hass = hassB;
    await delay(0);
    cardB.card.disconnectedCallback();

    assert.deepEqual(callsUserB, [
      {slug: "5c53de3b_esphome", type: "supervisor/ingress/info"},
      {slug: "5c53de3b_esphome", type: "supervisor/ingress/session"},
    ]);
  });

  void it("does not reuse cached session when hass.user.id is missing", async () => {
    const calls: Record<string, unknown>[] = [];
    const {card, refreshSession} = createTestCard();
    card.setConfig({type: "custom:ingress-card", url: "/5c53de3b_esphome"});
    card.hass = createMockHass((params) => {
      calls.push(params);
      if (params.type === "supervisor/ingress/info") {
        return Promise.resolve({
          ingress_url: "/api/hassio_ingress/abc/",
          slug: "5c53de3b_esphome",
        });
      }
      return Promise.resolve({session: "anon-tok"});
    }, null);
    await delay(0);

    await refreshSession();
    assert.deepEqual(calls, [
      {slug: "5c53de3b_esphome", type: "supervisor/ingress/info"},
      {slug: "5c53de3b_esphome", type: "supervisor/ingress/session"},
      {slug: "5c53de3b_esphome", type: "supervisor/ingress/session"},
    ]);
    card.disconnectedCallback();
  });

  void it("handles clearIngressCookie safely in node environment", () => {
    assert.doesNotThrow(() => {
      clearIngressCookie();
    });
  });

  void it("ignores pending validate_session if hass switches users mid-flight", async () => {
    const {promise: gate, resolve: releaseValidation} =
      Promise.withResolvers<undefined>();
    const {card, refreshSession} = createTestCard();
    card.setConfig({type: "custom:ingress-card", url: "/5c53de3b_esphome"});

    card.hass = createMockHass((params) => {
      if (params.type === "supervisor/ingress/info") {
        return Promise.resolve({
          ingress_url: "/api/hassio_ingress/abc/",
          slug: "5c53de3b_esphome",
        });
      }
      if (params.type === "supervisor/ingress/validate_session") {
        return gate.then(() => null);
      }
      return Promise.resolve({session: "session-user-a"});
    }, "user-a");
    await delay(0);

    // Start refresh for user-a, then switch hass to user-b before validation resolves
    const pendingRefresh = refreshSession();
    card.hass = createMockHass((params) => {
      if (params.type === "supervisor/ingress/info") {
        return Promise.resolve({
          ingress_url: "/api/hassio_ingress/abc/",
          slug: "5c53de3b_esphome",
        });
      }
      return Promise.resolve({session: "session-user-b"});
    }, "user-b");

    releaseValidation(undefined);
    const staleResult = await pendingRefresh;
    assert.equal(staleResult, null);
    await delay(0);

    const stored = sessionStorage.getItem("ingress_session");
    assert.ok(stored);
    assert.deepEqual(JSON.parse(stored), {
      session: "session-user-b",
      userId: "user-b",
    });
    card.disconnectedCallback();
  });

  void it("does not reuse session across account switch on direct ingress URLs", async () => {
    const callsUserB: Record<string, unknown>[] = [];
    const cardA = createTestCard();
    cardA.card.setConfig({
      type: "custom:ingress-card",
      url: "/api/hassio_ingress/direct123",
    });
    cardA.card.hass = createMockHass(
      () => Promise.resolve({session: "direct-user-a"}),
      "user-a",
    );
    await delay(0);
    cardA.card.disconnectedCallback();

    const cardB = createTestCard();
    cardB.card.setConfig({
      type: "custom:ingress-card",
      url: "/api/hassio_ingress/direct123",
    });
    cardB.card.hass = createMockHass((params) => {
      callsUserB.push(params);
      return Promise.resolve({session: "direct-user-b"});
    }, "user-b");
    await delay(0);
    cardB.card.disconnectedCallback();

    assert.deepEqual(callsUserB, [
      {endpoint: "/ingress/session", method: "post", type: "supervisor/api"},
    ]);
  });

  void it("ignores pending create_session if hass.user.id mutates in-place", async () => {
    const {promise: gate, resolve: releaseCreate} =
      Promise.withResolvers<undefined>();
    const {card} = createTestCard();
    const createSession = Reflect.get(card, "_createIngressSession") as (
      slug: string,
      hass: HomeAssistant,
    ) => Promise<string | null>;

    const sharedHass = createMockHass(
      () => gate.then(() => ({session: "session-user-a"})),
      "user-a",
    );
    card.setConfig({type: "custom:ingress-card", url: "/5c53de3b_esphome"});
    card.hass = sharedHass;

    const pendingCreate = createSession.call(
      card,
      "5c53de3b_esphome",
      sharedHass,
    );
    sharedHass.user = {id: "user-b"};
    releaseCreate(undefined);

    const result = await pendingCreate;
    assert.equal(result, null);
    assert.equal(sessionStorage.getItem("ingress_session"), null);
    card.disconnectedCallback();
  });
});

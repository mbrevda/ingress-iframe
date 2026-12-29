import {once} from "node:events";
import {
  type IncomingMessage,
  type Server,
  type ServerResponse,
  createServer,
} from "node:http";
import {text} from "node:stream/consumers";
import {promisify} from "node:util";

type RecordedRequest = {method: string; url: string};

type ValidateHold = {release: () => void; started: Promise<undefined>};

type MockSupervisorHandle = {
  close: () => Promise<void>;
  holdNextValidate: () => ValidateHold;
  port: number;
  requests: RecordedRequest[];
  url: string;
  validSessions: Map<string, string>;
};

function buildAddonInfo(slug: string, name: string, token: string): unknown {
  return {
    advanced: false,
    apparmor: "default",
    arch: ["amd64"],
    audio: false,
    audio_input: null,
    audio_output: null,
    auth_api: false,
    auto_update: false,
    available: true,
    boot: "auto",
    boot_config: "auto",
    build: false,
    changelog: false,
    description: name,
    detached: false,
    devices: [],
    devicetree: false,
    discovery: [],
    dns: [],
    docker_api: false,
    documentation: false,
    full_access: false,
    gpio: false,
    hassio_api: false,
    hassio_role: "default",
    homeassistant: null,
    homeassistant_api: false,
    host_dbus: false,
    host_ipc: false,
    host_network: false,
    host_pid: false,
    host_uts: false,
    hostname: slug.replaceAll("_", "-"),
    icon: false,
    ingress: true,
    ingress_entry: `/api/hassio_ingress/${token}`,
    ingress_panel: true,
    ingress_port: 6052,
    ingress_url: `/api/hassio_ingress/${token}/`,
    ip_address: "172.30.33.1",
    kernel_modules: false,
    log_format: "raw",
    logo: false,
    long_description: null,
    machine: [],
    name,
    network: {},
    network_description: null,
    options: {},
    privileged: [],
    protected: true,
    rating: 5,
    readme: false,
    repository: slug.split("_")[0] ?? "local",
    schema: [],
    services: [],
    signed: true,
    slug,
    stage: "stable",
    startup: "application",
    state: "started",
    stdin: false,
    supervisor_api: false,
    supervisor_role: "default",
    system_managed: false,
    system_managed_config_entry: null,
    translations: {},
    uart: false,
    udev: false,
    update_available: false,
    url: null,
    usb: false,
    version: "2026.1.0",
    version_latest: "2026.1.0",
    video: false,
    watchdog: false,
    webui: null,
  };
}

const ADDON_SLUG = "5c53de3b_esphome",
  ADMIN_ADDON_SLUG = "a0d7b954_admin_only",
  INGRESS_TOKEN = "test-ingress-token",
  ADMIN_INGRESS_TOKEN = "admin-ingress-token",
  GET_ROUTES: Record<string, unknown> = {
    "/addons": {
      addons: [
        {
          available: true,
          build: false,
          description: "ESPHome",
          detached: false,
          icon: false,
          logo: false,
          name: "ESPHome",
          repository: "5c53de3b",
          slug: ADDON_SLUG,
          state: "started",
          system_managed: false,
          update_available: false,
          url: null,
          version: "2026.1.0",
          version_latest: "2026.1.0",
        },
        {
          available: true,
          build: false,
          description: "Admin Only",
          detached: false,
          icon: false,
          logo: false,
          name: "Admin Only",
          repository: "a0d7b954",
          slug: ADMIN_ADDON_SLUG,
          state: "started",
          system_managed: false,
          update_available: false,
          url: null,
          version: "2026.1.0",
          version_latest: "2026.1.0",
        },
      ],
    },
    [`/addons/${ADDON_SLUG}/info`]: buildAddonInfo(
      ADDON_SLUG,
      "ESPHome",
      INGRESS_TOKEN,
    ),
    [`/addons/${ADMIN_ADDON_SLUG}/info`]: buildAddonInfo(
      ADMIN_ADDON_SLUG,
      "Admin Only",
      ADMIN_INGRESS_TOKEN,
    ),
    "/core/info": {
      arch: "amd64",
      audio_input: null,
      audio_output: null,
      backups_exclude_database: false,
      boot: true,
      duplicate_log_file: false,
      image: "ghcr.io/home-assistant/qemux86-64-homeassistant",
      ip_address: "172.30.32.1",
      machine: "qemux86-64",
      port: 8123,
      ssl: false,
      version: "2026.12.0",
      version_latest: "2026.12.0",
      wait_boot: 600,
      watchdog: true,
    },
    "/discovery": {discovery: []},
    "/host/info": {
      agent_version: "1.6.0",
      boot_timestamp: 1_700_000_000_000_000,
      broadcast_llmnr: null,
      chassis: "vm",
      cpe: null,
      deployment: null,
      disk_free: 10,
      disk_life_time: null,
      disk_total: 32,
      disk_used: 22,
      features: [],
      hostname: "homeassistant",
      kernel: "6.0.0",
      operating_system: "Home Assistant OS 14.0",
      startup_time: 1,
      timezone: "UTC",
    },
    "/ingress/panels": {
      panels: {
        [ADDON_SLUG]: {
          admin: false,
          enable: true,
          icon: "mdi:chip",
          title: "ESPHome",
        },
        [ADMIN_ADDON_SLUG]: {
          admin: true,
          enable: true,
          icon: "mdi:shield",
          title: "Admin Only",
        },
      },
    },
    "/mounts": {default_backup_mount: null, mounts: []},
    "/network/info": {
      docker: {
        address: "172.30.32.0/23",
        dns: "172.30.32.3",
        gateway: "172.30.32.1",
        interface: "hassio",
      },
      interfaces: [],
    },
    "/os/info": {
      board: "ova",
      boot: "A",
      boot_slots: {},
      data_disk: "/dev/sda8",
      update_available: false,
      version: "14.0",
      version_latest: "14.0",
    },
    "/resolution/info": {
      checks: [],
      issues: [],
      suggestions: [],
      unhealthy: [],
      unsupported: [],
    },
    "/store": {addons: [], repositories: []},
    "/supervisor/info": {
      addons: [ADDON_SLUG, ADMIN_ADDON_SLUG],
      addons_repositories: [],
      arch: "amd64",
      auto_update: true,
      channel: "stable",
      country: null,
      debug: false,
      debug_block: false,
      detect_blocking_io: false,
      diagnostics: null,
      healthy: true,
      logging: "info",
      supported: true,
      timezone: "UTC",
      version: "2026.12.0",
      version_latest: "2026.12.0",
      wait_boot: 5,
    },
    "/supervisor/ping": {},
  };

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-length": Buffer.byteLength(payload),
    "content-type": "application/json",
  });
  res.end(payload);
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    "content-length": Buffer.byteLength(html),
    "content-type": "text/html; charset=utf-8",
  });
  res.end(html);
}

async function readJsonBody(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  const raw = await text(req),
    body = raw.trim();
  if (!body) return {};
  try {
    const parsed: unknown = JSON.parse(body);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function extractCookie(
  header: string | undefined,
  name: string,
): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [rawKey, ...rest] = part.trim().split("=");
    if (rawKey === name) return rest.join("=");
  }
  return null;
}

function escapeHtml(text: string): string {
  return text.replaceAll(
    /[&<>"']/g,
    (char) => `&#${char.codePointAt(0) ?? 0};`,
  );
}

function handleIngressProxy(
  req: IncomingMessage,
  res: ServerResponse,
  rawUrl: string,
  validSessions: Map<string, string>,
): void {
  const path = rawUrl.split("?")[0] ?? "/",
    sessionCookie = extractCookie(req.headers.cookie, "ingress_session"),
    userId = sessionCookie ? validSessions.get(sessionCookie) : undefined,
    label = path.startsWith(`/ingress/${ADMIN_INGRESS_TOKEN}`)
      ? "Mock Admin Only Ingress UI"
      : "Mock ESPHome Ingress UI";
  if (!userId) {
    sendJson(res, 401, {message: "Invalid ingress session", result: "error"});
    return;
  }

  sendHtml(
    res,
    200,
    `<!doctype html><html><body><h1>${label}</h1><p>${escapeHtml(userId)}</p><p>${escapeHtml(rawUrl)}</p></body></html>`,
  );
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  requests: RecordedRequest[],
  validSessions: Map<string, string>,
  nextSessionId: () => string,
  consumeValidateHold: () => {
    gate: Promise<undefined>;
    notifyStarted: () => void;
  } | null,
): Promise<void> {
  const method = (req.method ?? "GET").toUpperCase(),
    rawUrl = req.url ?? "/",
    path = rawUrl.split("?")[0] ?? "/";
  requests.push({method, url: rawUrl});

  if (
    path.startsWith(`/ingress/${INGRESS_TOKEN}`) ||
    path.startsWith(`/ingress/${ADMIN_INGRESS_TOKEN}`)
  ) {
    req.resume();
    handleIngressProxy(req, res, rawUrl, validSessions);
    return;
  }

  if (method === "POST" && path === "/ingress/session") {
    const body = await readJsonBody(req),
      userId =
        typeof body.user_id === "string" && body.user_id.length > 0
          ? body.user_id
          : "anonymous",
      session = `${nextSessionId()}-${userId}`;
    validSessions.set(session, userId);
    sendJson(res, 200, {data: {session}, result: "ok"});
    return;
  }

  if (method === "POST" && path === "/ingress/validate_session") {
    const body = await readJsonBody(req),
      session = typeof body.session === "string" ? body.session : "",
      hold = consumeValidateHold();
    if (hold) {
      hold.notifyStarted();
      await hold.gate;
    }
    if (!session || !validSessions.has(session)) {
      sendJson(res, 401, {message: "Invalid session", result: "error"});
      return;
    }
    sendJson(res, 200, {data: {}, result: "ok"});
    return;
  }

  if (method === "POST" && path === "/supervisor/update") {
    req.resume();
    sendJson(res, 200, {data: {}, result: "ok"});
    return;
  }

  if (method === "GET" && Object.hasOwn(GET_ROUTES, path)) {
    req.resume();
    sendJson(res, 200, {data: GET_ROUTES[path], result: "ok"});
    return;
  }

  req.resume();
  sendJson(res, 404, {
    message: `Unmocked route: ${method} ${path}`,
    result: "error",
  });
}

async function listen(
  server: Server,
  port: number,
  host: string,
): Promise<number> {
  server.listen(port, host);
  await once(server, "listening");
  const address = server.address();
  return typeof address === "object" && address !== null ? address.port : port;
}

async function startMockSupervisor(
  port = 0,
  host = "127.0.0.1",
): Promise<MockSupervisorHandle> {
  let counter = 0,
    pendingValidateHold: {
      gate: Promise<undefined>;
      notifyStarted: () => void;
    } | null = null;
  const requests: RecordedRequest[] = [],
    validSessions = new Map<string, string>(),
    nextSessionId = (): string => {
      counter += 1;
      return `mock-session-${counter}`;
    },
    holdNextValidate = (): ValidateHold => {
      const {promise: started, resolve: notifyStarted} =
          Promise.withResolvers<undefined>(),
        {promise: gate, resolve: releaseGate} =
          Promise.withResolvers<undefined>();
      pendingValidateHold = {
        gate,
        notifyStarted: (): void => {
          notifyStarted(undefined);
        },
      };
      return {
        release: (): void => {
          releaseGate(undefined);
        },
        started,
      };
    },
    server: Server = createServer((req, res) => {
      void handleRequest(
        req,
        res,
        requests,
        validSessions,
        nextSessionId,
        () => {
          const hold = pendingValidateHold;
          pendingValidateHold = null;
          return hold;
        },
      );
    }),
    actualPort = await listen(server, port, host),
    closeServer = promisify(server.close.bind(server));

  return {
    close: () => closeServer(),
    holdNextValidate,
    port: actualPort,
    requests,
    url: `http://${host}:${actualPort}`,
    validSessions,
  };
}

export {
  ADDON_SLUG,
  ADMIN_ADDON_SLUG,
  ADMIN_INGRESS_TOKEN,
  INGRESS_TOKEN,
  startMockSupervisor,
};
export type {MockSupervisorHandle, RecordedRequest};

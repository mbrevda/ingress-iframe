import {once} from "node:events";
import {
  type IncomingMessage,
  type Server,
  type ServerResponse,
  createServer,
} from "node:http";
import {promisify} from "node:util";

type RecordedRequest = {method: string; url: string};

type MockSupervisorHandle = {
  close: () => Promise<void>;
  port: number;
  requests: RecordedRequest[];
  url: string;
};

const ADDON_SLUG = "5c53de3b_esphome";
const INGRESS_TOKEN = "test-ingress-token";
const INGRESS_SESSION = "mock-ingress-session-token";

const GET_ROUTES: Record<string, unknown> = {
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
    ],
  },
  [`/addons/${ADDON_SLUG}/info`]: {
    apparmor: "default",
    arch: ["amd64"],
    audio: false,
    auth_api: false,
    auto_update: false,
    available: true,
    boot: "auto",
    changelog: false,
    description: "ESPHome",
    devices: [],
    devicetree: false,
    docker_api: false,
    documentation: false,
    full_access: false,
    gpio: false,
    hassio_api: false,
    homeassistant_api: false,
    host_dbus: false,
    host_ipc: false,
    host_network: false,
    host_pid: false,
    host_uts: false,
    hostname: "5c53de3b-esphome",
    icon: false,
    ingress: true,
    ingress_entry: `/api/hassio_ingress/${INGRESS_TOKEN}`,
    ingress_panel: true,
    ingress_port: 6052,
    ingress_url: `/api/hassio_ingress/${INGRESS_TOKEN}/`,
    ip_address: "172.30.33.1",
    kernel_modules: false,
    logo: false,
    machine: [],
    name: "ESPHome",
    network: {},
    options: {},
    ports: {},
    privileged: [],
    protected: true,
    readme: false,
    schema: [],
    services_role: {},
    slug: ADDON_SLUG,
    stage: "stable",
    state: "started",
    translations: {},
    uart: false,
    url: null,
    usb: false,
    version: "2026.1.0",
    version_latest: "2026.1.0",
    video: false,
    watchdog: false,
    webui: null,
  },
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
    },
  },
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
    addons: [ADDON_SLUG],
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

const POST_ROUTES: Record<string, unknown> = {
  "/ingress/session": {session: INGRESS_SESSION},
  "/ingress/validate_session": {},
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

function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  requests: RecordedRequest[],
): void {
  const method = (req.method ?? "GET").toUpperCase();
  const rawUrl = req.url ?? "/";
  const path = rawUrl.split("?")[0] ?? "/";
  requests.push({method, url: rawUrl});

  if (path.startsWith(`/ingress/${INGRESS_TOKEN}`)) {
    sendHtml(
      res,
      200,
      "<!doctype html><html><body><h1>Mock ESPHome Ingress UI</h1></body></html>",
    );
    return;
  }

  const table = method === "POST" ? POST_ROUTES : GET_ROUTES;
  const data = Object.hasOwn(table, path) ? table[path] : {};
  sendJson(res, 200, {data, result: "ok"});
}

async function startMockSupervisor(
  port = 0,
  host = "127.0.0.1",
): Promise<MockSupervisorHandle> {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((req, res) => {
    req.resume();
    handleRequest(req, res, requests);
  });

  server.listen(port, host);
  await once(server, "listening");

  const address = server.address();
  const actualPort =
    typeof address === "object" && address !== null ? address.port : port;
  const closeServer = promisify(server.close.bind(server));

  return {
    close: () => closeServer(),
    port: actualPort,
    requests,
    url: `http://${host}:${actualPort}`,
  };
}

export {ADDON_SLUG, INGRESS_SESSION, INGRESS_TOKEN, startMockSupervisor};
export type {MockSupervisorHandle, RecordedRequest};

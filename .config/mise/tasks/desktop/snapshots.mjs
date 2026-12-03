#!/usr/bin/env node
//MISE description="Capture DOM and pixel snapshots of the desktop interface on the real core in headless Chrome, or compare two captures"
//USAGE arg "<command>" help="capture OUTPUT_DIR [--no-build] [--browser PATH] [--only SCENE ...], or compare DIR_A DIR_B"
//USAGE arg "<arguments>" var=#true help="The output folder and options for capture, or the two folders for compare"
/**
 * Captures and compares deterministic DOM and pixel snapshots of Crest's desktop interface
 * running against the real native core over its development bridge in headless Chrome.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync, inflateSync } from "node:zlib";

/** Self-describing host platform facts: runtime identifiers, library names, browser paths and process teardown. */
class HostPlatform {
    // #region Static Variables

    static mac = new HostPlatform(
        "darwin",
        { arm64: "osx-arm64", x64: "osx-x64" },
        "CrestCore.Native.dylib",
        ["/Applications/Google Chrome.app", "/Applications/Chromium.app", "/Applications/Google Chrome Canary.app"],
        false,
    );

    static linux = new HostPlatform(
        "linux",
        { arm64: "linux-arm64", x64: "linux-x64" },
        "CrestCore.Native.so",
        [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/snap/bin/chromium",
        ],
        false,
    );

    static windows = new HostPlatform(
        "win32",
        { arm64: "win-arm64", x64: "win-x64" },
        "CrestCore.Native.dll",
        [
            join(process.env.PROGRAMFILES ?? "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
            join(
                process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)",
                "Google",
                "Chrome",
                "Application",
                "chrome.exe",
            ),
            join(process.env.LOCALAPPDATA ?? "", "Google", "Chrome", "Application", "chrome.exe"),
            join(process.env.LOCALAPPDATA ?? "", "Chromium", "Application", "chrome.exe"),
        ],
        true,
    );

    static all = [HostPlatform.mac, HostPlatform.linux, HostPlatform.windows];

    // #endregion

    // #region Variables

    name;
    runtimeByArch;
    coreLibraryName;
    browserCandidates;
    isWindows;

    // #endregion

    // #region Constructors

    constructor(name, runtimeByArch, coreLibraryName, browserCandidates, isWindows) {
        this.name = name;
        this.runtimeByArch = runtimeByArch;
        this.coreLibraryName = coreLibraryName;
        this.browserCandidates = browserCandidates;
        this.isWindows = isWindows;
    }

    // #endregion

    // #region Actions - Lookup

    static current() {
        const match = HostPlatform.all.find((platform) => platform.name === process.platform);
        if (!match) throw new Error(`Unsupported host platform: ${process.platform}`);
        return match;
    }

    runtimeIdentifier() {
        const rid = this.runtimeByArch[process.arch];
        if (!rid) throw new Error(`Unsupported architecture ${process.arch} on ${this.name}`);
        return rid;
    }

    npmCommand() {
        return this.isWindows ? "npm.cmd" : "npm";
    }

    viteBinary(uiDirectory) {
        return join(uiDirectory, "node_modules", ".bin", this.isWindows ? "vite.cmd" : "vite");
    }

    // #endregion

    // #region Actions - Processes

    resolveBrowser(overridePath) {
        const candidates = overridePath ? [overridePath] : this.browserCandidates;
        for (const candidate of candidates) {
            if (!candidate || !existsSync(candidate)) continue;
            const resolved = this.resolveBundleExecutable(candidate);
            if (existsSync(resolved)) return resolved;
        }
        throw new Error(
            overridePath
                ? `Browser not found at ${overridePath}`
                : `No Chrome or Chromium browser found; pass --browser <path>`,
        );
    }

    resolveBundleExecutable(candidate) {
        if (this.name !== "darwin" || !candidate.endsWith(".app")) return candidate;
        const plistPath = join(candidate, "Contents", "Info.plist");
        if (existsSync(plistPath)) {
            const plist = spawnSync("plutil", ["-extract", "CFBundleExecutable", "raw", "-o", "-", plistPath], {
                encoding: "utf8",
            });
            const name = plist.status === 0 ? plist.stdout.trim() : "";
            if (name) return join(candidate, "Contents", "MacOS", name);
        }
        return join(candidate, "Contents", "MacOS", "Google Chrome");
    }

    async stopProcess(child) {
        if (!child || !child.pid || child.exitCode !== null) return;
        if (this.isWindows) {
            await new Promise((done) => {
                const killer = spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" });
                killer.once("exit", done);
                killer.once("error", done);
            });
            return;
        }
        try {
            process.kill(-child.pid, "SIGTERM");
        } catch {
            return;
        }
        const exited = await this.waitForExit(child, 5000);
        if (!exited) {
            try {
                process.kill(-child.pid, "SIGKILL");
            } catch {
                // Already exited.
            }
            await this.waitForExit(child, 3000);
        }
    }

    waitForExit(child, timeoutMs) {
        if (child.exitCode !== null) return Promise.resolve(true);
        return new Promise((done) => {
            const timer = setTimeout(() => {
                child.off("exit", onExit);
                done(false);
            }, timeoutMs);
            const onExit = () => {
                clearTimeout(timer);
                done(true);
            };
            child.once("exit", onExit);
        });
    }

    // #endregion
}

/** Fixed set of colour schemes emulated for snapshot scenes. */
class ColorScheme {
    // #region Static Variables

    static light = new ColorScheme("light");
    static dark = new ColorScheme("dark");
    static all = [ColorScheme.light, ColorScheme.dark];

    // #endregion

    // #region Variables

    value;

    // #endregion

    // #region Constructors

    constructor(value) {
        this.value = value;
    }

    // #endregion
}

/** Fixed set of keyboard chords dispatched over the DevTools Protocol. */
class KeySpec {
    // #region Static Variables

    static escape = new KeySpec("Escape", "Escape", 0x1b, 0);
    static enter = new KeySpec("Enter", "Enter", 0x0d, 0);
    static ctrlT = new KeySpec("t", "KeyT", 0x54, 2);
    static ctrlComma = new KeySpec(",", "Comma", 0xbc, 2);
    static ctrlF = new KeySpec("f", "KeyF", 0x46, 2);
    static ctrlY = new KeySpec("y", "KeyY", 0x59, 2);
    static ctrlD = new KeySpec("d", "KeyD", 0x44, 2);
    static ctrlS = new KeySpec("s", "KeyS", 0x53, 2);
    static ctrlL = new KeySpec("l", "KeyL", 0x4c, 2);
    static ctrlEqual = new KeySpec("=", "Equal", 0xbb, 2);
    static ctrlZero = new KeySpec("0", "Digit0", 0x30, 2);
    static ctrlTwo = new KeySpec("2", "Digit2", 0x32, 2);
    static altOne = new KeySpec("1", "Digit1", 0x31, 1);
    static altTwo = new KeySpec("2", "Digit2", 0x32, 1);
    static altShiftR = new KeySpec("R", "KeyR", 0x52, 9);
    static backspace = new KeySpec("Backspace", "Backspace", 0x08, 0);
    static tab = new KeySpec("Tab", "Tab", 0x09, 0);
    static shiftDelete = new KeySpec("Delete", "Delete", 0x2e, 8);
    static ctrlShiftC = new KeySpec("C", "KeyC", 0x43, 10);
    static arrowDown = new KeySpec("ArrowDown", "ArrowDown", 0x28, 0);
    static arrowRight = new KeySpec("ArrowRight", "ArrowRight", 0x27, 0);
    static letterD = new KeySpec("d", "KeyD", 0x44, 0);

    // #endregion

    // #region Variables

    key;
    code;
    virtualKeyCode;
    modifiers;

    // #endregion

    // #region Constructors

    constructor(key, code, virtualKeyCode, modifiers) {
        this.key = key;
        this.code = code;
        this.virtualKeyCode = virtualKeyCode;
        this.modifiers = modifiers;
    }

    // #endregion
}

/**
 * Offline pages fulfilled directly inside Chrome over DevTools Fetch interception so no
 * traffic ever leaves the machine and address bars never show ephemeral localhost ports.
 */
class OfflineFixtures {
    // #region Static Variables

    static paletteSite = {
        url: "https://youtube.crest.test/",
        host: "youtube.crest.test",
        title: "Known Address",
        accent: "#2e5a9e",
        heading: "Known Address",
        body: "Offline address completion fixture.",
    };

    static pages = [
        {
            url: "https://alpha.crest.test/",
            host: "alpha.crest.test",
            title: "Alpha Notes",
            accent: "#2e5a9e",
            heading: "Alpha Notes",
            body: "Offline snapshot fixture for the first tab.",
        },
        {
            url: "https://beta.crest.test/",
            host: "beta.crest.test",
            title: "Beta Docs",
            accent: "#2f7a57",
            heading: "Beta Docs",
            body: "Offline snapshot fixture for the second tab.",
        },
        {
            url: "https://gamma.crest.test/",
            host: "gamma.crest.test",
            title: "Gamma Tasks",
            accent: "#8f4e27",
            heading: "Gamma Tasks",
            body: "Offline snapshot fixture for the third tab.",
        },
    ];

    // Sites whose icons are PNGs of their own size, each in a colour of its own, so a pinned tile's ring
    // shows the colour the interface reads from the image the development engine hands it.
    static iconSites = [
        {
            url: "https://delta.crest.test/",
            host: "delta.crest.test",
            title: "Delta Studio",
            accent: "#b8326a",
            heading: "Delta Studio",
            body: "Offline snapshot fixture with a 16 pixel icon.",
            iconSize: 16,
            iconColour: [184, 50, 106],
        },
        {
            url: "https://epsilon.crest.test/",
            host: "epsilon.crest.test",
            title: "Epsilon Maps",
            accent: "#1f8a70",
            heading: "Epsilon Maps",
            body: "Offline snapshot fixture with a 32 pixel icon.",
            iconSize: 32,
            iconColour: [31, 138, 112],
        },
    ];

    // #endregion

    // #region Actions - Lookup

    static responseFor(url) {
        const page = [...OfflineFixtures.pages, ...OfflineFixtures.iconSites, OfflineFixtures.paletteSite].find(
            (entry) => entry.url === url || (entry === OfflineFixtures.pages[0] && url === `http://${entry.host}/`),
        );
        if (page) {
            const html =
                `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${page.title}</title>` +
                `<style>body{margin:0;padding:48px;font:16px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;` +
                `background:#f7f7f5;color:#1c1c1e}h1{margin:0 0 12px;color:${page.accent}}` +
                `p{margin:0;color:#48484a}</style></head><body>` +
                `<h1>${page.heading}</h1><p>${page.body}</p></body></html>`;
            return { status: 200, contentType: "text/html; charset=utf-8", body: html };
        }
        if (url.endsWith("/favicon.ico")) {
            const host = OfflineFixtures.hostOf(url);
            const iconSite = OfflineFixtures.iconSites.find((entry) => entry.host === host);
            if (iconSite) {
                const png = OfflineFixtures.iconPng(iconSite.iconSize, iconSite.iconColour);
                return { status: 200, contentType: "image/png", body: png };
            }
            const matched = OfflineFixtures.pages.find((entry) => entry.host === host);
            const fill = matched ? matched.accent : "#6b7280";
            const svg =
                `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">` +
                `<rect width="16" height="16" rx="4" fill="${fill}"/></svg>`;
            return { status: 200, contentType: "image/svg+xml", body: svg };
        }
        return { status: 204, contentType: "text/plain", body: "" };
    }

    static hostOf(url) {
        try {
            return new URL(url).host;
        } catch {
            return "";
        }
    }

    /**
     * A `size` pixel PNG icon: a square of `colour` with its corners cut away and a white bar across
     * its middle, so it has one chromatic colour, a lighter one and transparent pixels, as a site's does.
     */
    static iconPng(size, colour) {
        const corner = Math.max(1, Math.round(size / 8));
        const rows = [];
        for (let y = 0; y < size; y++) {
            const row = Buffer.alloc(1 + size * 4);
            for (let x = 0; x < size; x++) {
                const cut = (x < corner || x >= size - corner) && (y < corner || y >= size - corner);
                const across = x >= corner * 2 && x < size - corner * 2;
                const bar = across && y >= Math.round(size * 0.44) && y < Math.round(size * 0.56);
                const [red, green, blue] = bar ? [255, 255, 255] : colour;
                row.set([red, green, blue, cut ? 0 : 255], 1 + x * 4);
            }
            rows.push(row);
        }
        const chunk = (type, data) => {
            const length = Buffer.alloc(4);
            length.writeUInt32BE(data.length);
            const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
            const check = Buffer.alloc(4);
            check.writeUInt32BE(crc32(body));
            return Buffer.concat([length, body, check]);
        };
        const header = Buffer.alloc(13);
        header.writeUInt32BE(size, 0);
        header.writeUInt32BE(size, 4);
        header.set([8, 6, 0, 0, 0], 8);
        return Buffer.concat([
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            chunk("IHDR", header),
            chunk("IDAT", deflateSync(Buffer.concat(rows))),
            chunk("IEND", Buffer.alloc(0)),
        ]);
    }

    // #endregion
}

/**
 * Owns build outputs outside tracked repository paths, under the system temporary directory
 * keyed by the checkout path so repeated `--no-build` runs reuse the same compiled artifacts.
 */
class BuildCache {
    // #region Variables

    root;
    platform;
    cacheDirectory;

    get coreLibraryPath() {
        return join(this.cacheDirectory, "core", this.platform.coreLibraryName);
    }

    get bridgeAssemblyPath() {
        return join(this.cacheDirectory, "bridge", "CrestDesktop.DevHost.dll");
    }

    get uiOutputDirectory() {
        return join(this.cacheDirectory, "ui");
    }

    // #endregion

    // #region Constructors

    constructor(root, platform) {
        this.root = root;
        this.platform = platform;
        const hash = createHash("sha256").update(root).digest("hex").slice(0, 12);
        this.cacheDirectory = join(tmpdir(), "crest-desktop-snapshots-cache", hash);
    }

    // #endregion

    // #region Actions - Building

    async buildAll() {
        const coreDirectory = join(this.root, "CrestCore");
        const uiDirectory = join(this.root, "CrestDesktop", "ui");
        const rid = this.platform.runtimeIdentifier();

        await this.runStep(
            "dotnet",
            [
                "publish",
                "src/CrestCore.Native",
                "-c",
                "Release",
                "-r",
                rid,
                "--artifacts-path",
                join(this.cacheDirectory, "dotnet"),
                "-o",
                join(this.cacheDirectory, "core"),
            ],
            coreDirectory,
        );

        await this.runStep(
            "dotnet",
            [
                "build",
                join(this.root, "CrestDesktop", "devhost"),
                "-c",
                "Release",
                "--artifacts-path",
                join(this.cacheDirectory, "devhost-artifacts"),
                "-o",
                join(this.cacheDirectory, "bridge"),
            ],
            coreDirectory,
        );

        if (!existsSync(join(uiDirectory, "node_modules"))) {
            await this.runStep(this.platform.npmCommand(), ["ci", "--no-audit", "--no-fund"], uiDirectory);
        }

        await this.runStep(
            this.platform.viteBinary(uiDirectory),
            ["build", "--outDir", this.uiOutputDirectory, "--emptyOutDir"],
            join(uiDirectory, "app"),
        );
    }

    verifyPresent() {
        const required = [
            { label: "native core library", path: this.coreLibraryPath },
            { label: "development bridge assembly", path: this.bridgeAssemblyPath },
            { label: "built interface bundle", path: join(this.uiOutputDirectory, "index.html") },
        ];
        for (const item of required) {
            if (!existsSync(item.path)) {
                throw new Error(`Missing ${item.label} at ${item.path}; run without --no-build first.`);
            }
        }
    }

    runStep(command, args, cwd) {
        return new Promise((done, fail) => {
            const child = spawn(command, args, { cwd, stdio: "inherit" });
            child.once("error", fail);
            child.once("exit", (code) => {
                if (code === 0) done();
                else fail(new Error(`Command failed (${code}): ${command} ${args.join(" ")}`));
            });
        });
    }

    // #endregion
}

/** Static HTTP server for the built production interface on an ephemeral localhost port. */
class InterfaceServer {
    // #region Static Variables

    static mimeTypes = new Map([
        [".html", "text/html; charset=utf-8"],
        [".js", "text/javascript; charset=utf-8"],
        [".mjs", "text/javascript; charset=utf-8"],
        [".css", "text/css; charset=utf-8"],
        [".json", "application/json; charset=utf-8"],
        [".svg", "image/svg+xml"],
        [".png", "image/png"],
        [".webp", "image/webp"],
        [".ico", "image/x-icon"],
        [".woff2", "font/woff2"],
        [".woff", "font/woff"],
        [".ttf", "font/ttf"],
        [".txt", "text/plain; charset=utf-8"],
        [".map", "application/json; charset=utf-8"],
    ]);

    // #endregion

    // #region Variables

    directory;
    server;
    port;

    get origin() {
        return `http://127.0.0.1:${this.port}`;
    }

    // #endregion

    // #region Constructors

    constructor(directory) {
        this.directory = resolve(directory);
        this.server = null;
        this.port = 0;
    }

    // #endregion

    // #region Actions - Lifecycle

    async start() {
        this.server = createServer((request, response) => {
            void this.handle(request, response);
        });
        await new Promise((done, fail) => {
            this.server.once("error", fail);
            this.server.listen(0, "127.0.0.1", () => {
                const address = this.server.address();
                this.port = typeof address === "object" && address ? address.port : 0;
                done();
            });
        });
    }

    async stop() {
        if (!this.server) return;
        const active = this.server;
        this.server = null;
        active.closeAllConnections?.();
        await new Promise((done) => active.close(() => done()));
    }

    async handle(request, response) {
        const parsed = new URL(request.url ?? "/", this.origin);
        const requested = parsed.pathname === "/" ? "/index.html" : parsed.pathname;
        const filePath = resolve(this.directory, `.${decodeURIComponent(requested)}`);
        if (!filePath.startsWith(this.directory)) {
            response.writeHead(403).end("Forbidden");
            return;
        }
        try {
            const content = await readFile(filePath);
            const mime = InterfaceServer.mimeTypes.get(extname(filePath).toLowerCase()) ?? "application/octet-stream";
            response.writeHead(200, { "Content-Type": mime, "Cache-Control": "no-store" });
            response.end(content);
        } catch {
            if (parsed.pathname === "/favicon.ico") {
                response.writeHead(204, { "Cache-Control": "no-store" }).end();
                return;
            }
            response.writeHead(404).end("Not Found");
        }
    }

    // #endregion
}

/** Runs the development core bridge (`CrestDesktop/devhost`) on an ephemeral localhost port. */
class CoreBridge {
    // #region Variables

    platform;
    bridgeAssemblyPath;
    coreLibraryPath;
    origin;
    dataDirectory;
    port;
    child;
    stderrChunks;

    get url() {
        return `ws://127.0.0.1:${this.port}/core`;
    }

    // #endregion

    // #region Constructors

    constructor(platform, bridgeAssemblyPath, coreLibraryPath, origin, dataDirectory) {
        this.platform = platform;
        this.bridgeAssemblyPath = bridgeAssemblyPath;
        this.coreLibraryPath = coreLibraryPath;
        this.origin = origin;
        this.dataDirectory = dataDirectory;
        this.port = 0;
        this.child = null;
        this.stderrChunks = [];
    }

    // #endregion

    // #region Actions - Lifecycle

    async start() {
        this.port = await this.reservePort();
        const env = {
            ...process.env,
            CREST_ISOLATED_SESSION: "1",
            CREST_USE_IN_MEMORY_CREDENTIALS: "1",
            TMPDIR: this.dataDirectory,
        };
        delete env.CREST_ISOLATED_PERSISTENCE_ID;
        delete env.CREST_ISOLATED_CLOUD_SYNC_ID;

        this.child = spawn(
            "dotnet",
            [
                this.bridgeAssemblyPath,
                "--core",
                this.coreLibraryPath,
                "--port",
                String(this.port),
                "--origin",
                this.origin,
            ],
            {
                cwd: this.dataDirectory,
                env,
                detached: !this.platform.isWindows,
                stdio: ["ignore", "ignore", "pipe"],
            },
        );
        this.child.stderr?.on("data", (chunk) => this.stderrChunks.push(chunk.toString("utf8")));
        await this.waitUntilHealthy();
    }

    async stop() {
        const processHandle = this.child;
        this.child = null;
        await this.platform.stopProcess(processHandle);
    }

    async waitUntilHealthy() {
        const deadline = Date.now() + 30_000;
        const healthUrl = `http://127.0.0.1:${this.port}/health`;
        while (Date.now() < deadline) {
            if (this.child && this.child.exitCode !== null) {
                throw new Error(`Core bridge exited (${this.child.exitCode}): ${this.stderrChunks.join("")}`);
            }
            try {
                const response = await fetch(healthUrl, { signal: AbortSignal.timeout(1000) });
                if (response.ok) return;
            } catch {
                // Keep polling until the bridge binds.
            }
            await delay(100);
        }
        throw new Error(`Core bridge did not become ready at ${healthUrl}`);
    }

    reservePort() {
        return new Promise((done, fail) => {
            const probe = createTcpServer();
            probe.once("error", fail);
            probe.listen(0, "127.0.0.1", () => {
                const address = probe.address();
                const selected = typeof address === "object" && address ? address.port : 0;
                probe.close(() => done(selected));
            });
        });
    }

    // #endregion
}

/** Minimal Chrome DevTools Protocol client over Node's built-in WebSocket. */
class DevToolsClient {
    // #region Variables

    socket;
    nextId;
    pending;
    listeners;

    // #endregion

    // #region Constructors

    constructor(socket) {
        this.socket = socket;
        this.nextId = 1;
        this.pending = new Map();
        this.listeners = new Map();
        this.socket.addEventListener("message", (event) => this.onMessage(event.data));
        this.socket.addEventListener("close", () => this.rejectAll(new Error("DevTools connection closed")));
    }

    // #endregion

    // #region Actions - Protocol

    static async connect(webSocketUrl) {
        const socket = new WebSocket(webSocketUrl);
        await new Promise((done, fail) => {
            socket.addEventListener("open", () => done(), { once: true });
            socket.addEventListener(
                "error",
                () => fail(new Error(`Could not connect to DevTools at ${webSocketUrl}`)),
                {
                    once: true,
                },
            );
        });
        return new DevToolsClient(socket);
    }

    send(method, params = {}) {
        const id = this.nextId++;
        return new Promise((done, fail) => {
            this.pending.set(id, { done, fail, method });
            this.socket.send(JSON.stringify({ id, method, params }));
        });
    }

    on(eventName, handler) {
        const list = this.listeners.get(eventName) ?? [];
        list.push(handler);
        this.listeners.set(eventName, list);
    }

    close() {
        try {
            this.socket.close();
        } catch {
            // Already closed.
        }
    }

    onMessage(raw) {
        const message = JSON.parse(String(raw));
        if (message.id !== undefined) {
            const entry = this.pending.get(message.id);
            if (!entry) return;
            this.pending.delete(message.id);
            if (message.error) {
                entry.fail(new Error(`CDP ${entry.method} failed: ${message.error.message}`));
                return;
            }
            entry.done(message.result ?? {});
            return;
        }
        const handlers = this.listeners.get(message.method);
        if (!handlers) return;
        for (const handler of handlers) handler(message.params ?? {});
    }

    rejectAll(error) {
        for (const entry of this.pending.values()) entry.fail(error);
        this.pending.clear();
    }

    // #endregion
}

/** Launches a headless Chrome instance with an isolated temporary profile and connects over DevTools. */
class HeadlessBrowser {
    // #region Variables

    platform;
    executablePath;
    profileDirectory;
    child;
    client;
    stderrChunks;

    // #endregion

    // #region Constructors

    constructor(platform, executablePath, profileDirectory) {
        this.platform = platform;
        this.executablePath = executablePath;
        this.profileDirectory = profileDirectory;
        this.child = null;
        this.client = null;
        this.stderrChunks = [];
    }

    // #endregion

    // #region Actions - Lifecycle

    async start() {
        this.child = spawn(
            this.executablePath,
            [
                // Keep the settled preview's translucent layers on one raster path.
                "--disable-gpu",
                "--headless=new",
                "--window-size=1440,900",
                "--force-device-scale-factor=1",
                "--remote-debugging-port=0",
                `--user-data-dir=${this.profileDirectory}`,
                "--no-first-run",
                "--no-default-browser-check",
                "--use-mock-keychain",
                "--disable-sync",
                "--disable-background-mode",
                "--disable-default-apps",
                "--disable-extensions",
                "--disable-component-update",
                "--mute-audio",
                "about:blank",
            ],
            {
                detached: !this.platform.isWindows,
                stdio: ["ignore", "ignore", "pipe"],
            },
        );
        this.child.stderr?.on("data", (chunk) => this.stderrChunks.push(chunk.toString("utf8")));
        const targetUrl = await this.waitForPageTarget();
        this.client = await DevToolsClient.connect(targetUrl);
        return this.client;
    }

    async stop() {
        this.client?.close();
        this.client = null;
        const processHandle = this.child;
        this.child = null;
        await this.platform.stopProcess(processHandle);
    }

    async waitForPageTarget() {
        const deadline = Date.now() + 30_000;
        const portFile = join(this.profileDirectory, "DevToolsActivePort");
        while (Date.now() < deadline) {
            if (this.child && this.child.exitCode !== null) {
                throw new Error(`Headless Chrome exited (${this.child.exitCode}): ${this.stderrChunks.join("")}`);
            }
            const raw = await readFile(portFile, "utf8").catch(() => "");
            const port = Number(raw.split("\n")[0]);
            if (Number.isInteger(port) && port > 0) {
                const targets = await fetch(`http://127.0.0.1:${port}/json/list`, {
                    signal: AbortSignal.timeout(2000),
                })
                    .then((response) => response.json())
                    .catch(() => []);
                const pageTarget = targets.find(
                    (target) => target.type === "page" && typeof target.webSocketDebuggerUrl === "string",
                );
                if (pageTarget) return pageTarget.webSocketDebuggerUrl;
            }
            await delay(100);
        }
        throw new Error("Headless Chrome did not expose a DevTools page target.");
    }

    // #endregion
}

/**
 * Normalizes serialized DOM snapshots so two runs against identical code are byte-identical.
 * Every rule documents the run-varying value it removes or stabilizes.
 */
class DomNormalizer {
    // #region Static Variables

    // Matches RFC 4122 UUIDs generated per session for windows, Spaces, tabs, folders and pages.
    static uuidPattern = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

    // Matches blob: object URLs created for decoded icons and stills, which contain random origins and UUIDs.
    static blobUrlPattern = /blob:[^"'\s)<>]+/g;

    // Matches the harness's own caret-hiding style tag so the saved DOM reflects only Crest's markup.
    static snapshotStylePattern = /<style[^>]*data-snapshot-style="true"[^>]*>[\s\S]*?<\/style>/g;

    // Matches ephemeral loopback ports assigned to the local interface server and bridge.
    static loopbackPortPattern = /(https?|wss?):\/\/127\.0\.0\.1:\d+/g;

    // Matches Vite content hashes on compiled JS and CSS bundles so refactoring source
    // without changing rendered markup does not mark every scene as differing in <head>.
    static viteBundleHashPattern = /\/assets\/([A-Za-z0-9._-]+)-[A-Za-z0-9_-]{8}\.(js|css)\b/g;

    // Matches the ids Svelte hands components (`$props.id()`: "c86" in `id="crest-plate-c86"` and
    // `url(#crest-plate-c86)`), which count components in the order they happened to be made.
    static componentIdPattern = /(?<=[-"#])c\d+(?=[-")])/g;

    // Matches an inline style attribute, whose declarations a page may have set in either order.
    static inlineStylePattern = /style="([^"]*)"/g;

    // Matches one declaration of an inline style: up to a semicolon that is neither the end of a
    // character entity (`&quot;`) nor inside parentheses (`url(data:image/png;base64,…)`).
    static declarationPattern = /(?:&[a-z0-9#]+;|\([^)]*\)|[^;])+/gi;

    // #endregion

    // #region Static Actions - Comparing

    /**
     * `html` with each inline style's declarations in one order, for comparing two captures: two
     * renders of one state can set the same declarations in a different order, and draw the same.
     */
    static withOrderedStyles(html) {
        return html.replace(DomNormalizer.inlineStylePattern, (_, style) => {
            const declarations = (style.match(DomNormalizer.declarationPattern) ?? [])
                .map((declaration) => declaration.trim())
                .filter((declaration) => declaration.length > 0)
                .sort();
            return `style="${declarations.join("; ")}"`;
        });
    }

    // #endregion

    // #region Actions - Normalization

    normalize(html) {
        const seenUuids = new Map();
        const withoutHarnessStyle = html.replace(DomNormalizer.snapshotStylePattern, "");
        const withoutBlobs = withoutHarnessStyle.replace(DomNormalizer.blobUrlPattern, "blob:normalized");
        const withoutPorts = withoutBlobs.replace(DomNormalizer.loopbackPortPattern, "$1://127.0.0.1:0");
        const withoutBundleHashes = withoutPorts.replace(DomNormalizer.viteBundleHashPattern, "/assets/$1.$2");
        const stableUuids = withoutBundleHashes.replace(DomNormalizer.uuidPattern, (match) => {
            const canonical = match.toLowerCase();
            if (!seenUuids.has(canonical)) seenUuids.set(canonical, `uuid-${seenUuids.size + 1}`);
            return seenUuids.get(canonical);
        });
        const seenComponentIds = new Map();
        const stableComponentIds = stableUuids.replace(DomNormalizer.componentIdPattern, (match) => {
            if (!seenComponentIds.has(match)) seenComponentIds.set(match, `c${seenComponentIds.size + 1}`);
            return seenComponentIds.get(match);
        });
        return `${stableComponentIds}\n`;
    }

    // #endregion
}

/** Tracks in-flight requests, console errors, uncaught exceptions and failed requests for one session. */
class DiagnosticsLog {
    // #region Variables

    inFlight;
    consoleErrors;
    runtimeWarnings;
    exceptions;
    failedRequests;
    refreshMismatches;
    currentScene;

    get pendingCount() {
        return this.inFlight.size;
    }

    get hasFatalErrors() {
        return this.consoleErrors.length > 0 || this.runtimeWarnings.length > 0 ||
            this.exceptions.length > 0 || this.refreshMismatches.length > 0;
    }

    // #endregion

    // #region Constructors

    constructor() {
        this.inFlight = new Set();
        this.consoleErrors = [];
        this.runtimeWarnings = [];
        this.exceptions = [];
        this.failedRequests = [];
        this.refreshMismatches = [];
        this.currentScene = "boot";
    }

    // #endregion

    // #region Actions - Recording

    trackRequest(requestId, url, type) {
        if (type === "WebSocket" || url.startsWith("data:") || url.startsWith("blob:")) return;
        this.inFlight.add(requestId);
    }

    finishRequest(requestId) {
        this.inFlight.delete(requestId);
    }

    recordFailedRequest(requestId, url, reason) {
        this.inFlight.delete(requestId);
        this.failedRequests.push({ scene: this.currentScene, url, reason });
    }

    recordConsoleError(text) {
        this.consoleErrors.push({ scene: this.currentScene, text });
    }

    /** Records a Svelte warning against the scene that triggered it. */
    recordRuntimeWarning(text, stack) {
        this.runtimeWarnings.push({ scene: this.currentScene, text, stack });
    }

    recordException(text) {
        this.exceptions.push({ scene: this.currentScene, text });
    }

    recordRefreshMismatch(scene, count) {
        this.refreshMismatches.push({ scene, count });
    }

    toJson() {
        return {
            consoleErrors: this.consoleErrors,
            runtimeWarnings: this.runtimeWarnings,
            exceptions: this.exceptions,
            failedRequests: this.failedRequests,
            refreshMismatches: this.refreshMismatches,
        };
    }

    // #endregion

    // #region Mutators

    setScene(name) {
        this.currentScene = name;
    }

    // #endregion
}

/** High-level DevTools page driver with deterministic media, input dispatch, idle waiting and capture. */
class Page {
    // #region Static Variables

    static caretStyleSource = `
        (() => {
            const ensure = () => {
                if (!document.head || document.querySelector('style[data-snapshot-style="true"]')) return;
                const style = document.createElement("style");
                style.dataset.snapshotStyle = "true";
                style.textContent = "* { caret-color: transparent !important; }";
                document.head.appendChild(style);
            };
            if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ensure, { once: true });
            else ensure();
        })();
    `;

    // #endregion

    // #region Variables

    client;
    diagnostics;
    normalizer;
    requestUrls;
    colorScheme;

    // #endregion

    // #region Constructors

    constructor(client, diagnostics, normalizer) {
        this.client = client;
        this.diagnostics = diagnostics;
        this.normalizer = normalizer;
        this.requestUrls = new Map();
        this.colorScheme = ColorScheme.light;
    }

    // #endregion

    // #region Actions - Setup

    async initialize() {
        await this.client.send("Page.enable");
        await this.client.send("Runtime.enable");
        await this.client.send("Network.enable");
        await this.client.send("Log.enable");
        await this.client.send("Emulation.setDeviceMetricsOverride", {
            width: 1440,
            height: 900,
            deviceScaleFactor: 1,
            mobile: false,
        });
        await this.setColorScheme(ColorScheme.light);
        await this.client.send("Page.addScriptToEvaluateOnNewDocument", { source: Page.caretStyleSource });
        await this.client.send("Fetch.enable", {
            patterns: [{ urlPattern: "https://*" }, { urlPattern: `http://${OfflineFixtures.pages[0].host}/*` }],
        });
        this.attachListeners();
    }

    attachListeners() {
        this.client.on("Fetch.requestPaused", (params) => {
            void this.fulfillOfflineRequest(params);
        });
        this.client.on("Network.requestWillBeSent", (params) => {
            const url = params.request?.url ?? "";
            this.requestUrls.set(params.requestId, url);
            this.diagnostics.trackRequest(params.requestId, url, params.type ?? "");
        });
        this.client.on("Network.loadingFinished", (params) => {
            this.diagnostics.finishRequest(params.requestId);
            this.requestUrls.delete(params.requestId);
        });
        this.client.on("Network.loadingFailed", (params) => {
            const url = this.requestUrls.get(params.requestId) ?? "";
            this.requestUrls.delete(params.requestId);
            this.diagnostics.recordFailedRequest(params.requestId, url, params.errorText ?? "loadingFailed");
        });
        this.client.on("Network.responseReceived", (params) => {
            const status = params.response?.status ?? 200;
            if (status >= 400) {
                this.diagnostics.recordFailedRequest(params.requestId, params.response?.url ?? "", `HTTP ${status}`);
            }
        });
        this.client.on("Runtime.consoleAPICalled", (params) => {
            if (params.type !== "error" && params.type !== "warning") return;
            const text = (params.args ?? [])
                .map((arg) => arg.value ?? arg.description ?? "")
                .join(" ")
                .trim();
            if (params.type === "error") this.diagnostics.recordConsoleError(text || "console.error");
            if (params.type === "warning" && text.includes("https://svelte.dev/e/")) {
                this.diagnostics.recordRuntimeWarning(text, params.stackTrace?.callFrames);
            }
        });
        this.client.on("Runtime.exceptionThrown", (params) => {
            const details = params.exceptionDetails ?? {};
            const text = details.exception?.description ?? details.text ?? "Uncaught exception";
            this.diagnostics.recordException(text);
        });
        this.client.on("Log.entryAdded", (params) => {
            const entry = params.entry;
            if (!entry || entry.level !== "error") return;
            this.diagnostics.recordConsoleError(`${entry.source ?? "browser"}: ${entry.text ?? ""}`.trim());
        });
    }

    async fulfillOfflineRequest(params) {
        const reply = OfflineFixtures.responseFor(params.request?.url ?? "");
        const body = (Buffer.isBuffer(reply.body) ? reply.body : Buffer.from(reply.body, "utf8")).toString("base64");
        try {
            await this.client.send("Fetch.fulfillRequest", {
                requestId: params.requestId,
                responseCode: reply.status,
                responseHeaders: [
                    { name: "Content-Type", value: reply.contentType },
                    { name: "Cache-Control", value: "no-store" },
                    // Fixture sites let any origin read what they serve, so the development engine reads
                    // their icons as an engine reads a site's own.
                    { name: "Access-Control-Allow-Origin", value: "*" },
                ],
                body,
            });
        } catch {
            // Request may have been cancelled by a navigation or page close.
        } finally {
            if (params.networkId) this.diagnostics.finishRequest(params.networkId);
        }
    }

    async setColorScheme(scheme) {
        this.colorScheme = scheme;
        await this.client.send("Emulation.setEmulatedMedia", {
            features: [
                { name: "prefers-reduced-motion", value: "reduce" },
                { name: "prefers-color-scheme", value: scheme.value },
            ],
        });
    }

    /** Loads the interface and opts the harness into the session fixture on every boot. */
    async navigate(url) {
        const address = new URL(url);
        address.searchParams.set("sessionSnapshotFixture", "");
        await this.client.send("Page.navigate", { url: address.href });
        await this.waitForCondition(`document.readyState === "complete"`, 30_000, "page load");
        await this.evaluate(Page.caretStyleSource);
    }

    // #endregion

    // #region Actions - Evaluation

    async evaluate(expression) {
        const result = await this.client.send("Runtime.evaluate", {
            expression,
            awaitPromise: true,
            returnByValue: true,
        });
        if (result.exceptionDetails) {
            const detail =
                result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "eval error";
            throw new Error(`Page evaluation failed: ${detail}`);
        }
        return result.result?.value;
    }

    /** Runs a scene against the opt-in fixture and returns the scene's answer. */
    async callSnapshot(functionSource) {
        return this.evaluate(`(${functionSource})(globalThis.crestSessionSnapshotFixture)`);
    }

    async waitForSelector(selector, timeoutMs = 15_000) {
        await this.waitForCondition(
            `Boolean(document.querySelector(${JSON.stringify(selector)}))`,
            timeoutMs,
            `selector ${selector}`,
        );
    }

    async waitForCondition(expression, timeoutMs = 15_000, description = "condition") {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const matched = await this.evaluate(`Boolean(${expression})`);
            if (matched) return;
            await delay(50);
        }
        throw new Error(`Timed out waiting for ${description}`);
    }

    async waitUntilIdle(timeoutMs = 15_000) {
        const deadline = Date.now() + timeoutMs;
        await this.evaluate(`document.fonts.ready.then(() => true)`);
        let lastState = null;
        while (Date.now() < deadline) {
            if (this.diagnostics.pendingCount > 0) {
                lastState = { pending: [...this.diagnostics.inFlight].map((id) => this.requestUrls.get(id) ?? id) };
                await delay(40);
                continue;
            }
            const state = await this.evaluate(`(async () => {
                const running = [];
                for (const animation of document.getAnimations({ subtree: true })) {
                    if (animation.playState !== "running") continue;
                    const timing = animation.effect?.getComputedTiming();
                    if (timing && timing.iterations === Infinity) {
                        animation.pause();
                        animation.currentTime = 0;
                        continue;
                    }
                    running.push(animation.animationName || animation.id || "animation");
                }
                if (running.length > 0) return { settled: false, running };
                const snap1 = document.documentElement.outerHTML;
                await new Promise((resolve) => requestAnimationFrame(() => resolve()));
                const snap2 = document.documentElement.outerHTML;
                await new Promise((resolve) => requestAnimationFrame(() => resolve()));
                const snap3 = document.documentElement.outerHTML;
                return { settled: snap1 === snap2 && snap2 === snap3, domChanged: !(snap1 === snap2 && snap2 === snap3) };
            })()`);
            lastState = state;
            if (state.settled && this.diagnostics.pendingCount === 0) return;
            await delay(50);
        }
        throw new Error(`Timed out waiting for page to become idle: ${JSON.stringify(lastState)}`);
    }

    // #endregion

    // #region Actions - Input

    async centerOf(locatorExpression, label) {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
            const box = await this.evaluate(`(() => {
                const el = ${locatorExpression};
                if (!el) return null;
                el.scrollIntoView({ block: "nearest", inline: "nearest" });
                const rect = el.getBoundingClientRect();
                if (rect.width <= 0 || rect.height <= 0) return null;
                return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
            })()`);
            if (box) return box;
            await delay(50);
        }
        throw new Error(`Could not locate visible element: ${label}`);
    }

    async clickPoint(x, y, button = "left", modifiers = 0, waitsForSheet = true) {
        if (waitsForSheet && button === "left" && await this.evaluate(
            `Boolean(document.elementFromPoint(${x}, ${y})?.closest(".sheet-backdrop .sheet button"))`,
        )) await delay(500);
        const buttons = button === "right" ? 2 : 1;
        await this.client.send("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x,
            y,
            button: "none",
            buttons: 0,
            modifiers,
        });
        await this.client.send("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x,
            y,
            button,
            buttons,
            clickCount: 1,
            modifiers,
        });
        await this.client.send("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x,
            y,
            button,
            buttons: 0,
            clickCount: 1,
            modifiers,
        });
    }

    async clickElement(locatorExpression, label) {
        const point = await this.centerOf(locatorExpression, label);
        await this.clickPoint(point.x, point.y, "left");
    }

    async rightClickElement(locatorExpression, label) {
        const point = await this.centerOf(locatorExpression, label);
        await this.clickPoint(point.x, point.y, "right");
    }

    /** Rests the pointer on the middle of the element, pressing nothing, as a person pointing at it does. */
    async pointAt(locatorExpression, label) {
        const point = await this.centerOf(locatorExpression, label);
        await this.client.send("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: point.x,
            y: point.y,
            button: "none",
            buttons: 0,
        });
    }

    /**
     * Clicks the element while Shift is held, as a click that selects the sidebar's rows from the one
     * selected to it. Ctrl would do on Windows, but a Ctrl click on the Mac is a right click.
     */
    async shiftClickElement(locatorExpression, label) {
        const point = await this.centerOf(locatorExpression, label);
        await this.clickPoint(point.x, point.y, "left", 8);
    }

    async clickSelector(selector) {
        await this.clickElement(`document.querySelector(${JSON.stringify(selector)})`, selector);
    }

    async waitForMenu(count = 1, timeoutMs = 5000) {
        await this.waitForCondition(
            `(() => {
                const menus = document.querySelectorAll('[role="menu"]');
                if (menus.length < ${count}) return false;
                const menu = menus[${count - 1}];
                if (!menu.style.left) return false;
                return menu.getAnimations({ subtree: true }).every((a) => a.playState !== "running");
            })()`,
            timeoutMs,
            `menu level ${count}`,
        );
    }

    async clickMenuItem(title) {
        const locator = `[...document.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"]')].find((el) => {
            const label = el.querySelector(".context-menu-title")?.textContent?.trim() ?? el.textContent?.trim();
            return label === ${JSON.stringify(title)};
        })`;
        await this.clickElement(locator, `menu item "${title}"`);
    }

    async type(text) {
        await this.client.send("Input.insertText", { text });
        await this.settlePalette();
    }

    /**
     * After typing in a palette field, waits briefly for its rows to be the typed text's own.
     * A row of an earlier answer is inert, and a Return pressed while the answer is on its way
     * is kept for 300 ms only, so a step that follows typing at once fails on a busy machine.
     * A field whose answer a scene holds on purpose, or that has no rows, passes after the wait.
     */
    async settlePalette() {
        const field = `document.activeElement?.matches?.('input[role="combobox"]')`;
        if (!(await this.evaluate(`Boolean(${field})`))) return;
        await this.waitForCondition(
            `!${field} || document.activeElement.hasAttribute("aria-activedescendant")`,
            1500,
            "the palette's current rows",
        ).catch(() => {});
    }

    async press(keySpec, text, waitsForSheet = true) {
        if (waitsForSheet && (keySpec === KeySpec.enter || keySpec === KeySpec.escape) &&
            await this.evaluate(`Boolean(document.activeElement?.closest(".sheet-backdrop .sheet"))`))
            await delay(500);
        await this.client.send("Input.dispatchKeyEvent", {
            type: text === undefined ? "rawKeyDown" : "keyDown",
            text,
            key: keySpec.key,
            code: keySpec.code,
            windowsVirtualKeyCode: keySpec.virtualKeyCode,
            nativeVirtualKeyCode: keySpec.virtualKeyCode,
            modifiers: keySpec.modifiers,
        });
        await this.client.send("Input.dispatchKeyEvent", {
            type: "keyUp",
            key: keySpec.key,
            code: keySpec.code,
            windowsVirtualKeyCode: keySpec.virtualKeyCode,
            nativeVirtualKeyCode: keySpec.virtualKeyCode,
            modifiers: keySpec.modifiers,
        });
    }

    /** Keeps the captured interface visible if the browser activates another tab. */
    async bringToFront() {
        await this.client.send("Page.bringToFront");
    }

    async focusWindow() {
        await this.evaluate(`(() => {
            if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
            window.focus();
        })()`);
    }

    async boundsOf(locatorExpression, label, timeoutMs = 10_000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const box = await this.evaluate(`(() => {
                const el = ${locatorExpression};
                if (!el) return null;
                el.scrollIntoView({ block: "nearest", inline: "nearest" });
                const rect = el.getBoundingClientRect();
                if (rect.width <= 0 || rect.height <= 0) return null;
                return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
            })()`);
            if (box) return box;
            await delay(50);
        }
        throw new Error(`Could not locate visible element bounds: ${label}`);
    }

    async dragPoints(fromX, fromY, toX, toY, steps = 12) {
        await this.client.send("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: fromX,
            y: fromY,
            button: "none",
            buttons: 0,
        });
        await this.client.send("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: fromX,
            y: fromY,
            button: "left",
            buttons: 1,
            clickCount: 1,
        });
        for (let step = 1; step <= steps; step++) {
            const fraction = step / steps;
            await this.client.send("Input.dispatchMouseEvent", {
                type: "mouseMoved",
                x: fromX + (toX - fromX) * fraction,
                y: fromY + (toY - fromY) * fraction,
                button: "left",
                buttons: 1,
            });
            await delay(10);
        }
        await this.client.send("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: toX,
            y: toY,
            button: "left",
            buttons: 0,
            clickCount: 1,
        });
    }

    /**
     * Presses at the first point and moves to the second in `steps`, keeping the button down, as a
     * person still holding a slider's thumb does; `releasePoint` lets go.
     */
    async holdDragPoints(fromX, fromY, toX, toY, steps = 12) {
        await this.client.send("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: fromX,
            y: fromY,
            button: "none",
            buttons: 0,
        });
        await this.client.send("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: fromX,
            y: fromY,
            button: "left",
            buttons: 1,
            clickCount: 1,
        });
        for (let step = 1; step <= steps; step++) {
            const fraction = step / steps;
            await this.client.send("Input.dispatchMouseEvent", {
                type: "mouseMoved",
                x: fromX + (toX - fromX) * fraction,
                y: fromY + (toY - fromY) * fraction,
                button: "left",
                buttons: 1,
            });
            await delay(10);
        }
    }

    /** Lets go of the button a held drag pressed, where the pointer rests. */
    async releasePoint(x, y) {
        await this.client.send("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x,
            y,
            button: "left",
            buttons: 0,
            clickCount: 1,
        });
    }

    async clickElementFraction(locatorExpression, xFraction, yFraction, label, timeoutMs = 10_000) {
        const box = await this.boundsOf(locatorExpression, label, timeoutMs);
        const x = Math.round(box.left + box.width * xFraction);
        const y = Math.round(box.top + box.height * yFraction);
        await this.clickPoint(x, y, "left");
    }

    async pressSpaceKey() {
        await this.client.send("Input.dispatchKeyEvent", {
            type: "keyDown",
            key: " ",
            code: "Space",
            text: " ",
            unmodifiedText: " ",
            windowsVirtualKeyCode: 0x20,
            nativeVirtualKeyCode: 0x20,
        });
        await this.client.send("Input.dispatchKeyEvent", {
            type: "keyUp",
            key: " ",
            code: "Space",
            windowsVirtualKeyCode: 0x20,
            nativeVirtualKeyCode: 0x20,
        });
    }

    // #endregion

    // #region Actions - Capture

    async screenshot() {
        const { data } = await this.client.send("Page.captureScreenshot", { format: "png" });
        return Buffer.from(data, "base64");
    }

    /** Gives the settled palette a fresh paint instead of reusing the previous scene's raster tiles. */
    async repaintPalette() {
        await this.evaluate(`(async () => {
            const nextFrame = () => new Promise((done) => requestAnimationFrame(done));
            const root = document.documentElement;
            const previous = root.getAttribute("style");
            root.style.transform = "translateZ(0px)";
            await nextFrame();
            await nextFrame();
            if (previous === null) root.removeAttribute("style");
            else root.setAttribute("style", previous);
            await nextFrame();
            await nextFrame();
        })()`);
        await this.waitUntilIdle();
    }

    async serializedDom() {
        const raw = await this.evaluate("document.documentElement.outerHTML");
        return this.normalizer.normalize(raw);
    }

    // #endregion
}

/** One named snapshot scene: its colour scheme and the steps that arrange the interface into it. */
class Scene {
    // #region Variables

    name;
    colorScheme;
    arrange;
    restore;

    // #endregion

    // #region Constructors

    constructor(name, colorScheme, arrange, restore = async () => {}) {
        this.name = name;
        this.colorScheme = colorScheme;
        this.arrange = arrange;
        this.restore = restore;
    }

    // #endregion

    // #region Actions - Capture

    /** Gives the scene an opportunity to wait for a surface-specific visual state. */
    async settleForCapture(_page) {}

    // #endregion
}

/** Starts from its own session and can run without the preceding scenes. */
class IsolatedScene extends Scene {}

/** A palette editing scene, whose overlay and shell share raster tiles with the preceding scene. */
class PaletteScene extends Scene {
    // #region Actions - Capture

    async settleForCapture(page) {
        await page.repaintPalette();
    }

    // #endregion
}

/**
 * The fixed, ordered catalog of desktop interface scenes.
 * Scenes build sequentially from a fresh session; `--only` filters which scenes are written
 * while still running earlier state transitions so every scene reaches the same state.
 */
class SceneCatalog {
    // #region Static Variables

    // Settings pages offered by SettingsView in development mode (catalog.ts + the Practice Space row).
    static settingsPages = [
        { scene: "settings-general", navTitle: "General" },
        { scene: "settings-tabs", navTitle: "Tabs" },
        { scene: "settings-search", navTitle: "Search" },
        { scene: "settings-appearance", navTitle: "Appearance" },
        { scene: "settings-links", navTitle: "Links" },
        { scene: "settings-shortcuts", navTitle: "Shortcuts" },
        { scene: "settings-privacy", navTitle: "Privacy" },
        { scene: "settings-ad-blocking", navTitle: "Ad Blocking" },
        { scene: "settings-space", navTitle: "Practice" },
        { scene: "settings-advanced", navTitle: "Advanced" },
        { scene: "settings-about", navTitle: "About" },
    ];

    // #endregion

    // #region Variables

    scenes;

    // #endregion

    // #region Constructors

    constructor() {
        this.scenes = this.buildScenes();
    }

    // #endregion

    // #region Actions - Catalog

    buildScenes() {
        const list = [
            ...this.sidebarFactScenes(),
            new Scene("browser-initial", ColorScheme.light, async (page) => {
                await this.restartInterface(page, []);
                await page.waitForSelector('button[aria-label="Space Actions"]');
            }),

            new Scene("browser-tabs", ColorScheme.light, async (page) => {
                await this.clearPracticeTabs(page);
                for (const fixture of OfflineFixtures.pages) {
                    await this.openFixtureTab(page, fixture.url, fixture.host);
                }
                await this.pinTab(page, OfflineFixtures.pages[0].host);
                await this.selectSidebarTab(page, OfflineFixtures.pages[2].host);
            }),

            new Scene("sidebar-folder-expanded", ColorScheme.light, async (page) => {
                await this.rightClickSidebarTab(page, OfflineFixtures.pages[1].host);
                await page.waitForMenu(1);
                await page.clickMenuItem("Add to Current Tabs Folder");
                await page.waitForMenu(2);
                await page.clickMenuItem("New Folder");
                await page.waitForCondition(
                    `[...document.querySelectorAll('[data-folder]')].some((el) => el.dataset.collapsed === "false")`,
                    5000,
                    "expanded folder",
                );
            }),

            new Scene("tab-context-menu", ColorScheme.light, async (page) => {
                await this.rightClickSidebarTab(page, OfflineFixtures.pages[2].host);
                await page.waitForMenu(1);
            }),

            new Scene("space-actions-menu", ColorScheme.light, async (page) => {
                await page.press(KeySpec.escape);
                await page.waitForCondition(`!document.querySelector('[role="menu"]')`, 5000, "menu dismissal");
                await page.clickSelector('button[aria-label="Space Actions"]');
                await page.waitForMenu(1);
            }),

            new Scene("command-palette-empty", ColorScheme.light, async (page) => {
                await page.press(KeySpec.escape);
                await page.waitForCondition(`!document.querySelector('[role="menu"]')`, 5000, "menu dismissal");
                await page.focusWindow();
                await page.press(KeySpec.ctrlT);
                await page.waitForSelector('[role="dialog"][aria-label="Command Palette"]');
            }),

            new Scene("command-palette-query", ColorScheme.light, async (page) => {
                await page.clickSelector('[role="dialog"][aria-label="Command Palette"] input[role="combobox"]');
                await page.type("crest");
                await page.waitForCondition(
                    `document.querySelectorAll('[role="dialog"][aria-label="Command Palette"] [role="option"]').length > 0`,
                    5000,
                    "command palette results",
                );
            }),
        ];

        for (let index = 0; index < SceneCatalog.settingsPages.length; index++) {
            const entry = SceneCatalog.settingsPages[index];
            list.push(
                new Scene(entry.scene, ColorScheme.light, async (page) => {
                    if (index === 0) {
                        await page.press(KeySpec.escape);
                        await page.waitForCondition(
                            `!document.querySelector('[role="dialog"][aria-label="Command Palette"]')`,
                            5000,
                            "palette dismissal",
                        );
                        await page.focusWindow();
                        await page.press(KeySpec.ctrlComma);
                        await page.waitForSelector('[data-testid="settings"]');
                    }
                    await this.selectSettingsNav(page, entry.navTitle);
                }),
            );
        }

        // Scenes of General and Tabs as the core describes them, from the About page the scenes above
        // left: a menu open on each, rows changed, the sidebar's search, the palette's Settings pages,
        // another Default Space, and a change that stays while the person leaves Settings and comes
        // back. They put back what they changed, but for the last switch, which no scene after them
        // reads, and the Space they made, which stays with no tab open.
        {
            const live = '.space-content-page.live [data-testid="settings"]';
            const shown = `document.querySelector(${JSON.stringify(live)})`;
            const row = (title) =>
                `[...document.querySelectorAll(${JSON.stringify(`${live} .settings-row`)})].find((candidate) => candidate.querySelector(".settings-row-title")?.textContent?.trim() === ${JSON.stringify(title)})`;
            const navRow = (title) =>
                `[...document.querySelectorAll(${JSON.stringify(`${live} aside[aria-label="Settings"] nav button`)})].find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(title)})`;
            const palette = '[role="dialog"][aria-label="Command Palette"]';
            const searchField = `${live} input[aria-label="Search settings"]`;
            const settingsPage = {
                async show(page, title) {
                    await page.clickElement(navRow(title), `settings nav "${title}"`);
                    await page.waitForCondition(
                        `(${navRow(title)})?.getAttribute("aria-current") === "true"`,
                        5000,
                        `settings page "${title}" selected`,
                    );
                    await page.waitUntilIdle();
                },
                async openMenu(page, title) {
                    await page.clickElement(`(${row(title)})?.querySelector(".settings-select-trigger")`, `menu "${title}"`);
                    await page.waitForMenu(1);
                },
                async closeMenu(page) {
                    await page.press(KeySpec.escape);
                    await page.waitForCondition(
                        `!document.querySelector('.context-menu-layer [role="menu"]')`,
                        5000,
                        "menu closed",
                    );
                },
                /**
                 * Chooses the option of the row's menu it doesn't show now, and answers its title. The
                 * row shows it once the core takes it; one the core refuses goes back.
                 */
                async chooseOther(page, title) {
                    await settingsPage.openMenu(page, title);
                    const option = `[...document.querySelectorAll('.context-menu-layer [role="menuitemradio"]')].find((candidate) => candidate.getAttribute("aria-checked") !== "true")`;
                    const chosen = await page.evaluate(`(${option})?.textContent?.trim() ?? null`);
                    if (!chosen) throw new Error(`No other option in menu "${title}"`);
                    await page.clickElement(option, `option "${chosen}"`);
                    await page.waitForCondition(
                        `!document.querySelector('.context-menu-layer [role="menu"]')`,
                        5000,
                        "menu closed",
                    );
                    await page.waitUntilIdle();
                    return chosen;
                },
                async shown(page, title) {
                    return page.evaluate(
                        `(${row(title)})?.querySelector(".settings-select-title")?.textContent?.trim() ?? null`,
                    );
                },
                async shows(page, title, option) {
                    await page.waitForCondition(
                        `(${row(title)})?.querySelector(".settings-select-title")?.textContent?.trim() === ${JSON.stringify(option)}`,
                        5000,
                        `"${title}" shows "${option}"`,
                    );
                },
                async toggle(page, title) {
                    const control = `(${row(title)})?.querySelector('button[role="switch"]')`;
                    const was = await page.evaluate(`${control}?.getAttribute("aria-checked")`);
                    await page.clickElement(control, `switch "${title}"`);
                    await page.waitForCondition(
                        `${control}?.getAttribute("aria-checked") !== ${JSON.stringify(was)}`,
                        5000,
                        `switch "${title}" turned`,
                    );
                },
                async search(page, text) {
                    await page.evaluate(`(() => {
                        const field = document.querySelector(${JSON.stringify(searchField)});
                        field.focus();
                        field.select();
                    })()`);
                    await page.type(text);
                    await page.waitForCondition(
                        `document.querySelector(${JSON.stringify(searchField)})?.value === ${JSON.stringify(text)}`,
                        5000,
                        `settings search "${text}"`,
                    );
                },
            };

            list.push(
                new Scene("settings-general-startup-menu", ColorScheme.light, async (page) => {
                    await settingsPage.show(page, "General");
                    await settingsPage.openMenu(page, "When Crest opens");
                }),

                new Scene("settings-tabs-saved-close-menu", ColorScheme.light, async (page) => {
                    await settingsPage.closeMenu(page);
                    await settingsPage.show(page, "Tabs");
                    await settingsPage.openMenu(page, "Saved tabs after closing");
                }),

                new Scene("settings-tabs-changed", ColorScheme.light, async (page) => {
                    await settingsPage.closeMenu(page);
                    await settingsPage.toggle(page, "Follow tabs moved to another Space");
                    // The development workspace keeps the app's preferences, so the choice holds.
                    const chosen = await settingsPage.chooseOther(page, "Open new tabs at");
                    await settingsPage.shows(page, "Open new tabs at", chosen);
                }),

                new Scene("settings-search-terms", ColorScheme.light, async (page) => {
                    // New tabs open where they did again, as the scenes after this one expect.
                    const restored = await settingsPage.chooseOther(page, "Open new tabs at");
                    await settingsPage.shows(page, "Open new tabs at", restored);
                    await settingsPage.search(page, "localhost");
                    await page.waitForCondition(
                        `document.querySelectorAll(${JSON.stringify(`${live} aside[aria-label="Settings"] nav button.settings-nav-row`)}).length === 1`,
                        5000,
                        "one destination found",
                    );
                }),

                new Scene("settings-search-none", ColorScheme.light, async (page) => {
                    await settingsPage.search(page, "qqzzxx");
                    await page.waitForCondition(
                        `document.querySelectorAll(${JSON.stringify(`${live} aside[aria-label="Settings"] nav button.settings-nav-row`)}).length === 0`,
                        5000,
                        "no destination found",
                    );
                }),

                new Scene("palette-settings-page", ColorScheme.light, async (page) => {
                    await page.clickSelector(`${live} .settings-search button[aria-label="Clear"]`);
                    await page.waitForCondition(
                        `document.querySelector(${JSON.stringify(searchField)})?.value === ""`,
                        5000,
                        "settings search cleared",
                    );
                    await page.focusWindow();
                    await page.press(KeySpec.ctrlT);
                    await page.waitForSelector(`${palette} input[role="combobox"]`);
                    await page.clickSelector(`${palette} input[role="combobox"]`);
                    await page.type("Shortcuts");
                    await page.waitForCondition(
                        `[...document.querySelectorAll('${palette} [role="option"]')].some((option) => option.textContent?.includes("Shortcuts Settings"))`,
                        5000,
                        "Shortcuts settings page in the palette",
                    );
                }),

                new Scene("settings-general-default-space", ColorScheme.light, async (page) => {
                    await this.dismissPalette(page);
                    await page.clickSelector(`${live} button[aria-label="Add Space"]`);
                    await page.waitForCondition(
                        `document.querySelectorAll(".space-page").length === 2 && Boolean(document.querySelector(${JSON.stringify(`${live} .settings-page-header.space`)}))`,
                        10_000,
                        "second Space made",
                    );
                    await page.waitUntilIdle();
                    await settingsPage.show(page, "General");
                    const chosen = await settingsPage.chooseOther(page, "Default Space");
                    await settingsPage.shows(page, "Default Space", chosen);
                }),

                new Scene("settings-tabs-change-everywhere", ColorScheme.light, async (page) => {
                    // Back to the first Space as the default, and to the first Space, with the second
                    // Space's Settings tab closed: the development bridge never finishes deleting a
                    // Space, and a Space beside the shown one keeps its page drawn in the content strip.
                    const chosen = await settingsPage.chooseOther(page, "Default Space");
                    await settingsPage.shows(page, "Default Space", chosen);
                    await this.rightClickSidebarTab(page, "Settings");
                    await page.waitForMenu(1);
                    await page.clickMenuItem("Close Tab");
                    await page.waitForCondition(`!${shown}`, 5000, "second Space's Settings closed");
                    await page.waitUntilIdle();
                    await page.focusWindow();
                    await page.press(KeySpec.altOne);
                    await page.waitForCondition(`Boolean(${shown})`, 5000, "first Space's Settings shown");
                    await page.waitUntilIdle();
                    // The switch the scenes before turned off, back on and off again, kept while Settings
                    // is left. The development bridge's practice workspace keeps no app preferences, so
                    // the core refuses those rows' changes there, the new-tab position's among them; a
                    // link preference is the device's own.
                    await settingsPage.toggle(page, "Follow tabs moved to another Space");
                    await settingsPage.toggle(page, "Follow tabs moved to another Space");
                    await this.closeSettingsToTab(page, OfflineFixtures.pages[2].host);
                    await page.waitUntilIdle();
                    await page.focusWindow();
                    await page.press(KeySpec.ctrlComma);
                    await page.waitForCondition(
                        `(${row("Follow tabs moved to another Space")})?.querySelector('button[role="switch"]')?.getAttribute("aria-checked") === "false"`,
                        5000,
                        "the switch still off after coming back",
                    );
                }),
            );

            // Scenes of Links: the page, its Peek key menu open, a link switch turned off, the sample Peek,
            // and both Peek sliders dragged by the pointer with their readouts following, then put back.
            // They leave Settings as they found it, on Links with nothing changed.
            const slider = (title) => `(${row(title)})?.querySelector('input[type="range"]')`;
            const readout = (title) => `(${row(title)})?.querySelector(".forge-readout")?.textContent?.trim() ?? null`;
            const peek = '[role="dialog"].peek-stack';
            const links = {
                /**
                 * Opens the row's menu where it is the core-described page's own; the hand-drawn page's
                 * native menu opens outside the page, where no capture sees it, so that page is left as it is.
                 */
                async openMenu(page, title) {
                    const listbox = await page.evaluate(`Boolean((${row(title)})?.querySelector(".settings-select-trigger"))`);
                    if (listbox) return settingsPage.openMenu(page, title);
                    await page.waitUntilIdle();
                },
                async closeMenu(page) {
                    const open = await page.evaluate(`Boolean(document.querySelector('[role="menu"]'))`);
                    if (!open) return;
                    await settingsPage.closeMenu(page);
                    await page.waitUntilIdle();
                },
                /** Drags the slider's thumb from where it rests to `fraction` of its track, as a pointer does. */
                async drag(page, title, fraction) {
                    const before = await page.evaluate(readout(title));
                    const box = await page.boundsOf(slider(title), `slider "${title}"`);
                    const at = await page.evaluate(`(() => {
                        const input = ${slider(title)};
                        return (input.valueAsNumber - Number(input.min)) / (Number(input.max) - Number(input.min));
                    })()`);
                    const inset = 8;
                    const x = (share) => Math.round(box.left + inset + (box.width - 2 * inset) * share);
                    const y = Math.round(box.top + box.height / 2);
                    await page.dragPoints(x(at), y, x(fraction), y, 16);
                    await page.waitForCondition(
                        `(${readout(title)}) !== ${JSON.stringify(before)}`,
                        5000,
                        `slider "${title}" readout follows the drag`,
                    );
                    await page.waitUntilIdle();
                },
                /** Presses the row's reset; it goes, or stays in its place hidden, once the row is back at its standard. */
                async reset(page, title) {
                    const reset = `(${row(title)})?.querySelector(".settings-row-reset")`;
                    await page.clickElement(reset, `reset "${title}"`);
                    await page.waitForCondition(
                        `(() => { const reset = ${reset}; return !reset || reset.inert; })()`,
                        5000,
                        `"${title}" back at its standard`,
                    );
                },
            };

            list.push(
                new Scene("settings-links-page", ColorScheme.light, async (page) => {
                    await settingsPage.show(page, "Links");
                }),

                new Scene("settings-links-peek-key-menu", ColorScheme.light, async (page) => {
                    await links.openMenu(page, "Open Peek with");
                }),

                new Scene("settings-links-switch-off", ColorScheme.light, async (page) => {
                    await links.closeMenu(page);
                    await settingsPage.toggle(page, "Open cross-site links from pinned and saved tabs in Peek");
                    await page.waitUntilIdle();
                }),

                new Scene("settings-links-test-peek", ColorScheme.light, async (page) => {
                    await settingsPage.toggle(page, "Open cross-site links from pinned and saved tabs in Peek");
                    await page.waitUntilIdle();
                    const test = `[...document.querySelectorAll(${JSON.stringify(`${live} button`)})].find((candidate) => candidate.textContent?.trim() === "Test Peek")`;
                    await page.clickElement(test, 'button "Test Peek"');
                    await page.waitForSelector(peek);
                    await page.waitUntilIdle();
                }),

                new Scene("settings-links-peek-size-dragged", ColorScheme.light, async (page) => {
                    await page.clickSelector(`${peek} button[aria-label="Close Peek"]`);
                    await page.waitForCondition(`!document.querySelector(${JSON.stringify(peek)})`, 5000, "Peek closed");
                    await page.waitUntilIdle();
                    await links.drag(page, "Peek size", 0.35);
                }),

                new Scene("settings-links-peek-time-dragged", ColorScheme.light, async (page) => {
                    await links.drag(page, "Peek animation time", 0.7);
                }),

                new Scene("settings-links-sliders-reset", ColorScheme.light, async (page) => {
                    await links.reset(page, "Peek size");
                    await links.reset(page, "Peek animation time");
                    await page.waitUntilIdle();
                }),
            );
        }

        list.push(...this.searchSettingsScenes());
        list.push(...this.adBlockingAndShortcutsScenes());
        list.push(...this.appearanceSettingsScenes());

        list.push(
            new Scene("find-bar", ColorScheme.light, async (page) => {
                await this.selectSidebarTab(page, OfflineFixtures.pages[2].host);
                await page.waitForCondition(
                    `!document.querySelector('[data-testid="settings"]')`,
                    5000,
                    "settings hidden",
                );
                await page.focusWindow();
                // The core presents Find only for a page whose engine finds; the development
                // engine cannot search a frame, so the scene waits for the press to settle either way.
                await page.press(KeySpec.ctrlF);
                await page.waitUntilIdle();
            }),

            new Scene("utility-history", ColorScheme.light, async (page) => {
                await this.dismissFindBar(page);
                await page.clickSelector('button[title="Archive, History, and Downloads"]');
                await page.waitForSelector('button[aria-label="History"][aria-pressed]');
                await page.clickSelector('button[aria-label="History"][aria-pressed]');
                await page.waitForCondition(
                    `document.querySelectorAll('section[aria-label="History"] .utility-row').length >= 3`,
                    5000,
                    "populated history list",
                );
            }),

            new Scene("utility-history-search", ColorScheme.light, async (page) => {
                await page.clickSelector('section[aria-label="History"] .utility-search-input');
                await page.type("beta");
                await page.waitForCondition(
                    `document.querySelectorAll('section[aria-label="History"] .utility-row').length === 1`,
                    5000,
                    "filtered history search result",
                );
            }),

            new Scene("utility-history-filter-menu", ColorScheme.light, async (page) => {
                await page.clickSelector('section[aria-label="History"] .utility-search-clear');
                await page.waitForCondition(
                    `document.querySelectorAll('section[aria-label="History"] .utility-row').length >= 3`,
                    5000,
                    "restored history list",
                );
                await page.waitUntilIdle();
                await page.clickSelector('section[aria-label="History"] button[aria-label="Filter History"]');
                await page.waitForMenu(1);
            }),

            new Scene("utility-history-filtered", ColorScheme.light, async (page) => {
                await page.clickMenuItem("Today");
                await page.waitForCondition(`!document.querySelector('[role="menu"]')`, 5000, "filter menu close");
                await page.waitForCondition(
                    `document.querySelector('section[aria-label="History"] button[aria-label="Filter History"]')?.getAttribute("aria-description") === "Today"` +
                        ` && document.querySelectorAll('section[aria-label="History"] .utility-row').length >= 3`,
                    5000,
                    "history filtered to Today",
                );
                await page.focusWindow();
            }),

            new Scene("utility-archive", ColorScheme.light, async (page) => {
                await page.clickSelector('button[aria-label="Archive"][aria-pressed]');
                await page.waitForCondition(
                    `document.querySelectorAll('section[aria-label="Archive"] .utility-row').length >= 1`,
                    5000,
                    "populated archive list",
                );
            }),

            new Scene("utility-archive-filtered", ColorScheme.light, async (page) => {
                await page.clickSelector('section[aria-label="Archive"] button[aria-label="Filter Archive"]');
                await page.waitForMenu(1);
                await page.clickMenuItem("Automatically Cleaned");
                await page.waitForCondition(
                    `!document.querySelector('[role="menu"]')`,
                    5000,
                    "archive filter menu close",
                );
                await page.waitForCondition(
                    `Boolean(document.querySelector('section[aria-label="Archive"] .utility-empty'))`,
                    5000,
                    "archive filtered empty state",
                );
            }),

            new Scene("utility-downloads", ColorScheme.light, async (page) => {
                await page.clickSelector('button[aria-label="Downloads"][aria-pressed]');
                await page.waitForSelector('section[aria-label="Downloads"]');
            }),

            new Scene("dark-browser-tabs", ColorScheme.dark, async (page) => {
                await page.clickSelector('button[title="Archive, History, and Downloads"]');
                await page.waitForCondition(
                    `!document.querySelector('section[aria-label="Downloads"]')`,
                    5000,
                    "utility close",
                );
                await page.waitUntilIdle();
                await this.removeFolderAndSettingsTab(page);
                await page.setColorScheme(ColorScheme.dark);
                await page.waitForCondition(
                    `document.documentElement.dataset.appearance === "dark"`,
                    5000,
                    "dark colour scheme",
                );
            }),

            new Scene("dark-settings-general", ColorScheme.dark, async (page) => {
                await page.focusWindow();
                await page.press(KeySpec.ctrlComma);
                await page.waitForSelector('[data-testid="settings"]');
                await this.selectSettingsNav(page, "General");
            }),
        );

        list.push(...this.commandScenes());
        list.push(...this.menuScenes());
        list.push(...this.appearanceScenes());
        list.push(...this.colourScenes());
        list.push(...this.windowMenuScenes());
        list.push(...this.spaceQuestionScenes());
        list.push(...this.bridgeFidelityScenes());
        list.push(...this.wholeSurfaceScenes());
        list.push(...this.searchSettingsWaitingScenes());
        list.push(...this.setupWaitingScenes());
        list.push(...this.aboutAndAdvancedScenes());
        list.push(...this.spaceEditingScenes());
        list.push(...this.spacePaintScenes());
        list.push(...this.paletteEditingScenes());
        list.push(...this.promptScenes());
        list.push(...this.siteControlsAndNoticeScenes());
        list.push(...this.privateExtensionScenes());
        list.push(...this.crestGeometryScenes());
        list.push(...this.siteControlsDocumentScenes());
        list.push(...this.siteControlsPreparationScenes());
        list.push(...this.siteControlsListingScenes());
        list.push(...this.siteControlsBoundaryScenes());
        list.push(...this.peekSwitcherAndPreviewScenes());
        list.push(...this.spacePrivacySettingsScenes());
        list.push(...this.spaceVerificationScenes());
        list.push(...this.shellReadingScenes());
        list.push(...this.spacePagerScenes());
        list.push(...this.guideScenes());
        list.push(...this.updateFeedScenes());
        list.push(...this.extensionSettingsScenes());
        list.push(...this.promptOwnershipAndFrameScenes());
        list.push(...this.cardsSidebarMotionScenes());
        list.push(...this.settingsEditorControlScenes());
        list.push(...this.bootSettingsAndNoticeScenes());
        list.push(...this.browserWindowScenes());
        list.push(...this.pageLifecycleScenes());
        list.push(...this.rightSiteControlScenes());
        list.push(this.paletteBlurScene());
        list.push(...this.sidebarLiftEndingScenes());
        return list;
    }

    /** Exercises the settings page under a native sequence of engine reports. */
    pageLifecycleScenes() {
        const fixture = "globalThis.crestPageLifecycleSnapshotFixture";
        const live = '.space-content-page.live [data-testid="settings"]';
        const embedded = `${live} .settings-engine-page`;
        const start = async (page) => {
            await this.restartInterface(page, ["pageLifecycleSnapshotFixture", "windowSnapshotShell"]);
            await page.evaluate(`${fixture}.openSettings()`);
            await page.waitForSelector(live, 10_000);
            await this.selectLiveSettingsNav(page, live, "Advanced");
            await page.evaluate(`${fixture}.begin()`);
            const entry = `[...document.querySelectorAll('${live} button')].find(button =>
                button.textContent?.trim() === "Feature Flags")`;
            await page.clickElement(entry, "Feature Flags");
        };
        return [
            new IsolatedScene("settings-feature-flags-lifecycle", ColorScheme.light, async (page) => {
                await start(page);
                await delay(10_000);
                const result = await page.evaluate(`${fixture}.read()`);
                console.log(`Feature Flags during 10s: ${JSON.stringify(result)}`);
                if (result.intents > 6 || result.peak !== 1 || result.pages !== 1) {
                    throw new Error("Feature Flags sent repeated intents or did not keep a single page.");
                }
                await page.waitForSelector(embedded);
                if (await page.evaluate(`${fixture}.exportHasTransient()`)) {
                    throw new Error("Feature Flags leaked its transient page into the workspace export.");
                }
            }),
            new Scene("settings-feature-flags-released", ColorScheme.light, async (page) => {
                await page.evaluate(`${fixture}.begin(); ${fixture}.release()`);
                await page.waitForCondition(
                    `document.querySelector('${live}')?.textContent.includes("Feature Flags Unavailable")`,
                    5000, "Feature Flags unavailable after release",
                );
                await page.waitUntilIdle();
                const result = await page.evaluate(`${fixture}.read()`);
                if (result.intents !== 1 || result.pages !== 0) {
                    throw new Error(`Feature Flags reopened after release: ${JSON.stringify(result)}`);
                }
            }),
            new IsolatedScene("native-page-restore-and-download-acknowledgement", ColorScheme.light, async (page) => {
                await this.restartInterface(page, ["pageLifecycleSnapshotFixture", "peekSnapshotFixture", "windowSnapshotShell"]);
                await page.waitUntilIdle();
                const { url } = OfflineFixtures.pages[0];
                await page.evaluate(`${fixture}.begin()`);
                const tabId = await page.evaluate(`${fixture}.showUnloadedTab(${JSON.stringify(url)})`);
                await page.waitForCondition(
                    `window.crestSessionSnapshotFixture.pages().some((candidate) =>
                        candidate.tabId === ${JSON.stringify(tabId)} && candidate.live.url === ${JSON.stringify(url)} &&
                        !candidate.live.isLoading)`, 5000, "the unloaded tab restored",
                );
                await page.waitUntilIdle();
                const restored = await page.evaluate(`${fixture}.read()`);
                if (restored.byIntent.OpenPage !== 1 || restored.byIntent.Navigate !== 1) {
                    throw new Error(`Restoring one tab required ${JSON.stringify(restored.byIntent)}.`);
                }

                await page.clickSelector('button[title="Archive, History, and Downloads"]');
                await page.clickSelector('button[aria-label="Downloads"][aria-pressed]');
                await page.waitForSelector('section[aria-label="Downloads"]');
                await page.evaluate(`${fixture}.begin(); ${fixture}.startDownload(${JSON.stringify(tabId)})`);
                await page.waitForCondition(
                    `${fixture}.read().byIntent.AcknowledgeDownloads === 1`, 5000, "download acknowledged",
                );
                await page.evaluate(`${fixture}.progressDownload(2048)`);
                await page.waitUntilIdle();
                const transfer = await page.evaluate(`${fixture}.read()`);
                if (transfer.byIntent.AcknowledgeDownloads !== 1) {
                    throw new Error(`Download progress retriggered acknowledgement: ${JSON.stringify(transfer.byIntent)}.`);
                }

                await page.clickSelector('button[title="Archive, History, and Downloads"]');
                const next = OfflineFixtures.pages[1];
                await page.evaluate(`window.crestPeekSnapshotFixture.openLink(${JSON.stringify(tabId)}, ${JSON.stringify(next.url)})`);
                await page.waitForSelector(".peek-layer");
                await page.waitUntilIdle();
                await page.evaluate(`${fixture}.begin()`);
                await page.callSnapshot(`(snapshot) => snapshot.send({
                    $kind: "CloseTab", workspaceId: snapshot.workspaceId, windowId: snapshot.windowId,
                    spaceId: snapshot.window().shownSpaceId, tabId: ${JSON.stringify(tabId)}, returnTabId: null,
                })`);
                await page.waitForCondition(
                    `${fixture}.read().pages === 0 && !document.querySelector(".peek-layer")`, 5000, "orphan Peek released",
                );
                const closed = await page.evaluate(`${fixture}.read()`);
                if (closed.byIntent.ReleasePage !== 1) {
                    throw new Error(`Closing the Peek's source sent ${JSON.stringify(closed.byIntent)}.`);
                }
            }),
        ];
    }

    /** Shows Site Controls on the right in both appearances, with and without a waiting request. */
    rightSiteControlScenes() {
        const panel = ".site-control-panel";
        const trigger = ".site-control-trigger";
        const waiting = `${panel} .site-permission-request`;
        const { url, host } = OfflineFixtures.pages[0];
        const viewport = (page, height) => page.client.send("Emulation.setDeviceMetricsOverride", {
            width: 1440, height, deviceScaleFactor: 1, mobile: false,
        });
        return [900, 560].flatMap((height) => ColorScheme.all.flatMap((scheme) =>
            [false, true].map((request) => new IsolatedScene(
                `site-controls-right-${height}-${request ? "waiting" : "manual"}-${scheme.value}`,
                scheme,
                async (page) => {
                    await this.restartInterface(page, ["siteControlsSnapshotFixture", "promptSnapshotFixture"]);
                    await viewport(page, height);
                    await this.openFixtureTab(page, url, host);
                    await this.openAppearanceSettings(page);
                    await this.toggleSettingsSwitch(page, "Sidebar on right");
                    await page.waitForSelector(".browser-window.sidebar-right");
                    await this.closeSettingsToTab(page, host);
                    if (request) {
                        await page.callSnapshot(`(snapshot) => {
                            const page = snapshot.pages().find((candidate) => candidate.live.url === ${JSON.stringify(url)});
                            return globalThis.crestPromptSnapshotFixture.camera(page.id, ${JSON.stringify(host)}, ${JSON.stringify(host)});
                        }`);
                        await page.waitForSelector(waiting);
                    } else {
                        await page.clickSelector(trigger);
                    }
                    await this.waitForPromptSurface(page, panel);
                    const bounds = await page.evaluate(`(() => {
                        const element = document.querySelector("${panel}");
                        const rect = element.getBoundingClientRect();
                        const arrow = element.querySelector(".site-control-arrow").getBoundingClientRect();
                        const trigger = element.offsetParent.querySelector("${trigger}").getBoundingClientRect();
                        return {
                            left: rect.left, right: rect.right, bottom: rect.bottom,
                            width: document.documentElement.clientWidth,
                            arrowError: Math.abs(arrow.left + arrow.width / 2 - trigger.left - trigger.width / 2),
                        };
                    })()`);
                    if (bounds.left < 0 || bounds.right > bounds.width || bounds.bottom > height || bounds.arrowError > 1) {
                        throw new Error(`Site Controls missed its trigger or viewport: ${JSON.stringify(bounds)}`);
                    }
                },
                (page) => viewport(page, 900),
            )),
        ));
    }

    /** Focuses the native search field and closes the overlay to exercise blur during its outro. */
    paletteBlurScene() {
        const palette = '[role="dialog"][aria-label="Command Palette"]';
        return new IsolatedScene("palette-blur-on-close", ColorScheme.light, async (page) => {
            await this.restartInterface(page, []);
            await page.focusWindow();
            await page.press(KeySpec.ctrlT);
            await page.clickSelector(`${palette} input[role="combobox"]`);
            await page.type("history");
            await page.press(KeySpec.escape);
            await page.waitForCondition(
                `!document.querySelector(${JSON.stringify(palette)})`, 5000, "command palette closed",
            );
        });
    }

    /** Cancels a lift over the page row and verifies that the next selection has no stale column. */
    sidebarLiftEndingScenes() {
        const row = ".space-content-page.live .page-columns";
        const ids = {
            source: "24d76198-51bb-44e7-997c-83f3cc176734",
            shown: "24d76198-51bb-44e7-997c-83f3cc176735",
            first: "24d76198-51bb-44e7-997c-83f3cc176736",
            second: "24d76198-51bb-44e7-997c-83f3cc176737",
            solo: "24d76198-51bb-44e7-997c-83f3cc176738",
        };
        const send = (page, intents) => page.callSnapshot(`async (snapshot) => {
            const { workspaceId, windowId } = snapshot;
            const { shownSpaceId: spaceId } = snapshot.window();
            for (const intent of ${JSON.stringify(intents)}) {
                await snapshot.send({workspaceId, windowId, spaceId, ...intent});
            }
        }`);
        const shown = (tabId) => ({ $kind: "ShowTab", tabId });
        const tab = (tabId, title) => ({
            $kind: "OpenTab",
            tabId,
            content: { address: OfflineFixtures.pages[0].url, view: null, title },
            placement: { tag: 2 },
            afterTabId: null,
            shows: false,
            placesAsNewTab: false,
            savesInSavedFolder: false,
        });
        const wrongWorkspace = "24d76198-51bb-44e7-997c-83f3cc176739";
        const check = (page, tabIds) => page.waitForCondition(`(() => {
            const row = document.querySelector(${JSON.stringify(row)});
            if (!row || document.querySelector(".lift-preview, .sidebar-row.lifted, .page-placeholder")) return false;
            if ([...document.querySelectorAll(".sidebar-row")].some((item) => item.style.translate)) return false;
            const cards = [...row.querySelectorAll(":scope > .page-column")];
            const ids = ${JSON.stringify(tabIds)};
            return cards.length === ids.length && cards.every((card, index) => card.dataset.tabId === ids[index])
                && (ids.length > 1 || Math.abs(cards[0].offsetWidth - row.clientWidth) <= 1);
        })()`, 5000, "lift cleared and shown cards fill their row");
        const scene = (name, finish, prepare = async () => {}) => new IsolatedScene(
            `split-lift-end-${name}`, ColorScheme.light, async (page) => {
                await this.restartInterface(page, [["answerDelay", "1"]]);
                await this.openAppearanceSettings(page);
                if (!(await page.evaluate('Boolean(document.querySelector(".browser-window.sidebar-right"))'))) {
                    await this.toggleSettingsSwitch(page, "Sidebar on right");
                    await page.waitForSelector(".browser-window.sidebar-right");
                }
                await send(page, [
                    tab(ids.source, "Lift source"),
                    tab(ids.shown, "Shown alone"),
                    tab(ids.first, "Split first"),
                    tab(ids.second, "Split second"),
                    tab(ids.solo, "Outside split"),
                    { $kind: "JoinSplit", tabId: ids.second, targetTabId: ids.first, index: null },
                    shown(ids.shown),
                ]);
                await check(page, [ids.shown]);
                await page.waitUntilIdle();
                await prepare(page);
                const source = await page.centerOf(
                    `document.querySelector('.space-page:not([aria-hidden]) [data-row="${ids.source}"]')`,
                    "lift source",
                );
                const point = await page.centerOf(`document.querySelector(${JSON.stringify(row)})`, "page row");
                await page.holdDragPoints(source.x, source.y, point.x, point.y);
                await page.waitForSelector(`${row} .page-placeholder`);
                await finish(page, point);
                await check(page, [ids.shown]);
                await send(page, [shown(ids.first)]);
                await check(page, [ids.first, ids.second]);
                await send(page, [shown(ids.solo)]);
                await check(page, [ids.solo]);
            },
        );
        return [
            scene("escape", async (page, point) => {
                await page.press(KeySpec.escape);
                await page.releasePoint(point.x, point.y);
            }),
            scene("outside-row", (page, point) => page.releasePoint(point.x, 1)),
            scene("outside-window", (page, point) => page.releasePoint(-20, point.y)),
            scene("blur", async (page, point) => {
                await page.evaluate('window.dispatchEvent(new Event("blur"))');
                await page.releasePoint(point.x, point.y);
            }),
            scene("hidden", async (page, point) => {
                await page.evaluate(`Object.defineProperty(document, "hidden", { configurable: true, value: true });
                    document.dispatchEvent(new Event("visibilitychange")); delete document.hidden;`);
                await page.releasePoint(point.x, point.y);
            }),
            scene("source-closed", async (page, point) => {
                await send(page, [{ $kind: "CloseTab", tabId: ids.source, returnTabId: null }]);
                await page.waitForCondition('!document.querySelector(".lift-preview")', 5000, "source lift ended");
                await page.releasePoint(point.x, point.y);
            }),
            scene("source-moved", async (page, point) => {
                await send(page, [{
                    $kind: "MoveTab", tabId: ids.source, placement: { tag: 2 },
                    folderId: null, beforeTabId: ids.solo, leavesSplit: false,
                }]);
                await page.waitForCondition('!document.querySelector(".lift-preview")', 5000, "moved source lift ended");
                await page.releasePoint(point.x, point.y);
            }),
            scene("placement-refused", async (page, point) => {
                await page.callSnapshot(`snapshot => snapshot.reviseNextIntent(intent =>
                    intent.$kind === "PlaceSidebarLift" ? { ...intent, workspaceId: "${wrongWorkspace}" } : undefined)`);
                await page.releasePoint(point.x, point.y);
            }),
            scene("prepare-refused", async (page, point) => {
                await page.evaluate("globalThis.crestAnswerDelay.release()");
                await page.waitForCondition('!document.querySelector(".lift-preview")', 5000, "refused lift ended");
                await page.releasePoint(point.x, point.y);
            }, async (page) => {
                await page.callSnapshot(`snapshot => snapshot.reviseNextQuestion(question =>
                    question.$kind === "PrepareSidebarLift" ? { ...question, workspaceId: "${wrongWorkspace}" } : undefined)`);
                await page.evaluate("globalThis.crestAnswerDelay.hold()");
            }),
            scene("prepare-never-answered", async (page, point) => {
                await page.releasePoint(point.x, point.y);
                await check(page, [ids.shown]);
                // A late answer must not place the discarded gesture.
                await page.evaluate("globalThis.crestAnswerDelay.release()");
                await page.waitUntilIdle();
            }, (page) => page.evaluate("globalThis.crestAnswerDelay.hold()")),
        ];
    }

    /** Exercises Peek, the held tab switcher, sidebar pickers and hover previews in the window. */
    peekSwitcherAndPreviewScenes() {
        const light = ColorScheme.light;
        const dark = ColorScheme.dark;
        const peek = ".peek-layer:not(.hidden) .peek-stack";
        const switcher = ".recent-tabs-panel";
        const preview = ".tab-preview";
        const color = ".crest-popover .color-picker";
        const emoji = ".crest-popover .emoji-picker";
        const live = ".space-page:not([aria-hidden])";
        const ids = Array.from({ length: 16 }, (_, index) => `c0010000-0000-4000-8000-${String(index).padStart(12, "0")}`);
        const [spaceId, folderId, ...tabs] = ids;
        const row = (id) => `document.querySelector('${live} .tab-row[data-row="${id}"]')`;
        const folder = `document.querySelector('${live} [data-folder="${folderId}"]')`;
        const send = (page, intents) => page.callSnapshot(`async (snapshot) => {
            const { workspaceId, windowId } = snapshot;
            for (const intent of ${JSON.stringify(intents)}) {
                await snapshot.send({workspaceId, windowId, spaceId: ${JSON.stringify(spaceId)}, ...intent});
            }
            return true;
        }`);
        const missing = (page, selector) =>
            page.waitForCondition(`!document.querySelector(${JSON.stringify(selector)})`, 5000, `${selector} gone`);
        const fresh = async (page, flags = []) => {
            await this.restartInterface(page, flags);
            await send(page, [{ $kind: "CreateSpace", spaceId }]);
            await page.waitForSelector(`[data-space-content="${spaceId}"].live`);
            await page.waitUntilIdle();
        };
        const tab = (index, shows = true) => ({
            $kind: "OpenTab",
            tabId: tabs[index],
            content: { address: OfflineFixtures.pages[index % 3].url, view: null, title: `Preview tab ${index + 1}` },
            placement: { tag: 2 },
            afterTabId: null,
            shows,
            placesAsNewTab: false,
            savesInSavedFolder: false,
        });
        const open = async (page, index) => {
            await send(page, [tab(index)]);
            await page.waitForCondition(
                `(${row(tabs[index])})?.classList.contains("selected")`,
                5000,
                `tab ${index + 1} shown`,
            );
            await page.waitUntilIdle();
        };
        const openPeek = async (page) => {
            await page.clickElement(
                `[...document.querySelectorAll('.space-content-page.live button')].find((el) => el.textContent?.trim() === "Test Peek")`,
                "Test Peek",
            );
            await page.waitForSelector(peek);
            await page.waitForSelector(`${peek} iframe[src]`);
        };
        const requestLinkPeek = async (page) => {
            await page.evaluate(`globalThis.crestPeekSnapshotFixture.openLink(
                ${JSON.stringify(tabs[0])}, ${JSON.stringify(OfflineFixtures.pages[1].url)})`);
            await page.waitForSelector(`${peek} iframe[src]`);
        };
        const control = (page, held) => page.client.send("Input.dispatchKeyEvent", {
            type: held ? "rawKeyDown" : "keyUp",
            key: "Control",
            code: "ControlLeft",
            windowsVirtualKeyCode: 0x11,
            modifiers: held ? 2 : 0,
        });
        const ctrlTab = new KeySpec("Tab", "Tab", 9, 2);
        const ctrlRight = new KeySpec("ArrowRight", "ArrowRight", 0x27, 2);
        const ctrlLeft = new KeySpec("ArrowLeft", "ArrowLeft", 0x25, 2);
        const ctrlW = new KeySpec("w", "KeyW", 0x57, 2);
        const ctrlEnter = new KeySpec("Enter", "Enter", 0x0d, 2);
        const beginSwitcher = async (page, count) => {
            await page.focusWindow();
            await control(page, true);
            await page.press(ctrlTab);
            await page.waitForCondition(
                `document.querySelectorAll("${switcher} .recent-tabs-card").length === ${count}`,
                5000,
                `switcher lists ${count} cards`,
            );
        };
        const highlight = (page, index) => page.waitForCondition(
            `document.querySelectorAll("${switcher} .recent-tabs-card")[${index}]?.getAttribute("aria-current") === "true"`,
            5000,
            `switcher highlights card ${index + 1}`,
        );
        const point = async (page, locator, selector, label) => {
            await page.pointAt(locator, label);
            await page.waitForSelector(selector);
        };
        const picker = async (page, choice, selector) => {
            await page.rightClickElement(folder, "preview fixture folder");
            await page.waitForMenu();
            await page.clickMenuItem(choice);
            await page.waitForSelector(selector);
            await page.bringToFront();
        };
        const active = (page, selector) => page.waitForCondition(
            `document.activeElement?.matches(${JSON.stringify(selector)})`,
            5000,
            `focus on ${selector}`,
        );
        return [
            new Scene("peek-sweep-link", light, async (page) => {
                await fresh(page, ["peekSnapshotFixture"]);
                await open(page, 0);
                await requestLinkPeek(page);
                await page.waitForCondition(
                    `document.querySelector("${peek}")?.getAttribute("aria-label") === "Peek from alpha.crest.test"`,
                    5000,
                    "Peek names its source page",
                );
            }),
            new Scene("peek-sweep-dimmed", light, async (page) => {
                await fresh(page);
                await page.press(KeySpec.ctrlComma);
                await this.selectSettingsNav(page, "Links");
                await send(page, [{ $kind: "SetLinkBehavior", behavior: { tag: 4 }, isOn: true }]);
                await openPeek(page);
            }),
            new Scene("peek-sweep-resized-undimmed", dark, async (page) => {
                await send(page, [
                    { $kind: "SetAppearanceNumber", number: { tag: 8 }, value: 0.85 },
                    { $kind: "SetLinkBehavior", behavior: { tag: 4 }, isOn: false },
                ]);
                await page.waitForCondition(
                    `document.querySelector("${peek}")?.style.getPropertyValue("--peek-share") === "0.85" &&
                        document.querySelector(".peek-scrim")?.style.background === "transparent"`,
                    5000,
                    "Peek resized with a transparent scrim",
                );
            }),
            new Scene("peek-sweep-close-button", light, async (page) => {
                await page.clickSelector(`${peek} .peek-close`);
                await missing(page, ".peek-stack");
            }),
            new Scene("peek-sweep-close-outside", light, async (page) => {
                await openPeek(page);
                const bounds = await page.boundsOf('document.querySelector(".peek-scrim")', "Peek scrim");
                await page.clickPoint(bounds.left + 12, bounds.top + 12, "left");
                await missing(page, ".peek-stack");
            }),
            new Scene("peek-sweep-close-escape", light, async (page) => {
                await openPeek(page);
                await page.press(KeySpec.escape);
                await missing(page, ".peek-stack");
            }),
            new Scene("peek-sweep-close-shortcut", light, async (page) => {
                await openPeek(page);
                await page.press(ctrlW);
                await missing(page, ".peek-stack");
            }),
            new Scene("peek-sweep-keep-tab", light, async (page) => {
                await openPeek(page);
                await page.clickSelector(`${peek} .peek-open-in`);
                await missing(page, ".peek-stack");
            }),
            new Scene("recent-sweep-one", light, async (page) => {
                await fresh(page);
                await open(page, 0);
                await beginSwitcher(page, 1);
                await highlight(page, 0);
            }),
            new Scene("recent-sweep-one-commit", light, async (page) => {
                await page.press(ctrlRight);
                await highlight(page, 0);
                await page.press(ctrlLeft);
                await highlight(page, 0);
                await page.press(ctrlEnter);
                await control(page, false);
                await missing(page, switcher);
            }),
            new Scene("recent-sweep-three", dark, async (page) => {
                await open(page, 1);
                await open(page, 2);
                await beginSwitcher(page, 3);
                await highlight(page, 1);
            }),
            new Scene("recent-sweep-three-forward", dark, async (page) => {
                await page.press(ctrlRight);
                await highlight(page, 2);
            }),
            new Scene("recent-sweep-three-backward", dark, async (page) => {
                await page.press(ctrlLeft);
                await highlight(page, 1);
            }),
            new Scene("recent-sweep-three-commit", dark, async (page) => {
                await page.press(ctrlEnter);
                await control(page, false);
                await missing(page, switcher);
                await page.waitForCondition(`(${row(tabs[1])})?.classList.contains("selected")`, 5000, "second tab shown");
            }),
            new Scene("recent-sweep-many", light, async (page) => {
                for (let index = 3; index < 8; index++) await open(page, index);
                await beginSwitcher(page, 5);
                await highlight(page, 1);
            }),
            new Scene("recent-sweep-many-forward", light, async (page) => {
                await page.press(ctrlRight);
                await highlight(page, 2);
            }),
            new Scene("recent-sweep-many-backward", light, async (page) => {
                await page.press(ctrlLeft);
                await highlight(page, 1);
            }),
            new Scene("recent-sweep-many-commit", light, async (page) => {
                await page.press(ctrlEnter);
                await control(page, false);
                await missing(page, switcher);
                await page.waitForCondition(`(${row(tabs[6])})?.classList.contains("selected")`, 5000, "seventh tab shown");
            }),
            new Scene("preview-sweep-unloaded-long-title", light, async (page) => {
                const unloaded = tab(8, false);
                unloaded.content = { ...unloaded.content, title: "An unloaded tab with a title long enough to truncate in the sidebar and fill the preview card" };
                await send(page, [unloaded]);
                await point(page, row(tabs[8]), `${preview} .tab-preview-site`, "unloaded tab");
            }),
            new Scene("preview-sweep-split-tab", dark, async (page) => {
                await page.press(KeySpec.escape);
                await missing(page, preview);
                await send(page, [{ $kind: "JoinSplit", tabId: tabs[4], targetTabId: tabs[5], index: null }]);
                await send(page, [{ $kind: "ShowTab", tabId: tabs[6] }]);
                await point(page, `document.querySelector('${live} .split-card .tab-row')`, `${preview} .tab-preview-site`, "tab in a split");
            }),
            new Scene("preview-sweep-folder", light, async (page) => {
                await page.press(KeySpec.escape);
                await missing(page, preview);
                await send(page, [{
                    $kind: "CreateFolder", folderId, title: "Preview fixture folder", tabIds: [tabs[8], tabs[0], tabs[1]],
                    parentId: null, placement: { tag: 2 }, color: null, symbol: null, leavesSplits: false, isGroup: false,
                }]);
                await point(page, folder, ".folder-preview-list", "preview fixture folder");
            }),
            new Scene("preview-sweep-folder-held", dark, async (page) => {
                const field = ".folder-preview-list input, .tab-preview input";
                await page.clickElement(`document.querySelector(${JSON.stringify(field)})`, "folder preview search");
                await page.type("unloaded");
                await page.waitForCondition(
                    `document.querySelector("${preview}")?.textContent?.includes("An unloaded tab")`,
                    5000,
                    "folder search holds the preview",
                );
            }),
            new Scene("picker-sweep-color", light, async (page) => {
                await page.press(KeySpec.escape);
                await missing(page, preview);
                await picker(page, "Folder Color…", color);
            }),
            new Scene("picker-sweep-color-keyboard", light, async (page) => {
                const first = `${color} .color-swatch:first-child`;
                await page.evaluate(`document.querySelector("${first}").focus()`);
                await page.press(KeySpec.tab);
                await active(page, `${color} .color-swatch:nth-child(2)`);
            }),
            new Scene("picker-sweep-color-chosen", light, async (page) => {
                await page.clickSelector(`${color} .color-swatch:nth-child(2)`);
                await page.waitForCondition(
                    `document.querySelector("${color} .color-swatch:nth-child(2)")?.getAttribute("aria-checked") === "true"`,
                    5000,
                    "second swatch chosen",
                );
            }),
            new Scene("picker-sweep-emoji", dark, async (page) => {
                await page.press(KeySpec.escape);
                await missing(page, color);
                await picker(page, "Folder Icon…", emoji);
            }),
            new Scene("picker-sweep-emoji-keyboard", dark, async (page) => {
                await page.clickSelector(`${emoji} .emoji-field`);
                await page.press(KeySpec.tab);
                await active(page, `${emoji} .emoji-choice:first-child`);
            }),
            new Scene("picker-sweep-emoji-chosen", dark, async (page) => {
                await page.clickSelector(`${emoji} .emoji-choice:first-child`);
                await missing(page, emoji);
            }),
        ];
    }

    /**
     * Scenes that run commands from their keys and from the palette's command rows, each from what
     * the scene before left. Every one reaches its state offline, and records the notices a command
     * posted and what it copied in the DOM, so a capture never depends on when a notice goes.
     */
    commandScenes() {
        const gamma = OfflineFixtures.pages[2];
        const beta = OfflineFixtures.pages[1];
        const pinnedTiles = `document.querySelectorAll('.space-page:not([aria-hidden]) .pinned-tile').length`;
        return [
            new Scene("keyboard-pin-tab", ColorScheme.light, async (page) => {
                await this.selectSidebarTab(page, gamma.host);
                await page.waitForCondition(
                    `!document.querySelector('[data-testid="settings"]')`,
                    5000,
                    "settings hidden",
                );
                await page.waitUntilIdle();
                await page.focusWindow();
                await page.press(KeySpec.ctrlD);
                await page.waitForCondition(`${pinnedTiles} === 2`, 5000, "shown tab pinned");
            }),

            new Scene("keyboard-unpin-tab", ColorScheme.light, async (page) => {
                await page.focusWindow();
                await page.press(KeySpec.ctrlD);
                await page.waitForCondition(
                    `${pinnedTiles} === 1 && Boolean(${this.sidebarTabLocator(gamma.host)})`,
                    5000,
                    "shown tab unpinned",
                );
            }),

            new Scene("keyboard-sidebar-hidden", ColorScheme.light, async (page) => {
                await page.focusWindow();
                await page.press(KeySpec.ctrlS);
                await page.waitForCondition(
                    `!document.querySelector('.browser-window')?.classList.contains("sidebar-docked")`,
                    5000,
                    "sidebar hidden",
                );
            }),

            new Scene("keyboard-sidebar-shown", ColorScheme.light, async (page) => {
                await page.waitUntilIdle();
                await page.focusWindow();
                await page.press(KeySpec.ctrlS);
                await page.waitForCondition(
                    `document.querySelector('.browser-window')?.classList.contains("sidebar-docked")`,
                    5000,
                    "sidebar shown",
                );
            }),

            new PaletteScene("keyboard-new-tab-palette", ColorScheme.light, async (page) => {
                await page.waitUntilIdle();
                await page.focusWindow();
                await page.press(KeySpec.ctrlT);
                await page.waitForSelector('[role="dialog"][aria-label="Command Palette"] [role="option"]');
            }),

            new PaletteScene("keyboard-location-palette", ColorScheme.light, async (page) => {
                await this.dismissPalette(page);
                await page.focusWindow();
                await page.press(KeySpec.ctrlL);
                await page.waitForCondition(
                    `document.querySelector('[role="dialog"][aria-label="Command Palette"] input[role="combobox"]')?.value === ${JSON.stringify(gamma.url)}`,
                    5000,
                    "location palette with the shown address",
                );
                await page.waitForSelector('[role="dialog"][aria-label="Command Palette"] [role="option"]');
            }),

            new Scene("keyboard-find", ColorScheme.light, async (page) => {
                await this.dismissPalette(page);
                await page.focusWindow();
                await this.pressRecordingNotices(page, [KeySpec.ctrlF]);
            }),

            new Scene("keyboard-zoom-in", ColorScheme.light, async (page) => {
                await this.dismissFindBar(page);
                await page.waitUntilIdle();
                await page.focusWindow();
                await this.pressRecordingNotices(page, [KeySpec.ctrlEqual, KeySpec.ctrlEqual]);
            }),

            new Scene("keyboard-zoom-reset", ColorScheme.light, async (page) => {
                await page.focusWindow();
                await this.pressRecordingNotices(page, [KeySpec.ctrlZero]);
            }),

            new Scene("keyboard-select-tab-2", ColorScheme.light, async (page) => {
                await page.focusWindow();
                await page.press(KeySpec.ctrlTwo);
                await page.waitForCondition(
                    `Boolean(document.querySelector('[data-testid="settings"]'))`,
                    5000,
                    "second stop, the Settings tab, shown",
                );
            }),

            new Scene("keyboard-copy-link", ColorScheme.light, async (page) => {
                await this.selectSidebarTab(page, beta.host);
                await page.waitForCondition(
                    `[...document.querySelectorAll('iframe.page-frame')].some((frame) => frame.getAttribute("src") === ${JSON.stringify(beta.url)} && frame.style.visibility === "visible")`,
                    5000,
                    "beta page shown",
                );
                await page.waitUntilIdle();
                await page.evaluate(`(() => {
                    document.documentElement.dataset.snapshotClipboard = "";
                    Object.defineProperty(navigator.clipboard, "writeText", {
                        configurable: true,
                        value: async (text) => {
                            document.documentElement.dataset.snapshotClipboard = text;
                        },
                    });
                })()`);
                await page.focusWindow();
                await this.pressRecordingNotices(page, [KeySpec.ctrlShiftC]);
            }),

            new Scene("palette-command-row", ColorScheme.light, async (page) => {
                await page.focusWindow();
                await page.press(KeySpec.ctrlT);
                const input = '[role="dialog"][aria-label="Command Palette"] input[role="combobox"]';
                await page.waitForSelector(input);
                await page.clickSelector(input);
                await page.type("Show History");
                const row = `[...document.querySelectorAll('[role="dialog"][aria-label="Command Palette"] [role="option"]')].find((el) => el.textContent?.trim().startsWith("Show History"))`;
                await page.waitForCondition(`Boolean(${row})`, 5000, "Show History command row");
                await page.clickElement(row, "Show History command row");
                await page.waitForCondition(
                    `!document.querySelector('[role="dialog"][aria-label="Command Palette"]') && Boolean(document.querySelector('section[aria-label="History"]'))`,
                    5000,
                    "history list from the palette",
                );
            }),

            new Scene("keyboard-select-space-2", ColorScheme.light, async (page) => {
                await page.clickSelector('button[title="Archive, History, and Downloads"]');
                await page.waitForCondition(
                    `!document.querySelector('section[aria-label="History"]')`,
                    5000,
                    "history list closed",
                );
                await page.waitUntilIdle();
                await this.rightClickSidebarBackground(page);
                await page.waitForMenu(1);
                await page.clickMenuItem("New Space…");
                await page.waitForCondition(
                    `document.querySelectorAll('.space-page').length >= 2 && Boolean(document.querySelector('[data-testid="settings"]'))`,
                    10_000,
                    "second Space made",
                );
                await page.waitUntilIdle();
                await page.focusWindow();
                await page.press(KeySpec.altOne);
                await page.waitForCondition(
                    `Boolean(${this.sidebarTabLocator(beta.host)})`,
                    5000,
                    "first Space shown",
                );
                await page.waitUntilIdle();
                await page.focusWindow();
                await page.press(KeySpec.altTwo);
                await page.waitForCondition(
                    `!(${this.sidebarTabLocator(beta.host)}) && Boolean(document.querySelector('[data-testid="settings"]'))`,
                    5000,
                    "second Space shown",
                );
            }),
        ];
    }

    /**
     * Scenes of the sidebar's menus, each from what the scene before left: a folder's, the
     * selection's, a tab's Move to Space submenu, a split's header, the sidebar's empty area, a menu
     * the arrows moved through, and a row chosen from the keyboard. They start back in the first
     * Space, which the Space scenes before them left for the second.
     */
    menuScenes() {
        const gamma = OfflineFixtures.pages[2];
        const beta = OfflineFixtures.pages[1];
        const folder = `document.querySelector('.space-page:not([aria-hidden]) [data-folder]')`;
        const menuGone = `!document.querySelector('[role="menu"]')`;
        const selectedRows = `document.querySelectorAll('.space-page:not([aria-hidden]) .tab-row.unit-selected').length`;
        return [
            new Scene("folder-context-menu", ColorScheme.light, async (page) => {
                await page.waitUntilIdle();
                await page.focusWindow();
                await page.press(KeySpec.altOne);
                await page.waitForCondition(`Boolean(${this.sidebarTabLocator(beta.host)})`, 5000, "first Space shown");
                await this.selectSidebarTab(page, gamma.host);
                await page.waitUntilIdle();
                await this.rightClickSidebarTab(page, beta.host);
                await page.waitForMenu(1);
                await page.clickMenuItem("Add to Current Tabs Folder");
                await page.waitForMenu(2);
                await page.clickMenuItem("New Folder");
                await page.waitForCondition(`Boolean(${folder})`, 5000, "new folder");
                await page.waitUntilIdle();
                // The core names a new folder as it names a new group, so its name may be editing: leaving the
                // field keeps the name, where a key would go on to headless Chrome once the field has gone.
                await page.focusWindow();
                await page.waitForCondition(`!${folder}.querySelector("input")`, 5000, "folder named");
                await page.waitUntilIdle();
                await page.rightClickElement(folder, "New Folder");
                await page.waitForMenu(1);
            }),

            new Scene("selection-batch-menu", ColorScheme.light, async (page) => {
                await page.press(KeySpec.escape);
                await page.waitForCondition(menuGone, 5000, "menu dismissal");
                await this.selectSidebarTab(page, gamma.host);
                await page.waitUntilIdle();
                await page.shiftClickElement(this.sidebarTabLocator(beta.host), `tab "${beta.host}"`);
                await page.waitForCondition(`${selectedRows} === 2`, 5000, "two tabs selected");
                await this.rightClickSidebarTab(page, beta.host);
                await page.waitForMenu(1);
            }),

            new Scene("tab-move-to-space-menu", ColorScheme.light, async (page) => {
                await page.press(KeySpec.escape);
                await page.waitForCondition(menuGone, 5000, "menu dismissal");
                await this.selectSidebarTab(page, gamma.host);
                await page.waitForCondition(`${selectedRows} === 0`, 5000, "selection let go");
                await page.waitUntilIdle();
                await this.rightClickSidebarTab(page, gamma.host);
                await page.waitForMenu(1);
                await page.clickMenuItem("Move to Space");
                await page.waitForMenu(2);
            }),

            new Scene("split-group-context-menu", ColorScheme.light, async (page) => {
                await page.press(KeySpec.escape);
                await page.press(KeySpec.escape);
                await page.waitForCondition(menuGone, 5000, "menu dismissal");
                await page.waitUntilIdle();
                await this.rightClickSidebarTab(page, beta.host);
                await page.waitForMenu(1);
                await page.clickMenuItem("Split with Current Tab");
                const header = `document.querySelector('.space-page:not([aria-hidden]) .split-header')`;
                await page.waitForCondition(`Boolean(${header})`, 5000, "split made");
                await page.waitUntilIdle();
                await page.rightClickElement(header, "split header");
                await page.waitForMenu(1);
            }),

            new Scene("sidebar-background-menu", ColorScheme.light, async (page) => {
                await page.press(KeySpec.escape);
                await page.waitForCondition(menuGone, 5000, "menu dismissal");
                await page.waitUntilIdle();
                await this.rightClickSidebarBackground(page);
                await page.waitForMenu(1);
            }),

            new Scene("menu-keyboard-navigation", ColorScheme.light, async (page) => {
                await page.press(KeySpec.escape);
                await page.waitForCondition(menuGone, 5000, "menu dismissal");
                await page.waitUntilIdle();
                await this.rightClickSidebarTab(page, gamma.host);
                await page.waitForMenu(1);
                await page.press(KeySpec.arrowDown);
                await page.press(KeySpec.arrowDown);
                await page.waitForCondition(
                    `Boolean(document.querySelector('[role="menu"] .context-menu-item.highlighted'))`,
                    5000,
                    "highlighted row",
                );
            }),

            new Scene("menu-keyboard-choose", ColorScheme.light, async (page) => {
                const highlighted = `document.querySelector('[role="menu"] .context-menu-item.highlighted .context-menu-title')`;
                const gammaRows = `[...document.querySelectorAll('.space-page:not([aria-hidden]) .tab-row')].filter((el) => el.textContent?.includes(${JSON.stringify(gamma.host)})).length`;
                await page.press(KeySpec.letterD);
                await page.waitForCondition(
                    `${highlighted}?.textContent?.trim() === "Duplicate Tab"`,
                    5000,
                    "Duplicate Tab highlighted",
                );
                await page.press(KeySpec.enter);
                await page.waitForCondition(`${menuGone} && ${gammaRows} === 2`, 5000, "tab duplicated");
            }),
        ];
    }

    /**
     * Scenes that change appearance settings through the Appearance pane and capture the browser
     * window after each change: dark mode, sidebar on the right, larger tab size, and a switch.
     */
    appearanceScenes() {
        const gamma = OfflineFixtures.pages[2];
        const liveSettings = '.space-content-page.live [data-testid="settings"]';
        return [
            new Scene("appearance-mode-dark", ColorScheme.light, async (page) => {
                await this.openAppearanceSettings(page);
                const darkRadio = `[...document.querySelectorAll('${liveSettings} [role="radiogroup"][aria-label="Appearance"] [role="radio"]')].find((el) => el.textContent?.trim() === "Dark")`;
                await page.clickElement(darkRadio, 'Appearance "Dark" radio');
                await page.waitForCondition(
                    `document.documentElement.dataset.appearance === "dark"`,
                    5000,
                    "dark appearance mode",
                );
                await this.closeSettingsToTab(page, gamma.host);
            }),

            new Scene("appearance-sidebar-right", ColorScheme.light, async (page) => {
                await this.openAppearanceSettings(page);
                await this.toggleSettingsSwitch(page, "Sidebar on right");
                await page.waitForCondition(
                    `Boolean(document.querySelector('.browser-window')?.classList.contains("sidebar-right"))`,
                    5000,
                    "sidebar moved to right",
                );
                await this.closeSettingsToTab(page, gamma.host);
            }),

            new Scene("appearance-tab-size", ColorScheme.light, async (page) => {
                await this.openAppearanceSettings(page);
                await page.evaluate(`(() => {
                    const handle = document.querySelector('${liveSettings} [data-testid="tab-scale"]');
                    const slider = handle?.matches('input') ? handle : handle?.querySelector('input[type="range"]');
                    if (slider instanceof HTMLElement) {
                        slider.scrollIntoView({ block: "nearest" });
                        slider.focus();
                    }
                })()`);
                await page.press(KeySpec.arrowRight);
                await page.press(KeySpec.arrowRight);
                await page.waitForCondition(
                    `document.querySelector('.browser-window')?.style.getPropertyValue("--tab-scale") === "1.2"`,
                    5000,
                    "tab size increased to 120%",
                );
                await this.closeSettingsToTab(page, gamma.host);
            }),

            new Scene("appearance-dim-unloaded-off", ColorScheme.light, async (page) => {
                await this.openAppearanceSettings(page);
                await this.toggleSettingsSwitch(page, "Dim unloaded tabs");
                await page.waitForCondition(
                    `!document.querySelector('.browser-window')?.classList.contains("dim-unloaded")`,
                    5000,
                    "dim unloaded tabs turned off",
                );
                await this.closeSettingsToTab(page, gamma.host);
            }),
        ];
    }

    /**
     * Scenes of the window's other menus, each from what the scene before left: the Common Lists
     * button's, the History list changing beneath its search as the shown tab navigates, a command's
     * row in Settings, a Space's page and crest there with the questions their rows ask, a site's
     * permission in Site Controls and the choice it saved in Settings, Peek's destinations, and a
     * locked Space's Switch Space. Locking comes last, since only Windows Hello unlocks a Space again.
     * Setup and Getting Started's practice have scenes of their own, each from a fresh interface.
     */
    windowMenuScenes() {
        const alpha = OfflineFixtures.pages[0];
        const menuGone = `!document.querySelector('[role="menu"]')`;
        const commonLists = `document.querySelector('button[title="Archive, History, and Downloads"]')`;
        const historyRows = `[...document.querySelectorAll('section[aria-label="History"] .utility-row')]`;
        const sheet = `document.querySelector('.sheet-backdrop [role="dialog"], .sheet-backdrop [role="alertdialog"]')`;
        const sheetGone = `!document.querySelector('.sheet-backdrop')`;
        // A question has shown once its backdrop has faded all the way in.
        const sheetShown = `Boolean(${sheet}) && getComputedStyle(document.querySelector('.sheet-backdrop')).opacity === "1"`;
        const spaceMenuButton = `document.querySelector('[data-testid="space-settings-menu"]')`;
        return [
            new Scene("common-lists-menu", ColorScheme.light, async (page) => {
                // The colour scenes before these leave the window on another Space; these lists are Practice's.
                await page.clickElement(
                    `document.querySelectorAll('.space-strip .space-segment')[0]`,
                    "first Space in switcher",
                );
                await page.waitForCondition(
                    `document.querySelector('.space-page:not([aria-hidden]) .space-name')?.textContent?.trim() === "Practice"`,
                    10_000,
                    "returned to Practice Space",
                );
                await page.waitForCondition(menuGone, 5000, "menu dismissal");
                await page.waitUntilIdle();
                await page.rightClickElement(commonLists, "Common Lists button");
                await page.waitForMenu(1);
            }),

            new Scene("history-list-changes", ColorScheme.light, async (page) => {
                await page.press(KeySpec.escape);
                await page.waitForCondition(menuGone, 5000, "menu dismissal");
                await page.clickElement(commonLists, "Common Lists button");
                await page.waitForSelector('button[aria-label="History"][aria-pressed]');
                await page.clickSelector('button[aria-label="History"][aria-pressed]');
                await page.waitForCondition(`${historyRows}.length >= 3`, 5000, "populated history list");
                await page.waitUntilIdle();
                // A tab navigates to a fixture page while the list shows, so the list's answer changes beneath
                // it. It opens in a new tab: a frame that navigates in place leaves the harness's offline pages.
                await page.focusWindow();
                await page.press(KeySpec.ctrlT);
                const input = '[role="dialog"][aria-label="Command Palette"] input[role="combobox"]';
                await page.waitForSelector(input);
                await page.clickSelector(input);
                await page.type(alpha.url);
                await page.waitForCondition(
                    `document.querySelector(${JSON.stringify(input)})?.value === ${JSON.stringify(alpha.url)}`,
                    5000,
                    `typed ${alpha.url}`,
                );
                await page.press(KeySpec.enter);
                await page.waitForCondition(
                    `!document.querySelector('[role="dialog"][aria-label="Command Palette"]')` +
                        ` && ${historyRows}[0]?.textContent?.includes(${JSON.stringify(alpha.host)})`,
                    10_000,
                    "history list showing the new visit first",
                );
            }),

            new Scene("settings-shortcut-menu", ColorScheme.light, async (page) => {
                await page.clickElement(commonLists, "Common Lists button");
                await page.waitForCondition(
                    `!document.querySelector('section[aria-label="History"]')`,
                    5000,
                    "history list closed",
                );
                await page.waitUntilIdle();
                await page.focusWindow();
                await page.press(KeySpec.ctrlComma);
                await page.waitForSelector('[data-testid="settings"]');
                await page.waitUntilIdle();
                await this.selectSettingsNav(page, "Shortcuts");
                await page.waitUntilIdle();
                await page.rightClickElement(`document.querySelector('.shortcut-row')`, "first shortcut row");
                await page.waitForMenu(1);
            }),

            new Scene("settings-space-menu", ColorScheme.light, async (page) => {
                await page.press(KeySpec.escape);
                await page.waitForCondition(menuGone, 5000, "menu dismissal");
                await this.selectSettingsNav(page, "Practice");
                await page.waitUntilIdle();
                await page.clickElement(spaceMenuButton, "Space actions");
                await page.waitForMenu(1);
            }),

            new Scene("settings-artwork-credits", ColorScheme.light, async (page) => {
                await page.clickMenuItem("Artwork Credits");
                await page.waitForSelector('[data-testid="artwork-credits"]');
                await page.waitForCondition(sheetShown, 5000, "credits shown");
                await page.waitUntilIdle();
            }),

            new Scene("settings-delete-space-question", ColorScheme.light, async (page) => {
                const done = `[...document.querySelectorAll('.sheet-backdrop button')].find((el) => el.textContent?.trim() === "Done")`;
                await page.clickElement(done, "Done");
                await page.waitForCondition(sheetGone, 5000, "credits closed");
                await page.waitUntilIdle();
                await page.clickElement(spaceMenuButton, "Space actions");
                await page.waitForMenu(1);
                await page.clickMenuItem("Delete “Practice”…");
                await page.waitForCondition(sheetShown, 5000, "deletion question");
                await page.waitUntilIdle();
            }),

            new Scene("settings-space-crest-menu", ColorScheme.light, async (page) => {
                const cancel = `[...document.querySelectorAll('.sheet-backdrop button')].find((el) => el.textContent?.trim() === "Cancel")`;
                await page.clickElement(cancel, "Cancel");
                await page.waitForCondition(sheetGone, 5000, "deletion question closed");
                await page.waitUntilIdle();
                await page.rightClickElement(
                    `document.querySelector('[data-testid^="space-group-crest-"]')`,
                    "the Space's crest",
                );
                await page.waitForMenu(1);
            }),

            new Scene("settings-join-group-question", ColorScheme.light, async (page) => {
                await page.clickMenuItem("Make Sub-Space of");
                await page.waitForMenu(2);
                const other = `[...document.querySelectorAll('[role="menu"]')][1]?.querySelector('[role="menuitem"]')`;
                await page.clickElement(other, "the other Space");
                await page.waitForCondition(sheetShown, 5000, "join question");
                await page.waitUntilIdle();
            }),

            new Scene("site-control-permission-menu", ColorScheme.light, async (page) => {
                const cancel = `[...document.querySelectorAll('.sheet-backdrop button')].find((el) => el.textContent?.trim() === "Cancel")`;
                await page.clickElement(cancel, "Cancel");
                await page.waitForCondition(sheetGone, 5000, "join question closed");
                await this.selectSidebarTab(page, alpha.host);
                await page.waitForSelector(".site-control-trigger");
                await page.waitUntilIdle();
                await page.clickSelector(".site-control-trigger");
                await page.waitForSelector(".site-control-panel .site-permissions-toggle");
                const toggle = `document.querySelector('.site-control-panel .site-permissions-toggle')`;
                if ((await page.evaluate(`${toggle}.getAttribute("aria-expanded")`)) !== "true") {
                    await page.clickElement(toggle, "Permissions");
                }
                const notifications = `document.querySelector('.site-control-panel .site-permission-choice[aria-label^="Notifications:"]')`;
                await page.waitForCondition(`Boolean(${notifications})`, 5000, "the Notifications permission");
                await page.waitUntilIdle();
                await page.clickElement(notifications, "the Notifications permission");
                await page.waitForMenu(1);
            }),

            new Scene("settings-site-permission-menu", ColorScheme.light, async (page) => {
                await page.clickMenuItem("Block");
                await page.waitForCondition(menuGone, 5000, "permission menu close");
                await page.waitUntilIdle();
                // The trigger puts the panel away: an Escape the panel lets through reaches headless Chrome,
                // whose own window then covers the interface's and stops its frames.
                await page.clickSelector(".site-control-trigger");
                await page.waitForCondition(
                    `!document.querySelector('.site-control-panel')`,
                    5000,
                    "site controls closed",
                );
                await page.waitUntilIdle();
                await page.focusWindow();
                await page.press(KeySpec.ctrlComma);
                await page.waitForSelector('[data-testid="settings"]');
                await page.waitUntilIdle();
                await this.selectSettingsNav(page, "Privacy");
                // The Privacy page leads to each Space's own Privacy, as the Mac's does, where its saved choices are.
                const spacePrivacy = `document.querySelector('[data-testid="settings"] [data-testid^="settings-space-privacy-"]')`;
                if (await page.evaluate(`Boolean(${spacePrivacy})`)) await page.clickElement(spacePrivacy, "the Space's Privacy");
                await page.waitForSelector(".settings-permission-row .settings-menu-button");
                await page.waitUntilIdle();
                await page.clickSelector(".settings-permission-row .settings-menu-button");
                await page.waitForMenu(1);
            }),

            new Scene("peek-destination-menu", ColorScheme.light, async (page) => {
                await page.press(KeySpec.escape);
                await page.waitForCondition(menuGone, 5000, "menu dismissal");
                await this.selectSettingsNav(page, "Links");
                const testPeek = `[...document.querySelectorAll('[data-testid="settings"] button')].find((el) => el.textContent?.trim() === "Test Peek")`;
                await page.clickElement(testPeek, "Test Peek");
                await page.waitForSelector('button[aria-label="Choose Destination Space"]');
                await page.waitUntilIdle();
                await page.clickSelector('button[aria-label="Choose Destination Space"]');
                await page.waitForMenu(1);
            }),

            new Scene("locked-space-menu", ColorScheme.light, async (page) => {
                await page.press(KeySpec.escape);
                await page.waitForCondition(menuGone, 5000, "menu dismissal");
                await page.clickSelector('button[aria-label="Close Peek"]');
                await page.waitForCondition(
                    `!document.querySelector('button[aria-label="Choose Destination Space"]')`,
                    5000,
                    "peek closed",
                );
                await page.waitUntilIdle();
                await page.callSnapshot(`(snapshot) => snapshot.send({
                    $kind: "SetSpaceAccess",
                    workspaceId: snapshot.workspaceId,
                    spaceId: snapshot.spaceOrder()[0],
                    policy: 1,
                })`);
                await page.waitForSelector('[data-testid="switch-private-space"]', 10_000);
                await page.waitUntilIdle();
                await page.clickSelector('[data-testid="switch-private-space"]');
                await page.waitForMenu(1);
            }),
        ];
    }

    /**
     * Exercises editing and activation against the native core with and without a held answer.
     * These scenes start on a fresh window to keep the preceding fixture's tab and history visits intact.
     */
    paletteEditingScenes() {
        const alpha = OfflineFixtures.pages[0];
        const beta = OfflineFixtures.pages[1];
        const known = OfflineFixtures.paletteSite;
        const palette = '[role="dialog"][aria-label="Command Palette"]';
        const input = `${palette} input[role="combobox"]`;
        const selected = `${palette} [role="option"][aria-selected="true"]`;
        const hold = async (page) => {
            await page.waitUntilIdle();
            await page.waitForCondition(`(window.crestRefreshCheck?.pending ?? 0) === 0`, 5000, "refresh checks done");
            await page.evaluate(`(() => { window.crestRefreshCheck.enabled = false; window.crestAnswerDelay.hold(); })()`);
        };
        const release = (page) =>
            page.evaluate(`(() => { window.crestAnswerDelay.release(); window.crestRefreshCheck.enabled = true; })()`);
        const waiting = (page) =>
            page.waitForCondition(`window.crestAnswerDelay.heldAnswers > 0`, 5000, "the palette answer held");
        // Modifier-only key events can bring the host's own controls to the front.
        // Report the held keys to the same DOM listener Crest's shell uses.
        const modifiers = (page, ctrlKey, shiftKey) =>
            page.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { ctrlKey: ${ctrlKey}, shiftKey: ${shiftKey} }))`);
        const dismiss = async (page) => {
            await page.evaluate(`document.querySelector(".palette-scrim")?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))`);
            await page.waitForCondition(`!document.querySelector('${palette}')`, 5000, "the overlay dismissed");
            await page.waitUntilIdle();
        };
        const open = async (page) => {
            await dismiss(page);
            await page.focusWindow();
            await page.press(KeySpec.ctrlT);
            await page.waitForSelector(input);
            await page.clickSelector(input);
            await page.waitForSelector(selected);
        };
        const type = async (page, text) => {
            await page.type(text);
            await page.waitForCondition(`document.querySelector('${input}')?.value === ${JSON.stringify(text)}`);
        };
        const suffix = (page, text) =>
            page.waitForCondition(
                `(document.querySelector('${palette} .palette-suffix')?.textContent ?? "") === ${JSON.stringify(text)}`,
                5000,
                `completion suffix "${text}"`,
            );
        const narrowedAnswer = (page) => page.waitForCondition(
            `document.querySelector('${input}')?.placeholder === "Search YouTube…"
                && document.querySelectorAll('${palette} [role="option"]').length === 0`,
            5000,
            "empty narrowed provider answer",
        );
        const createStartPage = async (page) => {
            await page.callSnapshot(`(snapshot) => snapshot.send({
                $kind: "CreateSpace", workspaceId: snapshot.workspaceId, windowId: snapshot.windowId, spaceId: crypto.randomUUID()
            })`);
            await page.waitForSelector('.space-content-page.live .start-page input[role="combobox"]');
        };
        const options = `${palette} [role="option"]`;
        const secondOption = `document.querySelectorAll('${options}')[1]`;
        const selectedIndex = `(document.querySelector('${selected}')?.dataset.index ?? null)`;
        const betaTabs = `[...document.querySelectorAll('.space-page:not([aria-hidden]) .tab-row')]
            .filter((row) => row.textContent?.includes(${JSON.stringify(beta.host)})).length`;
        const renderedRows = `[...document.querySelectorAll('${options}')].map((row) => row.getAttribute("aria-label"))`;
        const height = `document.querySelector('${palette}').getBoundingClientRect().height`;
        const replaceText = (page, text) => page.evaluate(`(() => {
            const field = document.querySelector('${input}');
            field.setRangeText(${JSON.stringify(text)}, 0, field.value.length, "end");
            field.dispatchEvent(new InputEvent("input", { bubbles: true }));
        })()`);
        const assertNothingOpened = async (page) => {
            if ((await page.evaluate(betaTabs)) !== 0) throw new Error("The pending key opened the address");
        };
        const assertSuperseded = async (page, before) => {
            await page.waitForSelector(input);
            const after = await page.evaluate(`JSON.stringify({rows: ${renderedRows}, height: ${height}})`);
            if (after !== before) throw new Error("The pending edit changed the drawn rows or resized the card");
            if (await page.evaluate(`document.querySelector('${input}').hasAttribute("aria-activedescendant")`))
                throw new Error("A superseded row was announced as active");
            await assertNothingOpened(page);
        };
        const refuseBetaRank = (page) => page.callSnapshot(`(fixture) => fixture.reviseNextQuestion((question) => {
            if (question.text !== ${JSON.stringify(beta.url)} || !question.origin) return undefined;
            // The core refuses a rank whose source tab does not exist.
            return { ...question, origin: { ...question.origin, tabId: crypto.randomUUID() } };
        })`);
        const waitWithSupersededRows = async (page, refuse = false) => {
            await open(page);
            await type(page, known.host);
            await page.waitForSelector(`${input}[aria-activedescendant]`);
            await page.waitForCondition(
                `document.querySelector('${selected}')?.textContent.includes("${known.host}") && Boolean(${secondOption})`,
                5000,
                "the earlier answer and its second row",
            );
            await hold(page);
            const before = await page.evaluate(`JSON.stringify({rows: ${renderedRows}, height: ${height}})`);
            const point = await page.centerOf(secondOption, "the earlier answer's second row");
            if (refuse) await refuseBetaRank(page);
            await replaceText(page, beta.url);
            await waiting(page);
            await assertSuperseded(page, before);
            return { point, before };
        };
        const releaseSupersededRows = async (page) => {
            await release(page);
            await page.waitForCondition(
                `document.querySelector('${selected} .palette-row-detail')?.textContent === ${JSON.stringify(beta.url)}`,
                5000,
                "the new answer's default row",
            );
        };
        return [
            new PaletteScene("palette-opening-before-answer", ColorScheme.light, async (page) => {
                await this.restartInterface(page, ["paletteSnapshotFixture"]);
                const delayed = new URL(await page.evaluate("location.href"));
                delayed.searchParams.set("answerDelay", "150");
                await page.navigate(delayed.href);
                await page.waitForSelector('button[aria-label="Space Actions"]', 30_000);
                await page.callSnapshot(`(snapshot) => snapshot.send({ $kind: "SetSearchSuggestions", enabled: true })`);
                await this.clearPracticeTabs(page);
                await this.openFixtureTab(page, known.url, known.host);
                await this.openFixtureTab(page, alpha.url, alpha.host);
                for (const fixture of [known, alpha]) {
                    const row = this.sidebarTabLocator(fixture.host);
                    await page.waitForCondition(
                        `Boolean((${row})?.querySelector('img[src^="blob:"]'))`,
                        5000,
                        `the fixture icon for ${fixture.host}`,
                    );
                }
                await hold(page);
                await page.focusWindow();
                await page.press(KeySpec.ctrlT);
                await page.waitForSelector(input);
                await waiting(page);
            }),
            new PaletteScene("palette-continuation-matching", ColorScheme.light, async (page) => {
                await release(page);
                await open(page);
                await type(page, "youtube.");
                await suffix(page, "crest.test");
                await hold(page);
                await page.type("c");
                await suffix(page, "rest.test");
                await waiting(page);
            }),
            new PaletteScene("palette-continuation-past-end", ColorScheme.light, async (page) => {
                await page.type("rest.tests");
                await suffix(page, "");
            }),
            new PaletteScene("palette-continuation-deleted", ColorScheme.light, async (page) => {
                await page.press(KeySpec.backspace);
                await page.press(KeySpec.backspace);
                await suffix(page, "");
            }),
            new PaletteScene("palette-continuation-case", ColorScheme.light, async (page) => {
                await release(page);
                await open(page);
                await type(page, "youtube.");
                await suffix(page, "crest.test");
                await hold(page);
                await page.type("C");
                await suffix(page, "rest.test");
                await waiting(page);
            }),
            new PaletteScene("palette-tab-provider-over-completion", ColorScheme.light, async (page) => {
                await release(page);
                await open(page);
                await type(page, "youtube");
                await suffix(page, ".crest.test");
                await page.waitForSelector(`${palette} .palette-offer[title^="Press Tab to"]`);
            }),
            new PaletteScene("palette-provider-narrowed", ColorScheme.light, async (page) => {
                await page.press(KeySpec.tab);
                await narrowedAnswer(page);
                await page.waitForSelector(`${palette} [aria-label="Stop searching YouTube"]`);
            }),
            new PaletteScene("palette-provider-suggestions-resting-pointer", ColorScheme.light, async (page) => {
                await type(page, "crest fixture");
                await page.waitForSelector(selected);
                const point = await page.centerOf(`document.querySelector('${selected}')`, "local provider result");
                await page.client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
                await page.waitForCondition(`window.crestPaletteSnapshotFixture?.waiting === true`, 5000, "fixture reply held");
                await page.evaluate(`window.crestPaletteSnapshotFixture.release()`);
                await page.waitForCondition(
                    `[...document.querySelectorAll('${palette} [role="option"]')].some((row) => row.textContent.includes("crest fixture guide"))`,
                    5000,
                    "remote suggestions merged",
                );
            }),
            new PaletteScene("palette-tab-completion-over-provider-prefix", ColorScheme.light, async (page) => {
                await dismiss(page);
                await open(page);
                await type(page, "you");
                await suffix(page, "tube.crest.test");
                await page.waitForSelector(`${palette} .palette-offer[aria-label="Accept URL completion"]`);
                await page.press(KeySpec.tab);
                await page.waitForCondition(`document.querySelector('${input}')?.value.endsWith("${known.host}")`);
                await page.waitForSelector(`${input}[aria-activedescendant]`);
            }),
            new PaletteScene("palette-tab-scope", ColorScheme.light, async (page) => {
                await open(page);
                await type(page, "@history");
                await page.waitForSelector(`${palette} .palette-offer[aria-label="Search History"]`);
                await page.press(KeySpec.tab);
                await page.waitForSelector(`${input}[placeholder="Search History…"]`);
                await page.waitForSelector(`${input}[aria-activedescendant]`);
                await page.waitForCondition(
                    `(() => {
                        const titles = [...document.querySelectorAll('${palette} .palette-row-title')].map((row) => row.textContent);
                        return titles.includes("${alpha.host}") && titles.includes("${known.host}");
                    })()`,
                    5000,
                    "the scoped history answer",
                );
            }),
            new PaletteScene("palette-forget-history-row", ColorScheme.light, async (page) => {
                const previous = await page.evaluate(`document.querySelector('${selected} .palette-row-title')?.textContent`);
                await page.press(KeySpec.arrowDown);
                await page.waitForCondition(
                    `document.querySelector('${selected} .palette-row-title')?.textContent !== ${JSON.stringify(previous)}`,
                    5000,
                    "the second history row selected",
                );
                const title = await page.evaluate(`document.querySelector('${selected} .palette-row-title')?.textContent`);
                await page.press(KeySpec.shiftDelete);
                await page.waitForCondition(
                    `![...document.querySelectorAll('${palette} .palette-row-title')].some((row) => row.textContent === ${JSON.stringify(title)})`,
                    5000,
                    "history result removed",
                );
                await modifiers(page, false, false);
            }),
            new PaletteScene("palette-hold-control-opening", ColorScheme.light, async (page) => {
                await dismiss(page);
                await open(page);
                await type(page, beta.url);
                await page.waitForCondition(
                    `document.querySelector('${selected} .palette-row-detail')?.textContent === ${JSON.stringify(beta.url)}`,
                    5000,
                    "address row selected",
                );
                await modifiers(page, true, false);
                await this.waitForPaletteOpeningHint(page, "Open in Background");
            }),
            new PaletteScene("palette-hold-shift-opening", ColorScheme.light, async (page) => {
                await modifiers(page, false, true);
                await this.waitForPaletteOpeningHint(page, "Open in Split View");
            }),
            new PaletteScene("palette-return-while-answer-held", ColorScheme.light, async (page) => {
                await modifiers(page, false, false);
                await open(page);
                await type(page, known.host);
                await page.waitForCondition(
                    `document.querySelector('${selected}')?.textContent.includes("${known.host}")`,
                    5000,
                    "known address selected",
                );
                await hold(page);
                await page.evaluate(`document.querySelector('${input}').select()`);
                await type(page, beta.url);
                await waiting(page);
                await page.press(KeySpec.enter);
                // Capture the waiting key with the earlier rows still drawn.
                await delay(550);
            }),
            new PaletteScene("palette-tab-provider-preference-off", ColorScheme.light, async (page) => {
                await dismiss(page);
                await release(page);
                await page.focusWindow();
                await page.press(KeySpec.ctrlComma);
                await page.waitForSelector('[data-testid="settings"]');
                await this.selectSettingsNav(page, "Search");
                await this.toggleSettingsSwitch(page, "Tab to search providers");
                await page.waitForCondition(
                    `${this.settingsSwitchLocator("Tab to search providers")}?.getAttribute("aria-checked") === "false"`,
                    5000,
                    "Tab to search providers disabled",
                );
                await this.closeSettingsToTab(page, alpha.host);
                await open(page);
                await type(page, "youtube");
                await page.waitForSelector(`${palette} .palette-provider-chips`);
                await page.press(KeySpec.tab);
                await page.waitForCondition(
                    `(() => {
                        const field = document.querySelector('${input}');
                        const rows = document.querySelectorAll('${palette} [role="option"]');
                        return field?.placeholder === "Search YouTube…" ? rows.length === 0
                            : field?.value.endsWith("${known.host}") && field.hasAttribute("aria-activedescendant");
                    })()`,
                    5000,
                    "the settled result of Tab with provider shortcuts disabled",
                );
            }),
            new PaletteScene("palette-embedded-resting", ColorScheme.light, async (page) => {
                await dismiss(page);
                await createStartPage(page);
                await page.waitForCondition(`!document.querySelector(".space-content.moving, .space-pages.moving")`);
            }),
            new PaletteScene("palette-embedded-typed", ColorScheme.light, async (page) => {
                const field = '.space-content-page.live .start-page input[role="combobox"]';
                await page.clickSelector(field);
                await page.type("shortcuts");
                await page.waitForSelector('.space-content-page.live .start-page [role="option"]');
            }),
            new PaletteScene("palette-superseded-return", ColorScheme.light, async (page) => {
                await this.restartInterface(page, ["paletteSnapshotFixture"]);
                const delayed = new URL(await page.evaluate("location.href"));
                delayed.searchParams.set("answerDelay", "150");
                await page.navigate(delayed.href);
                await page.waitForSelector('button[aria-label="Space Actions"]', 30_000);
                await this.openFixtureTab(page, known.url, known.host);
                await this.openFixtureTab(page, alpha.url, alpha.host);
                const { before } = await waitWithSupersededRows(page);
                await page.press(KeySpec.enter);
                await delay(350);
                await assertSuperseded(page, before);
                await delay(1150);
                await assertSuperseded(page, before);
                await release(page);
                await page.waitForCondition(
                    `${betaTabs} === 1 && !document.querySelector('${palette}')`, 5000, "the held address opened once",
                );
                await page.waitForSelector(`iframe.page-frame[src="${beta.url}"]`);
                await page.waitUntilIdle();
                if ((await page.evaluate(betaTabs)) !== 1) throw new Error("The held address opened more than once");
                await page.callSnapshot(`async (snapshot) => {
                    const spaceId = snapshot.window().shownSpaceId;
                    const { workspaceId, windowId } = snapshot;
                    const tabs = snapshot.space(spaceId).tabs;
                    const tabId = tabs.find((tab) => tab.url === ${JSON.stringify(beta.url)}).id;
                    const returnTabId = tabs.find((tab) => tab.url === ${JSON.stringify(alpha.url)}).id;
                    await snapshot.send({ $kind: "CloseTab", workspaceId, windowId, spaceId, tabId, returnTabId });
                }`);
                await page.waitForCondition(`${betaTabs} === 0`, 5000, "the opened tab closed");
            }),
            new PaletteScene("palette-superseded-return-edited", ColorScheme.light, async (page) => {
                await waitWithSupersededRows(page);
                await page.press(KeySpec.enter);
                const gamma = OfflineFixtures.pages[2];
                await replaceText(page, gamma.url);
                await page.evaluate(`window.crestAnswerDelay.release(); window.crestAnswerDelay.hold()`);
                await waiting(page);
                await assertNothingOpened(page);
                await release(page);
                await page.waitForCondition(
                    `document.querySelector('${selected} .palette-row-detail')?.textContent === ${JSON.stringify(gamma.url)}`,
                    5000,
                    "the answer to the newer edit",
                );
                await assertNothingOpened(page);
                if (await page.evaluate(`Boolean(${this.sidebarTabLocator(gamma.host)})`))
                    throw new Error("The held key opened the newer edit");
            }),
            new PaletteScene("palette-superseded-return-closed", ColorScheme.light, async (page) => {
                await waitWithSupersededRows(page);
                await page.press(KeySpec.enter);
                await dismiss(page);
                await release(page);
                // Give any unintended commit time to cross the delayed bridge.
                await delay(350);
                await page.waitUntilIdle();
                await assertNothingOpened(page);
            }),
            new PaletteScene("palette-superseded-return-refused", ColorScheme.light, async (page) => {
                await waitWithSupersededRows(page, true);
                await page.press(KeySpec.enter);
                await release(page);
                await page.waitForCondition(
                    `!document.querySelector('${options}') && Boolean(document.querySelector('${input}'))`,
                    5000,
                    "the refused answer cleared the rows",
                );
                await replaceText(page, known.host);
                await page.waitForCondition(
                    `document.querySelector('${selected}')?.textContent.includes(${JSON.stringify(known.host)})`,
                    5000,
                    "the palette answered the next edit",
                );
                await assertNothingOpened(page);
            }),
            new PaletteScene("palette-superseded-click", ColorScheme.light, async (page) => {
                const { point } = await waitWithSupersededRows(page);
                const before = await page.evaluate(selectedIndex);
                await page.client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
                await page.clickPoint(point.x, point.y);
                await page.waitForSelector(input);
                if ((await page.evaluate(selectedIndex)) !== before)
                    throw new Error("The pointer selected a row from the superseded answer");
            }),
            new PaletteScene("palette-superseded-arrows", ColorScheme.light, async (page) => {
                await releaseSupersededRows(page);
                await waitWithSupersededRows(page);
                const before = await page.evaluate(selectedIndex);
                await page.press(KeySpec.arrowDown);
                if ((await page.evaluate(selectedIndex)) !== before)
                    throw new Error("Down selected a row from the superseded answer");
                await delay(350);
            }),
            new PaletteScene("palette-embedded-swipe-preview", ColorScheme.light, async (page) => {
                await release(page);
                await page.waitForCondition(`${selectedIndex} === "1"`, 5000, "Down moved on the current answer");
                await this.restartInterface(page, ["paletteSnapshotFixture"]);
                await this.openFixtureTab(page, known.url, known.host);
                await this.openFixtureTab(page, alpha.url, alpha.host);
                await createStartPage(page);
                const field = '.space-content-page.live .start-page input[role="combobox"]';
                const gamma = OfflineFixtures.pages[2];
                await page.evaluate(`document.querySelector('${field}').select()`);
                await page.type(gamma.url);
                await page.waitForCondition(
                    `document.querySelector('.space-content-page.live .start-page [aria-selected="true"]')?.textContent.includes("${gamma.host}")`,
                    5000,
                    "the Start Page's address result",
                );
                await page.press(KeySpec.enter);
                await page.waitForSelector(`iframe.page-frame[src="${gamma.url}"]`);
                await this.openFixtureTab(page, beta.url, beta.host);
                await page.focusWindow();
                await page.press(KeySpec.altOne);
                await page.waitForCondition(
                    `Boolean(${this.sidebarTabLocator(alpha.host)}) && !document.querySelector(".space-pages.moving")`,
                    10000,
                    "first Space at rest",
                );
                await page.callSnapshot(`async (snapshot) => {
                    const page = snapshot.pages().find((candidate) => candidate.live.url === ${JSON.stringify(beta.url)});
                    if (page) await snapshot.send({ $kind: "ReleasePage", pageId: page.id, keepsState: true });
                }`);
                const neighbor = '.space-content-page[aria-hidden="true"][inert] .start-page';
                await page.waitForSelector(`${neighbor} [role="option"]`);
                await page.waitUntilIdle();
                const width = await page.evaluate('document.querySelector(".space-pages").getBoundingClientRect().width');
                await page.evaluate(`window.crestPaletteSnapshotFixture.holdSwipe(${width * 0.65})`);
                await page.waitForSelector(`.space-content.moving ${neighbor}`);
            }),
        ];
    }

    /**
     * Sidebar facts and selection, in fresh bridge sessions so residency and
     * selection from the other scenes cannot affect the results.
     */
    sidebarFactScenes() {
        const live = ".space-page:not([aria-hidden])";
        const current = `${live} .current-tabs`;
        const row = (title) =>
            `[...document.querySelectorAll('${live} .tab-row')].find((row) => row.querySelector(".row-title")?.textContent === ${JSON.stringify(title)})`;
        const tabRow = (id) => `document.querySelector('${live} .tab-row[data-row="${id}"]')`;
        const folder = (id) => `document.querySelector('${live} [data-folder="${id}"]')`;
        const clear = `document.querySelector('${current} [data-testid="clear-current-tabs"]')`;
        const marks = `document.querySelectorAll('${live} .unit-selected').length`;
        const split = `document.querySelector('${live} .split-card')`;
        const alt = new KeySpec("Alt", "AltLeft", 0x12, 1);
        const ctrlA = new KeySpec("a", "KeyA", 0x41, 2);
        const shiftDown = new KeySpec("ArrowDown", "ArrowDown", 0x28, 8);
        const shiftUp = new KeySpec("ArrowUp", "ArrowUp", 0x26, 8);
        const ids = Array.from({ length: 40 }, (_, index) => `872ae020-46a9-445f-aba8-${String(index).padStart(12, "0")}`);
        const [spaceId, outer, inner, resident, cold, shown, group, groupTab, first, second, third, fourth, last] = ids;
        const currentPlacement = { tag: 2 };
        const send = (page, intents) =>
            page.callSnapshot(`async (snapshot) => {
                const { workspaceId, windowId } = snapshot;
                for (const intent of ${JSON.stringify(intents)}) {
                    await snapshot.send({workspaceId, windowId, spaceId: ${JSON.stringify(spaceId)}, ...intent});
                }
                return true;
            }`);
        const tab = (tabId, host, options = {}) => ({
            $kind: "OpenTab",
            tabId,
            content: { address: `https://${host}.crest.test/`, view: null, title: host },
            placement: currentPlacement,
            afterTabId: null,
            shows: false,
            placesAsNewTab: false,
            savesInSavedFolder: false,
            ...options,
        });
        const openFolder = (folderId, title, tabIds, parentId = null, isGroup = false) => ({
            $kind: "CreateFolder",
            folderId,
            title,
            tabIds,
            parentId,
            placement: currentPlacement,
            color: null,
            symbol: null,
            leavesSplits: false,
            isGroup,
        });
        const activate = (tabId) => ({ $kind: "ShowTab", tabId });
        const join = (tabId, targetTabId) => ({ $kind: "JoinSplit", tabId, targetTabId, index: null });
        const chooseIcon = (tabId, emoji) => ({ $kind: "ChooseTabIcon", tabId, mode: { tag: 2 }, emoji, accent: null });
        const settled = async (page, expression, label) => {
            await page.waitForCondition(expression, 10_000, label);
            await page.waitUntilIdle();
        };
        const fresh = async (page) => {
            await this.restartInterface(page, []);
            await send(page, [{ $kind: "CreateSpace", spaceId }]);
            await settled(
                page,
                `Boolean(document.querySelector('[data-space-content="${spaceId}"].live')) &&
                    !document.querySelector('.space-page[aria-hidden], .space-content-page[aria-hidden]')`,
                "fixture Space shown and the pager finished",
            );
        };
        const scene = (name, arrange) => new Scene(`sidebar-${name}`, ColorScheme.light, arrange);
        const altHeld = (page, held) =>
            page.client.send("Input.dispatchKeyEvent", {
                type: held ? "rawKeyDown" : "keyUp",
                key: alt.key,
                code: alt.code,
                windowsVirtualKeyCode: alt.virtualKeyCode,
                modifiers: held ? alt.modifiers : 0,
            });
        const clickTab = async (page, id, title) => {
            await page.clickElement(tabRow(id), title);
            await settled(page, `(${tabRow(id)})?.classList.contains("selected")`, `${title} shown`);
        };
        const controlClick = async (page, locator, title, shift = false) => {
            const point = await page.centerOf(locator, title);
            // Native Mac Ctrl-click also sends a contextmenu event. The Windows
            // sidebar receives the modified press and click without that event.
            await page.evaluate(`window.addEventListener("contextmenu", window.snapshotControlClick =
                (event) => event.stopImmediatePropagation(), true)`);
            try {
                await page.clickPoint(point.x, point.y, "left", shift ? 10 : 2);
            } finally {
                await page.evaluate(`window.removeEventListener("contextmenu", window.snapshotControlClick, true);
                    delete window.snapshotControlClick;`);
            }
        };
        const columnRow = ".space-content-page.live .page-columns";
        const handle = `document.querySelector('${columnRow} .split-divider-handle')`;
        const columns = `[...document.querySelectorAll('${columnRow} > .page-column')]`;
        const splitFixture = async (page, count) => {
            await fresh(page);
            const members = [first, second, third, fourth].slice(0, count);
            await send(page, [
                ...members.map((id, index) => tab(id, ["alpha", "beta", "gamma", "delta"][index])),
                ...members.slice(1).map((id) => join(id, first)),
                activate(first),
            ]);
            await settled(page, `${columns}.length === ${count} && Boolean(${handle})`, `${count} split columns shown`);
            return members;
        };
        const dragBetween = async (page, from, to, held = false, inset = 3) => {
            const source = await page.centerOf(from, "lift source");
            const target = await page.boundsOf(to, "lift destination");
            const point = { x: target.left + target.width / 4, y: target.top + inset };
            if (held) await page.holdDragPoints(source.x, source.y, point.x, point.y);
            else await page.dragPoints(source.x, source.y, point.x, point.y);
            return point;
        };
        const openFind = async (page, flags) => {
            await this.restartInterface(page, flags);
            await send(page, [
                { $kind: "CreateSpace", spaceId },
                tab(first, "find-fixture", { shows: true }),
            ]);
            await settled(page, `Boolean(document.querySelector(".space-content-page.live iframe.page-frame"))`, "hosted page");
            await page.waitForCondition(
                `globalThis.crestSessionSnapshotFixture.pages().some((page) =>
                    page.live.url === "https://find-fixture.crest.test/")`,
                10_000, "the Find fixture's document committed",
            );
            await page.focusWindow();
            await page.press(KeySpec.ctrlF);
            await settled(page, `document.activeElement?.matches(".find-bar input")`, "find field focused");
        };
        const findResult = `document.querySelector('[data-testid="find-result"]')`;
        const completeFind = async (page, matches, activeMatch) => {
            await page.type("notes");
            await page.waitForCondition(`(${findResult})?.textContent.trim() === "Searching"`, 10_000, "search in flight");
            const completed = await page.evaluate(`globalThis.crestFindSnapshotFixture.complete(${matches}, ${activeMatch})`);
            if (!completed) throw new Error("The Find fixture had no search to complete.");
        };
        let heldPoint;

        return [
            scene("lift-mixed-pin-folder-held", async (page) => {
                await fresh(page);
                await send(page, [
                    tab(first, "pinned", { placement: { tag: 0 } }),
                    tab(second, "inside"),
                    tab(third, "destination"),
                    openFolder(outer, "Lifted folder", [second]),
                    activate(third),
                ]);
                const pin = `document.querySelector('${live} .pinned-tile[data-row="${first}"]')`;
                await controlClick(page, pin, "pinned");
                await controlClick(page, folder(outer), "Lifted folder");
                await settled(page, `${marks} === 2`, "the pin and the folder picked");
                heldPoint = await dragBetween(page, folder(outer), tabRow(third), true);
                await settled(
                    page,
                    `Boolean(document.querySelector(".lift-preview")) && !(${pin})?.classList.contains("unit-selected")`,
                    "the lifted folder and released pinned pick",
                );
            }),
            scene("lift-mixed-pin-folder-cancelled", async (page) => {
                await page.press(KeySpec.escape);
                await page.releasePoint(heldPoint.x, heldPoint.y);
                await settled(page, `Boolean(${folder(outer)}) && !document.querySelector(".lift-preview")`, "folder returned");
            }),
            scene("lift-pinned-reorder", async (page) => {
                await fresh(page);
                await send(page, [first, second, third].map((id, index) =>
                    tab(id, ["left", "middle", "right"][index], { placement: { tag: 0 } })));
                const tiles = `[...document.querySelectorAll('${live} .pinned-tile')]`;
                await dragBetween(page, `${tiles}.at(-1)`, `${tiles}[0]`);
                await settled(page, `${tiles}[0]?.dataset.row === "${third}"`, "right pin moved left");
            }),
            scene("lift-release-before-answer", async (page) => {
                await this.restartInterface(page, [["answerDelay", "150"]]);
                await send(page, [
                    { $kind: "CreateSpace", spaceId },
                    tab(second, "lifted"),
                    tab(first, "anchor"),
                    activate(first),
                ]);
                await settled(
                    page,
                    `document.querySelector('${current} .tab-row')?.dataset.row === "${first}" &&
                        Boolean(${tabRow(second)}) && Boolean(document.querySelector('[data-space-content="${spaceId}"].live'))`,
                    "lift and anchor rows in the shown Space",
                );
                await page.evaluate("globalThis.crestAnswerDelay.hold()");
                try {
                    // The disappearing source can also pull the Current list
                    // up by its seam spacing. Stay above the anchor's centre.
                    await dragBetween(page, tabRow(second), tabRow(first), false, -4);
                    await settled(
                        page,
                        `Boolean(document.querySelector(".lift-preview")) && globalThis.crestAnswerDelay.heldAnswers > 0`,
                        "released lift retained while preparation is held",
                    );
                } finally {
                    await page.evaluate("globalThis.crestAnswerDelay.release()");
                }
                await settled(
                    page,
                    `!document.querySelector(".lift-preview") &&
                        document.querySelector('${current} .tab-row')?.dataset.row === "${second}"`,
                    "the released lift landed before its anchor",
                );
            }),
            ...[2, 3, 4].map((count) => scene(`split-widths-${count}`, async (page) => {
                const members = await splitFixture(page, count);
                const leading = count === 2 ? 0.62 : 0.5;
                await page.callSnapshot(`async (snapshot) => {
                    const shown = snapshot.window().cards.find((cards) => cards.spaceId === ${JSON.stringify(spaceId)});
                    await snapshot.send({$kind: "ResizeSplitColumns", windowId: snapshot.windowId, groupId: shown.splitGroupId,
                        expectedMembers: shown.tabIds, shares: ${JSON.stringify([leading, ...members.slice(1).map(() => (1 - leading) / (count - 1))])}});
                }`);
                await settled(page, `${columns}[0].offsetWidth > ${columns}[1].offsetWidth`, "settled unequal shares");
            })),
            scene("split-floor-resize", async (page) => {
                const point = await page.centerOf(handle, "first split divider");
                await page.dragPoints(point.x, point.y, point.x - 56, point.y);
                await page.waitUntilIdle();
            }),
            scene("split-cancelled-resize", async (page) => {
                const point = await page.centerOf(handle, "first split divider");
                const to = point.x - 40;
                await page.holdDragPoints(point.x, point.y, to, point.y);
                await page.evaluate(`(() => {
                    const divider = document.querySelector(".split-divider-handle.active");
                    divider.dispatchEvent(new PointerEvent("pointercancel", {bubbles: true, pointerId: 1}));
                })()`);
                await page.releasePoint(to, point.y);
                await settled(page, `!document.querySelector(".split-divider-handle.active")`, "cancelled resize ended");
            }),
            scene("split-membership-after-resize", async (page) => {
                await send(page, [{ $kind: "LeaveSplit", tabId: fourth }]);
                await settled(page, `${columns}.length === 3`, "three remaining split columns");
            }),
            scene("split-clipped", async (page) => {
                await splitFixture(page, 4);
                await page.client.send("Emulation.setDeviceMetricsOverride", {
                    width: 820, height: 900, deviceScaleFactor: 1, mobile: false,
                });
                await settled(page, `innerWidth === 820 && ${columns}.length === 4 &&
                    ${columns}.every((column) => column.offsetWidth >= 240)`, "four minimum-width columns clipped");
            }),
            scene("find-unsupported", async (page) => {
                await page.client.send("Emulation.setDeviceMetricsOverride", {
                    width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
                });
                await openFind(page, []);
                await page.type("notes");
                await settled(page, `document.querySelector(".find-bar input")?.value === "notes" &&
                    /No match|Find unavailable/i.test(document.querySelector('[data-testid="find-result"]')?.textContent ?? "")`,
                    "unsupported engine settled the search");
            }),
            ...[
                ["zero", 0, 0, /^No match$/],
                ["uncounted", null, 0, /^(No match|Match found)$/],
                ["counted", 12, 3, /^3 of 12$/],
            ].map(([name, matches, active, reading]) => scene(`find-completed-${name}`, async (page) => {
                await openFind(page, ["findSnapshotFixture"]);
                await completeFind(page, matches, active);
                await settled(
                    page,
                    `${reading}.test((${findResult})?.textContent.trim() ?? "")`,
                    `completed search with ${name} matches`,
                );
            })),
            scene("closed-nested-resident", async (page) => {
                await fresh(page);
                await send(page, [
                    tab(resident, "resident"),
                    tab(cold, "cold"),
                    tab(shown, "outside"),
                    tab(groupTab, "grouped"),
                    openFolder(outer, "Outer folder", [resident, cold]),
                    openFolder(inner, "Nested folder", [resident], outer),
                    openFolder(group, "Group", [groupTab], null, true),
                ]);
                await clickTab(page, resident, "resident");
                await clickTab(page, shown, "outside");
                await page.clickElement(folder(outer), "Outer folder");
                await settled(page, `(${folder(outer)})?.dataset.collapsed === "true"`, "outer folder closed");
            }),
            scene("closed-folder-shown-change", async (page) => {
                await send(page, [activate(cold)]);
                await settled(page, `Boolean(${row("cold.crest.test")})`, "cold tab shown inside closed folder");
            }),
            scene("closed-group-shown", async (page) => {
                await clickTab(page, groupTab, "grouped");
                await page.clickElement(folder(group), "Group");
                await settled(page, `(${folder(group)})?.dataset.collapsed === "true"`, "group closed with its tab shown");
            }),
            scene("selection-plain-press", async (page) => {
                await fresh(page);
                await send(page, [
                    tab(first, "first"),
                    tab(resident, "filed", { afterTabId: first }),
                    tab(second, "second", { afterTabId: resident }),
                    tab(third, "third", { afterTabId: second }),
                    tab(last, "last", { afterTabId: third }),
                    chooseIcon(second, "🍋"),
                    chooseIcon(third, "🥝"),
                    openFolder(outer, "Range folder", [resident]),
                    join(third, second),
                ]);
                await settled(page, `Boolean(${split})`, "split in the range");
                await clickTab(page, first, "first");
                await settled(page, `${marks} === 0`, "plain press selects quietly");
            }),
            scene("selection-shift-range", async (page) => {
                await page.shiftClickElement(row("last"), "last");
                await settled(page, `${marks} >= 4`, "range covers the folder and split");
            }),
            scene("selection-control-toggle", async (page) => {
                await controlClick(page, tabRow(last), "last");
                await settled(page, `(${tabRow(last)})?.getAttribute("aria-selected") === "false" &&
                    (${tabRow(first)})?.getAttribute("aria-selected") === "true"`, "only the last tab toggled off");
            }),
            scene("selection-select-all", async (page) => {
                await page.press(ctrlA);
                await settled(page, `(${row("last")})?.getAttribute("aria-selected") === "true"`, "all rows selected");
            }),
            scene("selection-shift-arrow-extend", async (page) => {
                await page.press(KeySpec.escape);
                await page.clickElement(row("first.crest.test"), "first");
                await page.press(shiftDown);
                await page.press(shiftDown);
                await page.press(shiftDown);
                await settled(page, `(${split})?.classList.contains("unit-selected")`, "range extended to the split");
            }),
            scene("selection-shift-arrow-reverse", async (page) => {
                await page.press(shiftUp);
                await settled(page, `!(${split})?.classList.contains("unit-selected") && ${marks} >= 2`, "range reversed off the split");
            }),
            scene("selection-escape", async (page) => {
                await page.press(KeySpec.escape);
                await settled(page, `${marks} === 0`, "selection dismissed");
            }),
            scene("selection-partial-split", async (page) => {
                await controlClick(page, tabRow(first), "first");
                await controlClick(page, tabRow(last), "last");
                await controlClick(page, tabRow(last), "last", true);
                await send(page, [join(first, second)]);
                await settled(page, `(${split})?.querySelectorAll(".tab-row").length === 3`, "split membership changed");
                await page.press(shiftDown);
                await page.waitUntilIdle();
            }),
            scene("clear-start-page", async (page) => {
                await send(page, [
                    { $kind: "ClearCurrentTabs", clearId: ids[24], keepsShownTab: false },
                    { $kind: "ShowStartPage", tabId: ids[25], outsideSplits: true, placesAsNewTab: false },
                ]);
                await settled(
                    page,
                    `document.querySelector(".address-summary .address-domain")?.classList.contains("placeholder") &&
                        !document.querySelector('${current} .tab-row')`,
                    "only the Start Page remains in Current",
                );
                await page.pointAt(`document.querySelector('${current} .new-tab-row')`, "New Tab");
                await settled(page, `!(${clear})`, "no Clear on the Start Page");
            }),
            scene("clear-listed-tab-and-start-page", async (page) => {
                await send(page, [tab(shown, "only", { shows: true })]);
                await settled(page, `(${tabRow(shown)})?.classList.contains("selected")`, "listed tab shown beside the Start Page");
            }),
            scene("clear-one-tab", async (page) => {
                const startPageId = await page.callSnapshot(`(snapshot) =>
                    snapshot.space(${JSON.stringify(spaceId)}).tabs.find((tab) => tab.surface.name === "startPage")?.id ?? null`);
                if (startPageId) await send(page, [{ $kind: "CloseTab", returnTabId: null, tabId: startPageId }]);
                await settled(page, `!(${clear}) && Boolean(${row("only.crest.test")})`, "no Clear for the only listed tab");
            }),
            scene("clear-several-tabs", async (page) => {
                await send(page, [tab(last, "another")]);
                await settled(page, `(${clear})?.getAttribute("aria-label") === "Clear Other Tabs"`, "Clear Others with several tabs");
            }),
            scene("clear-alt-held", async (page) => {
                await altHeld(page, true);
                await settled(page, `(${clear})?.getAttribute("aria-label") === "Clear All Tabs"`, "Clear All with Alt held");
            }),
            ...[
                ["host-case-port", "https://WWW.Example.COM:443/a%20b?x=%2F#x"],
                ["unicode-host", "https://bücher.example/é"],
                ["idna-host", "https://xn--bcher-kva.example/a"],
                ["dot-segments", "https://example.org/a/../b"],
                ["scheme-relative", "//www.example.org/p"],
                ["ipv6-port", "https://[::1]:443/"],
                ["www-host", "https://www.example.org/"],
                ["escaped-path", "https://example.org/a%20b#frag%20x"],
                ["preview-port", "https://example.org:8181/a"],
            ].map(([name, address], index) =>
                scene(`address-${name}`, async (page) => {
                    if (index === 0) {
                        await altHeld(page, false);
                        await fresh(page);
                    }
                    const tabId = ids[13 + index];
                    if (name === "scheme-relative") {
                        // A scheme-relative spelling arrived in the stored tab. Hold its first
                        // navigation so the field keeps showing the tab's spelling for capture.
                        await page.callSnapshot(`(fixture) => fixture.skipNextIntent((intent) =>
                            intent.$kind === "Navigate" && intent.input === ${JSON.stringify(address)})`);
                    }
                    await send(page, [tab(tabId, name, { content: { address, view: null, title: name }, shows: true })]);
                    await settled(
                        page,
                        `Boolean(document.querySelector('${live} [data-row="${tabId}"].selected')) &&
                            document.querySelector('.address-summary')?.getAttribute("aria-label") === ${JSON.stringify(`Address, ${address}`)}`,
                        `row and address for ${name}`,
                    );
                }),
            ),
            scene("address-port-preview", async (page) => {
                const tabId = ids[21];
                await send(page, [activate(ids[20])]);
                await page.pointAt(`document.querySelector('${live} [data-row="${tabId}"]')`, "tab with a port");
                await page.waitForSelector(".tab-preview .tab-preview-site");
                await page.waitUntilIdle();
            }),
            ...[first, second, third, fourth].map((tabId, index) =>
                scene(`four-member-deck-${index + 1}`, async (page) => {
                    if (index === 0) {
                        await fresh(page);
                        await send(page, [
                            tab(first, "alpha"),
                            tab(second, "beta"),
                            tab(third, "gamma"),
                            tab(fourth, "delta"),
                            chooseIcon(first, "🍎"),
                            chooseIcon(second, "🍋"),
                            chooseIcon(third, "🥝"),
                            chooseIcon(fourth, "🍇"),
                            join(second, first),
                            join(third, first),
                            join(fourth, first),
                        ]);
                    }
                    await send(page, [activate(tabId)]);
                    await settled(
                        page,
                        `(${split})?.querySelectorAll(".tab-row").length === 4 &&
                            (${split})?.querySelectorAll(".split-deck > *").length === 3 &&
                            (${split})?.querySelector(".tab-row.selected")?.textContent?.includes(${JSON.stringify(["alpha", "beta", "gamma", "delta"][index])})`,
                        `member ${index + 1} focused and three icons drawn`,
                    );
                    await page.evaluate(`Promise.all(document.querySelector(".split-deck")
                        .getAnimations({subtree: true}).map((animation) => animation.finished))`);
                    await page.waitUntilIdle();
                }),
            ),
            scene("space-picker-group-outline", async (page) => {
                await fresh(page);
                const [left, right] = ids.slice(22, 24);
                await send(page, [
                    { $kind: "CreateSpace", spaceId: left },
                    { $kind: "CreateSpace", spaceId: right },
                    { $kind: "JoinSpace", spaceId: left, groupSpaceId: spaceId },
                    { $kind: "JoinSpace", spaceId: right, groupSpaceId: spaceId },
                ]);
                await settled(
                    page,
                    `document.querySelectorAll(".space-strip .space-segment").length === 4 &&
                        Boolean(document.querySelector(".space-strip .space-picker-outline"))`,
                    "group of three Spaces and one outside it",
                );
            }),
        ];
    }

    /**
     * Scenes that pin the Getting Started guide: opening in light and dark, each chapter, each
     * lesson before and after its button, a lesson completed by hand through the practice sidebar,
     * the Split View chapter's split and card movement, and starting over.
     */
    guideScenes() {
        const guide = '[data-testid="getting-started"]';
        const practice = `${guide} [data-testid="practice-window"]`;
        const pinnedCount = `document.querySelectorAll('${practice} .pinned-tile').length`;
        const savedTab = (title) =>
            `[...document.querySelectorAll('${practice} [data-list-section="saved"] .tab-row')].some((el) => el.textContent?.includes(${JSON.stringify(title)}))`;
        const currentTabCount = `document.querySelectorAll('${practice} [data-list-section="current"] .tab-row').length`;
        const folderNamed = (title) =>
            `[...document.querySelectorAll('${practice} .folder-row')].some((el) => el.textContent?.includes(${JSON.stringify(title)}))`;
        const folderCount = `document.querySelectorAll('${practice} .folder-row').length`;
        const practiceTabNamed = (title) =>
            `[...document.querySelectorAll('${practice} .tab-row')].find((el) => el.textContent?.includes(${JSON.stringify(title)}))`;
        const settledStage = `(() => {
            const stage = document.querySelector('${guide} .guide-stage');
            return Boolean(stage) && stage.getAnimations({ subtree: true }).length === 0;
        })()`;
        return [
            new Scene("guide-open-light", ColorScheme.light, async (page) => {
                await this.restartInterface(page, ["setup"]);
                await page.waitForSelector('.setup-landing [data-testid="setup-step-home"]', 10_000);
                await page.waitUntilIdle();
                await page.clickSelector('.setup-landing [data-testid="setup-step-home"]');
                await page.waitForSelector('[data-testid="setup-start-browsing"]', 10_000);
                await page.waitUntilIdle();
                await page.clickSelector('[data-testid="setup-start-browsing"]');
                await page.waitForCondition(
                    `!document.querySelector(".setup-window") && Boolean(document.querySelector('${practice} .tab-row')) && ${pinnedCount} === 1 && ${currentTabCount} === 3`,
                    15_000,
                    "Getting Started open with practice tabs",
                );
                await page.waitForCondition(settledStage, 10_000, "guide stage settled");
                await page.waitUntilIdle();
            }),

            new Scene("guide-open-dark", ColorScheme.dark, async (page) => {
                await page.setColorScheme(ColorScheme.dark);
                await page.waitForCondition(
                    `document.documentElement.dataset.appearance === "dark"`,
                    10_000,
                    "dark colour scheme",
                );
                await page.waitUntilIdle();
            }),

            new Scene("guide-lesson-pin-after", ColorScheme.light, async (page) => {
                await page.setColorScheme(ColorScheme.light);
                await page.waitForCondition(
                    `document.documentElement.dataset.appearance === "light"`,
                    10_000,
                    "light colour scheme",
                );
                await page.clickSelector('[data-testid="guide-pin"]');
                await page.waitForCondition(`${pinnedCount} === 2`, 10_000, "Gmail pinned in practice");
                await page.waitUntilIdle();
            }),

            new Scene("guide-lesson-save-before", ColorScheme.light, async (page) => {
                await page.clickSelector('[data-testid="guide-next-lesson"]');
                await page.waitForSelector('[data-testid="guide-save"]', 10_000);
                await page.waitUntilIdle();
            }),

            new Scene("guide-lesson-save-after", ColorScheme.light, async (page) => {
                await page.clickSelector('[data-testid="guide-save"]');
                await page.waitForCondition(savedTab("A weekend away"), 10_000, "A weekend away saved in practice");
                await page.waitUntilIdle();
            }),

            new Scene("guide-lesson-folders-before", ColorScheme.light, async (page) => {
                await page.clickSelector('[data-testid="guide-next-lesson"]');
                await page.waitForSelector('[data-testid="guide-add-folder"]', 10_000);
                await page.waitUntilIdle();
            }),

            new Scene("guide-lesson-folders-add", ColorScheme.light, async (page) => {
                await page.clickSelector('[data-testid="guide-add-folder"]');
                await page.waitForCondition(folderNamed("Weekends"), 10_000, "Weekends folder created");
                await page.waitUntilIdle();
            }),

            new Scene("guide-lesson-folders-nest", ColorScheme.light, async (page) => {
                await page.clickSelector('[data-testid="guide-nest-folder"]');
                await page.waitForCondition(folderNamed("Ideas"), 10_000, "Ideas nested folder created");
                await page.waitUntilIdle();
            }),

            new Scene("guide-lesson-clear-before", ColorScheme.light, async (page) => {
                await page.clickSelector('[data-testid="guide-next-lesson"]');
                await page.waitForSelector(`${guide} .guide-hint`, 10_000);
                await page.waitUntilIdle();
            }),

            new Scene("guide-reset", ColorScheme.light, async (page) => {
                await page.clickSelector('[data-testid="guide-reset"]');
                await page.waitForCondition(
                    `Boolean(document.querySelector('[data-testid="guide-pin"]')) && ${pinnedCount} === 1 && ${folderCount} === 0 && ${currentTabCount} === 3`,
                    10_000,
                    "practice reset to initial state",
                );
                await page.waitUntilIdle();
            }),

            new Scene("guide-lesson-pin-by-hand", ColorScheme.light, async (page) => {
                await page.rightClickElement(practiceTabNamed("Gmail"), "Gmail in practice sidebar");
                await page.waitForMenu(1, 10_000);
                await page.clickMenuItem("Pin Tab");
                await page.waitForCondition(
                    `!document.querySelector('[role="menu"]') && ${pinnedCount} === 2`,
                    10_000,
                    "Gmail pinned by hand in practice sidebar",
                );
                await page.waitUntilIdle();
            }),

            new Scene("guide-lesson-clear-after", ColorScheme.light, async (page) => {
                for (let step = 0; step < 3; step += 1) {
                    await page.clickSelector('[data-testid="guide-next-lesson"]');
                    await page.waitUntilIdle();
                }
                await page.waitForSelector(`${guide} .guide-hint`, 10_000);
                await page.clickElement(practiceTabNamed("A weekend away"), "A weekend away in practice sidebar");
                await page.waitUntilIdle();
                await page.pointAt(`document.querySelector('${practice} .space-page')`, "practice sidebar page");
                await page.waitForCondition(
                    `(() => {
                        const button = document.querySelector('${practice} [data-testid="clear-current-tabs"]');
                        return Boolean(button) && button.getBoundingClientRect().width > 0;
                    })()`,
                    10_000,
                    "Clear button visible in practice sidebar",
                );
                await page.clickSelector(`${practice} [data-testid="clear-current-tabs"]`);
                await page.waitForCondition(`${currentTabCount} === 1`, 10_000, "other open tabs cleared in practice");
                await page.pointAt(`document.querySelector('${guide} .guide-masthead')`, "guide masthead");
                await page.waitUntilIdle();
            }),

            new Scene("guide-chapter-split-before", ColorScheme.light, async (page) => {
                await page.clickSelector('[data-testid="guide-chapter-splitView"]');
                await page.waitForSelector('[data-testid="guide-make-split"]', 10_000);
                await page.waitForCondition(
                    `!document.querySelector('${guide} .guide-instructions') && ${pinnedCount} === 1 && ${currentTabCount} === 3`,
                    10_000,
                    "Split View chapter with fresh practice",
                );
                await page.waitForCondition(settledStage, 10_000, "Split View stage settled");
                await page.waitUntilIdle();
            }),

            new Scene("guide-chapter-split-after", ColorScheme.light, async (page) => {
                await page.clickSelector('[data-testid="guide-make-split"]');
                await page.waitForCondition(
                    `document.querySelectorAll('${practice} .practice-document').length === 2 && Boolean(document.querySelector('[data-testid="guide-move-left"]'))`,
                    10_000,
                    "Split View with two practice cards",
                );
                await page.waitUntilIdle();
            }),

            new Scene("guide-chapter-split-moved", ColorScheme.light, async (page) => {
                await page.clickSelector('[data-testid="guide-move-left"]');
                await page.waitForCondition(
                    `document.querySelector('[data-testid="guide-move-left"]')?.disabled === true && document.querySelector('[data-testid="guide-move-right"]')?.disabled === false`,
                    10_000,
                    "Packing list card moved left in split",
                );
                await page.waitUntilIdle();
            }),
        ];
    }

    /** Holds the pager and the sidebar at the poses their moving surfaces share. */
    spacePagerScenes() {
        const ids = Array.from(
            { length: 40 },
            (_, index) => `7b9bf95b-8d81-43f8-b9c3-${String(index).padStart(12, "0")}`,
        );
        const segment = ".space-strip .space-segment";
        const resting = '!document.querySelector(".space-pages.moving, .space-content.moving, .sidebar-slot.morphing")';
        const livePage = '.space-page:not([aria-hidden])';
        const send = (page, intents) =>
            page.callSnapshot(`async (snapshot) => {
                const { workspaceId, windowId } = snapshot;
                for (const intent of ${JSON.stringify(intents)}) {
                    await snapshot.send({ workspaceId, windowId, ...intent });
                }
                return true;
            }`);
        const start = async (page, count) => {
            await this.restartInterface(page, ["paletteSnapshotFixture"]);
            await page.waitForSelector(segment);
            await send(page, ids.slice(0, count - 1).map((spaceId) => ({ $kind: "CreateSpace", spaceId })));
            await page.waitForCondition(
                `document.querySelectorAll('${segment}').length === ${count} && ${resting}`,
                10_000,
                `${count} Spaces at rest`,
            );
        };
        const show = async (page, spaceId) => {
            await send(page, [{ $kind: "ShowSpace", spaceId }]);
            await page.waitForCondition(
                `document.querySelector('${livePage}')?.dataset.spacePage === ${JSON.stringify(spaceId)} && ${resting}`,
                10_000,
                "selected Space at rest",
            );
        };
        const hold = async (page, direction) => {
            await page.waitForCondition(
                `document.querySelectorAll(".space-pages .space-page").length === 3 &&
                    document.querySelectorAll(".space-content .space-content-page").length === 3 &&
                    document.querySelectorAll(".browser-window > .space-banner .space-banner-layer").length === 3`,
                5000,
                "both neighboring Spaces prepared",
            );
            await page.waitUntilIdle();
            await page.evaluate(`window.crestPaletteSnapshotFixture.holdSwipe(
                document.querySelector(".space-pages").getBoundingClientRect().width * ${direction * 0.5}
            )`);
            await page.waitForCondition(
                `Boolean(document.querySelector(".space-content.moving")) &&
                    [...document.querySelectorAll(".space-pages .space-page")].some((page) =>
                        page.style.transform.includes("50%"))`,
                5000,
                "Space swipe halfway along its strip",
            );
        };
        const looks = (page) =>
            page.callSnapshot(`async (snapshot) => {
                const { workspaceId } = snapshot;
                for (const [id, red, green, blue] of [
                    [${JSON.stringify(ids[0])}, 0.15, 0.24, 0.61],
                    [${JSON.stringify(ids[1])}, 0.94, 0.72, 0.29],
                ]) {
                    const look = snapshot.space(id).settings.look;
                    await snapshot.send({
                        $kind: "SetSpaceBranding", workspaceId, spaceId: id,
                        branding: {
                            ...look, colors: { colors: [{ red, green, blue, alpha: 1 }] },
                            colorGradients: null, hasCustomAppearance: true,
                        },
                    });
                }
                return true;
            }`);
        const hide = async (page) => {
            await page.focusWindow();
            await page.press(KeySpec.ctrlS);
            await page.waitForSelector(".sidebar-edge:not(.inset)");
        };
        const floating = async (page, hover) => {
            await start(page, 1);
            await hide(page);
            const edge = 'document.querySelector(".sidebar-edge:not(.inset)")';
            if (hover) {
                await page.pointAt(edge, "collapsed sidebar reveal edge");
            } else {
                await page.clickElement(edge, "collapsed sidebar reveal edge");
            }
            await page.waitForSelector(".sidebar-slot.floating");
        };
        return ColorScheme.all.flatMap((scheme) => {
            const scene = (name, arrange) => new Scene(`pager-${name}-${scheme.value}`, scheme, arrange);
            return [
                scene("one-space-docked", async (page) => {
                    await start(page, 1);
                    await page.waitForSelector(".sidebar-slot.docked");
                }),
                scene("three-spaces", (page) => start(page, 3)),
                scene("many-spaces", async (page) => {
                    await start(page, 40);
                    await page.waitForSelector(".space-strip .space-picker-overflow");
                }),
                scene("group-outline", async (page) => {
                    await start(page, 4);
                    await send(page, [
                        { $kind: "JoinSpace", spaceId: ids[1], groupSpaceId: ids[0] },
                        { $kind: "JoinSpace", spaceId: ids[2], groupSpaceId: ids[0] },
                    ]);
                    await show(page, ids[0]);
                    await page.waitForSelector(".space-picker-outline");
                }),
                scene("next-mid-slide", async (page) => {
                    await start(page, 3);
                    await looks(page);
                    await show(page, ids[0]);
                    await hold(page, 1);
                    await page.waitForCondition(
                        `[...document.querySelectorAll(".browser-window > .space-banner .space-banner-layer")]
                            .some((layer) => layer.style.opacity === "0.5")`,
                        5000,
                        "banner halfway between Space looks",
                    );
                }),
                scene("previous-mid-slide", async (page) => {
                    await start(page, 3);
                    await looks(page);
                    await show(page, ids[1]);
                    await hold(page, -1);
                }),
                scene("locked-arrival", async (page) => {
                    await start(page, 3);
                    await show(page, ids[0]);
                    await send(page, [
                        { $kind: "SetSpaceAccess", spaceId: ids[1], policy: 1 },
                        { $kind: "LockSpace", spaceId: ids[1] },
                    ]);
                    await hold(page, 1);
                    await page.waitForSelector(`.space-content-page[data-space-content="${ids[1]}"] .space-access`);
                }),
                scene("floating-sidebar", (page) => floating(page, false)),
                scene("revealed-sidebar", (page) => floating(page, true)),
                scene("reduced-motion", async (page) => {
                    await start(page, 3);
                    await show(page, ids[0]);
                    await page.focusWindow();
                    await page.press(KeySpec.altOne);
                    await page.waitForCondition(
                        `document.querySelector('${livePage}')?.dataset.spacePage !== ${JSON.stringify(ids[0])} && ${resting}`,
                        5000,
                        "keyboard Space selection at rest under Reduce Motion",
                    );
                }),
            ];
        });
    }

    /** Exercises the color gestures and the icon, emblem and link route editors through Settings. */
    settingsEditorControlScenes() {
        const settings = '.space-content-page.live [data-testid="settings"]';
        const stage = `${settings} [data-testid="space-forge-stage"]`;
        const background = `${stage} button[aria-label="Background"]`;
        const dialog = '[role="dialog"][aria-label="Background"]';
        const wheel = `${dialog} canvas`;
        const chosen = `${dialog} .color-wheel-dot.chosen`;
        const element = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
        const button = (selector, title) =>
            `[...document.querySelectorAll(${JSON.stringify(selector)})].find((item) => item.textContent.trim() === ${JSON.stringify(title)})`;
        const slider = (title) => `${dialog} [role="slider"][aria-label="${title}"]`;
        const move = async (page, selector, from, to, hold = false) => {
            const box = await page.boundsOf(element(selector), selector);
            const x = (fraction) => box.left + fraction * box.width;
            const y = (fraction) => box.top + fraction * box.height;
            if (hold) {
                await page.holdDragPoints(x(from[0]), y(from[1]), x(to[0]), y(to[1]), 8);
                return;
            }
            await page.clickPoint(x(to[0]), y(to[1]));
        };
        const release = async (page, selector, at) => {
            const box = await page.boundsOf(element(selector), selector);
            await page.releasePoint(box.left + at[0] * box.width, box.top + at[1] * box.height);
        };
        const focus = (page, selector) => page.evaluate(`${element(selector)}?.focus()`);
        const scroll = (page, selector) => page.evaluate(`${element(selector)}?.scrollIntoView({ block: "center" })`);
        const openSettings = async (page) => {
            await this.restartInterface(page, []);
            await page.focusWindow();
            await page.press(KeySpec.ctrlComma);
            await page.waitForSelector(settings, 10_000);
        };
        const openAppearance = async (page) => {
            await openSettings(page);
            const name = await page.evaluate(
                `document.querySelector('.space-page:not([aria-hidden]) .space-name')?.textContent?.trim()`,
            );
            await this.selectLiveSettingsNav(page, settings, name);
            await this.selectSpaceSettingsTab(page, settings, "Appearance");
            await page.waitForSelector(background, 10_000);
        };
        const startColors = async (page) => {
            await openAppearance(page);
            await this.choosePaletteTile(page, settings, "citrus");
            await page.clickSelector(background);
            await this.waitForColourPopover(page, "Background");
            await this.addPopoverColoursTo(page, dialog, 2);
            await page.waitForSelector(slider("Direction"));
            await page.waitUntilIdle();
        };
        const appearanceScenes = (scheme) => {
            const name = scheme === ColorScheme.dark ? "dark" : "light";
            const scene = (suffix, arrange) => new Scene(`settings-editor-${name}-${suffix}`, scheme, arrange);
            const colorScene = (suffix, arrange) => scene(suffix, async (page) => {
                await arrange(page);
                await page.waitUntilIdle();
                await delay(150);
                // Rerasterize the popover once its fill has settled, keeping a held pointer or focused handle in place.
                await page.evaluate(`(async () => {
                    const panel = ${element(dialog)};
                    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
                    panel.style.willChange = "transform";
                    await frame();
                    await frame();
                    panel.style.willChange = "";
                    await frame();
                    await frame();
                })()`);
            });
            const center = [0.5, 0.5];
            const rim = [0.5, 0];
            const held = [0.71, 0.36];
            const iconTabs = `${settings} [data-testid="space-icon-kind"]`;
            const symbolField = '[role="dialog"][aria-label="SF Symbols"] input[aria-label="Search symbols"]';
            const emblem = `${settings} .crest-emblem`;
            const source = `${emblem} select`;
            const sources = ["heraldic", "system", "emoji", "monogram", "none"];
            const selectSource = async (page, value) => {
                // The source uses a native select, whose popup is outside the captured page.
                await page.evaluate(`(() => {
                    const picker = ${element(source)};
                    picker.value = ${JSON.stringify(value)};
                    picker.dispatchEvent(new Event("change", { bubbles: true }));
                })()`);
                await page.waitForCondition(`${element(source)}?.value === ${JSON.stringify(value)}`);
            };
            return [
                colorScene("wheel-center", async (page) => {
                    await startColors(page);
                    const stop = `${stage} .space-banner-field linearGradient stop`;
                    await page.waitForSelector(stop);
                    const before = await page.evaluate(`${element(stop)}?.getAttribute("stop-color")`);
                    await move(page, wheel, center, center);
                    await page.waitForCondition(
                        `${element(stop)}?.getAttribute("stop-color") !== ${JSON.stringify(before)}`,
                        10_000,
                        "centered color has reached the stage",
                    );
                }),
                colorScene("wheel-rim", (page) => move(page, wheel, center, rim)),
                colorScene("wheel-held", (page) => move(page, wheel, rim, held, true)),
                ...[
                    KeySpec.arrowRight,
                    KeySpec.arrowDown,
                    new KeySpec("ArrowLeft", "ArrowLeft", 0x25, 0),
                    new KeySpec("ArrowUp", "ArrowUp", 0x26, 0),
                ].map((key, index) =>
                    colorScene(`wheel-${key.key.toLowerCase()}`, async (page) => {
                        if (index === 0) await release(page, wheel, held);
                        await focus(page, chosen);
                        await page.press(key);
                    }),
                ),
                ...["Brightness", "Texture"].flatMap((title) => {
                    const control = slider(title);
                    const from = [0.03, 0.5];
                    const to = [0.97, 0.5];
                    const midway = [0.53, 0.5];
                    const label = title.toLowerCase();
                    return [
                        colorScene(`${label}-start`, (page) => move(page, control, center, from)),
                        colorScene(`${label}-end`, (page) => move(page, control, from, to)),
                        colorScene(`${label}-held`, (page) => move(page, control, to, midway, true)),
                        colorScene(`${label}-released`, (page) => release(page, control, midway)),
                    ];
                }),
                ...[
                    [0, [0.8, 0.5]],
                    [90, [0.5, 0.8]],
                    [180, [0.2, 0.5]],
                    [270, [0.5, 0.2]],
                ].map(([degrees, point]) => colorScene(`angle-${degrees}`, async (page) => {
                    const control = slider("Direction");
                    await move(page, control, center, point);
                    await page.waitForCondition(`${element(control)}?.getAttribute("aria-valuenow") === "${degrees}"`);
                })),
                colorScene("angle-held", (page) => move(page, slider("Direction"), [0.5, 0.2], [0.7, 0.7], true)),
                scene("icon-crest", async (page) => {
                    await release(page, slider("Direction"), [0.7, 0.7]);
                    await this.dismissColourPopoverByClick(page, stage, "Background");
                    await scroll(page, iconTabs);
                    await page.clickElement(button(`${iconTabs} [role="radio"]`, "Crest"), "Crest icon type");
                    await page.waitForSelector(`${settings} [data-testid="space-starter-crests"]`);
                }),
                scene("icon-symbol-keyboard", async (page) => {
                    await focus(page, `${iconTabs} [aria-checked="true"]`);
                    await page.press(KeySpec.arrowRight);
                    await page.waitForSelector(`${settings} [aria-label="Choose SF Symbol"]`);
                }),
                scene("icon-symbol-results", async (page) => {
                    await page.clickSelector(`${settings} [aria-label="Choose SF Symbol"]`);
                    await page.waitForSelector(symbolField);
                    await page.type("sparkles");
                    await page.waitForSelector('[role="dialog"][aria-label="SF Symbols"] .symbol-choice[aria-label="sparkles"]');
                }),
                scene("icon-symbol-empty", async (page) => {
                    await focus(page, symbolField);
                    await page.evaluate(`${element(symbolField)}.select()`);
                    await page.type("unmatchable symbol search");
                    await page.waitForCondition(
                        `!${element('[role="dialog"][aria-label="SF Symbols"] .symbol-choice')}`,
                        10_000,
                        "symbol search has no results",
                    );
                }),
                scene("icon-emoji", async (page) => {
                    const symbols = '[role="dialog"][aria-label="SF Symbols"]';
                    const emoji = '[role="dialog"][aria-label="Space Icon"]';
                    await page.clickSelector(`${symbols} .symbol-picker-done`);
                    await page.waitForCondition(`!${element(symbols)}`, 10_000, "symbol picker closed");
                    await scroll(page, iconTabs);
                    await page.clickElement(button(`${iconTabs} [role="radio"]`, "Emoji"), "Emoji icon type");
                    await page.waitForSelector(emoji);
                }),
                ...sources.map((value, index) => scene(`emblem-${value}`, async (page) => {
                    if (index === 0) {
                        await openAppearance(page);
                        await scroll(page, iconTabs);
                        await page.clickElement(button(`${iconTabs} [role="radio"]`, "Crest"), "Crest icon type");
                        await page.waitForSelector(`${settings} [data-testid="space-starter-crests"]`);
                        await scroll(page, `${settings} [data-testid="more-customization"]`);
                        await this.expandMoreCustomization(page, settings);
                        await page.waitForSelector(`${settings} [data-testid="space-forge-steps"]`);
                        await scroll(page, `${settings} [data-testid="space-forge-steps"]`);
                        await page.clickElement(
                            button(`${settings} [data-testid="space-forge-steps"] [role="radio"]`, "Emblem"),
                            "Emblem studio step",
                        );
                        await page.waitForSelector(emblem);
                    }
                    await scroll(page, emblem);
                    await selectSource(page, value);
                    if (value === "system") {
                        await page.clickSelector(`${emblem} input[aria-label="Search symbols"]`);
                        await page.type("sparkles");
                        await page.clickSelector(`${emblem} button[aria-label="sparkles"]`);
                        await page.waitForSelector(`${emblem} .symbol-choice.selected[aria-label="sparkles"]`);
                    }
                    // The sources have different heights. Scroll once the new source has reached the layout.
                    await page.waitUntilIdle();
                    await scroll(page, emblem);
                    await delay(1500);
                })),
            ];
        };
        const route = `${settings} .settings-route-pattern`;
        const routeScenes = (scheme) => {
            const name = scheme === ColorScheme.dark ? "dark" : "light";
            const scene = (suffix, arrange) => new Scene(`settings-editor-${name}-route-${suffix}`, scheme, arrange);
            return [
                scene("added", async (page) => {
                    await openSettings(page);
                    await this.selectLiveSettingsNav(page, settings, "Links");
                    await page.clickElement(button(`${settings} button`, "New Route"), "New Route");
                    await page.waitForSelector(route);
                    await scroll(page, route);
                }),
                scene("edited", async (page) => {
                    await focus(page, route);
                    await page.evaluate(`${element(route)}.select()`);
                    await page.type("crestbrowser.com");
                    await page.evaluate(`${element(route)}.blur()`);
                    await page.waitUntilIdle();
                    await this.selectLiveSettingsNav(page, settings, "General");
                    await this.selectLiveSettingsNav(page, settings, "Links");
                    await page.waitForCondition(
                        `${element(route)}?.value === "crestbrowser.com"`,
                        10_000,
                        "edited route survives reopening the Settings page",
                    );
                    await scroll(page, route);
                }),
                scene("removed", async (page) => {
                    await page.clickSelector(`${settings} button[aria-label="Delete route"]`);
                    await page.waitForCondition(`!${element(route)}`, 10_000, "link route removed");
                }),
            ];
        };
        return [
            ...appearanceScenes(ColorScheme.light),
            ...appearanceScenes(ColorScheme.dark),
            ...routeScenes(ColorScheme.light),
            ...routeScenes(ColorScheme.dark),
        ];
    }

    selectPlan(onlyNames) {
        if (!onlyNames || onlyNames.length === 0) {
            return { scenes: this.scenes, captureSet: new Set(this.scenes.map((scene) => scene.name)) };
        }
        const known = new Set(this.scenes.map((scene) => scene.name));
        for (const name of onlyNames) {
            if (!known.has(name)) {
                throw new Error(`Unknown scene "${name}". Available: ${this.scenes.map((s) => s.name).join(", ")}`);
            }
        }
        const captureSet = new Set(onlyNames);
        // The prompt group opens a fresh session before arranging its first scene.
        const promptStart = this.scenes.findIndex((scene) => scene.name === "prompt-alert-light");
        const firstIndex = this.scenes.findIndex((scene) => captureSet.has(scene.name));
        let lastIndex = -1;
        for (let index = 0; index < this.scenes.length; index++) {
            if (captureSet.has(this.scenes[index].name)) lastIndex = index;
        }
        const isolatedStart = this.scenes.findLastIndex(
            (scene, index) => index <= firstIndex && scene instanceof IsolatedScene,
        );
        const startIndex = Math.max(isolatedStart, firstIndex >= promptStart ? promptStart : 0, 0);
        return { scenes: this.scenes.slice(startIndex, lastIndex + 1), captureSet };
    }

    // #endregion

    // #region Actions - Prompt Scenes

    /** Pins the current page prompts and the keyboard answers the engine receives. */
    promptScenes() {
        const { url, host } = OfflineFixtures.pages[0];
        const sheet = ".sheet-backdrop .sheet";
        const input = `${sheet} .sheet-field`;
        // The button Return presses, and the one beside it.
        const primary = "button[data-default]";
        const secondary = "button:not([data-default])";
        // A permission request waits in Site Controls, which open on their own for it.
        const permission = ".site-control-panel .site-permission-request";
        const browser = ".browser-window";
        const focus = (selector) => `document.activeElement?.matches(${JSON.stringify(selector)})`;
        const value = (selector, text) =>
            `document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(text)}`;
        const gone = (page, selector) =>
            page.waitForCondition(`!document.querySelector(${JSON.stringify(selector)})`, 5000, `${selector} closed`);
        const settled = (page, selector) => this.waitForPromptSurface(page, selector);
        const fixtureCall = (call) => `globalThis.crestPromptSnapshotFixture.${call}`;
        const raise = (page, method, ...args) =>
            page.callSnapshot(`(snapshot) => {
                const fixture = globalThis.crestPromptSnapshotFixture;
                const page = snapshot.pages().find((page) =>
                    page.live.url === ${JSON.stringify(url)});
                if (!page) throw new Error("The prompt's page is missing.");
                return fixture.${method}(page.id, ...${JSON.stringify(args)});
            }`);
        let confirmId;
        let authenticationId;
        let permissionId;
        const withdrawPermission = async (page) => {
            await page.evaluate(`globalThis.crestPromptSnapshotFixture.withdrawPermission(${JSON.stringify(permissionId)})`);
            await gone(page, permission);
        };
        const closeSheet = async (page, selector) => {
            await page.clickSelector(`${sheet} ${selector}`);
            await gone(page, sheet);
        };
        const verifyAnswer = async (page, id, accepted) => {
            await gone(page, sheet);
            await page.waitForCondition(
                `globalThis.crestPromptSnapshotFixture.answered(${JSON.stringify(id)}, ${accepted})`,
                5000,
                `one ${accepted ? "accepted" : "declined"} script reply`,
            );
            await page.waitUntilIdle();
            if (!(await page.evaluate(`globalThis.crestPromptSnapshotFixture.answered(${JSON.stringify(id)}, ${accepted})`))) {
                throw new Error("The engine received more than one script reply.");
            }
        };

        const permissionEndScenes = (name) => ColorScheme.all.map((scheme) => new Scene(
            `${name}-end-${scheme.value}`,
            scheme,
            async (page) => {
                await settled(page, permission);
                const reachesEnd = await page.evaluate(`(() => {
                    const panel = document.querySelector(".site-control-panel");
                    const scroll = panel.querySelector(".site-control-scroll");
                    scroll.scrollTop = scroll.scrollHeight;
                    const controls = [...panel.querySelectorAll("button")].filter((button) =>
                        ["Clear Cookies", "Clear Cache"].includes(button.textContent.trim()));
                    return panel.getBoundingClientRect().bottom <= innerHeight &&
                        controls.length === 2 && controls.every((control) => {
                            const box = control.getBoundingClientRect();
                            return control.contains(document.elementFromPoint(
                                box.x + box.width / 2, box.y + box.height / 2));
                        });
                })()`);
                if (!reachesEnd) throw new Error("The waiting permission hid the site data controls.");
            },
            (page) => page.evaluate('document.querySelector(".site-control-scroll").scrollTop = 0'),
        ));

        return [
            ...this.promptScenePair("prompt-alert", sheet, async (page) => {
                await this.restartInterface(page, ["promptSnapshotFixture"]);
                await page.waitForSelector(browser);
                await this.clearPracticeTabs(page);
                await this.openFixtureTab(page, url, host);
                await raise(page, "alert", url);
            }),
            ...this.promptScenePair("prompt-permission-camera", ".site-control-panel", async (page) => {
                await closeSheet(page, primary);
                permissionId = await raise(page, "camera", host, host);
            }),
            ...permissionEndScenes("prompt-permission-camera"),
            new Scene("prompt-permission-camera-keys", ColorScheme.light, async (page) => {
                // Return does not answer; Escape puts the panel away and sends a single unremembered denial.
                await page.waitForSelector(permission);
                if (await page.evaluate(`document.activeElement?.closest(".site-control-panel") !== null`))
                    throw new Error("The panel took the keyboard for a request.");
                await page.evaluate(`(document.activeElement?.blur(), true)`);
                await page.press(KeySpec.enter, "\r");
                if ((await page.evaluate(fixtureCall(`permissionReplies(${JSON.stringify(permissionId)})`))) !== 0)
                    throw new Error("Return answered the permission request.");
                await page.press(KeySpec.escape);
                await page.bringToFront();
                await gone(page, ".site-control-panel");
                await page.waitForCondition(fixtureCall(`permitted(${JSON.stringify(permissionId)}, false, false)`),
                    5000, "Escape dismissed the request with one unremembered denial");
            }),
            ...this.promptScenePair("prompt-confirm", sheet, async (page) => {
                await page.pointAt(`document.querySelector(".site-control-trigger")`, "Site Controls trigger");
                confirmId = await raise(page, "confirm", url);
            }),
            new Scene("prompt-confirm-escape", ColorScheme.light, async (page) => {
                await page.waitForCondition(focus(`${sheet} ${primary}`), 5000, "OK focused");
                await page.press(KeySpec.escape);
                await verifyAnswer(page, confirmId, false);
            }),
            new Scene("prompt-confirm-return", ColorScheme.light, async (page) => {
                const id = await raise(page, "confirm", url);
                await settled(page, sheet);
                await page.waitForCondition(focus(`${sheet} ${primary}`), 5000, "OK focused");
                // Return presses the default only once the sheet has been up for its arming delay.
                await delay(600);
                await page.press(KeySpec.enter, "\r");
                await verifyAnswer(page, id, true);
            }),
            ...this.promptScenePair("prompt-text-default", sheet, async (page) => {
                await raise(page, "text", url);
                await page.waitForCondition(value(input, "Meeting notes"), 5000, "the suggested answer");
            }),
            ...this.promptScenePair("prompt-text-typed", sheet, async (page) => {
                await page.waitForCondition(focus(input), 5000, "text answer focused");
                await page.type("Planning notes");
                await page.waitForCondition(value(input, "Planning notes"), 5000, "the edited answer");
            }),
            ...this.promptScenePair("prompt-before-unload", sheet, async (page) => {
                await closeSheet(page, secondary);
                await raise(page, "beforeUnload", url);
            }),
            ...this.promptScenePair("prompt-sign-in-empty", sheet, async (page) => {
                await closeSheet(page, secondary);
                authenticationId = await raise(page, "signIn", url);
                await page.waitForCondition(focus(`${sheet} input:not([type="password"])`), 5000, "username focused");
            }),
            ...this.promptScenePair("prompt-sign-in-typed", sheet, async (page) => {
                const username = `${sheet} input:not([type="password"])`;
                const password = `${sheet} input[type="password"]`;
                await page.type("crest-marker-user");
                await page.waitForCondition(value(username, "crest-marker-user"), 5000, "marker username entered");
                await page.press(KeySpec.tab);
                await page.waitForCondition(focus(password), 5000, "password focused");
                await page.type("crest-marker-secret");
                await page.waitForCondition(value(password, "crest-marker-secret"), 5000, "masked credential entered");
            }),
            new Scene("prompt-sign-in-tab-cycle", ColorScheme.light, async (page) => {
                // From the password, Tab goes to Cancel, Sign In and round to the user name, never out of the sheet.
                for (const control of [
                    secondary,
                    primary,
                    'input:not([type="password"])',
                    'input[type="password"]',
                    secondary,
                ]) {
                    await page.press(KeySpec.tab);
                    await page.waitForCondition(focus(`${sheet} ${control}`), 5000, `sheet focus on ${control}`);
                }
            }),
            new Scene("prompt-sign-in-submitted", ColorScheme.light, async (page) => {
                await page.clickSelector(`${sheet} ${primary}`);
                await gone(page, sheet);
                const signedIn = `globalThis.crestPromptSnapshotFixture.signedIn(${JSON.stringify(authenticationId)})`;
                await page.waitForCondition(signedIn, 5000, "one sign-in reply with a credential");
                await page.waitUntilIdle();
                if (!(await page.evaluate(signedIn))) throw new Error("The engine received more than one sign-in reply.");
            }),
            ...this.promptScenePair("prompt-permission-camera-child", ".site-control-panel", async (page) => {
                permissionId = await raise(page, "camera", host, OfflineFixtures.pages[1].host);
                await page.waitForCondition(
                    `document.querySelector(".site-permission-detail")?.textContent.trim() === ${JSON.stringify(`https://${OfflineFixtures.pages[1].host}, inside https://${host}`)}`,
                    5000,
                    "the child request names its embedding site",
                );
            }),
            ...permissionEndScenes("prompt-permission-camera-child"),
            new Scene("prompt-permission-camera-withdrawn", ColorScheme.light, withdrawPermission),
            new Scene("prompt-permission-camera-answered", ColorScheme.light, async (page) => {
                // The remember switch goes out as the person left it, and the panel opened for the request closes.
                const id = await raise(page, "camera", host, host);
                await page.waitForSelector(permission);
                await settled(page, ".site-control-panel");
                await page.clickSelector(`${permission} input[type="checkbox"]`);
                await page.clickSelector(`${permission} button[aria-label^="Allow"]`);
                await gone(page, ".site-control-panel");
                const permitted = fixtureCall(`permitted(${JSON.stringify(id)}, true, false)`);
                await page.waitForCondition(permitted, 5000, "one grant, not remembered");
                await page.waitUntilIdle();
                if (!(await page.evaluate(permitted))) throw new Error("The engine received more than one permission reply.");
            }),
            new Scene("prompt-permission-trigger-dismissed", ColorScheme.light, async (page) => {
                const id = await raise(page, "camera", host, host);
                await settled(page, ".site-control-panel");
                await page.clickSelector(".site-control-trigger");
                await gone(page, ".site-control-panel");
                await page.waitUntilIdle();
                await page.waitForCondition(fixtureCall(`permitted(${JSON.stringify(id)}, false, false)`),
                    5000, "the trigger dismissed the request with one unremembered denial");
            }),
            new Scene("prompt-permission-arrives-during-trigger-click", ColorScheme.light, async (page) => {
                const trigger = await page.centerOf('document.querySelector(".site-control-trigger")', "Site Controls trigger");
                await page.holdDragPoints(trigger.x, trigger.y, trigger.x, trigger.y);
                const id = await raise(page, "camera", host, host);
                await settled(page, permission);
                await page.releasePoint(trigger.x, trigger.y);
                await page.waitUntilIdle();
                if ((await page.evaluate(fixtureCall(`permissionReplies(${JSON.stringify(id)})`))) !== 0)
                    throw new Error("A trigger click dismissed a permission that arrived after the press.");
                await page.waitForSelector(`[data-prompt-id="${id}"]`);
                await page.evaluate(fixtureCall(`withdrawPermission(${JSON.stringify(id)})`));
                await gone(page, permission);
            }),
            new Scene("prompt-permission-outside-dismissed", ColorScheme.light, async (page) => {
                const id = await raise(page, "camera", host, host);
                await settled(page, ".site-control-panel");
                await page.clickElementFraction(`document.querySelector(".tab-list-scroll")`, 0.5, 0.92, "empty tab-list area");
                await gone(page, ".site-control-panel");
                await page.waitForCondition(fixtureCall(`permitted(${JSON.stringify(id)}, false, false)`),
                    5000, "an outside click dismissed the request with one unremembered denial");
            }),
            new Scene("prompt-permission-fresh-pointer-only", ColorScheme.light, async (page) => {
                const allow = `${permission} button[aria-label^="Allow"]`;
                const first = await raise(page, "camera", host, host);
                await settled(page, permission);
                await page.evaluate(`(document.querySelector(${JSON.stringify(allow)}).focus(), true)`);
                await page.press(KeySpec.enter, "\r");
                await page.pressSpaceKey();
                await page.waitUntilIdle();
                if ((await page.evaluate(fixtureCall(`permissionReplies(${JSON.stringify(first)})`))) !== 0)
                    throw new Error("The focused permission button answered to a key.");
                const second = await raise(page, "camera", host, OfflineFixtures.pages[1].host);
                const point = await page.centerOf(`document.querySelector(${JSON.stringify(allow)})`, "Allow");
                await page.holdDragPoints(point.x, point.y, point.x, point.y);
                await page.evaluate(fixtureCall(`withdrawPermission(${JSON.stringify(first)})`));
                await page.waitForSelector(`[data-prompt-id="${second}"]`);
                await page.releasePoint(point.x, point.y);
                await page.waitUntilIdle();
                if ((await page.evaluate(fixtureCall(`permissionReplies(${JSON.stringify(second)})`))) !== 0)
                    throw new Error("The previous permission's press answered its replacement.");
                await page.clickSelector(allow);
                await page.waitForCondition(fixtureCall(`permitted(${JSON.stringify(second)}, true, true)`),
                    5000, "a fresh press answered the replacement");
                await gone(page, ".site-control-panel");
                await page.pointAt(`document.querySelector(".site-control-trigger")`, "Site Controls trigger");
            }),
            new Scene("prompt-permission-release-off-button", ColorScheme.light, async (page) => {
                const allow = `${permission} button[aria-label^="Allow"]`;
                const id = await raise(page, "camera", host, host);
                await settled(page, permission);
                await page.clickSelector(`${permission} input[type="checkbox"]`);
                const button = await page.centerOf(`document.querySelector(${JSON.stringify(allow)})`, "Allow");
                const away = await page.centerOf('document.querySelector(".page-column.focused .page-card")', "shown page");
                await page.holdDragPoints(button.x, button.y, away.x, away.y);
                await page.releasePoint(away.x, away.y);
                await page.holdDragPoints(away.x, away.y, button.x, button.y);
                await page.releasePoint(button.x, button.y);
                await page.waitUntilIdle();
                if ((await page.evaluate(fixtureCall(`permissionReplies(${JSON.stringify(id)})`))) !== 0)
                    throw new Error("A gesture that began away from Allow answered the permission.");
                await page.waitForSelector(`[data-prompt-id="${id}"]`);
                await page.clickSelector(allow);
                await page.waitForCondition(fixtureCall(`permitted(${JSON.stringify(id)}, true, false)`),
                    5000, "one grant from a press that began and ended on Allow");
                await gone(page, permission);
            }),
            ...this.promptScenePair("prompt-permission-long-origin", ".site-control-panel", async (page) => {
                const child = `${"long-camera-frame.".repeat(18)}capture.example`;
                permissionId = await raise(page, "cameraAndMicrophone", host, child);
                await page.waitForCondition(
                    `document.querySelector(".site-permission-detail")?.textContent.trim() ===
                        ${JSON.stringify(`https://${child}:8443, inside https://${host}`)}`,
                    5000,
                    "the full child origin and its embedding site",
                );
            }),
            new Scene("prompt-permission-long-origin-withdrawn", ColorScheme.light, async (page) => {
                await withdrawPermission(page);
                await page.pointAt(`document.querySelector(".site-control-trigger")`, "Site Controls trigger");
            }),
            ...[
                ["close-tab", async (page, owner) => page.callSnapshot(`(snapshot) =>
                    snapshot.send({ $kind: "CloseTab", workspaceId: snapshot.workspaceId, windowId: snapshot.windowId,
                        spaceId: ${JSON.stringify(owner.spaceId)}, tabId: ${JSON.stringify(owner.tabId)}, returnTabId: null })`)],
                ["clear-tabs", async (page) => {
                    const alt = { key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 0x12 };
                    const selector = '.current-tabs-clear[aria-label="Clear All Tabs"]';
                    await page.client.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...alt, modifiers: 1 });
                    try {
                        await page.waitForSelector(selector);
                        // Address the control directly so the panel's overlap does not change the hit target.
                        await page.evaluate(`(() => {
                            const button = document.querySelector(${JSON.stringify(selector)});
                            const press = { bubbles: true, button: 0, pointerId: 1, isPrimary: true, altKey: true };
                            button.dispatchEvent(new PointerEvent("pointerdown", press));
                            button.dispatchEvent(new PointerEvent("pointerup", press));
                            button.click();
                        })()`);
                    } finally {
                        await page.client.send("Input.dispatchKeyEvent", { type: "keyUp", ...alt, modifiers: 0 });
                    }
                }],
            ].map(([name, close]) => new Scene(`prompt-permission-${name}-withdraws`, ColorScheme.light, async (page) => {
                const id = await raise(page, "camera", host, host);
                await settled(page, permission);
                const owner = await page.callSnapshot(`(snapshot) => snapshot.promptTab(${JSON.stringify(id)})`);
                await close(page, owner);
                await gone(page, permission);
                await page.waitForCondition(
                    `!globalThis.crestSessionSnapshotFixture.space(${JSON.stringify(owner.spaceId)})?.tabs.some(
                        (tab) => tab.id === ${JSON.stringify(owner.tabId)})`,
                    5000, "the requesting tab closed",
                );
                await page.waitUntilIdle();
                if ((await page.evaluate(fixtureCall(`permissionReplies(${JSON.stringify(id)})`))) !== 0)
                    throw new Error("Closing the requesting tab sent a permission reply.");
                // Once the tab is gone, release any development page still held by the fixture.
                await page.callSnapshot(`(snapshot) => {
                    const pageId = ${JSON.stringify(owner.pageId)};
                    if (snapshot.page(pageId)) return snapshot.send({ $kind: "ReleasePage", pageId, keepsState: false });
                }`);
                await this.openFixtureTab(page, url, host);
            })),
            ...this.promptMarkerScenes(raise, url),
            ...this.promptDownloadScenes(url),
            ...this.promptExtensionScenes(url),
        ];
    }

    /**
     * Proves where prompts show and how they take keys and first frames, in a fresh session at the end
     * of the run, since the last of them holds every core answer back.
     */
    promptOwnershipAndFrameScenes() {
        const { url, host } = OfflineFixtures.pages[0];
        const raise = (page, method, ...args) =>
            page.callSnapshot(`(snapshot) => {
                const fixture = globalThis.crestPromptSnapshotFixture;
                const page = snapshot.pages().find((page) =>
                    page.live.url === ${JSON.stringify(url)});
                if (!page) throw new Error("The prompt's page is missing.");
                return fixture.${method}(page.id, ...${JSON.stringify(args)});
            }`);
        return [
            new Scene("prompt-ownership-fresh", ColorScheme.light, async (page) => {
                await this.restartInterface(page, ["promptSnapshotFixture"]);
                await page.waitForSelector(".browser-window");
                await this.clearPracticeTabs(page);
                await this.openFixtureTab(page, url, host);
            }),
            ...this.promptOwnershipScenes(raise, url, host),
            ...this.promptFirstFrameScenes(url, host),
        ];
    }

    /**
     * A prompt shows only while its window shows its page: putting the tab away hides it and showing the
     * tab again brings it back with empty fields; a prompt whose engine withdraws it, or whose page goes,
     * takes its sheet and what was typed with it; a key that would press the default waits out the arming
     * delay; and a second press of an answered prompt sends nothing.
     */
    promptOwnershipScenes(raise, url, host) {
        const sheet = ".sheet-backdrop .sheet";
        const beta = OfflineFixtures.pages[1];
        const username = `${sheet} input:not([type="password"])`;
        const fixture = (call) => `globalThis.crestPromptSnapshotFixture.${call}`;
        const gone = (page, selector) =>
            page.waitForCondition(`!document.querySelector(${JSON.stringify(selector)})`, 5000, `${selector} closed`);
        const exactly = async (page, expression, description) => {
            await page.waitForCondition(expression, 5000, description);
            await page.waitUntilIdle();
            if (!(await page.evaluate(expression))) throw new Error(`The engine received more than ${description}.`);
        };
        let signInId = null;
        return [
            new Scene("prompt-ownership-tab-away", ColorScheme.light, async (page) => {
                await this.openFixtureTab(page, beta.url, beta.host);
                await this.selectSidebarTab(page, host);
                signInId = await raise(page, "signIn", url);
                await this.waitForPromptSurface(page, sheet);
                await page.type("crest-marker-user");
                await this.selectSidebarTab(page, beta.host);
                await gone(page, sheet);
                await page.waitUntilIdle();
                if (await page.evaluate(fixture(`signInDeclined(${JSON.stringify(signInId)}) || globalThis.crestPromptSnapshotFixture.signedIn(${JSON.stringify(signInId)})`)))
                    throw new Error("Putting the tab away answered its sign-in.");
            }),
            new Scene("prompt-ownership-tab-back", ColorScheme.light, async (page) => {
                await this.selectSidebarTab(page, host);
                await this.waitForPromptSurface(page, sheet);
                await page.waitForCondition(`document.querySelector(${JSON.stringify(username)})?.value === ""`, 5000, "empty fields");
                await page.press(KeySpec.escape);
                await exactly(page, fixture(`signInDeclined(${JSON.stringify(signInId)})`), "one sign-in reply without a credential");
            }),
            new Scene("prompt-ownership-withdrawn-after-typing", ColorScheme.light, async (page) => {
                const id = await raise(page, "signIn", url);
                await this.waitForPromptSurface(page, sheet);
                await page.type("crest-marker-user");
                await page.press(KeySpec.tab);
                await page.type("crest-marker-secret");
                await page.evaluate(fixture(`withdrawPermission(${JSON.stringify(id)})`));
                await gone(page, sheet);
                await page.waitUntilIdle();
                if (await page.evaluate(`[...document.querySelectorAll("input")].some((input) => input.value.includes("crest-marker"))`))
                    throw new Error("A withdrawn sign-in left what was typed on screen.");
            }),
            new Scene("prompt-ownership-local-interruption", ColorScheme.light, async (page) => {
                const id = await raise(page, "signIn", url);
                await this.waitForPromptSurface(page, sheet);
                await page.type("crest-marker-user");
                await page.press(KeySpec.tab);
                await page.type("crest-marker-secret");
                await page.callSnapshot(`async (session) => {
                    const fixture = globalThis.crestPromptSnapshotFixture;
                    const fields = [...document.querySelectorAll(".sheet input")];
                    session.interruptSheet();
                    if (fields.some((field) => field.value.includes("crest-marker")))
                        throw new Error("The outgoing question still holds typed fields.");
                    await new Promise(requestAnimationFrame);
                    if (!document.querySelector('[data-answer="confirm"]'))
                        throw new Error("The local question never took the sheet.");
                    session.resumeSheet();
                }`);
                await this.waitForPromptSurface(page, sheet);
                if (await page.evaluate(`[...document.querySelectorAll(".sheet input")].some((field) => field.value)`))
                    throw new Error("The returning sign-in kept typed fields.");
                await page.evaluate(fixture(`withdrawPermission(${JSON.stringify(id)})`));
                await gone(page, sheet);
            }),
            new Scene("prompt-keys-return-unarmed", ColorScheme.light, async (page) => {
                const id = await raise(page, "confirm", url);
                await page.waitForSelector(`${sheet} button[data-default]`);
                await page.press(KeySpec.enter, "\r", false);
                await page.waitUntilIdle();
                if (!(await page.evaluate(`Boolean(document.querySelector(${JSON.stringify(sheet)}))`)) ||
                    (await page.evaluate(fixture(`answered(${JSON.stringify(id)}, true)`))))
                    throw new Error("Return answered a sheet before its arming delay.");
                await delay(600);
                await page.press(KeySpec.enter, "\r");
                await gone(page, sheet);
                await exactly(page, fixture(`answered(${JSON.stringify(id)}, true)`), "one accepted script reply");
            }),
            new Scene("prompt-keys-double-press", ColorScheme.light, async (page) => {
                const first = await raise(page, "alert", url);
                const second = await raise(page, "alert", url);
                await this.waitForPromptSurface(page, sheet);
                await delay(550);
                await page.evaluate(`window.crestEarlierSheetPress = new KeyboardEvent("keydown",
                    {key: "Enter", bubbles: true, cancelable: true})`);
                const point = await page.centerOf(`document.querySelector(${JSON.stringify(`${sheet} button[data-default]`)})`, "OK");
                await page.clickPoint(point.x, point.y, "left", 0, false);
                await page.clickPoint(point.x, point.y, "left", 0, false);
                await exactly(page, fixture(`answered(${JSON.stringify(first)}, true)`), "one script reply");
                await this.waitForPromptSurface(page, sheet);
                await delay(550);
                await page.evaluate(`(() => {
                    document.activeElement.dispatchEvent(window.crestEarlierSheetPress);
                    delete window.crestEarlierSheetPress;
                    document.activeElement.dispatchEvent(new KeyboardEvent("keydown",
                        {key: "Enter", repeat: true, bubbles: true, cancelable: true}));
                })()`);
                await page.waitUntilIdle();
                if (await page.evaluate(fixture(`answered(${JSON.stringify(second)}, true)`)))
                    throw new Error("An earlier press or a repeated key answered the next sheet.");
                await page.press(KeySpec.enter, "\r");
                await gone(page, sheet);
                await exactly(page, fixture(`answered(${JSON.stringify(second)}, true)`), "the next sheet's fresh reply");
            }),
            new Scene("prompt-ownership-page-gone", ColorScheme.light, async (page) => {
                await raise(page, "confirm", url);
                await this.waitForPromptSurface(page, sheet);
                await this.rightClickSidebarTab(page, host);
                await page.waitForMenu(1);
                await page.clickMenuItem("Close Tab");
                await gone(page, sheet);
                await page.waitUntilIdle();
            }),
            new Scene("prompt-permission-unfocused-split", ColorScheme.light, async (page) => {
                const first = "a5100000-0000-4000-8000-000000000001";
                const second = "a5100000-0000-4000-8000-000000000002";
                await page.callSnapshot(`async (snapshot) => {
                    const { workspaceId, windowId } = snapshot;
                    const { shownSpaceId: spaceId } = snapshot.window();
                    const first = ${JSON.stringify(first)}, second = ${JSON.stringify(second)};
                    for (const [tabId, address] of [[first, ${JSON.stringify(url)}], [second, ${JSON.stringify(beta.url)}]]) {
                        await snapshot.send({ $kind: "OpenTab", workspaceId, windowId, spaceId, tabId,
                            content: { address, view: null, title: null }, placement: { tag: 2 }, afterTabId: null,
                            shows: true, placesAsNewTab: true, savesInSavedFolder: false });
                    }
                    await snapshot.send({ $kind: "JoinSplit", workspaceId, windowId, spaceId, tabId: first, targetTabId: second, index: null });
                    await snapshot.send({ $kind: "ShowTab", windowId, spaceId, tabId: second });
                }`);
                await page.waitForSelector(`.page-column.focused[data-tab-id="${second}"]`);
                const id = await page.callSnapshot(`(snapshot) => {
                    const page = snapshot.pages().find((page) =>
                        page.tabId === ${JSON.stringify(first)});
                    if (!page) throw new Error("The split card's page is missing.");
                    return globalThis.crestPromptSnapshotFixture.camera(page.id, ${JSON.stringify(host)}, ${JSON.stringify(host)});
                }`);
                await page.waitForSelector(`.page-column.focused[data-tab-id="${first}"]`);
                await this.waitForPromptSurface(page, `[data-prompt-id="${id}"]`);
            }),
            new Scene("prompt-permission-split-focus-away", ColorScheme.light, async (page) => {
                const second = "a5100000-0000-4000-8000-000000000002";
                const id = await page.evaluate(`document.querySelector(".site-permission-request")?.dataset.promptId`);
                await page.callSnapshot(`(snapshot) => snapshot.send({
                    $kind: "ShowTab", windowId: snapshot.windowId, spaceId: snapshot.window().shownSpaceId,
                    tabId: ${JSON.stringify(second)},
                })`);
                await page.waitForSelector(`.page-column.focused[data-tab-id="${second}"]`);
                await gone(page, ".site-control-panel");
                await page.waitUntilIdle();
                if ((await page.evaluate(fixture(`permissionReplies(${JSON.stringify(id)})`))) !== 0)
                    throw new Error("Focusing another split card answered the request.");
                await page.evaluate(fixture(`withdrawPermission(${JSON.stringify(id)})`));
            }),
        ];
    }

    /**
     * With every core answer held back 150 ms, raises each kind of prompt and samples every animation frame
     * until it settles: no frame shows a sheet, a Site Controls request or an install review partly filled.
     */
    promptFirstFrameScenes(url, host) {
        const sample = `(() => {
            const frames = (globalThis.crestPromptFrames = []);
            globalThis.crestPromptSampling = true;
            const words = (element, selector) => [...element.querySelectorAll(selector)].map((node) => node.textContent.trim());
            const tick = () => {
                if (!globalThis.crestPromptSampling) return;
                const parts = [];
                const sheet = document.querySelector(".sheet-backdrop .sheet");
                if (sheet) parts.push(["sheet", words(sheet, ".sheet-title, .sheet-message, .sheet-button").join("|"),
                    sheet.querySelectorAll(".sheet-field").length].join(":"));
                const request = document.querySelector(".site-permission-request");
                if (request) parts.push(["request", words(request, "span, button, label").join("|")].join(":"));
                const review = document.querySelector(".extension-review");
                if (review) parts.push(["review", words(review, ".sheet-title, .sheet-message, button").join("|")].join(":"));
                frames.push(parts.join(" "));
                requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
            return true;
        })()`;
        const verify = async (page, kind) => {
            await page.waitUntilIdle();
            const frames = await page.evaluate(`(globalThis.crestPromptSampling = false, globalThis.crestPromptFrames)`);
            const shown = frames.filter((frame) => frame.length > 0);
            const last = shown.at(-1);
            if (!last) throw new Error(`No frame showed the ${kind}.`);
            const partial = shown.filter((frame) => frame !== last);
            if (partial.length > 0) throw new Error(`The ${kind} was drawn part-filled: ${JSON.stringify(partial[0])} before ${JSON.stringify(last)}.`);
        };
        const raise = (page, call) =>
            page.callSnapshot(`(session) => {
                const fixture = globalThis.crestPromptSnapshotFixture;
                const page = session.pages().find((page) =>
                    page.live.url === ${JSON.stringify(url)});
                if (!page) throw new Error("The prompt's page is missing.");
                return ${call};
            }`);
        const sheet = ".sheet-backdrop .sheet";
        const gone = (page, selector) =>
            page.waitForCondition(`!document.querySelector(${JSON.stringify(selector)})`, 5000, `${selector} closed`);
        return [
            new Scene("prompt-first-frame-sheets", ColorScheme.light, async (page) => {
                await this.restartInterface(page, ["promptSnapshotFixture", ["answerDelay", "150"]]);
                await page.waitForSelector(".browser-window");
                await this.clearPracticeTabs(page);
                await this.openFixtureTab(page, url, host);
                // The page's address reaches the core's state one held answer later.
                for (let attempt = 0; ; attempt += 1) {
                    const loaded = await page.callSnapshot(`(session) => session.pages().some((page) =>
                        page.live.url === ${JSON.stringify(url)})`);
                    if (loaded) break;
                    if (attempt === 40) throw new Error("The fixture page never loaded.");
                    await delay(250);
                }
                for (const call of [`fixture.text(page.id, ${JSON.stringify(url)})`, `fixture.signIn(page.id, ${JSON.stringify(url)})`,
                    `fixture.beforeUnload(page.id, ${JSON.stringify(url)})`]) {
                    await page.evaluate(sample);
                    await raise(page, call);
                    await page.waitForSelector(sheet);
                    await this.waitForPromptSurface(page, sheet);
                    await verify(page, "sheet");
                    await page.press(KeySpec.escape);
                    await gone(page, sheet);
                }
            }),
            new Scene("prompt-first-frame-permission", ColorScheme.light, async (page) => {
                await page.evaluate(sample);
                const id = await raise(page, `fixture.camera(page.id, ${JSON.stringify(host)}, ${JSON.stringify(host)})`);
                await page.waitForSelector(".site-permission-request");
                await this.waitForPromptSurface(page, ".site-control-panel");
                await verify(page, "permission request");
                await page.evaluate(`globalThis.crestPromptSnapshotFixture.withdrawPermission(${JSON.stringify(id)})`);
                await gone(page, ".site-permission-request");
            }),
            new Scene("prompt-first-frame-review", ColorScheme.light, async (page) => {
                await page.evaluate(sample);
                await raise(page, `session.storeInstall(page.id, ${JSON.stringify("b".repeat(32))})`);
                await page.waitForSelector(".extension-review");
                await this.waitForPromptSurface(page, ".extension-review");
                await verify(page, "install review");
            }),
        ];
    }

    /**
     * Types marker answers into the script and sign-in sheets and answers or cancels each, so a capture
     * can show the typed values reach the engine once and nowhere else.
     */
    promptMarkerScenes(raise, url) {
        const sheet = ".sheet-backdrop .sheet";
        const input = `${sheet} .sheet-field`;
        // The button Return presses, and the one beside it.
        const primary = "button[data-default]";
        const secondary = "button:not([data-default])";
        const focus = (selector) => `document.activeElement?.matches(${JSON.stringify(selector)})`;
        const value = (selector, text) =>
            `document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(text)}`;
        const fixture = (call) => `globalThis.crestPromptSnapshotFixture.${call}`;
        const answered = async (page, expression, description) => {
            await page.waitForCondition(`!document.querySelector(${JSON.stringify(sheet)})`, 5000, "the sheet closed");
            await page.waitForCondition(expression, 5000, description);
            await page.waitUntilIdle();
            if (!(await page.evaluate(expression))) throw new Error(`The engine received more than ${description}.`);
        };
        const typeAnswer = async (page) => {
            const id = await raise(page, "text", url);
            await this.waitForPromptSurface(page, sheet);
            await page.waitForCondition(focus(input), 5000, "text answer focused");
            await page.type("crest-marker-answer");
            await page.waitForCondition(value(input, "crest-marker-answer"), 5000, "the marker answer");
            return id;
        };
        const typeSignIn = async (page) => {
            const id = await raise(page, "signIn", url);
            await this.waitForPromptSurface(page, sheet);
            await page.waitForCondition(focus(`${sheet} input:not([type="password"])`), 5000, "username focused");
            await page.type("crest-marker-user");
            await page.press(KeySpec.tab);
            await page.waitForCondition(focus(`${sheet} input[type="password"]`), 5000, "password focused");
            await page.type("crest-marker-secret");
            return id;
        };
        return [
            new Scene("prompt-text-marker-submitted", ColorScheme.light, async (page) => {
                const id = await typeAnswer(page);
                // Return presses the default only once the sheet has been up long enough to have been read.
                await delay(600);
                await page.press(KeySpec.enter, "\r");
                await answered(page, fixture(`answered(${JSON.stringify(id)}, true)`), "one accepted script reply");
            }),
            new Scene("prompt-text-marker-cancelled", ColorScheme.light, async (page) => {
                const id = await typeAnswer(page);
                await page.press(KeySpec.escape);
                await answered(page, fixture(`answered(${JSON.stringify(id)}, false)`), "one declined script reply");
            }),
            new Scene("prompt-sign-in-marker-cancelled", ColorScheme.light, async (page) => {
                const id = await typeSignIn(page);
                await page.press(KeySpec.escape);
                await answered(page, fixture(`signInDeclined(${JSON.stringify(id)})`), "one sign-in reply without a credential");
            }),
        ];
    }

    /**
     * Walks an extension install a store listing on the fixture page begins through its review's stages,
     * the fixture standing in for the engine's download, question and install, then asks to remove an
     * extension the profile lists and puts the question away.
     */
    promptExtensionScenes(url) {
        const review = ".window-dialog-layer .extension-review";
        const sheet = ".sheet-backdrop .sheet";
        const extensionId = "a".repeat(32);
        const inSession = (page, call) =>
            page.callSnapshot(`(session) => {
                const fixture = globalThis.crestPromptSnapshotFixture;
                const page = session.pages().find((page) =>
                    page.live.url === ${JSON.stringify(url)});
                if (!page) throw new Error("The listing's page is missing.");
                const space = session.space(page.spaceId);
                return ${call};
            }`);
        const fixture = (call) => `globalThis.crestPromptSnapshotFixture.${call}`;
        const shown = async (page) => {
            await page.waitForSelector(review);
            await this.waitForPromptSurface(page, review);
            await page.waitForCondition(
                `!document.querySelector("${review} .sheet-actions") || Boolean(document.querySelector("${review} .sheet-actions button:not(:disabled)"))`,
                5000, "the review's stage is armed",
            );
        };
        let originalBranding = null;
        const showOtherSheet = async (page) => {
            // The sheet follows the Space's ink tone independently of the window's system appearance.
            originalBranding = await inSession(page, `(async () => {
                const { workspaceId } = session;
                const branding = space.settings.branding ?? space.settings.accent.house;
                await session.send({ $kind: "SetSpaceBranding", workspaceId, spaceId: space.id,
                    branding: { ...branding, textColorMode: { tag: 2 } } });
                return branding;
            })()`);
            await page.waitForSelector(".browser-window.reads-dark .extension-review");
            await shown(page);
        };
        const restoreSheetTone = async (page) => {
            await inSession(page, `session.send({ $kind: "SetSpaceBranding", workspaceId: session.workspaceId,
                spaceId: space.id, branding: ${JSON.stringify(originalBranding)} })`);
            await page.waitForSelector(".browser-window.reads-light .extension-review");
        };
        let consentId = null;
        let reviewSpaces = null;
        return [
            new Scene("prompt-extension-review-downloading", ColorScheme.light, async (page) => {
                await inSession(page, `session.storeInstall(page.id, ${JSON.stringify(extensionId)})`);
                await shown(page);
            }),
            new Scene("prompt-extension-review-preparing", ColorScheme.light, async (page) => {
                await page.evaluate(fixture("extensionDownloaded()"));
                await page.waitUntilIdle();
                await shown(page);
            }),
            new Scene("prompt-extension-review-asking", ColorScheme.light, async (page) => {
                consentId = await page.evaluate(fixture("extensionAsks()"));
                // Add Extension takes a press only once the question has shown for a moment.
                await page.waitForSelector(`${review} button.primary:not(:disabled)`);
                await shown(page);
            }),
            new Scene("prompt-extension-review-asking-dark", ColorScheme.dark, async (page) => {
                await showOtherSheet(page);
                await page.waitForSelector(`${review} button.primary:not(:disabled)`);
            }),
            new Scene("prompt-extension-review-consent-reasked", ColorScheme.light, async (page) => {
                await restoreSheetTone(page);
                const withhold = `${review} .extension-withhold input`;
                await page.clickSelector(withhold);
                await page.evaluate(fixture(`withdrawPermission(${JSON.stringify(consentId)})`));
                await page.waitForCondition(`!document.querySelector(${JSON.stringify(withhold)})`,
                    5000, "the withdrawn consent is gone");
                consentId = await page.evaluate(fixture("extensionAsks()"));
                await page.waitForSelector(`${review} button.primary:not(:disabled)`);
                if (await page.evaluate(`document.querySelector(${JSON.stringify(withhold)})?.checked`))
                    throw new Error("The replacement consent kept the previous access choice.");
            }),
            new Scene("prompt-extension-review-installing", ColorScheme.light, async (page) => {
                await page.clickSelector(`${review} button.primary`);
                const consented = fixture(`consented(${JSON.stringify(consentId)}, true, false)`);
                await page.waitForCondition(consented, 5000, "one consent reply");
                await page.waitUntilIdle();
                if (!(await page.evaluate(consented))) throw new Error("The engine received more than one consent reply.");
            }),
            new Scene("prompt-extension-review-installed", ColorScheme.light, async (page) => {
                await page.evaluate(fixture("extensionInstalled()"));
                await page.waitForSelector(`${review} button.primary`);
                await page.waitForCondition(`document.querySelector(${JSON.stringify(review)})?.textContent.includes("is ready in")`,
                    5000, "the completed install's result");
                await shown(page);
            }),
            new Scene("prompt-extension-review-installed-dark", ColorScheme.dark, showOtherSheet),
            new Scene("prompt-extension-removal", ColorScheme.light, async (page) => {
                await restoreSheetTone(page);
                // The completed review retains the keyboard after the consent's button goes away.
                await page.press(KeySpec.enter, "\r");
                await page.waitForCondition(`!document.querySelector(${JSON.stringify(review)})`, 5000, "Return acknowledged the review");
                await inSession(page, `fixture.listExtension(space.profileId, ${JSON.stringify(extensionId)})`);
                await inSession(page, `session.storeRemoval(page.id, ${JSON.stringify(extensionId)})`);
                await page.waitForSelector(sheet);
                await this.waitForPromptSurface(page, sheet);
            }),
            new Scene("prompt-extension-removal-cancelled", ColorScheme.light, async (page) => {
                await page.press(KeySpec.escape);
                await page.bringToFront();
                await page.waitForCondition(`!document.querySelector(${JSON.stringify(sheet)})`, 5000, "the removal put away");
                await page.waitUntilIdle();
            }),
            new Scene("prompt-extension-removal-refused", ColorScheme.light, async (page) => {
                await inSession(page, `session.storeRemoval(page.id, "b".repeat(32))`);
                await page.waitUntilIdle();
            }),
            new Scene("prompt-extension-review-failed", ColorScheme.light, async (page) => {
                await inSession(page, `session.storeInstall(page.id, "c".repeat(32))`);
                await shown(page);
                const cancel = await page.centerOf(`document.querySelector("${review} .sheet-actions button")`, "Cancel");
                await page.holdDragPoints(cancel.x, cancel.y, cancel.x, cancel.y);
                await page.evaluate(fixture("extensionFailed()"));
                await page.waitForCondition(`document.querySelector(${JSON.stringify(review)})?.textContent.includes("Couldn’t download")`,
                    5000, "the failed install's reason");
                await shown(page);
                const done = await page.centerOf(`document.querySelector("${review} .sheet-actions button.primary")`, "Done");
                await page.releasePoint(done.x, done.y);
                await page.waitUntilIdle();
                await page.waitForCondition(
                    `Boolean(document.querySelector("${review} .sheet-actions button.primary:not(:disabled)"))`,
                    5000, "the stale Cancel press did not acknowledge the failed review",
                );
            }),
            new Scene("prompt-extension-review-failed-dark", ColorScheme.dark, showOtherSheet),
            new Scene("prompt-extension-review-other-space", ColorScheme.light, async (page) => {
                await restoreSheetTone(page);
                await page.press(KeySpec.escape);
                await page.waitForCondition(`!document.querySelector(${JSON.stringify(review)})`, 5000, "the failed review acknowledged");
                reviewSpaces = await inSession(page, `(async () => {
                    const { workspaceId, windowId } = session;
                    const spaceId = crypto.randomUUID();
                    await session.send({ $kind: "CreateSpace", workspaceId, windowId, spaceId });
                    await session.send({ $kind: "ShowSpace", windowId, spaceId: space.id });
                    await session.settingsInstall(spaceId, "d".repeat(32));
                    return { added: spaceId, original: space.id };
                })()`);
                await shown(page);
            }),
            new Scene("prompt-extension-review-other-space-canceled", ColorScheme.light, async (page) => {
                await page.press(KeySpec.escape);
                await page.waitForCondition(`!document.querySelector(${JSON.stringify(review)})`, 5000, "the other Space's review canceled");
            }),
            new Scene("prompt-extension-review-copy-labels", ColorScheme.light, async (page) => {
                await inSession(page, `(async () => {
                    const { workspaceId } = session;
                    const other = session.space(${JSON.stringify(reviewSpaces.added)});
                    await session.send({ $kind: "SetSpaceIdentity", workspaceId, spaceId: other.id,
                        name: "Re\\u202Esearch", symbol: other.settings.symbol, accent: other.settings.accent });
                    await session.settingsInstall(space.id, "e".repeat(32));
                })()`);
                await shown(page);
                await page.evaluate(fixture("extensionDownloaded()"));
                await page.evaluate(fixture("extensionAsks()"));
                await page.clickSelector(`${review} .extension-other-spaces button`);
                await page.waitForCondition(
                    `[...document.querySelectorAll(".extension-space")].some((label) => label.textContent.trim() === "Research")`,
                    5000, "the core's cleaned copy destination label",
                );
            }),
            new Scene("prompt-extension-review-copy-labels-canceled", ColorScheme.light, async (page) => {
                await shown(page);
                await page.press(KeySpec.escape);
                await page.waitForCondition(`!document.querySelector(${JSON.stringify(review)})`, 5000, "the copy review canceled");
                const { added, original } = reviewSpaces;
                await inSession(page, `session.removeReviewSpace(${JSON.stringify(added)}, ${JSON.stringify(original)})`);
                await page.waitForCondition(
                    `document.querySelector(".space-content-page.live")?.dataset.spaceContent === ${JSON.stringify(original)} &&
                        !document.querySelector('[data-space-content="${added}"], [data-space-page="${added}"]')`,
                    10_000, "the temporary review Space is gone and the original Space is shown",
                );
            }),
        ];
    }

    /**
     * Raises a download's questions from the fixture page: going on with a file the core judged dangerous,
     * keeping one its engine warned about, and where a file goes, which the shell's chooser answers and a
     * development session, which has no shell, leaves waiting. The fixture ends each download after its scene.
     */
    promptDownloadScenes(url) {
        const sheet = ".sheet-backdrop .sheet";
        let downloadId = null;
        const raise = (page, method, ...args) =>
            page.callSnapshot(`(snapshot) => {
                const fixture = globalThis.crestPromptSnapshotFixture;
                const page = snapshot.pages().find((page) =>
                    page.live.url === ${JSON.stringify(url)});
                if (!page) throw new Error("The download's page is missing.");
                const space = snapshot.space(page.spaceId);
                if (!space) throw new Error("The download's Space is missing.");
                return fixture.${method}(page.id, space.profileId, ...${JSON.stringify(args)});
            }`);
        const end = async (page) => {
            if (downloadId) await page.evaluate(`globalThis.crestPromptSnapshotFixture.downloadEnded(${JSON.stringify(downloadId)})`);
            downloadId = null;
            await page.waitForCondition(`!document.querySelector(${JSON.stringify(sheet)})`, 5000, "no download question");
            await page.waitUntilIdle();
        };
        const shown = async (page) => {
            await page.waitUntilIdle();
            await delay(800);
            if (await page.evaluate(`Boolean(document.querySelector(${JSON.stringify(sheet)}))`))
                await this.waitForPromptSurface(page, sheet);
        };
        return [
            new Scene("prompt-download-risky", ColorScheme.light, async (page) => {
                downloadId = await raise(page, "downloadAsked", true);
                await shown(page);
            }),
            new Scene("prompt-download-keep", ColorScheme.light, async (page) => {
                await end(page);
                downloadId = await raise(page, "downloadWarned");
                await shown(page);
            }),
            new Scene("prompt-download-destination", ColorScheme.light, async (page) => {
                await end(page);
                downloadId = await raise(page, "downloadAsked", false);
                await shown(page);
            }),
            new Scene("prompt-download-ended", ColorScheme.light, end),
        ];
    }

    /** Pins Site Controls, the development host's default-browser and update rows, and window notices. */
    siteControlsAndNoticeScenes() {
        const host = OfflineFixtures.pages[0].host;
        const panel = ".site-control-panel";
        const toggle = `${panel} .site-blocking-switch`;
        const notice = ".notices .notice";
        const settings = '.space-content-page.live [data-testid="settings"]';
        const text = (selector, expected) =>
            `document.querySelector(${JSON.stringify(selector)})?.textContent.trim() === ${JSON.stringify(expected)}`;
        const settingsButton = (title) =>
            `[...document.querySelectorAll('${settings} button')].find((button) => button.textContent.trim() === ${JSON.stringify(title)})`;
        const trigger = ".site-control-trigger";
        const openPanel = async (page) => {
            await page.clickSelector(trigger);
            await this.waitForPromptSurface(page, panel);
        };
        const closePanel = async (page) => {
            await page.press(KeySpec.escape);
            await page.waitForCondition(`!document.querySelector("${panel}")`, 5000, "Site Controls closed");
        };
        const copyNotice = async (page, text) => {
            await page.waitForCondition(
                `document.documentElement.dataset.snapshotClipboard === ${JSON.stringify(text)}`,
                5000,
                "the clipboard received the prepared link",
            );
            await page.waitForCondition(textContentOfNotice, 5000, "URL Copied notice");
            await this.waitForPromptSurface(page, notice);
        };
        const textContentOfNotice = text(notice, "URL Copied");

        return [
            ...this.promptScenePair("site-controls-certificate-unavailable", panel, async (page) => {
                await openPanel(page);
                await page.waitForCondition(
                    `document.querySelector("${panel}")?.textContent.includes("Connection Details Unavailable")`,
                    5000,
                    "connection details unavailable",
                );
            }),
            ...this.promptScenePair("site-controls-saved-permissions", panel, async (page) => {
                for (const [permission, choice] of [["Camera", "Allow"], ["Microphone", "Block"]]) {
                    await page.clickSelector(`${panel} button[aria-label="${permission}: Ask"]`);
                    await page.waitForMenu();
                    await page.clickMenuItem(choice);
                    await page.waitForSelector(`${panel} button[aria-label="${permission}: ${choice}"]`);
                }
                await page.waitForCondition(
                    `!document.querySelector('[role="menu"]')`,
                    5000,
                    "the permission menu closed",
                );
            }),
            ...this.promptScenePair("site-controls-blocking-on", panel, async (page) => {
                await page.waitForSelector(`${toggle}[aria-checked="true"]`);
            }),
            ...this.promptScenePair("site-controls-blocking-off", panel, async (page) => {
                await page.clickSelector(toggle);
                await page.waitForSelector(`${toggle}[aria-checked="false"]`);
            }),
            ...this.promptScenePair("notice-default-browser-unavailable", settings, async (page) => {
                await closePanel(page);
                await this.choosePromptPaletteRow(page, "General");
                await page.waitForSelector(settings);
                await page.waitForCondition(
                    text(`${settings} [data-testid="default-browser-status"]`, "Unavailable"),
                    5000,
                    "the system could not determine the default browser",
                );
            }),
            ...this.promptScenePair("update-unavailable-in-development", settings, async (page) => {
                await this.selectSettingsNav(page, "About");
                await page.waitForCondition(
                    `(${settingsButton("Check for Updates…")})?.disabled === true`,
                    5000,
                    "the update check is disabled without the native updater",
                );
            }),
            ...this.promptScenePair("notice-link-copied", notice, async (page) => {
                await this.closeSettingsToTab(page, host);
                await page.evaluate(`Object.defineProperty(navigator.clipboard, "writeText", {
                    configurable: true,
                    value: async (text) => { document.documentElement.dataset.snapshotClipboard = text; },
                })`);
                await page.focusWindow();
                await page.press(KeySpec.ctrlShiftC);
                await copyNotice(page, OfflineFixtures.pages[0].url);
            }),
            ...this.promptScenePair("notice-markdown-copied", notice, async (page) => {
                await page.waitForCondition(`!document.querySelector("${notice}")`, 5000, "previous notice dismissed");
                await this.choosePromptPaletteRow(page, "Copy Page Link as Markdown");
                await copyNotice(page, `[${host}](${OfflineFixtures.pages[0].url})`);
            }),
            new Scene("notice-nothing-to-copy", ColorScheme.light, async (page) => {
                await page.waitForCondition(`!document.querySelector("${notice}")`, 5000, "previous notice dismissed");
                await page.callSnapshot(`(snapshot) => snapshot.send({
                    $kind: "CreateSpace", workspaceId: snapshot.workspaceId, windowId: snapshot.windowId, spaceId: crypto.randomUUID()
                })`);
                await page.waitForSelector('.space-content-page.live .start-page');
                await page.evaluate('delete document.documentElement.dataset.snapshotClipboard');
                await page.focusWindow();
                await this.pressRecordingNotices(page, [KeySpec.ctrlShiftC]);
                if (await page.evaluate('"snapshotClipboard" in document.documentElement.dataset')) {
                    throw new Error("Copy Page Link wrote to the clipboard from the Start Page.");
                }
            }),
        ];
    }

    /** Pins Site Controls while changing documents, permissions, and native page effects. */
    siteControlsDocumentScenes() {
        const { url, host } = OfflineFixtures.pages[0];
        const certified = OfflineFixtures.pages[1];
        const insecure = new URL(url);
        insecure.protocol = "http:";
        const panel = ".site-control-panel";
        const trigger = ".site-control-trigger";
        const toggle = `${panel} .site-blocking-switch`;
        const camera = `${panel} .site-permission-choice[aria-label^="Camera:"]`;
        const popup = `${panel} .site-popup-notice`;
        const open = async (page) => {
            await page.clickSelector(trigger);
            await this.waitForPromptSurface(page, panel);
        };
        const close = async (page) => {
            await page.clickSelector(trigger);
            await page.waitForCondition(`!document.querySelector("${panel}")`, 5000, "Site Controls closed");
        };
        const reloadCount = (page) =>
            page.callSnapshot(`(snapshot) => {
                const page = snapshot.pages().find((candidate) =>
                    candidate.live.url === ${JSON.stringify(url)});
                return page ? snapshot.reloadCount(page.id) : 0;
            }`);
        const changedBlocking = async (page, blocks, reloads) => {
            await page.clickSelector(toggle);
            await page.waitForSelector(`${toggle}[aria-checked="${blocks}"]`);
            if ((await reloadCount(page)) !== reloads) {
                throw new Error(`Expected ${reloads} reloads after changing blocking.`);
            }
        };

        return [
            ...this.promptScenePair("site-controls-unsaved-and-quick-actions", panel, async (page) => {
                await this.restartInterface(page, ["siteControlsSnapshotFixture"]);
                await this.openFixtureTab(page, url, host);
                await open(page);
                await page.waitForSelector(`${camera}[aria-label="Camera: Ask"]`);
                await page.waitForSelector(`${panel} .site-control-actions button[aria-label="Reload"]`);
            }),
            ...this.promptScenePair("site-controls-camera-menu", '[role="menu"]', async (page) => {
                await page.clickSelector(camera);
                await page.waitForMenu();
            }),
            ...this.promptScenePair("site-controls-camera-changed", panel, async (page) => {
                await page.clickMenuItem("Allow");
                await page.waitForSelector(`${camera}[aria-label="Camera: Allow"]`);
                await close(page);
                await open(page);
                await page.waitForSelector(`${camera}[aria-label="Camera: Allow"]`);
            }),
            ...this.promptScenePair("site-controls-blocking-reloaded-off", panel, async (page) => {
                await page.waitForSelector(`${toggle}[aria-checked="true"]`);
                await changedBlocking(page, false, 1);
            }),
            ...this.promptScenePair("site-controls-blocking-reloaded-on", panel, async (page) => {
                await changedBlocking(page, true, 2);
            }),
            ...this.promptScenePair("site-controls-popup-waiting", popup, async (page) => {
                await page.callSnapshot(`(session) => {
                    const page = session.pages().find((candidate) =>
                        candidate.live.url === ${JSON.stringify(url)});
                    return session.blockPopup(page.id);
                }`);
                await page.waitForSelector(`${popup} .site-popup-allow`);
            }),
            ...this.promptScenePair("site-controls-popup-allowed", popup, async (page) => {
                await page.clickSelector(`${popup} .site-popup-allow`);
                await page.waitForCondition(`!document.querySelector("${popup} .site-popup-allow")`, 5000, "Allow saved");
            }),
            ...this.promptScenePair("site-controls-certificate-present", panel, async (page) => {
                await close(page);
                await page.callSnapshot(`(snapshot) => snapshot.certify(${JSON.stringify(certified.url)})`);
                await this.openFixtureTab(page, certified.url, certified.host);
                await page.waitForSelector(".address-security:not([disabled])");
                await open(page);
                await page.waitForSelector(`${panel} .site-security-review`);
            }),
            ...this.promptScenePair("site-controls-insecure", panel, async (page) => {
                await close(page);
                await this.openFixtureTab(page, insecure.href, host);
                await open(page);
                await page.waitForCondition(
                    `document.querySelector("${panel} .site-security-label")?.textContent.trim() === "Not Secure"`,
                    5000,
                    "insecure HTTP connection",
                );
            }),
            ...this.promptScenePair("site-controls-internal", panel, async (page) => {
                await close(page);
                await page.callSnapshot(`(session) => {
                    const page = session.pages().find((candidate) =>
                        candidate.live.url === ${JSON.stringify(insecure.href)});
                    return session.navigate(page.id, "about:blank");
                }`);
                await page.waitForSelector('.page-frame[src="about:blank"]');
                await open(page);
                await page.waitForCondition(
                    `!document.querySelector("${panel} .site-security")`,
                    5000,
                    "internal page has no web origin",
                );
            }),
        ];
    }

    /** Checks the prepared first frame and the native-effects fence with the bridge delayed. */
    siteControlsPreparationScenes() {
        const { url, host } = OfflineFixtures.pages[0];
        const next = OfflineFixtures.pages[1];
        const panel = ".site-control-panel";
        const trigger = ".site-control-trigger";
        const camera = `${panel} [aria-label="Camera: Allow"]`;
        const popup = `${panel} .site-popup-allow`;
        const pageId = (page) => page.callSnapshot(`(snapshot) =>
            snapshot.pages().find((page) =>
                page.live.url === ${JSON.stringify(url)})?.id`);
        const popupRequests = (page, id) => page.callSnapshot(`(snapshot) =>
            snapshot.popupRequests(${JSON.stringify(id)})`);

        return [
            new Scene("site-controls-prepared-first-frame", ColorScheme.light, async (page) => {
                const delayed = new URL(await page.evaluate("location.href"));
                delayed.search = new URLSearchParams({
                    bridge: delayed.searchParams.get("bridge") ?? "",
                    siteControlsSnapshotFixture: "",
                    answerDelay: "150",
                }).toString();
                await page.navigate(delayed.href);
                await page.waitForSelector(".browser-window");
                await this.openFixtureTab(page, url, host);
                await page.clickSelector(trigger);
                await page.waitForSelector(`${panel} [aria-label="Camera: Ask"]`);
                await page.clickSelector(`${panel} [aria-label="Camera: Ask"]`);
                await page.waitForMenu();
                await page.clickMenuItem("Allow");
                await page.waitForSelector(camera);
                await page.clickSelector(trigger);
                await page.waitForCondition(`!document.querySelector("${panel}")`, 5000, "Site Controls closed");
                await page.waitUntilIdle();

                const frames = await page.evaluate(`new Promise((resolve) => {
                    const started = performance.now();
                    let total = 0;
                    let incomplete = 0;
                    let complete = 0;
                    let settled = 0;
                    document.querySelector(${JSON.stringify(trigger)}).click();
                    const sample = () => {
                        total++;
                        const panel = document.querySelector(${JSON.stringify(panel)});
                        if (panel?.getClientRects().length) {
                            if (document.querySelector(${JSON.stringify(camera)}) &&
                                panel.querySelector('.site-security-label') &&
                                panel.querySelector('.site-control-header') &&
                                panel.querySelector('.site-blocking-switch') &&
                                panel.querySelector('.site-control-actions button') &&
                                panel.querySelector('.site-control-actions button.labelled')) {
                                complete++;
                                if (getComputedStyle(panel).opacity === "1") settled++;
                            } else incomplete++;
                        }
                        if (settled >= 2 || performance.now() - started >= 4000) resolve({ total, incomplete, complete, settled });
                        else requestAnimationFrame(sample);
                    };
                    requestAnimationFrame(sample);
                })`);
                console.log(`Site Controls first frame: ${JSON.stringify(frames)}`);
                if (frames.incomplete !== 0 || frames.settled < 2) throw new Error("Site Controls drew an incomplete frame.");
                await this.waitForPromptSurface(page, panel);
            }),
            new Scene("site-controls-popup-navigation-before-native", ColorScheme.light, async (page) => {
                const id = await pageId(page);
                const spaceId = await page.callSnapshot(`(snapshot) => snapshot.page(${JSON.stringify(id)})?.spaceId`);
                await page.callSnapshot(`(session) => session.blockPopup(${JSON.stringify(id)})`);
                await page.waitForSelector(popup);
                await page.waitUntilIdle();
                const before = await popupRequests(page, id);
                await page.evaluate("window.crestAnswerDelay.hold(true)");
                try {
                    await page.clickSelector(popup);
                    await page.waitForCondition("window.crestAnswerDelay.heldAnswers > 0", 5000, "the accepted Allow reply held");
                    await page.callSnapshot(`(session) =>
                        session.navigate(${JSON.stringify(id)}, ${JSON.stringify(next.url)})`);
                    await page.waitForSelector(`iframe.page-frame[src="${next.url}"]`);
                    await page.waitForCondition(`!document.querySelector(${JSON.stringify(popup)})`, 5000, "the published document changed");
                } finally {
                    await page.evaluate("window.crestAnswerDelay.release()");
                }
                const after = await popupRequests(page, id);
                await page.waitUntilIdle();
                const settled = await popupRequests(page, id);
                const saved = await page.callSnapshot(`(snapshot) =>
                    snapshot.sitePermissions(${JSON.stringify(spaceId)})?.some((record) =>
                        record.origin.host === ${JSON.stringify(host)} && record.permission.name === "popups" && record.decision.grants)`);
                console.log(`Site Controls native popup calls after navigation: ${JSON.stringify(settled)}`);
                if (!saved) throw new Error("The core did not save the original site's popup permission.");
                if (before.permissions !== after.permissions || before.opens !== after.opens ||
                    before.permissions !== settled.permissions || before.opens !== settled.opens) {
                    throw new Error("A popup request reached the engine after its document changed.");
                }
                await this.waitForPromptSurface(page, panel);
            }),
        ];
    }

    /** Verifies that a retained offer cannot start an install after an in-document listing move. */
    siteControlsListingScenes() {
        const { url } = OfflineFixtures.pages[1];
        const first = "https://chromewebstore.google.com/detail/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        const next = "https://chromewebstore.google.com/detail/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        return [
            new Scene("site-controls-stale-listing-install", ColorScheme.light, async (page) => {
                const skipped = await page.callSnapshot(`(session) => {
                    const page = session.pages().find((candidate) =>
                        candidate.live.url === ${JSON.stringify(url)});
                    if (!page) throw new Error("The preceding navigation's page was not found.");
                    return session.skipsMovedListing(
                        page.id, ${JSON.stringify(first)}, ${JSON.stringify(next)});
                }`);
                if (!skipped) throw new Error("A stale listing offer was not fenced from installation.");
            }),
        ];
    }

    /** Pins the remaining permission choices and the panel's document and window boundaries. */
    siteControlsBoundaryScenes() {
        const { url, host } = OfflineFixtures.pages[0];
        const next = OfflineFixtures.pages[1];
        const panel = ".site-control-panel";
        const trigger = ".site-control-trigger";
        const popup = `${panel} .site-popup-allow`;
        const viewport = (page, height) => page.client.send("Emulation.setDeviceMetricsOverride", {
            width: 1440, height, deviceScaleFactor: 1, mobile: false,
        });
        const open = async (page) => {
            await page.clickSelector(trigger);
            await this.waitForPromptSurface(page, panel);
        };
        const start = async (page, flags = []) => {
            await this.restartInterface(page, ["siteControlsSnapshotFixture", ["answerDelay", "1"], ...flags]);
            await this.openFixtureTab(page, url, host);
            await page.waitUntilIdle();
        };
        const restore = async (page) => {
            await viewport(page, 900);
            await this.restartInterface(page, []);
        };
        const active = (page, action) => page.callSnapshot(`(snapshot) => {
            const current = snapshot.pages().find((candidate) => candidate.live.url === ${JSON.stringify(url)});
            if (!current) throw new Error("Expected the fixture page.");
            return (${action})(snapshot, current.id, current.spaceId, current.tabId);
        }`);
        const scrollTo = (page, selector) => page.evaluate(
            `document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: "nearest" })`,
        );
        const row = (title) => `${panel} .site-permission-choice[aria-label^="${title}:"]`;
        const openMenu = async (page, title) => {
            await scrollTo(page, row(title));
            await page.clickSelector(row(title));
            await page.waitForMenu();
        };
        const permissions = [
            "Microphone", "Camera & Microphone", "Location", "Notifications", "Automatic Pop-ups",
            "Automatic Downloads", "External Apps", "Screen Sharing",
        ];
        const preparePopup = async (page) => {
            await start(page);
            await open(page);
            await active(page, "(snapshot, id) => snapshot.blockPopup(id)");
            await page.waitForSelector(popup);
        };
        const askForCamera = (page) => active(page, `(_snapshot, pageId) =>
            globalThis.crestPromptSnapshotFixture.camera(pageId, ${JSON.stringify(host)}, ${JSON.stringify(host)})`);
        const startAtHeight = async (page, height) => {
            await this.restartInterface(page, ["siteControlsSnapshotFixture", "promptSnapshotFixture"]);
            await viewport(page, height);
            await this.openFixtureTab(page, url, host);
        };
        const scrollState = (page) => page.evaluate(`(() => {
            const panel = document.querySelector("${panel}");
            const scroll = panel.querySelector(".site-control-scroll");
            const rect = scroll.getBoundingClientRect();
            const header = panel.querySelector(".site-control-header");
            const waiting = panel.querySelector(".site-permission-request");
            const hit = (element) => {
                const box = element.getBoundingClientRect();
                const at = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
                return element.contains(at);
            };
            const clears = [...scroll.querySelectorAll("button")].filter((button) =>
                ["Clear Cookies", "Clear Cache"].includes(button.textContent.trim()));
            return {
                header: header.getBoundingClientRect().top,
                waiting: waiting.getBoundingClientRect().top,
                pinnedVisible: hit(header) && hit(waiting),
                panelBottom: panel.getBoundingClientRect().bottom,
                scrollTop: scroll.scrollTop,
                max: scroll.scrollHeight - scroll.clientHeight,
                reachesDataActions: clears.length === 2 && clears.every(hit),
                x: rect.x + rect.width / 2,
                y: rect.y + rect.height / 2,
            };
        })()`);
        const shortWindow = (height, end) => new Scene(
            `site-controls-${height}-${end ? "end" : "top"}`,
            ColorScheme.light,
            async (page) => {
                await startAtHeight(page, height);
                await askForCamera(page);
                await this.waitForPromptSurface(page, panel);
                const top = await scrollState(page);
                if (!top.pinnedVisible || top.scrollTop !== 0 || top.panelBottom > height ||
                    (height === 900 && (top.max !== 0 || !top.reachesDataActions))) {
                    throw new Error(`Site Controls did not fit its initial viewport: ${JSON.stringify(top)}`);
                }
                if (!end) return;
                if (top.max > 0) await page.client.send("Input.dispatchMouseEvent", {
                    type: "mouseWheel", x: top.x, y: top.y, deltaX: 0, deltaY: top.max + 100,
                });
                await page.waitForCondition(
                    `(() => {
                        const scroll = document.querySelector("${panel} .site-control-scroll");
                        return Math.abs(scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop) <= 1;
                    })()`, 5000, "the controls scrolled to the end",
                );
                const bottom = await scrollState(page);
                if (!bottom.pinnedVisible || !bottom.reachesDataActions ||
                    bottom.header !== top.header || bottom.waiting !== top.waiting) {
                    throw new Error(`The data controls or pinned rows were out of reach: ${JSON.stringify(bottom)}`);
                }
            },
            restore,
        );

        return [
            ...permissions.flatMap((title, index) => [
                new Scene(`site-controls-permission-menu-${index + 1}`, ColorScheme.light, async (page) => {
                    await start(page);
                    await open(page);
                    await openMenu(page, title);
                }, restore),
                new Scene(`site-controls-permission-choice-${index + 1}`, ColorScheme.light, async (page) => {
                    await start(page);
                    await open(page);
                    await openMenu(page, title);
                    await page.clickMenuItem("Block");
                    await page.waitForSelector(`${panel} button[aria-label="${title}: Block"]`);
                    await scrollTo(page, row(title));
                }, restore),
            ]),
            new Scene("site-controls-popup-refused", ColorScheme.light, async (page) => {
                await preparePopup(page);
                const pageId = await active(page, `(snapshot, id) => {
                    snapshot.refuseNextPopupSave(id);
                    return id;
                }`);
                const outcome = `globalThis.crestSessionSnapshotFixture.refusedPopupSaveStayedLocal(${JSON.stringify(pageId)})`;
                await page.clickSelector(popup);
                await page.waitForCondition(`${outcome} !== undefined`, 5000, "the stale allowance answered");
                if (!(await page.evaluate(outcome))) throw new Error("The save was accepted or reached the engine.");
                await page.waitForSelector(popup);
            }, restore),
            new Scene("site-controls-popup-cleared-on-navigation", ColorScheme.light, async (page) => {
                await preparePopup(page);
                await active(page, `(snapshot, id) => snapshot.navigate(id, ${JSON.stringify(next.url)})`);
                await page.waitForSelector(`iframe.page-frame[src="${next.url}"]`);
                await page.waitForCondition(
                    `!document.querySelector(".site-popup-notice")`, 5000, "the old popup notice cleared",
                );
            }, restore),
            new Scene("site-controls-replaced-during-preparation", ColorScheme.light, async (page) => {
                await start(page);
                await page.evaluate("window.crestAnswerDelay.hold()");
                try {
                    await page.clickSelector(trigger);
                    await page.waitForCondition("window.crestAnswerDelay.heldAnswers > 0", 5000, "Site Controls answer held");
                    await active(page, `(snapshot, id) => snapshot.navigate(id, ${JSON.stringify(next.url)})`);
                    await page.waitForSelector(`iframe.page-frame[src="${next.url}"]`);
                } finally {
                    await page.evaluate("window.crestAnswerDelay.release()");
                }
                await page.waitUntilIdle();
                const heading = await page.evaluate(`document.querySelector("${panel} .site-control-host")?.textContent ?? null`);
                if (heading !== null && heading !== next.host) throw new Error("The replaced document still had a panel.");
            }, restore),
            new Scene("site-controls-error-document", ColorScheme.light, async (page) => {
                await start(page, ["enginePageSnapshotFixture"]);
                await active(page, `(_snapshot, _id, _spaceId, tabId) =>
                    globalThis.crestEnginePageSnapshotFixture.timedOut(tabId, ${JSON.stringify(url)})`);
                await page.waitUntilIdle();
                await open(page);
                await page.waitForSelector(`${panel} .site-security-label`);
            }, restore),
            new Scene("site-controls-locked-space", ColorScheme.light, async (page) => {
                await start(page);
                await open(page);
                await active(page, `async (snapshot, _id, spaceId) => {
                    await snapshot.send({ $kind: "SetSpaceAccess", workspaceId: snapshot.workspaceId, spaceId, policy: 1 });
                    await snapshot.send({ $kind: "LockSpace", spaceId });
                }`);
                await page.waitForSelector(".space-content-page.live .space-access");
                await page.waitForCondition(
                    `!document.querySelector("${panel}, ${trigger}")`, 5000, "Site Controls unavailable in the locked Space",
                );
            }, restore),
            new Scene("site-controls-short-window", ColorScheme.light, async (page) => {
                await start(page);
                await viewport(page, 560);
                await open(page);
            }, restore),
            new Scene("site-controls-short-window", ColorScheme.light, async (page) => {
                await start(page);
                await viewport(page, 560);
                await open(page);
            }, restore),
            ...[900, 720, 560].flatMap((height) => [shortWindow(height, false), shortWindow(height, true)]),
            new Scene("site-controls-waiting-resizes-open-panel", ColorScheme.light, async (page) => {
                const waiting = `${panel} .site-permission-request`;
                const bounds = (selector) => page.evaluate(
                    `document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect().toJSON()`,
                );
                const buttons = (page) => page.evaluate(`[...document.querySelectorAll("${waiting} button")]
                    .map((button) => button.getBoundingClientRect().toJSON())`);
                await startAtHeight(page, 720);
                await open(page);
                const before = await bounds(panel);
                const id = await askForCamera(page);
                await this.waitForPromptSurface(page, waiting);
                const withRequest = await bounds(panel);
                if (withRequest.top !== before.top || withRequest.height <= before.height ||
                    withRequest.bottom > 720) {
                    throw new Error("The open panel did not grow from the same top edge.");
                }
                const shownButtons = await buttons(page);
                const allow = `${waiting} button[aria-label^="Allow"]`;
                await page.pointAt(`document.querySelector(${JSON.stringify(allow)})`, "the waiting Allow button");
                await page.evaluate(`(() => {
                    const scroll = document.querySelector("${panel} .site-control-scroll");
                    scroll.scrollTop = scroll.scrollHeight;
                })()`);
                if (JSON.stringify(await buttons(page)) !== JSON.stringify(shownButtons)) {
                    throw new Error("The waiting buttons moved while the body scrolled.");
                }
                await page.evaluate(
                    `window.crestPromptSnapshotFixture.withdrawPermission(${JSON.stringify(id)})`,
                );
                await page.waitForCondition(
                    `!document.querySelector(${JSON.stringify(waiting)})`, 5000, "the waiting request withdrew",
                );
                const withdrawn = await bounds(panel);
                if (withdrawn.top !== before.top || withdrawn.height !== before.height) {
                    throw new Error("The open panel did not return to its original size.");
                }
            }, restore),
        ];
    }

    /** Captures the registry, disclosure, copy flow and both removal scopes in each appearance. */
    extensionSettingsScenes() {
        const settings = '.space-content-page.live [data-testid="settings"]';
        const sheet = ".sheet-backdrop .sheet, dialog.extension-copy[open]";
        const button = (title) =>
            `[...document.querySelectorAll('${settings} button')].find((el) => el.textContent.trim() === ${JSON.stringify(title)})`;
        const ready = (page, expected) => page.waitForCondition(
            `document.querySelector('${settings}')?.textContent.includes(${JSON.stringify(expected)})`,
            5000,
            expected,
        );
        const disclose = async (page) => {
            const row = `[...document.querySelectorAll('${settings} .settings-extension')]
                .find((row) => row.textContent.includes("Quiet Reader"))?.querySelector('.settings-disclosure')`;
            if (await page.evaluate(`(${row})?.getAttribute("aria-expanded") !== "true"`)) {
                await page.clickElement(row, "Quiet Reader details");
            }
        };
        const putAway = async (page) => {
            await page.press(KeySpec.escape);
            await page.waitForCondition(`!document.querySelector(${JSON.stringify(sheet)})`, 5000, "extension sheet closed");
        };
        const seedSource = (page, populated) => page.callSnapshot(`async (snapshot) => {
            const space = snapshot.space(snapshot.spaceOrder()[0]);
            globalThis.crestExtensionSnapshotFixture.seed(space.profileId, ${populated});
            await snapshot.send({$kind: "ListExtensions", spaceId: space.id, engine: {tag: 0}});
        }`);
        const anotherSpace = (page, grouped) => page.callSnapshot(`async (snapshot) => {
            const { workspaceId, windowId } = snapshot;
            const source = snapshot.space(snapshot.spaceOrder()[0]);
            const ids = ["e0100000-0000-4000-8000-000000000001", "e0100000-0000-4000-8000-000000000002"];
            if (${grouped}) {
                await snapshot.send({$kind: "AddSubSpace", workspaceId, windowId, spaceId: "e0100000-0000-4000-8000-000000000003", fromSpaceId: source.id});
            } else {
                for (const [index, spaceId] of ids.entries()) {
                    await snapshot.send({$kind: "CreateSpace", workspaceId, windowId, spaceId});
                    const space = snapshot.space(spaceId);
                    globalThis.crestExtensionSnapshotFixture.seed(space.profileId, index === 0);
                    await snapshot.send({$kind: "ListExtensions", spaceId, engine: {tag: 0}});
                }
            }
            await snapshot.send({$kind: "ShowSpace", windowId, spaceId: source.id});
        }`);
        return [
            ...this.promptScenePair("extension-settings-empty", settings, async (page) => {
                await this.restartInterface(page, ["extensionSnapshotFixture"]);
                await page.waitUntilIdle();
                await this.openSpaceExtensions(page, "Practice");
                await ready(page, "No extensions");
            }),
            ...this.promptScenePair("extension-settings-installed", settings, async (page) => {
                await seedSource(page, true);
                await ready(page, "Quiet Reader");
            }),
            ...this.promptScenePair("extension-settings-row", settings, disclose),
            ...this.promptScenePair("extension-settings-copy", sheet, async (page) => {
                await anotherSpace(page, false);
                await this.openSpaceExtensions(page, "Practice");
                await disclose(page);
                await page.clickElement(button("Install a copy in other spaces"), "copy extension");
                await page.waitForCondition(
                    "document.querySelectorAll('.extension-spaces .extension-space').length === 1",
                    5000,
                    "only the Space without the extension is offered",
                );
            }),
            ...this.promptScenePair("extension-settings-remove", sheet, async (page) => {
                await putAway(page);
                await page.clickElement(button("Remove Extension"), "remove extension");
            }),
            ...this.promptScenePair("extension-settings-remove-group", sheet, async (page) => {
                await putAway(page);
                await anotherSpace(page, true);
                await this.openSpaceExtensions(page, "Practice");
                await disclose(page);
                await page.clickElement(button("Remove Extension"), "remove the group's extension");
            }),
        ];
    }

    /** Pins the refusal from listing extensions in a real private workspace. */
    privateExtensionScenes() {
        const settings = '.space-content-page.live [data-testid="settings"]';
        return this.promptScenePair("prompt-extension-private-refusal", settings, async (page) => {
            await this.restartInterface(page, ["promptSnapshotFixture", "promptSnapshotPrivate"]);
            await this.openSpaceExtensions(page, "Private");
            await page.waitForCondition(
                `document.querySelector('${settings}')?.textContent.match(/Private windows don’t run extensions|Extensions can’t be changed in a private window/)`,
                5000,
                "the private Space's extension refusal",
            );
        });
    }

    /** Opens the per-Space pane, rather than the similarly named Settings destination. */
    async openSpaceExtensions(page, name) {
        const settings = '.space-content-page.live [data-testid="settings"]';
        await page.focusWindow();
        if (!(await page.evaluate(`Boolean(document.querySelector('${settings}'))`))) {
            await page.press(KeySpec.ctrlComma);
            await page.waitForSelector(settings);
        }
        await this.selectSettingsNav(page, name);
        await this.selectSpaceSettingsTab(page, settings, "Extensions");
    }

    /**
     * Pins About's software updates, General's default browser and the
     * window's notices against the shell's readings, which the stand-in
     * (`ShellSnapshotFixture`) gives a development window: each step an
     * installed build's updater reaches, each answer Windows gives about the
     * default browser, a copy the clipboard refused, and a native notice.
     */
    shellReadingScenes() {
        const { url, host } = OfflineFixtures.pages[0];
        const settings = '.space-content-page.live [data-testid="settings"]';
        const notice = ".notices .notice";
        const status = `${settings} [data-testid="default-browser-status"]`;
        const fixture = "globalThis.crestShellSnapshotFixture";
        const button = (title) =>
            `[...document.querySelectorAll('${settings} button')].find((candidate) => candidate.textContent.trim() === ${JSON.stringify(title)})`;
        const rowTitled = (title) =>
            `[...document.querySelectorAll('${settings} .settings-row-title')].some((row) => row.textContent.trim() === ${JSON.stringify(title)})`;
        const tell = (page, call) => page.evaluate(`${fixture}.${call}`);
        const press = async (page, title) => {
            await page.waitForCondition(`(${button(title)})?.disabled === false`, 5000, `"${title}" enabled`);
            await page.clickElement(button(title), `button "${title}"`);
        };
        // The spinner turns forever; it stands still where it starts, so two captures agree.
        const stillSpinners = (page) =>
            page.evaluate(`document.getAnimations()
                .filter((animation) => animation.animationName === "settings-spin")
                .forEach((animation) => {
                    animation.pause();
                    animation.currentTime = 0;
                })`);
        const step = (page, title) =>
            page.waitForCondition(rowTitled(title), 5000, `the update step "${title}"`);
        const reading = (page, title, offered) =>
            page.waitForCondition(
                `document.querySelector(${JSON.stringify(status)})?.textContent.trim() === ${JSON.stringify(title)} && Boolean(${button("Open Settings…")}) === ${offered}`,
                5000,
                `the default browser reading "${title}"`,
            );
        const check = async (page, answer, title, offered) => {
            await tell(page, `answerDefaultBrowser(${JSON.stringify(answer)})`);
            await page.clickSelector('[data-testid="check-default-browser-status"]');
            await reading(page, title, offered);
        };
        const noticeSaying = (page, text) =>
            page.waitForCondition(
                `document.querySelector(${JSON.stringify(notice)})?.textContent.trim() === ${JSON.stringify(text)}`,
                5000,
                `the notice "${text}"`,
            );
        const noticeGone = (page) =>
            page.waitForCondition(`!document.querySelector(${JSON.stringify(notice)})`, 10_000, "the notice gone");

        return [
            ...this.promptScenePair("update-installed-idle", settings, async (page) => {
                await page.evaluate(`localStorage.removeItem("crest.softwareUpdates.lastCheck")`);
                await this.restartInterface(page, ["shellSnapshotFixture"]);
                await page.waitForSelector(".browser-window");
                await this.clearPracticeTabs(page);
                await this.openFixtureTab(page, url, host);
                await this.choosePromptPaletteRow(page, "General");
                await page.waitForSelector(settings);
                await this.selectSettingsNav(page, "About");
                await page.waitForCondition(`(${button("Check for Updates…")})?.disabled === false`, 5000, "an installed build checks");
            }),
            ...this.promptScenePair("update-available-notice", notice, async (page) => {
                await tell(page, `offer("0.11.95", 1095)`);
                // Turning automatic checks back on checks at once when none has run within the hour.
                await page.clickElement(this.settingsSwitchLocator("Check for updates automatically"), "automatic checks off");
                await page.clickElement(this.settingsSwitchLocator("Check for updates automatically"), "automatic checks on");
                await noticeSaying(page, "Crest 0.11.95 is available in Settings › About");
                await step(page, "Update Available");
            }),
            ...this.promptScenePair("update-available", settings, async (page) => {
                await noticeGone(page);
            }),
            ...this.promptScenePair("update-downloading", settings, async (page) => {
                await tell(page, "holdInstall(262144, 1048576)");
                await press(page, "Download and Install");
                await step(page, "Downloading Update");
                await page.waitForCondition(
                    `document.querySelector('${settings} progress')?.value === 0.25`,
                    5000,
                    "a quarter downloaded",
                );
            }),
            ...this.promptScenePair("update-install-refused", settings, async (page) => {
                await tell(page, `releaseInstall({ result: "failed", reason: "signature" })`);
                await step(page, "Update Check Failed");
            }),
            ...this.promptScenePair("update-check-unreachable", settings, async (page) => {
                await press(page, "Dismiss");
                await tell(page, "unreachable()");
                await press(page, "Check for Updates…");
                await step(page, "Update Check Failed");
            }),
            ...this.promptScenePair("update-checking", settings, async (page) => {
                await press(page, "Dismiss");
                await tell(page, "upToDate()");
                await tell(page, "holdFeed()");
                await press(page, "Check for Updates…");
                await step(page, "Checking for Updates");
                await stillSpinners(page);
            }),
            ...this.promptScenePair("update-up-to-date", settings, async (page) => {
                await tell(page, "releaseFeed()");
                await step(page, "Crest Is Up to Date");
            }),
            ...this.promptScenePair("update-installing", settings, async (page) => {
                await press(page, "Dismiss");
                await tell(page, `offer("0.11.95", 1095)`);
                await tell(page, `releaseInstall({ result: "installing" })`);
                await press(page, "Check for Updates…");
                await step(page, "Update Available");
                await press(page, "Download and Install");
                await step(page, "Installing Update");
                await stillSpinners(page);
            }),
            ...this.promptScenePair("default-browser-unavailable", settings, async (page) => {
                await this.selectSettingsNav(page, "General");
                await reading(page, "Unavailable", false);
            }),
            ...this.promptScenePair("default-browser-is-default", settings, async (page) => {
                await check(page, "isDefault", "Crest", false);
            }),
            ...this.promptScenePair("default-browser-another-browser", settings, async (page) => {
                await check(page, "notDefault", "Another browser", true);
            }),
            ...this.promptScenePair("default-browser-unregistered", settings, async (page) => {
                await check(page, "unregistered", "Unavailable", false);
            }),
            ...this.promptScenePair("default-browser-cannot-tell", settings, async (page) => {
                await check(page, "unknown", "Unavailable", true);
            }),
            ...this.promptScenePair("notice-unavailable-feature", notice, async (page) => {
                await this.closeSettingsToTab(page, host);
                await tell(page, "unavailable(5)");
                await noticeSaying(page, "The eye dropper is not available in Crest yet.");
            }),
            ...this.promptScenePair("notice-unavailable-unknown", notice, async (page) => {
                await noticeGone(page);
                await tell(page, "unavailable(99)");
                await noticeSaying(page, "This is not available in Crest yet.");
            }),
            new Scene("notice-copy-refused", ColorScheme.light, async (page) => {
                await noticeGone(page);
                await page.evaluate(`Object.defineProperty(navigator.clipboard, "writeText", {
                    configurable: true,
                    value: async () => { throw new DOMException("The clipboard refused the text.", "NotAllowedError"); },
                })`);
                await page.focusWindow();
                await this.pressRecordingNotices(page, [KeySpec.ctrlShiftC]);
                const seen = await page.evaluate("document.documentElement.dataset.snapshotNotices");
                if (seen) throw new Error(`A copy the clipboard refused showed "${seen}".`);
            }),
        ];
    }

    /**
     * Probes the Windows updater's feed reading and its gate with real feed
     * documents the stand-in serves (`ShellSnapshotFixture.feedDocument`):
     * each scene checks for updates through About and asserts what the
     * settings show, and that no install was asked for where none may be.
     */
    updateFeedScenes() {
        const { url, host } = OfflineFixtures.pages[0];
        const settings = '.space-content-page.live [data-testid="settings"]';
        const fixture = "globalThis.crestShellSnapshotFixture";
        const sparkle = "http://www.andymatuschak.org/xml-namespaces/sparkle";
        const button = (title) =>
            `[...document.querySelectorAll('${settings} button')].find((candidate) => candidate.textContent.trim() === ${JSON.stringify(title)})`;
        const rowTitled = (title) =>
            `[...document.querySelectorAll('${settings} .settings-row-title')].some((row) => row.textContent.trim() === ${JSON.stringify(title)})`;
        const detail = (text) =>
            `[...document.querySelectorAll('${settings} .settings-row-subtitle')].some((line) => line.textContent.trim() === ${JSON.stringify(text)})`;
        const item = ({
            version = "0.11.99",
            build = "1099",
            length = "1048576",
            address = "https://updates.invalid/Crest-Setup.exe",
            signature = "AAAA",
            tag = null,
            title = `Crest ${version}`,
        } = {}) =>
            `<item><title>${title}</title><sparkle:version>${build}</sparkle:version>` +
            (version === null ? "" : `<sparkle:shortVersionString>${version}</sparkle:shortVersionString>`) +
            (tag === null ? "" : `<sparkle:channel>${tag}</sparkle:channel>`) +
            `<enclosure url="${address}" length="${length}" sparkle:os="windows" sparkle:edSignature="${signature}"` +
            ` type="application/octet-stream"/></item>`;
        const feed = (items, prolog = "") =>
            `<?xml version="1.0" encoding="utf-8"?>${prolog}<rss version="2.0" xmlns:sparkle="${sparkle}">` +
            `<channel><title>Crest</title>${items.join("")}</channel></rss>`;
        const tell = (page, call) => page.evaluate(`${fixture}.${call}`);
        const press = async (page, title) => {
            await page.waitForCondition(`(${button(title)})?.disabled === false`, 5000, `"${title}" enabled`);
            await page.clickElement(button(title), `button "${title}"`);
        };
        const step = (page, title) => page.waitForCondition(rowTitled(title), 15_000, `the update step "${title}"`);
        const shows = async (page, text) => {
            if (!(await page.evaluate(detail(text)))) throw new Error(`The update step does not read "${text}".`);
        };
        // About shows the install button while a release is offered, so start each manual check afresh.
        const fresh = async (page) => {
            await this.restartInterface(page, ["shellSnapshotFixture"]);
            await page.waitForSelector(".browser-window");
            await this.choosePromptPaletteRow(page, "General");
            await page.waitForSelector(settings);
            await this.selectSettingsNav(page, "About");
            await page.waitForCondition(`Boolean(${button("Check for Updates…")})`, 5000, "nothing under way");
        };
        const check = async (page, document, title) => {
            await fresh(page);
            await tell(page, `feedDocument(${JSON.stringify(document)})`);
            await press(page, "Check for Updates…");
            await step(page, title);
        };
        const noInstall = async (page) => {
            const requests = await page.evaluate(`${fixture}.installRequests`);
            if (requests !== 0) throw new Error(`The updater asked the shell to install ${requests} time(s).`);
        };
        const isolatedFeedScene = (name, arrange) => new Scene(name, ColorScheme.light, async (page) => {
            const saved = await page.evaluate(`Object.entries(localStorage).filter(
                ([key]) => key.startsWith("crest.softwareUpdates.")
            )`);
            try {
                await arrange(page);
            } finally {
                await page.evaluate(`(() => {
                    ${fixture}?.feedDocument(${JSON.stringify(feed([]))});
                    for (const key of Object.keys(localStorage)) {
                        if (key.startsWith("crest.softwareUpdates.")) localStorage.removeItem(key);
                    }
                    for (const [key, value] of ${JSON.stringify(saved)}) localStorage.setItem(key, value);
                })()`);
            }
        });

        return [
            new Scene("update-feed-number-spellings", ColorScheme.light, async (page) => {
                await this.restartInterface(page, ["shellSnapshotFixture"]);
                await page.waitForSelector(".browser-window");
                await this.clearPracticeTabs(page);
                await this.openFixtureTab(page, url, host);
                // Builds and lengths spelled any way but plain decimal digits drop their release.
                const spelled = ["0x500", "1e4", "+1100", "1100.0", "0b10101010101", "9007199254740993", "1 100", "１２００"];
                await check(
                    page,
                    feed([
                        ...spelled.map((build) => item({ version: "0.12.0", build })),
                        item({ version: "0.12.1", build: "1200", length: "1e6" }),
                        item({ version: "0.12.2", build: "1201", length: "0x100000" }),
                        item({ version: "0.11.95", build: " 1095\n" }),
                    ]),
                    "Update Available",
                );
                await shows(page, "Version 0.11.95");
                await noInstall(page);
            }),
            isolatedFeedScene("update-feed-doctype", async (page) => {
                // A feed that declares a document type is refused before it is parsed, whatever its case.
                const good = [item({ version: "0.11.99", build: "1099" })];
                await check(page, feed(good, '<!DOCTYPE rss [<!ENTITY v "0.11.99">]>'), "Update Check Failed");
                await check(page, feed(good, "<!doctype rss>"), "Update Check Failed");
                // The updater refuses declaration markers even when the feed quotes them as text.
                const quoted = item({ version: "0.11.99", build: "1099" }).replace(
                    "</item>",
                    "<description><![CDATA[<!DOCTYPE html><p>Notes</p>]]></description></item>",
                );
                await check(page, feed([quoted]), "Update Check Failed");
                await check(page, feed(good, "<!-- <![CDATA[ <!dOcTyPe rss> ]]> -->"), "Update Check Failed");
                await noInstall(page);
            }),
            isolatedFeedScene("update-feed-missing-short-version", async (page) => {
                await check(
                    page,
                    feed([item({ version: null, title: "0.11.80", build: "1099" })]),
                    "Crest Is Up to Date",
                );
                await noInstall(page);
            }),
            new Scene("update-feed-many-items", ColorScheme.light, async (page) => {
                // Only the first items are walked: a release after ten thousand others is never read.
                const old = Array.from({ length: 10_000 }, () => item({ version: "0.10.0", build: "1000" }));
                await check(page, feed([...old, item({ version: "0.11.99", build: "1099" })]), "Crest Is Up to Date");
                await noInstall(page);
            }),
            new Scene("update-feed-ineligible-first", ColorScheme.light, async (page) => {
                // Releases of another channel and older builds take no place the good release needs.
                const nightly = Array.from({ length: 64 }, (_, index) =>
                    item({ version: "0.12.0", build: String(1200 + index), tag: "nightly" }),
                );
                const older = Array.from({ length: 64 }, () => item({ version: "0.10.0", build: "1000" }));
                await check(
                    page,
                    feed([...nightly, ...older, item({ version: "0.11.99", build: "1099" })]),
                    "Update Available",
                );
                await shows(page, "Version 0.11.99");
                await noInstall(page);
            }),
            new Scene("update-feed-oversized-fields", ColorScheme.light, async (page) => {
                // A field longer than it may be drops its release, however new.
                await check(
                    page,
                    feed([
                        item({ version: "0.12.0", build: "1200", address: `https://updates.invalid/${"a".repeat(3000)}` }),
                        item({ version: "0.12.1", build: "1201", signature: "A".repeat(200) }),
                        item({ version: "0.12.2", build: "1202", length: `${"0".repeat(70)}1` }),
                        item({ version: `0.12.3${" ".repeat(300)}`, build: "1203" }),
                        item({ version: "0.12.4", build: "1204", tag: `development${" ".repeat(100)}` }),
                        item({ version: "0.11.95", build: "1095" }),
                    ]),
                    "Update Available",
                );
                await shows(page, "Version 0.11.95");
                await noInstall(page);
            }),
            new Scene("update-feed-separators", ColorScheme.light, async (page) => {
                // A line or paragraph separator never reaches the settings; around a version, it is not part of it.
                const line = String.fromCharCode(0x2028);
                const paragraph = String.fromCharCode(0x2029);
                await check(page, feed([item({ version: `${paragraph}0.11.95${line}`, build: "1095" })]), "Update Available");
                await shows(page, "Version 0.11.95");
                const separated = await page.evaluate(
                    `[...document.querySelectorAll('${settings} .settings-row-subtitle')].some((text) => /[\\u2028\\u2029]/.test(text.textContent))`,
                );
                if (separated) throw new Error("A separator from the feed reached the settings.");
                await noInstall(page);
            }),
            new Scene("update-recheck-unreadable", ColorScheme.light, async (page) => {
                // A build the shell cannot read just before an install fails closed: no install is asked for.
                await check(page, feed([item({ version: "0.11.95", build: "1095" })]), "Update Available");
                await tell(page, "unreadableSettings()");
                await press(page, "Download and Install");
                await step(page, "Update Check Failed");
                await shows(page, "This copy of Crest can't install updates.");
                await noInstall(page);
            }),
            new Scene("update-overlapping-checks", ColorScheme.light, async (page) => {
                // A scheduled check overtaken by the person's own applies nothing when its answer comes late.
                const address = new URL(await page.evaluate("location.href"));
                const next = new URL(address.origin);
                next.searchParams.set("bridge", address.searchParams.get("bridge") ?? "");
                next.searchParams.set("shellSnapshotFixture", "");
                next.searchParams.set("answerDelay", "1");
                await page.evaluate(`localStorage.removeItem("crest.softwareUpdates.lastCheck")`);
                await page.navigate(next.href);
                await page.waitForSelector(".browser-window", 30_000);
                await this.choosePromptPaletteRow(page, "General");
                await page.waitForSelector(settings);
                await this.selectSettingsNav(page, "About");
                await page.waitForCondition(`Boolean(${button("Check for Updates…")})`, 5000, "nothing under way");
                await page.waitUntilIdle();
                await page.evaluate(`(() => {
                    window.__snapshotUpdateNotices = [];
                    window.__snapshotUpdateObserver = new MutationObserver(() => {
                        for (const notice of document.querySelectorAll(".notices .notice"))
                            window.__snapshotUpdateNotices.push(notice.textContent.trim());
                    });
                    window.__snapshotUpdateObserver.observe(document.body, { childList: true, subtree: true });
                    window.crestRefreshCheck.enabled = false;
                    window.crestAnswerDelay.hold();
                })()`);
                await tell(page, `offer("0.11.95", 1095)`);
                const automatic = this.settingsSwitchLocator("Check for updates automatically");
                await page.clickElement(automatic, "automatic checks off");
                await page.clickElement(automatic, "automatic checks on");
                await page.waitForCondition("window.crestAnswerDelay.heldAnswers >= 1", 10_000, "the scheduled check held");
                await tell(page, "upToDate()");
                await press(page, "Check for Updates…");
                await page.waitForCondition("window.crestAnswerDelay.heldAnswers >= 2", 10_000, "both checks held");
                await page.evaluate(`(() => { window.crestAnswerDelay.release(); window.crestRefreshCheck.enabled = true; })()`);
                await step(page, "Crest Is Up to Date");
                await page.waitUntilIdle();
                await page.evaluate("new Promise((resolve) => setTimeout(resolve, 500))");
                const seen = await page.evaluate(`(() => {
                    window.__snapshotUpdateObserver.disconnect();
                    return window.__snapshotUpdateNotices.join(" | ");
                })()`);
                if (seen) throw new Error(`The overtaken scheduled check still showed "${seen}".`);
                if (!(await page.evaluate(rowTitled("Crest Is Up to Date"))))
                    throw new Error("The overtaken scheduled check replaced the person's newer answer.");
                await noInstall(page);
            }),
            isolatedFeedScene("update-withdrawn-offer", async (page) => {
                await check(page, feed([item()]), "Update Available");
                const automatic = this.settingsSwitchLocator("Check for updates automatically");
                const wasOn = await page.evaluate(`(${automatic}).getAttribute("aria-checked") === "true"`);
                try {
                    if (wasOn) await page.clickElement(automatic, "automatic checks off");
                    await tell(page, "upToDate()");
                    await page.evaluate('localStorage.removeItem("crest.softwareUpdates.lastCheck")');
                    await page.clickElement(automatic, "automatic checks on");
                    await step(page, "Crest Is Up to Date");
                    if (await page.evaluate(`Boolean(${button("Download and Install")})`)) {
                        throw new Error("A withdrawn update can still be installed.");
                    }
                    await noInstall(page);
                } finally {
                    const isOn = await page.evaluate(`(${automatic}).getAttribute("aria-checked") === "true"`);
                    if (isOn !== wasOn) await page.clickElement(automatic, "restore automatic checks");
                }
            }),
            new Scene("update-feed-unreadable-version", ColorScheme.light, async (page) => {
                // A release showing a version the gate cannot read is never offered, however great its build.
                await check(page, feed([item({ version: "0.11.99-beta", build: "1099" })]), "Crest Is Up to Date");
                await noInstall(page);
            }),
            new Scene("update-recheck-refused", ColorScheme.light, async (page) => {
                // When the build read just before the install is no longer older, the shell is asked for nothing.
                await check(page, feed([item({ version: "0.11.95", build: "1095" })]), "Update Available");
                await tell(page, `reinstalled("0.11.95", 1095)`);
                await press(page, "Download and Install");
                await step(page, "Crest Is Up to Date");
                await noInstall(page);
            }),
            isolatedFeedScene("update-recheck-rejected", async (page) => {
                await check(page, feed([item()]), "Update Available");
                await tell(page, "refuseNextUpdateQuery()");
                await press(page, "Download and Install");
                await step(page, "Update Check Failed");
                await shows(page, "This copy of Crest can't install updates.");
                await noInstall(page);
            }),
        ];
    }

    /** Chooses an exact palette action, keeping the browser's own shortcuts out of the scene. */
    async choosePromptPaletteRow(page, title) {
        const start = '.space-content-page.live .start-page input[role="combobox"]';
        const overlay = '[role="dialog"][aria-label="Command Palette"] input[role="combobox"]';
        const input = (await page.evaluate(`Boolean(document.querySelector(${JSON.stringify(start)}))`)) ? start : overlay;
        if (input === overlay) {
            await page.focusWindow();
            await page.press(KeySpec.ctrlT);
        }
        await page.clickSelector(input);
        await page.type(title);
        await page.clickSelector(`.palette-row[role="option"][aria-label="${title}"]`);
    }

    /** Takes the same settled surface in both schemes before the next scene changes it. */
    promptScenePair(name, selector, arrange) {
        return ColorScheme.all.map((scheme) => new Scene(`${name}-${scheme.value}`, scheme, async (page) => {
            if (scheme === ColorScheme.light) await arrange(page);
            await page.waitForCondition(
                `document.documentElement.dataset.appearance === ${JSON.stringify(scheme.value)}`,
                5000,
                `the ${scheme.value} appearance`,
            );
            await this.waitForPromptSurface(page, selector);
        }));
    }

    /** Waits until the selected palette row's opening hint is legible at rest. */
    async waitForPaletteOpeningHint(page, title) {
        const selector = '[role="dialog"][aria-label="Command Palette"] [role="option"][aria-selected="true"] .palette-row-opening';
        await page.waitForCondition(`(() => {
            const hint = document.querySelector(${JSON.stringify(selector)});
            return hint?.textContent.trim() === ${JSON.stringify(title)}
                && getComputedStyle(hint).filter === "none" && hint.getAnimations().length === 0;
        })()`, 5000, `the ${title} hint at rest`);
    }

    /** Waits for a surface to finish appearing before writing its pixels or DOM. */
    async waitForPromptSurface(page, selector) {
        await page.bringToFront();
        await page.waitForCondition(
            `(() => {
                const surface = document.querySelector(${JSON.stringify(selector)});
                const backdrop = surface?.closest(".sheet-backdrop");
                return surface?.getClientRects().length > 0 &&
                    getComputedStyle(surface).opacity === "1" &&
                    (!backdrop || getComputedStyle(backdrop).opacity === "1");
            })()`,
            5000,
            `${selector} fully visible`,
        );
        await page.waitUntilIdle();
    }

    // #endregion

    // #region Actions - Interactions

    async clearPracticeTabs(page) {
        await this.deletePinnedTabIfPresent(page, "Calendar");
        const savedExpanded = await page.evaluate(
            `document.querySelector('button[aria-label$=" saved tabs"]')?.getAttribute("aria-expanded") === "true"`,
        );
        if (!savedExpanded) {
            await page.clickSelector('button[aria-label$=" saved tabs"]');
            await page.waitForCondition(
                `document.querySelector('button[aria-label$=" saved tabs"]')?.getAttribute("aria-expanded") === "true"`,
                5000,
                "saved tabs expand",
            );
        }
        await this.deleteTabIfPresent(page, "Wikipedia");
        await page.clickSelector('button[aria-label="Space Actions"]');
        await page.waitForMenu(1);
        await page.clickMenuItem("Clear All Tabs");
        await page.waitForCondition(`!document.querySelector('[role="menu"]')`, 5000, "clear menu close");
        await page.waitForCondition(
            `document.querySelectorAll('.tab-row, .pinned-tile').length === 0`,
            5000,
            "practice tabs removed",
        );
    }

    async deleteTabIfPresent(page, title) {
        const exists = await page.evaluate(`Boolean(${this.sidebarTabLocator(title)})`);
        if (!exists) return;
        await this.rightClickSidebarTab(page, title);
        await page.waitForMenu(1);
        await page.clickMenuItem("Delete Tab");
        await page.waitForCondition(`!(${this.sidebarTabLocator(title)})`, 5000, `delete tab "${title}"`);
    }

    async deletePinnedTabIfPresent(page, title) {
        const locator = `[...document.querySelectorAll('.pinned-tile')].find((el) => el.getAttribute("title") === ${JSON.stringify(title)} || el.textContent?.includes(${JSON.stringify(title)}) || true)`;
        const hasPins = await page.evaluate(`document.querySelectorAll('.pinned-tile').length > 0`);
        if (!hasPins) return;
        await page.rightClickElement(locator, `pinned tile "${title}"`);
        await page.waitForMenu(1);
        await page.clickMenuItem("Delete Tab");
        await page.waitForCondition(
            `document.querySelectorAll('.pinned-tile').length === 0`,
            5000,
            "pinned tab deleted",
        );
    }

    async openFixtureTab(page, url, expectedHost) {
        const hasOverlayPalette = await page.evaluate(
            `Boolean(document.querySelector('[role="dialog"][aria-label="Command Palette"]'))`,
        );
        const hasStartPageInput = await page.evaluate(
            `Boolean(document.querySelector('.start-page input[role="combobox"]'))`,
        );
        if (!hasOverlayPalette && !hasStartPageInput) {
            await page.focusWindow();
            await page.press(KeySpec.ctrlT);
            await page.waitForSelector('[role="dialog"][aria-label="Command Palette"] input[role="combobox"]');
        }
        const inputSelector = hasStartPageInput
            ? '.start-page input[role="combobox"]'
            : '[role="dialog"][aria-label="Command Palette"] input[role="combobox"]';
        await page.clickSelector(inputSelector);
        await page.type(url);
        await page.waitForCondition(
            `document.querySelector(${JSON.stringify(inputSelector)})?.value === ${JSON.stringify(url)}`,
            5000,
            `typed ${url}`,
        );
        await page.press(KeySpec.enter);
        await page.waitForCondition(
            `[...document.querySelectorAll('.tab-row')].some((el) => el.textContent?.includes(${JSON.stringify(expectedHost)}))`,
            10_000,
            `tab "${expectedHost}"`,
        );
        await page.waitForCondition(
            `[...document.querySelectorAll('iframe.page-frame')].some((frame) => frame.getAttribute("src") === ${JSON.stringify(url)} && frame.style.visibility === "visible")`,
            10_000,
            `frame "${url}"`,
        );
    }

    async pinTab(page, title) {
        await this.rightClickSidebarTab(page, title);
        await page.waitForMenu(1);
        await page.clickMenuItem("Pin Tab");
        await page.waitForCondition(`document.querySelectorAll('.pinned-tile').length === 1`, 5000, "pinned tile");
    }

    sidebarTabLocator(title) {
        return `[...document.querySelectorAll('.space-page:not([aria-hidden]) .tab-row')].find((el) => el.textContent?.includes(${JSON.stringify(title)}))`;
    }

    async selectSidebarTab(page, title) {
        await page.clickElement(this.sidebarTabLocator(title), `tab "${title}"`);
    }

    async rightClickSidebarTab(page, title) {
        await page.rightClickElement(this.sidebarTabLocator(title), `tab "${title}"`);
    }

    async selectSettingsNav(page, title) {
        const locator = `[...document.querySelectorAll('aside[aria-label="Settings"] nav button')].find((el) => el.textContent?.trim() === ${JSON.stringify(title)})`;
        await page.clickElement(locator, `settings nav "${title}"`);
        await page.waitForCondition(
            `(${locator})?.getAttribute("aria-current") === "true"`,
            5000,
            `settings page "${title}" selected`,
        );
    }

    async openAppearanceSettings(page) {
        const liveSettings = '.space-content-page.live [data-testid="settings"]';
        await page.focusWindow();
        await page.press(KeySpec.ctrlComma);
        await page.waitForSelector(liveSettings);
        const nav = `[...document.querySelectorAll('${liveSettings} aside[aria-label="Settings"] nav button')].find((el) => el.textContent?.trim() === "Appearance")`;
        await page.clickElement(nav, 'settings nav "Appearance"');
        await page.waitForCondition(
            `(${nav})?.getAttribute("aria-current") === "true"`,
            5000,
            'settings page "Appearance" selected',
        );
        await page.waitForSelector(`${liveSettings} [data-testid="tab-scale"]`);
    }

    async closeSettingsToTab(page, host) {
        await this.selectSidebarTab(page, host);
        await page.waitForCondition(
            `!document.querySelector('.space-content-page.live [data-testid="settings"]')`,
            5000,
            "settings hidden",
        );
    }

    async toggleSettingsSwitch(page, title) {
        const locator = `[...document.querySelectorAll('.space-content-page.live [data-testid="settings"] .settings-row')].find((row) => row.querySelector('.settings-row-title')?.textContent?.trim() === ${JSON.stringify(title)})?.querySelector('button[role="switch"]')`;
        await page.clickElement(locator, `switch "${title}"`);
    }

    /**
     * Puts away a find bar Find showed. Escape goes only to a bar that is there: with none, the
     * key reaches headless Chrome itself, whose own window then covers the interface's.
     */
    async dismissFindBar(page) {
        const findBar = `document.querySelector('[role="search"][aria-label="Find in Page"]')`;
        if (!(await page.evaluate(`Boolean(${findBar})`))) return;
        await page.press(KeySpec.escape);
        await page.waitForCondition(`!${findBar}`, 5000, "find bar dismissal");
    }

    async dismissPalette(page) {
        await page.press(KeySpec.escape);
        await page.waitForCondition(
            `!document.querySelector('[role="dialog"][aria-label="Command Palette"]')`,
            5000,
            "palette dismissal",
        );
        await page.waitUntilIdle();
    }

    /**
     * Presses `keys` one after another, recording each notice the window posts on the document's
     * `data-snapshot-notices`, and waits for the notices to go, so the capture shows the state the
     * commands left rather than a notice caught part way through its time on screen.
     */
    async pressRecordingNotices(page, keys) {
        await page.evaluate(`(() => {
            window.__snapshotNoticeObserver?.disconnect();
            const recorded = new WeakSet();
            const seen = [];
            document.documentElement.dataset.snapshotNotices = "";
            const record = () => {
                for (const notice of document.querySelectorAll(".notices .notice")) {
                    if (recorded.has(notice)) continue;
                    recorded.add(notice);
                    seen.push(notice.textContent.trim());
                }
                document.documentElement.dataset.snapshotNotices = seen.join(" | ");
            };
            window.__snapshotNoticeObserver = new MutationObserver(record);
            window.__snapshotNoticeObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
        })()`);
        for (const key of keys) {
            await page.press(key);
            await page.waitUntilIdle();
        }
        await page.waitForCondition(`!document.querySelector(".notices .notice")`, 10_000, "notices gone");
        await page.evaluate(`window.__snapshotNoticeObserver?.disconnect()`);
    }

    async rightClickSidebarBackground(page) {
        const point = await page.evaluate(`(() => {
            const list = document.querySelector('.space-page:not([aria-hidden]) .tab-list');
            if (!list) return null;
            const rect = list.getBoundingClientRect();
            const x = rect.left + rect.width / 2;
            for (let y = rect.bottom - 4; y > rect.top; y -= 8) {
                if (document.elementFromPoint(x, y) === list) return { x, y };
            }
            return null;
        })()`);
        if (!point) throw new Error("Could not locate the sidebar's empty area");
        await page.clickPoint(point.x, point.y, "right");
    }

    async removeFolderAndSettingsTab(page) {
        const betaAtRoot = `[...document.querySelectorAll('.space-page:not([aria-hidden]) [data-list-folder=""] .tab-row')].some((el) => el.textContent?.includes(${JSON.stringify(OfflineFixtures.pages[1].host)}))`;
        await this.rightClickSidebarTab(page, OfflineFixtures.pages[1].host);
        await page.waitForMenu(1);
        await page.clickMenuItem("Remove from Folder");
        await page.waitForCondition(betaAtRoot, 5000, "tab removed from folder");
        await page.waitUntilIdle();

        const folderLocator = `document.querySelector('.space-page:not([aria-hidden]) [data-folder]')`;
        const hasFolder = await page.evaluate(`Boolean(${folderLocator})`);
        if (hasFolder) {
            await page.rightClickElement(folderLocator, "New Folder");
            await page.waitForMenu(1);
            await page.clickMenuItem("Delete Folder");
            const confirmLocator = `[...document.querySelectorAll('[role="dialog"] button, [role="alertdialog"] button')].find((el) => el.textContent?.trim() === "Delete Folder")`;
            await page.clickElement(confirmLocator, 'confirm "Delete Folder"');
            await page.waitForCondition(`!(${folderLocator})`, 5000, "folder deleted");
            await page.waitUntilIdle();
        }

        const settingsTab = await page.evaluate(`Boolean(${this.sidebarTabLocator("Settings")})`);
        if (settingsTab) {
            await this.rightClickSidebarTab(page, "Settings");
            await page.waitForMenu(1);
            await page.clickMenuItem("Close Tab");
            await page.waitForCondition(`!(${this.sidebarTabLocator("Settings")})`, 5000, "settings tab closed");
            await page.waitUntilIdle();
        }
        await this.selectSidebarTab(page, OfflineFixtures.pages[2].host);
    }

    // #endregion

    // #region Actions - Colour Scenes

    /**
     * Scenes covering Space appearance editing, palettes, colour popovers, linked wheel drags,
     * Crest Studio layers, patterned gradient banners, the Space switcher, folder and split colour
     * pickers, dark appearance and dark Space dimming.
     */
    colourScenes() {
        const gamma = OfflineFixtures.pages[2];
        const liveSettings = '.space-content-page.live [data-testid="settings"]';
        const stage = `${liveSettings} [data-testid="space-forge-stage"]`;
        const backgroundPopover = '[role="dialog"][aria-label="Background"]';
        return [
            new Scene("space-appearance-editor", ColorScheme.light, async (page) => {
                await this.resetAppearanceDefaults(page, liveSettings);
                await this.selectLiveSettingsNav(page, liveSettings, "Practice");
                await this.selectSpaceSettingsTab(page, liveSettings, "Appearance");
                await page.waitForSelector(stage, 10_000);
                await page.waitForSelector(`${liveSettings} [data-testid="space-palettes"]`, 10_000);
            }),

            new Scene("space-appearance-palette-lilac", ColorScheme.light, async (page) => {
                await this.choosePaletteTile(page, liveSettings, "lilac");
                await page.waitForCondition(
                    `Boolean(document.querySelector('.browser-window.reads-dark'))`,
                    10_000,
                    "lilac light-ground text tone",
                );
            }),

            new Scene("space-appearance-palette-ember", ColorScheme.light, async (page) => {
                await this.choosePaletteTile(page, liveSettings, "ember");
                await page.waitForCondition(
                    `Boolean(document.querySelector('.browser-window.reads-light'))`,
                    10_000,
                    "ember dark-ground text tone",
                );
            }),

            new Scene("color-popover-gradient", ColorScheme.light, async (page) => {
                const bgSwatch = `document.querySelector('${stage} button[aria-label="Background"]')`;
                await page.clickElement(bgSwatch, 'stage "Background" swatch');
                await this.waitForColourPopover(page, "Background");
                await this.addPopoverColoursTo(page, backgroundPopover, 3);
                await page.waitForCondition(
                    `document.querySelector('${backgroundPopover} [data-testid="color-link"]')?.getAttribute("aria-pressed") === "true"` +
                        ` && Boolean(document.querySelector('${backgroundPopover} [role="slider"][aria-label="Direction"]'))` +
                        ` && Boolean(document.querySelector('${backgroundPopover} [role="slider"][aria-label="Brightness"]'))` +
                        ` && document.querySelectorAll('${stage} .space-banner-field linearGradient stop').length >= 13`,
                    10_000,
                    "three-colour linked gradient committed to stage",
                );
                await delay(150);
            }),

            new Scene("color-popover-dragged", ColorScheme.light, async (page) => {
                const beforeHue = await page.evaluate(
                    `document.querySelector('${backgroundPopover} .color-wheel-dot.chosen')?.getAttribute("aria-valuenow")`,
                );
                const beforeStop = await page.evaluate(
                    `document.querySelector('${stage} .space-banner-field linearGradient stop')?.getAttribute("stop-color")`,
                );
                const wheelBox = await page.boundsOf(
                    `document.querySelector('${backgroundPopover} .color-wheel')`,
                    "colour wheel",
                );
                const handleBox = await page.boundsOf(
                    `document.querySelector('${backgroundPopover} .color-wheel-dot.chosen')`,
                    "chosen wheel handle",
                );
                const fromX = Math.round(handleBox.left + handleBox.width / 2);
                const fromY = Math.round(handleBox.top + handleBox.height / 2);
                const toX = Math.round(wheelBox.left + wheelBox.width / 2 + 52);
                const toY = Math.round(wheelBox.top + wheelBox.height / 2 - 40);
                await page.dragPoints(fromX, fromY, toX, toY, 12);
                await page.waitForCondition(
                    `document.querySelector('${backgroundPopover} .color-wheel-dot.chosen')?.getAttribute("aria-valuenow") !== ${JSON.stringify(beforeHue)}` +
                        ` && document.querySelector('${stage} .space-banner-field linearGradient stop')?.getAttribute("stop-color") !== ${JSON.stringify(beforeStop)}`,
                    10_000,
                    "dragged wheel handle and linked orbit committed",
                );
                await delay(150);
            }),

            new Scene("crest-studio-layers", ColorScheme.light, async (page) => {
                await this.dismissColourPopoverByClick(page, stage, "Background");
                await this.expandMoreCustomization(page, liveSettings);
                await this.chooseCrestStudioChoice(page, liveSettings, "Field", "Quartered");
                await this.chooseCrestStudioChoice(page, liveSettings, "Border", "Line");
                await this.chooseCrestStudioChoice(page, liveSettings, "Band", "Chevron");

                const bandSwatch = `document.querySelector('${stage} button[aria-label="Band"]')`;
                await page.clickElement(bandSwatch, 'crest "Band" swatch');
                await this.waitForColourPopover(page, "Band");
                const mintSwatch = `document.querySelector('[role="dialog"][aria-label="Band"] button[aria-label="Mint"]')`;
                await page.clickElement(mintSwatch, 'spectrum "Mint" swatch');
                await page.waitForCondition(
                    `document.querySelector('[role="dialog"][aria-label="Band"] button[aria-label="Mint"]')?.getAttribute("aria-pressed") === "true"`,
                    10_000,
                    "Mint chosen for Band layer",
                );
                await delay(150);
                await this.dismissColourPopoverByClick(page, stage, "Band");
                await page.waitForCondition(
                    `[...document.querySelectorAll('${liveSettings} button')].some((el) => el.textContent?.trim() === "Use Space Colors")`,
                    10_000,
                    "crest forked onto its own colours",
                );
                await page.evaluate(`(() => {
                    const scroll = document.querySelector('${liveSettings} .settings-scroll');
                    if (scroll) scroll.scrollTop = Math.floor(scroll.scrollHeight - scroll.clientHeight);
                })()`);
                await delay(150);
            }),

            new Scene("space-banner-gradients", ColorScheme.light, async (page) => {
                const diagonalTile = `document.querySelector('${liveSettings} [data-testid="space-sidebar-patterns"] button[aria-label="Diagonal"]')`;
                await page.clickElement(diagonalTile, 'sidebar pattern "Diagonal"');
                await page.waitForCondition(
                    `document.querySelector('${liveSettings} [data-testid="space-sidebar-patterns"] button[aria-label="Diagonal"]')?.getAttribute("aria-pressed") === "true"`,
                    10_000,
                    "Diagonal sidebar pattern selected",
                );
                await this.closeSettingsToTab(page, gamma.host);
            }),

            new Scene("space-switcher-three-spaces", ColorScheme.light, async (page) => {
                await page.focusWindow();
                await page.press(KeySpec.ctrlComma);
                await page.waitForSelector(liveSettings, 10_000);
                await this.selectLiveSettingsNav(page, liveSettings, "Space 2");
                await this.selectSpaceSettingsTab(page, liveSettings, "Appearance");
                await this.chooseStarterHouse(page, liveSettings, "Winter");

                const addSpaceButton = `document.querySelector('${liveSettings} button[aria-label="Add Space"]')`;
                await page.clickElement(addSpaceButton, "Add Space");
                await page.waitForCondition(
                    `document.querySelectorAll('.space-strip .space-segment').length >= 3`,
                    10_000,
                    "third Space created",
                );
                await page.waitUntilIdle();
                await this.chooseStarterHouse(page, liveSettings, "Summit");

                const firstSpaceButton = `document.querySelectorAll('.space-strip .space-segment')[0]`;
                await page.clickElement(firstSpaceButton, "first Space in switcher");
                await page.waitForCondition(
                    `document.querySelector('.space-page:not([aria-hidden]) .space-name')?.textContent?.trim() === "Practice"`,
                    10_000,
                    "returned to Practice Space",
                );
                await this.closeSettingsToTab(page, gamma.host);
            }),

            new Scene("folder-and-split-colors", ColorScheme.light, async (page) => {
                const unsplitGamma = `[...document.querySelectorAll('.space-page:not([aria-hidden]) [data-list-folder=""] > .tab-row')].find((el) => el.textContent?.includes(${JSON.stringify(gamma.host)}))`;
                await page.rightClickElement(unsplitGamma, `unsplit tab "${gamma.host}"`);
                await page.waitForMenu(1, 10_000);
                await page.clickMenuItem("Add to Current Tabs Folder");
                await page.waitForMenu(2, 10_000);
                await page.clickMenuItem("New Folder");
                const folder = `document.querySelector('.space-page:not([aria-hidden]) [data-folder]')`;
                await page.waitForCondition(`Boolean(${folder})`, 10_000, "folder created");
                await page.focusWindow();
                await page.waitForCondition(`!${folder}?.querySelector("input")`, 10_000, "folder rename committed");
                await page.waitUntilIdle();

                await page.rightClickElement(folder, "folder row");
                await page.waitForMenu(1, 10_000);
                await page.clickMenuItem("Folder Color…");
                await this.pickSidebarColorSwatch(page, "Folder Color", "Gold");

                const splitHeader = `document.querySelector('.space-page:not([aria-hidden]) .split-header')`;
                await page.rightClickElement(splitHeader, "split header");
                await page.waitForMenu(1, 10_000);
                await page.clickMenuItem("Change Color…");
                await this.pickSidebarColorSwatch(page, "Split View Color", "Teal");
            }),

            new Scene("dark-space-appearance", ColorScheme.dark, async (page) => {
                await page.waitForCondition(
                    `document.documentElement.dataset.appearance === "dark"`,
                    10_000,
                    "dark appearance active",
                );
                await page.waitUntilIdle();
                await page.focusWindow();
                await page.press(KeySpec.ctrlComma);
                await page.waitForSelector(liveSettings, 10_000);
                await this.selectLiveSettingsNav(page, liveSettings, "Practice");
                await this.selectSpaceSettingsTab(page, liveSettings, "Appearance");
                await page.waitForSelector(stage, 10_000);
                await page.evaluate(`(() => {
                    const scroll = document.querySelector('${liveSettings} .settings-scroll');
                    if (scroll) scroll.scrollTop = 0;
                })()`);
                await delay(150);
            }),

            new Scene("dark-dimmed-browser", ColorScheme.dark, async (page) => {
                const thirdSpaceButton = `document.querySelectorAll('.space-strip .space-segment')[2]`;
                await page.clickElement(thirdSpaceButton, "third Space (Summit) in switcher");
                await page.waitForCondition(
                    `document.querySelectorAll('.space-strip .space-segment')[2]?.getAttribute("aria-current") === "true"`,
                    10_000,
                    "third Space active",
                );
                await page.waitUntilIdle();
                await page.focusWindow();
                await page.press(KeySpec.ctrlComma);
                await page.waitForSelector(liveSettings, 10_000);
                await this.selectLiveSettingsNav(page, liveSettings, "Appearance");
                await page.waitForSelector(`${liveSettings} [data-testid="tab-scale"]`, 10_000);

                // More Customization folds open in place, or is a page of its own that its row opens.
                const moreButton = `(document.querySelector('${liveSettings} button.forge-more') ?? document.querySelector('${liveSettings} [data-testid="more-customization"]'))`;
                const expanded = await page.evaluate(`(${moreButton})?.getAttribute("aria-expanded") === "true"`);
                if (!expanded) {
                    await page.clickElement(moreButton, 'Appearance "More Customization"');
                }
                // The slider carries the handle itself, or sits in the row that does.
                const dimmingHandle = `document.querySelector('${liveSettings} [data-testid="dark-space-dimming"]')`;
                const dimmingSlider = `((handle) => handle?.matches("input") ? handle : handle?.querySelector('input[type="range"]'))(${dimmingHandle})`;
                await page.waitForCondition(`Boolean(${dimmingSlider})`, 10_000, "dark Space dimming slider");
                await page.clickElementFraction(dimmingSlider, 0.6, 0.5, "dark Space dimming slider at 60%");
                await page.waitForCondition(
                    `(() => { const v = Number((${dimmingSlider})?.value ?? 0); return v >= 0.55 && v <= 0.65; })()`,
                    10_000,
                    "dark Space dimming set near 60%",
                );
                await page.waitUntilIdle();

                const settingsRow = this.sidebarTabLocator("Settings");
                await page.rightClickElement(settingsRow, 'Settings tab in third Space');
                await page.waitForMenu(1, 10_000);
                await page.clickMenuItem("Close Tab");
                await page.waitForCondition(
                    `!document.querySelector('${liveSettings}')`,
                    10_000,
                    "settings closed to show dimmed browser sidebar",
                );
            }),
        ];
    }

    async resetAppearanceDefaults(page, liveSettings) {
        await page.focusWindow();
        await page.press(KeySpec.ctrlComma);
        await page.waitForSelector(liveSettings, 10_000);
        await this.selectLiveSettingsNav(page, liveSettings, "Appearance");
        await page.waitForSelector(`${liveSettings} [data-testid="tab-scale"]`, 10_000);

        const systemRadio = `[...document.querySelectorAll('${liveSettings} [role="radiogroup"][aria-label="Appearance"] [role="radio"]')].find((el) => el.textContent?.trim() === "System")`;
        await page.clickElement(systemRadio, 'Appearance "System" radio');
        await page.waitForCondition(
            `document.documentElement.dataset.appearance === "light"`,
            10_000,
            "light appearance restored",
        );

        const sidebarRight = await page.evaluate(
            `Boolean(document.querySelector('.browser-window')?.classList.contains("sidebar-right"))`,
        );
        if (sidebarRight) {
            await this.toggleSettingsSwitch(page, "Sidebar on right");
            await page.waitForCondition(
                `!document.querySelector('.browser-window')?.classList.contains("sidebar-right")`,
                10_000,
                "sidebar restored to left",
            );
        }

        // The row's reset: the one the hand-drawn row adds while it moved, or the one the core's row keeps in its slot.
        const tabSizeReset = `((row) => row?.querySelector('button[aria-label="Reset to Default"]') ?? row?.querySelector(".settings-row-reset:not([inert])"))([...document.querySelectorAll('${liveSettings} .settings-row')].find((row) => row.matches('[data-testid="tab-scale"]') || row.querySelector('[data-testid="tab-scale"]')))`;
        if (await page.evaluate(`Boolean(${tabSizeReset})`)) {
            await page.clickElement(tabSizeReset, "Reset Tab size");
            await page.waitForCondition(
                `document.querySelector('.browser-window')?.style.getPropertyValue("--tab-scale") === "1"`,
                10_000,
                "tab size restored to 100%",
            );
        }

        const dimUnloaded = await page.evaluate(
            `Boolean(document.querySelector('.browser-window')?.classList.contains("dim-unloaded"))`,
        );
        if (!dimUnloaded) {
            await this.toggleSettingsSwitch(page, "Dim unloaded tabs");
            await page.waitForCondition(
                `Boolean(document.querySelector('.browser-window')?.classList.contains("dim-unloaded"))`,
                10_000,
                "dim unloaded tabs restored",
            );
        }
        await page.waitUntilIdle();
    }

    async selectLiveSettingsNav(page, liveSettings, title) {
        const locator = `[...document.querySelectorAll('${liveSettings} aside[aria-label="Settings"] nav button')].find((el) => el.textContent?.trim() === ${JSON.stringify(title)})`;
        await page.clickElement(locator, `settings nav "${title}"`);
        await page.waitForCondition(
            `(${locator})?.getAttribute("aria-current") === "true"`,
            10_000,
            `settings page "${title}" selected`,
        );
    }

    async selectSpaceSettingsTab(page, liveSettings, label) {
        const locator = `[...document.querySelectorAll('${liveSettings} [role="radiogroup"][aria-label="Space settings"] [role="radio"]')].find((el) => el.textContent?.trim() === ${JSON.stringify(label)})`;
        await page.clickElement(locator, `Space settings tab "${label}"`);
        await page.waitForCondition(
            `(${locator})?.getAttribute("aria-checked") === "true"`,
            10_000,
            `Space settings tab "${label}" active`,
        );
    }

    async choosePaletteTile(page, liveSettings, paletteName) {
        const selector = `${liveSettings} [data-testid="space-palette-${paletteName}"]`;
        await page.clickElement(`document.querySelector(${JSON.stringify(selector)})`, `palette "${paletteName}"`);
        await page.waitForCondition(
            `document.querySelector(${JSON.stringify(selector)})?.getAttribute("aria-pressed") === "true"`,
            10_000,
            `palette "${paletteName}" applied`,
        );
    }

    async chooseStarterHouse(page, liveSettings, houseTitle) {
        const locator = `document.querySelector('${liveSettings} [data-testid="space-starter-crests"] button[aria-label=${JSON.stringify(houseTitle)}]')`;
        await page.clickElement(locator, `starter house "${houseTitle}"`);
        await page.waitForCondition(
            `(${locator})?.getAttribute("aria-pressed") === "true"`,
            10_000,
            `starter house "${houseTitle}" selected`,
        );
    }

    async waitForColourPopover(page, label) {
        const dialog = `[role="dialog"][aria-label=${JSON.stringify(label)}]`;
        await page.waitForCondition(
            `(() => {
                const el = document.querySelector(${JSON.stringify(dialog)});
                if (!el) return false;
                return el.getAnimations({ subtree: true }).every((a) => a.playState !== "running");
            })()`,
            10_000,
            `colour popover "${label}"`,
        );
    }

    async dismissColourPopoverByClick(page, stageSelector, label) {
        const dialog = `[role="dialog"][aria-label=${JSON.stringify(label)}]`;
        const swatch = `document.querySelector('${stageSelector} button[aria-label=${JSON.stringify(label)}]')`;
        await page.clickElement(swatch, `toggle "${label}" swatch closed`);
        await page.waitForCondition(
            `!document.querySelector(${JSON.stringify(dialog)})`,
            10_000,
            `colour popover "${label}" dismissed`,
        );
        await page.waitUntilIdle();
    }

    async addPopoverColoursTo(page, popoverSelector, targetCount) {
        for (let attempt = 0; attempt < 4; attempt++) {
            const count = await page.evaluate(
                `document.querySelectorAll('${popoverSelector} .color-wheel-handle').length`,
            );
            if (count >= targetCount) break;
            await page.evaluate(`(() => {
                const button = document.querySelector('${popoverSelector} button[aria-label="Add Color"]');
                if (button instanceof HTMLElement) button.focus();
            })()`);
            await page.pressSpaceKey();
            await page.waitForCondition(
                `document.querySelectorAll('${popoverSelector} .color-wheel-handle').length >= ${count + 1}`,
                10_000,
                `wheel handle ${count + 1} added`,
            );
        }
        await page.evaluate(`(() => {
            if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        })()`);
        await delay(150);
    }

    async expandMoreCustomization(page, liveSettings) {
        const button = `document.querySelector('${liveSettings} [data-testid="more-customization"]')`;
        const expanded = await page.evaluate(`(${button})?.getAttribute("aria-expanded") === "true"`);
        if (!expanded) {
            await page.clickElement(button, "More Customization");
            await page.waitForCondition(
                `(${button})?.getAttribute("aria-expanded") === "true"`,
                10_000,
                "More Customization expanded",
            );
        }
    }

    async chooseCrestStudioChoice(page, liveSettings, stepLabel, choiceTitle) {
        const stepButton = `[...document.querySelectorAll('${liveSettings} [data-testid="space-forge-steps"] [role="radio"]')].find((el) => el.textContent?.trim() === ${JSON.stringify(stepLabel)})`;
        await page.clickElement(stepButton, `Crest Studio step "${stepLabel}"`);
        await page.waitForCondition(
            `(${stepButton})?.getAttribute("aria-checked") === "true"`,
            10_000,
            `Crest Studio step "${stepLabel}" active`,
        );
        const choiceButton = `document.querySelector('${liveSettings} [data-testid="space-forge-gallery"] button[aria-label=${JSON.stringify(choiceTitle)}]')`;
        await page.clickElement(choiceButton, `Crest Studio "${choiceTitle}"`);
        await page.waitForCondition(
            `(${choiceButton})?.getAttribute("aria-pressed") === "true"`,
            10_000,
            `Crest Studio "${choiceTitle}" selected`,
        );
    }

    async pickSidebarColorSwatch(page, popoverLabel, swatchTitle) {
        const dialog = `[role="dialog"][aria-label=${JSON.stringify(popoverLabel)}]`;
        await page.waitForCondition(
            `(() => {
                const el = document.querySelector(${JSON.stringify(dialog)});
                if (!el) return false;
                return el.getAnimations({ subtree: true }).every((a) => a.playState !== "running");
            })()`,
            10_000,
            `${popoverLabel} popover`,
        );
        const swatch = `document.querySelector('${dialog} button[role="radio"][aria-label=${JSON.stringify(swatchTitle)}]')`;
        await page.clickElement(swatch, `${popoverLabel} "${swatchTitle}" swatch`);
        await page.waitForCondition(
            `(${swatch})?.getAttribute("aria-checked") === "true"`,
            10_000,
            `${popoverLabel} "${swatchTitle}" checked`,
        );
        const dismissPoint = await page.evaluate(`(() => {
            const list = document.querySelector('.space-page:not([aria-hidden]) .tab-list');
            if (!list) return { x: 150, y: 780 };
            const rect = list.getBoundingClientRect();
            const x = rect.left + rect.width / 2;
            for (let y = rect.bottom - 8; y > rect.top; y -= 8) {
                if (document.elementFromPoint(x, y) === list) return { x, y };
            }
            return { x: rect.left + 12, y: rect.bottom - 8 };
        })()`);
        await page.clickPoint(dismissPoint.x, dismissPoint.y, "left");
        await page.waitForCondition(
            `!document.querySelector(${JSON.stringify(dialog)})`,
            10_000,
            `${popoverLabel} popover dismissed`,
        );
        await page.waitUntilIdle();
    }

    /**
     * Scenes exercising Space group confirmations produced by the core: confirming a join
     * (leaving the Space as a Sub-Space in the sidebar and Settings), asking to separate
     * that Sub-Space, and asking to delete the primary that now leads it.
     */
    spaceQuestionScenes() {
        const menuGone = `!document.querySelector('[role="menu"]')`;
        const sheetShown = `Boolean(document.querySelector('.sheet-backdrop')) && getComputedStyle(document.querySelector('.sheet-backdrop')).opacity === "1"`;
        const sheetGone = `!document.querySelector('.sheet-backdrop')`;
        const spaceMenuButton = `document.querySelector('[data-testid="space-settings-menu"]')`;

        return [
            new Scene("space-join-confirmed", ColorScheme.light, async (page) => {
                await page.clickMenuItem("Space 2");
                await page.waitForCondition(menuGone, 5000, "locked space switcher closed");
                await page.waitUntilIdle();
                await page.focusWindow();
                await page.press(KeySpec.ctrlComma);
                await page.waitForSelector('[data-testid="settings"]');
                await page.waitUntilIdle();
                await this.selectSettingsNav(page, "Space 3");
                await page.waitUntilIdle();
                await page.clickElement(spaceMenuButton, "Space actions");
                await page.waitForMenu(1);
                await page.clickMenuItem("Make Sub-Space of");
                await page.waitForMenu(2);
                await page.clickMenuItem("Space 2");
                await page.waitForCondition(sheetShown, 5000, "join question");
                await page.waitUntilIdle();
                const confirm = `[...document.querySelectorAll('.sheet-backdrop button')].find((el) => el.textContent?.trim() === "Make Sub-Space")`;
                await page.clickElement(confirm, "Make Sub-Space");
                await page.waitForCondition(sheetGone, 5000, "join question closed");
                await page.waitForCondition(
                    `document.querySelectorAll('[data-testid^="space-group-crest-"]').length === 2`,
                    10_000,
                    "Space 3 joined Space 2's group",
                );
                await page.waitForCondition(`!document.querySelector(".notices .notice")`, 10_000, "notices gone");
                await page.waitUntilIdle();
            }),

            new Scene("settings-separate-space-question", ColorScheme.light, async (page) => {
                await page.clickElement(spaceMenuButton, "Space actions");
                await page.waitForMenu(1);
                await page.clickMenuItem("Separate from “Space 2”…");
                await page.waitForCondition(sheetShown, 5000, "separation question");
                await page.waitUntilIdle();
            }),

            new Scene("settings-delete-primary-with-subspace-question", ColorScheme.light, async (page) => {
                const cancel = `[...document.querySelectorAll('.sheet-backdrop button')].find((el) => el.textContent?.trim() === "Cancel")`;
                await page.clickElement(cancel, "Cancel");
                await page.waitForCondition(sheetGone, 5000, "separation question closed");
                await page.waitUntilIdle();
                await this.selectSettingsNav(page, "Space 2");
                await page.waitUntilIdle();
                await page.clickElement(spaceMenuButton, "Space actions");
                await page.waitForMenu(1);
                await page.clickMenuItem("Delete “Space 2”…");
                await page.waitForSelector('[data-testid="space-deletion-successor"]');
                await page.waitForCondition(sheetShown, 5000, "primary deletion question");
                await page.waitUntilIdle();
            }),
        ];
    }

    // #endregion

    // #region Actions - Bridge Fidelity Scenes

    /**
     * Scenes the development bridge reaches because its workspace and engine now behave as the product's:
     * each group starts a fresh interface, since the scenes before lock the Practice Space for good. In
     * a workspace that keeps the app's preferences, a Tabs switch and the new-tab position change and
     * hold; Find takes a query the development engine cannot search; a page zooms; pinned tiles wear
     * rings read from site icons of 16 and 32 pixels; a Space's Extensions show the none every profile
     * has; and two Spaces are deleted, each leaving the strip. Then a launch held for first-run Setup:
     * its welcome, its Spaces step in light and dark with a Space's menu, a Space edited there, and the
     * Getting Started practice it finishes on, with a tab renamed from the practice sidebar's menu.
     */
    bridgeFidelityScenes() {
        const alpha = OfflineFixtures.pages[0];
        const [delta, epsilon] = OfflineFixtures.iconSites;
        const liveSettings = '.space-content-page.live [data-testid="settings"]';
        const menuGone = `!document.querySelector('[role="menu"]')`;
        const sheet = `document.querySelector('.sheet-backdrop [role="dialog"], .sheet-backdrop [role="alertdialog"]')`;
        const sheetShown = `Boolean(${sheet}) && getComputedStyle(document.querySelector('.sheet-backdrop')).opacity === "1"`;
        const findBar = `document.querySelector('[role="search"][aria-label="Find in Page"]')`;
        const setupPage = `document.querySelector(".setup-page .setup-page-heading")?.textContent?.trim()`;
        // Each pinned site's tab, by host, so its tile is found once it no longer has a row.
        const pinnedTabs = new Map();
        const spaceRow = (name) =>
            `[...document.querySelectorAll('.setup-page button[aria-label]')].find((el) => el.getAttribute("aria-label") === ${JSON.stringify(name)})`;
        /** Adds the second Space and waits for its name to settle in Setup. */
        const addStudio = async (page) => {
            // Adding a Space opens its own page, where it is named.
            const name = '.setup-page [data-testid="setup-space-name"]';
            await page.waitUntilIdle();
            await page.clickSelector('.setup-page [data-testid="setup-add-space"]');
            await page.waitForSelector(name, 10_000);
            await page.waitUntilIdle();
            await page.clickSelector(name);
            await page.evaluate(`document.querySelector(${JSON.stringify(name)}).select()`);
            await page.type("Studio");
            await page.waitForCondition(
                `document.querySelector(${JSON.stringify(name)})?.value === "Studio"` +
                    ` && document.querySelector(".setup-page .setup-page-heading")?.textContent?.trim() === "Studio"`,
                10_000,
                "the new Space named in Setup",
            );
            await page.focusWindow();
        };
        return [
            new Scene("bridge-tabs-preferences-changed", ColorScheme.light, async (page) => {
                await this.restartInterface(page, []);
                await page.waitForSelector('button[aria-label="Space Actions"]', 10_000);
                await page.waitUntilIdle();
                await page.focusWindow();
                await page.press(KeySpec.ctrlComma);
                await page.waitForSelector(liveSettings, 10_000);
                await this.selectSettingsNav(page, "Tabs");
                await page.waitUntilIdle();
                await this.toggleSettingsSwitch(page, "Switch to tabs opened from links");
                await page.waitForCondition(
                    `${this.settingsSwitchLocator("Switch to tabs opened from links")}?.getAttribute("aria-checked") === "true"`,
                    10_000,
                    "the Tabs switch on",
                );
                await this.chooseSettingsOption(page, "Open new tabs at", "Bottom");
                await page.waitUntilIdle();
            }),

            new Scene("bridge-tabs-preferences-held", ColorScheme.light, async (page) => {
                // A tab opened now goes where the preference says, and Settings shows both choices again
                // from the core once it opens afresh.
                await this.openFixtureTab(page, alpha.url, alpha.host);
                await page.waitForCondition(
                    `[...document.querySelectorAll('.space-page:not([aria-hidden]) .tab-row')].at(-1)?.textContent?.includes(${JSON.stringify(alpha.host)})`,
                    10_000,
                    "the new tab at the bottom",
                );
                await page.waitUntilIdle();
                await page.focusWindow();
                await page.press(KeySpec.ctrlComma);
                await page.waitForSelector(liveSettings, 10_000);
                await this.selectSettingsNav(page, "General");
                await page.waitUntilIdle();
                await this.selectSettingsNav(page, "Tabs");
                await page.waitForCondition(
                    `${this.settingsSwitchLocator("Switch to tabs opened from links")}?.getAttribute("aria-checked") === "true"` +
                        ` && ${this.settingsChoiceLocator("Open new tabs at")} === "Bottom"`,
                    10_000,
                    "both Tabs preferences kept",
                );
            }),

            new Scene("bridge-find-bar-query", ColorScheme.light, async (page) => {
                await this.closeSettingsToTab(page, alpha.host);
                await page.waitUntilIdle();
                await page.focusWindow();
                await page.press(KeySpec.ctrlF);
                await page.waitForCondition(`Boolean(${findBar})`, 10_000, "find bar");
                await page.waitUntilIdle();
                await page.type("Notes");
                await page.waitForCondition(
                    `document.querySelector('[data-testid="find-result"]')?.textContent.trim() === "Find unavailable"`,
                    10_000,
                    "a search the engine cannot count",
                );
            }),

            new Scene("bridge-page-zoomed", ColorScheme.light, async (page) => {
                await this.dismissFindBar(page);
                await page.waitUntilIdle();
                await page.focusWindow();
                await this.pressRecordingNotices(page, [KeySpec.ctrlEqual, KeySpec.ctrlEqual]);
                await page.waitForCondition(
                    `[...document.querySelectorAll('iframe.page-frame')].some((frame) => frame.style.visibility === "visible" && frame.style.zoom === "1.25")`,
                    10_000,
                    "the page drawn at 125%",
                );
            }),

            new Scene("bridge-pinned-ring-16", ColorScheme.light, async (page) => {
                await page.focusWindow();
                await this.pressRecordingNotices(page, [KeySpec.ctrlZero]);
                for (const site of [delta, epsilon]) {
                    await this.openFixtureTab(page, site.url, site.host);
                    await page.waitUntilIdle();
                    pinnedTabs.set(site.host, await this.pinTabAmong(page, site.host));
                }
                await this.selectPinnedTile(page, pinnedTabs.get(delta.host), delta.host);
            }),

            new Scene("bridge-pinned-ring-32", ColorScheme.light, async (page) => {
                await this.selectPinnedTile(page, pinnedTabs.get(epsilon.host), epsilon.host);
            }),

            new Scene("bridge-space-extensions", ColorScheme.light, async (page) => {
                await page.focusWindow();
                await page.press(KeySpec.ctrlComma);
                await page.waitForSelector(liveSettings, 10_000);
                await this.selectSettingsNav(page, "Practice");
                await page.waitUntilIdle();
                const tab = `[...document.querySelectorAll('${liveSettings} [role="radio"]')].find((el) => el.textContent?.trim() === "Extensions")`;
                await page.clickElement(tab, "the Space's Extensions");
                await page.waitForCondition(
                    `(${tab})?.getAttribute("aria-checked") === "true"`,
                    10_000,
                    "the Space's Extensions shown",
                );
            }),

            new Scene("bridge-space-deleted", ColorScheme.light, async (page) => {
                await this.closeSettingsToTab(page, alpha.host);
                await page.waitUntilIdle();
                // The bridge used to leave a deleted Space in the strip and do nothing at a second deletion.
                for (let round = 0; round < 2; round++) {
                    await this.rightClickSidebarBackground(page);
                    await page.waitForMenu(1);
                    await page.clickMenuItem("New Space…");
                    await page.waitForCondition(
                        `document.querySelectorAll('[data-space-content]').length >= 2 && Boolean(document.querySelector('${liveSettings}'))`,
                        10_000,
                        "a new Space made",
                    );
                    await page.waitUntilIdle();
                    const made = await page.evaluate(
                        `document.querySelector('${liveSettings} [data-testid="space-settings-menu"]')?.closest("[data-space-content]")?.dataset.spaceContent ?? document.querySelector('.space-content-page.live')?.dataset.spaceContent`,
                    );
                    const name = await page.evaluate(
                        `document.querySelector('.space-page:not([aria-hidden]) .space-name')?.textContent?.trim()`,
                    );
                    await page.clickElement(
                        `document.querySelector('${liveSettings} [data-testid="space-settings-menu"]')`,
                        "Space actions",
                    );
                    await page.waitForMenu(1);
                    await page.clickMenuItem(`Delete “${name}”…`);
                    await page.waitForCondition(sheetShown, 10_000, "deletion question");
                    await page.waitUntilIdle();
                    const confirm = `[...document.querySelectorAll('.sheet-backdrop button')].find((el) => el.textContent?.trim() === "Delete Space and Data")`;
                    await page.clickElement(confirm, "Delete Space and Data");
                    await page.waitForCondition(
                        `!document.querySelector('.sheet-backdrop') && !document.querySelector('[data-space-content=${JSON.stringify(made)}]')` +
                            ` && !document.querySelector('[data-space-page=${JSON.stringify(made)}]')` +
                            ` && document.querySelectorAll('[data-space-content]').length === 1`,
                        10_000,
                        `"${name}" deleted and gone from the strip`,
                    );
                    await page.waitUntilIdle();
                }
            }),

            new Scene("bridge-setup-welcome", ColorScheme.light, async (page) => {
                await this.restartInterface(page, ["setup"]);
                await page.waitForSelector('[data-testid="setup-continue"]', 10_000);
                await page.waitUntilIdle();
            }),

            new Scene("bridge-setup-your-space", ColorScheme.light, async (page) => {
                await page.clickSelector('[data-testid="setup-continue"]');
                await page.waitForCondition(
                    `${setupPage} === "Your Space" && !document.querySelector(".setup-steps").inert`,
                    10_000,
                    "Your Space shown",
                );
                await page.waitUntilIdle();
            }),

            new Scene("bridge-setup-spaces", ColorScheme.light, async (page) => {
                await page.clickSelector('.setup-header [data-testid="setup-step-spaces"]');
                await page.waitForCondition(`${setupPage} === "Spaces"`, 10_000, "Setup's Spaces");
            }),

            new Scene("bridge-setup-back-to-your-space", ColorScheme.light, async (page) => {
                await page.clickSelector('[data-testid="setup-back"]');
                await page.waitForCondition(`${setupPage} === "Your Space"`, 10_000, "Back reached Your Space");
                await page.waitUntilIdle();
            }),

            new Scene("bridge-setup-back-to-welcome", ColorScheme.light, async (page) => {
                await page.clickSelector('[data-testid="setup-back"]');
                await page.waitForSelector('.setup-landing [data-testid="setup-continue"]', 10_000);
                await page.waitUntilIdle();
            }),

            new Scene("bridge-setup-home", ColorScheme.light, async (page) => {
                await page.clickSelector('.setup-landing [data-testid="setup-step-home"]');
                await page.waitForSelector('[data-testid="setup-start-browsing"]', 10_000);
                await page.waitForCondition(`${setupPage} === "Make It Home"`, 10_000, "Make It Home shown");
                await page.waitUntilIdle();
            }),

            new Scene("bridge-setup-chip-back", ColorScheme.light, async (page) => {
                await page.clickSelector('.setup-header [data-testid="setup-step-yourSpace"]');
                await page.waitForCondition(`${setupPage} === "Your Space"`, 10_000, "Your Space chip taken");
                await page.waitUntilIdle();
            }),

            new Scene("bridge-setup-return", ColorScheme.light, async (page) => {
                await page.evaluate('document.querySelector(".setup-window").focus()');
                await page.press(KeySpec.enter);
                await page.waitForCondition(`${setupPage} === "Spaces"`, 10_000, "Return pressed Continue");
                await page.waitUntilIdle();
            }),

            new Scene("bridge-setup-space-opened", ColorScheme.light, async (page) => {
                await page.clickElement(spaceRow("Personal"), "the Personal Space in Setup");
                await page.waitForSelector('[data-testid="setup-done"]', 10_000);
                await page.waitForCondition(`${setupPage} === "Personal"`, 10_000, "Personal's page shown");
                await page.waitUntilIdle();
            }),

            new Scene("bridge-setup-space-to-spaces-chip", ColorScheme.light, async (page) => {
                await page.clickSelector('.setup-header [data-testid="setup-step-spaces"]');
                await page.waitForCondition(`${setupPage} === "Spaces"`, 10_000, "Spaces chip returned to its step");
                await page.waitUntilIdle();
            }),

            new Scene("bridge-setup-space-done", ColorScheme.light, async (page) => {
                await page.clickElement(spaceRow("Personal"), "the Personal Space in Setup");
                await page.waitForSelector('[data-testid="setup-done"]', 10_000);
                await page.waitUntilIdle();
                await page.clickSelector('[data-testid="setup-done"]');
                await page.waitForCondition(`${setupPage} === "Spaces"`, 10_000, "Done returned to Spaces");
                await page.waitUntilIdle();
            }),

            new Scene("bridge-setup-space-editing", ColorScheme.light, async (page) => {
                await addStudio(page);
            }),

            new Scene("bridge-setup-spaces-menu", ColorScheme.light, async (page) => {
                await page.waitUntilIdle();
                await page.clickSelector('[data-testid="setup-done"]');
                await page.waitForCondition(`${setupPage} === "Spaces"`, 10_000, "Done returned to Spaces");
                await page.waitUntilIdle();
                await page.rightClickElement(spaceRow("Personal"), "the Personal Space in Setup");
                await page.waitForMenu(1, 10_000);
            }),

            new Scene("bridge-dark-setup-spaces", ColorScheme.dark, async (page) => {
                await page.press(KeySpec.escape);
                await page.waitForCondition(menuGone, 10_000, "menu dismissal");
                await page.setColorScheme(ColorScheme.dark);
                await page.waitForCondition(
                    `document.documentElement.dataset.appearance === "dark"`,
                    10_000,
                    "dark colour scheme",
                );
            }),

            new Scene("bridge-getting-started-practice", ColorScheme.light, async (page) => {
                await page.waitUntilIdle();
                await page.clickSelector('.setup-header [data-testid="setup-step-home"]');
                await page.waitForSelector('[data-testid="setup-start-browsing"]', 10_000);
                await page.waitUntilIdle();
                await page.clickSelector('[data-testid="setup-start-browsing"]');
                await page.waitForCondition(
                    `!document.querySelector(".setup-window") && Boolean(document.querySelector('[data-testid="getting-started"] .practice-window .tab-row'))`,
                    15_000,
                    "Getting Started's practice window",
                );
            }),

            new Scene("bridge-getting-started-tab-renamed", ColorScheme.light, async (page) => {
                await page.waitUntilIdle();
                const practiceTab = `document.querySelector('[data-testid="getting-started"] .practice-window .tab-row')`;
                await page.rightClickElement(practiceTab, "a practice tab");
                await page.waitForMenu(1, 10_000);
                await page.clickMenuItem("Rename Tab…");
                const field = `document.querySelector('[data-testid="getting-started"] .practice-window .tab-row input')`;
                await page.waitForCondition(`Boolean(${field})`, 10_000, "the practice tab's name field");
                await page.evaluate(`${field}.select()`);
                await page.type("Weekend plans");
                // Leaving the field keeps the name, as it does a folder's: a Return would go on to headless
                // Chrome once the field has gone, whose own window then stops the interface's frames.
                await page.focusWindow();
                await page.waitForCondition(
                    `!${field} && [...document.querySelectorAll('[data-testid="getting-started"] .practice-window .tab-row')].some((el) => el.textContent?.includes("Weekend plans"))`,
                    10_000,
                    "the practice tab renamed",
                );
            }),

            new Scene("bridge-setup-back-after-studio", ColorScheme.light, async (page) => {
                await this.restartInterface(page, ["setup"]);
                await page.waitForSelector('[data-testid="setup-continue"]', 10_000);
                await page.waitUntilIdle();
                await page.clickSelector('.setup-landing [data-testid="setup-step-spaces"]');
                await page.waitForCondition(`${setupPage} === "Spaces"`, 10_000, "Setup's Spaces");
                await addStudio(page);
                await page.waitUntilIdle();
                await page.clickSelector('[data-testid="setup-done"]');
                await page.waitForCondition(`${setupPage} === "Spaces"`, 10_000, "Setup's Spaces");
                await page.waitForCondition(`Boolean(${spaceRow("Studio")})`, 10_000, "the new Space listed");
                await page.waitUntilIdle();
                await page.clickSelector('[data-testid="setup-back"]');
                await page.waitForCondition(
                    `${setupPage} === "Your Space"` +
                        ` && document.querySelector('.setup-page [data-testid="setup-space-name"]')?.value === "Personal"` +
                        ` && document.querySelector('.setup-preview .space-header-title .space-name')?.textContent?.trim() === "Personal"`,
                    10_000,
                    "Your Space showing Personal in its editor and preview",
                );
                await page.waitUntilIdle();
            }),
        ];
    }

    /**
     * Opens the interface afresh on its own address with only the bridge and `flags`, so the core
     * starts a new session, and waits for its window to boot.
     */
    async restartInterface(page, flags) {
        const address = new URL(await page.evaluate("location.href"));
        const next = new URL(address.origin);
        next.searchParams.set("bridge", address.searchParams.get("bridge") ?? "");
        for (const flag of flags) {
            if (Array.isArray(flag)) next.searchParams.set(...flag);
            else next.searchParams.set(flag, "");
        }
        await page.navigate(next.href);
        await page.waitForCondition(
            `Boolean(document.querySelector(".browser-window, .setup-window, .boot-failure"))`,
            30_000,
            "interface boot",
        );
        const failure = await page.evaluate(`document.querySelector(".boot-failure")?.textContent ?? null`);
        if (failure) throw new Error(`Interface failed to boot: ${failure}`);
    }

    settingsSwitchLocator(title) {
        return `[...document.querySelectorAll('.space-content-page.live [data-testid="settings"] .settings-row')].find((row) => row.querySelector('.settings-row-title')?.textContent?.trim() === ${JSON.stringify(title)})?.querySelector('button[role="switch"]')`;
    }

    /** The title a Settings row's menu shows as chosen, on a page the core describes. */
    settingsChoiceLocator(title) {
        return `[...document.querySelectorAll('.space-content-page.live [data-testid="settings"] .settings-row')].find((row) => row.querySelector('.settings-row-title')?.textContent?.trim() === ${JSON.stringify(title)})?.querySelector(".settings-select-title")?.textContent?.trim()`;
    }

    /** Chooses `option` in a Settings row's menu, as a person opens the menu and clicks the option. */
    async chooseSettingsOption(page, title, option) {
        const trigger = `[...document.querySelectorAll('.space-content-page.live [data-testid="settings"] .settings-row')].find((row) => row.querySelector('.settings-row-title')?.textContent?.trim() === ${JSON.stringify(title)})?.querySelector(".settings-select-trigger")`;
        const menu = `document.querySelector('.context-menu-layer [role="menu"]')`;
        await page.clickElement(trigger, `menu "${title}"`);
        await page.waitForMenu(1, 10_000);
        const choice = `[...document.querySelectorAll('.context-menu-layer [role="menuitemradio"]')].find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(option)})`;
        await page.clickElement(choice, `option "${option}"`);
        await page.waitForCondition(`!${menu}`, 10_000, "menu closed");
        await page.waitForCondition(
            `${this.settingsChoiceLocator(title)} === ${JSON.stringify(option)}`,
            10_000,
            `"${title}" set to ${option}`,
        );
        await page.focusWindow();
    }

    /** Pins the tab showing `host` from its menu, however many tiles are pinned already, and answers its tab's id. */
    async pinTabAmong(page, host) {
        const tabId = await page.evaluate(`(${this.sidebarTabLocator(host)})?.dataset.row ?? null`);
        if (!tabId) throw new Error(`No sidebar row for "${host}"`);
        const tiles = `document.querySelectorAll('.space-page:not([aria-hidden]) .pinned-tile').length`;
        const before = await page.evaluate(tiles);
        await this.rightClickSidebarTab(page, host);
        await page.waitForMenu(1, 10_000);
        await page.clickMenuItem("Pin Tab");
        await page.waitForCondition(
            `${tiles} === ${before + 1}`,
            10_000,
            `"${host}" pinned`,
        );
        await page.waitUntilIdle();
        return tabId;
    }

    /** Shows the pinned tab `tabId`, `host`'s page, and waits for its tile's ring to wear its icon's colour. */
    async selectPinnedTile(page, tabId, host) {
        const tile = `document.querySelector('.space-page:not([aria-hidden]) .pinned-tile[data-row=${JSON.stringify(tabId)}]')`;
        await page.clickElement(tile, `pinned tile "${host}"`);
        await page.waitForCondition(
            `(${tile})?.classList.contains("selected") && (${tile})?.querySelector(".pin-ring")?.style.getPropertyValue("--pin-accent").startsWith("rgb(")`,
            10_000,
            `"${host}" ring coloured from its icon`,
        );
        await page.waitUntilIdle();
    }

    // #endregion

    // #region Actions - Whole Surface Scenes

    /**
     * Surfaces that show what the core answers, captured while their answers are in flight and once
     * they are in, on a fresh interface whose development bridge delays everything the core sends by
     * 150 ms (`answerDelay`). While a scene holds the core's answers to queries (the delay's `hold`,
     * which the harness releases in the next scene) its capture is the same in every run, and the
     * refresh declaration check stands aside, since its own queries wait too. Settings opens and
     * shows nothing until its first page is in, its sidebar whole once shown; a destination clicked
     * keeps the page shown whole until the next is in; a row's menu opens whole on the window's menu
     * layer while a page's answer waits; a folder's deletion asks the core what the folder holds
     * before its question shows; and the palette finds a Settings page from the catalog the session
     * holds.
     */
    wholeSurfaceScenes() {
        const alpha = OfflineFixtures.pages[0];
        const liveSettings = '.space-content-page.live [data-testid="settings"]';
        const delayed = "window.crestAnswerDelay";
        const navRow = (title) =>
            `[...document.querySelectorAll('${liveSettings} aside[aria-label="Settings"] nav button')].find((el) => el.textContent?.trim() === ${JSON.stringify(title)})`;
        const heading = `document.querySelector('${liveSettings} .settings-page-header h2')?.textContent?.trim()`;
        const settingsRow = (title) =>
            `[...document.querySelectorAll('${liveSettings} .settings-row')].find((row) => row.querySelector('.settings-row-title')?.textContent?.trim() === ${JSON.stringify(title)})`;
        const palette = '[role="dialog"][aria-label="Command Palette"]';
        const folder = `document.querySelector('.space-page:not([aria-hidden]) [data-folder]')`;
        const sheet = `document.querySelector('.sheet-backdrop [role="alertdialog"]')`;
        const sheetShown = `Boolean(${sheet}) && getComputedStyle(document.querySelector('.sheet-backdrop')).opacity === "1"`;
        /** Holds the core's answers to queries, with the refresh declaration check standing aside meanwhile. */
        const hold = async (page) => {
            await page.waitUntilIdle();
            await page.waitForCondition(`(window.crestRefreshCheck?.pending ?? 0) === 0`, 5000, "refresh checks done");
            await page.evaluate(`(() => { window.crestRefreshCheck.enabled = false; ${delayed}.hold(); return true; })()`);
        };
        /** Waits until a query's answer is held, so the capture shows the surface mid-wait. */
        const waitingForAnswer = (page) =>
            page.waitForCondition(`${delayed}.heldAnswers > 0`, 10_000, "an answer held mid-wait");
        const release = (page) =>
            page.evaluate(`(() => { ${delayed}.release(); window.crestRefreshCheck.enabled = true; return true; })()`);
        return [
            new Scene("whole-settings-opening", ColorScheme.light, async (page) => {
                const address = new URL(await page.evaluate("location.href"));
                const next = new URL(address.origin);
                next.searchParams.set("bridge", address.searchParams.get("bridge") ?? "");
                next.searchParams.set("answerDelay", "150");
                await page.navigate(next.href);
                await page.waitForCondition(
                    `Boolean(document.querySelector(".browser-window, .boot-failure"))`,
                    30_000,
                    "interface boot with answers delayed",
                );
                const failure = await page.evaluate(`document.querySelector(".boot-failure")?.textContent ?? null`);
                if (failure) throw new Error(`Interface failed to boot: ${failure}`);
                await page.waitForSelector('button[aria-label="Space Actions"]', 10_000);
                await this.openFixtureTab(page, alpha.url, alpha.host);
                await page.waitForCondition(
                    `Boolean((${this.sidebarTabLocator(alpha.host)})?.querySelector('img.tab-icon[src^="blob:"]'))`,
                    10_000, "the fixture tab's decoded icon",
                );
                await hold(page);
                await page.focusWindow();
                await page.press(KeySpec.ctrlComma);
                await page.waitForCondition(
                    `Boolean(${this.sidebarTabLocator("Settings")}) && !document.querySelector('${liveSettings}')`,
                    10_000,
                    "the Settings tab shown, its first page asked",
                );
                await waitingForAnswer(page);
            }),

            new Scene("whole-settings-opened", ColorScheme.light, async (page) => {
                await release(page);
                await page.waitForCondition(
                    `${heading} === "General" && Boolean(${settingsRow("When Crest opens")})` +
                        ` && document.querySelectorAll('${liveSettings} aside[aria-label="Settings"] nav button').length > 5`,
                    10_000,
                    "Settings shown whole on General",
                );
            }),

            new Scene("whole-settings-destination-waiting", ColorScheme.light, async (page) => {
                await hold(page);
                await page.clickElement(navRow("Tabs"), 'settings nav "Tabs"');
                await waitingForAnswer(page);
                const shown = await page.evaluate(`${heading} === "General" && Boolean(${settingsRow("When Crest opens")})`);
                if (!shown) throw new Error("General did not stay whole while Tabs was asked");
            }),

            new Scene("whole-settings-destination-shown", ColorScheme.light, async (page) => {
                await release(page);
                await page.waitForCondition(
                    `${heading} === "Tabs" && Boolean(${settingsRow("Open new tabs at")})` +
                        ` && (${navRow("Tabs")})?.getAttribute("aria-current") === "true"`,
                    10_000,
                    "Tabs shown whole",
                );
            }),

            new Scene("whole-settings-menu-waiting", ColorScheme.light, async (page) => {
                // General is asked and held; the Tabs page stays, and a row's menu opens whole on it.
                await hold(page);
                await page.clickElement(navRow("General"), 'settings nav "General"');
                await waitingForAnswer(page);
                await page.clickElement(
                    `(${settingsRow("Open new tabs at")})?.querySelector(".settings-select-trigger")`,
                    'menu "Open new tabs at"',
                );
                await page.waitForMenu(1);
                const whole = await page.evaluate(
                    `${heading} === "Tabs" && document.querySelectorAll('.context-menu-layer [role="menuitemradio"]').length === 2` +
                        ` && (${settingsRow("Open new tabs at")})?.querySelector(".settings-select-trigger")?.getAttribute("aria-expanded") === "true"`,
                );
                if (!whole) throw new Error("The row's menu did not open whole while General was asked");
            }),

            new Scene("whole-question-waiting", ColorScheme.light, async (page) => {
                await page.press(KeySpec.escape);
                await page.waitForCondition(`!document.querySelector('[role="menu"]')`, 5000, "menu closed");
                await release(page);
                await page.waitForCondition(`${heading} === "General"`, 10_000, "General shown");
                await this.closeSettingsToTab(page, alpha.host);
                await page.waitUntilIdle();
                await this.rightClickSidebarTab(page, alpha.host);
                await page.waitForMenu(1, 10_000);
                await page.clickMenuItem("Add to Current Tabs Folder");
                await page.waitForMenu(2, 10_000);
                await page.clickMenuItem("New Folder");
                await page.waitForCondition(`Boolean(${folder})`, 10_000, "a folder made");
                await page.focusWindow();
                await page.waitUntilIdle();
                await page.rightClickElement(folder, "the folder");
                await page.waitForMenu(1, 10_000);
                await hold(page);
                await page.clickMenuItem("Delete Folder");
                await waitingForAnswer(page);
                await page.waitForCondition(`!document.querySelector('[role="menu"]')`, 5000, "menu closed");
                const asked = await page.evaluate(`Boolean(document.querySelector('.sheet-backdrop'))`);
                if (asked) throw new Error("The folder's question showed before the core said what the folder holds");
            }),

            new Scene("whole-question-asked", ColorScheme.light, async (page) => {
                await release(page);
                await page.waitForCondition(
                    `${sheetShown} && Boolean(${sheet}.querySelector(".sheet-message")?.textContent?.trim())` +
                        ` && document.activeElement?.dataset.answer === "cancel"`,
                    10_000,
                    "the folder's question whole, Cancel focused",
                );
            }),

            new Scene("whole-palette-waiting", ColorScheme.light, async (page) => {
                await page.press(KeySpec.escape);
                await page.waitForCondition(`!document.querySelector('.sheet-backdrop')`, 10_000, "question closed");
                await page.waitForCondition(`Boolean(${folder})`, 5000, "the folder kept");
                await page.waitUntilIdle();
                await page.focusWindow();
                await page.press(KeySpec.ctrlT);
                await page.waitForSelector(`${palette} input[role="combobox"]`, 10_000);
                await page.waitUntilIdle();
                await hold(page);
                await page.type("shortcuts");
                await page.waitForCondition(
                    `document.querySelector('${palette} input[role="combobox"]')?.value === "shortcuts"`,
                    5000,
                    "typed shortcuts",
                );
                await waitingForAnswer(page);
            }),

            new Scene("whole-palette-settings-page", ColorScheme.light, async (page) => {
                await release(page);
                await page.waitForCondition(
                    `[...document.querySelectorAll('${palette} [role="option"]')].some((option) => option.textContent?.includes("Shortcuts Settings"))`,
                    10_000,
                    "Shortcuts settings page in the palette",
                );
            }),
        ];
    }

    // #endregion

    // #region Actions - About and Advanced Scenes

    /**
     * Settings' About and Advanced pages, in light and dark, and Setup opened from Advanced and
     * cancelled back to it. The development bridge's engine does not register Feature Flags, so
     * Advanced does not show that row here.
     */
    aboutAndAdvancedScenes() {
        const liveSettings = '.space-content-page.live [data-testid="settings"]';
        const heading = `document.querySelector('${liveSettings} .settings-page-header h2')?.textContent?.trim()`;
        const buttonByTitle = (title) =>
            `[...document.querySelectorAll('${liveSettings} button')].find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(title)})`;
        const setupPage = `document.querySelector(".setup-page .setup-page-heading")?.textContent?.trim()`;
        return [
            new Scene("settings-about-page", ColorScheme.light, async (page) => {
                await this.restartInterface(page, []);
                await page.waitForSelector('button[aria-label="Space Actions"]', 10_000);
                await page.waitUntilIdle();
                await page.focusWindow();
                await page.press(KeySpec.ctrlComma);
                await page.waitForSelector(liveSettings, 10_000);
                await this.selectSettingsNav(page, "About");
                await page.waitForCondition(
                    `${heading} === "About" && Boolean(${buttonByTitle("Share Feedback on r/CrestBrowser")})`,
                    10_000,
                    "About page shown",
                );
                await page.waitUntilIdle();
            }),

            new Scene("settings-about-dark", ColorScheme.dark, async (page) => {
                await page.setColorScheme(ColorScheme.dark);
                await page.waitForCondition(
                    `document.documentElement.dataset.appearance === "dark"`,
                    10_000,
                    "dark colour scheme on About",
                );
                await page.waitUntilIdle();
            }),

            new Scene("settings-advanced-page", ColorScheme.light, async (page) => {
                await page.setColorScheme(ColorScheme.light);
                await page.waitForCondition(
                    `document.documentElement.dataset.appearance === "light"`,
                    10_000,
                    "light colour scheme",
                );
                await this.selectSettingsNav(page, "Advanced");
                await page.waitForCondition(
                    `${heading} === "Advanced" && Boolean(${buttonByTitle("Rerun onboarding")})`,
                    10_000,
                    "Advanced page shown",
                );
                await page.waitUntilIdle();
            }),

            new Scene("settings-advanced-rerun-setup", ColorScheme.light, async (page) => {
                await page.clickElement(buttonByTitle("Rerun onboarding"), 'button "Rerun onboarding"');
                await page.waitForSelector('.setup-window [data-testid="setup-continue"]', 10_000);
                await page.waitForSelector('.setup-window [data-testid="setup-cancel"]', 10_000);
                await page.waitUntilIdle();
            }),

            new Scene("settings-advanced-setup-cancelled", ColorScheme.light, async (page) => {
                await page.clickSelector('.setup-window [data-testid="setup-cancel"]');
                await page.waitForCondition(
                    `!document.querySelector(".setup-window") && ${heading} === "Advanced"`,
                    10_000,
                    "Setup cancelled back to Advanced",
                );
                await page.waitUntilIdle();
            }),

            new Scene("settings-advanced-customize-setup", ColorScheme.light, async (page) => {
                await page.clickElement(
                    buttonByTitle("Review & Customize Setup…"),
                    'button "Review & Customize Setup…"',
                );
                await page.waitForCondition(
                    `Boolean(document.querySelector(".setup-window")) && ${setupPage} === "Spaces"`,
                    10_000,
                    "Setup opened on Spaces",
                );
                await page.waitUntilIdle();
            }),

            new Scene("settings-advanced-customize-setup-welcome", ColorScheme.light, async (page) => {
                await page.clickSelector('.setup-window [data-testid="setup-back"]');
                await page.waitForCondition(`${setupPage} === "Your Space"`, 10_000, "Back reached Your Space");
                await page.waitUntilIdle();
                await page.clickSelector('.setup-window [data-testid="setup-back"]');
                await page.waitForSelector('.setup-landing [data-testid="setup-cancel"]:not([disabled])', 10_000);
                await page.waitForSelector('.setup-landing [data-testid="setup-continue"]', 10_000);
                await page.waitUntilIdle();
            }),
        ];
    }

    // #endregion

    // #region Actions - Search Settings Scenes

    /**
     * Scenes of the Search page, from the Links page the scenes before left: the page, each of its
     * menus open, a switch turned, the layout changed, the palette's sections, and the question asked
     * before clearing what the palette learned, cancelled. Each puts back what it changed.
     */
    searchSettingsScenes() {
        const live = '.space-content-page.live [data-testid="settings"]';
        const row = (title) =>
            `[...document.querySelectorAll(${JSON.stringify(`${live} .settings-row`)})].find((candidate) => candidate.querySelector(".settings-row-title")?.textContent?.trim() === ${JSON.stringify(title)})`;
        const navRow = (title) =>
            `[...document.querySelectorAll(${JSON.stringify(`${live} aside[aria-label="Settings"] nav button`)})].find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(title)})`;
        const group = (title) =>
            `[...document.querySelectorAll(${JSON.stringify(`${live} .settings-group`)})].find((candidate) => candidate.querySelector("h3")?.textContent?.trim() === ${JSON.stringify(title)})`;
        const button = (title) =>
            `[...document.querySelectorAll(${JSON.stringify(`${live} button`)})].find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(title)})`;
        const sheet = `document.querySelector('.sheet-backdrop [role="alertdialog"]')`;
        const sheetShown = `(Boolean(${sheet}) && getComputedStyle(document.querySelector('.sheet-backdrop')).opacity === "1")`;
        const layoutChoice = (checked) =>
            `(${row("Layout")})?.querySelector('[role="radio"][aria-checked="${checked}"]')`;
        const search = {
            async show(page, title) {
                await page.clickElement(navRow(title), `settings nav "${title}"`);
                await page.waitForCondition(
                    `(${navRow(title)})?.getAttribute("aria-current") === "true"`,
                    10_000,
                    `settings page "${title}" selected`,
                );
                await page.waitUntilIdle();
            },
            /**
             * Opens the row's menu where it opens on the window's menu layer; a native menu opens outside
             * the page, where no capture sees it, so that row is left as it is.
             */
            async openMenu(page, title) {
                const trigger = `(${row(title)})?.querySelector(".settings-select-trigger")`;
                const layered = await page.evaluate(`Boolean(${trigger})`);
                if (layered) {
                    await page.clickElement(trigger, `menu "${title}"`);
                    await page.waitForMenu(1);
                }
                await page.waitUntilIdle();
            },
            async closeMenu(page) {
                const open = await page.evaluate(`Boolean(document.querySelector('[role="menu"]'))`);
                if (!open) return;
                await page.press(KeySpec.escape);
                await page.waitForCondition(`!document.querySelector('[role="menu"]')`, 5000, "menu closed");
                await page.waitUntilIdle();
            },
            async toggle(page, title) {
                const control = `(${row(title)})?.querySelector('button[role="switch"]')`;
                const was = await page.evaluate(`${control}?.getAttribute("aria-checked")`);
                await page.clickElement(control, `switch "${title}"`);
                await page.waitForCondition(
                    `${control}?.getAttribute("aria-checked") !== ${JSON.stringify(was)}`,
                    5000,
                    `switch "${title}" turned`,
                );
                await page.waitUntilIdle();
            },
            /** Chooses the layout not chosen now, and waits until the row shows it chosen. */
            async chooseOtherLayout(page) {
                const other = await page.evaluate(`${layoutChoice(false)}?.textContent?.trim() ?? null`);
                if (!other) throw new Error('No other choice in "Layout"');
                await page.clickElement(layoutChoice(false), `layout "${other}"`);
                await page.waitForCondition(
                    `${layoutChoice(true)}?.textContent?.trim() === ${JSON.stringify(other)}`,
                    5000,
                    `layout "${other}" chosen`,
                );
                await page.waitUntilIdle();
            },
        };

        return [
            new Scene("settings-search-page", ColorScheme.light, async (page) => {
                await search.show(page, "Search");
            }),

            new Scene("settings-search-default-menu", ColorScheme.light, async (page) => {
                await search.openMenu(page, "Default search");
            }),

            new Scene("settings-search-private-menu", ColorScheme.light, async (page) => {
                await search.closeMenu(page);
                await search.openMenu(page, "Private windows");
            }),

            new Scene("settings-search-space-menu", ColorScheme.light, async (page) => {
                await search.closeMenu(page);
                await search.openMenu(page, "Space to search providers");
            }),

            new Scene("settings-search-switch-off", ColorScheme.light, async (page) => {
                await search.closeMenu(page);
                await search.toggle(page, "Top Hit");
            }),

            new Scene("settings-search-layout-changed", ColorScheme.light, async (page) => {
                await search.toggle(page, "Top Hit");
                await search.chooseOtherLayout(page);
            }),

            new Scene("settings-search-sections", ColorScheme.light, async (page) => {
                await search.chooseOtherLayout(page);
                await page.evaluate(`(${group("Sections")})?.scrollIntoView({ block: "start" }) ?? true`);
                await page.waitUntilIdle();
            }),

            new Scene("settings-search-clear-asked", ColorScheme.light, async (page) => {
                await page.clickElement(button("Clear Learned Choices…"), 'button "Clear Learned Choices…"');
                // The question shows on the window's sheet, or, on the page drawn by hand, in the row itself.
                await page.waitForCondition(`${sheetShown} || Boolean(${button("Cancel")})`, 5000, "the question asked");
                await page.waitUntilIdle();
            }),

            new Scene("settings-search-clear-cancelled", ColorScheme.light, async (page) => {
                const onSheet = await page.evaluate(`Boolean(${sheet})`);
                if (onSheet) {
                    await page.clickElement(`${sheet}?.querySelector('[data-answer="cancel"]')`, 'question "Cancel"');
                    await page.waitForCondition(`!document.querySelector('.sheet-backdrop')`, 10_000, "question closed");
                } else {
                    await page.clickElement(button("Cancel"), 'button "Cancel"');
                }
                await page.waitForCondition(`Boolean(${button("Clear Learned Choices…")})`, 5000, "nothing cleared");
                await page.waitUntilIdle();
            }),

        ];
    }

    /**
     * Scenes of Ad Blocking and Shortcuts, from the Search page the scenes before left:
     * Ad Blocking in light and dark, its level changed, a list toggled (showing Customized)
     * with the pointer resting on the Blocking row and that row's menu open, the row reset
     * with the pointer resting on it again, blocking off (everything below waiting), a custom
     * filter added and removed,
     * a site added via Site Controls and removed from the blocking-off list; then Shortcuts,
     * a search, a recorder armed and cancelled, and a shortcut changed and reset.
     * The development bridge's engine does not register Feature Flags, so Feature Flags is
     * not offered here and has no scene. Each scene puts back what it changed.
     */
    adBlockingAndShortcutsScenes() {
        const gamma = OfflineFixtures.pages[2];
        const live = '.space-content-page.live [data-testid="settings"]';
        const row = (title) =>
            `[...document.querySelectorAll(${JSON.stringify(`${live} .settings-row`)})].find((candidate) => candidate.querySelector(".settings-row-title")?.textContent?.trim()?.startsWith(${JSON.stringify(title)}))`;
        const navRow = (title) =>
            `[...document.querySelectorAll(${JSON.stringify(`${live} aside[aria-label="Settings"] nav button`)})].find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(title)})`;
        const group = (title) =>
            `[...document.querySelectorAll(${JSON.stringify(`${live} .settings-group`)})].find((candidate) => candidate.querySelector("h3")?.textContent?.trim() === ${JSON.stringify(title)})`;
        const button = (title) =>
            `[...document.querySelectorAll(${JSON.stringify(`${live} button`)})].find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(title)})`;
        const levelRadio = (title) =>
            `[...((${row("Blocking")})?.querySelectorAll('[role="radio"]') ?? [])].find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(title)})`;
        const isCustomized = `(Boolean((${row("Blocking")})?.querySelector('.settings-customized')?.style.opacity === "1") || Boolean((${row("Blocking")})?.querySelector('.settings-row-subtitle')?.textContent?.includes("Customized")) || Boolean((${row("Blocking")})?.querySelector('.settings-row-note.shown')?.textContent?.includes("Customized")))`;
        const resetBlocking = `((${row("Blocking")})?.querySelector('.settings-row-reset') ?? ${button("Reset to Default")})`;
        // The Blocking row's own reset, where the row offers one; a page whose reset is a separate row has none.
        const blockingRowReset = `(${row("Blocking")})?.querySelector('.settings-row-reset')`;
        const blockingRowText = `(${row("Blocking")})?.querySelector('.settings-row-text')`;
        const menuShown = `Boolean(document.querySelector('.context-menu-layer [role="menu"]'))`;
        const sheet = `document.querySelector('.sheet-backdrop [role="alertdialog"]')`;
        const sheetShown = `(Boolean(${sheet}) && getComputedStyle(document.querySelector('.sheet-backdrop')).opacity === "1")`;
        const shortcutRow = (title) =>
            `[...document.querySelectorAll(${JSON.stringify(`${live} .shortcut-row`)})].find((candidate) => candidate.querySelector(".shortcut-title")?.textContent?.trim() === ${JSON.stringify(title)})`;

        const showPage = async (page, title) => {
            await page.clickElement(navRow(title), `settings nav "${title}"`);
            await page.waitForCondition(
                `(${navRow(title)})?.getAttribute("aria-current") === "true"`,
                10_000,
                `settings page "${title}" selected`,
            );
            await page.waitUntilIdle();
        };

        const chooseLevel = async (page, title) => {
            await page.clickElement(levelRadio(title), `blocking level "${title}"`);
            await page.waitForCondition(
                `(${levelRadio(title)})?.getAttribute("aria-checked") === "true"`,
                5000,
                `blocking level "${title}" chosen`,
            );
            await page.waitUntilIdle();
        };

        const toggleList = async (page, title) => {
            const control = `(${row(title)})?.querySelector('button[role="switch"]')`;
            const was = await page.evaluate(`${control}?.getAttribute("aria-checked")`);
            await page.clickElement(control, `filter list "${title}"`);
            await page.waitForCondition(
                `${control}?.getAttribute("aria-checked") !== ${JSON.stringify(was)}`,
                5000,
                `filter list "${title}" toggled`,
            );
            await page.waitUntilIdle();
        };

        return [
            new Scene("settings-ad-blocking-page", ColorScheme.light, async (page) => {
                await showPage(page, "Ad Blocking");
                await page.waitForCondition(
                    `Boolean(${levelRadio("Balanced")}) && Boolean(${row("EasyList")})`,
                    10_000,
                    "Ad Blocking page shown",
                );
                await page.waitUntilIdle();
            }),

            new Scene("settings-ad-blocking-dark", ColorScheme.dark, async (page) => {
                await page.setColorScheme(ColorScheme.dark);
                await page.waitForCondition(
                    `document.documentElement.dataset.appearance === "dark"`,
                    10_000,
                    "dark colour scheme on Ad Blocking",
                );
                await page.waitUntilIdle();
            }),

            new Scene("settings-ad-blocking-level-strict", ColorScheme.light, async (page) => {
                await page.setColorScheme(ColorScheme.light);
                await page.waitForCondition(
                    `document.documentElement.dataset.appearance === "light"`,
                    10_000,
                    "light colour scheme on Ad Blocking",
                );
                await chooseLevel(page, "Strict");
            }),

            new Scene("settings-ad-blocking-customized", ColorScheme.light, async (page) => {
                await toggleList(page, "EasyList");
                await page.waitForCondition(
                    `${isCustomized} && Boolean(${resetBlocking})`,
                    5000,
                    "blocking level customized",
                );
                await page.waitUntilIdle();
            }),

            new Scene("settings-ad-blocking-customized-pointer", ColorScheme.light, async (page) => {
                await page.pointAt(blockingRowText, 'row "Blocking"');
                await page.waitUntilIdle();
            }),

            // The row's menu offers its reset where the row has one of its own, as the Mac's row does;
            // a page whose reset is a separate row opens no menu here.
            new Scene("settings-ad-blocking-customized-menu", ColorScheme.light, async (page) => {
                await page.rightClickElement(blockingRowText, 'row "Blocking"');
                const offersMenu = await page.evaluate(`Boolean(${blockingRowReset})`);
                if (offersMenu) await page.waitForMenu(1);
                await page.waitUntilIdle();
            }),

            new Scene("settings-ad-blocking-reset", ColorScheme.light, async (page) => {
                if (await page.evaluate(menuShown)) {
                    await page.press(KeySpec.escape);
                    await page.waitForCondition(`!${menuShown}`, 5000, "row menu closed");
                    await page.waitUntilIdle();
                }
                await page.clickElement(resetBlocking, "reset blocking level");
                await page.waitForCondition(
                    `!(${isCustomized}) && (${row("EasyList")})?.querySelector('button[role="switch"]')?.getAttribute("aria-checked") === "true"`,
                    5000,
                    "blocking level reset",
                );
                await page.waitUntilIdle();
            }),

            new Scene("settings-ad-blocking-reset-pointer", ColorScheme.light, async (page) => {
                await page.pointAt(blockingRowText, 'row "Blocking"');
                await page.waitUntilIdle();
            }),

            new Scene("settings-ad-blocking-off", ColorScheme.light, async (page) => {
                await chooseLevel(page, "Off");
                await page.waitForCondition(
                    `Boolean(document.querySelector(${JSON.stringify(`${live} .settings-waits.off`)}) || (${row("EasyList")})?.querySelector('button[role="switch"]')?.disabled)`,
                    5000,
                    "lists waiting while blocking is off",
                );
                await page.waitUntilIdle();
            }),

            new Scene("settings-ad-blocking-custom-filter-added", ColorScheme.light, async (page) => {
                await chooseLevel(page, "Balanced");
                await page.evaluate(`(${group("My Filters")})?.scrollIntoView({ block: "start" }) ?? true`);
                await page.waitUntilIdle();
                await page.clickSelector(`${live} textarea.settings-filter-editor`);
                await page.type("example.com##.banner");
                await page.waitForCondition(`!((${button("Save")})?.disabled ?? true)`, 5000, "Save enabled");
                await page.clickElement(button("Save"), 'button "Save"');
                await page.waitForCondition(`Boolean((${button("Save")})?.disabled)`, 5000, "custom filter saved");
                await page.waitUntilIdle();
            }),

            new Scene("settings-ad-blocking-custom-filter-removed", ColorScheme.light, async (page) => {
                await page.clickSelector(`${live} textarea.settings-filter-editor`);
                await page.evaluate(`document.querySelector(${JSON.stringify(`${live} textarea.settings-filter-editor`)})?.select()`);
                await page.press(KeySpec.backspace);
                await page.waitForCondition(`!((${button("Save")})?.disabled ?? true)`, 5000, "Save enabled for clear");
                await page.clickElement(button("Save"), 'button "Save"');
                await page.waitForCondition(
                    `Boolean((${button("Save")})?.disabled) && document.querySelector(${JSON.stringify(`${live} textarea.settings-filter-editor`)})?.value === ""`,
                    5000,
                    "custom filter removed",
                );
                await page.waitUntilIdle();
            }),

            new Scene("settings-ad-blocking-site-listed", ColorScheme.light, async (page) => {
                await this.selectSidebarTab(page, gamma.host);
                await page.waitForSelector(".site-control-trigger");
                await page.waitUntilIdle();
                await page.clickSelector(".site-control-trigger");
                await page.waitForSelector(".site-control-panel .site-blocking-switch");
                await page.clickSelector(".site-control-panel .site-blocking-switch");
                await page.waitForCondition(
                    `document.querySelector('.site-control-panel .site-blocking-switch')?.getAttribute("aria-checked") === "false"`,
                    5000,
                    "site blocking turned off",
                );
                await page.clickSelector(".site-control-trigger");
                await page.waitForCondition(`!document.querySelector('.site-control-panel')`, 5000, "site controls closed");
                await page.focusWindow();
                await page.press(KeySpec.ctrlComma);
                await page.waitForSelector(live, 10_000);
                await showPage(page, "Ad Blocking");
                await page.evaluate(`(${group("Sites with Blocking Off")})?.scrollIntoView({ block: "start" }) ?? true`);
                await page.waitForCondition(
                    `Boolean(document.querySelector(${JSON.stringify(`${live} button[aria-label^="Turn on blocking for "]`)}))`,
                    10_000,
                    "site listed with blocking off",
                );
                await page.waitUntilIdle();
            }),

            new Scene("settings-ad-blocking-site-removed", ColorScheme.light, async (page) => {
                const turnOn = `${live} button[aria-label^="Turn on blocking for "]`;
                await page.clickSelector(turnOn);
                await page.waitForCondition(
                    `!document.querySelector(${JSON.stringify(turnOn)})`,
                    5000,
                    "site removed from blocking-off list",
                );
                await page.waitUntilIdle();
            }),

            new Scene("settings-shortcuts-page", ColorScheme.light, async (page) => {
                await showPage(page, "Shortcuts");
                await page.waitForCondition(
                    `Boolean(document.querySelector(${JSON.stringify(`${live} .shortcuts-editor`)})) && document.querySelectorAll(${JSON.stringify(`${live} .shortcut-row`)}).length > 0`,
                    10_000,
                    "Shortcuts page shown",
                );
                await page.waitUntilIdle();
            }),

            new Scene("settings-shortcuts-search", ColorScheme.light, async (page) => {
                const total = await page.evaluate(`document.querySelectorAll(${JSON.stringify(`${live} .shortcut-row`)}).length`);
                await page.clickSelector(`${live} input[aria-label="Search shortcuts"]`);
                await page.type("Reload");
                await page.waitForCondition(
                    `Boolean(${shortcutRow("Reload Page")}) && document.querySelectorAll(${JSON.stringify(`${live} .shortcut-row`)}).length < ${total}`,
                    5000,
                    "Shortcuts filtered",
                );
                await page.waitUntilIdle();
            }),

            new Scene("settings-shortcuts-recorder-armed", ColorScheme.light, async (page) => {
                const recorder = `(${shortcutRow("Reload Page")})?.querySelector('.shortcut-recorder')`;
                await page.clickElement(recorder, 'recorder "Reload Page"');
                await page.waitForCondition(
                    `(${recorder})?.classList.contains("recording")`,
                    5000,
                    "shortcut recorder armed",
                );
                await page.waitUntilIdle();
            }),

            new Scene("settings-shortcuts-recorder-cancelled", ColorScheme.light, async (page) => {
                await page.press(KeySpec.escape);
                await page.waitForCondition(
                    `!document.querySelector(${JSON.stringify(`${live} .shortcut-recorder.recording`)})`,
                    5000,
                    "shortcut recorder cancelled",
                );
                await page.waitUntilIdle();
            }),

            new Scene("settings-shortcuts-changed", ColorScheme.light, async (page) => {
                const recorder = `(${shortcutRow("Reload Page")})?.querySelector('.shortcut-recorder')`;
                await page.clickElement(recorder, 'recorder "Reload Page"');
                await page.waitForCondition(
                    `(${recorder})?.classList.contains("recording")`,
                    5000,
                    "shortcut recorder armed for change",
                );
                await page.press(KeySpec.altShiftR);
                await page.waitForCondition(
                    `Boolean((${shortcutRow("Reload Page")})?.querySelector('.shortcut-custom')) && !((${button("Reset All…")})?.disabled ?? true)`,
                    5000,
                    "shortcut changed and customized",
                );
                await page.waitUntilIdle();
            }),

            new Scene("settings-shortcuts-reset", ColorScheme.light, async (page) => {
                await page.clickElement(button("Reset All…"), 'button "Reset All…"');
                await page.waitForCondition(sheetShown, 5000, "reset shortcuts sheet shown");
                await page.clickElement(`${sheet}?.querySelector('[data-answer="confirm"]')`, 'confirm "Reset Crest Shortcuts"');
                await page.waitForCondition(
                    `!document.querySelector('.sheet-backdrop') && !(${shortcutRow("Reload Page")})?.querySelector('.shortcut-custom') && Boolean((${button("Reset All…")})?.disabled)`,
                    10_000,
                    "shortcuts reset to defaults",
                );
                await page.clickSelector(`${live} input[aria-label="Search shortcuts"]`);
                await page.evaluate(`document.querySelector(${JSON.stringify(`${live} input[aria-label="Search shortcuts"]`)})?.select()`);
                await page.press(KeySpec.backspace);
                await page.waitForCondition(
                    `document.querySelector(${JSON.stringify(`${live} input[aria-label="Search shortcuts"]`)})?.value === ""`,
                    5000,
                    "shortcut search cleared",
                );
                await page.waitUntilIdle();
            }),
        ];
    }

    /**
     * Scenes of the Appearance page, from the Shortcuts page the scenes before left: the page as it
     * opens in light and dark, then a viewport at a time down to its end so every row shows in
     * some scene; a switch turned and its row reset; the Tab size slider dragged part-way with the
     * pointer still down, let go and reset; Spacing's segments and Pin layout's menu changed, then
     * their group's Reset; More Customization opened, a viewport at a time, and closed; Reset All
     * asked and cancelled, then asked and confirmed over a switch turned for it. Windows has no live
     * preview of its own, since its Settings sits beside the window's live sidebar, so no scene
     * pins one. Each scene puts back what it changed.
     */
    appearanceSettingsScenes() {
        const live = '.space-content-page.live [data-testid="settings"]';
        const scroller = `document.querySelector(${JSON.stringify(`${live} .settings-scroll`)})`;
        const row = (title) =>
            `[...document.querySelectorAll(${JSON.stringify(`${live} .settings-row`)})].find((candidate) => candidate.querySelector(".settings-row-title")?.textContent?.trim() === ${JSON.stringify(title)})`;
        const navRow = (title) =>
            `[...document.querySelectorAll(${JSON.stringify(`${live} aside[aria-label="Settings"] nav button`)})].find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(title)})`;
        const button = (title) =>
            `[...document.querySelectorAll(${JSON.stringify(`${live} button`)})].find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(title)})`;
        const switchOf = (title) => `(${row(title)})?.querySelector('button[role="switch"]')`;
        const resetOf = (title) => `(${row(title)})?.querySelector(".settings-row-reset")`;
        const resetShown = (title) => `(() => { const reset = ${resetOf(title)}; return Boolean(reset) && !reset.inert; })()`;
        const slider = (title) => `(${row(title)})?.querySelector('input[type="range"]')`;
        const readout = (title) => `(${row(title)})?.querySelector(".forge-readout")?.textContent?.trim() ?? null`;
        const segment = (title, option) =>
            `[...((${row(title)})?.querySelectorAll('[role="radio"]') ?? [])].find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(option)})`;
        const groupHolding = (title) => `(${row(title)})?.closest(".settings-group")`;
        const more = `[...document.querySelectorAll(${JSON.stringify(`${live} button`)})].find((candidate) => candidate.textContent?.trim() === "More Customization")`;
        const back = `document.querySelector(${JSON.stringify(`${live} .settings-page-header button[aria-label^="Back to "]`)})`;
        const menuShown = `Boolean(document.querySelector('.context-menu-layer [role="menu"]'))`;
        const sheet = `document.querySelector('.sheet-backdrop [role="alertdialog"]')`;
        const sheetShown = `(Boolean(${sheet}) && getComputedStyle(document.querySelector('.sheet-backdrop')).opacity === "1")`;
        // Where the held drag of Tab size rests, so the scene after it lets go there.
        const held = { x: 0, y: 0 };
        // A scene of this page, which ends once the page is idle and the overlay scroll bar its scrolling
        // showed has faded, so every run captures it at rest.
        const scene = (name, scheme, act) =>
            new Scene(name, scheme, async (page) => {
                await act(page);
                await page.waitUntilIdle();
                await delay(1500);
            });

        const appearance = {
            async show(page) {
                await page.clickElement(navRow("Appearance"), 'settings nav "Appearance"');
                await page.waitForCondition(
                    `(${navRow("Appearance")})?.getAttribute("aria-current") === "true" && Boolean(${row("Sidebar on right")})`,
                    10_000,
                    'settings page "Appearance" shown',
                );
                await appearance.scrollTo(page, 0);
            },
            /** Scrolls the page to `pages` viewports down, no further than its end. */
            async scrollTo(page, pages) {
                await page.evaluate(`(() => {
                    const scroll = ${scroller};
                    if (scroll) scroll.scrollTop = Math.round(scroll.clientHeight * 0.85 * ${pages});
                })()`);
                await page.waitUntilIdle();
            },
            async scrollToEnd(page) {
                await page.evaluate(`(() => {
                    const scroll = ${scroller};
                    if (scroll) scroll.scrollTop = scroll.scrollHeight;
                })()`);
                await page.waitUntilIdle();
            },
            async toggle(page, title) {
                const was = await page.evaluate(`${switchOf(title)}?.getAttribute("aria-checked")`);
                await page.clickElement(switchOf(title), `switch "${title}"`);
                await page.waitForCondition(
                    `${switchOf(title)}?.getAttribute("aria-checked") !== ${JSON.stringify(was)}`,
                    5000,
                    `switch "${title}" turned`,
                );
                await page.waitUntilIdle();
            },
            /** Presses the row's reset; it goes, or stays in its place hidden, once the row is back as it ships. */
            async reset(page, title) {
                await page.clickElement(resetOf(title), `reset "${title}"`);
                await page.waitForCondition(`!(${resetShown(title)})`, 5000, `"${title}" back as it ships`);
                await page.waitUntilIdle();
            },
            async choose(page, title, option) {
                await page.clickElement(segment(title, option), `"${title}" segment "${option}"`);
                await page.waitForCondition(
                    `(${segment(title, option)})?.getAttribute("aria-checked") === "true"`,
                    5000,
                    `"${title}" shows "${option}"`,
                );
                await page.waitUntilIdle();
            },
            /** Closes More Customization: back to Appearance where it is a page, or folded where it opens in place. */
            async closeMore(page) {
                if (await page.evaluate(`Boolean(${back})`)) {
                    await page.clickElement(back, 'button "Back to Appearance"');
                    await page.waitForCondition(`!${back} && Boolean(${more})`, 10_000, "back on Appearance");
                } else {
                    await page.clickElement(more, 'button "More Customization"');
                    await page.waitForCondition(
                        `(${more})?.getAttribute("aria-expanded") === "false"`,
                        5000,
                        "More Customization folded",
                    );
                }
                await appearance.scrollTo(page, 0);
            },
            /** Asks Reset All where the page offers it, scrolled to the page's end. */
            async askResetAll(page) {
                await appearance.scrollToEnd(page);
                if (!(await page.evaluate(`Boolean(${button("Reset All…")})`))) return false;
                await page.clickElement(button("Reset All…"), 'button "Reset All…"');
                await page.waitForCondition(sheetShown, 5000, "Reset All asked");
                await page.waitUntilIdle();
                return true;
            },
            async answer(page, answer) {
                await page.clickElement(`${sheet}?.querySelector('[data-answer="${answer}"]')`, `question "${answer}"`);
                await page.waitForCondition(`!document.querySelector('.sheet-backdrop')`, 10_000, "question closed");
                await page.waitUntilIdle();
            },
        };

        const pageScrolls = [1, 2, 3, 4].map(
            (pages) =>
                scene(`settings-appearance-scrolled-${pages}`, ColorScheme.light, async (page) => {
                    await appearance.scrollTo(page, pages);
                }),
        );
        const moreScrolls = [1, 2, 3].map(
            (pages) =>
                scene(`settings-appearance-more-scrolled-${pages}`, ColorScheme.light, async (page) => {
                    await appearance.scrollTo(page, pages);
                }),
        );

        return [
            scene("settings-appearance-page", ColorScheme.light, async (page) => {
                await appearance.show(page);
            }),

            scene("settings-appearance-dark", ColorScheme.dark, async (page) => {
                await page.setColorScheme(ColorScheme.dark);
                await page.waitForCondition(
                    `document.documentElement.dataset.appearance === "dark"`,
                    10_000,
                    "dark colour scheme on Appearance",
                );
                await page.waitUntilIdle();
            }),

            scene("settings-appearance-light", ColorScheme.light, async (page) => {
                await page.setColorScheme(ColorScheme.light);
                await page.waitForCondition(
                    `document.documentElement.dataset.appearance === "light"`,
                    10_000,
                    "light colour scheme on Appearance",
                );
                await page.waitUntilIdle();
            }),

            ...pageScrolls,

            scene("settings-appearance-switch-turned", ColorScheme.light, async (page) => {
                await appearance.scrollTo(page, 0);
                await page.evaluate(`(${row("Website colors for pins")})?.scrollIntoView({ block: "center" }) ?? true`);
                await appearance.toggle(page, "Website colors for pins");
                await page.waitForCondition(resetShown("Website colors for pins"), 5000, "reset offered");
                await page.waitUntilIdle();
            }),

            scene("settings-appearance-switch-reset", ColorScheme.light, async (page) => {
                await appearance.reset(page, "Website colors for pins");
                await page.waitForCondition(
                    `${switchOf("Website colors for pins")}?.getAttribute("aria-checked") === "true"`,
                    5000,
                    "switch back on",
                );
            }),

            scene("settings-appearance-slider-held", ColorScheme.light, async (page) => {
                await page.evaluate(`(${row("Tab size")})?.scrollIntoView({ block: "center" }) ?? true`);
                await page.waitUntilIdle();
                const before = await page.evaluate(readout("Tab size"));
                const box = await page.boundsOf(slider("Tab size"), 'slider "Tab size"');
                const at = await page.evaluate(`(() => {
                    const input = ${slider("Tab size")};
                    return (input.valueAsNumber - Number(input.min)) / (Number(input.max) - Number(input.min));
                })()`);
                const inset = 8;
                const x = (share) => Math.round(box.left + inset + (box.width - 2 * inset) * share);
                held.x = x(0.75);
                held.y = Math.round(box.top + box.height / 2);
                await page.holdDragPoints(x(at), held.y, held.x, held.y, 16);
                await page.waitForCondition(
                    `(${readout("Tab size")}) !== ${JSON.stringify(before)}`,
                    5000,
                    'slider "Tab size" readout follows the held drag',
                );
                await page.waitUntilIdle();
            }),

            scene("settings-appearance-slider-released", ColorScheme.light, async (page) => {
                await page.releasePoint(held.x, held.y);
                await page.waitForCondition(resetShown("Tab size"), 5000, "Tab size moved off its standard");
                await page.waitUntilIdle();
            }),

            scene("settings-appearance-slider-reset", ColorScheme.light, async (page) => {
                await appearance.reset(page, "Tab size");
            }),

            scene("settings-appearance-segment-changed", ColorScheme.light, async (page) => {
                await page.evaluate(`(${row("Spacing")})?.scrollIntoView({ block: "center" }) ?? true`);
                await appearance.choose(page, "Spacing", "Relaxed");
            }),

            // The menu opens on the window's menu layer; a native menu opens outside the page, where no
            // capture sees it, so the hand-drawn page's choice is made on its select instead.
            scene("settings-appearance-menu-open", ColorScheme.light, async (page) => {
                const trigger = `(${row("Pin layout")})?.querySelector(".settings-select-trigger")`;
                if (await page.evaluate(`Boolean(${trigger})`)) {
                    await page.clickElement(trigger, 'menu "Pin layout"');
                    await page.waitForMenu(1);
                }
                await page.waitUntilIdle();
            }),

            scene("settings-appearance-menu-changed", ColorScheme.light, async (page) => {
                if (await page.evaluate(menuShown)) {
                    const option = `[...document.querySelectorAll('.context-menu-layer [role="menuitemradio"]')].find((candidate) => candidate.textContent?.trim() === "One per row")`;
                    await page.clickElement(option, 'option "One per row"');
                    await page.waitForCondition(`!${menuShown}`, 5000, "menu closed");
                } else {
                    await page.evaluate(`(() => {
                        const select = (${row("Pin layout")})?.querySelector("select");
                        const option = [...(select?.options ?? [])].find((candidate) => candidate.textContent?.trim() === "One per row");
                        if (!select || !option) return;
                        select.value = option.value;
                        select.dispatchEvent(new Event("change", { bubbles: true }));
                    })()`);
                }
                await page.waitForCondition(resetShown("Pin layout"), 5000, '"Pin layout" changed');
                await page.waitUntilIdle();
            }),

            scene("settings-appearance-group-reset", ColorScheme.light, async (page) => {
                const reset = `(${groupHolding("Pin layout")})?.querySelector(".settings-group-reset")`;
                await page.clickElement(reset, 'group "Reset"');
                await page.waitForCondition(
                    `!(${resetShown("Pin layout")}) && !(${resetShown("Spacing")})`,
                    5000,
                    "the group back as it ships",
                );
                await page.waitUntilIdle();
            }),

            scene("settings-appearance-more-opened", ColorScheme.light, async (page) => {
                await appearance.scrollToEnd(page);
                await page.clickElement(more, 'button "More Customization"');
                await page.waitForCondition(
                    `Boolean(${row("Stretch pins to fill the row")})`,
                    10_000,
                    "More Customization shown",
                );
                await page.evaluate(`(() => {
                    const header = ${back};
                    if (header) return;
                    (${more})?.scrollIntoView({ block: "start" });
                })()`);
                await page.waitUntilIdle();
            }),

            ...moreScrolls,

            scene("settings-appearance-more-closed", ColorScheme.light, async (page) => {
                await appearance.closeMore(page);
            }),

            scene("settings-appearance-reset-all-asked", ColorScheme.light, async (page) => {
                await appearance.askResetAll(page);
            }),

            scene("settings-appearance-reset-all-cancelled", ColorScheme.light, async (page) => {
                if (await page.evaluate(`Boolean(${sheet})`)) await appearance.answer(page, "cancel");
                await page.waitUntilIdle();
            }),

            scene("settings-appearance-reset-all-confirmed", ColorScheme.light, async (page) => {
                await page.evaluate(`(${row("Dim unloaded tabs")})?.scrollIntoView({ block: "center" }) ?? true`);
                await appearance.toggle(page, "Dim unloaded tabs");
                if (await appearance.askResetAll(page)) {
                    await appearance.answer(page, "confirm");
                } else {
                    await page.evaluate(`(${row("Dim unloaded tabs")})?.scrollIntoView({ block: "center" }) ?? true`);
                    await appearance.toggle(page, "Dim unloaded tabs");
                }
                await page.waitForCondition(
                    `${switchOf("Dim unloaded tabs")}?.getAttribute("aria-checked") === "true"`,
                    5000,
                    "everything back as it ships",
                );
                await page.waitUntilIdle();
            }),
        ];
    }

    /**
     * The Search page asked from Links while the core's answers wait, on the delayed interface the
     * whole-surface scenes left: Links stays whole until Search is in (the page drawn by hand asks
     * nothing and shows at once), then Search shows whole once the answers are released.
     */
    searchSettingsWaitingScenes() {
        const live = '.space-content-page.live [data-testid="settings"]';
        const delayed = "window.crestAnswerDelay";
        const palette = '[role="dialog"][aria-label="Command Palette"]';
        const row = (title) =>
            `[...document.querySelectorAll(${JSON.stringify(`${live} .settings-row`)})].find((candidate) => candidate.querySelector(".settings-row-title")?.textContent?.trim() === ${JSON.stringify(title)})`;
        const navRow = (title) =>
            `[...document.querySelectorAll(${JSON.stringify(`${live} aside[aria-label="Settings"] nav button`)})].find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(title)})`;
        const heading = `document.querySelector(${JSON.stringify(`${live} .settings-page-header h2`)})?.textContent?.trim()`;
        return [
            new Scene("settings-search-waiting", ColorScheme.light, async (page) => {
                await this.dismissPalette(page);
                await page.waitForCondition(`!document.querySelector(${JSON.stringify(palette)})`, 5000, "palette closed");
                await page.focusWindow();
                await page.press(KeySpec.ctrlComma);
                await page.waitForCondition(`Boolean(document.querySelector(${JSON.stringify(live)}))`, 10_000, "Settings shown");
                await page.clickElement(navRow("Links"), 'settings nav "Links"');
                await page.waitForCondition(
                    `${heading} === "Links" && Boolean(${row("Open in")})`,
                    10_000,
                    "Links shown whole",
                );
                await page.waitUntilIdle();
                await page.waitForCondition(`(window.crestRefreshCheck?.pending ?? 0) === 0`, 5000, "refresh checks done");
                await page.evaluate(`(() => { window.crestRefreshCheck.enabled = false; ${delayed}.hold(); return true; })()`);
                await page.clickElement(navRow("Search"), 'settings nav "Search"');
                await page.waitForCondition(
                    `${delayed}.heldAnswers > 0 || ${heading} === "Search"`,
                    10_000,
                    "Search asked or shown",
                );
                const held = await page.evaluate(`${delayed}.heldAnswers > 0`);
                if (held) {
                    const whole = await page.evaluate(`${heading} === "Links" && Boolean(${row("Open in")})`);
                    if (!whole) throw new Error("Links did not stay whole while Search was asked");
                } else {
                    await page.waitUntilIdle();
                }
            }),

            new Scene("settings-search-shown", ColorScheme.light, async (page) => {
                await page.evaluate(`(() => { ${delayed}.release(); window.crestRefreshCheck.enabled = true; return true; })()`);
                await page.waitForCondition(
                    `${heading} === "Search" && Boolean(${row("Default search")}) && Boolean(${row("Layout")})`,
                    10_000,
                    "Search shown whole",
                );
                await page.waitUntilIdle();
            }),
        ];
    }

    /** Setup keeps the welcome whole until the core replies to its move. */
    setupWaitingScenes() {
        const landing = '.setup-landing:not([inert])';
        const proceed = `${landing} [data-testid="setup-continue"]`;
        const steps = '.setup-steps:not([inert])';
        const visible = (selector) => `Boolean(document.querySelector(${JSON.stringify(selector)}))`;
        return [
            new Scene("bridge-setup-walk-waiting", ColorScheme.light, async (page) => {
                const address = new URL(await page.evaluate("location.href"));
                const next = new URL(address.origin);
                next.searchParams.set("bridge", address.searchParams.get("bridge") ?? "");
                next.searchParams.set("setup", "");
                next.searchParams.set("answerDelay", "150");
                await page.navigate(next.href);
                await page.waitForSelector(proceed, 30_000);
                await page.waitUntilIdle();
                await page.waitForCondition(`(window.crestRefreshCheck?.pending ?? 0) === 0`, 5000, "refresh checks done");
                await page.evaluate(`(() => {
                    window.crestRefreshCheck.enabled = false;
                    window.crestAnswerDelay.hold(true);
                    const button = document.querySelector(${JSON.stringify(proceed)});
                    button.click();
                    button.click();
                })()`);
                await page.waitForCondition(`window.crestAnswerDelay.heldAnswers > 0`, 10_000, "Setup's reply held");
                await page.waitUntilIdle();
                const whole = await page.evaluate(
                    `${visible(proceed)} && ${visible(`${landing} .setup-welcome-title`)}` +
                        ` && !${visible(steps)} && document.querySelectorAll('${landing} .setup-chip.colored').length === 3` +
                        ` && window.crestAnswerDelay.heldAnswers === 1`,
                );
                if (!whole) throw new Error("Setup did not keep one whole welcome while its move waited");
            }),

            new Scene("bridge-setup-walk-released", ColorScheme.light, async (page) => {
                await page.evaluate(`(() => {
                    window.crestAnswerDelay.release();
                    window.crestRefreshCheck.enabled = true;
                })()`);
                await page.waitForCondition(
                    `${visible(`${steps} [data-testid="setup-continue"]`)}` +
                        ` && ${visible(`${steps} [data-testid="setup-back"]`)}` +
                        ` && ${visible(`${steps} [data-testid="setup-step-yourSpace"][aria-current="step"]`)}` +
                        ` && document.querySelector('${steps} .setup-page-heading')?.textContent?.trim() === "Your Space"`,
                    10_000,
                    "Your Space shown whole after the reply",
                );
                await page.waitUntilIdle();
            }),
        ];
    }

    // #endregion

    // #region Actions - Space Editing Scenes

    /**
     * The Space editor's edits from a fresh session: a palette, a sidebar pattern, a crest finish, a
     * slider reset to its starting look and a house applied, a crest layer's colour, and the colour
     * popover on the Background taken from one colour to three and back, turned and moved from the
     * keyboard. Then the popover opened on a radial and on an angular Background, which only another
     * device saves, so the scene saves them through the window's session; and Setup's page for a Space
     * after a palette. Shuffle is left out: what it makes depends on a random seed.
     */
    spaceEditingScenes() {
        const liveSettings = '.space-content-page.live [data-testid="settings"]';
        const stage = `${liveSettings} [data-testid="space-forge-stage"]`;
        const backgroundPopover = '[role="dialog"][aria-label="Background"]';
        const handles = `document.querySelectorAll('${backgroundPopover} .color-wheel-handle').length`;
        const heading = `document.querySelector('${liveSettings} .settings-page-header h2')?.textContent?.trim()`;
        const setupPage = `document.querySelector(".setup-page .setup-page-heading")?.textContent?.trim()`;
        const buttonByTitle = (title) =>
            `[...document.querySelectorAll('${liveSettings} button')].find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(title)})`;
        const intensityReset = `[...document.querySelectorAll('${liveSettings} .settings-row')].find((row) => row.querySelector('input[aria-label="Intensity"]'))?.querySelector('button[aria-label="Reset to Default"]')`;
        const popoverButton = (label) => `${backgroundPopover} button[aria-label="${label}"]`;
        // Presses a popover button from the keyboard, as `addPopoverColoursTo` does, so no pointer stays over it.
        const pressPopoverButton = async (page, label) => {
            await page.evaluate(`(() => {
                const button = document.querySelector('${popoverButton(label)}');
                if (button instanceof HTMLElement) button.focus();
            })()`);
            await page.pressSpaceKey();
        };
        // Waits until the page is idle and the overlay scroll bar a scroll or a focus showed has faded.
        const rest = async (page) => {
            await page.waitUntilIdle();
            await delay(1500);
        };
        const settle = async (page) => {
            await page.evaluate(`(() => {
                if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
            })()`);
            await delay(150);
            await rest(page);
            // The popover's layer may keep a raster from part way through its entrance; drawing it afresh
            // at rest makes its edges the same in every run.
            await page.evaluate(`(async () => {
                const dialog = document.querySelector('${backgroundPopover}');
                const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
                if (!(dialog instanceof HTMLElement)) return true;
                dialog.style.willChange = "transform";
                await frame();
                await frame();
                dialog.style.willChange = "";
                await frame();
                await frame();
                return true;
            })()`);
        };
        // Saves the shown Space's Background as a two-colour gradient of the kind `tag` names, toward `angle`.
        const saveBackgroundKind = (tag, angle) => `async (session) => {
            const spaceId = document.querySelector(".space-page:not([aria-hidden])")?.dataset.spacePage;
            const look = session.space(spaceId).settings.look;
            const slots = [...(look.colorGradients?.slots ?? [])];
            while (slots.length < 3) slots.push({ colors: { colors: [] }, kind: null, angle: 0 });
            slots[0] = { colors: { colors: [{ red: 0.95, green: 0.74, blue: 0.32, alpha: 1 }] }, kind: { tag: ${tag} }, angle: ${angle} };
            await session.send({
                $kind: "SetSpaceBranding",
                workspaceId: session.workspaceId,
                spaceId,
                branding: { ...look, colorGradients: { slots }, hasCustomAppearance: true },
            });
            return true;
        }`;
        return [
            new Scene("space-editor-palette", ColorScheme.light, async (page) => {
                await this.restartInterface(page, []);
                await page.waitForSelector('button[aria-label="Space Actions"]', 10_000);
                await page.waitUntilIdle();
                const spaceName = await page.evaluate(
                    `document.querySelector('.space-page:not([aria-hidden]) .space-name')?.textContent?.trim()`,
                );
                await page.focusWindow();
                await page.press(KeySpec.ctrlComma);
                await page.waitForSelector(liveSettings, 10_000);
                await this.selectLiveSettingsNav(page, liveSettings, spaceName);
                await this.selectSpaceSettingsTab(page, liveSettings, "Appearance");
                await page.waitForSelector(stage, 10_000);
                await this.choosePaletteTile(page, liveSettings, "citrus");
                await rest(page);
            }),

            new Scene("space-editor-pattern", ColorScheme.light, async (page) => {
                await this.expandMoreCustomization(page, liveSettings);
                const stripes = `document.querySelector('${liveSettings} [data-testid="space-sidebar-patterns"] button[aria-label="Stripes"]')`;
                await page.clickElement(stripes, 'sidebar pattern "Stripes"');
                await page.waitForCondition(
                    `(${stripes})?.getAttribute("aria-pressed") === "true"`,
                    10_000,
                    "Stripes sidebar pattern selected",
                );
                await rest(page);
            }),

            new Scene("space-editor-finish", ColorScheme.light, async (page) => {
                await this.chooseCrestStudioChoice(page, liveSettings, "Finish", "Sheen");
                await rest(page);
            }),

            new Scene("space-editor-reset", ColorScheme.light, async (page) => {
                const intensity = `document.querySelector('${liveSettings} input[aria-label="Intensity"]')`;
                await page.clickElementFraction(intensity, 0.15, 0.5, "Intensity slider near its start");
                await page.waitForCondition(`Boolean(${intensityReset})`, 10_000, "Intensity moved off its start");
                await page.waitUntilIdle();
                await page.clickElement(intensityReset, "Reset Intensity");
                await page.waitForCondition(`!(${intensityReset})`, 10_000, "Intensity reset to its start");
                await rest(page);
            }),

            new Scene("space-editor-house", ColorScheme.light, async (page) => {
                await this.chooseStarterHouse(page, liveSettings, "Lion");
                await rest(page);
            }),

            new Scene("crest-studio-layer-color", ColorScheme.light, async (page) => {
                const field = `document.querySelector('${stage} button[aria-label="Field"]')`;
                await page.clickElement(field, 'crest "Field" swatch');
                await this.waitForColourPopover(page, "Field");
                const sky = `document.querySelector('[role="dialog"][aria-label="Field"] button[aria-label="Sky"]')`;
                await page.clickElement(sky, 'spectrum "Sky" swatch');
                await page.waitForCondition(`(${sky})?.getAttribute("aria-pressed") === "true"`, 10_000, "Sky chosen");
                await delay(150);
                await this.dismissColourPopoverByClick(page, stage, "Field");
                await page.waitForCondition(`Boolean(${buttonByTitle("Use Space Colors")})`, 10_000, "crest forked");
                await rest(page);
            }),

            new Scene("color-popover-one-color", ColorScheme.light, async (page) => {
                const background = `document.querySelector('${stage} button[aria-label="Background"]')`;
                await page.clickElement(background, 'stage "Background" swatch');
                await this.waitForColourPopover(page, "Background");
                for (let attempt = 0; attempt < 3; attempt++) {
                    const count = await page.evaluate(handles);
                    if (count <= 1) break;
                    await pressPopoverButton(page, "Remove Color");
                    await page.waitForCondition(`${handles} === ${count - 1}`, 10_000, `wheel handle ${count} gone`);
                }
                await settle(page);
            }),

            new Scene("color-popover-two-colors", ColorScheme.light, async (page) => {
                await pressPopoverButton(page, "Add Color");
                await page.waitForCondition(`${handles} === 2`, 10_000, "a second colour added");
                await settle(page);
            }),

            new Scene("color-popover-three-colors", ColorScheme.light, async (page) => {
                await pressPopoverButton(page, "Add Color");
                await page.waitForCondition(`${handles} === 3`, 10_000, "a third colour added");
                await settle(page);
            }),

            new Scene("color-popover-color-removed", ColorScheme.light, async (page) => {
                await pressPopoverButton(page, "Remove Color");
                await page.waitForCondition(`${handles} === 2`, 10_000, "the chosen colour removed");
                await settle(page);
            }),

            new Scene("color-popover-turned", ColorScheme.light, async (page) => {
                const knob = `document.querySelector('${backgroundPopover} [role="slider"][aria-label="Direction"]')`;
                const before = await page.evaluate(`(${knob})?.getAttribute("aria-valuenow")`);
                await page.evaluate(`(${knob})?.focus()`);
                await page.press(KeySpec.arrowRight);
                await page.press(KeySpec.arrowRight);
                await page.waitForCondition(
                    `(${knob})?.getAttribute("aria-valuenow") === ${JSON.stringify(String((Number(before) + 30) % 360))}`,
                    10_000,
                    "the gradient turned 30 degrees",
                );
                await settle(page);
            }),

            new Scene("color-popover-key-moved", ColorScheme.light, async (page) => {
                const chosen = `document.querySelector('${backgroundPopover} .color-wheel-dot.chosen')`;
                const before = await page.evaluate(`(${chosen})?.getAttribute("aria-valuenow")`);
                await page.evaluate(`(${chosen})?.focus()`);
                for (let step = 0; step < 3; step++) await page.press(KeySpec.arrowRight);
                await page.waitForCondition(
                    `(${chosen})?.getAttribute("aria-valuenow") !== ${JSON.stringify(before)}`,
                    10_000,
                    "the chosen handle moved round the wheel",
                );
                await settle(page);
            }),

            new Scene("color-popover-radial", ColorScheme.light, async (page) => {
                await this.dismissColourPopoverByClick(page, stage, "Background");
                await page.callSnapshot(saveBackgroundKind(1, 0));
                await page.waitForCondition(
                    `Boolean(document.querySelector('${stage} .space-banner-field radialGradient'))`,
                    10_000,
                    "a radial Background on the stage",
                );
                await page.waitUntilIdle();
                const background = `document.querySelector('${stage} button[aria-label="Background"]')`;
                await page.clickElement(background, 'stage "Background" swatch');
                await this.waitForColourPopover(page, "Background");
                // The popover has every gradient run straight, as the Mac's does, and the well takes it.
                await page.waitForCondition(
                    `!document.querySelector('${stage} .space-banner-field radialGradient')`,
                    10_000,
                    "the radial Background run straight",
                );
                await settle(page);
            }),

            new Scene("color-popover-angular", ColorScheme.light, async (page) => {
                await this.dismissColourPopoverByClick(page, stage, "Background");
                await page.callSnapshot(saveBackgroundKind(2, 30));
                await page.waitForCondition(
                    `document.querySelectorAll('${stage} .space-banner-field pattern polygon').length >= 96`,
                    10_000,
                    "an angular Background on the stage",
                );
                await page.waitUntilIdle();
                const background = `document.querySelector('${stage} button[aria-label="Background"]')`;
                await page.clickElement(background, 'stage "Background" swatch');
                await this.waitForColourPopover(page, "Background");
                await page.waitForCondition(
                    `document.querySelectorAll('${stage} .space-banner-field pattern polygon').length < 96`,
                    10_000,
                    "the angular Background run straight",
                );
                await settle(page);
            }),

            new Scene("setup-space-look-edited", ColorScheme.light, async (page) => {
                await this.dismissColourPopoverByClick(page, stage, "Background");
                await this.selectSettingsNav(page, "Advanced");
                await page.waitForCondition(`${heading} === "Advanced"`, 10_000, "Advanced page shown");
                await page.clickElement(
                    buttonByTitle("Review & Customize Setup…"),
                    'button "Review & Customize Setup…"',
                );
                await page.waitForCondition(`${setupPage} === "Spaces"`, 10_000, "Setup opened on Spaces");
                await page.waitUntilIdle();
                await page.clickSelector(".setup-page .setup-space-row");
                const palette = `document.querySelector('.setup-page [data-testid="space-palette-forest"]')`;
                await page.waitForCondition(`Boolean(${palette})`, 10_000, "Setup's page for a Space");
                await page.waitUntilIdle();
                await page.clickElement(palette, 'Setup palette "forest"');
                await page.waitForCondition(
                    `(${palette})?.getAttribute("aria-pressed") === "true"`,
                    10_000,
                    'Setup palette "forest" applied',
                );
                await rest(page);
            }),
        ];
    }

    // #endregion

    // #region Actions - Space Paint Scenes

    /**
     * Drawings of Spaces whose paint and choices the core supplies, each from a fresh session: every
     * Crest Studio step's gallery scrolled into view, in the order the studio offers its parts; Setup's
     * Spaces page listing two draft Spaces of different looks; a tab's Move to Space menu listing a
     * Space whose crest wears gradients; and the Appearance page asked while the core's answers are
     * held, which keeps the tab shown whole until the page's choices are in, and then shows it whole.
     */
    spacePaintScenes() {
        const alpha = OfflineFixtures.pages[0];
        const liveSettings = '.space-content-page.live [data-testid="settings"]';
        const stage = `${liveSettings} [data-testid="space-forge-stage"]`;
        const setupPage = `document.querySelector(".setup-page .setup-page-heading")?.textContent?.trim()`;
        const setupRows = `document.querySelectorAll(".setup-page .setup-space-row").length`;
        const delayed = "window.crestAnswerDelay";
        const spaceTab = (label) =>
            `[...document.querySelectorAll('${liveSettings} [role="radiogroup"][aria-label="Space settings"] [role="radio"]')].find((el) => el.textContent?.trim() === ${JSON.stringify(label)})`;
        const shownSpaceName = `document.querySelector('.space-page:not([aria-hidden]) .space-name')?.textContent?.trim()`;
        // Waits until the page is idle and the overlay scroll bar a scroll showed has faded.
        const rest = async (page) => {
            await page.waitUntilIdle();
            await delay(1500);
        };
        /** Opens Settings on the shown Space's Appearance page. */
        const openAppearance = async (page) => {
            await page.waitForSelector('button[aria-label="Space Actions"]', 10_000);
            await page.waitUntilIdle();
            const spaceName = await page.evaluate(shownSpaceName);
            await page.focusWindow();
            await page.press(KeySpec.ctrlComma);
            await page.waitForSelector(liveSettings, 10_000);
            await this.selectLiveSettingsNav(page, liveSettings, spaceName);
            await this.selectSpaceSettingsTab(page, liveSettings, "Appearance");
            await page.waitForSelector(stage, 10_000);
            await page.waitUntilIdle();
        };
        /** Shows Crest Studio's `step` and scrolls what it shows into the middle of the page. */
        const showStudioStep = async (page, step, shown) => {
            const stepButton = `[...document.querySelectorAll('${liveSettings} [data-testid="space-forge-steps"] [role="radio"]')].find((el) => el.textContent?.trim() === ${JSON.stringify(step)})`;
            await page.clickElement(stepButton, `Crest Studio step "${step}"`);
            await page.waitForCondition(
                `(${stepButton})?.getAttribute("aria-checked") === "true" && Boolean(document.querySelector('${liveSettings} ${shown}'))`,
                10_000,
                `Crest Studio step "${step}" shown`,
            );
            await page.evaluate(`(() => {
                document.querySelector('${liveSettings} ${shown}')?.scrollIntoView({ block: "center" });
                if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
                return true;
            })()`);
            await rest(page);
        };
        const gallery = '[data-testid="space-forge-gallery"]';
        const studioScene = (name, step, shown) =>
            new Scene(name, ColorScheme.light, async (page) => {
                await showStudioStep(page, step, shown);
            });
        // Gives the window's last Space a crest that follows its colors, each running on into a gradient.
        const saveGradientCrest = `async (session) => {
            const order = session.spaceOrder();
            const spaceId = order[order.length - 1];
            const look = session.space(spaceId).settings.look;
            const amber = { red: 0.95, green: 0.74, blue: 0.32, alpha: 1 };
            const slots = look.colors.colors.map(() => ({ colors: { colors: [amber] }, kind: { tag: 0 }, angle: 45 }));
            await session.send({
                $kind: "SetSpaceBranding",
                workspaceId: session.workspaceId,
                spaceId,
                branding: {
                    ...look,
                    colorGradients: { slots },
                    crest: { ...look.crest, palette: null, paletteGradients: null },
                    hasCustomAppearance: true,
                },
            });
            return true;
        }`;
        /** Holds the core's answers to queries, with the refresh declaration check standing aside meanwhile. */
        const hold = async (page) => {
            await page.waitUntilIdle();
            await page.waitForCondition(`(window.crestRefreshCheck?.pending ?? 0) === 0`, 5000, "refresh checks done");
            await page.evaluate(`(() => { window.crestRefreshCheck.enabled = false; ${delayed}.hold(); return true; })()`);
        };
        const release = (page) =>
            page.evaluate(`(() => { ${delayed}.release(); window.crestRefreshCheck.enabled = true; return true; })()`);
        return [
            new Scene("crest-studio-shape-gallery", ColorScheme.light, async (page) => {
                await this.restartInterface(page, []);
                await openAppearance(page);
                await this.expandMoreCustomization(page, liveSettings);
                await showStudioStep(page, "Shape", gallery);
            }),
            studioScene("crest-studio-field-gallery", "Field", gallery),
            studioScene("crest-studio-band-gallery", "Band", gallery),
            studioScene("crest-studio-emblem-controls", "Emblem", ".crest-emblem"),
            studioScene("crest-studio-border-gallery", "Border", gallery),
            studioScene("crest-studio-finish-gallery", "Finish", gallery),

            new Scene("setup-spaces-two-looks", ColorScheme.light, async (page) => {
                await this.restartInterface(page, ["setup"]);
                await page.waitForSelector('[data-testid="setup-continue"]', 10_000);
                await page.waitUntilIdle();
                await page.clickSelector('[data-testid="setup-continue"]');
                await page.waitForSelector('.setup-header [data-testid="setup-step-spaces"]', 10_000);
                await page.waitUntilIdle();
                await page.clickSelector('.setup-header [data-testid="setup-step-spaces"]');
                await page.waitForCondition(`${setupPage} === "Spaces"`, 10_000, "Setup's Spaces");
                await page.waitUntilIdle();
                const before = await page.evaluate(setupRows);
                // A new Space opens its own page, where it takes another palette than the Space before it.
                await page.clickSelector('.setup-page [data-testid="setup-add-space"]');
                const palette = `document.querySelector('.setup-page [data-testid="space-palette-forest"]')`;
                await page.waitForCondition(`Boolean(${palette})`, 10_000, "the new Space's page");
                await page.waitUntilIdle();
                await page.clickElement(palette, 'Setup palette "forest"');
                await page.waitForCondition(
                    `(${palette})?.getAttribute("aria-pressed") === "true"`,
                    10_000,
                    'Setup palette "forest" applied',
                );
                await page.waitUntilIdle();
                await page.clickSelector('[data-testid="setup-done"]');
                await page.waitForCondition(
                    `${setupPage} === "Spaces" && ${setupRows} === ${before + 1}`,
                    10_000,
                    "Setup's Spaces listing the new Space",
                );
                await rest(page);
            }),

            new Scene("move-to-space-gradient-crest", ColorScheme.light, async (page) => {
                await this.restartInterface(page, []);
                await page.waitForSelector('button[aria-label="Space Actions"]', 10_000);
                await page.waitUntilIdle();
                await this.openFixtureTab(page, alpha.url, alpha.host);
                await page.waitUntilIdle();
                await openAppearance(page);
                const addSpaceButton = `document.querySelector('${liveSettings} button[aria-label="Add Space"]')`;
                await page.clickElement(addSpaceButton, "Add Space");
                await page.waitForCondition(
                    `document.querySelectorAll('.space-strip .space-segment').length === 2`,
                    10_000,
                    "second Space created",
                );
                await page.waitUntilIdle();
                await page.callSnapshot(saveGradientCrest);
                await page.waitUntilIdle();
                await page.clickElement(`document.querySelectorAll('.space-strip .space-segment')[0]`, "first Space");
                await page.waitForCondition(
                    `Boolean(${this.sidebarTabLocator(alpha.host)})`,
                    10_000,
                    "returned to the first Space",
                );
                await this.closeSettingsToTab(page, alpha.host);
                await page.waitUntilIdle();
                await this.rightClickSidebarTab(page, alpha.host);
                await page.waitForMenu(1);
                await page.clickMenuItem("Move to Space");
                await page.waitForMenu(2);
                await page.waitUntilIdle();
            }),

            new Scene("space-appearance-waiting", ColorScheme.light, async (page) => {
                await page.press(KeySpec.escape);
                await page.press(KeySpec.escape);
                await page.waitForCondition(`!document.querySelector('[role="menu"]')`, 5000, "menu closed");
                const address = new URL(await page.evaluate("location.href"));
                const next = new URL(address.origin);
                next.searchParams.set("bridge", address.searchParams.get("bridge") ?? "");
                next.searchParams.set("answerDelay", "150");
                await page.navigate(next.href);
                await page.waitForCondition(
                    `Boolean(document.querySelector(".browser-window, .boot-failure"))`,
                    30_000,
                    "interface boot with answers delayed",
                );
                const failure = await page.evaluate(`document.querySelector(".boot-failure")?.textContent ?? null`);
                if (failure) throw new Error(`Interface failed to boot: ${failure}`);
                await openAppearance(page);
                await this.selectSpaceSettingsTab(page, liveSettings, "Browsing");
                await page.waitUntilIdle();
                await hold(page);
                await page.clickElement(spaceTab("Appearance"), 'Space settings tab "Appearance"');
                await page.waitForCondition(`${delayed}.heldAnswers > 0`, 10_000, "an answer held mid-wait");
                await delay(150);
            }),

            new Scene("space-appearance-whole", ColorScheme.light, async (page) => {
                await release(page);
                await page.waitForCondition(
                    `(${spaceTab("Appearance")})?.getAttribute("aria-checked") === "true" && Boolean(document.querySelector('${stage}'))` +
                        ` && Boolean(document.querySelector('${liveSettings} [data-testid="space-starter-crests"] button[aria-pressed="true"]'))`,
                    10_000,
                    "the Appearance page shown whole",
                );
                await rest(page);
            }),
        ];
    }

    // #endregion

    // #region Actions - Crest Geometry Scenes

    /**
     * Pins every member of every crest and banner set at both Studio size (188 px on the Stage)
     * and sidebar size (in the sidebar header and switcher), in light and dark mode, plus
     * reduced transparency on the banner. Each crest wears high-contrast tinctures set through
     * the core's `SetSpaceBranding` intent so every member — including those Studio galleries do
     * not offer in their UI pickers — is validated and painted by the core.
     */
    crestGeometryScenes() {
        const liveSettings = '.space-content-page.live [data-testid="settings"]';
        const stage = `${liveSettings} [data-testid="space-forge-stage"]`;
        const shownSpaceName = `document.querySelector('.space-page:not([aria-hidden]) .space-name')?.textContent?.trim()`;
        const openAppearance = async (page) => {
            await page.waitForSelector('button[aria-label="Space Actions"]', 10_000);
            await page.waitUntilIdle();
            const spaceName = await page.evaluate(shownSpaceName);
            await page.focusWindow();
            await page.press(KeySpec.ctrlComma);
            await page.waitForSelector(liveSettings, 10_000);
            await this.selectLiveSettingsNav(page, liveSettings, spaceName);
            await this.selectSpaceSettingsTab(page, liveSettings, "Appearance");
            await page.waitForSelector(stage, 10_000);
            await page.waitUntilIdle();
        };
        const palette = [
            { red: 0.14, green: 0.22, blue: 0.44, alpha: 1 },
            { red: 0.88, green: 0.67, blue: 0.24, alpha: 1 },
            { red: 0.68, green: 0.2, blue: 0.28, alpha: 1 },
        ];
        const crestPalette = [
            { red: 0.16, green: 0.28, blue: 0.52, alpha: 1 },
            { red: 0.72, green: 0.22, blue: 0.28, alpha: 1 },
            { red: 0.92, green: 0.74, blue: 0.26, alpha: 1 },
            { red: 0.96, green: 0.94, blue: 0.88, alpha: 1 },
            { red: 0.18, green: 0.56, blue: 0.44, alpha: 1 },
            { red: 0.1, green: 0.12, blue: 0.18, alpha: 1 },
        ];
        const bannerGradients = {
            slots: [
                { colors: { colors: [{ red: 0.26, green: 0.42, blue: 0.68, alpha: 1 }] }, kind: { tag: 0 }, angle: 75 },
                { colors: { colors: [{ red: 0.96, green: 0.84, blue: 0.44, alpha: 1 }] }, kind: { tag: 0 }, angle: 45 },
                { colors: { colors: [{ red: 0.46, green: 0.12, blue: 0.22, alpha: 1 }] }, kind: { tag: 0 }, angle: 120 },
            ],
        };
        const combinations = [
            {
                slug: "none-laurel-solid",
                backplate: 0,
                division: 0,
                ordinary: 0,
                trim: 4,
                layout: 0,
                symbol: 0,
                charge: null,
                weight: 2,
                finish: 0,
                depth: 0,
                banner: 0,
            },
            {
                slug: "circle-perpale-pale-shield-paired-split",
                backplate: 1,
                division: 1,
                ordinary: 1,
                trim: 1,
                layout: 1,
                symbol: 48,
                charge: null,
                weight: 0,
                finish: 1,
                sheenAngle: 30,
                depth: 1,
                banner: 1,
                edgeWidth: 0.4,
            },
            {
                slug: "shield-perfess-fess-line-trio-bands",
                backplate: 2,
                division: 2,
                ordinary: 2,
                trim: 2,
                layout: 2,
                symbol: 0,
                charge: { kind: { tag: 1 }, symbol: null, text: "star.fill", style: null },
                weight: 1,
                finish: 2,
                depth: 2,
                banner: 2,
                showsOutline: true,
            },
            {
                slug: "french-perbend-bend-doubleline-quad-diagonal",
                backplate: 3,
                division: 3,
                ordinary: 3,
                trim: 3,
                layout: 3,
                symbol: 0,
                charge: { kind: { tag: 2 }, symbol: null, text: "🦁", style: null },
                weight: 2,
                finish: 0,
                depth: 3,
                banner: 3,
                edgeWidth: 0.3,
                showsOutline: true,
            },
            {
                slug: "diamond-perchevron-chevron-sunburst-ring-chevron",
                backplate: 4,
                division: 4,
                ordinary: 4,
                trim: 5,
                trimDetail: 10,
                trimWeight: 1.4,
                layout: 4,
                symbol: 0,
                charge: { kind: { tag: 3 }, symbol: null, text: "A", style: { tag: 0 } },
                weight: 2,
                finish: 1,
                sheenAngle: 135,
                depth: 1,
                banner: 4,
            },
            {
                slug: "seal-quarterly-cross-doublering-single-quartered",
                backplate: 5,
                sealTeeth: 16,
                division: 5,
                ordinary: 5,
                trim: 6,
                layout: 0,
                symbol: 0,
                charge: { kind: { tag: 3 }, symbol: null, text: "CR", style: { tag: 1 } },
                weight: 0,
                finish: 2,
                depth: 2,
                banner: 5,
                plateScale: 1.1,
            },
            {
                slug: "hexagon-persaltire-saltire-seal-paired-stripes",
                backplate: 6,
                division: 6,
                ordinary: 6,
                ordinaryWidth: 1.2,
                trim: 7,
                trimDetail: 14,
                layout: 1,
                symbol: 0,
                charge: { kind: { tag: 4 }, symbol: null, text: null, style: null },
                weight: 1,
                finish: 0,
                depth: 0,
                banner: 6,
            },
            {
                slug: "octagon-gyronny-chief-beaded-trio-checkered",
                backplate: 7,
                division: 7,
                divisionCount: 6,
                ordinary: 7,
                trim: 8,
                trimDetail: 12,
                trimWeight: 1.3,
                layout: 2,
                symbol: 2,
                charge: null,
                weight: 2,
                finish: 1,
                sheenAngle: 225,
                depth: 1,
                banner: 7,
            },
            {
                slug: "roundedsquare-barry-bordure-none-single-lozenges",
                backplate: 8,
                division: 8,
                divisionCount: 5,
                ordinary: 8,
                ordinaryWidth: 1.3,
                trim: 0,
                layout: 0,
                symbol: 3,
                charge: null,
                weight: 1,
                finish: 2,
                depth: 2,
                banner: 8,
            },
            {
                slug: "oval-paly-pall-line-paired-gradient",
                backplate: 9,
                division: 9,
                divisionCount: 5,
                ordinary: 9,
                trim: 2,
                layout: 1,
                symbol: 0,
                charge: { kind: { tag: 3 }, symbol: null, text: "AB", style: { tag: 0 } },
                weight: 1,
                finish: 0,
                depth: 3,
                banner: 0,
                themeMode: 1,
                gradientAngle: 45,
                chargeOffset: -0.08,
            },
            {
                slug: "banner-checky-pile-doubleline-trio-splitgrad",
                backplate: 10,
                division: 10,
                divisionCount: 4,
                ordinary: 10,
                trim: 3,
                layout: 2,
                symbol: 0,
                charge: { kind: { tag: 1 }, symbol: null, text: "crown.fill", style: null },
                weight: 2,
                finish: 1,
                sheenAngle: 315,
                depth: 1,
                banner: 1,
                gradients: true,
                chargeScale: 1.2,
            },
            {
                slug: "badge-perpale-canton-laurelbold-single-bandsgrad",
                backplate: 11,
                division: 1,
                ordinary: 11,
                trim: 4,
                trimWeight: 1.5,
                layout: 0,
                symbol: 20,
                charge: null,
                weight: 2,
                finish: 2,
                depth: 2,
                banner: 2,
                gradients: true,
                edgeWidth: 0.5,
            },
            {
                slug: "softshield-perchevron-roundel-none-single-diaggrad",
                backplate: 12,
                division: 4,
                ordinary: 12,
                trim: 0,
                layout: 0,
                symbol: 64,
                charge: null,
                weight: 2,
                finish: 0,
                depth: 3,
                banner: 3,
                gradients: true,
                chargeOffset: 0.08,
            },
            {
                slug: "softhexagon-quarterly-cross-beaded-quad-quartgrad",
                backplate: 13,
                division: 5,
                ordinary: 5,
                trim: 8,
                trimDetail: 8,
                layout: 3,
                symbol: 0,
                charge: { kind: { tag: 3 }, symbol: null, text: "X", style: { tag: 1 } },
                weight: 2,
                finish: 1,
                sheenAngle: 90,
                depth: 0,
                banner: 5,
                gradients: true,
                plateScale: 0.85,
            },
            {
                slug: "ribbon-plain-bordure-sunburst-ring-lozengegrad",
                backplate: 14,
                division: 0,
                ordinary: 8,
                trim: 5,
                trimDetail: 16,
                layout: 4,
                symbol: 67,
                charge: null,
                weight: 0,
                finish: 0,
                depth: 3,
                banner: 8,
                gradients: true,
                showsOutline: true,
            },
        ];
        const applyCombination = async (page, combo, extra = {}) => {
            const payload = JSON.stringify({
                palette,
                crestPalette,
                colorGradients: combo.gradients ? bannerGradients : null,
                bannerPattern: combo.banner,
                themeMode: combo.themeMode ?? 0,
                gradientAngle: combo.gradientAngle ?? 0,
                bannerStrength: extra.bannerStrength ?? 0.9,
                readabilityFade: extra.readabilityFade ?? 0.2,
                textureStrength: extra.textureStrength ?? 0,
                crest: {
                    backplate: { tag: combo.backplate },
                    fieldDivision: { tag: combo.division },
                    ordinary: { tag: combo.ordinary },
                    trim: { tag: combo.trim },
                    symbol: { tag: combo.symbol },
                    chargeLayout: { tag: combo.layout },
                    backplateColorIndex: 0,
                    secondaryFieldColorIndex: 1,
                    ordinaryColorIndex: 2,
                    trimColorIndex: 4,
                    symbolColorIndex: 3,
                    startingPresetId: null,
                    edgeColorIndex: 5,
                    palette: { colors: crestPalette },
                    charge: combo.charge,
                    plateScale: combo.plateScale ?? 1,
                    edgeWidth: combo.edgeWidth ?? 0,
                    divisionCount: combo.divisionCount ?? 4,
                    finish: { tag: combo.finish },
                    ordinaryWidth: combo.ordinaryWidth ?? 1,
                    trimWeight: combo.trimWeight ?? 1,
                    trimDetail: combo.trimDetail ?? 12,
                    chargeScale: combo.chargeScale ?? 1,
                    chargeOffset: combo.chargeOffset ?? 0,
                    chargeWeight: { tag: combo.weight },
                    sheenAngle: combo.sheenAngle ?? 45,
                    sealTeeth: combo.sealTeeth ?? 12,
                    showsOutline: combo.showsOutline ?? false,
                    depth: { tag: combo.depth },
                    paletteGradients: null,
                },
            });
            await page.callSnapshot(`async (session) => {
                const config = ${payload};
                const spaceId = session.spaceOrder()[0];
                const look = session.space(spaceId).settings.look;
                await session.send({
                    $kind: "SetSpaceBranding",
                    workspaceId: session.workspaceId,
                    spaceId,
                    branding: {
                        ...look,
                        colors: { colors: config.palette },
                        colorGradients: config.colorGradients,
                        bannerPattern: { tag: config.bannerPattern },
                        themeMode: { tag: config.themeMode },
                        gradientAngle: config.gradientAngle,
                        bannerStrength: config.bannerStrength,
                        readabilityFade: config.readabilityFade,
                        textureStrength: config.textureStrength,
                        iconStyle: { tag: 1 },
                        crest: config.crest,
                        hasCustomAppearance: true,
                    },
                });
                return true;
            }`);
            await page.waitUntilIdle();
            await page.evaluate(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
        };

        const scenes = [];
        combinations.forEach((combo, index) => {
            scenes.push(
                new Scene(`crest-geometry-light-${combo.slug}`, ColorScheme.light, async (page) => {
                    if (index === 0) {
                        await this.restartInterface(page, []);
                        await openAppearance(page);
                    }
                    await applyCombination(page, combo);
                }),
            );
        });
        combinations.forEach((combo, index) => {
            scenes.push(
                new Scene(`crest-geometry-dark-${combo.slug}`, ColorScheme.dark, async (page) => {
                    if (index === 0) {
                        await page.waitForCondition(
                            `document.documentElement.dataset.appearance === "dark"`,
                            5000,
                            "dark colour scheme",
                        );
                    }
                    await applyCombination(page, combo);
                }),
            );
        });
        scenes.push(
            new Scene("crest-geometry-banner-reduced-transparency", ColorScheme.light, async (page) => {
                await page.client.send("Emulation.setEmulatedMedia", {
                    features: [
                        { name: "prefers-reduced-motion", value: "reduce" },
                        { name: "prefers-color-scheme", value: ColorScheme.light.value },
                        { name: "prefers-reduced-transparency", value: "reduce" },
                    ],
                });
                await applyCombination(page, combinations[4], {
                    bannerStrength: 0.6,
                    readabilityFade: 0.2,
                    textureStrength: 0.4,
                });
            }),
        );
        return scenes;
    }

    /**
     * Scenes pinning the sidebar's scroll affordances, resize handle, inline and
     * pinned-tab renames, page-card loading/failed/unloaded states, split-deck and
     * split-name editing, download flight mid-arc, and window/chrome buttons.
     */
    cardsSidebarMotionScenes() {
        const spaceId = "c2000000-0000-4000-8000-000000000001";
        const tabId = (index) => `c2000000-0000-4000-8000-${String(100 + index).padStart(12, "0")}`;
        const folderId = "c2000000-0000-4000-8000-000000000901";
        const pinnedPlacement = { tag: 0 };
        const savedPlacement = { tag: 1 };
        const currentPlacement = { tag: 2 };
        const send = (page, intents) =>
            page.callSnapshot(`async (snapshot) => {
                const { workspaceId, windowId } = snapshot;
                for (const intent of ${JSON.stringify(intents)}) {
                    await snapshot.send({workspaceId, windowId, spaceId: ${JSON.stringify(spaceId)}, ...intent});
                }
                return true;
            }`);
        const openTab = (id, host, options = {}) => ({
            $kind: "OpenTab",
            tabId: id,
            content: { address: `https://${host}.crest.test/`, view: null, title: host },
            placement: currentPlacement,
            afterTabId: null,
            shows: false,
            placesAsNewTab: false,
            savesInSavedFolder: false,
            ...options,
        });
        const settled = async (page, expression, label) => {
            await page.waitForCondition(expression, 10_000, label);
            await page.waitUntilIdle();
        };
        const switchScheme = async (page, scheme) => {
            await page.setColorScheme(scheme);
            await settled(
                page,
                `document.documentElement.dataset.appearance === ${JSON.stringify(scheme.value)}`,
                `${scheme.value} colour scheme`,
            );
        };
        const freshSpace = async (page, intents = [], flags = []) => {
            await this.restartInterface(page, flags);
            await send(page, [{ $kind: "CreateSpace", spaceId }, ...intents]);
            await settled(
                page,
                `Boolean(document.querySelector('[data-space-content="${spaceId}"].live')) &&
                    !document.querySelector('.space-page[aria-hidden], .space-content-page[aria-hidden]')`,
                "c2 fixture Space shown",
            );
        };
        const bootWithShell = async (page) => {
            await this.restartInterface(page, ["setup", "windowSnapshotShell"]);
            await page.waitForSelector('.setup-landing [data-testid="setup-continue"]', 10_000);
            await page.clickSelector('.setup-landing [data-testid="setup-step-home"]');
            await page.waitForSelector('[data-testid="setup-start-browsing"]', 10_000);
            await page.waitUntilIdle();
            await page.clickSelector('[data-testid="setup-start-browsing"]');
            await settled(
                page,
                `!document.querySelector(".setup-window") &&
                    Boolean(document.querySelector(".window-controls")) &&
                    Boolean(document.querySelector('[data-testid="getting-started"]'))`,
                "browser window with shell controls",
            );
            await page.evaluate(`(async () => {
                const session = globalThis.crestSessionSnapshotFixture;
                const win = session.window();
                const shownSpaceId = win.shownSpaceId;
                await session.send({
                    $kind: "OpenTab",
                    workspaceId: session.workspaceId,
                    windowId: session.windowId,
                    spaceId: shownSpaceId,
                    tabId: ${JSON.stringify(tabId(1))},
                    content: { address: "https://alpha.crest.test/", view: null, title: "alpha" },
                    placement: { tag: 2 },
                    afterTabId: null,
                    shows: true,
                    placesAsNewTab: false,
                    savesInSavedFolder: false,
                });
                return true;
            })()`);
            await settled(
                page,
                `Boolean(document.querySelector('.space-page:not([aria-hidden]) .tab-row[data-row="${tabId(1)}"].selected')) &&
                    Boolean(document.querySelector(".window-controls")) &&
                    Boolean(document.querySelector(".address-security"))`,
                "shell fixture tab live",
            );
        };
        let dragPoint = null;

        return [
            new Scene("c2-scroll-affordance-top-light", ColorScheme.light, async (page) => {
                const tabs = Array.from({ length: 24 }, (_, index) =>
                    openTab(tabId(index + 1), `alpha`, {
                        content: {
                            address: `https://alpha.crest.test/#item-${index + 1}`,
                            view: null,
                            title: `Scroll Tab ${String(index + 1).padStart(2, "0")}`,
                        },
                        shows: index === 0,
                    }),
                );
                await freshSpace(page, tabs);
                await settled(
                    page,
                    `Boolean(document.querySelector('.space-page:not([aria-hidden]) .sidebar-more-tabs.shows'))`,
                    "Show more tabs bubble visible at top",
                );
            }),

            new Scene("c2-scroll-affordance-middle-light", ColorScheme.light, async (page) => {
                await page.evaluate(`(() => {
                    window.__c2OrigSetTimeout = window.setTimeout;
                    window.setTimeout = function (fn, ms, ...rest) {
                        if (ms === 600) return 0;
                        return window.__c2OrigSetTimeout.call(window, fn, ms, ...rest);
                    };
                    const list = document.querySelector('.space-page:not([aria-hidden]) .tab-list');
                    list.scrollTop = Math.round((list.scrollHeight - list.clientHeight) / 2);
                    list.dispatchEvent(new Event("scroll"));
                })()`);
                await settled(
                    page,
                    `Boolean(document.querySelector('.space-page:not([aria-hidden]) .sidebar-scroll-indicator.shows')) &&
                        !document.querySelector('.space-page:not([aria-hidden]) .sidebar-more-tabs.shows')`,
                    "scroll indicator visible mid-list",
                );
            }),

            new Scene("c2-scroll-affordance-end-light", ColorScheme.light, async (page) => {
                await page.evaluate(`(() => {
                    if (window.__c2OrigSetTimeout) {
                        window.setTimeout = window.__c2OrigSetTimeout;
                        delete window.__c2OrigSetTimeout;
                    }
                    const list = document.querySelector('.space-page:not([aria-hidden]) .tab-list');
                    list.scrollTop = list.scrollHeight - list.clientHeight;
                    list.dispatchEvent(new Event("scroll"));
                })()`);
                await delay(750);
                await settled(
                    page,
                    `!document.querySelector('.space-page:not([aria-hidden]) .sidebar-scroll-indicator.shows') &&
                        !document.querySelector('.space-page:not([aria-hidden]) .sidebar-more-tabs.shows')`,
                    "scroll affordances hidden at end",
                );
            }),

            new Scene("c2-scroll-affordance-top-dark", ColorScheme.dark, async (page) => {
                await switchScheme(page, ColorScheme.dark);
                await page.evaluate(`(() => {
                    const list = document.querySelector('.space-page:not([aria-hidden]) .tab-list');
                    list.scrollTop = 0;
                    list.dispatchEvent(new Event("scroll"));
                })()`);
                await delay(750);
                await settled(
                    page,
                    `Boolean(document.querySelector('.space-page:not([aria-hidden]) .sidebar-more-tabs.shows'))`,
                    "Show more tabs bubble visible in dark mode",
                );
            }),

            new Scene("c2-resize-handle-hover-light", ColorScheme.light, async (page) => {
                await switchScheme(page, ColorScheme.light);
                await page.pointAt(`document.querySelector(".sidebar-resize-handle")`, "sidebar resize handle");
                await page.waitUntilIdle();
            }),

            new Scene("c2-resize-handle-drag-light", ColorScheme.light, async (page) => {
                dragPoint = await page.centerOf(
                    `document.querySelector(".sidebar-resize-handle")`,
                    "sidebar resize handle",
                );
                await page.client.send("Input.dispatchMouseEvent", {
                    type: "mousePressed",
                    x: dragPoint.x,
                    y: dragPoint.y,
                    button: "left",
                    buttons: 1,
                    clickCount: 1,
                });
                await page.client.send("Input.dispatchMouseEvent", {
                    type: "mouseMoved",
                    x: dragPoint.x + 60,
                    y: dragPoint.y,
                    button: "left",
                    buttons: 1,
                });
                await settled(
                    page,
                    `Boolean(document.querySelector(".sidebar-resize-handle.active")) && Boolean(document.querySelector(".page-cover"))`,
                    "sidebar resize active mid-drag",
                );
            }),

            new Scene("c2-resize-handle-drag-dark", ColorScheme.dark, async (page) => {
                await switchScheme(page, ColorScheme.dark);
                await page.waitUntilIdle();
            }),

            new Scene("c2-rename-tab-light", ColorScheme.light, async (page) => {
                if (dragPoint) {
                    await page.client.send("Input.dispatchMouseEvent", {
                        type: "mouseReleased",
                        x: dragPoint.x + 60,
                        y: dragPoint.y,
                        button: "left",
                        buttons: 0,
                        clickCount: 1,
                    });
                    dragPoint = null;
                }
                await freshSpace(page, [
                    openTab(tabId(1), "alpha", { placement: pinnedPlacement }),
                    openTab(tabId(2), "beta", { placement: savedPlacement }),
                    openTab(tabId(3), "gamma", { shows: true }),
                    {
                        $kind: "CreateFolder",
                        folderId,
                        title: "Research",
                        tabIds: [tabId(2)],
                        parentId: null,
                        placement: savedPlacement,
                        color: null,
                        symbol: null,
                        leavesSplits: false,
                        isGroup: false,
                    },
                ]);
                await page.rightClickElement(
                    `document.querySelector('.space-page:not([aria-hidden]) .tab-row[data-row="${tabId(3)}"]')`,
                    "gamma tab row",
                );
                await page.waitForMenu(1, 10_000);
                await page.clickMenuItem("Rename Tab…");
                await settled(
                    page,
                    `Boolean(document.querySelector('.space-page:not([aria-hidden]) .tab-row .rename-field'))`,
                    "tab rename field open",
                );
            }),

            new Scene("c2-rename-folder-light", ColorScheme.light, async (page) => {
                await page.evaluate(`document.querySelector('.space-page:not([aria-hidden]) .rename-field')?.blur()`);
                await settled(
                    page,
                    `!document.querySelector('.space-page:not([aria-hidden]) .rename-field')`,
                    "tab rename closed",
                );
                await page.rightClickElement(
                    `document.querySelector('.space-page:not([aria-hidden]) .folder-row[data-folder="${folderId}"]')`,
                    "Research folder row",
                );
                await page.waitForMenu(1, 10_000);
                await page.clickMenuItem("Rename Folder");
                await settled(
                    page,
                    `Boolean(document.querySelector('.space-page:not([aria-hidden]) .folder-row .rename-field'))`,
                    "folder rename field open",
                );
            }),

            new Scene("c2-rename-pinned-tab-light", ColorScheme.light, async (page) => {
                await page.evaluate(`document.querySelector('.space-page:not([aria-hidden]) .rename-field')?.blur()`);
                await settled(
                    page,
                    `!document.querySelector('.space-page:not([aria-hidden]) .rename-field')`,
                    "folder rename closed",
                );
                await page.rightClickElement(
                    `document.querySelector('.space-page:not([aria-hidden]) .pinned-tile[data-row="${tabId(1)}"]')`,
                    "pinned tab tile",
                );
                await page.waitForMenu(1, 10_000);
                await page.clickMenuItem("Rename Tab…");
                await settled(
                    page,
                    `Boolean(document.querySelector(".sheet-backdrop .sheet-field"))`,
                    "pinned tab rename dialog open",
                );
            }),

            new Scene("c2-rename-pinned-tab-dark", ColorScheme.dark, async (page) => {
                await switchScheme(page, ColorScheme.dark);
                await page.waitUntilIdle();
            }),

            new Scene("c2-page-card-loading-light", ColorScheme.light, async (page) => {
                await freshSpace(page, [
                    openTab(tabId(1), "alpha", { shows: true }),
                    openTab(tabId(2), "beta", { placement: savedPlacement }),
                ], ["enginePageSnapshotFixture"]);
                await settled(
                    page,
                    `Boolean(document.querySelector('.space-content-page.live .page-frame:not([data-hidden])'))`,
                    "alpha page frame loaded",
                );
                await page.evaluate(`globalThis.crestEnginePageSnapshotFixture.loading(
                    ${JSON.stringify(tabId(1))}, "https://alpha.crest.test/next")`);
                await settled(
                    page,
                    `Boolean(document.querySelector(".address-field.loading"))`,
                    "page card loading state",
                );
            }),

            new Scene("c2-page-card-failed-light", ColorScheme.light, async (page) => {
                await page.evaluate(`globalThis.crestEnginePageSnapshotFixture.timedOut(
                    ${JSON.stringify(tabId(1))}, "https://alpha.crest.test/next")`);
                await page.waitUntilIdle();
            }),

            new PaletteScene("c2-page-card-unloaded-light", ColorScheme.light, async (page) => {
                await freshSpace(page, [openTab(tabId(2), "beta", { placement: savedPlacement })]);
                await settled(
                    page,
                    `Boolean(document.querySelector(".page-card.clear")) &&
                        Boolean(document.querySelector('.space-page:not([aria-hidden]) .tab-row.unloaded'))`,
                    "unloaded tab and clear page card",
                );
                // Include the neighbour the pager prepares after it has rested.
                await page.waitForSelector('.space-content-page[aria-hidden="true"][inert]');
            }),

            new Scene("c2-page-card-unloaded-dark", ColorScheme.dark, async (page) => {
                await switchScheme(page, ColorScheme.dark);
                await page.waitUntilIdle();
            }),

            new Scene("c2-split-deck-light", ColorScheme.light, async (page) => {
                await freshSpace(page, [
                    openTab(tabId(1), "alpha", { shows: true }),
                    openTab(tabId(2), "beta"),
                    openTab(tabId(3), "gamma"),
                    { $kind: "JoinSplit", tabId: tabId(2), targetTabId: tabId(1), index: null },
                    { $kind: "JoinSplit", tabId: tabId(3), targetTabId: tabId(1), index: null },
                ]);
                await settled(
                    page,
                    `document.querySelectorAll('.space-page:not([aria-hidden]) .split-deck > *').length === 3 &&
                        document.querySelectorAll('.space-content-page.live .page-column').length === 3`,
                    "three-card split deck",
                );
            }),

            new Scene("c2-split-deck-dark", ColorScheme.dark, async (page) => {
                await switchScheme(page, ColorScheme.dark);
                await page.waitUntilIdle();
            }),

            new Scene("c2-split-header-rename-light", ColorScheme.light, async (page) => {
                await switchScheme(page, ColorScheme.light);
                const point = await page.centerOf(
                    `document.querySelector('.space-page:not([aria-hidden]) .split-header .split-header-title')`,
                    "split header title",
                );
                await page.client.send("Input.dispatchMouseEvent", {
                    type: "mouseMoved",
                    x: point.x,
                    y: point.y,
                    button: "none",
                    buttons: 0,
                });
                for (const clickCount of [1, 2]) {
                    await page.client.send("Input.dispatchMouseEvent", {
                        type: "mousePressed",
                        x: point.x,
                        y: point.y,
                        button: "left",
                        buttons: 1,
                        clickCount,
                    });
                    await page.client.send("Input.dispatchMouseEvent", {
                        type: "mouseReleased",
                        x: point.x,
                        y: point.y,
                        button: "left",
                        buttons: 0,
                        clickCount,
                    });
                }
                await settled(
                    page,
                    `Boolean(document.querySelector('.space-page:not([aria-hidden]) .split-header .rename-field'))`,
                    "split header rename field open",
                );
            }),

            new Scene("c2-download-flight-light", ColorScheme.light, async (page) => {
                await bootWithShell(page);
                await page.client.send("Emulation.setEmulatedMedia", {
                    features: [
                        { name: "prefers-reduced-motion", value: "no-preference" },
                        { name: "prefers-color-scheme", value: ColorScheme.light.value },
                    ],
                });
                await page.client.send("Page.bringToFront");
                await page.focusWindow();
                await page.waitForCondition(
                    `document.hasFocus() && !matchMedia("(prefers-reduced-motion: reduce)").matches`,
                    5000,
                    "window focused and motion enabled",
                );
                await page.evaluate(`(() => {
                    window.__c2OrigPerfNow = performance.now.bind(performance);
                    window.__c2FrozenNow = window.__c2OrigPerfNow();
                    performance.now = () => window.__c2FrozenNow;
                })()`);
                await page.evaluate(`(async () => {
                    const session = globalThis.crestSessionSnapshotFixture;
                    const win = session.window();
                    const space = session.space(win.shownSpaceId);
                    await session.send({
                        $kind: "BeginDownload",
                        downloadId: "c2000000-0000-4000-8000-000000000701",
                        profileId: space.profileId,
                        filename: "report.pdf",
                        createdAt: new Date(),
                        isAcknowledged: false,
                    });
                    return true;
                })()`);
                await page.waitForSelector(".flying-file", 5000);
                // Complete the 140 ms appearance tween, let the flying tween start on the next microtask/frame,
                // then freeze at 100 ms delay + 390 ms (50% progress along the arc).
                await page.evaluate(`(async () => {
                    const raf = () => new Promise((resolve) => requestAnimationFrame(resolve));
                    await raf();
                    window.__c2FrozenNow += 150;
                    await raf();
                    await raf();
                    window.__c2FrozenNow += 490;
                    await raf();
                    await raf();
                })()`);
                await page.waitUntilIdle();
            }),

            new Scene("c2-download-flight-dark", ColorScheme.dark, async (page) => {
                await page.client.send("Emulation.setEmulatedMedia", {
                    features: [
                        { name: "prefers-reduced-motion", value: "no-preference" },
                        { name: "prefers-color-scheme", value: ColorScheme.dark.value },
                    ],
                });
                await settled(
                    page,
                    `document.documentElement.dataset.appearance === "dark" && Boolean(document.querySelector(".flying-file"))`,
                    "download flight dark mode",
                );
            }),

            ...[
                ["maximized", { maximized: true, fullscreen: false }, true],
                ["fullscreen", { maximized: false, fullscreen: true }, true],
                ["restored", { maximized: false, fullscreen: false }, false],
            ].map(([name, frame, cornerless]) =>
                new Scene(`window-frame-${name}`, ColorScheme.light, async (page) => {
                    await page.evaluate(`globalThis.crestWindowSnapshotShell.setFrame(${JSON.stringify(frame)})`);
                    await page.waitForCondition(
                        `document.querySelector(".browser-window").classList.contains("cornerless") === ${cornerless}`,
                        5000, `${name} window frame`,
                    );
                }),
            ),

            new Scene("window-close-request", ColorScheme.light, async (page) => {
                const command = await page.evaluate(`(() => {
                    document.querySelector(".window-control.close").click();
                    return globalThis.crestWindowSnapshotShell.windowAction;
                })()`);
                if (command !== "requestClose") throw Error("The close button did not reach the shell.");
            }),

            new Scene("c2-window-controls-hover-light", ColorScheme.light, async (page) => {
                await page.evaluate(`(() => {
                    if (window.__c2OrigPerfNow) {
                        performance.now = window.__c2OrigPerfNow;
                        delete window.__c2OrigPerfNow;
                        delete window.__c2FrozenNow;
                    }
                })()`);
                await switchScheme(page, ColorScheme.light);
                await settled(page, `!document.querySelector(".flying-file")`, "download flight landed");
                await page.pointAt(`document.querySelector(".window-control.close")`, "window close button");
                await page.waitUntilIdle();
            }),

            new Scene("c2-window-controls-pressed-light", ColorScheme.light, async (page) => {
                dragPoint = await page.centerOf(`document.querySelector(".window-control")`, "window minimize button");
                await page.client.send("Input.dispatchMouseEvent", {
                    type: "mouseMoved",
                    x: dragPoint.x,
                    y: dragPoint.y,
                    button: "none",
                    buttons: 0,
                });
                await page.client.send("Input.dispatchMouseEvent", {
                    type: "mousePressed",
                    x: dragPoint.x,
                    y: dragPoint.y,
                    button: "left",
                    buttons: 1,
                    clickCount: 1,
                });
                await page.waitUntilIdle();
            }),

            new Scene("c2-window-controls-hover-dark", ColorScheme.dark, async (page) => {
                if (dragPoint) {
                    await page.client.send("Input.dispatchMouseEvent", {
                        type: "mouseReleased",
                        x: dragPoint.x,
                        y: dragPoint.y,
                        button: "left",
                        buttons: 0,
                        clickCount: 1,
                    });
                    dragPoint = null;
                }
                await switchScheme(page, ColorScheme.dark);
                await page.pointAt(`document.querySelector(".window-control.close")`, "window close button dark");
                await page.waitUntilIdle();
            }),

            new Scene("c2-chrome-button-hover-light", ColorScheme.light, async (page) => {
                await switchScheme(page, ColorScheme.light);
                await page.pointAt(`document.querySelector('button[aria-label="Space Actions"]')`, "Space Actions button");
                await page.waitUntilIdle();
            }),

            new Scene("c2-chrome-button-pressed-light", ColorScheme.light, async (page) => {
                dragPoint = await page.centerOf(
                    `document.querySelector('button[aria-label="Space Actions"]')`,
                    "Space Actions button",
                );
                await page.client.send("Input.dispatchMouseEvent", {
                    type: "mousePressed",
                    x: dragPoint.x,
                    y: dragPoint.y,
                    button: "left",
                    buttons: 1,
                    clickCount: 1,
                });
                await page.waitUntilIdle();
            }),

            new Scene("c2-chrome-button-pressed-dark", ColorScheme.dark, async (page) => {
                await switchScheme(page, ColorScheme.dark);
                await page.waitUntilIdle();
            }),
        ];
    }

    // #endregion

    // #region Actions - Space Privacy Scenes

    /** Exercises both directions of the Windows owner prompt against the real core. */
    spaceVerificationScenes() {
        const shell = "globalThis.crestShellSnapshotFixture";
        const settings = '.space-content-page.live [data-testid="settings"]';
        const lockRow = `${settings} [data-testid="private-space-toggle"]`;
        const lockSwitch = `${lockRow} [role="switch"]`;
        const locked = ".space-content-page.live .space-access";
        const unlock = `${locked} [data-testid="unlock-private-space"]`;
        const setupText = "Sign-in options.";
        const active = `(snapshot) => snapshot.spaceOrder()[0]`;
        const checked = `document.querySelector('${lockSwitch}')?.getAttribute("aria-checked")`;
        const enabled = (selector) => `Boolean(document.querySelector('${selector}:enabled'))`;
        const answer = (page, result) => page.evaluate(`${shell}.answerVerification(${JSON.stringify(result)})`);
        const checkProtected = async (page, id, expected) => {
            const actual = await page.callSnapshot(`(snapshot) =>
                snapshot.space(${JSON.stringify(id)}).settings.requiresAuthentication`);
            if (actual !== expected) throw new Error("The Space’s protection changed without verification.");
        };
        const start = async (page, withShell = true) => {
            await this.restartInterface(page, withShell ? ["shellSnapshotFixture"] : []);
            await page.waitUntilIdle();
            return page.callSnapshot(active);
        };
        const openPrivacy = async (page) => {
            await page.focusWindow();
            await page.press(KeySpec.ctrlComma);
            await page.waitForSelector(settings);
            await this.selectSettingsNav(page, "Practice");
            const tab = `[...document.querySelectorAll('${settings} [role="radio"]')]
                .find((button) => button.textContent.trim() === "Privacy")`;
            await page.clickElement(tab, "Space Privacy");
            await page.waitForSelector(lockSwitch);
            await page.waitUntilIdle();
        };
        const setupLock = async (page, withShell) => {
            const id = await start(page, withShell);
            await page.callSnapshot(`(snapshot) => snapshot.send({
                $kind: "SetSpaceAccess", workspaceId: snapshot.workspaceId, spaceId: ${JSON.stringify(id)}, policy: 1,
            })`);
            await page.waitForCondition(enabled(unlock), 5000, "locked Space offered Unlock");
            return id;
        };
        const waitForPrompt = async (page, trigger, cancel) => {
            await page.evaluate(`${shell}.holdVerification()`);
            await page.clickSelector(trigger);
            await page.waitForCondition(`${shell}.isVerificationHeld && ${enabled(cancel)}`, 5000, "Cancel is offered while waiting");
        };
        const settingsCancel = `${lockRow} button.settings-button`;
        const unlockCancel = `${locked} [data-testid="cancel-space-verification"]`;
        const cancel = async (page, byKey, button) => {
            if (byKey) await page.press(KeySpec.escape);
            else await page.clickSelector(button);
        };

        return [
            new IsolatedScene("settings-space-lock-no-shell", ColorScheme.light, async (page) => {
                const id = await start(page, false);
                await openPrivacy(page);
                await page.waitForSelector(`${lockSwitch}:disabled`);
                await page.waitForCondition(`document.querySelector('${lockRow}').textContent.includes("${setupText}")`);
                await checkProtected(page, id, false);
            }),
            new IsolatedScene("locked-space-no-shell", ColorScheme.light, async (page) => {
                await setupLock(page, false);
                await page.waitForCondition(`document.querySelector('${locked} .space-access-failure').textContent.includes("${setupText}")`);
            }),
            ...["verified", "canceled", "unavailable"].flatMap((result) => [
                new IsolatedScene(`settings-space-lock-${result}`, ColorScheme.light, async (page) => {
                    const id = await start(page);
                    await openPrivacy(page);
                    await waitForPrompt(page, lockSwitch, settingsCancel);
                    await checkProtected(page, id, false);
                    await answer(page, result);
                    if (result === "verified") {
                        await page.waitForSelector(locked);
                    } else {
                        const message = result === "unavailable"
                            ? "Authentication didn’t complete. Try again."
                            : "Authentication failed. Try again.";
                        await page.waitForCondition(`document.querySelector(".notices")?.textContent.includes(${JSON.stringify(message)})`);
                        await page.waitForSelector(`${lockSwitch}:${result === "unavailable" ? "disabled" : "enabled"}`);
                        if (await page.evaluate(checked) !== "false") throw new Error("The lock switch turned on.");
                    }
                    await checkProtected(page, id, result === "verified");
                }),
                new IsolatedScene(`locked-space-unlock-${result}`, ColorScheme.light, async (page) => {
                    const id = await setupLock(page);
                    await waitForPrompt(page, unlock, unlockCancel);
                    await answer(page, result);
                    if (result === "verified") {
                        await page.waitForCondition(`!document.querySelector('${locked}')`, 5000, "Space unlocked");
                    } else {
                        const message = result === "unavailable" ? setupText : "Authentication failed. Try again.";
                        await page.waitForCondition(`${enabled(unlock)} &&
                            document.querySelector('${locked} .space-access-failure').textContent.includes(${JSON.stringify(message)})`);
                    }
                    await checkProtected(page, id, true);
                }),
            ]),
            ...[false, true].flatMap((byKey) => [
                new IsolatedScene(`settings-space-lock-${byKey ? "escape" : "cancel"}`, ColorScheme.light, async (page) => {
                    const id = await start(page);
                    await openPrivacy(page);
                    await waitForPrompt(page, lockSwitch, settingsCancel);
                    await cancel(page, byKey, settingsCancel);
                    await page.waitForCondition(`${enabled(lockSwitch)} && ${checked} === "false"`);
                    await answer(page, "verified");
                    await page.waitUntilIdle();
                    await checkProtected(page, id, false);
                }),
                new IsolatedScene(`locked-space-unlock-${byKey ? "escape" : "cancel"}`, ColorScheme.light, async (page) => {
                    await setupLock(page);
                    await waitForPrompt(page, unlock, unlockCancel);
                    await cancel(page, byKey, unlockCancel);
                    await page.waitForCondition(enabled(unlock), 5000, "Unlock returned before the shell replied");
                    await answer(page, "verified");
                    await page.waitUntilIdle();
                    if (!(await page.evaluate(enabled(unlock)))) throw new Error("A late answer opened the locked Space.");
                }),
            ]),
        ];
    }

    /**
     * A Space's Browsing and Privacy tabs and the Privacy page, on a fresh interface whose workspace
     * holds a second Space beside the Practice Space: the Privacy page in light and dark and with the
     * other Space's privacy shown; each Browsing row in some scene, its menus opened and changed, and
     * Archive Now; Separate Pinned Tabs in a group of two; the Privacy tab scrolled through, a
     * retention choice shortened (asked, cancelled, then confirmed) and lengthened with no question; a
     * site permission the core saves and its reset; Clear browsing data asked and cancelled; and
     * moving between the two Spaces' pages and between tabs. The development engine keeps three sites'
     * data for these scenes (`websiteDataSnapshotFixture`), so Website data lists them, finds one,
     * removes one, fails to remove one and removes them all after asking, and Clear browsing data
     * changes its range and categories and clears while the engine holds its report, then clears and
     * fails to. Each scene puts back what it changed, but for the website data it removed and the
     * second Space's lock, which the development bridge cannot open again, so it comes after them;
     * last, a private window's Space shows its Browsing, Privacy and Appearance tabs whole.
     */
    spacePrivacySettingsScenes() {
        const live = '.space-content-page.live [data-testid="settings"]';
        const scroller = `document.querySelector(${JSON.stringify(`${live} .settings-scroll`)})`;
        const row = (title) =>
            `[...document.querySelectorAll(${JSON.stringify(`${live} .settings-row`)})].find((candidate) => candidate.querySelector(".settings-row-title")?.textContent?.trim() === ${JSON.stringify(title)})`;
        const navRow = (title) =>
            `[...document.querySelectorAll(${JSON.stringify(`${live} aside[aria-label="Settings"] nav button`)})].find((candidate) => candidate.querySelector(".settings-nav-title")?.textContent?.trim() === ${JSON.stringify(title)})`;
        const spaceTab = (label) =>
            `[...document.querySelectorAll(${JSON.stringify(`${live} [role="radiogroup"][aria-label="Space settings"] [role="radio"]`)})].find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(label)})`;
        const button = (title) =>
            `[...document.querySelectorAll(${JSON.stringify(`${live} button`)})].find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(title)})`;
        const switchOf = (title) => `(${row(title)})?.querySelector('button[role="switch"]')`;
        // What a row's menu shows as chosen, whether the core's menu or a hand-drawn select draws it.
        const chosen = (title) =>
            `(() => { const found = ${row(title)}; return found?.querySelector(".settings-select-title")?.textContent?.trim() ?? found?.querySelector("select")?.selectedOptions[0]?.textContent?.trim() ?? null; })()`;
        const menuShown = `Boolean(document.querySelector('.context-menu-layer [role="menu"]'))`;
        const sheet = `document.querySelector('.sheet-backdrop [role="alertdialog"]')`;
        const sheetShown = `(Boolean(${sheet}) && getComputedStyle(document.querySelector('.sheet-backdrop')).opacity === "1")`;
        const sheetGone = `!document.querySelector('.sheet-backdrop')`;
        const spaceMenuButton = `document.querySelector(${JSON.stringify(`${live} [data-testid="space-settings-menu"]`)})`;
        const crests = `document.querySelectorAll(${JSON.stringify(`${live} [data-testid^="space-group-crest-"]`)}).length`;
        // The Spaces of the window's workspace, in order, as the core holds them.
        const readSpaces = `(snapshot) => snapshot.spaceOrder()
            .map((spaceId) => snapshot.space(spaceId))
            .map((space) => ({ id: space.id, name: space.settings.name, profileId: space.profileId }))`;
        const spaces = { practice: null, second: null };
        const fixture = "window.crestWebsiteDataSnapshotFixture";
        const search = `document.querySelector(${JSON.stringify(`${live} input[placeholder="Search Websites"]`)})`;
        const siteRow = (site) =>
            `[...document.querySelectorAll(${JSON.stringify(`${live} .settings-row`)})].find((candidate) => candidate.querySelector(".settings-row-title")?.textContent?.trim() === ${JSON.stringify(site)})`;
        const removeButton = (site) =>
            `[...((${siteRow(site)})?.querySelectorAll("button") ?? [])].find((candidate) => candidate.textContent?.trim() === "Remove")`;
        const statusShows = (words) =>
            `[...document.querySelectorAll(${JSON.stringify(`${live} .settings-actions-status`)})].some((status) => status.textContent?.includes(${JSON.stringify(words)}) && getComputedStyle(status).opacity === "1")`;
        const clearSearch = `(() => { const input = ${search}; if (!input) return true; input.value = ""; input.dispatchEvent(new Event("input", { bubbles: true })); input.blur(); return true; })()`;
        // Waits until the page is idle and the overlay scroll bar a scroll showed has faded.
        const rest = async (page) => {
            await page.waitUntilIdle();
            await delay(1500);
        };
        const scene = (name, scheme, act) =>
            new Scene(name, scheme, async (page) => {
                await act(page);
                await rest(page);
            });

        const privacy = {
            async showNav(page, title) {
                await page.clickElement(navRow(title), `settings nav "${title}"`);
                await page.waitForCondition(
                    `(${navRow(title)})?.getAttribute("aria-current") === "true"`,
                    10_000,
                    `settings page "${title}" selected`,
                );
                await page.waitUntilIdle();
            },
            async showTab(page, label, shown) {
                await page.clickElement(spaceTab(label), `Space settings tab "${label}"`);
                await page.waitForCondition(
                    `(${spaceTab(label)})?.getAttribute("aria-checked") === "true" && Boolean(${row(shown)})`,
                    10_000,
                    `Space settings tab "${label}" shown`,
                );
                await privacy.scrollTo(page, 0);
            },
            async scrollTo(page, pages) {
                await page.evaluate(`(() => {
                    const scroll = ${scroller};
                    if (scroll) scroll.scrollTop = Math.round(scroll.clientHeight * 0.85 * ${pages});
                    return true;
                })()`);
                await page.waitUntilIdle();
            },
            async scrollToEnd(page) {
                await page.evaluate(`(() => {
                    const scroll = ${scroller};
                    if (scroll) scroll.scrollTop = scroll.scrollHeight;
                    return true;
                })()`);
                await page.waitUntilIdle();
            },
            async scheme(page, scheme) {
                await page.setColorScheme(scheme);
                await page.waitForCondition(
                    `document.documentElement.dataset.appearance === ${JSON.stringify(scheme === ColorScheme.dark ? "dark" : "light")}`,
                    10_000,
                    "colour scheme applied",
                );
                await page.waitUntilIdle();
            },
            /** Opens a row's menu where the window's menu layer draws it; a hand-drawn select opens outside any capture. */
            async openMenu(page, title) {
                await page.evaluate(`(${row(title)})?.scrollIntoView({ block: "center" }) ?? true`);
                const trigger = `(${row(title)})?.querySelector(".settings-select-trigger")`;
                if (await page.evaluate(`Boolean(${trigger})`)) {
                    await page.clickElement(trigger, `menu "${title}"`);
                    await page.waitForMenu(1);
                }
                await page.waitUntilIdle();
            },
            /** Chooses the first of a row's options whose words `match`, a function's source, accepts. */
            async choose(page, title, match) {
                await page.evaluate(`(${row(title)})?.scrollIntoView({ block: "center" }) ?? true`);
                const trigger = `(${row(title)})?.querySelector(".settings-select-trigger")`;
                if (await page.evaluate(`Boolean(${trigger})`)) {
                    if (!(await page.evaluate(menuShown))) {
                        await page.clickElement(trigger, `menu "${title}"`);
                        await page.waitForMenu(1);
                    }
                    const option = `[...document.querySelectorAll('.context-menu-layer [role="menuitemradio"]')].find((candidate) => (${match})(candidate.textContent?.trim() ?? ""))`;
                    await page.clickElement(option, `"${title}" option`);
                    await page.waitForCondition(`!${menuShown}`, 5000, "menu closed");
                } else {
                    await page.evaluate(`(() => {
                        const select = (${row(title)})?.querySelector("select");
                        const option = [...(select?.options ?? [])].find((candidate) => (${match})(candidate.textContent?.trim() ?? ""));
                        if (!select || !option) return false;
                        select.value = option.value;
                        select.dispatchEvent(new Event("change", { bubbles: true }));
                        return true;
                    })()`);
                }
                await page.waitUntilIdle();
            },
            async chooseNamed(page, title, option) {
                await privacy.choose(page, title, `(text) => text === ${JSON.stringify(option)}`);
                await page.waitForCondition(
                    `${chosen(title)} === ${JSON.stringify(option)}`,
                    10_000,
                    `"${title}" shows "${option}"`,
                );
            },
            async toggle(page, title) {
                const was = await page.evaluate(`${switchOf(title)}?.getAttribute("aria-checked")`);
                await page.clickElement(switchOf(title), `switch "${title}"`);
                await page.waitForCondition(
                    `${switchOf(title)}?.getAttribute("aria-checked") !== ${JSON.stringify(was)}`,
                    5000,
                    `switch "${title}" turned`,
                );
                await page.waitUntilIdle();
            },
            async press(page, title) {
                await page.evaluate(`(${button(title)})?.scrollIntoView({ block: "center" }) ?? true`);
                await page.waitUntilIdle();
                await page.clickElement(button(title), `button "${title}"`);
            },
            async asked(page) {
                await page.waitForCondition(sheetShown, 5000, "question asked");
                await page.waitUntilIdle();
            },
            async answer(page, answer) {
                await page.clickElement(`${sheet}?.querySelector('[data-answer="${answer}"]')`, `question "${answer}"`);
                await page.waitForCondition(sheetGone, 10_000, "question closed");
                await page.waitUntilIdle();
            },
        };

        return [
            new IsolatedScene("settings-privacy-spaces", ColorScheme.light, async (page) => {
                await this.restartInterface(page, ["websiteDataSnapshotFixture", "shellSnapshotFixture"]);
                await page.waitForSelector('button[aria-label="Space Actions"]', 10_000);
                await page.waitUntilIdle();
                // A second Space, made as Add Space makes one, after which the window goes back to the Practice Space.
                await page.callSnapshot(`(snapshot) => snapshot.send({
                    $kind: "CreateSpace", workspaceId: snapshot.workspaceId, windowId: snapshot.windowId, spaceId: crypto.randomUUID()
                })`);
                await page.waitForCondition(
                    `document.querySelectorAll('.space-strip .space-segment').length === 2`,
                    10_000,
                    "second Space made",
                );
                await page.waitUntilIdle();
                [spaces.practice, spaces.second] = await page.callSnapshot(readSpaces);
                await page.clickElement(`document.querySelectorAll('.space-strip .space-segment')[0]`, "Practice Space");
                await page.waitForCondition(
                    `document.querySelector('.space-page:not([aria-hidden]) .space-name')?.textContent?.trim() === ${JSON.stringify(spaces.practice.name)}`,
                    10_000,
                    "Practice Space shown",
                );
                await page.waitUntilIdle();
                await page.focusWindow();
                await page.press(KeySpec.ctrlComma);
                await page.waitForSelector(live, 10_000);
                await page.waitUntilIdle();
                await privacy.showNav(page, "Privacy");
                await privacy.scrollTo(page, 0);
                await rest(page);
            }),

            scene("settings-privacy-spaces-dark", ColorScheme.dark, async (page) => {
                await privacy.scheme(page, ColorScheme.dark);
            }),

            scene("settings-privacy-other-space", ColorScheme.light, async (page) => {
                await privacy.scheme(page, ColorScheme.light);
                // The page drawn by hand picks a Space above its sections; the Mac's opens that Space's own Privacy.
                const link = `document.querySelector(${JSON.stringify(`${live} [data-testid="settings-space-privacy-${spaces.second.id.toUpperCase()}"]`)})`;
                if (await page.evaluate(`Boolean(${link})`)) {
                    await page.clickElement(link, `Privacy of "${spaces.second.name}"`);
                    await page.waitForCondition(
                        `(${spaceTab("Privacy")})?.getAttribute("aria-checked") === "true" && Boolean(${row("History")})`,
                        10_000,
                        "the other Space's Privacy shown",
                    );
                } else {
                    await privacy.chooseNamed(page, "Space", spaces.second.name);
                }
                await privacy.scrollTo(page, 0);
            }),

            scene("settings-space-browsing", ColorScheme.light, async (page) => {
                await privacy.showNav(page, spaces.practice.name);
                await privacy.showTab(page, "Browsing", "Search with");
            }),

            scene("settings-space-browsing-dark", ColorScheme.dark, async (page) => {
                await privacy.scheme(page, ColorScheme.dark);
            }),

            scene("settings-space-browsing-scrolled", ColorScheme.light, async (page) => {
                await privacy.scheme(page, ColorScheme.light);
                await privacy.scrollToEnd(page);
            }),

            scene("settings-space-browsing-search-menu", ColorScheme.light, async (page) => {
                await privacy.scrollTo(page, 0);
                await privacy.openMenu(page, "Search with");
            }),

            scene("settings-space-browsing-search-changed", ColorScheme.light, async (page) => {
                await privacy.chooseNamed(page, "Search with", "DuckDuckGo");
            }),

            scene("settings-space-browsing-suggestions-menu", ColorScheme.light, async (page) => {
                await privacy.openMenu(page, "Search suggestions");
            }),

            scene("settings-space-browsing-suggestions-changed", ColorScheme.light, async (page) => {
                await privacy.chooseNamed(page, "Search suggestions", "On");
            }),

            scene("settings-space-browsing-cleanup-menu", ColorScheme.light, async (page) => {
                await privacy.openMenu(page, "Archive current tabs");
            }),

            scene("settings-space-browsing-archive-now", ColorScheme.light, async (page) => {
                if (await page.evaluate(menuShown)) {
                    await page.press(KeySpec.escape);
                    await page.waitForCondition(`!${menuShown}`, 5000, "menu closed");
                }
                await privacy.press(page, "Archive Now");
                await page.waitUntilIdle();
            }),

            scene("settings-space-browsing-cleanup-changed", ColorScheme.light, async (page) => {
                await privacy.chooseNamed(page, "Archive current tabs", "Never");
            }),

            scene("settings-space-browsing-restored", ColorScheme.light, async (page) => {
                await privacy.chooseNamed(page, "Archive current tabs", "After 12 Hours");
                await privacy.choose(page, "Search suggestions", `(text) => text.startsWith("Default (")`);
                await page.waitForCondition(
                    `(${chosen("Search suggestions")})?.startsWith("Default (") === true`,
                    10_000,
                    "suggestions follow the default again",
                );
                await privacy.choose(page, "Search with", `(text) => text.startsWith("Default (")`);
                await page.waitForCondition(
                    `(${chosen("Search with")})?.startsWith("Default (") === true`,
                    10_000,
                    "search follows the default again",
                );
                await privacy.scrollTo(page, 0);
            }),

            scene("settings-space-browsing-group", ColorScheme.light, async (page) => {
                await page.clickSelector(`${live} [data-testid="space-group-add-sub-space"]`);
                await page.waitForCondition(`${crests} === 2`, 10_000, "a Sub-Space joined the group");
                await page.waitUntilIdle();
                await page.evaluate(`(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); return true; })()`);
                await privacy.showTab(page, "Browsing", "Separate Pinned Tabs");
                await privacy.scrollToEnd(page);
            }),

            scene("settings-space-browsing-separate-pins", ColorScheme.light, async (page) => {
                await privacy.toggle(page, "Separate Pinned Tabs");
            }),

            scene("settings-space-privacy-group-shared", ColorScheme.light, async (page) => {
                await privacy.showTab(page, "Privacy", "History");
                await privacy.scrollToEnd(page);
            }),

            scene("settings-space-browsing-sub-space-deleted", ColorScheme.light, async (page) => {
                await privacy.showTab(page, "Browsing", "Separate Pinned Tabs");
                await privacy.toggle(page, "Separate Pinned Tabs");
                const subSpace = (await page.callSnapshot(readSpaces)).find(
                    (candidate) => candidate.id !== spaces.practice.id && candidate.id !== spaces.second.id,
                );
                await page.clickElement(spaceMenuButton, "Space actions");
                await page.waitForMenu(1);
                await page.clickMenuItem(`Delete “${subSpace.name}”…`);
                await privacy.asked(page);
                await privacy.answer(page, "confirm");
                for (let waited = 0; (await page.callSnapshot(readSpaces)).length > 2; waited += 100) {
                    if (waited > 10_000) throw new Error("The Sub-Space was not deleted.");
                    await delay(100);
                }
                await page.waitForCondition(`!document.querySelector(".notices .notice")`, 10_000, "notices gone");
                await privacy.showNav(page, spaces.practice.name);
                await privacy.showTab(page, "Browsing", "Search with");
            }),

            scene("settings-space-privacy", ColorScheme.light, async (page) => {
                await privacy.showTab(page, "Privacy", "History");
            }),

            scene("settings-space-privacy-dark", ColorScheme.dark, async (page) => {
                await privacy.scheme(page, ColorScheme.dark);
            }),

            scene("settings-space-privacy-scrolled", ColorScheme.light, async (page) => {
                await privacy.scheme(page, ColorScheme.light);
                await privacy.scrollTo(page, 1);
            }),

            scene("settings-space-privacy-end", ColorScheme.light, async (page) => {
                await privacy.scrollToEnd(page);
            }),

            scene("settings-space-privacy-retention-menu", ColorScheme.light, async (page) => {
                await privacy.scrollTo(page, 0);
                await privacy.openMenu(page, "History");
            }),

            scene("settings-space-privacy-retention-asked", ColorScheme.light, async (page) => {
                await privacy.choose(page, "History", `(text) => text === "1 Day"`);
                await privacy.asked(page);
            }),

            scene("settings-space-privacy-retention-cancelled", ColorScheme.light, async (page) => {
                await privacy.answer(page, "cancel");
                await page.waitForCondition(`${chosen("History")} === "Forever"`, 10_000, "History still kept forever");
            }),

            scene("settings-space-privacy-retention-confirmed", ColorScheme.light, async (page) => {
                await privacy.choose(page, "History", `(text) => text === "1 Day"`);
                await privacy.asked(page);
                await privacy.answer(page, "confirm");
                await page.waitForCondition(`${chosen("History")} === "1 Day"`, 10_000, "History kept for a day");
            }),

            scene("settings-space-privacy-retention-lengthened", ColorScheme.light, async (page) => {
                await privacy.chooseNamed(page, "History", "Forever");
                await page.waitForCondition(sheetGone, 5000, "no question for a longer time");
            }),

            scene("settings-space-privacy-permission-saved", ColorScheme.light, async (page) => {
                await page.callSnapshot(`(snapshot) => snapshot.send({
                    $kind: "DecideSitePermission",
                    spaceId: ${JSON.stringify(spaces.practice.id)},
                    origin: { scheme: "https", host: "example.com", port: 443 },
                    permission: { tag: 0 },
                    detail: null,
                    decision: { tag: 4 },
                })`);
                await page.waitForCondition(
                    `[...document.querySelectorAll(${JSON.stringify(`${live} .settings-row-title`)})].some((title) => title.textContent?.trim() === "https://example.com")`,
                    10_000,
                    "the saved permission listed",
                );
                await page.evaluate(`[...document.querySelectorAll(${JSON.stringify(`${live} .settings-row-title`)})].find((title) => title.textContent?.trim() === "https://example.com")?.scrollIntoView({ block: "center" }) ?? true`);
                await page.waitUntilIdle();
            }),

            scene("settings-space-privacy-permission-reset-asked", ColorScheme.light, async (page) => {
                await privacy.press(page, "Reset All…");
                await privacy.asked(page);
            }),

            scene("settings-space-privacy-permission-reset", ColorScheme.light, async (page) => {
                await privacy.answer(page, "confirm");
                await page.waitForCondition(
                    `![...document.querySelectorAll(${JSON.stringify(`${live} .settings-row-title`)})].some((title) => title.textContent?.trim() === "https://example.com")`,
                    10_000,
                    "the saved permission forgotten",
                );
            }),

            scene("settings-space-privacy-website-data", ColorScheme.light, async (page) => {
                await page.waitForCondition(`Boolean(${siteRow("alpha.crest.test")})`, 10_000, "the sites listed");
                await page.evaluate(`(${siteRow("alpha.crest.test")})?.scrollIntoView({ block: "center" }) ?? true`);
                await page.waitUntilIdle();
            }),

            scene("settings-space-privacy-website-data-found", ColorScheme.light, async (page) => {
                await page.clickElement(search, "Search Websites");
                await page.type("news");
                await page.waitForCondition(
                    `!(${siteRow("alpha.crest.test")}) && Boolean(${siteRow("news.crest.test")})`,
                    5000,
                    "one site found",
                );
                await page.evaluate(`(() => { document.activeElement instanceof HTMLElement && document.activeElement.blur(); return true; })()`);
                await page.waitUntilIdle();
            }),

            scene("settings-space-privacy-website-data-site-removed", ColorScheme.light, async (page) => {
                await page.evaluate(clearSearch);
                await page.waitForCondition(`Boolean(${siteRow("alpha.crest.test")})`, 5000, "every site listed again");
                await page.clickElement(removeButton("alpha.crest.test"), 'Remove "alpha.crest.test"');
                await page.waitForCondition(`!(${siteRow("alpha.crest.test")})`, 10_000, "the site removed");
                await page.waitUntilIdle();
            }),

            scene("settings-space-privacy-website-data-remove-failed", ColorScheme.light, async (page) => {
                await page.evaluate(`(() => { ${fixture}.failNext(); return true; })()`);
                await page.clickElement(removeButton("beta.crest.test"), 'Remove "beta.crest.test"');
                await page.waitForCondition(
                    `[...document.querySelectorAll(${JSON.stringify(`${live} .settings-actions-status`)})].some((status) => status.textContent?.includes("Some data couldn’t be removed"))`,
                    10_000,
                    "the failure said",
                );
                await page.waitUntilIdle();
            }),

            scene("settings-space-privacy-website-data-remove-all-asked", ColorScheme.light, async (page) => {
                await privacy.press(page, "Remove All…");
                await privacy.asked(page);
            }),

            scene("settings-space-privacy-website-data-remove-all-cancelled", ColorScheme.light, async (page) => {
                await privacy.answer(page, "cancel");
                await page.waitForCondition(`Boolean(${siteRow("news.crest.test")})`, 5000, "the sites still listed");
            }),

            scene("settings-space-privacy-website-data-removed-all", ColorScheme.light, async (page) => {
                await privacy.press(page, "Remove All…");
                await privacy.asked(page);
                await privacy.answer(page, "confirm");
                await page.waitForCondition(`!(${siteRow("news.crest.test")})`, 10_000, "every site removed");
                await page.waitUntilIdle();
            }),

            scene("settings-space-privacy-clear-range-menu", ColorScheme.light, async (page) => {
                await privacy.openMenu(page, "Time range");
            }),

            scene("settings-space-privacy-clear-range-changed", ColorScheme.light, async (page) => {
                await privacy.chooseNamed(page, "Time range", "Last 24 Hours");
            }),

            scene("settings-space-privacy-clear-category-off", ColorScheme.light, async (page) => {
                await privacy.toggle(page, "Cached Images and Files");
            }),

            scene("settings-space-privacy-clear-asked", ColorScheme.light, async (page) => {
                await privacy.press(page, "Clear…");
                await privacy.asked(page);
            }),

            scene("settings-space-privacy-clear-cancelled", ColorScheme.light, async (page) => {
                await privacy.answer(page, "cancel");
            }),

            scene("settings-space-privacy-clear-in-progress", ColorScheme.light, async (page) => {
                await page.evaluate(`(() => { ${fixture}.hold(); return true; })()`);
                await privacy.press(page, "Clear…");
                await privacy.asked(page);
                await privacy.answer(page, "confirm");
                await page.waitForCondition(`${fixture}.heldErasures > 0`, 10_000, "the clearing held");
                await page.waitForCondition(`(${button("Clear…")})?.disabled === true`, 10_000, "Clear waits");
                await page.waitUntilIdle();
            }),

            scene("settings-space-privacy-clear-succeeded", ColorScheme.light, async (page) => {
                await page.evaluate(`(() => { ${fixture}.release(); return true; })()`);
                await page.waitForCondition(statusShows("Cleared"), 10_000, "Cleared said");
                await page.waitUntilIdle();
            }),

            scene("settings-space-privacy-clear-failed", ColorScheme.light, async (page) => {
                await page.evaluate(`(() => { ${fixture}.failNext(); return true; })()`);
                await privacy.press(page, "Clear…");
                await privacy.asked(page);
                await privacy.answer(page, "confirm");
                await page.waitForCondition(statusShows("Couldn’t clear everything"), 10_000, "the failure said");
                await page.waitUntilIdle();
            }),

            scene("settings-space-privacy-clear-restored", ColorScheme.light, async (page) => {
                await privacy.toggle(page, "Cached Images and Files");
                await privacy.chooseNamed(page, "Time range", "Last Hour");
                await privacy.scrollTo(page, 0);
            }),

            scene("settings-space-privacy-other-space", ColorScheme.light, async (page) => {
                await privacy.showNav(page, spaces.second.name);
                await page.waitForCondition(
                    `(${spaceTab("Privacy")})?.getAttribute("aria-checked") === "true" && Boolean(${row("History")})`,
                    10_000,
                    "the other Space's Privacy shown",
                );
                await privacy.scrollTo(page, 0);
            }),

            scene("settings-space-browsing-other-space", ColorScheme.light, async (page) => {
                await privacy.showTab(page, "Browsing", "Search with");
            }),

            scene("settings-space-privacy-back", ColorScheme.light, async (page) => {
                await privacy.showNav(page, spaces.practice.name);
                await privacy.showTab(page, "Privacy", "History");
            }),

            scene("settings-space-locked", ColorScheme.light, async (page) => {
                await privacy.showNav(page, spaces.second.name);
                await page.evaluate('globalThis.crestShellSnapshotFixture.answerVerification("verified")');
                await page.clickElement(spaceMenuButton, "Space actions");
                await page.waitForMenu(1);
                await page.clickMenuItem("Lock Space");
                await page.waitForSelector(`${live} [data-testid="settings-private-space-lock"]`, 10_000);
                await page.waitForCondition(`!document.querySelector(".notices .notice")`, 10_000, "notices gone");
            }),

            // A private window's Space: its Browsing and Privacy tabs, which the core describes for it too,
            // and its Appearance, each whole.
            scene("settings-space-browsing-private", ColorScheme.light, async (page) => {
                await this.restartInterface(page, ["promptSnapshotFixture", "promptSnapshotPrivate"]);
                await page.waitForSelector('button[aria-label="Space Actions"]', 10_000);
                await page.waitUntilIdle();
                const [privateSpace] = await page.callSnapshot(readSpaces);
                await page.focusWindow();
                await page.press(KeySpec.ctrlComma);
                await page.waitForSelector(live, 10_000);
                await page.waitUntilIdle();
                await privacy.showNav(page, privateSpace.name);
                await privacy.showTab(page, "Browsing", "Search with");
            }),

            scene("settings-space-privacy-private", ColorScheme.light, async (page) => {
                await privacy.showTab(page, "Privacy", "History");
            }),

            scene("settings-space-appearance-private", ColorScheme.light, async (page) => {
                await page.clickElement(spaceTab("Appearance"), 'Space settings tab "Appearance"');
                await page.waitForCondition(
                    `(${spaceTab("Appearance")})?.getAttribute("aria-checked") === "true" && Boolean(document.querySelector(${JSON.stringify(`${live} [data-testid="space-forge-stage"]`)}))`,
                    10_000,
                    "the private Space's Appearance shown",
                );
                await privacy.scrollTo(page, 0);
            }),
        ];
    }

    /** Pins boot fixture selection, Settings sidebar navigation, and the shell's two notice kinds. */
    bootSettingsAndNoticeScenes() {
        const light = ColorScheme.light;
        const settings = '.space-content-page.live [data-testid="settings"]';
        const notice = ".notices .notice";
        const search = `${settings} .settings-search input`;
        const shell = "globalThis.crestShellSnapshotFixture";
        const showNotice = (page, message, kind) =>
            page.evaluate(`${shell}.onNotice(${JSON.stringify(message)}, ${JSON.stringify(kind)})`);
        const noNotice = (page) =>
            page.waitForCondition(`!document.querySelector("${notice}")`, 10_000, "all notices gone");
        const fixtures = [
            ["prompt", "promptSnapshotFixture", "globalThis.crestPromptSnapshotFixture"],
            ["website-data", "websiteDataSnapshotFixture", "globalThis.crestWebsiteDataSnapshotFixture"],
            ["site-controls", "siteControlsSnapshotFixture", "session.hasSiteControls()"],
            ["extensions", "extensionSnapshotFixture", "globalThis.crestExtensionSnapshotFixture"],
            ["shell", "shellSnapshotFixture", shell],
        ];
        const destinations = [
            ["tabs", "Tabs"], ["search", "Search"], ["appearance", "Appearance"], ["links", "Links"],
            ["shortcuts", "Shortcuts"], ["privacy", "Privacy"], ["ad-blocking", "Ad Blocking"],
            ["advanced", "Advanced"], ["about", "About"],
        ];
        const backToGeneral = async (page) => {
            await this.selectSettingsNav(page, "General");
            await page.waitForCondition(
                `document.querySelector('${settings} h2')?.textContent === "General"`, 5000, "General shown",
            );
        };
        return [
            new Scene("boot-failure-page", light, async (page) => {
                const original = await page.evaluate("location.href");
                const address = new URL(original);
                address.searchParams.set("bridge", "invalid:");
                await page.navigate(address.href);
                await page.waitForSelector(".boot-failure");
                // Keep a valid bridge on the address so the following scene can reload.
                await page.evaluate(`history.replaceState(null, "", ${JSON.stringify(original)})`);
            }),
            ...fixtures.map(([name, flag, fixture]) =>
                new Scene(`boot-fixture-${name}`, light, async (page) => {
                    await this.restartInterface(page, [flag]);
                    await page.waitForSelector(".browser-window");
                    if (!(await page.callSnapshot(`(session) => Boolean(${fixture})`)))
                        throw new Error(`The ${name} fixture did not load.`);
                }),
            ),
            new Scene("boot-first-run-setup", light, async (page) => {
                await this.restartInterface(page, ["setup"]);
                await page.waitForSelector(".setup-window");
            }),
            new Scene("boot-private-window", light, async (page) => {
                await this.restartInterface(page, ["promptSnapshotFixture", "promptSnapshotPrivate"]);
                await page.waitForSelector(".browser-window");
                if (!(await page.callSnapshot(`(snapshot) => snapshot.isPrivate()`)))
                    throw new Error("The fixture window is not private.");
            }),
            new Scene("settings-sidebar-general", light, async (page) => {
                await this.restartInterface(page, []);
                await page.focusWindow();
                await page.press(KeySpec.ctrlComma);
                await page.waitForSelector(settings);
                await backToGeneral(page);
            }),
            ...destinations.map(([name, title]) =>
                new Scene(`settings-sidebar-${name}`, light, async (page) => {
                    await backToGeneral(page);
                    await this.selectSettingsNav(page, title);
                }),
            ),
            new Scene("settings-sidebar-filtered", light, async (page) => {
                await backToGeneral(page);
                await page.clickSelector(search);
                await page.type("ad blocking");
                await page.waitForCondition(
                    `[...document.querySelectorAll('${settings} .settings-nav-title')].map(row => row.textContent.trim()).join() === "Ad Blocking"`,
                    5000, "Settings sidebar filtered",
                );
            }),
            new Scene("settings-sidebar-cleared", light, async (page) => {
                await page.clickSelector(`${settings} .settings-search button`);
                await page.waitForCondition(
                    `document.querySelector('${search}')?.value === "" && document.querySelectorAll('${settings} .settings-nav-title').length > 1`,
                    5000, "Settings sidebar restored",
                );
            }),
            new Scene("settings-sidebar-space-return", light, async (page) => {
                await this.selectSettingsNav(page, "Tabs");
                await page.callSnapshot(`(snapshot) => snapshot.send({
                    $kind: "CreateSpace", workspaceId: snapshot.workspaceId, windowId: snapshot.windowId, spaceId: crypto.randomUUID()
                })`);
                await page.waitForCondition(`document.querySelectorAll('.space-strip .space-segment').length === 2`, 5000, "second Space made");
                await page.clickElement(`document.querySelectorAll('.space-strip .space-segment')[1]`, "second Space");
                await page.waitForCondition(`!document.querySelector('${settings}')`, 5000, "Settings left in its Space");
                await page.clickElement(`document.querySelectorAll('.space-strip .space-segment')[0]`, "original Space");
                await page.waitForCondition(
                    `document.querySelector('${settings} h2')?.textContent === "Tabs"`,
                    5000, "Settings still on Tabs in its Space",
                );
            }),
            new Scene("notice-native-link", light, async (page) => {
                await this.restartInterface(page, ["shellSnapshotFixture"]);
                await page.waitForCondition(`Boolean(${shell}.onNotice)`, 5000, "shell notice sink");
                await showNotice(page, "Copied link", "link");
                await this.waitForPromptSurface(page, notice);
            }),
            new Scene("notice-native-confirmation", light, async (page) => {
                await noNotice(page);
                await showNotice(page, "Done", "confirmation");
                await this.waitForPromptSurface(page, notice);
            }),
            new Scene("notice-native-replaced", light, async (page) => {
                await noNotice(page);
                await showNotice(page, "Copied link", "link");
                await this.waitForPromptSurface(page, notice);
                await showNotice(page, "Done", "confirmation");
                await this.waitForPromptSurface(page, notice);
                await page.waitForCondition(
                    `[...document.querySelectorAll("${notice}")].map(row => row.textContent.trim()).join() === "Done"`,
                    5000, "only the replacing notice remains",
                );
            }),
            new Scene("notice-native-dismissed", light, async (page) => {
                await noNotice(page);
            }),
        ];
    }

    /** Exercises window shortcut routing from its three keyboard contexts. */
    browserWindowScenes() {
        const light = ColorScheme.light;
        const { url, host } = OfflineFixtures.pages[0];
        const frame = ".space-content-page.live .page-column.focused .page-frame";
        const search = ".space-content-page.live .find-bar .find-field";
        const sidebarButton = 'button[aria-label="Space Actions"]';
        const paletteInput = '[role="dialog"][aria-label="Command Palette"] input';
        const focus = (page, selector) =>
            page.evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
        const pageFocused = (page) =>
            page.waitForCondition(
                `document.activeElement?.matches(${JSON.stringify(frame)})`, 5000, "shown page focused",
            );
        const docked = (page) => page.waitForSelector(".browser-window.sidebar-docked");
        const collapsed = (page) => page.waitForSelector(".browser-window.sidebar-collapsed");
        const keysFrom = (name, arrange, target) => [
            new Scene(`window-location-from-${name}`, light, async (page) => {
                await arrange(page);
                await focus(page, target);
                await this.verifyWindowShortcutRouting(page, target);
                if (target === frame) {
                    // The dev page is an iframe. Deliver the key where a hosted page's shell would.
                    await page.evaluate(`document.querySelector(${JSON.stringify(frame)}).dispatchEvent(
                        new KeyboardEvent("keydown", { key: "l", code: "KeyL", keyCode: 76, ctrlKey: true, bubbles: true })
                    )`);
                } else {
                    await page.press(KeySpec.ctrlL);
                }
                await page.waitForSelector(paletteInput);
                if (target === frame) {
                    // Focus can clear the synthetic modifier as the palette takes the keyboard.
                    await page.evaluate(`document.querySelector(${JSON.stringify(paletteInput)}).dispatchEvent(
                        new KeyboardEvent("keydown", { key: "Control", code: "ControlLeft", ctrlKey: true, bubbles: true })
                    )`);
                    await this.waitForPaletteOpeningHint(page, "Open in Background");
                }
            }),
            new Scene(`window-location-closed-from-${name}`, light, async (page) => {
                await this.dismissPalette(page);
                await pageFocused(page);
                if (name === "text") {
                    await focus(page, search);
                    await this.dismissFindBar(page);
                }
            }),
        ];
        const noPreparation = async () => {};
        return [
            new Scene("window-frame-unhosted", light, async (page) => {
                await this.restartInterface(page, ["shortcutSnapshotFixture"]);
                await this.openFixtureTab(page, url, host);
                await page.waitForSelector(".browser-window.cornerless");
                await docked(page);
            }),
            ...keysFrom("page", noPreparation, frame),
            ...keysFrom("sidebar", noPreparation, sidebarButton),
            ...keysFrom("text", async (page) => {
                await page.focusWindow();
                await page.press(KeySpec.ctrlF);
                await page.waitForSelector(search);
            }, search),
            new Scene("window-sidebar-hidden-from-sidebar", light, async (page) => {
                await focus(page, sidebarButton);
                await page.press(KeySpec.ctrlS);
                await collapsed(page);
            }),
            new Scene("window-sidebar-floats-over-page", light, async (page) => {
                await page.pointAt('document.querySelector(".sidebar-edge:not(.inset)")', "sidebar edge");
                await page.waitForSelector(".browser-window.sidebar-floating");
            }),
            new Scene("window-sidebar-dismissed-over-page", light, async (page) => {
                await page.pointAt('document.querySelector(".sidebar-retreat-zone")', "page outside the sidebar");
                await collapsed(page);
            }),
            new Scene("window-sidebar-restored", light, async (page) => {
                await page.focusWindow();
                await page.press(KeySpec.ctrlS);
                await docked(page);
            }),
        ];
    }

    /** Delivers each current binding from the focused source through the window's keyboard listener. */
    async verifyWindowShortcutRouting(page, selector) {
        await page.evaluate(`globalThis.crestShortcutSnapshotFixture.verifyRouting(${JSON.stringify(selector)})`);
    }

    // #endregion
}

/** Coordinates one full snapshot capture run, owning temporary folders, processes and teardown. */
class SnapshotRun {
    // #region Variables

    root;
    outputDirectory;
    noBuild;
    browserOverride;
    onlyScenes;
    platform;
    tempDirectory;
    server;
    bridge;
    browser;
    tearingDown;

    // #endregion

    // #region Constructors

    constructor(root, outputDirectory, noBuild, browserOverride, onlyScenes) {
        this.root = root;
        this.outputDirectory = resolve(outputDirectory);
        this.noBuild = noBuild;
        this.browserOverride = browserOverride;
        this.onlyScenes = onlyScenes;
        this.platform = HostPlatform.current();
        this.tempDirectory = null;
        this.server = null;
        this.bridge = null;
        this.browser = null;
        this.tearingDown = false;
    }

    // #endregion

    // #region Actions - Execution

    async execute() {
        const startedAt = Date.now();
        const cache = new BuildCache(this.root, this.platform);
        if (this.noBuild) cache.verifyPresent();
        else await cache.buildAll();

        const browserPath = this.platform.resolveBrowser(this.browserOverride);
        const catalog = new SceneCatalog();
        const plan = catalog.selectPlan(this.onlyScenes);

        const onSignal = (signalName) => {
            void this.teardown().finally(() => process.exit(signalName === "SIGINT" ? 130 : 143));
        };
        process.once("SIGINT", onSignal);
        process.once("SIGTERM", onSignal);

        const diagnostics = new DiagnosticsLog();
        try {
            this.tempDirectory = await mkdtemp(join(tmpdir(), "crest-desktop-snap-"));
            const bridgeData = join(this.tempDirectory, "bridge-data");
            const chromeProfile = join(this.tempDirectory, "chrome-profile");
            await mkdir(bridgeData, { recursive: true });
            await mkdir(chromeProfile, { recursive: true });
            await mkdir(this.outputDirectory, { recursive: true });

            this.server = new InterfaceServer(cache.uiOutputDirectory);
            await this.server.start();

            this.bridge = new CoreBridge(
                this.platform,
                cache.bridgeAssemblyPath,
                cache.coreLibraryPath,
                this.server.origin,
                bridgeData,
            );
            await this.bridge.start();

            this.browser = new HeadlessBrowser(this.platform, browserPath, chromeProfile);
            const client = await this.browser.start();

            const page = new Page(client, diagnostics, new DomNormalizer());
            await page.initialize();
            const entryUrl = `${this.server.origin}/?bridge=${encodeURIComponent(this.bridge.url)}`;
            await page.navigate(entryUrl);
            await page.waitForCondition(
                `Boolean(document.querySelector(".browser-window, .setup-window, .boot-failure"))`,
                30_000,
                "interface boot",
            );
            const bootFailure = await page.evaluate(`document.querySelector(".boot-failure")?.textContent ?? null`);
            if (bootFailure) throw new Error(`Interface failed to boot: ${bootFailure}`);

            const captured = [];
            let seenRefreshMismatches = 0;
            try {
                for (const scene of plan.scenes) {
                    diagnostics.setScene(scene.name);
                    await page.setColorScheme(scene.colorScheme);
                    try {
                        await scene.arrange(page);
                        await page.waitUntilIdle();
                        await page.waitForCondition(
                            `(window.crestRefreshCheck?.pending ?? 0) === 0`,
                            5000,
                            `refresh declaration checks for ${scene.name}`,
                        );
                        const refreshMismatches = await page.evaluate(`window.crestRefreshCheck?.mismatches ?? 0`);
                        if (refreshMismatches > seenRefreshMismatches) {
                            diagnostics.recordRefreshMismatch(scene.name, refreshMismatches - seenRefreshMismatches);
                            seenRefreshMismatches = refreshMismatches;
                        }
                        if (!plan.captureSet.has(scene.name)) continue;
                        await scene.settleForCapture(page);
                        const [png, html] = await Promise.all([page.screenshot(), page.serializedDom()]);
                        await writeFile(join(this.outputDirectory, `${scene.name}.png`), png);
                        await writeFile(join(this.outputDirectory, `${scene.name}.html`), html, "utf8");
                        captured.push(scene.name);
                        console.log(`captured ${scene.name}`);
                    } finally {
                        await scene.restore(page);
                    }
                }
            } finally {
                await writeFile(
                    join(this.outputDirectory, "console.json"),
                    `${JSON.stringify(diagnostics.toJson(), null, 2)}\n`,
                    "utf8",
                );
            }
            const elapsedSeconds = ((Date.now() - startedAt) / 1000).toFixed(2);
            console.log(`Captured ${captured.length} scenes in ${elapsedSeconds}s -> ${this.outputDirectory}`);

            if (diagnostics.refreshMismatches.length > 0) {
                for (const entry of diagnostics.refreshMismatches) {
                    console.error(
                        `Refresh declaration check failed in scene "${entry.scene}": ${entry.count} mismatch(es).`,
                    );
                }
            }
            if (diagnostics.hasFatalErrors) {
                console.error("Console errors, Svelte warnings, uncaught exceptions, or refresh declaration mismatches recorded:");
                console.error(JSON.stringify(diagnostics.toJson(), null, 2));
                return 1;
            }
            return 0;
        } finally {
            process.off("SIGINT", onSignal);
            process.off("SIGTERM", onSignal);
            await this.teardown();
        }
    }

    async teardown() {
        if (this.tearingDown) return;
        this.tearingDown = true;
        await this.browser?.stop().catch(() => {});
        await this.server?.stop().catch(() => {});
        await this.bridge?.stop().catch(() => {});
        if (this.tempDirectory) {
            await rm(this.tempDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(
                () => {},
            );
            this.tempDirectory = null;
        }
    }

    // #endregion
}

/** A decoded screenshot: 8-bit RGB or RGBA pixels, as headless Chrome writes them. */
class PngImage {
    // #region Static Variables

    /** How many bytes a pixel holds for each PNG color type this reads: truecolor, and truecolor with alpha. */
    static bytesPerPixel = new Map([
        [2, 3],
        [6, 4],
    ]);

    // #endregion

    // #region Variables

    width;
    height;
    channels;
    pixels;

    // #endregion

    // #region Constructors

    constructor(bytes) {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const compressed = [];
        let colorType = -1;
        let offset = 8;
        while (offset < bytes.length) {
            const length = view.getUint32(offset);
            const type = bytes.toString("latin1", offset + 4, offset + 8);
            const body = bytes.subarray(offset + 8, offset + 8 + length);
            if (type === "IHDR") {
                this.width = body.readUInt32BE(0);
                this.height = body.readUInt32BE(4);
                colorType = body[9];
                if (body[8] !== 8 || body[12] !== 0)
                    throw new Error("Only 8-bit, non-interlaced PNG screenshots are read");
            }
            if (type === "IDAT") compressed.push(body);
            offset += 12 + length;
        }
        const channels = PngImage.bytesPerPixel.get(colorType);
        if (channels === undefined) throw new Error(`PNG color type ${colorType} is not a truecolor screenshot`);
        this.channels = channels;
        this.pixels = this.unfiltered(inflateSync(Buffer.concat(compressed)));
    }

    // #endregion

    // #region Actions - Decoding

    /** The scanlines with PNG's per-row filters undone, so each byte is a channel's value. */
    unfiltered(raw) {
        const stride = this.width * this.channels;
        const pixels = Buffer.alloc(stride * this.height);
        for (let y = 0; y < this.height; y++) {
            const filter = raw[y * (stride + 1)];
            const source = y * (stride + 1) + 1;
            const target = y * stride;
            for (let x = 0; x < stride; x++) {
                const left = x >= this.channels ? pixels[target + x - this.channels] : 0;
                const up = y > 0 ? pixels[target + x - stride] : 0;
                const upLeft = y > 0 && x >= this.channels ? pixels[target + x - stride - this.channels] : 0;
                pixels[target + x] = (raw[source + x] + PngImage.predicted(filter, left, up, upLeft)) & 0xff;
            }
        }
        return pixels;
    }

    /** What a row's filter predicts for a byte from its neighbors: none, left, up, their average, or Paeth's pick. */
    static predicted(filter, left, up, upLeft) {
        const estimate = left + up - upLeft;
        const distances = [Math.abs(estimate - left), Math.abs(estimate - up), Math.abs(estimate - upLeft)];
        const paeth = [left, up, upLeft][distances.indexOf(Math.min(...distances))];
        return [0, left, up, (left + up) >> 1, paeth][filter];
    }

    // #endregion
}

/** How two screenshots of one scene differ: how many pixels, by how much, and where. */
class PixelDifference {
    // #region Static Variables

    /**
     * Raster noise no one can see: at most `pixels` pixels each off by at most `delta` in a channel, or any
     * number of pixels off by no more than `faint`, as a hairline one shade lighter along an edge is.
     */
    static noise = { pixels: 32, delta: 8, faint: 2 };

    // #endregion

    // #region Variables

    count = 0;
    largestDelta = 0;
    left = Infinity;
    top = Infinity;
    right = -Infinity;
    bottom = -Infinity;
    sizesMatch;

    get isNone() {
        return this.sizesMatch && this.count === 0;
    }

    /** Whether the difference is too small to see, so the scene still counts as the same. */
    get isNoise() {
        const few = this.count <= PixelDifference.noise.pixels && this.largestDelta <= PixelDifference.noise.delta;
        return this.sizesMatch && (few || this.largestDelta <= PixelDifference.noise.faint);
    }

    get summary() {
        if (!this.sizesMatch) return "sizes differ";
        return `${this.count} px, largest change ${this.largestDelta}/255, within x ${this.left}–${this.right}, y ${this.top}–${this.bottom}`;
    }

    // #endregion

    // #region Constructors

    constructor(imageA, imageB) {
        this.sizesMatch =
            imageA.width === imageB.width && imageA.height === imageB.height && imageA.channels === imageB.channels;
        if (this.sizesMatch) this.measure(imageA, imageB);
    }

    // #endregion

    // #region Actions - Measuring

    measure(imageA, imageB) {
        const { width, height, channels } = imageA;
        for (let y = 0; y < height; y++) {
            const row = y * width * channels;
            if (imageA.pixels.compare(imageB.pixels, row, row + width * channels, row, row + width * channels) === 0)
                continue;
            for (let x = 0; x < width; x++) {
                const delta = this.deltaAt(imageA, imageB, row + x * channels);
                if (delta > 0) this.record(x, y, delta);
            }
        }
    }

    deltaAt(imageA, imageB, offset) {
        let delta = 0;
        for (let channel = 0; channel < imageA.channels; channel++) {
            delta = Math.max(delta, Math.abs(imageA.pixels[offset + channel] - imageB.pixels[offset + channel]));
        }
        return delta;
    }

    record(x, y, delta) {
        this.count += 1;
        this.largestDelta = Math.max(this.largestDelta, delta);
        this.left = Math.min(this.left, x);
        this.right = Math.max(this.right, x);
        this.top = Math.min(this.top, y);
        this.bottom = Math.max(this.bottom, y);
    }

    // #endregion
}

/** Compares two snapshot folders scene by scene and writes unified DOM diffs and a visual diff page. */
class SnapshotComparison {
    // #region Variables

    dirA;
    dirB;

    // #endregion

    // #region Constructors

    constructor(dirA, dirB) {
        this.dirA = resolve(dirA);
        this.dirB = resolve(dirB);
    }

    // #endregion

    // #region Actions - Comparison

    async run() {
        const scenes = await this.collectScenes();
        if (scenes.length === 0) throw new Error(`No snapshot scenes found in ${this.dirA} or ${this.dirB}`);

        const diffDirectory = join(this.dirB, "diff");
        const differed = [];

        for (const name of scenes) {
            const outcome = await this.compareScene(name, diffDirectory);
            console.log(`${name}: ${outcome.status}`);
            if (outcome.differs) differed.push(outcome);
        }

        if (differed.length > 0) {
            await this.writeReport(diffDirectory, differed);
            console.log(`Diff report written to ${join(diffDirectory, "index.html")}`);
            return 1;
        }
        return 0;
    }

    async collectScenes() {
        const names = new Set();
        for (const directory of [this.dirA, this.dirB]) {
            const entries = await readdir(directory).catch(() => []);
            for (const entry of entries) {
                if (entry.endsWith(".html")) names.add(entry.slice(0, -5));
                if (entry.endsWith(".png")) names.add(entry.slice(0, -4));
            }
        }
        return [...names].sort();
    }

    async compareScene(name, diffDirectory) {
        const htmlA = join(this.dirA, `${name}.html`);
        const htmlB = join(this.dirB, `${name}.html`);
        const pngA = join(this.dirA, `${name}.png`);
        const pngB = join(this.dirB, `${name}.png`);

        const complete = existsSync(htmlA) && existsSync(htmlB) && existsSync(pngA) && existsSync(pngB);
        if (!complete) {
            await mkdir(diffDirectory, { recursive: true });
            return { name, status: "missing", differs: true, domDiffFile: null, imageA: null, imageB: null };
        }

        const [textA, textB, bytesA, bytesB] = await Promise.all([
            readFile(htmlA, "utf8"),
            readFile(htmlB, "utf8"),
            readFile(pngA),
            readFile(pngB),
        ]);
        const domSame = DomNormalizer.withOrderedStyles(textA) === DomNormalizer.withOrderedStyles(textB);
        const pixels = bytesA.equals(bytesB) ? null : new PixelDifference(new PngImage(bytesA), new PngImage(bytesB));
        const pixelsSame = pixels === null || pixels.isNoise;
        if (domSame && pixelsSame) {
            const status = pixels === null || pixels.isNone ? "same" : `same (pixel noise: ${pixels.summary})`;
            return { name, status, differs: false, domDiffFile: null, imageA: null, imageB: null };
        }

        await mkdir(diffDirectory, { recursive: true });
        let domDiffFile = null;
        if (!domSame) {
            domDiffFile = `${name}.diff`;
            const diffResult = spawnSync("diff", ["-u", htmlA, htmlB], { encoding: "utf8" });
            await writeFile(join(diffDirectory, domDiffFile), diffResult.stdout ?? "", "utf8");
        }
        const imageA = `${name}.a.png`;
        const imageB = `${name}.b.png`;
        await copyFile(pngA, join(diffDirectory, imageA));
        await copyFile(pngB, join(diffDirectory, imageB));

        const reasons = [];
        if (!domSame) reasons.push("dom differs");
        if (!pixelsSame) reasons.push(`pixels differ (${pixels.summary})`);
        return { name, status: reasons.join(", "), differs: true, domDiffFile, imageA, imageB };
    }

    async writeReport(diffDirectory, differed) {
        const sections = differed
            .map((item) => {
                const diffLink = item.domDiffFile
                    ? `<p><a href="${item.domDiffFile}">Unified DOM diff (${item.domDiffFile})</a></p>`
                    : "";
                const images =
                    item.imageA && item.imageB
                        ? `<div class="grid">` +
                          `<figure><figcaption>A</figcaption><img src="${item.imageA}" alt="${item.name} A"></figure>` +
                          `<figure><figcaption>B</figcaption><img src="${item.imageB}" alt="${item.name} B"></figure>` +
                          `<figure><figcaption>Difference</figcaption><div class="overlay">` +
                          `<img src="${item.imageA}" alt="${item.name} A">` +
                          `<img class="diff-layer" src="${item.imageB}" alt="${item.name} B">` +
                          `</div></figure></div>`
                        : `<p>One or more snapshot files were missing.</p>`;
                return `<section><h2>${item.name} <span>(${item.status})</span></h2>${diffLink}${images}</section>`;
            })
            .join("\n");

        const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Crest Desktop Snapshot Diff</title>
<style>
  body { margin: 24px; font: 14px/1.4 -apple-system, BlinkMacSystemFont, sans-serif; background: #141416; color: #f2f2f7; }
  h1 { margin: 0 0 8px; }
  p.meta { margin: 0 0 24px; color: #a1a1aa; }
  section { margin: 0 0 32px; padding: 16px; border: 1px solid #2c2c30; border-radius: 10px; background: #1c1c1f; }
  h2 { margin: 0 0 8px; font-size: 16px; }
  h2 span { color: #f59e0b; font-weight: 500; }
  a { color: #60a5fa; }
  .grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
  figure { margin: 0; }
  figcaption { margin: 0 0 6px; font-size: 12px; color: #a1a1aa; }
  img { display: block; width: 100%; height: auto; border: 1px solid #333; border-radius: 6px; }
  .overlay { position: relative; background: #000; border-radius: 6px; overflow: hidden; }
  .overlay img.diff-layer { position: absolute; inset: 0; mix-blend-mode: difference; border: none; }
</style>
</head>
<body>
<h1>Crest Desktop Snapshot Diff</h1>
<p class="meta">A: ${relative(diffDirectory, this.dirA)} &middot; B: ${relative(diffDirectory, this.dirB)}</p>
${sections}
</body>
</html>
`;
        await writeFile(join(diffDirectory, "index.html"), html, "utf8");
    }

    // #endregion
}

/** Handles the `capture` subcommand and its CLI options. */
class CaptureCommand {
    // #region Variables

    name;
    root;

    // #endregion

    // #region Constructors

    constructor(root) {
        this.name = "capture";
        this.root = root;
    }

    // #endregion

    // #region Actions - Running

    async run(args) {
        let outputDirectory = null;
        let noBuild = false;
        let browserOverride = null;
        const onlyScenes = [];

        let index = 0;
        while (index < args.length) {
            const token = args[index];
            if (token === "--no-build") {
                noBuild = true;
                index += 1;
                continue;
            }
            if (token === "--browser") {
                browserOverride = args[index + 1] ?? null;
                if (!browserOverride) throw new Error("--browser requires a path");
                index += 2;
                continue;
            }
            if (token === "--only") {
                index += 1;
                const collected = this.readOnlyValues(args, index);
                if (collected.values.length === 0) throw new Error("--only requires at least one scene name");
                onlyScenes.push(...collected.values);
                index = collected.nextIndex;
                continue;
            }
            if (token.startsWith("--")) throw new Error(`Unknown option: ${token}`);
            if (outputDirectory) throw new Error(`Unexpected argument: ${token}`);
            outputDirectory = token;
            index += 1;
        }
        if (!outputDirectory)
            throw new Error("Usage: capture <output-dir> [--no-build] [--browser <path>] [--only <scene>...]");
        const snapshotRun = new SnapshotRun(this.root, outputDirectory, noBuild, browserOverride, onlyScenes);
        return snapshotRun.execute();
    }

    readOnlyValues(args, startIndex) {
        const values = [];
        let cursor = startIndex;
        while (cursor < args.length && !args[cursor].startsWith("--")) {
            for (const part of args[cursor].split(",")) {
                const trimmed = part.trim();
                if (trimmed) values.push(trimmed);
            }
            cursor += 1;
        }
        return { values, nextIndex: cursor };
    }

    // #endregion
}

/** Handles the `compare` subcommand. */
class CompareCommand {
    // #region Variables

    name;

    // #endregion

    // #region Constructors

    constructor() {
        this.name = "compare";
    }

    // #endregion

    // #region Actions - Running

    async run(args) {
        if (args.length !== 2) throw new Error("Usage: compare <dir-a> <dir-b>");
        return new SnapshotComparison(args[0], args[1]).run();
    }

    // #endregion
}

/** Dispatches command-line arguments to the matching subcommand object. */
class Cli {
    // #region Variables

    args;
    commands;

    // #endregion

    // #region Constructors

    constructor(args) {
        this.args = args;
        const scriptDirectory = dirname(fileURLToPath(import.meta.url));
        // This file is .config/mise/tasks/desktop/snapshots.mjs.
        const root = resolve(scriptDirectory, "../../../..");
        this.commands = [new CaptureCommand(root), new CompareCommand()];
    }

    // #endregion

    // #region Actions - Dispatch

    async run() {
        const [commandName, ...rest] = this.args;
        const command = this.commands.find((entry) => entry.name === commandName);
        if (!command) {
            throw new Error(
                "Usage:\n" +
                    "  mise run desktop:snapshots capture <output-dir> [--no-build] [--browser <path>] [--only <scene>...]\n" +
                    "  mise run desktop:snapshots compare <dir-a> <dir-b>",
            );
        }
        return command.run(rest);
    }

    // #endregion
}

new Cli(process.argv.slice(2)).run().then(
    (code) => {
        process.exitCode = code;
    },
    (error) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    },
);

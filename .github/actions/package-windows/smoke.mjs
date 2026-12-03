// Boot the installed app in a disposable profile and wait for its real core-backed window.
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Settle a wait by its deadline, so a window that never answers still reaches cleanup.
const within = (promise, deadline, message) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), Math.max(0, deadline - Date.now()));
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

const profile = await mkdtemp(join(tmpdir(), "crest-alpha-"));
const browser = spawn(join(process.env.LOCALAPPDATA, "Crest", "Application", "chrome.exe"), [
  "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
], { env: { ...process.env, CREST_ISOLATED_SESSION: "1" }, stdio: "inherit" });
let failure;
browser.on("error", error => { failure = error; });
const deadline = Date.now() + 90_000;
let socket;
try {
  while (Date.now() < deadline) {
    if (failure || browser.exitCode !== null) throw failure ?? new Error(`Crest exited with ${browser.exitCode}`);
    const port = await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "");
    if (port) {
      const list = await fetch(`http://127.0.0.1:${Number(port.split("\n")[0])}/json/list`,
        { signal: AbortSignal.timeout(2000) }).then(response => response.json()).catch(() => []);
      const target = list.find(page => page.url.split("/")[2] === "crest-desktop" && page.url.startsWith("chrome://"));
      if (target) {
        socket = new WebSocket(target.webSocketDebuggerUrl);
        break;
      }
    }
    await delay(250);
  }
  if (!socket) throw new Error("Crest did not open its desktop WebUI");
  const settles = Date.now() + 30_000;
  await within(new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("Could not connect to the installed window"));
  }), settles, "The installed window did not accept a connection");
  const answers = new Map();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    answers.get(message.id)?.(message);
  };
  let sent = 0;
  const evaluate = expression => new Promise(resolve => {
    const id = ++sent;
    answers.set(id, resolve);
    socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
  });
  // The window's page may still be loading, or load again, when the target first lists: the
  // engine then answers with an error and no value, so ask again until it settles.
  let ready, detail;
  while (ready === undefined && Date.now() < settles) {
    const message = await within(evaluate(`(async () => {
      for (;;) {
        const failure = document.querySelector(".boot-failure");
        if (failure) return failure.textContent;
        if (document.querySelector(".setup-window, .browser-window")) return true;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    })()`), settles, "The installed interface did not respond").catch(error => ({ error: error.message }));
    const value = message.result?.result?.value;
    if (value === true || typeof value === "string") ready = value;
    else {
      detail = JSON.stringify(message.error ?? message.result?.exceptionDetails ?? message.result);
      await delay(500);
    }
  }
  if (ready !== true) throw new Error(`The installed interface failed to open: ${ready ?? detail ?? "it did not finish opening"}`);
  console.log("Installed Crest opened a core-backed window.");
} finally {
  socket?.close();
  if (browser.pid && browser.exitCode === null) {
    const stop = spawn("taskkill", ["/T", "/F", "/PID", String(browser.pid)], { stdio: "inherit" });
    await new Promise(resolve => stop.once("exit", resolve));
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

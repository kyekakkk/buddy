import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Locator,
  type Page,
} from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const root = resolve(import.meta.dirname, "..");
const webDir = join(root, "desktop", "out");
const electronDir = join(root, "desktop", "node_modules", "electron");
const wav = join(import.meta.dirname, "fixtures", "speech.wav");
const origin = "http://127.0.0.1:8080";
const demoSlowMo = process.env.BUDDY_E2E_DEMO === "1" ? 150 : 0;
const videoDir = process.env.BUDDY_E2E_VIDEO_DIR;

async function demoPause(): Promise<void> {
  if (demoSlowMo)
    await new Promise((resolvePause) => setTimeout(resolvePause, demoSlowMo));
}

async function closeBuddy(
  app: ElectronApplication | undefined,
  scenarioIds: string,
): Promise<void> {
  if (!app) return;
  const video = videoDir ? app.windows()[0]?.video() : undefined;
  await app.close();
  if (videoDir && video) {
    await video.saveAs(join(videoDir, `e2e-${scenarioIds}.webm`));
    await video.delete();
  }
}

function electronExecutable(): string {
  return process.platform === "darwin"
    ? join(electronDir, "dist", "Electron.app", "Contents", "MacOS", "Electron")
    : join(electronDir, "dist", "electron");
}

async function portIsFree(): Promise<boolean> {
  return new Promise((resolveFree) => {
    const socket = createConnection({ host: "127.0.0.1", port: 8080 });
    socket.once("connect", () => {
      socket.destroy();
      resolveFree(false);
    });
    socket.once("error", () => resolveFree(true));
  });
}

async function waitForHealth(): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${origin}/healthz`);
      if (response.ok) return;
    } catch {
      /* The process is still starting. */
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error("Go service did not become ready within 8 seconds");
}

async function stopProcess(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolveExit) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolveExit();
    }, 2_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveExit();
    });
  });
}

async function startGo(scratch: string): Promise<ChildProcess> {
  if (!(await portIsFree()))
    throw new Error("127.0.0.1:8080 is already in use");
  const binary = join(scratch, "buddy-server");
  execFileSync("go", ["build", "-tags", "e2e", "-o", binary, "."], {
    cwd: join(root, "server"),
    stdio: "pipe",
  });
  const child = spawn(binary, ["-web", webDir], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.setEncoding("utf8");
  try {
    await waitForHealth();
    return child;
  } catch (error) {
    await stopProcess(child);
    throw error;
  }
}

async function launchBuddy(userDataDir: string): Promise<ElectronApplication> {
  const app = await electron.launch({
    executablePath: electronExecutable(),
    slowMo: demoSlowMo,
    args: [
      join(root, "desktop"),
      "--enable-sandbox",
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      `--use-file-for-fake-audio-capture=${wav}`,
      `--user-data-dir=${userDataDir}`,
    ],
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: "0" },
    ...(videoDir
      ? { recordVideo: { dir: videoDir, size: { width: 1280, height: 720 } } }
      : {}),
  });
  const args = app.process().spawnargs;
  expect(args, "Electron must run with sandbox enabled").toContain(
    "--enable-sandbox",
  );
  expect(args.join(" ")).not.toMatch(/--(?:no|disable)-sandbox/);
  await demoPause();
  return app;
}

test("[SD-001][SD-002][SD-005] sends one voice turn after Space keyup through Go", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await expect(page).toHaveTitle("Buddy");
    await expect(
      page.getByText("Чтобы начать, скажите что-нибудь по-английски."),
    ).toBeVisible();

    await expect(
      page.getByText(
        "Перед первой отправкой запись и текст диалога будут переданы в Groq для обработки.",
      ),
    ).toBeVisible();
    await page.locator(".conversation").click({ position: { x: 12, y: 12 } });
    const turns: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/turns")) turns.push(request.method());
    });
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.waitForTimeout(150);
    expect(turns).toEqual([]);
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
    );
    await page.keyboard.up("Space");
    await response;
    expect(turns).toEqual(["POST"]);
    await expect(page.getByText("I like to practice English")).toBeVisible();
    await expect(page.getByText("That sounds great!")).toBeVisible();
    const conversationText = await page.locator(".conversation").innerText();
    expect(conversationText.indexOf("I like to practice English")).toBeLessThan(
      conversationText.indexOf("That sounds great!"),
    );
  } finally {
    await closeBuddy(app, "SD-001-SD-002-SD-005");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-006] sends ordered history on the second voice turn", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const requests: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/turns")) requests.push(request.method());
    });

    await page.locator(".conversation").click({ position: { x: 12, y: 12 } });
    const firstResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.keyboard.up("Space");
    await firstResponse;
    await expect(page.getByText("That sounds great!")).toBeVisible();

    const secondResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/turns") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.keyboard.up("Space");
    const secondResult = await secondResponse;

    expect(requests).toHaveLength(2);
    expect(await secondResult.headerValue("x-e2e-history")).toBe(
      JSON.stringify([
        { role: "user", text: "I like to practice English" },
        { role: "buddy", text: "That sounds great!" },
      ]),
    );
    await expect(
      page.getByText("I remember your English practice."),
    ).toBeVisible();
    await expect(page.getByText("I like to practice English")).toHaveCount(2);
    const conversationText = await page.locator(".conversation").innerText();
    expect(conversationText.indexOf("I like to practice English")).toBeLessThan(
      conversationText.indexOf("That sounds great!"),
    );
    expect(conversationText.indexOf("That sounds great!")).toBeLessThan(
      conversationText.indexOf("I remember your English practice."),
    );
  } finally {
    await closeBuddy(app, "SD-006");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-003] sends a non-empty recording from the screen button", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const turns: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/turns")) turns.push(request.method());
    });
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
    );
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await response;
    expect(turns).toEqual(["POST"]);
  } finally {
    await closeBuddy(app, "SD-003");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-004] rejects no-byte recording without POST", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.addInitScript(() => {
      class EmptyRecorder {
        state = "inactive";
        mimeType = "audio/webm";
        stream: MediaStream;
        onstop: (() => void) | null = null;
        constructor(stream: MediaStream) {
          this.stream = stream;
        }
        start() {
          this.state = "recording";
        }
        stop() {
          this.state = "inactive";
          this.onstop?.();
        }
      }
      (
        window as unknown as { MediaRecorder: typeof EmptyRecorder }
      ).MediaRecorder = EmptyRecorder;
    });
    await page.reload();
    const turns: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/turns")) turns.push(request.method());
    });
    await page.getByRole("button", { name: "Записать" }).click();
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(
      page.getByText("Не удалось записать звук. Попробуйте ещё раз."),
    ).toBeVisible();
    expect(turns).toEqual([]);
  } finally {
    await closeBuddy(app, "SD-004");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-007] retries the same failed turn without duplicating history", async () => {
  process.env.BUDDY_E2E_RETRY_SECOND = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const statuses: number[] = [];
    page.on("response", (response) => {
      if (response.url().endsWith("/v1/turns")) statuses.push(response.status());
    });
    const sendRecording = async () => {
      await page.locator(".conversation").click({ position: { x: 12, y: 12 } });
      await page.keyboard.down("Space");
      await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
      await page.keyboard.up("Space");
    };
    const transcript = page.getByText("I like to practice English", { exact: true });
    const firstReply = page.getByText("That sounds great!", { exact: true });
    await sendRecording();
    await expect(firstReply).toBeVisible();
    await sendRecording();
    const retry = page.getByRole("button", { name: "Повторить" });
    await expect(retry).toBeVisible();
    await expect(transcript).toHaveCount(2);
    await expect(firstReply).toBeVisible();
    await retry.click();
    // The Go fake only accepts the retry if the audio digest and parsed history match.
    await expect(page.getByText("I remember your English practice.", { exact: true })).toHaveCount(1);
    await expect(transcript).toHaveCount(2);
    await expect(firstReply).toHaveCount(1);
    expect(statuses).toEqual([200, 504, 200]);
  } finally {
    delete process.env.BUDDY_E2E_RETRY_SECOND;
    await closeBuddy(app, "SD-007");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-008] offers a new recording for an empty transcript", async () => {
  process.env.BUDDY_E2E_EMPTY_TRANSCRIPT = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    let posts = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/turns")) posts += 1;
    });
    await page.getByRole("button", { name: "Записать" }).click();
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(
      page.getByText("Не удалось разобрать запись. Запишите реплику заново."),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Записать заново" }),
    ).toBeVisible();
    await expect(page.locator(".message")).toHaveCount(0);
    expect(posts).toBe(1);
  } finally {
    delete process.env.BUDDY_E2E_EMPTY_TRANSCRIPT;
    await closeBuddy(app, "SD-008");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

async function sendOneVoiceTurn(page: Page): Promise<void> {
  const response = page.waitForResponse(
    (value) => value.url().endsWith("/v1/turns") && value.status() === 200,
  );
  await page.locator(".conversation").click({ position: { x: 12, y: 12 } });
  await page.keyboard.down("Space");
  await expect(
    page.getByRole("button", { name: "Остановить и отправить" }),
  ).toBeVisible();
  await page.keyboard.up("Space");
  await response;
}

async function copyMessage(
  app: ElectronApplication,
  page: Page,
  message: Locator,
): Promise<string> {
  await app.evaluate(({ clipboard }) => clipboard.clear());
  await message.getByRole("button", { name: "Копировать" }).click();
  let copied = "";
  await expect.poll(async () => {
    copied = await app.evaluate(({ clipboard }) => clipboard.readText());
    return copied;
  }).not.toBe("");
  return copied;
}

test("[SD-009] copies a user transcript as plain text", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await sendOneVoiceTurn(page);
    await expect(page.getByText("That sounds great!")).toBeVisible();

    const copied = await copyMessage(
      app,
      page,
      page.locator(".message.user").first(),
    );
    expect(copied).toBe("I like to practice English");
  } finally {
    await closeBuddy(app, "SD-009");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-010] copies a middle message without neighbours", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await sendOneVoiceTurn(page);
    await expect(page.getByText("That sounds great!")).toBeVisible();
    await sendOneVoiceTurn(page);
    await expect(
      page.getByText("I remember your English practice."),
    ).toBeVisible();

    const copied = await copyMessage(
      app,
      page,
      page.locator(".message").nth(1),
    );
    expect(copied).toBe("That sounds great!");
    expect(copied).not.toContain("I like to practice English");
    expect(copied).not.toContain("I remember your English practice.");
  } finally {
    await closeBuddy(app, "SD-010");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-011] copies a Buddy reply as plain text", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await sendOneVoiceTurn(page);
    await expect(page.getByText("That sounds great!")).toBeVisible();

    const copied = await copyMessage(
      app,
      page,
      page.locator(".message.buddy").first(),
    );
    expect(copied).toBe("That sounds great!");
  } finally {
    await closeBuddy(app, "SD-011");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("denial and early keyup leave recording inactive", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = async () => {
        throw new DOMException("denied", "NotAllowedError");
      };
    });
    await page.reload();
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.getByText(/Разрешите Buddy доступ/)).toBeVisible();
    await page.keyboard.down("Space");
    await page.keyboard.up("Space");
    await expect(page.getByRole("button", { name: "Записать" })).toBeVisible();
  } finally {
    if (app) await app.close();
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

async function stubSaveDialog(app: ElectronApplication, filePath: string): Promise<void> {
  await app.evaluate(({ dialog }, target) => {
    const state = globalThis as unknown as { savedDialogCalls: number; savedDefaultPaths: string[] };
    state.savedDialogCalls = 0;
    state.savedDefaultPaths = [];
    dialog.showSaveDialog = (async (...args: unknown[]) => {
      const options = (args.length > 1 ? args[1] : args[0]) as { defaultPath?: string } | undefined;
      state.savedDialogCalls += 1;
      state.savedDefaultPaths.push(options?.defaultPath ?? "");
      return { canceled: false, filePath: target };
    }) as typeof dialog.showSaveDialog;
  }, filePath);
}

async function savedDialogCalls(app: ElectronApplication): Promise<number> {
  return app.evaluate(() => (globalThis as unknown as { savedDialogCalls: number }).savedDialogCalls);
}

async function savedDefaultPaths(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(() => (globalThis as unknown as { savedDefaultPaths: string[] }).savedDefaultPaths);
}

test("[SD-012] exports the conversation as buddy-conversation.md in order", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const target = join(scratch, "buddy-conversation.md");
    await stubSaveDialog(app, target);
    await sendOneVoiceTurn(page);
    await expect(page.getByText("That sounds great!")).toBeVisible();
    await sendOneVoiceTurn(page);
    await expect(page.getByText("I remember your English practice.")).toBeVisible();

    await page.getByRole("button", { name: "Экспортировать разговор" }).click();
    await expect(page.getByText("Разговор сохранён.")).toBeVisible();
    expect(await savedDefaultPaths(app)).toEqual(["buddy-conversation.md"]);
    expect(await readFile(target, "utf8")).toBe(
      "Вы: I like to practice English\n\nBuddy: That sounds great!\n\nВы: I like to practice English\n\nBuddy: I remember your English practice.\n",
    );
  } finally {
    await closeBuddy(app, "SD-012");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-013] keeps Markdown symbols and authors in the exported file", async () => {
  process.env.BUDDY_E2E_MARKDOWN_REPLY = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const target = join(scratch, "buddy-conversation.md");
    await stubSaveDialog(app, target);
    await sendOneVoiceTurn(page);
    await expect(page.getByText("Use *bold*, _emphasis_ and # heading")).toBeVisible();

    await page.getByRole("button", { name: "Экспортировать разговор" }).click();
    await expect(page.getByText("Разговор сохранён.")).toBeVisible();
    expect(await readFile(target, "utf8")).toBe(
      "Вы: I like to practice English\n\nBuddy: Use *bold*, _emphasis_ and # heading\n",
    );
  } finally {
    delete process.env.BUDDY_E2E_MARKDOWN_REPLY;
    await closeBuddy(app, "SD-013");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-014] keeps export disabled for an empty conversation", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await stubSaveDialog(app, join(scratch, "buddy-conversation.md"));

    const exportButton = page.getByRole("button", { name: "Экспортировать разговор" });
    await expect(exportButton).toBeDisabled();
    expect(await savedDialogCalls(app)).toBe(0);
    await expect(page.locator(".message")).toHaveCount(0);
  } finally {
    await closeBuddy(app, "SD-014");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-015] exports only shown messages during a pending reply", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const target = join(scratch, "buddy-conversation.md");
    await stubSaveDialog(app, target);
    await sendOneVoiceTurn(page);
    await expect(page.getByText("That sounds great!")).toBeVisible();

    const exportButton = page.getByRole("button", { name: "Экспортировать разговор" });
    const expected = "Вы: I like to practice English\n\nBuddy: That sounds great!\n";

    await page.locator(".conversation").click({ position: { x: 12, y: 12 } });
    await page.keyboard.down("Space");
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await exportButton.click();
    await expect(page.getByText("Разговор сохранён.")).toBeVisible();
    expect(await readFile(target, "utf8")).toBe(expected);

    await page.route("**/v1/turns", async (route) => {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 1_500));
      await route.continue();
    });
    await page.keyboard.up("Space");
    await expect(page.getByText("Buddy готовит ответ")).toBeVisible();
    await rm(target, { force: true });
    await exportButton.click();
    await expect.poll(async () => readFile(target, "utf8").catch(() => "")).toBe(expected);
    await expect(page.getByText("Разговор сохранён.")).toBeVisible();
  } finally {
    await closeBuddy(app, "SD-015");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

const firstWarmup = "What did you do this morning?";
const secondWarmup = "What is your favorite way to spend a weekend?";

test("[SD-016] offers an English warmup question in an empty dialogue", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();

    await page.getByRole("button", { name: "Предложить тему" }).click();
    await expect(page.getByText(firstWarmup)).toBeVisible();
    await expect(page.getByRole("button", { name: "Записать" })).toBeEnabled();
    await expect(page.locator(".message")).toHaveCount(0);
  } finally {
    await closeBuddy(app, "SD-016");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-017] replaces the warmup question with a different one", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();

    await page.getByRole("button", { name: "Предложить тему" }).click();
    await expect(page.getByText(firstWarmup)).toBeVisible();
    await page.getByRole("button", { name: "Другой вопрос" }).click();
    await expect(page.getByText(secondWarmup)).toBeVisible();
    await expect(page.getByText(firstWarmup)).toHaveCount(0);
  } finally {
    await closeBuddy(app, "SD-017");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-018] records the user's own topic without choosing the warmup", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();

    await page.getByRole("button", { name: "Предложить тему" }).click();
    await expect(page.getByText(firstWarmup)).toBeVisible();
    await sendOneVoiceTurn(page);
    await expect(page.getByText("I like to practice English")).toBeVisible();
    await expect(page.locator(".message").filter({ hasText: firstWarmup })).toHaveCount(0);
  } finally {
    await closeBuddy(app, "SD-018");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

function micMeter(page: Page) {
  return page.getByRole("meter", { name: "Уровень микрофона" });
}

async function readMeter(page: Page): Promise<number> {
  return Number(await micMeter(page).getAttribute("aria-valuenow"));
}

async function installToneMic(page: Page): Promise<void> {
  await page.evaluate(() => {
    const holder = window as unknown as { __buddyGain: number; __buddyAmp?: GainNode };
    holder.__buddyGain = 0;
    navigator.mediaDevices.getUserMedia = async () => {
      const ctx = new AudioContext();
      const osc = ctx.createOscillator();
      const amp = ctx.createGain();
      amp.gain.value = holder.__buddyGain;
      const dest = ctx.createMediaStreamDestination();
      osc.frequency.value = 440;
      osc.connect(amp);
      amp.connect(dest);
      holder.__buddyAmp = amp;
      osc.start();
      if (ctx.state === "suspended") await ctx.resume();
      return dest.stream;
    };
  });
}

async function setToneGain(page: Page, gain: number): Promise<void> {
  await page.evaluate((volume) => {
    const holder = window as unknown as { __buddyGain: number; __buddyAmp?: GainNode };
    holder.__buddyGain = volume;
    if (holder.__buddyAmp) holder.__buddyAmp.gain.value = volume;
  }, gain);
}

test("[SD-019] shows a higher meter level for a louder take of the same tone", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installToneMic(page);
    await setToneGain(page, 0.04);
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await expect.poll(() => readMeter(page)).toBeGreaterThan(0);
    const quiet = await readMeter(page);
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(page.getByRole("button", { name: "Записать" })).toBeEnabled();

    await setToneGain(page, 0.45);
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await expect.poll(() => readMeter(page)).toBeGreaterThan(quiet + 25);
  } finally {
    await closeBuddy(app, "SD-019");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-020] meter falls in a pause and stays quiet when the mic is silent", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installToneMic(page);
    await setToneGain(page, 0.45);
    await page.getByRole("button", { name: "Записать" }).click();
    await expect.poll(() => readMeter(page)).toBeGreaterThan(25);
    await setToneGain(page, 0);
    await expect.poll(() => readMeter(page)).toBe(0);
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(page.getByRole("button", { name: "Записать" })).toBeEnabled();

    await setToneGain(page, 0);
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await expect.poll(() => readMeter(page)).toBe(0);
    await page.waitForTimeout(300);
    expect(await readMeter(page)).toBe(0);
  } finally {
    await closeBuddy(app, "SD-020");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-021] returns the meter to inactive after recording stops", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await expect(micMeter(page)).not.toHaveClass(/live/);
    await expect(micMeter(page)).toHaveAttribute("aria-valuenow", "0");
    await installToneMic(page);
    await setToneGain(page, 0.45);
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(micMeter(page)).toHaveClass(/live/);
    await expect.poll(() => readMeter(page)).toBeGreaterThan(25);
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(micMeter(page)).not.toHaveClass(/live/);
    await expect(micMeter(page)).toHaveAttribute("aria-valuenow", "0");
  } finally {
    await closeBuddy(app, "SD-021");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

async function installTwoMics(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const inputs = [
      { deviceId: "built-in", kind: "audioinput", label: "Встроенный микрофон", groupId: "a", toJSON() { return this; } },
      { deviceId: "headset", kind: "audioinput", label: "Гарнитура", groupId: "b", toJSON() { return this; } },
    ];
    navigator.mediaDevices.enumerateDevices = async () => inputs as unknown as MediaDeviceInfo[];
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const audio = constraints?.audio;
      const device = audio && typeof audio === "object" ? audio.deviceId : undefined;
      const requested = device && typeof device === "object" && "exact" in device ? String(device.exact ?? "") : "";
      (window as unknown as { __lastMic: string }).__lastMic = requested;
      const ctx = new AudioContext();
      const osc = ctx.createOscillator();
      const amp = ctx.createGain();
      amp.gain.value = requested === "headset" ? 0.04 : 0.45;
      const dest = ctx.createMediaStreamDestination();
      osc.frequency.value = 440;
      osc.connect(amp);
      amp.connect(dest);
      osc.start();
      if (ctx.state === "suspended") await ctx.resume();
      return dest.stream;
    };
  });
  await page.reload();
}

async function lastMic(page: Page): Promise<string> {
  return page.evaluate(() => (window as unknown as { __lastMic?: string }).__lastMic ?? "");
}

test("[SD-022] lists the built-in mic and headset with the current choice", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installTwoMics(page);
    const picker = page.getByRole("combobox", { name: "Микрофон" });
    await expect(picker.getByRole("option", { name: "Встроенный микрофон" })).toHaveCount(1);
    await expect(picker.getByRole("option", { name: "Гарнитура" })).toHaveCount(1);
    await expect(picker).toHaveValue("built-in");
  } finally {
    await closeBuddy(app, "SD-022");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-023] meter follows the selected mic and the next take uses the new one", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installTwoMics(page);
    const picker = page.getByRole("combobox", { name: "Микрофон" });
    await expect(picker).toHaveValue("built-in");
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await expect.poll(() => readMeter(page)).toBeGreaterThan(25);
    const builtIn = await readMeter(page);
    expect(await lastMic(page)).toBe("built-in");
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(page.getByRole("button", { name: "Записать" })).toBeEnabled();

    await picker.selectOption("headset");
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    expect(await lastMic(page)).toBe("headset");
    await expect.poll(() => readMeter(page)).toBeLessThan(builtIn - 25);
  } finally {
    await closeBuddy(app, "SD-023");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

const richReply = "Practising English invites a wider palette of expression: nuanced anecdotes, precise idioms, and carefully layered observations.";

test("[SD-024] switches speech complexity without clearing history", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await sendOneVoiceTurn(page);
    await expect(page.getByText("That sounds great!")).toBeVisible();
    const before = await page.locator(".message p").allTextContents();

    await page.getByRole("button", { name: "Сложная" }).click();
    await expect(page.getByRole("button", { name: "Сложная" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".message p")).toHaveText(before);
    await page.getByRole("button", { name: "Простая" }).click();
    await expect(page.getByRole("button", { name: "Простая" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".message p")).toHaveText(before);
  } finally {
    await closeBuddy(app, "SD-024");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-025] answers the same line simply or with richer vocabulary", async () => {
  test.setTimeout(90_000);
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await sendOneVoiceTurn(page);
    await expect(page.getByText("That sounds great!")).toBeVisible();
    await page.getByRole("button", { name: "Сложная" }).click();
    await sendOneVoiceTurn(page);
    await expect(page.getByText(richReply)).toBeVisible();
    await expect(page.getByText("I like to practice English")).toHaveCount(2);
    expect(richReply.length).toBeGreaterThan("That sounds great!".length);
    expect(richReply).toContain("nuanced");
  } finally {
    await closeBuddy(app, "SD-025");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-026] shows one live draft while recording with the button", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Записать" }).click();
    const draft = page.locator(".draft p");
    await expect(draft).toHaveText("I like too");
    await expect(draft).toHaveText("I like to practice");
    await expect(page.locator(".draft")).toHaveCount(1);
    await expect(page.locator(".message")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
  } finally {
    await closeBuddy(app, "SD-026");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-027] keeps a pause in the draft and replaces it only after stop", async () => {
  test.setTimeout(60_000);
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    let releaseTurn: () => void = () => undefined;
    const gate = new Promise<void>((resolveGate) => {
      releaseTurn = resolveGate;
    });
    await page.route("**/v1/turns", async (route) => {
      await gate;
      await route.continue();
    });
    const turns: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/turns")) turns.push(request.method());
    });
    await page.locator(".conversation").click({ position: { x: 12, y: 12 } });
    await page.keyboard.down("Space");
    await expect(page.locator(".draft p")).toHaveText("I like too");
    await page.waitForTimeout(800);
    expect(turns).toEqual([]);
    await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
    await page.keyboard.up("Space");
    await expect(page.getByText("Buddy готовит ответ")).toBeVisible();
    await expect(page.locator(".draft")).toHaveCount(1);
    await expect(page.locator(".message")).toHaveCount(0);
    releaseTurn();
    await expect(page.locator(".message.user p")).toHaveText("I like to practice English");
    await expect(page.locator(".draft")).toHaveCount(0);
    await expect(page.getByText("That sounds great!")).toHaveCount(1);
  } finally {
    await closeBuddy(app, "SD-027");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-028] drops the draft when recording is cancelled", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    let turns = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/turns")) turns += 1;
    });
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.locator(".draft p")).toHaveText("I like too");
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await expect(page.locator(".draft")).toHaveCount(0);
    await expect(page.locator(".message")).toHaveCount(0);
    await expect(page.getByText("That sounds great!")).toHaveCount(0);
    await expect(page.getByText("Запись отменена: окно Buddy больше не активно.")).toBeVisible();
    expect(turns).toBe(0);
  } finally {
    await closeBuddy(app, "SD-028");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-029] keeps the transcript when reply generation fails", async () => {
  test.setTimeout(60_000);
  process.env.BUDDY_E2E_RETRY_SECOND = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const sendRecording = async () => {
      await page.locator(".conversation").click({ position: { x: 12, y: 12 } });
      await page.keyboard.down("Space");
      await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
      await page.keyboard.up("Space");
    };
    await sendRecording();
    await expect(page.getByText("That sounds great!")).toBeVisible();
    await sendRecording();
    const transcript = page.getByText("I like to practice English", { exact: true });
    const retry = page.getByRole("button", { name: "Повторить" });
    await expect(retry).toBeVisible();
    await expect(transcript).toHaveCount(2);
    await expect(page.getByRole("button", { name: "Записать" })).toBeVisible();
    await retry.click();
    await expect(page.getByText("I remember your English practice.", { exact: true })).toHaveCount(1);
    await expect(transcript).toHaveCount(2);
  } finally {
    delete process.env.BUDDY_E2E_RETRY_SECOND;
    await closeBuddy(app, "SD-029");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-030] lists interlocutors and keeps history when switching", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await expect(page.getByRole("button", { name: "Бариста" })).toContainText("Принимает заказ в кофейне");
    await expect(page.getByRole("button", { name: "Преподаватель" })).toContainText("Помогает отработать фразу");
    const portraits = await page.locator(".partners img").evaluateAll((images) => images.map((image) => image.getAttribute("src")));
    expect(new Set(portraits).size).toBe(portraits.length);
    expect(portraits.length).toBeGreaterThanOrEqual(2);
    await sendOneVoiceTurn(page);
    await expect(page.getByText("That sounds great!")).toBeVisible();
    const before = await page.locator(".message p").allTextContents();
    await page.getByRole("button", { name: "Преподаватель" }).click();
    await expect(page.getByRole("button", { name: "Преподаватель" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".message p")).toHaveText(before);
  } finally {
    await closeBuddy(app, "SD-030");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-031] shows the chosen interlocutor name and avatar in the dialogue", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Бариста" }).click();
    await sendOneVoiceTurn(page);
    const reply = page.locator(".message.buddy");
    await expect(reply.locator(".label")).toHaveText("Бариста");
    await expect(reply.locator("img")).toHaveAttribute("src", "/partners/barista.svg");
  } finally {
    await closeBuddy(app, "SD-031");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-032] answers the same line as a barista or a teacher", async () => {
  test.setTimeout(60_000);
  process.env.BUDDY_E2E_TRANSCRIPT = "Let's practise ordering coffee";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Бариста" }).click();
    await sendOneVoiceTurn(page);
    await expect(page.getByText("Let's practise ordering coffee", { exact: true })).toBeVisible();
    await expect(page.getByText("What size coffee would you like?", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Преподаватель" }).click();
    await sendOneVoiceTurn(page);
    await expect(page.getByText("Let's practise that phrase: I'd like a coffee, please.", { exact: true })).toBeVisible();
    await expect(page.getByText("What size coffee would you like?", { exact: true })).toHaveCount(1);
    await expect(page.getByText("Let's practise ordering coffee", { exact: true })).toHaveCount(2);
  } finally {
    delete process.env.BUDDY_E2E_TRANSCRIPT;
    await closeBuddy(app, "SD-032");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

async function installReplyVoice(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const log = { spoken: [] as string[], cancels: 0 };
    const target = window as unknown as {
      __buddyVoiceLog: { spoken: string[]; cancels: number };
      __buddyVoice: { speak(text: string, onend: () => void): void; cancel(): void };
    };
    target.__buddyVoiceLog = log;
    target.__buddyVoice = {
      speak(text) {
        log.spoken.push(text);
      },
      cancel() {
        log.cancels += 1;
      },
    };
  });
  await page.reload();
}

function voiceLog(page: Page): Promise<{ spoken: string[]; cancels: number }> {
  return page.evaluate(() => (window as unknown as { __buddyVoiceLog: { spoken: string[]; cancels: number } }).__buddyVoiceLog);
}

test("[SD-033] speaks the shown reply and keeps the text", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installReplyVoice(page);
    await sendOneVoiceTurn(page);
    await expect(page.getByText("That sounds great!")).toBeVisible();
    await page.getByRole("button", { name: "Озвучить", exact: true }).click();
    await expect.poll(async () => (await voiceLog(page)).spoken).toEqual(["That sounds great!"]);
    await expect(page.locator(".message.buddy p")).toHaveText("That sounds great!");
  } finally {
    await closeBuddy(app, "SD-033");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-034] stops playback and starts it again from the beginning", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installReplyVoice(page);
    await sendOneVoiceTurn(page);
    await expect(page.getByText("That sounds great!")).toBeVisible();
    const speak = page.getByRole("button", { name: "Озвучить", exact: true });
    await speak.click();
    await page.getByRole("button", { name: "Остановить", exact: true }).click();
    await speak.click();
    await expect.poll(async () => (await voiceLog(page)).spoken).toEqual(["That sounds great!", "That sounds great!"]);
    expect((await voiceLog(page)).cancels).toBeGreaterThan(0);
  } finally {
    await closeBuddy(app, "SD-034");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-035] keeps Buddy's voice out of the next transcript", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await installReplyVoice(page);
    await sendOneVoiceTurn(page);
    await expect(page.getByText("That sounds great!")).toBeVisible();
    await page.getByRole("button", { name: "Озвучить", exact: true }).click();
    const cancels = (await voiceLog(page)).cancels;
    await page.getByRole("button", { name: "Записать" }).click();
    await expect.poll(async () => (await voiceLog(page)).cancels).toBeGreaterThan(cancels);
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(page.locator(".message.user p").last()).toHaveText("I like to practice English");
    await expect(page.locator(".message.user", { hasText: "That sounds great!" })).toHaveCount(0);
  } finally {
    await closeBuddy(app, "SD-035");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

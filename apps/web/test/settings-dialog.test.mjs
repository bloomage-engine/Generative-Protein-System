/**
 * The settings dialog: the status-bar gear opens it, the Model tab edits the
 * runtime's OWN model config (provider → models → default), and adding a
 * provider goes through the collapsed "+ Add model provider" form. Opening the
 * dialog must not remount the runtime owner (it lives in the StatusBar, not in
 * `SessionView`), which the transcript marker check covers.
 *
 * Prereq: `npm run build -w @gps/transport-client`. Needs a Chromium
 * (SKIPs without one).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  HISTORY_MARKER,
  findChromium,
  freePort,
  killTree,
  newWorkbenchPage,
  mockRecordSurface,
  mockWorkbenchSurfaces,
  startWebServer,
  waitForServer,
  warmWorkbench,
} from "./harness.mjs";

const SETTINGS = {
  plugins: {},
  agent: {},
  subagents: {},
  thread: {},
  hpc: { endpoints: [] },
  runtime: "dsh",
  settingsPath: "/tmp/settings.json",
};

const MODELS = {
  providers: [
    {
      id: "deepseek-official",
      name: "DeepSeek",
      kind: "official",
      configured: true,
      apiKeyConfigured: true,
      models: [
        { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash" },
        { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
      ],
    },
    {
      id: "openai",
      name: "OpenAI",
      kind: "catalog",
      configured: false,
      apiKeyConfigured: false,
      models: [{ id: "gpt-4", name: "GPT-4" }],
    },
  ],
  active: { provider: "deepseek-official", model: "deepseek-v4-flash" },
  diagnostics: [],
};

test(
  "the gear opens Settings, a model can be selected, and a provider can be added",
  { timeout: 240_000 },
  async (t) => {
    const executablePath = findChromium();
    if (!executablePath) {
      t.skip("no Chromium found — set PLAYWRIGHT_CHROMIUM_EXECUTABLE or install one");
      return;
    }

    const port = await freePort();
    const server = startWebServer(port);
    let browser;
    try {
      await waitForServer(`http://localhost:${port}`, 120_000);
      await warmWorkbench(`http://localhost:${port}`);

      const { chromium } = await import("playwright-core");
      browser = await chromium.launch({ executablePath });
      const page = await newWorkbenchPage(browser);

      await mockWorkbenchSurfaces(page);
      await mockRecordSurface(page);
      const selections = [];
      const saves = [];
      await page.route("**/api/settings", (route) => route.fulfill({ json: SETTINGS }));
      await page.route("**/api/models/active", async (route) => {
        selections.push(route.request().postDataJSON());
        return route.fulfill({ json: MODELS });
      });
      await page.route("**/api/models/providers", async (route) => {
        saves.push(route.request().postDataJSON());
        return route.fulfill({ json: MODELS });
      });
      await page.route("**/api/models/discover", (route) =>
        route.fulfill({ json: { models: [{ id: "gpt-4", name: "GPT-4" }] } }),
      );
      await page.route("**/api/models", (route) => route.fulfill({ json: MODELS }));

      await page.goto(`http://localhost:${port}/projects/p1/sessions/s1`, {
        waitUntil: "domcontentloaded",
      });
      await page.getByText(HISTORY_MARKER).waitFor({ timeout: 30_000 });

      await page.getByRole("button", { name: "Settings" }).click();
      await page.getByRole("dialog").waitFor({ timeout: 10_000 });
      await page.getByText("DeepSeek", { exact: true }).first().waitFor({ timeout: 10_000 });
      await page.getByText(/Default: DeepSeek/).waitFor({ timeout: 10_000 });

      await page.getByLabel("Use DeepSeek / deepseek-v4-pro").check();
      await page.waitForTimeout(200);
      assert.deepEqual(selections[0], {
        provider: "deepseek-official",
        model: "deepseek-v4-pro",
      });

      await page.getByRole("button", { name: "Add model provider" }).click();
      await page.getByLabel("Provider", { exact: true }).selectOption("openai");
      await page.getByLabel(/API key/).fill("sk-test");
      await page.getByRole("button", { name: "Add provider" }).click();
      await page.waitForTimeout(200);
      assert.deepEqual(saves[0], { provider: "openai", apiKey: "sk-test" });

      await page.getByRole("button", { name: "Close" }).click();
      assert.equal(await page.getByText(HISTORY_MARKER).count(), 1, "the transcript survived the dialog");
    } finally {
      if (browser) await browser.close();
      killTree(server.child, port);
    }
  },
);

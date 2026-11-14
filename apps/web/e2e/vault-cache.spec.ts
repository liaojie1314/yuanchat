import { test, expect } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve, extname } from "node:path";
import { build } from "vite";

type VaultTestApi = typeof import("../src/vault/legacyCache") &
  typeof import("../../../packages/shared/src/vault/legacySources") &
  typeof import("../../../packages/shared/src/vault/migration") &
  Pick<typeof import("../../../packages/shared/src/vault/runtime"), "createVaultRuntime"> &
  Pick<typeof import("../../../packages/shared/src/vault/codec"), "deriveVaultScope">;
declare global {
  interface Window {
    vaultTest: VaultTestApi;
  }
}

let server: Server;
let origin: string;

// 独立同源测试站点只加载迁移能力，不挂真实账号、聊天 bootstrap 或 MSW。
test.beforeAll(async () => {
  const root = resolve(process.cwd(), "../..");
  const bundled = await build({
    configFile: false,
    logLevel: "error",
    define: { __APP_VERSION__: '"vault-test"' },
    plugins: [
      {
        name: "vault-test-entry",
        resolveId: (id) => (id === "vault-test-entry" ? id : undefined),
        load: (id) =>
          id === "vault-test-entry"
            ? `
      import * as cache from ${JSON.stringify(resolve(root, "apps/web/src/vault/legacyCache.ts"))};
      import * as sources from ${JSON.stringify(resolve(root, "packages/shared/src/vault/legacySources.ts"))};
      import * as migration from ${JSON.stringify(resolve(root, "packages/shared/src/vault/migration.ts"))};
      import {createVaultRuntime} from ${JSON.stringify(resolve(root, "packages/shared/src/vault/runtime.ts"))};
      import {deriveVaultScope} from ${JSON.stringify(resolve(root, "packages/shared/src/vault/codec.ts"))};
      window.vaultTest = {...cache,...sources,...migration,createVaultRuntime,deriveVaultScope};
    `
            : undefined,
      },
    ],
    build: {
      write: false,
      target: "es2019",
      minify: false,
      rollupOptions: { input: "vault-test-entry", output: { inlineDynamicImports: true } },
    },
  });
  const outputs = Array.isArray(bundled)
    ? bundled[0].output
    : "output" in bundled
      ? bundled.output
      : [];
  const script = outputs.find((item) => item.type === "chunk");
  if (!script || script.type !== "chunk") throw new Error("missing vault test bundle");
  server = createServer((request, response) => {
    void (async () => {
      const path = new URL(request.url!, "http://test").pathname;
      if (path === "/api/v1/vault-test") {
        response.setHeader("Content-Type", "text/html");
        response.end('<!doctype html><script type="module" src="/harness.js"></script>');
        return;
      }
      if (path === "/harness.js") {
        response.setHeader("Content-Type", "application/javascript");
        response.end(script.code);
        return;
      }
      if (path === "/api/v1/private") {
        response.setHeader("Cache-Control", "no-store");
        response.end("private network response");
        return;
      }
      const file = resolve(root, "apps/web/dist", "." + path);
      if (!file.startsWith(resolve(root, "apps/web/dist") + "/")) {
        response.writeHead(403).end();
        return;
      }
      response.setHeader(
        "Content-Type",
        extname(file) === ".js"
          ? "application/javascript"
          : extname(file) === ".html"
            ? "text/html"
            : "application/octet-stream",
      );
      response.end(await readFile(file));
    })().catch(() => response.writeHead(404).end());
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
test.afterAll(async () => {
  await new Promise<void>((done, reject) =>
    server.close((error) => (error ? reject(error) : done())),
  );
});

// 页面函数通过实际打包能力运行，测试返回值不包含用户或真实密钥。
test("生产 SW 保留旧源、不再缓存 API，大响应认证封存后才删除", async ({ page }) => {
  await page.goto(origin + "/api/v1/vault-test");
  await page.waitForFunction(() => "vaultTest" in window);
  const result = await page.evaluate(async () => {
    const api = window.vaultTest;
    const original = new Uint8Array(4 * 1024 * 1024 + 7).fill(72);
    const cache = await caches.open("yuanchat-api-get");
    await cache.put(
      "/api/v1/old",
      new Response(original, {
        status: 201,
        statusText: "Created",
        headers: { "Content-Type": "application/octet-stream", "X-Old": "kept" },
      }),
    );
    api.installVaultClientHandshake();
    await navigator.serviceWorker.register("/service-worker.js");
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller)
      await new Promise<void>((resolve) =>
        navigator.serviceWorker.addEventListener("controllerchange", () => resolve(), {
          once: true,
        }),
      );
    await api.checkVaultWebClients();
    const before = await cache.match("/api/v1/old");
    await fetch("/api/v1/private");
    const bypass = await cache.match("/api/v1/private");
    api.setLegacyCacheSource(api.legacyApiCache);
    const scope = await api.deriveVaultScope(location.origin + "/api/v1", "vault-cache-fixture");
    const runtime = api.createVaultRuntime();
    const decisions = [
      { sourceId: api.legacySourceId(scope, "api-cache"), action: "archive" as const },
    ];
    const ctx = await api.prepareLegacyMigration(
      runtime,
      scope,
      "test-session",
      decisions,
      { oldWritersClosed: true },
      "fixture-password",
    );
    let verifiedBeforeDelete = false;
    api.setMigrationCheckpointForTests(async (stage: string) => {
      if (stage === "before-source-delete")
        verifiedBeforeDelete =
          (await (await cache.match("/api/v1/old"))!.arrayBuffer()).byteLength === original.length;
    });
    const report = await api.migrateLegacySources(ctx, decisions);
    runtime.close();
    return {
      preserved: before?.status === 201,
      bypass: !bypass,
      verifiedBeforeDelete,
      report,
      remaining: (await cache.keys()).length,
    };
  });
  expect(result).toEqual({
    preserved: true,
    bypass: true,
    verifiedBeforeDelete: true,
    report: { complete: true, remainingSourceIds: [] },
    remaining: 0,
  });
});

test("同 scope 的不响应旧页面阻止迁移，关闭后握手成功", async ({ page, context }) => {
  await page.goto(origin + "/api/v1/vault-test");
  await page.waitForFunction(() => "vaultTest" in window);
  await page.evaluate(async () => {
    const api = window.vaultTest;
    api.installVaultClientHandshake();
    await navigator.serviceWorker.register("/service-worker.js");
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller)
      await new Promise<void>((resolve) =>
        navigator.serviceWorker.addEventListener("controllerchange", () => resolve(), {
          once: true,
        }),
      );
  });
  const legacy = await context.newPage();
  await legacy.goto(origin + "/api/v1/vault-test");
  expect(
    await page.evaluate(async () => {
      try {
        await window.vaultTest.checkVaultWebClients();
        return "allowed";
      } catch (error) {
        return (error as { code: string }).code;
      }
    }),
  ).toBe("busy");
  await legacy.close();
  expect(
    await page.evaluate(async () => {
      await window.vaultTest.checkVaultWebClients();
      return true;
    }),
  ).toBe(true);
});

test("源 Response 在检查后变化时保持新源并报冲突", async ({ page }) => {
  await page.goto(origin + "/api/v1/vault-test");
  await page.waitForFunction(() => "vaultTest" in window);
  const result = await page.evaluate(async () => {
    const api = window.vaultTest;
    const cache = await caches.open("yuanchat-api-get");
    await cache.put("/api/v1/changed", new Response("old"));
    const iterator = api.legacyApiCache.entries();
    const entry = (await iterator.next()).value;
    await cache.put("/api/v1/changed", new Response("new"));
    let code = "";
    try {
      await api.legacyApiCache.remove(entry, {
        check: async () => undefined,
        assertCurrent: () => undefined,
      });
    } catch (error) {
      code = (error as { code: string }).code;
    }
    return { code, body: await (await cache.match("/api/v1/changed"))!.text() };
  });
  expect(result).toEqual({ code: "conflict", body: "new" });
});

for (const operation of ["lock", "retire"] as const) {
  test(`实际 CacheStorage 快照 await 期间 ${operation} 后保留源并可恢复`, async ({ page }) => {
    await page.goto(origin + "/api/v1/vault-test");
    await page.waitForFunction(() => "vaultTest" in window);
    const result = await page.evaluate(async (operation) => {
      const api = window.vaultTest;
      const cache = await caches.open("yuanchat-api-get");
      await cache.put("/api/v1/interrupted", new Response("source to preserve"));
      api.setLegacyCacheSource(api.legacyApiCache);
      const scope = await api.deriveVaultScope(location.origin + "/api", "interrupted");
      const runtime = api.createVaultRuntime();
      const decisions = [
        { sourceId: api.legacySourceId(scope, "api-cache"), action: "archive" as const },
      ];
      const ctx = await api.prepareLegacyMigration(
        runtime,
        scope,
        "old",
        decisions,
        { oldWritersClosed: true },
        "fixture-password",
      );
      let armed = false;
      let interrupted = false;
      let deletes = 0;
      const read = Response.prototype.arrayBuffer;
      const remove = Cache.prototype.delete;
      Response.prototype.arrayBuffer = async function () {
        const value = await read.call(this);
        if (armed && !interrupted) {
          interrupted = true;
          if (operation === "lock") await runtime.lockVault();
          else await runtime.endVaultSession(ctx);
        }
        return value;
      };
      Cache.prototype.delete = function (...args) {
        deletes++;
        return remove.apply(this, args);
      };
      api.setMigrationCheckpointForTests((stage) => {
        if (stage === "before-source-delete") armed = true;
      });
      let code = "";
      try {
        await api.migrateLegacySources(ctx, decisions);
      } catch (error) {
        code = (error as { code: string }).code;
      } finally {
        Response.prototype.arrayBuffer = read;
        Cache.prototype.delete = remove;
        api.setMigrationCheckpointForTests();
      }
      const body = await (await cache.match("/api/v1/interrupted"))!.text();
      const next = await api.prepareLegacyMigration(
        runtime,
        scope,
        "new",
        decisions,
        { oldWritersClosed: true },
        "fixture-password",
      );
      const complete = (await api.migrateLegacySources(next, decisions)).complete;
      runtime.close();
      return { code, interrupted, deletes, body, complete, remaining: (await cache.keys()).length };
    }, operation);
    expect(result).toEqual({
      code: "stale",
      interrupted: true,
      deletes: 0,
      body: "source to preserve",
      complete: true,
      remaining: 0,
    });
  });
}

for (const interrupt of [false, true]) {
  test(`目录 capability 保留身份，退休恢复=${interrupt}，原路径不作为公开元数据`, async ({
    page,
  }) => {
    await page.goto(origin + "/api/v1/vault-test");
    await page.waitForFunction(() => "vaultTest" in window);
    const result = await page.evaluate(async (interrupt) => {
      const api = window.vaultTest;
      const root = await navigator.storage.getDirectory();
      const parentA = await root.getDirectoryHandle("a", { create: true });
      const parentB = await root.getDirectoryHandle("b", { create: true });
      const directory = await parentA.getDirectoryHandle("same-name", { create: true });
      const otherDirectory = await parentB.getDirectoryHandle("same-name", { create: true });
      const scope = await api.deriveVaultScope(location.origin + "/api", "capability");
      const file = await directory.getFileHandle("private-name.txt", { create: true });
      const key = 'download-file:"https://private.test":/private-name.txt';
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const r = indexedDB.open("yuanchat-l1-capability", 1);
        r.onupgradeneeded = () => {
          for (const [store, keyPath] of [
            ["conversations", "id"],
            ["messages", "id"],
            ["outbox", "clientMsgId"],
            ["media", "objectKey"],
            ["meta", "key"],
          ])
            r.result.createObjectStore(store, { keyPath });
        };
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("meta", "readwrite");
        tx.objectStore("meta").put({
          key,
          value: { directory, file, name: "private-name.txt", path: "/private-name.txt" },
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      const iterator = api.legacyEntries(scope, "l1");
      const original = (await iterator.next()).value!;
      await iterator.return();
      const replaceDirectory = (handle: FileSystemDirectoryHandle) =>
        new Promise<void>((resolve, reject) => {
          const tx = db.transaction("meta", "readwrite");
          tx.objectStore("meta").put({
            key,
            value: { directory: handle, file, name: "private-name.txt", path: "/private-name.txt" },
          });
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
      await replaceDirectory(otherDirectory);
      let swapRefused = false;
      try {
        await api.removeLegacyEntry(scope, "l1", original, {
          check: async () => undefined,
          assertCurrent: () => undefined,
        });
      } catch (error) {
        swapRefused = (error as { code: string }).code === "conflict";
      }
      await replaceDirectory(directory);
      db.close();
      const runtime = api.createVaultRuntime();
      const decisions = [{ sourceId: api.legacySourceId(scope, "l1"), action: "import" as const }];
      let ctx = await api.prepareLegacyMigration(
        runtime,
        scope,
        "session",
        decisions,
        { oldWritersClosed: true },
        "fixture-password",
      );
      if (interrupt) {
        api.setMigrationCheckpointForTests(async (stage) => {
          if (stage === "before-source-delete") await runtime.endVaultSession(ctx);
        });
        let code = "";
        try {
          await api.migrateLegacySources(ctx, decisions);
        } catch (error) {
          code = (error as { code: string }).code;
        }
        if (code !== "stale") throw new Error("retirement did not stop source deletion");
        api.setMigrationCheckpointForTests();
        ctx = await api.prepareLegacyMigration(
          runtime,
          scope,
          "new-session",
          decisions,
          { oldWritersClosed: true },
          "fixture-password",
        );
      }
      const report = await api.migrateLegacySources(ctx, decisions);
      const target = await new Promise<IDBDatabase>((resolve, reject) => {
        const r = indexedDB.open(`yuanchat-vault-v1:${ctx.serverScope}:${ctx.userId}`);
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      const rows = await new Promise<Array<{ key: string; handle: FileSystemDirectoryHandle }>>(
        (resolve, reject) => {
          const r = target.transaction("capabilities").objectStore("capabilities").getAll();
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        },
      );
      const raw = await new Promise<unknown[]>((resolve, reject) => {
        const r = target.transaction("meta").objectStore("meta").getAll();
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      target.close();
      runtime.close();
      return {
        complete: report.complete,
        swapRefused,
        capabilities: rows.length,
        same: await rows[0].handle.isSameEntry(directory),
        leaked: JSON.stringify(raw).includes("private-name"),
      };
    }, interrupt);
    expect(result).toEqual({
      complete: true,
      swapRefused: true,
      capabilities: 1,
      same: true,
      leaked: false,
    });
  });
}

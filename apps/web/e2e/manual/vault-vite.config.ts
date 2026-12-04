import { createRequire } from "node:module";
import { dirname } from "node:path";
import { defineConfig, mergeConfig } from "vite";
import appConfig from "../../vite.config";

const require = createRequire(import.meta.url);

// 验收适配器访问共享包内部模块，路径映射仅由显式启动的验收服务加载。
export default defineConfig({
  ...mergeConfig(appConfig, {
    cacheDir: "node_modules/.vite-vault-qa",
    resolve: { alias: { "@vault-test": dirname(require.resolve("@yuanchat/shared")) } },
  }),
  // Vite 的配置合并会跳过 null；在合并之后关闭监听与热重载。
  server: { ...appConfig.server, watch: null, hmr: false },
});

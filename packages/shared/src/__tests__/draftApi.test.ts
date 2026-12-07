import { afterAll, beforeAll, expect, it } from "vitest";
import { setupServer } from "msw/node";
import { apiGet } from "../api/client";
import { fetchDraft, putDraft } from "../api/drafts";
import { handlers } from "../mocks/handlers";

const server = setupServer(...handlers);

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => server.close());

it("草稿 Mock 具有空态、条件写、错误与显式加载", async () => {
  const id = "draft-api-fixture";
  const endpoint = "/api/v1/conversations/" + id + "/draft";
  const empty = await fetchDraft(id);
  expect(empty).toMatchObject({ text: "", revision: 0, cloudAllowed: true });
  const saved = await putDraft(id, empty, "测试草稿");
  expect(saved).toMatchObject({ text: "测试草稿", revision: 1 });
  await expect(fetchDraft(id)).resolves.toMatchObject(saved);
  await expect(putDraft(id, empty, "旧写入")).rejects.toMatchObject({ code: 409 });
  await expect(apiGet(endpoint + "?scenario=error")).rejects.toMatchObject({ code: 500 });
  await expect(apiGet(endpoint + "?scenario=empty")).resolves.toMatchObject({
    text: "",
    revision: 0,
  });

  const started = performance.now();
  await expect(apiGet(endpoint + "?scenario=slow")).resolves.toMatchObject({
    text: "测试草稿",
    revision: 1,
  });
  expect(performance.now() - started).toBeGreaterThanOrEqual(900);
});

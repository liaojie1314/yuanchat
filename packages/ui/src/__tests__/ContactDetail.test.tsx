import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { useContactStore } from "@yuanchat/shared";
import { ContactDetail } from "../contacts/ContactDetail";
import { UserProfileView } from "../contacts/UserProfileView";
import type { Friend, PublicProfile } from "@yuanchat/shared";
import { closeUiVault, readyUiVault } from "./vaultFixture";

// fetchPublicProfile 返回固定资料，断言信息卡渲染签名 / 性别
const PROFILE: PublicProfile = {
  id: "f1",
  nickname: "阿建",
  avatarUrl: null,
  shortId: 88888,
  bio: "热爱开源",
  gender: 1,
  statusEmoji: "",
  statusText: "",
};

const fetchPublicProfile = vi.fn(async () => PROFILE);

vi.mock("@yuanchat/shared", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@yuanchat/shared")>();
  return {
    ...mod,
    isMockEnabled: () => false,
  };
});

vi.mock("../../../shared/src/api/users", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../shared/src/api/users")>()),
  fetchPublicProfile: () => fetchPublicProfile(),
}));

const FRIEND: Friend = {
  id: "f1",
  nickname: "阿建",
  avatarUrl: null,
  shortId: 88888,
  conversationId: "c1",
};

// jsdom 默认 locale 为 en-US，所有 t() 文案断言使用英文
describe("ContactDetail", () => {
  beforeEach(async () => {
    await readyUiVault("contact-detail-self", "contact-detail-session");
    useContactStore.setState({ profiles: {} });
    fetchPublicProfile.mockClear();
    fetchPublicProfile.mockResolvedValue(PROFILE);
  });
  afterEach(() => {
    cleanup();
    closeUiVault();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("打开的资料页随推送更新昵称，不依赖父层换 friend 快照", async () => {
    render(<ContactDetail friend={FRIEND} onMessage={() => {}} />);
    await screen.findByText("热爱开源");
    await act(() =>
      useContactStore
        .getState()
        .applyProfile({ id: FRIEND.id, nickname: "新好友名字", avatarUrl: null }),
    );
    expect(screen.getByRole("heading", { name: "新好友名字" })).toBeInTheDocument();
    expect(fetchPublicProfile).toHaveBeenCalledTimes(1);
  });

  it.each(["contact", "user"])("%s 资料页的新 HTTP 能替换先前的推送资料", async (view) => {
    await useContactStore
      .getState()
      .applyProfile({ id: FRIEND.id, nickname: "旧推送", avatarUrl: "/old.png" });
    fetchPublicProfile.mockResolvedValueOnce({ ...PROFILE, nickname: "HTTP新昵称" });
    render(
      view === "contact" ? (
        <ContactDetail friend={FRIEND} onMessage={() => {}} />
      ) : (
        <UserProfileView userId={FRIEND.id} onBack={() => {}} />
      ),
    );
    await screen.findByText("热爱开源");
    expect(screen.getByRole("heading", { name: "HTTP新昵称" })).toBeInTheDocument();
    expect(useContactStore.getState().profiles[FRIEND.id]).toMatchObject({
      nickname: "HTTP新昵称",
      avatarUrl: null,
    });
    expect(fetchPublicProfile).toHaveBeenCalledTimes(1);
  });

  it.each(["contact", "user"])("%s 资料页请求中的新推送不会被迟到 HTTP 覆盖", async (view) => {
    let resolve!: (profile: PublicProfile) => void;
    fetchPublicProfile.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    render(
      view === "contact" ? (
        <ContactDetail friend={FRIEND} onMessage={() => {}} />
      ) : (
        <UserProfileView userId={FRIEND.id} onBack={() => {}} />
      ),
    );
    await act(() =>
      useContactStore.getState().applyProfile({ id: FRIEND.id, nickname: "新推送", avatarUrl: "" }),
    );
    await act(async () => resolve(PROFILE));
    expect(screen.getByRole("heading", { name: "新推送" })).toBeInTheDocument();
    expect(useContactStore.getState().profiles[FRIEND.id].avatarUrl).toBe("");
    expect(fetchPublicProfile).toHaveBeenCalledTimes(1);
  });

  it("renders nickname and yuan id immediately", async () => {
    render(<ContactDetail friend={FRIEND} onMessage={() => {}} />);
    expect(screen.getByText("YuanChat ID")).toBeInTheDocument();
    expect(screen.getByText("88888")).toBeInTheDocument();
    // 等异步资料 settle，避免 act() 警告
    await screen.findByText("热爱开源");
  });

  it("renders bio and gender from fetched profile", async () => {
    render(<ContactDetail friend={FRIEND} onMessage={() => {}} />);
    expect(await screen.findByText("热爱开源")).toBeInTheDocument();
    expect(screen.getByText("Male")).toBeInTheDocument();
  });

  it("hides gender row when gender is secret (0)", async () => {
    fetchPublicProfile.mockResolvedValueOnce({ ...PROFILE, gender: 0, bio: "签名保留" });
    render(<ContactDetail friend={FRIEND} onMessage={() => {}} />);
    // 等资料加载完成（签名出现）后，性别标签行仍不存在
    await screen.findByText("签名保留");
    expect(screen.queryByText("Gender")).toBeNull();
  });

  it("shows failure hint when profile fetch rejects", async () => {
    fetchPublicProfile.mockRejectedValueOnce(new Error("boom"));
    render(<ContactDetail friend={FRIEND} onMessage={() => {}} />);
    expect(await screen.findByText("Failed to load profile")).toBeInTheDocument();
  });
});

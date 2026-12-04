import { describe, it, expect, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { Avatar } from "../primitives/Avatar";

describe("Avatar", () => {
  it.each([null, ""])("成功加载后清空为 %s，恢复固定尺寸昵称占位", (src) => {
    const images: EventTarget[] = [];
    class PendingImage extends EventTarget {
      src = "";
      complete = false;
      naturalWidth = 0;
      constructor() {
        super();
        images.push(this);
      }
    }
    vi.stubGlobal("Image", PendingImage);
    try {
      const { container, rerender } = render(<Avatar name="新昵称" src="/loaded.png" />);
      act(() => images[images.length - 1].dispatchEvent(new Event("load")));
      expect(screen.getByRole("img", { name: "新昵称" })).toBeInTheDocument();
      rerender(<Avatar name="新昵称" src={src} />);
      expect(screen.queryByRole("img")).toBeNull();
      expect(screen.getByText("新昵")).toBeInTheDocument();
      expect(container.querySelector('[aria-busy="false"]')).toHaveClass("w-10", "h-10");
      rerender(<Avatar name="新昵称" src="/next.png" />);
      expect(container.querySelector('[aria-busy="true"]')).toHaveClass("w-10", "h-10");
      expect(screen.queryByText("新昵")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("图片切换时保留固定尺寸骨架，加载失败和清空后恢复昵称占位", () => {
    const images: EventTarget[] = [];
    class PendingImage extends EventTarget {
      src = "";
      complete = false;
      naturalWidth = 0;
      constructor() {
        super();
        images.push(this);
      }
    }
    vi.stubGlobal("Image", PendingImage);
    try {
      const { container, rerender } = render(<Avatar name="新昵称" src="/first.png" />);
      expect(container.querySelector('[aria-busy="true"]')).toHaveClass("w-10", "h-10");
      expect(screen.queryByText("新昵")).toBeNull();
      act(() => images[images.length - 1].dispatchEvent(new Event("error")));
      expect(screen.getByText("新昵")).toBeInTheDocument();
      rerender(<Avatar name="新昵称" src="/second.png" />);
      expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
      rerender(<Avatar name="新昵称" src={null} />);
      expect(container.querySelector('[aria-busy="true"]')).toBeNull();
      expect(screen.getByText("新昵")).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders initials from name", () => {
    render(<Avatar name="张三" />);
    expect(screen.getByText("张三")).toBeInTheDocument();
  });

  it("renders two-character initials", () => {
    render(<Avatar name="李四五六" />);
    // 取前两个字符
    expect(screen.getByText("李四")).toBeInTheDocument();
  });

  it("renders fallback when no src provided", () => {
    render(<Avatar name="Test" />);
    // Radix Avatar 会渲染一个带首字母的 span
    expect(screen.getByText("TE")).toBeInTheDocument();
  });

  it("renders online indicator when online=true", () => {
    const { container } = render(<Avatar name="用户" online={true} />);
    // 在线指示器是一个 span，带有 rounded-full 类
    const indicator = container.querySelector("span.absolute");
    expect(indicator).toBeInTheDocument();
  });

  it("does not render online indicator when online is undefined", () => {
    const { container } = render(<Avatar name="用户" />);
    const indicator = container.querySelector("span.absolute");
    expect(indicator).toBeNull();
  });

  it("statusEmoji 渲染右下角状态角标", () => {
    render(<Avatar name="用户" statusEmoji="🌊" />);
    expect(screen.getByText("🌊")).toBeInTheDocument();
  });

  it("状态角标与 presence 圆点同位，状态优先", () => {
    const { container } = render(<Avatar name="用户" presence="online" statusEmoji="🌊" />);
    expect(screen.getByText("🌊")).toBeInTheDocument();
    // presence 圆点的语义色类不应再出现
    expect(container.querySelector(".bg-emerald-500")).toBeNull();
  });

  it("statusEmoji 为空串时退回 presence 圆点", () => {
    const { container } = render(<Avatar name="用户" presence="online" statusEmoji="" />);
    expect(container.querySelector(".bg-emerald-500")).toBeInTheDocument();
  });
});

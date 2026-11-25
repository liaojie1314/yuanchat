/**
 * SettingsSections — 设置页右侧内容区子视图（v0.2 重设计）
 *
 * @description
 * 从 SettingsScreen 拆出的内容区组件：
 * - AccountSection：分组卡片风信息行（图标 + 标签 + 值 + 复制）
 * - AppearanceSection：主题双卡片可视化选择 + 字号和语言分段控件（Segmented）
 * - FavoritesSection：收藏列表套上本页统一的标题块与卡片外框
 * - AboutSection：品牌 hero + 版本 + 内部链接（相关信息列表）
 *
 * 曾有过 ServerSection（设置页内查看/切换服务器地址），已删：登录后才够得着的入口
 * 解决不了任何问题 —— 内置地址连不上时根本进不到设置页。真正起作用的入口是登录页上的
 * {@link ServerEndpointEditor} 弹窗，那个保留。
 */
import { useState, type ReactNode } from "react";
import { BadgeCheck, Check, Copy, Github, Globe, Info, Key, Mail, Moon, Sun } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useBreakpoint, useThemeStore } from "@yuanchat/shared";
import { SUPPORTED_LOCALES } from "@yuanchat/design-system/i18n";
import { cn } from "@yuanchat/shared/utils";
import { copyText } from "../util/copyText";
import { E2EESection } from "../e2ee/E2EESection";
import { LocalVaultSection } from "../vault/LocalVaultSection";
import { FavoritesView } from "../favorites/FavoritesView";
import { ServerEndpointEditor } from "./ServerEndpointEditor";
import { BrandMark } from "../primitives/BrandMark";
import { Button } from "../primitives/Button";
import { APP_VERSION } from "./settingsUtils";

/** 分组标题 + 副标（页面级） */
/**
 * 子页标题块
 *
 * 移动端整块不渲染：那里的标题已由 MobileHeader 的顶栏承担，再画一遍就是同屏两个标题，
 * 而描述又与上一级列表项里的说明逐字相同，属纯重复。桌面/平板没有顶栏，仍需要它。
 */
function SectionHeader({ title, desc }: { title: string; desc?: string }) {
  const bp = useBreakpoint();
  if (bp === "mobile") return null;
  return (
    <div className="mb-4">
      <h2 className="text-title-lg text-on-surface font-semibold">{title}</h2>
      {desc && <p className="text-body-sm text-on-surface-variant mt-1">{desc}</p>}
    </div>
  );
}

/** 信息卡片：合并多行为一张卡，行间加分隔线 */
function InfoCard({ children }: { children: React.ReactNode }) {
  return (
    <div className="bg-surface-container divide-outline-variant divide-y overflow-hidden rounded-lg">
      {children}
    </div>
  );
}

/** 信息卡片行：图标 + 标签 + 值 + 可选右侧动作（copy / 链接） */
function InfoRow({
  icon: Icon,
  label,
  value,
  copyable,
  action,
}: {
  icon: typeof Mail;
  label: string;
  value: string;
  copyable?: boolean;
  action?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const onCopy = () => {
    void copyText(value).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    });
  };

  return (
    <div className="flex min-h-14 items-center gap-3 px-4 py-2.5">
      <span className="bg-surface-container-high text-on-surface-variant flex h-9 w-9 shrink-0 items-center justify-center rounded-lg">
        <Icon size={18} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-label-md text-on-surface-variant">{label}</p>
        <p className="text-body-md text-on-surface mt-0.5 truncate">{value}</p>
      </div>
      {copyable && (
        <button
          onClick={onCopy}
          className="md3-icon-btn text-on-surface-variant !h-8 !w-8 shrink-0"
          aria-label={copied ? t("profile.copied") : t("profile.copy")}
        >
          {copied ? <Check size={16} className="text-primary" /> : <Copy size={16} />}
        </button>
      )}
      {action}
    </div>
  );
}

/** 账号与安全：信息卡片 + 修改密码占位入口 */
export function AccountSection({
  email,
  shortId,
  onChangePassword,
}: {
  email?: string;
  shortId?: number;
  /** 进入改密链路；不传则该入口保持禁用（宿主未提供实现时不该给出死按钮） */
  onChangePassword?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div>
      <SectionHeader title={t("settings.account")} desc={t("settings.accountDesc")} />
      <LocalVaultSection />
      {/* 端到端加密：开关 + PIN 备份/恢复 */}
      <E2EESection />
      <InfoCard>
        <InfoRow icon={Mail} label={t("settings.email")} value={email || t("settings.notBound")} />
        {shortId !== undefined && (
          <InfoRow
            icon={BadgeCheck}
            label={t("contacts.yuanId")}
            value={String(shortId)}
            copyable
          />
        )}
        <button
          type="button"
          disabled={onChangePassword === undefined}
          onClick={onChangePassword}
          className={cn(
            "flex min-h-14 w-full items-center gap-3 px-4 py-2.5 text-left",
            onChangePassword === undefined
              ? "text-on-surface-variant opacity-60"
              : "hover:bg-surface-container-high",
          )}
        >
          <span className="bg-surface-container-high flex h-9 w-9 shrink-0 items-center justify-center rounded-lg">
            <Key size={18} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-body-md text-on-surface">{t("settings.changePassword")}</p>
            <p className="text-label-sm text-on-surface-variant mt-0.5">
              {onChangePassword === undefined
                ? t("common.comingSoon")
                : t("settings.changePasswordHint")}
            </p>
          </div>
        </button>
      </InfoCard>
    </div>
  );
}

/** 主题双卡片：亮色 / 暗色可视化选择 */
function ThemeCards() {
  const { t } = useTranslation();
  const mode = useThemeStore((s) => s.mode);
  const toggleMode = useThemeStore((s) => s.toggleMode);
  const isDark = mode === "dark";

  return (
    <div className="grid grid-cols-2 gap-3">
      <button
        onClick={() => !isDark || toggleMode()}
        className={cn(
          "group relative overflow-hidden rounded-lg border-2 p-3 text-left transition-all",
          !isDark
            ? "border-primary shadow-elevation-1"
            : "border-outline-variant hover:border-primary/50",
        )}
      >
        {/* 亮色缩略预览 */}
        <div className="mb-2 h-20 overflow-hidden rounded-lg bg-white">
          <div className="flex h-full">
            <div className="w-1/3 bg-slate-100" />
            <div className="flex-1 p-1.5">
              <div className="mb-1 h-1.5 w-8 rounded-full bg-slate-300" />
              <div className="mb-1 h-1.5 w-full rounded-full bg-slate-200" />
              <div className="h-1.5 w-2/3 rounded-full bg-slate-200" />
            </div>
          </div>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-body-md text-on-surface inline-flex items-center gap-1.5 font-medium">
            <Sun size={16} />
            {t("settings.themeLight")}
          </span>
          {!isDark && (
            <span className="bg-primary text-primary-on flex h-5 w-5 items-center justify-center rounded-full">
              <Check size={13} />
            </span>
          )}
        </div>
      </button>

      <button
        onClick={() => isDark || toggleMode()}
        className={cn(
          "group relative overflow-hidden rounded-lg border-2 p-3 text-left transition-all",
          isDark
            ? "border-primary shadow-elevation-1"
            : "border-outline-variant hover:border-primary/50",
        )}
      >
        {/* 暗色缩略预览 */}
        <div className="mb-2 h-20 overflow-hidden rounded-lg bg-neutral-900">
          <div className="flex h-full">
            <div className="w-1/3 bg-neutral-800" />
            <div className="flex-1 p-1.5">
              <div className="mb-1 h-1.5 w-8 rounded-full bg-neutral-500" />
              <div className="mb-1 h-1.5 w-full rounded-full bg-neutral-700" />
              <div className="h-1.5 w-2/3 rounded-full bg-neutral-700" />
            </div>
          </div>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-body-md text-on-surface inline-flex items-center gap-1.5 font-medium">
            <Moon size={16} />
            {t("settings.themeDark")}
          </span>
          {isDark && (
            <span className="bg-primary text-primary-on flex h-5 w-5 items-center justify-center rounded-full">
              <Check size={13} />
            </span>
          )}
        </div>
      </button>
    </div>
  );
}

/** 语言分段控件（Segmented） */
function LanguageSegmented() {
  const locale = useThemeStore((s) => s.locale);
  // setLocale 内部已经切 i18n 语言，这里不要再补一次
  const setLocale = useThemeStore((s) => s.setLocale);
  return (
    <div className="bg-surface-container inline-flex w-full rounded-lg p-1">
      {SUPPORTED_LOCALES.map(({ code, nativeLabel }) => {
        const active = locale === code;
        return (
          <button
            key={code}
            onClick={() => setLocale(code)}
            className={cn(
              "text-label-lg flex-1 rounded-md py-2 font-medium transition-all",
              active
                ? "bg-surface shadow-elevation-1 text-on-surface"
                : "text-on-surface-variant hover:text-on-surface",
            )}
          >
            {nativeLabel}
          </button>
        );
      })}
    </div>
  );
}

/** 字号分段选择：复用本机主题持久化，选择后立即应用到所有共享页面。 */
function FontScaleSegmented() {
  const { t } = useTranslation();
  const selected = useThemeStore((s) => s.fontScale);
  const setFontScale = useThemeStore((s) => s.setFontScale);
  const choices = [
    { value: "small", label: t("settings.fontSize.small") },
    { value: "normal", label: t("settings.fontSize.normal") },
    { value: "large", label: t("settings.fontSize.large") },
    { value: "xlarge", label: t("settings.fontSize.xlarge") },
  ] as const;

  return (
    <div
      role="group"
      aria-label={t("settings.fontSize")}
      className="bg-surface-container grid grid-cols-2 gap-1 rounded-lg p-1 sm:grid-cols-4"
    >
      {choices.map(({ value, label }) => (
        <Button
          key={value}
          type="button"
          variant="ghost"
          aria-pressed={selected === value}
          onClick={() => setFontScale(value)}
          className={cn(
            "min-h-[44px] min-w-0 rounded-md px-3 py-2 leading-snug break-words whitespace-normal",
            selected === value
              ? "bg-surface text-on-surface shadow-elevation-1"
              : "text-on-surface-variant hover:text-on-surface",
          )}
        >
          {label}
        </Button>
      ))}
    </div>
  );
}

/** 通用设置的标题与外观选项：主题双卡 + 字号和语言分段。 */
export function AppearanceSection() {
  const { t } = useTranslation();

  return (
    <div className="flex flex-col gap-6">
      <div>
        <SectionHeader title={t("settings.general")} desc={t("settings.generalDesc")} />
      </div>
      <div>
        <h3 className="text-title-sm text-on-surface mb-3 font-semibold">{t("settings.theme")}</h3>
        <ThemeCards />
      </div>
      <div>
        <h3 className="text-title-sm text-on-surface mb-3 font-semibold">
          {t("settings.fontSize")}
        </h3>
        <FontScaleSegmented />
      </div>
      <div>
        <h3 className="text-title-sm text-on-surface mb-3 font-semibold">
          {t("settings.language")}
        </h3>
        <LanguageSegmented />
      </div>
    </div>
  );
}

/**
 * 我的收藏：沿用本文件的「标题块 + 卡片」框架包住收藏列表。
 *
 * 框架留在这里而不是塞进 FavoritesView：那份组件同时还要当独立整页用，
 * 让它自己判断该不该长成设置页的样子，等于把两处布局规则混在一个文件里。
 */
export function FavoritesSection() {
  const { t } = useTranslation();
  return (
    <div>
      <SectionHeader title={t("favorites.title")} desc={t("settings.favoritesDesc")} />
      <InfoCard>
        <FavoritesView embedded />
      </InfoCard>
    </div>
  );
}

/** 关于：品牌 hero + 版本 + 开发者/开源链接 */
export function AboutSection({ extra }: { extra?: ReactNode } = {}) {
  const { t } = useTranslation();
  return (
    <div>
      <SectionHeader title={t("settings.about")} desc={t("settings.aboutDesc")} />

      {/* 品牌 hero */}
      <div className="mb-6 flex flex-col items-center gap-3 py-6">
        <div className="brand-gradient shadow-elevation-2 flex h-20 w-20 items-center justify-center rounded-lg text-white">
          <BrandMark size={44} />
        </div>
        <p className="text-title-lg text-on-surface font-semibold">YuanChat</p>
        <p className="text-body-sm text-on-surface-variant">
          {t("settings.version")} {APP_VERSION}
        </p>
        <p className="text-label-md text-on-surface-variant text-center opacity-70">
          {t("settings.brandTagline")}
        </p>
      </div>

      {/* 平台特有区块（桌面端注入「检查更新」，web/admin 无） */}
      {extra}

      {/* 链接卡片 */}
      <InfoCard>
        <InfoRow
          icon={Globe}
          label={t("settings.officialSite")}
          value="chat.yuanyuan.blog"
          copyable
        />
        <InfoRow
          icon={Github}
          label={t("settings.sourceCode")}
          value="github.com/yuanchat"
          copyable
        />
        <InfoRow
          icon={Info}
          label={t("settings.licenseLabel")}
          value={t("settings.licenseValue")}
        />
      </InfoCard>
    </div>
  );
}

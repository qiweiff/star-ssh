import { theme as ant, type ThemeConfig } from "antd";
import { controlRadius, monoFont, uiFont, type WorkbenchTheme } from "./palettes";

export const warningButtonTheme: ThemeConfig = {
  components: {
    Button: {
      colorPrimary: "var(--app-warning)",
      colorPrimaryHover: "var(--app-warning-hover)",
      colorPrimaryActive: "var(--app-warning-active)",
    },
  },
};

// Keep Ant's derived dark ramps, but use the selected palette for the base
// semantic colors. darkAlgorithm normally tints even the supplied seed colors.
const workbenchDark: typeof ant.darkAlgorithm = (seed) => ({
  ...ant.darkAlgorithm(seed),
  colorPrimary: seed.colorPrimary,
  colorInfo: seed.colorInfo,
  colorSuccess: seed.colorSuccess,
  colorWarning: seed.colorWarning,
  colorError: seed.colorError,
  colorLink: seed.colorLink,
});

export function antTheme({ scheme, colors: c }: WorkbenchTheme): ThemeConfig {
  const field = { activeShadow: "none", errorActiveShadow: "none", warningActiveShadow: "none" };
  return {
    algorithm: scheme === "dark" ? workbenchDark : ant.defaultAlgorithm,
    token: {
      fontFamily: uiFont,
      fontFamilyCode: monoFont,
      fontSize: 13,
      controlHeight: 30,
      borderRadius: controlRadius,
      borderRadiusLG: 6,
      lineWidthFocus: 2,
      colorBgBase: c.bg,
      colorBgLayout: c.bg,
      colorBgContainer: c.panel,
      colorBgElevated: c["panel-raised"],
      colorBgMask: c.mask,
      colorBgSpotlight: c.text,
      colorTextBase: c.text,
      colorText: c.text,
      colorTextHeading: c.text,
      colorTextSecondary: c["text-muted"],
      colorTextTertiary: c["text-dim"],
      colorTextPlaceholder: c["text-dim"],
      colorTextLightSolid: c["on-solid"],
      colorBorder: c.border,
      colorBorderSecondary: c["border-soft"],
      colorSplit: c["border-soft"],
      colorPrimary: c.accent,
      colorPrimaryHover: c["accent-hover"],
      colorPrimaryActive: c["accent-active"],
      colorPrimaryBg: c["accent-soft"],
      colorPrimaryBorder: c.accent,
      colorInfo: c.accent,
      colorInfoText: c.accent,
      colorLink: c.accent,
      colorLinkHover: c["accent-hover"],
      colorLinkActive: c["accent-active"],
      colorError: c.danger,
      colorErrorText: c.danger,
      colorErrorHover: c["danger-hover"],
      colorErrorActive: c["danger-active"],
      colorErrorBg: c["danger-soft"],
      colorErrorBorder: c["danger-border"],
      colorSuccess: c.success,
      colorSuccessText: c.success,
      colorSuccessBg: c["success-soft"],
      colorWarning: c.warning,
      colorWarningText: c.warning,
      colorWarningBg: c["warning-soft"],
      controlItemBgHover: c.hover,
      controlItemBgActive: c["accent-soft"],
      controlItemBgActiveHover: c["accent-soft"],
      boxShadow: c.shadow,
      boxShadowSecondary: c.shadow,
    },
    components: {
      Button: {
        defaultShadow: "none", primaryShadow: "none", dangerShadow: "none",
        defaultHoverBg: c.hover, defaultHoverColor: c.text, defaultHoverBorderColor: c["text-dim"],
        defaultActiveBg: c["panel-soft"], defaultActiveColor: c.text, defaultActiveBorderColor: c["text-muted"],
      },
      Input: field,
      InputNumber: field,
      Select: { activeOutlineColor: "transparent" },
      Tooltip: { colorBgSpotlight: c["panel-raised"], colorTextLightSolid: c.text },
      Table: { headerBg: c["panel-soft"], headerColor: c["text-muted"], rowHoverBg: c.hover, rowSelectedBg: c["accent-soft"] },
      Tabs: {
        cardBg: c["panel-soft"], cardHeight: 32, cardPadding: "4px 10px",
        itemColor: c["text-muted"], itemSelectedColor: c.accent, itemHoverColor: c.text,
      },
      Modal: { headerBg: c["panel-raised"], contentBg: c["panel-raised"], titleFontSize: 15 },
    },
  };
}

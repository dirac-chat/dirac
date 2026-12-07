// Modified for Dirac.
import {
  createGlobalTheme,
  createGlobalThemeContract,
  createThemeContract,
} from "@vanilla-extract/css";

export const color = createThemeContract({
  Background: {
    Container: "",
    ContainerHover: "",
    ContainerActive: "",
    ContainerLine: "",
    OnContainer: "",
  },

  Surface: {
    Container: "",
    ContainerHover: "",
    ContainerActive: "",
    ContainerLine: "",
    OnContainer: "",
  },

  SurfaceVariant: {
    Container: "",
    ContainerHover: "",
    ContainerActive: "",
    ContainerLine: "",
    OnContainer: "",
  },

  Primary: {
    Main: "",
    MainHover: "",
    MainActive: "",
    MainLine: "",
    OnMain: "",
    Container: "",
    ContainerHover: "",
    ContainerActive: "",
    ContainerLine: "",
    OnContainer: "",
  },

  Secondary: {
    Main: "",
    MainHover: "",
    MainActive: "",
    MainLine: "",
    OnMain: "",
    Container: "",
    ContainerHover: "",
    ContainerActive: "",
    ContainerLine: "",
    OnContainer: "",
  },

  Success: {
    Main: "",
    MainHover: "",
    MainActive: "",
    MainLine: "",
    OnMain: "",
    Container: "",
    ContainerHover: "",
    ContainerActive: "",
    ContainerLine: "",
    OnContainer: "",
  },

  Warning: {
    Main: "",
    MainHover: "",
    MainActive: "",
    MainLine: "",
    OnMain: "",
    Container: "",
    ContainerHover: "",
    ContainerActive: "",
    ContainerLine: "",
    OnContainer: "",
  },

  Critical: {
    Main: "",
    MainHover: "",
    MainActive: "",
    MainLine: "",
    OnMain: "",
    Container: "",
    ContainerHover: "",
    ContainerActive: "",
    ContainerLine: "",
    OnContainer: "",
  },

  Other: {
    FocusRing: "",
    Shadow: "",
    Overlay: "",
  },
});

// The one accent of the interface. Every role that carries its hue is mixed
// from this variable, so the hue is chosen here and nowhere else.
const accent = "var(--dirac-accent)";
createGlobalTheme(":root", createGlobalThemeContract({ accent: "dirac-accent" }), {
  accent: "#1E6ACC",
});
const mix = (base: string, weight: number, withColor: string): string =>
  `color-mix(in srgb, ${base} ${weight}%, ${withColor})`;
// On the dark surfaces the accent is drawn a step lighter.
const darkAccent = mix(accent, 92, "white");

// Stable class names on the root element: the first-paint script in
// index.html sets them before any style is loaded.
export const lightTheme = "light-theme";
export const darkTheme = "dark-theme";

createGlobalTheme(`.${lightTheme}`, color, {
  Background: {
    Container: "#F7F7F7",
    ContainerHover: "#EEEEEE",
    ContainerActive: "#E6E6E6",
    ContainerLine: "#E3E3E3",
    OnContainer: "#1A1A1A",
  },

  Surface: {
    Container: "#FFFFFF",
    ContainerHover: "#F5F5F5",
    ContainerActive: "#EDEDED",
    ContainerLine: "#E6E6E6",
    OnContainer: "#1A1A1A",
  },

  SurfaceVariant: {
    Container: "#F1F1F1",
    ContainerHover: "#E9E9E9",
    ContainerActive: "#E1E1E1",
    ContainerLine: "#D6D6D6",
    OnContainer: "#1A1A1A",
  },

  // The accent fills only the primary action; its containers are neutral, so
  // selection stays gray.
  Primary: {
    Main: accent,
    MainHover: mix(accent, 94, "black"),
    MainActive: mix(accent, 90, "black"),
    MainLine: mix(accent, 87, "black"),
    OnMain: "#FFFFFF",
    Container: "#EDEDED",
    ContainerHover: "#E5E5E5",
    ContainerActive: "#DDDDDD",
    ContainerLine: mix(accent, 52, "white"),
    OnContainer: mix(accent, 87, "black"),
  },

  Secondary: {
    Main: "#1A1A1A",
    MainHover: "#2B2B2B",
    MainActive: "#363636",
    MainLine: "#404040",
    OnMain: "#FFFFFF",
    Container: "#E3E3E3",
    ContainerHover: "#D9D9D9",
    ContainerActive: "#CFCFCF",
    ContainerLine: "#C4C4C4",
    OnContainer: "#141414",
  },

  Success: {
    Main: "#1E7F4F",
    MainHover: "#1B7347",
    MainActive: "#196C43",
    MainLine: "#17653E",
    OnMain: "#FFFFFF",
    Container: "#E3F3EA",
    ContainerHover: "#D7EDE1",
    ContainerActive: "#CAE6D7",
    ContainerLine: "#BCDFCC",
    OnContainer: "#145A38",
  },

  Warning: {
    Main: "#935D00",
    MainHover: "#875500",
    MainActive: "#7F5000",
    MainLine: "#774B00",
    OnMain: "#FFFFFF",
    Container: "#FBF1DC",
    ContainerHover: "#F7E8C9",
    ContainerActive: "#F2DFB5",
    ContainerLine: "#ECD49F",
    OnContainer: "#694200",
  },

  Critical: {
    Main: "#CC2F37",
    MainHover: "#BA2A32",
    MainActive: "#AF282F",
    MainLine: "#A5252C",
    OnMain: "#FFFFFF",
    Container: "#FBE9EA",
    ContainerHover: "#F8DDDF",
    ContainerActive: "#F4D1D3",
    ContainerLine: "#F0C4C7",
    OnContainer: "#8E1F23",
  },

  Other: {
    FocusRing: mix(accent, 85, "transparent"),
    Shadow: "rgba(0, 0, 0, 0.16)",
    Overlay: "rgba(0, 0, 0, 0.45)",
  },
});

createGlobalTheme(`.${darkTheme}`, color, {
  Background: {
    Container: "#1C1C1C",
    ContainerHover: "#252525",
    ContainerActive: "#2D2D2D",
    ContainerLine: "#2A2A2A",
    OnContainer: "#E6E6E6",
  },

  Surface: {
    Container: "#1E1E1E",
    ContainerHover: "#262626",
    ContainerActive: "#2E2E2E",
    ContainerLine: "#2E2E2E",
    OnContainer: "#E6E6E6",
  },

  SurfaceVariant: {
    Container: "#282828",
    ContainerHover: "#2F2F2F",
    ContainerActive: "#363636",
    ContainerLine: "#404040",
    OnContainer: "#E6E6E6",
  },

  Primary: {
    Main: darkAccent,
    MainHover: mix(darkAccent, 96, "black"),
    MainActive: mix(darkAccent, 93, "black"),
    MainLine: mix(darkAccent, 90, "black"),
    OnMain: "#FFFFFF",
    Container: "#2E2E2E",
    ContainerHover: "#363636",
    ContainerActive: "#3E3E3E",
    ContainerLine: mix(accent, 60, "#5A5A5A"),
    OnContainer: mix(accent, 52, "white"),
  },

  Secondary: {
    Main: "#E6E6E6",
    MainHover: "#D4D4D4",
    MainActive: "#C7C7C7",
    MainLine: "#BABABA",
    OnMain: "#1C1C1C",
    Container: "#343434",
    ContainerHover: "#3C3C3C",
    ContainerActive: "#444444",
    ContainerLine: "#4E4E4E",
    OnContainer: "#E6E6E6",
  },

  Success: {
    Main: "#45B07F",
    MainHover: "#3FA476",
    MainActive: "#3A9A6F",
    MainLine: "#359168",
    OnMain: "#08261A",
    Container: "#1F3A2E",
    ContainerHover: "#244235",
    ContainerActive: "#294A3C",
    ContainerLine: "#2E5343",
    OnContainer: "#9ADDBB",
  },

  Warning: {
    Main: "#E3A63E",
    MainHover: "#D99B35",
    MainActive: "#CF9230",
    MainLine: "#C4892B",
    OnMain: "#2A1C05",
    Container: "#3A3122",
    ContainerHover: "#433927",
    ContainerActive: "#4C412D",
    ContainerLine: "#554933",
    OnContainer: "#F0CF94",
  },

  Critical: {
    Main: "#E5484D",
    MainHover: "#D84146",
    MainActive: "#CE3C41",
    MainLine: "#C3383D",
    OnMain: "#FFFFFF",
    Container: "#442628",
    ContainerHover: "#4D2B2D",
    ContainerActive: "#573033",
    ContainerLine: "#613539",
    OnContainer: "#F5A9AB",
  },

  Other: {
    // Lighter than the accent itself, so the ring stands out on dark gray.
    FocusRing: mix(accent, 70, "white"),
    Shadow: "rgba(0, 0, 0, 0.7)",
    Overlay: "rgba(0, 0, 0, 0.75)",
  },
});

// The fill of a solid Critical control (a Delete or Logout button, a count).
// In dark it is a step deeper than Critical.Main, so that white text on it
// reads at 4.5:1; Critical.Main stays the color of critical text.
export const criticalFill = createGlobalThemeContract({
  Main: "dirac-critical-fill",
  MainHover: "dirac-critical-fill-hover",
  MainActive: "dirac-critical-fill-active",
});
createGlobalTheme(`.${lightTheme}`, criticalFill, {
  Main: color.Critical.Main,
  MainHover: color.Critical.MainHover,
  MainActive: color.Critical.MainActive,
});
const darkCriticalFill = "#D63D42";
createGlobalTheme(`.${darkTheme}`, criticalFill, {
  Main: darkCriticalFill,
  MainHover: mix(darkCriticalFill, 95, "black"),
  MainActive: mix(darkCriticalFill, 90, "black"),
});

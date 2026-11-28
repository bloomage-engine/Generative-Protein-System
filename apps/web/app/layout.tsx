import type { Metadata } from "next";
import "./globals.css";
import localFont from "next/font/local";
import { cn } from "@/lib/utils";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ColorThemeProvider, COLOR_THEME_SCRIPT } from "@/lib/color-theme";
import { Toaster } from "@/components/ui/sonner";
import { ThemeProvider } from "./theme-provider";

/**
 * Geist is the app's own font (the `default` color theme). The rest are the
 * families the shadcnblocks themes ask for — `scripts/generate-shadcnblocks-themes.mjs`
 * maps a theme's stack onto these variables. The WOFF2 files are bundled under
 * `app/fonts/` (Fontsource, OFL), so builds never contact Google Fonts.
 * `preload: false` keeps the seven theme faces out of the first paint; a
 * family with no matching text is never fetched at all.
 */
const geist = localFont({
  src: "./fonts/geist/geist-latin-wght-normal.woff2",
  weight: "100 900",
  style: "normal",
  display: "swap",
  variable: "--font-geist",
});
const inter = localFont({
  src: [
    { path: "./fonts/inter/inter-latin-300-normal.woff2", weight: "300", style: "normal" },
    { path: "./fonts/inter/inter-latin-400-normal.woff2", weight: "400", style: "normal" },
    { path: "./fonts/inter/inter-latin-500-normal.woff2", weight: "500", style: "normal" },
    { path: "./fonts/inter/inter-latin-600-normal.woff2", weight: "600", style: "normal" },
    { path: "./fonts/inter/inter-latin-700-normal.woff2", weight: "700", style: "normal" },
  ],
  display: "swap",
  preload: false,
  variable: "--font-inter",
});
const plusJakartaSans = localFont({
  src: "./fonts/plus-jakarta-sans/plus-jakarta-sans-latin-wght-normal.woff2",
  weight: "200 800",
  style: "normal",
  display: "swap",
  preload: false,
  variable: "--font-plus-jakarta-sans",
});
const outfit = localFont({
  src: "./fonts/outfit/outfit-latin-wght-normal.woff2",
  weight: "100 900",
  style: "normal",
  display: "swap",
  preload: false,
  variable: "--font-outfit",
});
const dmSans = localFont({
  src: "./fonts/dm-sans/dm-sans-latin-wght-normal.woff2",
  weight: "100 1000",
  style: "normal",
  display: "swap",
  preload: false,
  variable: "--font-dm-sans",
});
const lora = localFont({
  src: [
    { path: "./fonts/lora/lora-latin-400-normal.woff2", weight: "400", style: "normal" },
    { path: "./fonts/lora/lora-latin-500-normal.woff2", weight: "500", style: "normal" },
    { path: "./fonts/lora/lora-latin-600-normal.woff2", weight: "600", style: "normal" },
    { path: "./fonts/lora/lora-latin-700-normal.woff2", weight: "700", style: "normal" },
  ],
  display: "swap",
  preload: false,
  variable: "--font-lora",
});
const jetbrainsMono = localFont({
  src: "./fonts/jetbrains-mono/jetbrains-mono-latin-wght-normal.woff2",
  weight: "100 800",
  style: "normal",
  display: "swap",
  preload: false,
  variable: "--font-jetbrains-mono",
});
const ibmPlexMono = localFont({
  src: [
    { path: "./fonts/ibm-plex-mono/ibm-plex-mono-latin-400-normal.woff2", weight: "400", style: "normal" },
    { path: "./fonts/ibm-plex-mono/ibm-plex-mono-latin-500-normal.woff2", weight: "500", style: "normal" },
    { path: "./fonts/ibm-plex-mono/ibm-plex-mono-latin-600-normal.woff2", weight: "600", style: "normal" },
    { path: "./fonts/ibm-plex-mono/ibm-plex-mono-latin-700-normal.woff2", weight: "700", style: "normal" },
  ],
  display: "swap",
  preload: false,
  variable: "--font-ibm-plex-mono",
});

export const metadata: Metadata = {
  title: "Generative Protein System",
  description: "Research-agent platform for computational life-science R&D.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // next-themes stamps its theme class (and `color-scheme`) on <html> from a
    // blocking script that runs BEFORE hydration, and the color-theme script
    // below stamps `data-theme` the same way, so React's own render is
    // intentionally allowed to disagree with the server HTML on this element.
    <html
      lang="en"
      suppressHydrationWarning
      className={cn(
        "font-sans",
        geist.variable,
        inter.variable,
        plusJakartaSans.variable,
        outfit.variable,
        dmSans.variable,
        lora.variable,
        jetbrainsMono.variable,
        ibmPlexMono.variable,
      )}
    >
      <body>
        {/* The color theme is applied before paint, so a saved pick never flashes
            the default palette first (docs: lib/color-theme.tsx). */}
        <script dangerouslySetInnerHTML={{ __html: COLOR_THEME_SCRIPT }} />
        <ThemeProvider attribute="class" defaultTheme="system" enableSystem>
          <ColorThemeProvider>
            <TooltipProvider>{children}</TooltipProvider>
          </ColorThemeProvider>
          <Toaster />
        </ThemeProvider>
      </body>
    </html>
  );
}

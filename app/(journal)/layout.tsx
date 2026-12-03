import { Suspense } from "react";
import type { Metadata } from "next";
import "./globals.css";
import { Chrome } from "./Chrome";
import { PrivacyProvider } from "@journal/components/privacy";
import { TooltipProvider } from "@journal/components/ui/tooltip";
import { ThemeProvider } from "@journal/components/theme";
import { THEME_INIT_SCRIPT } from "@journal/lib/theme";
import { APP_FONT_INIT_SCRIPT, appFontVariableClassName } from "@/app/fonts";

export const metadata: Metadata = {
  title: "Trade Journal",
  description:
    "The open-source trade journal — broker sync, deep analytics, daily journaling, and AI-native reflection. Self-hosted, free forever.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="en"
      className={`dark ${appFontVariableClassName}`}
      suppressHydrationWarning
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
        <script dangerouslySetInnerHTML={{ __html: APP_FONT_INIT_SCRIPT }} />
      </head>
      <body className="min-h-screen font-sans antialiased">
        <TooltipProvider delayDuration={350} skipDelayDuration={150}>
          <Suspense>
            <ThemeProvider>
              <PrivacyProvider>
                <Chrome>{children}</Chrome>
              </PrivacyProvider>
            </ThemeProvider>
          </Suspense>
        </TooltipProvider>
      </body>
    </html>
  );
}

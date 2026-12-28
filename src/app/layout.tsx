import { CommandPaletteProvider } from "@/components/command-palette";
import { ReceiverProvider } from "@/components/receiver";
import type { Metadata } from "next";
import "leaflet/dist/leaflet.css";
import "./globals.css";

export const metadata: Metadata = {
  title: "HackRF WebUI",
  description: "Local SDR control dashboard — FM, ADS-B, AIS, PMR and more.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="h-full antialiased">
      <body className="min-h-full flex flex-col">
        <ReceiverProvider><CommandPaletteProvider>{children}</CommandPaletteProvider></ReceiverProvider>
      </body>
    </html>
  );
}

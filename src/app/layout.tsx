import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "RiverBasinVault | Double-Barrier Drought & Flood Corridor Reserve on GenLayer",
  description:
    "Shared-capital hydrological corridor reserve hedging opposite drought and flood discharge extremes via Open-Meteo GloFAS v4 ensemble consensus on GenLayer.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="antialiased selection:bg-teal-200 selection:text-teal-950">{children}</body>
    </html>
  );
}

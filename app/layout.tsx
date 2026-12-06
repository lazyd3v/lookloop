import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "LookLoop Studio",
  description: "Turn your real outfit footage into a ready-to-review vertical Reel.",
};

export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}

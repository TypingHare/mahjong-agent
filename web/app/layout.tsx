import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Mahjong Agent · A seat at the table",
  description:
    "Sichuan Blood Battle Mahjong for humans and agents on your local network.",
  icons: { icon: "/assets/mark.svg" },
};
export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}

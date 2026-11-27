import "./style.css";
export const metadata = { title: "Blood Battle • Sichuan Mahjong" };
export default function Layout({ children }) {
  return (
    <html lang="en-US">
      <body>{children}</body>
    </html>
  );
}

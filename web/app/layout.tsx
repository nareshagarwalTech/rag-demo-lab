import type { Metadata } from "next";
import "./standard-ui/standard-ui.css";
import "./globals.css";

export const metadata: Metadata = {
  title: "RAG Lab",
  description: "A glass-box RAG lab: change the inputs, rerun, and measure the difference.",
};

// Sets the theme before first paint (saved choice, else the system setting), so there is no flash.
const themeScript = `(function(){try{var t=localStorage.getItem('rag-lab-theme');if(t!=='light'&&t!=='dark'){t=window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'}document.documentElement.dataset.theme=t}catch(e){}})();`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body>{children}</body>
    </html>
  );
}

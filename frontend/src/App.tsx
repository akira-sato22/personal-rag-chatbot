import { useEffect, useState, type MouseEvent } from "react";
import { ChatPage } from "./ChatPage";
import { UploadPage } from "./UploadPage";

const PAGES = [
  { path: "/", label: "チャット" },
  { path: "/upload", label: "資料のアップロード" },
] as const;

export function App() {
  const [path, setPath] = useState(window.location.pathname);

  useEffect(() => {
    const onPop = () => setPath(window.location.pathname);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const go = (event: MouseEvent<HTMLAnchorElement>, to: string) => {
    event.preventDefault();
    window.history.pushState({}, "", to);
    setPath(to);
  };

  return (
    <div className="app">
      <nav>
        {PAGES.map((page) => (
          <a
            key={page.path}
            href={page.path}
            aria-current={path === page.path ? "page" : undefined}
            onClick={(e) => go(e, page.path)}
          >
            {page.label}
          </a>
        ))}
      </nav>
      <main>{path === "/upload" ? <UploadPage /> : <ChatPage />}</main>
    </div>
  );
}

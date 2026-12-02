import type { Source } from "./chatApi";

const isHttpUrl = (url: string) => /^https?:\/\//i.test(url);

export function Sources({ items }: { items: Source[] }) {
  if (items.length === 0) return null;
  return (
    <ul className="sources" aria-label="出典">
      {items.map((item, index) =>
        item.kind === "doc" ? (
          <li key={`doc-${index}`}>
            <span className="badge">資料</span>
            {item.name}
          </li>
        ) : (
          <li key={`web-${index}`}>
            <span className="badge">Web</span>
            {isHttpUrl(item.url) ? (
              <a href={item.url} target="_blank" rel="noopener noreferrer">
                {item.title}
              </a>
            ) : (
              <span>{item.title}</span>
            )}
          </li>
        ),
      )}
    </ul>
  );
}

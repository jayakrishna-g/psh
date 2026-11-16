import { memo } from "react";
import { Streamdown, type Components } from "streamdown";
import { Separator } from "@/ui/separator";
import { safeWebUrl } from "./safe-url";

function markdownComponents(onOpenUrl?: (url: string) => void): Components {
  return {
    a: ({ children, href }) => {
      const safe = safeWebUrl(href);
      return safe ? (
        <a
          href={safe}
          target="_blank"
          rel="noopener noreferrer"
          className="text-primary underline underline-offset-2"
          onClick={(event) => {
            if (!onOpenUrl) return;
            event.preventDefault();
            onOpenUrl(safe);
          }}
        >
          {children}
        </a>
      ) : (
        <span>{children}</span>
      );
    },
    hr: () => <Separator />,
  };
}

/** Markdown for bot replies; links open through the host, never in-app. */
export const BotMarkdown = memo(function BotMarkdown({
  text,
  onOpenUrl,
  streaming = false,
}: {
  text: string;
  onOpenUrl?: (url: string) => void;
  streaming?: boolean;
}) {
  return (
    <Streamdown
      mode={streaming ? "streaming" : "static"}
      isAnimating={streaming}
      controls={false}
      components={markdownComponents(onOpenUrl)}
      className="min-w-0 whitespace-normal [overflow-wrap:anywhere]"
    >
      {text}
    </Streamdown>
  );
});

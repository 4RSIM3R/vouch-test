import { CircleX, RotateCw, TriangleAlert } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";

export function WarningsBanner({ warnings }: { warnings: string[] }) {
  if (warnings.length === 0) return null;
  return (
    <Alert className="border-amber-200 bg-amber-50/60 text-foreground dark:border-amber-500/25 dark:bg-amber-500/5">
      <TriangleAlert className="text-amber-600!" aria-hidden="true" />
      <AlertTitle>
        {warnings.length === 1
          ? "1 warning about this handover"
          : `${warnings.length} warnings about this handover`}
      </AlertTitle>
      <AlertDescription className="text-foreground/80">
        <ul className="list-disc space-y-1 pl-4 leading-relaxed marker:text-amber-600/60">
          {warnings.map((warning, index) => (
            <li key={index} className="break-words">
              {warning}
            </li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );
}

export function HandoverErrorBanner({
  error,
  onRetry,
  isRetrying = false,
}: {
  error: {
    status?: number;
    message: string;
    details?: string[];
    code?: string;
  };
  onRetry: () => void;
  isRetrying?: boolean;
}) {
  const reference = [
    error.status ? `HTTP ${error.status}` : null,
    error.code,
  ].filter(Boolean);

  return (
    <Alert
      variant="destructive"
      className="border-destructive/20 bg-destructive-surface"
    >
      <CircleX aria-hidden="true" />
      <AlertTitle className="line-clamp-none">
        Handover could not be generated
        {reference.length > 0 && (
          <span className="ml-2 font-mono text-xs font-normal">
            {reference.join(" · ")}
          </span>
        )}
      </AlertTitle>
      <AlertDescription className="gap-2">
        <p className="break-words text-foreground">{error.message}</p>
        {error.details && error.details.length > 0 && (
          <ul className="list-disc space-y-1 pl-4 text-foreground">
            {error.details.map((detail, index) => (
              <li key={index} className="break-words">
                {detail}
              </li>
            ))}
          </ul>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onRetry}
          disabled={isRetrying}
          className="mt-1 bg-card text-foreground"
        >
          <RotateCw
            className={cn(isRetrying && "animate-spin")}
            aria-hidden="true"
          />
          {isRetrying ? "Retrying…" : "Retry"}
        </Button>
      </AlertDescription>
    </Alert>
  );
}

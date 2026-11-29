import { useMutation, useQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import { ExternalLink, Loader2 } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { apiErrorMessage, apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";

type Run = {
  at: string;
  trigger: "nightly" | "manual";
  ok: boolean;
  message: string;
  folderUrl?: string;
  files: { name: string; rows?: number; bytes: number; created: boolean }[];
};
type Status = { connected: boolean; missing: string[]; account: string; folder: string; when: string; running: boolean; lastRun: Run | null };

const STATUS_KEY = ["/api/admin/drive-export"];
const FILES = ["orders.csv", "subscriptions.csv", "products.csv", "README.md"];

/**
 * The nightly sales export to Google Drive (owner, 2026-11-29), on the Site events page:
 * whether it is connected, how the last run went, a button to run it now, and the files
 * as the site would write them, to look at without going to Drive. The export goes one
 * way; nothing here reads anything back.
 */
export function DriveExportCard() {
  const { toast } = useToast();
  const { data } = useQuery<Status>({ queryKey: STATUS_KEY });
  const run = useMutation({
    mutationFn: async (): Promise<Run> => apiRequest("POST", "/api/admin/drive-export/run"),
    onSuccess: (r) => {
      queryClient.invalidateQueries({ queryKey: STATUS_KEY });
      toast({ title: r.ok ? "Written to Google Drive" : "The export didn't run", description: r.message, variant: r.ok ? undefined : "destructive" });
    },
    onError: (e) => toast({ title: "The export didn't run", description: apiErrorMessage(e, "Something went wrong"), variant: "destructive" }),
  });
  if (!data) return null;
  const last = data.lastRun;

  return (
    <Card data-testid="card-drive-export">
      <CardContent className="space-y-3 p-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1 space-y-1">
            <h2 className="font-semibold">Nightly sales export to Google Drive</h2>
            {data.connected ? (
              <p className="text-sm text-muted-foreground" data-testid="text-drive-export-status">
                Orders, subscriptions and products are written to the &ldquo;{data.folder}&rdquo; folder in {data.account}&rsquo;s Google Drive every night at {data.when},
                replacing the night before. Nothing is read back.
              </p>
            ) : (
              <p className="text-sm text-muted-foreground" data-testid="text-drive-export-status">
                Not connected to Google Drive yet, so nothing is being written. The server still needs {data.missing.join(", ")}. The steps are at the
                top of scripts/google-drive-connect.mjs.
              </p>
            )}
          </div>
          <Button className="shrink-0 self-start" onClick={() => run.mutate()} disabled={!data.connected || run.isPending || data.running} data-testid="button-drive-export-run">
            {(run.isPending || data.running) && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Run now
          </Button>
        </div>

        {last && (
          <div className={`rounded-md border p-3 text-sm ${last.ok ? "" : "border-destructive/50 text-destructive"}`} data-testid="text-drive-export-last">
            <div>
              <span className="font-medium">{last.ok ? "Last run" : "Last run failed"}</span>, {format(new Date(last.at), "MMM d 'at' h:mm a")}: {last.message}
            </div>
            {last.ok && (
              <div className="mt-1 text-muted-foreground">
                {last.files.map((f) => `${f.name}${f.rows == null ? "" : ` ${f.rows.toLocaleString()} rows`}`).join(" · ")}
                {last.folderUrl && (
                  <a href={last.folderUrl} target="_blank" rel="noopener noreferrer" className="ml-2 inline-flex items-center gap-1 text-primary underline underline-offset-2">
                    Open the folder <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                )}
              </div>
            )}
          </div>
        )}

        <p className="text-sm text-muted-foreground">
          The files as the site would write them now:{" "}
          {FILES.map((name, i) => (
            <span key={name}>
              {i > 0 && " · "}
              <a href={`/api/admin/drive-export/files/${name}`} className="text-primary underline underline-offset-2" data-testid={`link-drive-export-${name}`}>
                {name}
              </a>
            </span>
          ))}
        </p>
      </CardContent>
    </Card>
  );
}

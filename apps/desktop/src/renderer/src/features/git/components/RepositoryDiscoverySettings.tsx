import { useTranslation } from "react-i18next";
import { Settings2Icon } from "lucide-react";
import {
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/ui/dialog";
import { useState } from "react";
import type { GitRepositoryDiscoveryOptions } from "cairnly-runtime-bindings/git";
import { Button } from "@/ui/button";
import { Textarea } from "@/ui/textarea";
import { Input } from "@/ui/input";

export const defaultDiscovery = {
  maxDepth: 1,
  ignoredFolders: ["node_modules"],
  scanRepositories: [],
} satisfies GitRepositoryDiscoveryOptions;

export function readDiscovery(key: string): GitRepositoryDiscoveryOptions {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "null");
    if (
      value &&
      Number.isInteger(value.maxDepth) &&
      value.maxDepth >= -1 &&
      value.maxDepth <= 100 &&
      [value.ignoredFolders, value.scanRepositories].every(
        (items) =>
          Array.isArray(items) &&
          items.length <= 100 &&
          items.every(
            (item) => typeof item === "string" && item.length <= 4096,
          ),
      )
    )
      return value;
  } catch {
    /* Storage may be unavailable or contain an older preference. */
  }
  return defaultDiscovery;
}

export function RepositoryDiscoverySettings({
  options,
  onApply,
  disabled,
}: {
  options: GitRepositoryDiscoveryOptions;
  onApply: (options: GitRepositoryDiscoveryOptions) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation("chat");
  const [open, setOpen] = useState(false);
  const [depth, setDepth] = useState(String(options.maxDepth ?? 1));
  const [ignored, setIgnored] = useState(
    (options.ignoredFolders ?? ["node_modules"]).join("\n"),
  );
  const [paths, setPaths] = useState(
    (options.scanRepositories ?? []).join("\n"),
  );
  const [error, setError] = useState("");
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setDepth(String(options.maxDepth ?? 1));
          setIgnored((options.ignoredFolders ?? ["node_modules"]).join("\n"));
          setPaths((options.scanRepositories ?? []).join("\n"));
          setError("");
        }
      }}
    >
      <DialogTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            className="size-7 shrink-0 text-muted-foreground"
            aria-label={t("git_ui_repository_discovery_settings")}
            title={t("git_ui_repository_discovery_settings")}
          />
        }
      >
        <Settings2Icon className="size-3.5" />
      </DialogTrigger>
      <DialogContent className="max-h-[85vh] w-[calc(100%-2rem)] max-w-md overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("git_ui_repository_discovery")}</DialogTitle>
          <DialogDescription>
            {t(
              "git_ui_choose_where_to_look_for_repositories_in_this_workspace",
            )}
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4 text-xs"
          onSubmit={(event) => {
            event.preventDefault();
            const maxDepth = Number(depth);
            const lines = (text: string) => [
              ...new Set(
                text
                  .split("\n")
                  .map((line) => line.trim())
                  .filter(Boolean),
              ),
            ];
            const ignoredFolders = lines(ignored);
            const scanRepositories = lines(paths);
            if (
              !depth.trim() ||
              !Number.isInteger(maxDepth) ||
              maxDepth < -1 ||
              maxDepth > 100 ||
              [ignoredFolders, scanRepositories].some(
                (items) =>
                  items.length > 100 ||
                  items.some((item) => item.length > 4096),
              )
            ) {
              setError(
                t(
                  "git_ui_use_a_depth_from_1_to_100_and_at_most_100_entries_per_list",
                ),
              );
              return;
            }
            setError("");
            onApply({ maxDepth, ignoredFolders, scanRepositories });
            setOpen(false);
          }}
        >
          <label className="block space-y-1">
            <span>{t("git_ui_scan_depth")}</span>
            <Input
              aria-label={t("git_ui_scan_depth")}
              type="number"
              min="-1"
              max="100"
              step="1"
              required
              className="h-8 text-xs md:text-xs"
              value={depth}
              onChange={(event) => setDepth(event.target.value)}
            />
            <span className="block text-muted-foreground">
              {t(
                "git_ui_1_includes_direct_children_0_scans_only_the_root_1_scans_all_depths",
              )}
            </span>
          </label>
          <label className="block space-y-1">
            <span>{t("git_ui_ignored_folder_names")}</span>
            <Textarea
              aria-label={t("git_ui_ignored_folder_names")}
              rows={2}
              className="min-h-12 text-xs"
              value={ignored}
              onChange={(event) => setIgnored(event.target.value)}
            />
          </label>
          <label className="block space-y-1">
            <span>{t("git_ui_additional_repository_paths")}</span>
            <Textarea
              aria-label={t("git_ui_additional_repository_paths")}
              rows={2}
              className="min-h-12 text-xs"
              placeholder="packages/server"
              value={paths}
              onChange={(event) => setPaths(event.target.value)}
            />
            <span className="block text-muted-foreground">
              {t(
                "git_ui_one_workspace_relative_path_per_line_these_bypass_depth_and_folder_exclusions",
              )}
            </span>
          </label>
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
          <Button type="submit" size="sm" variant="outline" disabled={disabled}>
            {t("git_ui_apply_and_scan")}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

import { useState } from "react";

import { useT } from "../i18n";
import { useAppUpdateQuery } from "../queries/appUpdate";
import { BTN, CARD, MUTED } from "./styles";

/**
 * App update check and install. It needs no Google session: the updater talks
 * only to the GitHub release feed, so it is shown on the login screen too.
 *
 * `onlyWhenActionable` hides the card unless an update can be installed or is
 * installing (used on the login screen to keep it uncluttered).
 */
export function AppUpdateCard({ onlyWhenActionable = false, className = "" }: { onlyWhenActionable?: boolean; className?: string }) {
  const t = useT();
  const { status, currentVersion, update, progress, updateError, handleCheck, handleInstall } = useAppUpdater();

  if (
    onlyWhenActionable &&
    !(status === "available" || status === "downloading" || status === "installed" || (status === "error" && update))
  ) {
    return null;
  }

  return (
    <div className={`${CARD} ${className}`}>
      <h3 className="m-0 mb-4 font-semibold">{t("settings.updates")}</h3>
      <div className="flex flex-col gap-4">
        <div className="flex items-center justify-between gap-3">
          <div>
            <p className="m-0 text-[0.92rem] text-[#c7d3f7]">{t("settings.currentVersion")}</p>
            {currentVersion && <p className={`m-0 mt-0.5 font-mono text-xs ${MUTED}`}>v{currentVersion}</p>}
          </div>
          <button
            type="button"
            className={`${BTN} rounded-xl bg-white/10 px-4 py-2 text-sm font-medium text-[#eef4ff] hover:bg-white/15 disabled:opacity-50`}
            disabled={status === "checking" || status === "downloading"}
            onClick={handleCheck}
          >
            {status === "checking" ? t("status.checking") : t("settings.checkUpdates")}
          </button>
        </div>

        {status === "available" && (
          <div className="rounded-xl border border-[rgba(140,165,241,0.2)] bg-[rgba(99,125,255,0.08)] p-4">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <p className="m-0 text-sm font-semibold text-[#9effc3]">
                  {t("settings.updateAvailable", { version: update?.version ?? "" })}
                </p>
                {update?.body && <p className={`m-0 mt-1 whitespace-pre-wrap text-xs ${MUTED}`}>{update.body}</p>}
              </div>
              <button
                type="button"
                className={`${BTN} shrink-0 rounded-xl bg-indigo-500/20 px-4 py-2 text-sm font-medium text-indigo-300 hover:bg-indigo-500/30`}
                onClick={handleInstall}
              >
                {t("settings.install")}
              </button>
            </div>
          </div>
        )}

        {status === "downloading" && (
          <div>
            <p className={`m-0 mb-1 text-sm ${MUTED}`}>
              {t("settings.downloading")}
              {progress && progress.total > 0 ? ` ${Math.round((progress.downloaded / progress.total) * 100)}%` : ""}
            </p>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
              <div
                className="h-full rounded-full bg-indigo-400 transition-all duration-300"
                style={{
                  width: progress && progress.total > 0 ? `${Math.round((progress.downloaded / progress.total) * 100)}%` : "10%",
                }}
              />
            </div>
          </div>
        )}

        {status === "installed" && <p className="m-0 text-sm text-[#9effc3]">{t("settings.restarting")}</p>}

        {status === "up-to-date" && <p className={`m-0 text-sm ${MUTED}`}>{t("settings.upToDate")}</p>}

        {updateError && <p className="m-0 text-sm text-[#ffd5d5]">{updateError}</p>}
      </div>
    </div>
  );
}

// ── useAppUpdater ─────────────────────────────────────────

type UpdateStatus = "idle" | "checking" | "up-to-date" | "available" | "downloading" | "installed" | "error";

interface DownloadProgress {
  downloaded: number;
  total: number;
}

function useAppUpdater() {
  const updateQuery = useAppUpdateQuery();
  const [status, setStatus] = useState<UpdateStatus>("idle");
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);

  const handleCheck = async () => {
    setStatus("checking");
    setInstallError(null);
    await updateQuery.refetch();
    setStatus("idle");
  };

  const handleInstall = async () => {
    const update = updateQuery.data?.update;
    if (!update) return;
    setStatus("downloading");
    setProgress(null);
    setInstallError(null);
    let totalSize = 0;
    let downloaded = 0;
    try {
      await update.downloadAndInstall((event) => {
        switch (event.event) {
          case "Started":
            totalSize = event.data.contentLength ?? 0;
            break;
          case "Progress":
            downloaded += event.data.chunkLength;
            setProgress({ downloaded, total: totalSize });
            break;
          case "Finished":
            setStatus("installed");
            break;
        }
      });
    } catch (e) {
      setInstallError(e instanceof Error ? e.message : String(e));
      setStatus("error");
    }
  };

  const currentVersion = updateQuery.data?.currentVersion ?? null;
  const update = updateQuery.data?.update ?? null;
  const updateError = installError ?? updateQuery.data?.error ?? null;
  const derivedStatus =
    status === "downloading" || status === "installed" || status === "error"
      ? status
      : updateQuery.isFetching
        ? "checking"
        : update
          ? "available"
          : updateError
            ? "error"
            : "up-to-date";

  return { status: derivedStatus, currentVersion, update, progress, updateError, handleCheck, handleInstall };
}

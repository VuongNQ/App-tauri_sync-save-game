import { useState } from "react";

import { useClearAllDriveMutation, useGoogleUserInfoQuery, useLogoutMutation } from "../queries";
import { useSettingsQuery, useUpdateSettingsMutation } from "../queries/settings";
import { AppUpdateCard } from "../components/AppUpdateCard";
import { ConfirmModal } from "../components/ConfirmModal";
import { LanguageSwitcher } from "../components/LanguageSwitcher";
import { useT } from "../i18n";
import {
  BTN,
  CARD,
  DANGER_BTN,
  EYEBROW,
  MUTED,
  TOGGLE_TRACK_ON,
  TOGGLE_TRACK_OFF,
  TOGGLE_THUMB,
  TOGGLE_THUMB_ON,
} from "../components/styles";
import type { AppSettings } from "../types/dashboard";

export function SettingsPage() {
  const { data: userInfo, isLoading, error, refetch } = useGoogleUserInfoQuery();

  const logoutMutation = useLogoutMutation();

  const { data: settings } = useSettingsQuery();

  const updateSettings = useUpdateSettingsMutation();

  const clearAllDrive = useClearAllDriveMutation();
  const t = useT();

  const [showClearModal, setShowClearModal] = useState(false);

  const toggleSetting = (key: keyof AppSettings, value: boolean) => {
    if (!settings) return;
    updateSettings.mutate({ ...settings, [key]: value });
  };

  return (
    <>
      <div>
        <p className={EYEBROW}>{t("settings.eyebrow")}</p>
        <h2 className="m-0">{t("nav.settings")}</h2>
      </div>

      <div className={CARD}>
        <h3 className="m-0 mb-4 font-semibold">{t("language.title")}</h3>
        <div className="flex items-center justify-between gap-3">
          <div>
            <p className="m-0 text-[0.92rem] text-[#c7d3f7]">{t("language.label")}</p>
            <p className={`m-0 mt-0.5 text-xs ${MUTED}`}>{t("language.hint")}</p>
          </div>
          <LanguageSwitcher />
        </div>
      </div>

      <div className={CARD}>
        <h3 className="m-0 mb-4 font-semibold">{t("settings.account")}</h3>
        {isLoading ? (
          <div className="flex items-center gap-4">
            <div className="w-12 h-12 shrink-0 rounded-full animate-pulse bg-[rgba(165,185,255,0.08)]" />
            <div className="flex-1 grid gap-2">
              <div className="h-4 w-32 rounded-xl animate-pulse bg-[rgba(165,185,255,0.08)]" />
              <div className="h-3 w-44 rounded-full animate-pulse bg-[rgba(165,185,255,0.08)]" />
            </div>
          </div>
        ) : userInfo ? (
          <div className="flex items-center gap-4">
            {userInfo.picture && (
              <img src={userInfo.picture} alt="" className="h-12 w-12 rounded-full object-cover" referrerPolicy="no-referrer" />
            )}
            <div className="flex-1 min-w-0">
              {userInfo.name && <p className="m-0 font-medium text-[#eef4ff] truncate">{userInfo.name}</p>}
              <p className={`m-0 text-sm truncate ${MUTED}`}>{userInfo.email}</p>
            </div>
            <button
              type="button"
              className={`${BTN} rounded-xl bg-red-500/15 px-4 py-2 text-sm font-medium text-red-400 hover:bg-red-500/25`}
              disabled={logoutMutation.isPending}
              onClick={() => logoutMutation.mutate()}
            >
              {logoutMutation.isPending ? t("settings.signingOut") : t("settings.signOut")}
            </button>
          </div>
        ) : (
          <div>
            <p className={MUTED}>{t("settings.accountError")}{error ? ` (${error.message})` : ""}</p>
            <p className={`mt-2 text-xs ${MUTED}`}>{t("settings.accountErrorHint")}</p>
            <div className="mt-3 flex gap-2">
              <button
                type="button"
                className={`${BTN} rounded-xl bg-white/10 px-4 py-2 text-sm font-medium text-[#eef4ff] hover:bg-white/15`}
                onClick={() => refetch()}
              >
                {t("common.retry")}
              </button>
              <button
                type="button"
                className={`${BTN} rounded-xl bg-red-500/15 px-4 py-2 text-sm font-medium text-red-400 hover:bg-red-500/25`}
                disabled={logoutMutation.isPending}
                onClick={() => logoutMutation.mutate()}
              >
                {logoutMutation.isPending ? t("settings.signingOut") : t("settings.signOutRelogin")}
              </button>
            </div>
          </div>
        )}
      </div>

      <div className={CARD}>
        <h3 className="m-0 mb-4 font-semibold">{t("settings.syncPrefs")}</h3>
        {settings ? (
          <div className="flex flex-col gap-4">
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="m-0 text-[0.92rem] text-[#c7d3f7]">{t("settings.interval")}</p>
                <p className={`m-0 mt-0.5 text-xs ${MUTED}`}>{t("settings.intervalHint")}</p>
              </div>
              <input
                type="number"
                min={0}
                max={1440}
                aria-label={t("settings.interval")}
                className="w-20 rounded-lg border border-[rgba(140,165,241,0.16)] bg-[rgba(7,12,23,0.84)] px-2.5 py-1.5 text-center text-[#eef4ff] focus:outline-2 focus:outline-[rgba(122,180,255,0.35)] focus:outline-offset-1"
                value={settings.syncIntervalMinutes}
                onChange={(e) => {
                  const val = Math.max(0, Math.min(1440, Number(e.target.value) || 0));
                  updateSettings.mutate({ ...settings, syncIntervalMinutes: val });
                }}
              />
            </div>
          </div>
        ) : (
          <SettingsSectionSkeleton rows={1} />
        )}
      </div>

      <div className={CARD}>
        <h3 className="m-0 mb-4 font-semibold">{t("settings.startup")}</h3>
        {settings ? (
          <div className="flex flex-col gap-4">
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="m-0 text-[0.92rem] text-[#c7d3f7]">{t("settings.tray")}</p>
                <p className={`m-0 mt-0.5 text-xs ${MUTED}`}>
                  {t("settings.trayHint")}
                </p>
              </div>
              <span className="shrink-0 rounded-lg bg-[rgba(109,125,255,0.14)] px-3 py-1 text-xs text-[#a3b0ff]">{t("settings.alwaysOn")}</span>
            </div>
            <ToggleRow
              label={t("settings.startMinimized")}
              description={t("settings.startMinimizedHint")}
              checked={settings.startMinimised}
              onChange={(v) => toggleSetting("startMinimised", v)}
            />
            <ToggleRow
              label={t("settings.runOnStartup")}
              description={t("settings.runOnStartupHint")}
              checked={settings.runOnStartup}
              onChange={(v) => toggleSetting("runOnStartup", v)}
            />
            <ToggleRow
              label={t("settings.autoPull")}
              description={t("settings.autoPullHint")}
              checked={settings.autoPullOnStartup}
              onChange={(v) => toggleSetting("autoPullOnStartup", v)}
            />
          </div>
        ) : (
          <SettingsSectionSkeleton rows={4} />
        )}
      </div>

      <AppUpdateCard />

      {/* Danger Zone */}
      <div className={CARD}>
        <h3 className="m-0 mb-1 font-semibold text-[#ff9e9e]">{t("common.dangerZone")}</h3>
        <p className={`m-0 mb-4 text-sm ${MUTED}`}>
          {t("settings.clearDriveBody")}
        </p>
        <button type="button" className={DANGER_BTN} disabled={clearAllDrive.isPending} onClick={() => setShowClearModal(true)}>
          {clearAllDrive.isPending ? t("login.clearing") : t("settings.clearDrive")}
        </button>
        {clearAllDrive.isError && (
          <p className="m-0 mt-3 text-sm text-[#ffd5d5]">
            {clearAllDrive.error instanceof Error ? clearAllDrive.error.message : t("settings.clearDriveFailed")}
          </p>
        )}
        {clearAllDrive.isSuccess && <p className="m-0 mt-3 text-sm text-[#9effc3]">{t("settings.clearDriveDone")}</p>}
      </div>

      <ConfirmModal
        open={showClearModal}
        title={t("settings.clearDrive")}
        message={t("settings.clearDriveMessage")}
        confirmLabel={t("settings.clearDrive")}
        onConfirm={() => {
          setShowClearModal(false);
          clearAllDrive.mutate();
        }}
        onCancel={() => setShowClearModal(false)}
      />
    </>
  );
}

// ── SettingsSectionSkeleton (same-file helper) ───────────

function SettingsSectionSkeleton({ rows }: { rows: number }) {
  return (
    <div className="flex flex-col gap-4">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="flex items-center justify-between gap-3">
          <div className="grid gap-1.5">
            <div className="h-4 w-40 rounded-xl animate-pulse bg-[rgba(165,185,255,0.08)]" />
            <div className="h-3 w-60 rounded-full animate-pulse bg-[rgba(165,185,255,0.08)]" />
          </div>
          <div className="w-12 h-6 rounded-full shrink-0 animate-pulse bg-[rgba(165,185,255,0.08)]" />
        </div>
      ))}
    </div>
  );
}

// ── ToggleRow (same-file helper) ──────────────────────────

interface ToggleRowProps {
  label: string;
  description: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}

function ToggleRow({ label, description, checked, onChange }: ToggleRowProps) {
  return (
    <div className="flex items-center justify-between gap-3">
      <div>
        <p className="m-0 text-[0.92rem] text-[#c7d3f7]">{label}</p>
        <p className={`m-0 mt-0.5 text-xs ${MUTED}`}>{description}</p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        className={checked ? TOGGLE_TRACK_ON : TOGGLE_TRACK_OFF}
        onClick={() => onChange(!checked)}
      >
        <span className={checked ? TOGGLE_THUMB_ON : TOGGLE_THUMB} />
      </button>
    </div>
  );
}

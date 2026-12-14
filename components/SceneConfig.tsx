"use client";

/**
 * 场景档案面板：常规 / 私密一键切换。
 *
 * 私密场景不是「建议」而是**门槛**：五个会出网的通道必须全部落在本地/内网 Provider 上，
 * 否则服务端直接 409，这里把逐条原因摊开给用户看。切换成功后设置模型与权限立即落盘，
 * 并通过 modelsVersion 让会话重新拉取模型、把活跃会话也切过去。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Loader2, ShieldCheck, ShieldAlert } from "lucide-react";
import { SettingsRow } from "./settings/SettingsPrimitives";
import { ModalSurface } from "./ModalSurface";
import { ErrorNotice } from "./ErrorNotice";
import type { TranslationKey, TranslationValues } from "@/lib/i18n";
import { useI18n } from "./I18nProvider";
import {
  SCENE_LANE_LABEL_KEYS,
  SCENE_MODEL_LANES,
  type SceneLaneIssue,
  type SceneModelLane,
  type SceneName,
  type SceneProfile,
} from "@/lib/scene-profiles";

interface SceneModelOption {
  provider: string;
  id: string;
  name: string;
}

interface SceneProviderInfo {
  id: string;
  baseUrl: string;
  local: boolean;
}

interface SceneAuditResponse {
  ok: boolean;
  issues: SceneLaneIssue[];
  localProviders: string[];
}

interface SceneResponse {
  activeScene: SceneName;
  sceneProfiles: { normal?: SceneProfile; private?: SceneProfile };
  providers: SceneProviderInfo[];
  models: SceneModelOption[];
  audits: { normal: SceneAuditResponse; private: SceneAuditResponse };
  draft: { provider: string; modelId: string; profile: SceneProfile } | null;
}

type Translate = (key: TranslationKey, values?: TranslationValues) => string;

const laneLabel = (lane: SceneModelLane, t: Translate) =>
  t(SCENE_LANE_LABEL_KEYS[lane]);

function refKey(ref?: { provider: string; modelId: string }): string {
  return ref ? `${ref.provider}:${ref.modelId}` : "";
}

function fromKey(key: string): { provider: string; modelId: string } | null {
  const index = key.indexOf(":");
  if (index <= 0) return null;
  const provider = key.slice(0, index);
  const modelId = key.slice(index + 1);
  if (!provider || !modelId) return null;
  return { provider, modelId };
}

function issueText(issue: SceneLaneIssue, t: Translate): string {
  const lane = laneLabel(issue.lane, t);
  if (issue.reason === "unset") {
    return t("settings.scene.issue.unset", { lane });
  }
  if (issue.reason === "unknown-provider") {
    return t("settings.scene.issue.unknownProvider", {
      lane,
      provider: issue.provider ?? "",
    });
  }
  return t(
    issue.baseUrl
      ? "settings.scene.issue.cloudWithUrl"
      : "settings.scene.issue.cloud",
    { lane, provider: issue.provider ?? "", url: issue.baseUrl ?? "" },
  );
}

export function SceneConfig({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const [data, setData] = useState<SceneResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<SceneName | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<SceneLaneIssue[] | null>(null);
  const [lanes, setLanes] = useState<Record<SceneModelLane, string>>({
    model: "",
    autoRoutingFast: "",
    autoRoutingStrong: "",
    imageModel: "",
    decisionModel: "",
  });

  const load = useCallback(() => {
    setLoading(true);
    fetch("/api/scene")
      .then((r) => r.json() as Promise<SceneResponse>)
      .then((payload) => {
        setData(payload);
        const priv = payload.sceneProfiles.private;
        const draft = priv ?? payload.draft?.profile ?? {};
        setLanes({
          model: refKey(draft.model),
          autoRoutingFast: refKey(draft.autoRoutingFast),
          autoRoutingStrong: refKey(draft.autoRoutingStrong),
          imageModel: refKey(draft.imageModel),
          decisionModel: refKey(draft.decisionModel),
        });
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const localProviders = useMemo(
    () => new Set((data?.providers ?? []).filter((p) => p.local).map((p) => p.id)),
    [data],
  );

  // 下拉按 Provider 分组（同 Auto 路由页的 optgroup），选项里不再逐条重复「云端 ·」前缀。
  const providerGroups = useMemo(() => {
    const map = new Map<string, SceneModelOption[]>();
    for (const model of data?.models ?? []) {
      const list = map.get(model.provider);
      if (list) list.push(model);
      else map.set(model.provider, [model]);
    }
    return [...map.entries()];
  }, [data]);

  const profileFromLanes = useCallback((): SceneProfile | null => {
    const profile: SceneProfile = {};
    let any = false;
    for (const lane of SCENE_MODEL_LANES) {
      const ref = fromKey(lanes[lane]);
      if (ref) {
        profile[lane] = ref;
        any = true;
      }
    }
    return any ? profile : null;
  }, [lanes]);

  const applyScene = useCallback(
    async (scene: SceneName) => {
      setBusy(scene);
      setError(null);
      setBlocked(null);
      try {
        const res = await fetch("/api/scene", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            scene,
            ...(scene === "private" ? { profile: profileFromLanes(), saveProfile: true } : {}),
          }),
        });
        const payload = (await res.json()) as {
          error?: string;
          audit?: SceneAuditResponse;
        };
        if (!res.ok) {
          if (payload.audit) setBlocked(payload.audit.issues);
          throw new Error(payload.error ?? `HTTP ${res.status}`);
        }
        onClose();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(null);
      }
    },
    [onClose, profileFromLanes],
  );

  const useDraft = useCallback(() => {
    const draft = data?.draft?.profile;
    if (!draft) return;
    setLanes({
      model: refKey(draft.model),
      autoRoutingFast: refKey(draft.autoRoutingFast),
      autoRoutingStrong: refKey(draft.autoRoutingStrong),
      imageModel: refKey(draft.imageModel),
      decisionModel: refKey(draft.decisionModel),
    });
    setBlocked(null);
  }, [data]);

  const active = data?.activeScene ?? "normal";
  const privateIssues = data?.audits.private.issues ?? [];

  return (
    <ModalSurface
      panelClassName="t-modal is-open settings-shell settings-shell--narrow"
      ariaLabelledBy="scene-config-title"
    >
      <div className="settings-shell-header">
        <h3
          id="scene-config-title"
          className="settings-shell-title"
        >
          {active === "private" ? (
            <ShieldCheck size={14} strokeWidth={1.8} className="text-[var(--success)]" aria-hidden="true" />
          ) : (
            <ShieldAlert size={14} strokeWidth={1.8} className="text-ink-muted" aria-hidden="true" />
          )}
          {t("settings.scene.title")}
        </h3>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("common.close")}
          className="settings-shell-close"
        >
          ✕
        </button>
      </div>

      <div className="settings-shell-body">
        <p className="text-[12px] leading-5 text-ink-muted">
          {t("settings.scene.description")}
        </p>

        {loading ? (
          <p className="flex items-center gap-1.5 text-[12px] text-ink-faint">
            <Loader2 size={12} className="animate-spin" aria-hidden="true" />{" "}
            {t("settings.scene.loading")}
          </p>
        ) : (
          <>
            <p className="text-[12px] text-ink-muted">
              {t("settings.scene.current", {
                scene:
                  active === "private"
                    ? t("settings.scene.private")
                    : t("settings.scene.normal"),
              })}
              {localProviders.size === 0 && ` · ${t("settings.scene.noLocalProvider")}`}
            </p>

            <div className="settings-group">
              {SCENE_MODEL_LANES.map((lane) => (
                <SettingsRow key={lane} label={laneLabel(lane, t)}>
                  <select
                    value={lanes[lane]}
                    aria-label={laneLabel(lane, t)}
                    onChange={(event) =>
                      setLanes((prev) => ({ ...prev, [lane]: event.target.value }))
                    }
                    className="settings-select w-[240px]"
                  >
                    <option value="">{t("settings.scene.laneUnset")}</option>
                    {providerGroups.map(([provider, models]) => (
                      <optgroup
                        key={provider}
                        label={`${localProviders.has(provider) ? t("settings.scene.localTag") : t("settings.scene.cloudTag")}${provider}`}
                      >
                        {models.map((model) => (
                          <option key={`${provider}:${model.id}`} value={`${provider}:${model.id}`}>
                            {model.name}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </SettingsRow>
              ))}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={useDraft}
                disabled={!data?.draft}
                className="flex items-center gap-1.5 settings-button settings-button--ghost disabled:opacity-50"
              >
                {t("settings.scene.autofill")}
              </button>
              <span className="text-[11px] text-ink-faint">
                {t("settings.scene.autofillHint")}
              </span>
            </div>

            {privateIssues.length > 0 && (
              <p className="text-[12px] text-warning">
                {t("settings.scene.privateUnavailable", { count: privateIssues.length })}
              </p>
            )}

            {blocked && blocked.length > 0 && (
              <div className="rounded-md border border-danger-border bg-danger-bg px-3 py-2">
                <p className="text-[12px] text-danger">
                  {t("settings.scene.blocked")}
                </p>
                <ul className="mt-1 flex flex-col gap-0.5">
                  {blocked.map((issue, index) => (
                    <li key={`${issue.lane}-${index}`} className="text-[11px] text-danger">
                      {issueText(issue, t)}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {error && <ErrorNotice className="block text-[12px] text-danger" message={error} />}
          </>
        )}
      </div>

      <div className="settings-shell-footer">
        <button
          type="button"
          onClick={() => void applyScene("normal")}
          disabled={loading || busy !== null}
          className="flex items-center gap-1.5 settings-button settings-button--ghost disabled:opacity-50"
        >
          {busy === "normal" && <Loader2 size={11} className="animate-spin" aria-hidden="true" />}
          {t("settings.scene.toNormal")}
        </button>
        <button
          type="button"
          onClick={() => void applyScene("private")}
          disabled={loading || busy !== null}
          className="flex items-center gap-1.5 settings-button settings-button--primary disabled:opacity-50"
        >
          {busy === "private" && <Loader2 size={11} className="animate-spin" aria-hidden="true" />}
          {t("settings.scene.toPrivate")}
        </button>
      </div>
    </ModalSurface>
  );
}

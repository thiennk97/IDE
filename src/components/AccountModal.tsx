import React, { useEffect, useRef, useState } from "react";
import {
  Bot,
  Check,
  Copy,
  KeyRound,
  Loader2,
  LogOut,
  RefreshCw,
  Send,
  ShieldCheck,
  Sparkles,
  Terminal,
  UserCircle2,
  X,
} from "lucide-react";
import {
  acpAuthStatus,
  acpCancelLogin,
  acpLogin,
  acpLogout,
  acpSubmitLoginCode,
  onAcpAuthLog,
  type AgentProvider,
  type AuthStatusInfo,
} from "../lib/tauri";
import type { ModelQuotaSummary } from "./AgentPanel";

interface AccountModalProps {
  open: boolean;
  provider: AgentProvider;
  onProviderChange: (provider: AgentProvider) => void;
  connected: boolean;
  acpStatusLabel: string;
  modelQuota: ModelQuotaSummary | null;
  onClose: () => void;
  onAccountChanged: () => void;
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

function extractDeviceCode(line: string): string | null {
  const clean = stripAnsi(line).trim();
  const match = clean.match(/\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/);
  return match ? match[1] : null;
}

export const AccountModal: React.FC<AccountModalProps> = ({
  open,
  provider,
  onProviderChange,
  connected,
  acpStatusLabel,
  modelQuota,
  onClose,
  onAccountChanged,
}) => {
  const [selectedTab, setSelectedTab] = useState<AgentProvider>(provider);
  const [authStatus, setAuthStatus] = useState<AuthStatusInfo | null>(null);
  const [busyMode, setBusyMode] = useState<"auto" | "manual" | "apikey" | "logout" | null>(null);
  const [authLogs, setAuthLogs] = useState<string[]>([]);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [deviceCode, setDeviceCode] = useState<string | null>(null);
  const [authCode, setAuthCode] = useState("");
  const [showApiKeyForm, setShowApiKeyForm] = useState(false);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [submittingCode, setSubmittingCode] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const authRunIdRef = useRef(0);
  const copyUrlTimerRef = useRef<number | null>(null);
  const copyCodeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      authRunIdRef.current += 1;
      if (copyUrlTimerRef.current !== null) {
        window.clearTimeout(copyUrlTimerRef.current);
        copyUrlTimerRef.current = null;
      }
      if (copyCodeTimerRef.current !== null) {
        window.clearTimeout(copyCodeTimerRef.current);
        copyCodeTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (open) {
      setSelectedTab(provider);
      setShowApiKeyForm(false);
      setApiKeyInput("");
      setAuthLogs([]);
      setAuthUrl(null);
      setDeviceCode(null);
      setAuthCode("");
      setStatusMessage(null);
      setErrorMsg(null);
      setCopiedUrl(false);
      setCopiedCode(false);
    }
  }, [open, provider]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    acpAuthStatus(selectedTab)
      .then((st) => {
        if (!cancelled) setAuthStatus(st);
      })
      .catch(() => {
        if (!cancelled) setAuthStatus(null);
      });
    return () => {
      cancelled = true;
    };
  }, [open, selectedTab, connected]);

  useEffect(() => {
    if (!open) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    onAcpAuthLog((rawLine) => {
      const line = stripAnsi(rawLine).trim();
      if (!line) return;
      setAuthLogs((prev) => [...prev.slice(-8), line]);
      const urlMatch = line.match(/https?:\/\/[^\s"'<>]+/);
      if (urlMatch) {
        setAuthUrl(urlMatch[0]);
      }
      const code = extractDeviceCode(line);
      if (code) {
        setDeviceCode(code);
      }
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
      }
    }).catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [open]);

  if (!open) return null;

  const isCodex = selectedTab === "codex";
  const isClaude = selectedTab === "claude";

  const resetFeedback = () => {
    setAuthLogs([]);
    setAuthUrl(null);
    setDeviceCode(null);
    setAuthCode("");
    setStatusMessage(null);
    setErrorMsg(null);
  };

  const handleTabSwitch = (next: AgentProvider) => {
    if (busyMode) return;
    setSelectedTab(next);
    setShowApiKeyForm(false);
    resetFeedback();
  };

  const handleClose = () => {
    authRunIdRef.current += 1;
    if (busyMode === "auto" || busyMode === "manual") {
      void acpCancelLogin().catch(() => {});
    }
    setBusyMode(null);
    onClose();
  };

  const finishAuthSuccess = async (msg: string, runId: number, targetTab: AgentProvider) => {
    if (runId !== authRunIdRef.current) return;
    setStatusMessage(msg);
    try {
      const st = await acpAuthStatus(targetTab);
      if (runId !== authRunIdRef.current) return;
      setAuthStatus(st);
    } catch {
      if (runId !== authRunIdRef.current) return;
    }
    if (runId !== authRunIdRef.current) return;
    if (targetTab !== provider) {
      onProviderChange(targetTab);
    } else {
      onAccountChanged();
    }
  };

  const handleSwitchAuto = async () => {
    const runId = ++authRunIdRef.current;
    const targetTab = selectedTab;
    resetFeedback();
    setShowApiKeyForm(false);
    setBusyMode("auto");
    try {
      if (targetTab === "codex") {
        if (authStatus?.authenticated) {
          setStatusMessage("Đang đăng xuất tài khoản Codex cũ...");
          await acpLogout("codex");
          if (runId !== authRunIdRef.current) return;
        }
        setStatusMessage("Đang mở trình duyệt — đăng nhập ChatGPT xong sẽ tự kết nối lại...");
        await acpLogin(false, "codex", "chatgpt");
        if (runId !== authRunIdRef.current) return;
        await finishAuthSuccess("Đăng nhập Codex thành công! Đang kết nối lại...", runId, targetTab);
      } else if (targetTab === "claude") {
        if (authStatus?.authenticated) {
          setStatusMessage("Đang đăng xuất tài khoản Claude cũ...");
          await acpLogout("claude");
          if (runId !== authRunIdRef.current) return;
        }
        setStatusMessage("Đang mở trình duyệt — đăng nhập Claude.ai xong sẽ tự kết nối lại...");
        await acpLogin(false, "claude", "claude");
        if (runId !== authRunIdRef.current) return;
        await finishAuthSuccess("Đăng nhập Claude thành công! Đang kết nối lại...", runId, targetTab);
      } else {
        setStatusMessage("Đang đăng xuất tài khoản cũ...");
        await acpLogout("antigravity");
        if (runId !== authRunIdRef.current) return;
        setStatusMessage("Đang mở trình duyệt — chọn tài khoản Google xong sẽ tự đăng nhập...");
        await acpLogin(false, "antigravity");
        if (runId !== authRunIdRef.current) return;
        await finishAuthSuccess("Đổi tài khoản thành công! Đang kết nối lại Antigravity...", runId, targetTab);
      }
    } catch (err) {
      if (runId !== authRunIdRef.current) return;
      setErrorMsg(String(err));
      setStatusMessage(null);
    } finally {
      if (runId === authRunIdRef.current) {
        setBusyMode(null);
      }
    }
  };

  const handleSwitchWithCode = async () => {
    const runId = ++authRunIdRef.current;
    const targetTab = selectedTab;
    resetFeedback();
    setShowApiKeyForm(false);
    setBusyMode("manual");
    try {
      if (targetTab === "codex") {
        if (authStatus?.authenticated) {
          setStatusMessage("Đang đăng xuất tài khoản Codex cũ...");
          await acpLogout("codex");
          if (runId !== authRunIdRef.current) return;
        }
        setStatusMessage(
          "Mở link bên dưới (có thể dùng cửa sổ ẩn danh) → nhập mã Device Code để hoàn tất đăng nhập:"
        );
        await acpLogin(true, "codex", "device");
        if (runId !== authRunIdRef.current) return;
        await finishAuthSuccess("Đăng nhập Codex thành công! Đang kết nối lại...", runId, targetTab);
      } else if (targetTab === "claude") {
        if (authStatus?.authenticated) {
          setStatusMessage("Đang đăng xuất tài khoản Claude cũ...");
          await acpLogout("claude");
          if (runId !== authRunIdRef.current) return;
        }
        setStatusMessage("Đang mở trình duyệt — đăng nhập Anthropic Console (API billing)...");
        await acpLogin(false, "claude", "console");
        if (runId !== authRunIdRef.current) return;
        await finishAuthSuccess("Đăng nhập Claude Console thành công! Đang kết nối lại...", runId, targetTab);
      } else {
        setStatusMessage("Đang đăng xuất tài khoản cũ...");
        await acpLogout("antigravity");
        if (runId !== authRunIdRef.current) return;
        setStatusMessage(
          "Copy link bên dưới mở bằng cửa sổ ẩn danh → đăng nhập → dán Authorization Code vào ô dưới:"
        );
        await acpLogin(true, "antigravity");
        if (runId !== authRunIdRef.current) return;
        await finishAuthSuccess("Đăng nhập thành công! Đang kết nối lại Antigravity...", runId, targetTab);
      }
    } catch (err) {
      if (runId !== authRunIdRef.current) return;
      setErrorMsg(String(err));
      setStatusMessage(null);
    } finally {
      if (runId === authRunIdRef.current) {
        setBusyMode(null);
      }
    }
  };

  const handleSubmitApiKey = async (e: React.FormEvent) => {
    e.preventDefault();
    const key = apiKeyInput.trim();
    if (!key || busyMode) return;
    const runId = ++authRunIdRef.current;
    const targetTab = selectedTab;
    resetFeedback();
    setBusyMode("apikey");
    try {
      setStatusMessage("Đang lưu OpenAI API Key cho Codex...");
      await acpLogin(false, "codex", "apiKey", key);
      if (runId !== authRunIdRef.current) return;
      setApiKeyInput("");
      setShowApiKeyForm(false);
      await finishAuthSuccess("Đã đăng nhập Codex bằng API Key! Đang kết nối lại...", runId, targetTab);
    } catch (err) {
      if (runId !== authRunIdRef.current) return;
      setErrorMsg(String(err));
      setStatusMessage(null);
    } finally {
      if (runId === authRunIdRef.current) {
        setBusyMode(null);
      }
    }
  };

  const handleSubmitCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!authCode.trim() || submittingCode) return;
    const runId = authRunIdRef.current;
    setSubmittingCode(true);
    setErrorMsg(null);
    try {
      await acpSubmitLoginCode(authCode.trim());
      if (runId !== authRunIdRef.current) return;
      setAuthCode("");
      setStatusMessage("Đã gửi mã xác nhận, đang hoàn tất đăng nhập...");
    } catch (err) {
      if (runId !== authRunIdRef.current) return;
      setErrorMsg(String(err));
    } finally {
      if (runId === authRunIdRef.current) {
        setSubmittingCode(false);
      }
    }
  };

  const handleSignOut = async () => {
    const runId = ++authRunIdRef.current;
    const targetTab = selectedTab;
    resetFeedback();
    setShowApiKeyForm(false);
    setBusyMode("logout");
    try {
      await acpLogout(targetTab);
      if (runId !== authRunIdRef.current) return;
      setStatusMessage(
        targetTab === "codex"
          ? "Đã đăng xuất khỏi tài khoản Codex."
          : targetTab === "claude"
            ? "Đã đăng xuất khỏi tài khoản Claude."
            : "Đã đăng xuất khỏi tài khoản Google."
      );
      const st = await acpAuthStatus(targetTab).catch(() => null);
      if (runId !== authRunIdRef.current) return;
      setAuthStatus(st);
      if (targetTab === provider) {
        onAccountChanged();
      }
    } catch (err) {
      if (runId !== authRunIdRef.current) return;
      setErrorMsg(String(err));
    } finally {
      if (runId === authRunIdRef.current) {
        setBusyMode(null);
      }
    }
  };

  const copyText = async (value: string, kind: "url" | "code") => {
    try {
      await navigator.clipboard.writeText(value);
      if (kind === "url") {
        setCopiedUrl(true);
        if (copyUrlTimerRef.current !== null) {
          window.clearTimeout(copyUrlTimerRef.current);
        }
        copyUrlTimerRef.current = window.setTimeout(() => {
          copyUrlTimerRef.current = null;
          setCopiedUrl(false);
        }, 1600);
      } else {
        setCopiedCode(true);
        if (copyCodeTimerRef.current !== null) {
          window.clearTimeout(copyCodeTimerRef.current);
        }
        copyCodeTimerRef.current = window.setTimeout(() => {
          copyCodeTimerRef.current = null;
          setCopiedCode(false);
        }, 1600);
      }
    } catch {
      // ignore
    }
  };

  const waitingForLogin = busyMode === "auto" || busyMode === "manual";
  const isTabActiveProvider = selectedTab === provider;
  const tabConnected = isTabActiveProvider ? connected : !!authStatus?.authenticated;
  const planTitle = isCodex
    ? authStatus?.plan || (tabConnected ? "Codex Account" : "Chưa đăng nhập")
    : isClaude
      ? authStatus?.plan || (tabConnected ? "Claude Account" : "Chưa đăng nhập")
      : (isTabActiveProvider ? modelQuota?.tierName : authStatus?.plan) ||
        (tabConnected ? "Google Account" : "Chưa kết nối");
  const accountEmail = authStatus?.email?.trim() || "";
  const subLabel = isCodex
    ? (authStatus?.detail && authStatus.detail !== accountEmail
        ? authStatus.detail
        : isTabActiveProvider
          ? acpStatusLabel
          : "OpenAI Codex CLI")
    : isClaude
      ? (authStatus?.detail && authStatus.detail !== accountEmail
          ? authStatus.detail
          : isTabActiveProvider
            ? acpStatusLabel
            : "Anthropic Claude Code CLI")
      : `${isTabActiveProvider ? acpStatusLabel : authStatus?.detail || "Antigravity ACP"}${
          isTabActiveProvider && modelQuota ? ` • ${modelQuota.modelName}` : ""
        }`;

  return (
    <div className="modal-backdrop" onClick={handleClose}>
      <div className="account-modal" onClick={(e) => e.stopPropagation()}>
        <div className="account-modal-header">
          <div className="account-modal-title">
            <UserCircle2 size={16} className="accent-icon" />
            <span>
              {isCodex
                ? "Codex Account (OpenAI)"
                : isClaude
                  ? "Claude Account (Anthropic)"
                  : "Antigravity Account"}
            </span>
          </div>
          <button type="button" className="icon-btn" onClick={handleClose} title="Close">
            <X size={14} />
          </button>
        </div>

        <div className="account-modal-body">
          <div className="account-provider-tabs">
            <button
              type="button"
              className={`account-provider-tab ${selectedTab === "antigravity" ? "active" : ""}`}
              onClick={() => handleTabSwitch("antigravity")}
              disabled={!!busyMode}
            >
              <Sparkles size={13} />
              <span>Antigravity</span>
            </button>
            <button
              type="button"
              className={`account-provider-tab ${selectedTab === "codex" ? "active" : ""}`}
              onClick={() => handleTabSwitch("codex")}
              disabled={!!busyMode}
            >
              <Terminal size={13} />
              <span>Codex</span>
            </button>
            <button
              type="button"
              className={`account-provider-tab ${selectedTab === "claude" ? "active" : ""}`}
              onClick={() => handleTabSwitch("claude")}
              disabled={!!busyMode}
            >
              <Bot size={13} />
              <span>Claude</span>
            </button>
          </div>

          <div className="account-card">
            <div className="account-card-top">
              <div className="account-avatar">
                {isCodex ? <Terminal size={18} /> : isClaude ? <Bot size={18} /> : <Sparkles size={18} />}
              </div>
              <div className="account-info">
                <div className="account-plan">
                  {planTitle}
                  <span className={`account-status-pill ${tabConnected ? "online" : "offline"}`}>
                    {tabConnected ? "Connected" : "Offline"}
                  </span>
                </div>
                {accountEmail && (
                  <div className="account-email" title={accountEmail}>
                    {accountEmail}
                  </div>
                )}
                <div className="account-sub">{subLabel}</div>
              </div>
            </div>
            <div className="account-hint">
              <ShieldCheck size={12} />
              {isCodex ? (
                <span>
                  Bấm <strong>Đăng nhập ChatGPT</strong> để mở trình duyệt và tự kết nối (Plus/Pro/Team),
                  hoặc chọn <strong>Device Code</strong> (ẩn danh) / <strong>API Key</strong>.
                </span>
              ) : isClaude ? (
                <span>
                  Bấm <strong>Đăng nhập Claude.ai</strong> cho gói Pro/Max/Team,
                  hoặc chọn <strong>Anthropic Console</strong> để dùng tài khoản API billing.
                </span>
              ) : (
                <span>
                  Chọn <strong>Tự động</strong> để trình duyệt tự redirect về app sau khi đăng nhập,
                  hoặc chọn <strong>Dán Code (Ẩn danh)</strong> nếu muốn mở link ở profile/cửa sổ khác.
                </span>
              )}
            </div>
          </div>

          {statusMessage && (
            <div className="account-notice info">
              {busyMode && <Loader2 size={13} className="spin" />}
              <span>{statusMessage}</span>
            </div>
          )}

          {authUrl && (
            <div className="account-auth-url">
              <div className="account-auth-url-label">
                {isCodex
                  ? "Link đăng nhập OpenAI:"
                  : isClaude
                    ? "Link đăng nhập Anthropic:"
                    : "Link đăng nhập Google:"}
              </div>
              <div className="account-auth-url-row">
                <span className="account-auth-url-text">{authUrl}</span>
                <button
                  type="button"
                  className="topbar-btn"
                  onClick={() => void copyText(authUrl, "url")}
                >
                  {copiedUrl ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedUrl ? "Copied" : "Copy Link"}</span>
                </button>
              </div>
            </div>
          )}

          {isCodex && deviceCode && (
            <div className="account-auth-url">
              <div className="account-auth-url-label">Mã xác nhận (Device Code):</div>
              <div className="account-auth-url-row">
                <span className="account-device-code">{deviceCode}</span>
                <button
                  type="button"
                  className="topbar-btn"
                  onClick={() => void copyText(deviceCode, "code")}
                >
                  {copiedCode ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedCode ? "Copied" : "Copy Code"}</span>
                </button>
              </div>
            </div>
          )}

          {!isCodex && !isClaude && waitingForLogin && (
            <form className="account-code-form" onSubmit={handleSubmitCode}>
              <input
                type="text"
                className="account-code-input"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                value={authCode}
                onChange={(e) => setAuthCode(e.target.value)}
                placeholder="Dán Authorization Code từ Google vào đây (nếu được hỏi)..."
                autoFocus={busyMode === "manual"}
              />
              <button
                type="submit"
                className="account-btn primary"
                disabled={!authCode.trim() || submittingCode}
              >
                <Send size={12} />
                <span>Xác nhận</span>
              </button>
            </form>
          )}

          {isCodex && showApiKeyForm && (
            <form className="account-code-form" onSubmit={handleSubmitApiKey}>
              <input
                type="password"
                className="account-code-input"
                value={apiKeyInput}
                onChange={(e) => setApiKeyInput(e.target.value)}
                placeholder="Dán OpenAI API Key (sk-...) vào đây..."
                autoFocus
              />
              <button
                type="submit"
                className="account-btn primary"
                disabled={!apiKeyInput.trim() || !!busyMode}
              >
                {busyMode === "apikey" ? <Loader2 size={12} className="spin" /> : <Send size={12} />}
                <span>Lưu Key</span>
              </button>
            </form>
          )}

          {authLogs.length > 0 && !errorMsg && (
            <div className="account-log-box">
              {authLogs.map((l, idx) => (
                <div key={idx}>{l}</div>
              ))}
            </div>
          )}

          {errorMsg && <div className="account-notice error">{errorMsg}</div>}

          <div className="account-actions">
            <button
              type="button"
              className="account-btn primary"
              onClick={handleSwitchAuto}
              disabled={!!busyMode}
            >
              {busyMode === "auto" ? (
                <Loader2 size={13} className="spin" />
              ) : (
                <RefreshCw size={13} />
              )}
              <span>
                {isCodex
                  ? tabConnected
                    ? "Đổi tài khoản ChatGPT"
                    : "Đăng nhập ChatGPT"
                  : isClaude
                    ? tabConnected
                      ? "Đổi tài khoản Claude.ai"
                      : "Đăng nhập Claude.ai"
                    : "Đổi tài khoản (Tự động)"}
              </span>
            </button>

            <button
              type="button"
              className="account-btn"
              onClick={handleSwitchWithCode}
              disabled={!!busyMode}
            >
              {busyMode === "manual" ? (
                <Loader2 size={13} className="spin" />
              ) : (
                <KeyRound size={13} />
              )}
              <span>
                {isCodex
                  ? "Device Code"
                  : isClaude
                    ? "Anthropic Console"
                    : "Dán Code (Ẩn danh)"}
              </span>
            </button>

            {isCodex && (
              <button
                type="button"
                className="account-btn"
                onClick={() => setShowApiKeyForm((v) => !v)}
                disabled={!!busyMode}
              >
                <KeyRound size={13} />
                <span>API Key</span>
              </button>
            )}

            <button
              type="button"
              className="account-btn danger"
              onClick={handleSignOut}
              disabled={!!busyMode}
            >
              {busyMode === "logout" ? (
                <Loader2 size={13} className="spin" />
              ) : (
                <LogOut size={13} />
              )}
              <span>Đăng xuất</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

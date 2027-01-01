import React, { useMemo } from "react";
import { Check, ShieldAlert, ShieldCheck, X } from "lucide-react";
import type { PendingPermissionRequest } from "../../lib/tauri";
import { formatToolPayloadForDisplay } from "../../lib/toolDetailUtils";

interface PermissionGateCardProps {
  request: PendingPermissionRequest;
  queueCount: number;
  busy: boolean;
  onRespond: (
    requestId: string,
    decision: "allow_once" | "allow_session" | "deny",
    optionId?: string
  ) => void;
}

export const PermissionGateCard: React.FC<PermissionGateCardProps> = React.memo(
  ({ request, queueCount, busy, onRespond }) => {
    const previewText = useMemo(
      () => formatToolPayloadForDisplay(request.rawInput),
      [request.rawInput]
    );

    const optOnce = request.options.find((o) => o.kind === "allow_once");
    const optSession = request.options.find((o) => o.kind === "allow_session");
    const optDeny = request.options.find((o) => o.kind === "deny");

    return (
      <div className="permission-gate-card" role="alertdialog" aria-label="Agent permission request">
        <div className="permission-gate-header">
          <ShieldAlert size={14} className="permission-gate-icon" />
          <span className="permission-gate-title" title={request.title}>
            {request.title}
          </span>
          {queueCount > 1 && (
            <span className="permission-gate-count">1/{queueCount}</span>
          )}
        </div>
        {request.detail && (
          <div className="permission-gate-detail">{request.detail}</div>
        )}
        {previewText && (
          <pre className="permission-gate-pre">{previewText}</pre>
        )}
        <div className="permission-gate-actions">
          <button
            type="button"
            className="perm-btn allow"
            disabled={busy}
            onClick={() => onRespond(request.requestId, "allow_once", optOnce?.optionId)}
          >
            <Check size={12} />
            <span>{optOnce?.label || "Allow once"}</span>
          </button>
          {(optSession || request.options.length === 0) && (
            <button
              type="button"
              className="perm-btn session"
              disabled={busy}
              onClick={() => onRespond(request.requestId, "allow_session", optSession?.optionId)}
            >
              <ShieldCheck size={12} />
              <span>{optSession?.label || "Always allow"}</span>
            </button>
          )}
          <button
            type="button"
            className="perm-btn deny"
            disabled={busy}
            onClick={() => onRespond(request.requestId, "deny", optDeny?.optionId || undefined)}
          >
            <X size={12} />
            <span>{optDeny?.label || "Deny"}</span>
          </button>
        </div>
      </div>
    );
  }
);

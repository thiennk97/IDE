import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { Code2, FolderOpen, Maximize2, MessageSquarePlus, ZoomIn, ZoomOut } from "lucide-react";
import { OS_FILE_MANAGER_NAME } from "../lib/pathUtils";

const MAX_RENDER_DIM = 12000;

interface ImageViewerProps {
  path: string;
  name: string;
  dataUrl?: string;
  version?: number;
  mimeType: string;
  sizeBytes: number;
  onRevealInFinder: (path: string) => void;
  onAttachToAgent: (path: string) => void;
  onOpenAsText?: (path: string) => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const ImageViewer: React.FC<ImageViewerProps> = ({
  path,
  name,
  dataUrl,
  version,
  mimeType,
  sizeBytes,
  onRevealInFinder,
  onAttachToAgent,
  onOpenAsText,
}) => {
  const [zoom, setZoom] = useState<number | "fit">("fit");
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const [loadError, setLoadError] = useState(false);
  const canvasRef = useRef<HTMLDivElement | null>(null);

  const imgSrc = useMemo(() => {
    if (dataUrl) return dataUrl;
    const base = convertFileSrc(path);
    return version && version > 1 ? `${base}?v=${version}` : base;
  }, [dataUrl, path, version]);

  useEffect(() => {
    setZoom("fit");
    setDims(null);
    setLoadError(false);
  }, [path, dataUrl, version]);

  const maxZoom = useMemo(() => {
    if (!dims || dims.w <= 0 || dims.h <= 0) return 8;
    const dimLimit = Math.min(MAX_RENDER_DIM / dims.w, MAX_RENDER_DIM / dims.h);
    return Math.max(0.1, Math.min(8, dimLimit));
  }, [dims]);

  const effectiveZoom = zoom === "fit" ? "fit" : Math.min(zoom, maxZoom);

  const isSvg = mimeType === "image/svg+xml" || path.toLowerCase().endsWith(".svg");

  const zoomIn = useCallback(
    () =>
      setZoom((z) => {
        const cur = z === "fit" ? Math.min(1, maxZoom) : Math.min(z, maxZoom);
        return Math.min(maxZoom, Math.round(cur * 1.25 * 100) / 100);
      }),
    [maxZoom]
  );

  const zoomOut = useCallback(
    () =>
      setZoom((z) => {
        const cur = z === "fit" ? Math.min(1, maxZoom) : Math.min(z, maxZoom);
        return Math.max(0.1, Math.round((cur / 1.25) * 100) / 100);
      }),
    [maxZoom]
  );

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const handleWheel = (e: WheelEvent) => {
      if (e.metaKey || e.ctrlKey) {
        e.preventDefault();
        if (e.deltaY < 0) zoomIn();
        else zoomOut();
      }
    };
    el.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", handleWheel);
    };
  }, [zoomIn, zoomOut]);

  return (
    <div className="image-viewer">
      <div className="image-viewer-toolbar">
        <div className="image-viewer-meta">
          <span className="image-viewer-name" title={path}>
            {name}
          </span>
          {dims && (
            <span className="image-viewer-chip">
              {dims.w} × {dims.h}
            </span>
          )}
          <span className="image-viewer-chip">{formatBytes(sizeBytes)}</span>
          <span className="image-viewer-chip">{mimeType.replace("image/", "").toUpperCase()}</span>
        </div>

        <div className="image-viewer-actions">
          <button type="button" className="image-viewer-btn" onClick={zoomOut} title="Thu nhỏ">
            <ZoomOut size={13} />
          </button>
          <button
            type="button"
            className={`image-viewer-btn ${effectiveZoom === "fit" ? "active" : ""}`}
            onClick={() => setZoom("fit")}
            title="Vừa khung"
          >
            <Maximize2 size={12} />
            <span>{effectiveZoom === "fit" ? "Fit" : `${Math.round(effectiveZoom * 100)}%`}</span>
          </button>
          <button type="button" className="image-viewer-btn" onClick={zoomIn} title="Phóng to">
            <ZoomIn size={13} />
          </button>
          <button
            type="button"
            className="image-viewer-btn"
            onClick={() => setZoom(Math.min(1, maxZoom))}
            title="Kích thước gốc (100%)"
          >
            <span>100%</span>
          </button>
          {isSvg && onOpenAsText && (
            <button
              type="button"
              className="image-viewer-btn"
              onClick={() => onOpenAsText(path)}
              title="Mở mã nguồn SVG"
            >
              <Code2 size={13} />
              <span>Code</span>
            </button>
          )}
          <button
            type="button"
            className="image-viewer-btn"
            onClick={() => onRevealInFinder(path)}
            title={`Hiển thị trong ${OS_FILE_MANAGER_NAME}`}
          >
            <FolderOpen size={13} />
          </button>
          <button
            type="button"
            className="image-viewer-btn primary"
            onClick={() => onAttachToAgent(path)}
            title="Đính kèm ảnh này vào khung chat Agent"
          >
            <MessageSquarePlus size={13} />
            <span>Hỏi Agent</span>
          </button>
        </div>
      </div>

      <div ref={canvasRef} className="image-viewer-canvas">
        {loadError ? (
          <div className="image-viewer-error">
            Không thể hiển thị định dạng ảnh này trong WebView ({mimeType}). Bạn có thể bấm nút{" "}
            {OS_FILE_MANAGER_NAME} hoặc gửi trực tiếp cho Agent.
          </div>
        ) : (
          <img
            src={imgSrc}
            alt={name}
            className={`image-viewer-img ${effectiveZoom === "fit" ? "fit" : ""}`}
            style={
              effectiveZoom === "fit"
                ? undefined
                : dims
                  ? {
                      width: `${Math.min(MAX_RENDER_DIM, Math.round(dims.w * effectiveZoom))}px`,
                      height: `${Math.min(MAX_RENDER_DIM, Math.round(dims.h * effectiveZoom))}px`,
                    }
                  : { transform: `scale(${effectiveZoom})` }
            }
            onLoad={(e) => {
              const img = e.currentTarget;
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setDims({ w: img.naturalWidth, h: img.naturalHeight });
              }
            }}
            onError={() => setLoadError(true)}
            draggable={false}
          />
        )}
      </div>
    </div>
  );
};

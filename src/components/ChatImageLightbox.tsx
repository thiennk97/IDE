import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Image as ImageIcon,
  ImageOff,
  Maximize2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";

const MAX_RENDER_DIM = 12000;

export interface ChatPreviewImage {
  src: string;
  label: string;
  absPath?: string;
}

interface ChatImageThumbProps {
  image: ChatPreviewImage;
  variant: "composer" | "message";
  onPreview: () => void;
  onRemove?: () => void;
}

export const ChatImageThumb: React.FC<ChatImageThumbProps> = ({
  image,
  variant,
  onPreview,
  onRemove,
}) => {
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    setMissing(false);
  }, [image.src]);

  if (missing) {
    const missingTitle = image.absPath
      ? `Ảnh không còn tồn tại tại đường dẫn gốc: ${image.absPath}`
      : "Ảnh không còn tồn tại tại đường dẫn gốc";
    if (variant === "composer") {
      return (
        <span className="attached-chip image missing" title={missingTitle}>
          <ImageIcon size={11} />
          <span className="attached-chip-name">{image.label}</span>
          {onRemove && (
            <button
              type="button"
              className="attached-chip-remove"
              onClick={onRemove}
              aria-label={`Xóa ${image.label}`}
            >
              <X size={10} />
            </button>
          )}
        </span>
      );
    }
    return (
      <span className="msg-attachment-pill missing" title={missingTitle}>
        <ImageIcon size={11} />
        <span>{image.label}</span>
      </span>
    );
  }

  return (
    <div
      className={variant === "composer" ? "composer-image-thumb" : "msg-image-thumb"}
      title={image.absPath || image.label}
    >
      <button
        type="button"
        className="chat-image-thumb-btn"
        onClick={onPreview}
        aria-label={`Xem ảnh ${image.label}`}
      >
        <img
          src={image.src}
          alt={image.label}
          loading="lazy"
          draggable={false}
          onError={() => setMissing(true)}
        />
        <span className="chat-image-thumb-overlay" aria-hidden="true">
          <ZoomIn size={variant === "composer" ? 13 : 15} />
        </span>
      </button>
      {variant === "composer" && onRemove && (
        <button
          type="button"
          className="composer-image-thumb-remove"
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
          aria-label={`Xóa ${image.label}`}
          title="Xóa ảnh"
        >
          <X size={10} />
        </button>
      )}
    </div>
  );
};

interface ChatImageLightboxProps {
  images: ChatPreviewImage[];
  initialIndex: number;
  onClose: () => void;
  onOpenInEditor?: (absPath: string) => void;
}

export const ChatImageLightbox: React.FC<ChatImageLightboxProps> = ({
  images,
  initialIndex,
  onClose,
  onOpenInEditor,
}) => {
  const safeInitial =
    images.length > 0 ? Math.min(Math.max(0, initialIndex), images.length - 1) : 0;
  const [index, setIndex] = useState(safeInitial);
  const [zoom, setZoom] = useState<number | "fit">("fit");
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const [loadError, setLoadError] = useState(false);
  const stageRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setIndex(
      images.length > 0 ? Math.min(Math.max(0, initialIndex), images.length - 1) : 0
    );
  }, [images, initialIndex]);

  const clampedIndex =
    images.length > 0 ? Math.min(Math.max(0, index), images.length - 1) : 0;
  const current = images[clampedIndex];

  useEffect(() => {
    setZoom("fit");
    setDims(null);
    setLoadError(false);
  }, [clampedIndex, current?.src]);

  const maxZoom = useMemo(() => {
    if (!dims || dims.w <= 0 || dims.h <= 0) return 8;
    const dimLimit = Math.min(MAX_RENDER_DIM / dims.w, MAX_RENDER_DIM / dims.h);
    return Math.max(0.1, Math.min(8, dimLimit));
  }, [dims]);

  const effectiveZoom = zoom === "fit" ? "fit" : Math.min(zoom, maxZoom);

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

  const goPrev = useCallback(() => {
    if (images.length <= 1) return;
    setIndex((cur) => (cur - 1 + images.length) % images.length);
  }, [images.length]);

  const goNext = useCallback(() => {
    if (images.length <= 1) return;
    setIndex((cur) => (cur + 1) % images.length);
  }, [images.length]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowLeft" && images.length > 1) {
        e.preventDefault();
        goPrev();
      } else if (e.key === "ArrowRight" && images.length > 1) {
        e.preventDefault();
        goNext();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [goNext, goPrev, images.length, onClose]);

  useEffect(() => {
    const el = stageRef.current;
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

  if (!current) return null;

  return (
    <div
      className="chat-lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Xem trước ảnh ${current.label}`}
      onClick={onClose}
    >
      <div className="chat-lightbox-toolbar" onClick={(e) => e.stopPropagation()}>
        <div className="chat-lightbox-meta">
          <span className="chat-lightbox-name" title={current.absPath || current.label}>
            {current.label}
          </span>
          {dims && (
            <span className="chat-lightbox-chip">
              {dims.w} × {dims.h}
            </span>
          )}
          {images.length > 1 && (
            <span className="chat-lightbox-chip">
              {clampedIndex + 1} / {images.length}
            </span>
          )}
        </div>

        <div className="chat-lightbox-actions">
          <button type="button" className="chat-lightbox-btn" onClick={zoomOut} title="Thu nhỏ">
            <ZoomOut size={14} />
          </button>
          <button
            type="button"
            className={`chat-lightbox-btn ${effectiveZoom === "fit" ? "active" : ""}`}
            onClick={() => setZoom("fit")}
            title="Vừa khung"
          >
            <Maximize2 size={13} />
            <span>{effectiveZoom === "fit" ? "Fit" : `${Math.round(effectiveZoom * 100)}%`}</span>
          </button>
          <button type="button" className="chat-lightbox-btn" onClick={zoomIn} title="Phóng to">
            <ZoomIn size={14} />
          </button>
          <button
            type="button"
            className="chat-lightbox-btn"
            onClick={() => setZoom(Math.min(1, maxZoom))}
            title="Kích thước gốc (100%)"
          >
            <span>100%</span>
          </button>
          {current.absPath && onOpenInEditor && (
            <button
              type="button"
              className="chat-lightbox-btn"
              onClick={() => {
                onOpenInEditor(current.absPath!);
                onClose();
              }}
              title="Mở trong tab"
            >
              <ExternalLink size={13} />
              <span>Mở trong tab</span>
            </button>
          )}
          <button
            type="button"
            className="chat-lightbox-btn close"
            onClick={onClose}
            title="Đóng (Esc)"
            aria-label="Đóng"
          >
            <X size={15} />
          </button>
        </div>
      </div>

      <div ref={stageRef} className="chat-lightbox-stage">
        {images.length > 1 && (
          <button
            type="button"
            className="chat-lightbox-nav prev"
            onClick={(e) => {
              e.stopPropagation();
              goPrev();
            }}
            aria-label="Ảnh trước"
          >
            <ChevronLeft size={22} />
          </button>
        )}

        <div className="chat-lightbox-content" onClick={(e) => e.stopPropagation()}>
          {loadError ? (
            <div className="chat-lightbox-missing">
              <ImageOff size={28} />
              <div className="chat-lightbox-missing-title">
                Ảnh không còn tồn tại tại đường dẫn gốc
              </div>
              {current.absPath && (
                <div className="chat-lightbox-missing-path">{current.absPath}</div>
              )}
            </div>
          ) : (
            <img
              src={current.src}
              alt={current.label}
              className={`chat-lightbox-img ${effectiveZoom === "fit" ? "fit" : ""}`}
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

        {images.length > 1 && (
          <button
            type="button"
            className="chat-lightbox-nav next"
            onClick={(e) => {
              e.stopPropagation();
              goNext();
            }}
            aria-label="Ảnh tiếp theo"
          >
            <ChevronRight size={22} />
          </button>
        )}
      </div>
    </div>
  );
};

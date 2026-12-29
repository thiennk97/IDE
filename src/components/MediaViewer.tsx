import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ExternalLink,
  FolderOpen,
  MessageSquarePlus,
  Music2,
  Repeat,
} from "lucide-react";
import {
  convertFileSrc,
  openWithDefaultApp,
  readFileBinaryBase64,
  type MediaFileKind,
} from "../lib/tauri";
import { OS_FILE_MANAGER_NAME } from "../lib/pathUtils";
import { FileIcon } from "./FileIcon";

interface MediaViewerProps {
  path: string;
  name: string;
  kind: MediaFileKind;
  mimeType: string;
  sizeBytes: number;
  version: number;
  onRevealInFinder: (path: string) => void;
  onAttachToAgent: (path: string) => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function base64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2];

export const MediaViewer: React.FC<MediaViewerProps> = ({
  path,
  name,
  kind,
  mimeType,
  sizeBytes,
  version,
  onRevealInFinder,
  onAttachToAgent,
}) => {
  const [pdfBlobUrl, setPdfBlobUrl] = useState<string | null>(null);
  const [fontFamilyName, setFontFamilyName] = useState<string | null>(null);
  const [fontSample, setFontSample] = useState(
    "MatchBoxIDE — Tiếng Việt có dấu: Đặng Thị Ánh Nguyệt 0123456789 !@#$%&*"
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [loop, setLoop] = useState(false);
  const [videoDims, setVideoDims] = useState<{ w: number; h: number } | null>(null);

  const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null);

  const assetUrl = useMemo(() => {
    if (kind === "video" || kind === "audio" || kind === "pdf" || kind === "font") {
      const base = convertFileSrc(path);
      return version > 1 ? `${base}?v=${version}` : base;
    }
    return "";
  }, [path, kind, version]);

  useEffect(() => {
    setError(null);
    setVideoDims(null);
    setPlaybackRate(1);
  }, [path, version]);

  useEffect(() => {
    if (mediaRef.current) {
      mediaRef.current.playbackRate = playbackRate;
    }
  }, [playbackRate]);

  // Teardown <video>/<audio> decoder buffers on file/kind/version change or unmount
  useEffect(() => {
    if (kind !== "video" && kind !== "audio") return;
    const el = mediaRef.current;
    return () => {
      const target = el ?? mediaRef.current;
      if (!target) return;
      try {
        target.pause();
        target.removeAttribute("src");
        target.load();
      } catch {
        // ignore
      }
    };
  }, [path, kind, version, error]);

  // Load PDF as Blob URL via asset protocol (with base64 fallback)
  useEffect(() => {
    if (kind !== "pdf") {
      setPdfBlobUrl(null);
      return;
    }
    let cancelled = false;
    let createdUrl: string | null = null;
    const controller = new AbortController();
    setPdfBlobUrl(null);
    setLoading(true);
    setError(null);

    const loadPdf = async () => {
      let blob: Blob;
      try {
        const resp = await fetch(assetUrl, { signal: controller.signal });
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status}`);
        }
        const rawBlob = await resp.blob();
        blob =
          rawBlob.type === "application/pdf"
            ? rawBlob
            : new Blob([rawBlob], { type: "application/pdf" });
      } catch {
        if (cancelled || controller.signal.aborted) return;
        const res = await readFileBinaryBase64(path);
        if (cancelled) return;
        const bytes = base64ToUint8Array(res.dataBase64);
        blob = new Blob([bytes], { type: "application/pdf" });
      }
      if (cancelled) return;
      createdUrl = URL.createObjectURL(blob);
      setPdfBlobUrl(createdUrl);
    };

    void loadPdf()
      .catch((err) => {
        if (!cancelled) setError(String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [path, kind, version, assetUrl]);

  // Load Font via asset protocol + FontFace API (with base64 fallback)
  useEffect(() => {
    if (kind !== "font") {
      setFontFamilyName(null);
      return;
    }
    let cancelled = false;
    let loadedFace: FontFace | null = null;
    const controller = new AbortController();
    setFontFamilyName(null);
    setLoading(true);
    setError(null);

    const loadFont = async () => {
      let source: ArrayBuffer | Uint8Array<ArrayBuffer>;
      try {
        const resp = await fetch(assetUrl, { signal: controller.signal });
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status}`);
        }
        source = await resp.arrayBuffer();
      } catch {
        if (cancelled || controller.signal.aborted) return;
        const res = await readFileBinaryBase64(path);
        if (cancelled) return;
        source = base64ToUint8Array(res.dataBase64);
      }
      if (cancelled) return;
      const fam = `mb-preview-font-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const face = new FontFace(fam, source);
      const readyFace = await face.load();
      if (cancelled) return;
      loadedFace = readyFace;
      document.fonts.add(loadedFace);
      setFontFamilyName(fam);
    };

    void loadFont()
      .catch((err) => {
        if (!cancelled) setError(String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
      if (loadedFace) {
        try {
          document.fonts.delete(loadedFace);
        } catch {
          // ignore
        }
      }
    };
  }, [path, kind, version, assetUrl]);

  const handleOpenExternal = () => {
    void openWithDefaultApp(path).catch((err) => setError(String(err)));
  };

  const extLabel = (name.split(".").pop() || kind).toUpperCase();

  return (
    <div className="media-viewer">
      <div className="image-viewer-toolbar">
        <div className="image-viewer-meta">
          <FileIcon name={name} size={15} />
          <span className="image-viewer-name" title={path}>
            {name}
          </span>
          <span className="image-viewer-chip">{extLabel}</span>
          {videoDims && (
            <span className="image-viewer-chip">
              {videoDims.w} × {videoDims.h}
            </span>
          )}
          <span className="image-viewer-chip">{formatBytes(sizeBytes)}</span>
        </div>

        <div className="image-viewer-actions">
          {(kind === "video" || kind === "audio") && (
            <>
              <select
                className="media-speed-select"
                value={playbackRate}
                onChange={(e) => setPlaybackRate(Number(e.target.value))}
                title="Tốc độ phát"
              >
                {SPEED_OPTIONS.map((sp) => (
                  <option key={sp} value={sp}>
                    {sp}x
                  </option>
                ))}
              </select>
              <button
                type="button"
                className={`image-viewer-btn ${loop ? "active" : ""}`}
                onClick={() => setLoop((v) => !v)}
                title="Lặp lại (Loop)"
              >
                <Repeat size={12} />
                <span>Loop</span>
              </button>
            </>
          )}
          <button
            type="button"
            className="image-viewer-btn"
            onClick={handleOpenExternal}
            title="Mở bằng ứng dụng mặc định của hệ thống"
          >
            <ExternalLink size={12} />
            <span>Mở ngoài</span>
          </button>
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
            title="Đính kèm file này vào khung chat Agent"
          >
            <MessageSquarePlus size={13} />
            <span>Hỏi Agent</span>
          </button>
        </div>
      </div>

      <div className={`media-viewer-body kind-${kind}`}>
        {loading ? (
          <div className="media-loading-state">
            <img
              src="/mb-logo-app.png"
              alt=""
              className="mb-logo-loading"
              style={{ width: 28, height: 28 }}
            />
            <span>Đang tải {name}...</span>
          </div>
        ) : error ? (
          <div className="media-fallback-card">
            <FileIcon name={name} size={42} />
            <div className="media-fallback-title">{name}</div>
            <div className="media-fallback-desc">
              Không thể phát/hiển thị trực tiếp trong WebView ({error}).
            </div>
            <div className="media-fallback-actions">
              <button
                type="button"
                className="image-viewer-btn primary"
                onClick={handleOpenExternal}
              >
                <ExternalLink size={13} />
                <span>Mở bằng ứng dụng mặc định</span>
              </button>
              <button
                type="button"
                className="image-viewer-btn"
                onClick={() => onRevealInFinder(path)}
              >
                <FolderOpen size={13} />
                <span>Mở trong {OS_FILE_MANAGER_NAME}</span>
              </button>
            </div>
          </div>
        ) : kind === "pdf" && pdfBlobUrl ? (
          <iframe
            src={pdfBlobUrl}
            title={name}
            className="media-pdf-frame"
          />
        ) : kind === "video" ? (
          <div className="media-video-stage">
            <video
              key={`${path}:${version}`}
              ref={(el) => {
                mediaRef.current = el;
              }}
              src={assetUrl}
              controls
              playsInline
              loop={loop}
              preload="metadata"
              className="media-video-player"
              onLoadedMetadata={(e) => {
                const v = e.currentTarget;
                if (v.videoWidth && v.videoHeight) {
                  setVideoDims({ w: v.videoWidth, h: v.videoHeight });
                }
                v.playbackRate = playbackRate;
              }}
              onError={() => {
                setError(`Định dạng/codec video chưa được WebView hỗ trợ (${mimeType})`);
              }}
            />
          </div>
        ) : kind === "audio" ? (
          <div className="media-audio-card">
            <div className="media-audio-disc">
              <Music2 size={34} />
            </div>
            <div className="media-audio-title">{name}</div>
            <div className="media-audio-meta">
              {extLabel} • {formatBytes(sizeBytes)}
            </div>
            <audio
              key={`${path}:${version}`}
              ref={(el) => {
                mediaRef.current = el;
              }}
              src={assetUrl}
              controls
              loop={loop}
              preload="metadata"
              className="media-audio-player"
              onLoadedMetadata={(e) => {
                e.currentTarget.playbackRate = playbackRate;
              }}
              onError={() => {
                setError(`Định dạng âm thanh chưa được WebView hỗ trợ (${mimeType})`);
              }}
            />
          </div>
        ) : kind === "font" && fontFamilyName ? (
          <div className="media-font-viewer">
            <input
              type="text"
              className="media-font-input"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              value={fontSample}
              onChange={(e) => setFontSample(e.target.value)}
              placeholder="Gõ chữ bất kỳ để xem thử font..."
            />
            <div className="media-font-samples" style={{ fontFamily: `"${fontFamilyName}", sans-serif` }}>
              {[42, 30, 22, 16, 13].map((px) => (
                <div key={px} className="media-font-row">
                  <span className="media-font-size-tag">{px}px</span>
                  <div className="media-font-line" style={{ fontSize: `${px}px` }}>
                    {fontSample}
                  </div>
                </div>
              ))}
              <div className="media-font-charset">
                <div>ABCDEFGHIJKLMNOPQRSTUVWXYZ</div>
                <div>abcdefghijklmnopqrstuvwxyz</div>
                <div>0123456789 !@#$%^&amp;*()-_=+[]{};:'",.&lt;&gt;/?</div>
              </div>
            </div>
          </div>
        ) : (
          <div className="media-fallback-card">
            <FileIcon name={name} size={46} />
            <div className="media-fallback-title">{name}</div>
            <div className="media-fallback-desc">
              {mimeType} • {formatBytes(sizeBytes)}
              <br />
              File định dạng nhị phân / tài liệu ngoài. Bạn có thể mở nhanh bằng ứng dụng mặc định hoặc gửi cho Agent phân tích.
            </div>
            <div className="media-fallback-actions">
              <button
                type="button"
                className="image-viewer-btn primary"
                onClick={handleOpenExternal}
              >
                <ExternalLink size={13} />
                <span>Mở bằng ứng dụng mặc định</span>
              </button>
              <button
                type="button"
                className="image-viewer-btn"
                onClick={() => onRevealInFinder(path)}
              >
                <FolderOpen size={13} />
                <span>Mở trong {OS_FILE_MANAGER_NAME}</span>
              </button>
              <button
                type="button"
                className="image-viewer-btn"
                onClick={() => onAttachToAgent(path)}
              >
                <MessageSquarePlus size={13} />
                <span>Hỏi Agent</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

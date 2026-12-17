import React from "react";

interface ErrorBoundaryProps {
  name?: string;
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, errorMessage: "" };
  }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    console.error(`[ErrorBoundary:${this.props.name || "App"}]`, error, info.componentStack);
  }

  private handleReset = () => {
    this.setState({ hasError: false, errorMessage: "" });
  };

  render() {
    if (this.state.hasError) {
      return (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: "10px",
            padding: "24px",
            height: "100%",
            width: "100%",
            color: "var(--text-primary, #e2e8f0)",
            background: "var(--bg-editor, #1e222a)",
            fontSize: "13px",
            textAlign: "center",
          }}
        >
          <div style={{ fontWeight: 600 }}>
            {this.props.name ? `${this.props.name} gặp sự cố hiển thị` : "Ứng dụng gặp sự cố hiển thị"}
          </div>
          {this.state.errorMessage && (
            <code
              style={{
                maxWidth: "480px",
                padding: "8px 12px",
                borderRadius: "6px",
                background: "rgba(0,0,0,0.28)",
                color: "#f87171",
                fontSize: "11px",
                wordBreak: "break-word",
              }}
            >
              {this.state.errorMessage}
            </code>
          )}
          <button
            type="button"
            onClick={this.handleReset}
            style={{
              padding: "6px 14px",
              borderRadius: "6px",
              border: "1px solid var(--border, #3b4252)",
              background: "var(--bg-panel, #282c34)",
              color: "inherit",
              cursor: "pointer",
            }}
          >
            Tải lại panel
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}

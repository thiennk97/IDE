import React, { useEffect, useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";

interface CsvViewerProps {
  content: string;
  fileName: string;
}

const MAX_CELL_CHARS = 16000;
const MAX_SCAN_CHARS = 10_000_000;
const MAX_VISIBLE_COLS = 120;
const ROW_HEIGHT = 28;
const OVERSCAN_ROWS = 20;
const FILTER_DEBOUNCE_MS = 150;
const CSV_COLLATOR = new Intl.Collator();

function detectDelimiter(sample: string, fileName: string): string {
  if (fileName.toLowerCase().endsWith(".tsv")) return "\t";
  const nlIdx = sample.indexOf("\n");
  const endIdx = nlIdx === -1 ? Math.min(sample.length, 4096) : Math.min(nlIdx, 4096);
  let firstLine = sample.slice(0, endIdx);
  if (firstLine.endsWith("\r")) {
    firstLine = firstLine.slice(0, -1);
  }
  const counts = [
    { d: ",", n: (firstLine.match(/,/g) || []).length },
    { d: "\t", n: (firstLine.match(/\t/g) || []).length },
    { d: ";", n: (firstLine.match(/;/g) || []).length },
  ];
  counts.sort((a, b) => b.n - a.n);
  return counts[0].n > 0 ? counts[0].d : ",";
}

function parseCsvRows(text: string, delimiter: string, maxRows = 3000): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  const scanLimit = Math.min(text.length, MAX_SCAN_CHARS);

  for (let i = 0; i < scanLimit; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < scanLimit && text[i + 1] === '"') {
          if (cell.length < MAX_CELL_CHARS) cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else if (cell.length < MAX_CELL_CHARS) {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && i + 1 < scanLimit && text[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      if (row.some((c) => c.length > 0)) {
        rows.push(row);
        if (rows.length >= maxRows) break;
      }
      row = [];
    } else if (cell.length < MAX_CELL_CHARS) {
      cell += ch;
    }
  }
  if ((cell.length > 0 || row.length > 0) && rows.length < maxRows) {
    row.push(cell);
    if (row.some((c) => c.length > 0)) rows.push(row);
  }
  return rows;
}

function truncateTitle(text: string): string {
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

export const CsvViewer: React.FC<CsvViewerProps> = ({ content, fileName }) => {
  const [filter, setFilter] = useState("");
  const [debouncedFilter, setDebouncedFilter] = useState("");
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortAsc, setSortAsc] = useState(true);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);

  const tableWrapRef = useRef<HTMLDivElement | null>(null);
  const scrollRafRef = useRef<number | null>(null);

  // Reset filter & sort state when switching files
  useEffect(() => {
    setFilter("");
    setDebouncedFilter("");
    setSortCol(null);
    setSortAsc(true);
    setScrollTop(0);
    if (tableWrapRef.current) {
      tableWrapRef.current.scrollTop = 0;
    }
  }, [fileName]);

  // Debounce filter input
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedFilter(filter);
    }, FILTER_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [filter]);

  // Track viewport height for row virtualization
  useEffect(() => {
    const el = tableWrapRef.current;
    if (!el) return;
    setViewportHeight(el.clientHeight || 600);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const h = entries[0]?.contentRect.height;
      if (h && h > 0) setViewportHeight(h);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
      }
    };
  }, []);

  const { headers, dataRows, totalRows, totalCols } = useMemo(() => {
    const delim = detectDelimiter(content, fileName);
    const all = parseCsvRows(content, delim);
    if (all.length === 0) return { headers: [], dataRows: [], totalRows: 0, totalCols: 0 };
    let maxCols = 0;
    const sampleLimit = Math.min(all.length, 100);
    for (let i = 0; i < sampleLimit; i++) {
      if (all[i].length > maxCols) maxCols = all[i].length;
    }
    const visibleColCount = Math.min(maxCols, MAX_VISIBLE_COLS);
    const head = Array.from({ length: visibleColCount }, (_, i) => all[0][i] ?? `Col ${i + 1}`);
    const body = all
      .slice(1)
      .map((r) => Array.from({ length: visibleColCount }, (_, i) => r[i] ?? ""));
    return { headers: head, dataRows: body, totalRows: body.length, totalCols: maxCols };
  }, [content, fileName]);

  const visibleRows = useMemo(() => {
    const q = debouncedFilter.trim().toLowerCase();
    let list = q
      ? dataRows.filter((r) => r.some((cell) => cell.toLowerCase().includes(q)))
      : dataRows;
    if (sortCol !== null && sortCol < headers.length) {
      const col = sortCol;
      list = [...list].sort((a, b) => {
        const av = a[col] ?? "";
        const bv = b[col] ?? "";
        const an = Number(av);
        const bn = Number(bv);
        if (av !== "" && bv !== "" && !Number.isNaN(an) && !Number.isNaN(bn)) {
          return sortAsc ? an - bn : bn - an;
        }
        return sortAsc ? CSV_COLLATOR.compare(av, bv) : CSV_COLLATOR.compare(bv, av);
      });
    }
    return list;
  }, [dataRows, headers.length, debouncedFilter, sortCol, sortAsc]);

  // Reset scroll position when filter or sort changes
  useEffect(() => {
    setScrollTop(0);
    if (tableWrapRef.current) {
      tableWrapRef.current.scrollTop = 0;
    }
  }, [debouncedFilter, sortCol, sortAsc]);

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const nextTop = e.currentTarget.scrollTop;
    if (scrollRafRef.current !== null) {
      window.cancelAnimationFrame(scrollRafRef.current);
    }
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      setScrollTop(nextTop);
    });
  };

  const toggleSort = (colIdx: number) => {
    if (sortCol === colIdx) {
      setSortAsc((v) => !v);
    } else {
      setSortCol(colIdx);
      setSortAsc(true);
    }
  };

  const startIdx = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN_ROWS);
  const visibleCount = Math.ceil(viewportHeight / ROW_HEIGHT) + OVERSCAN_ROWS * 2;
  const endIdx = Math.min(visibleRows.length, startIdx + visibleCount);
  const topPad = startIdx * ROW_HEIGHT;
  const bottomPad = Math.max(0, (visibleRows.length - endIdx) * ROW_HEIGHT);
  const colSpan = headers.length + 1;
  const colsTruncated = totalCols > MAX_VISIBLE_COLS;

  return (
    <div className="csv-viewer">
      <div className="csv-toolbar">
        <div className="csv-search-wrap">
          <Search size={12} className="muted-icon" />
          <input
            className="csv-search-input"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Lọc dữ liệu trong bảng..."
          />
        </div>
        <span className="csv-meta">
          {visibleRows.length} / {totalRows} dòng •{" "}
          {colsTruncated
            ? `Hiển thị ${headers.length}/${totalCols} cột (giới hạn ${MAX_VISIBLE_COLS})`
            : `${headers.length} cột`}
        </span>
      </div>
      <div ref={tableWrapRef} className="csv-table-wrap" onScroll={handleScroll}>
        <table className="csv-table">
          <thead>
            <tr>
              <th className="csv-row-num">#</th>
              {headers.map((h, idx) => (
                <th key={idx} onClick={() => toggleSort(idx)} title="Bấm để sắp xếp">
                  <span>{h}</span>
                  {sortCol === idx && (
                    <span className="csv-sort-arrow">{sortAsc ? " ▲" : " ▼"}</span>
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {topPad > 0 && (
              <tr aria-hidden="true">
                <td colSpan={colSpan} style={{ height: topPad, padding: 0, border: "none" }} />
              </tr>
            )}
            {visibleRows.slice(startIdx, endIdx).map((row, offset) => {
              const rIdx = startIdx + offset;
              return (
                <tr key={rIdx} style={{ height: ROW_HEIGHT }}>
                  <td className="csv-row-num">{rIdx + 1}</td>
                  {row.map((cell, cIdx) => (
                    <td key={cIdx} title={truncateTitle(cell)}>
                      {cell}
                    </td>
                  ))}
                </tr>
              );
            })}
            {bottomPad > 0 && (
              <tr aria-hidden="true">
                <td colSpan={colSpan} style={{ height: bottomPad, padding: 0, border: "none" }} />
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};

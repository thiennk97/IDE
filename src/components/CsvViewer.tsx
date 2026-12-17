import React, { useMemo, useState } from "react";
import { Search } from "lucide-react";

interface CsvViewerProps {
  content: string;
  fileName: string;
}

function detectDelimiter(sample: string, fileName: string): string {
  if (fileName.toLowerCase().endsWith(".tsv")) return "\t";
  const firstLine = sample.split(/\r?\n/)[0] || "";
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

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      if (row.some((c) => c.length > 0)) {
        rows.push(row);
        if (rows.length >= maxRows) break;
      }
      row = [];
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    if (row.some((c) => c.length > 0)) rows.push(row);
  }
  return rows;
}

export const CsvViewer: React.FC<CsvViewerProps> = ({ content, fileName }) => {
  const [filter, setFilter] = useState("");
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortAsc, setSortAsc] = useState(true);

  const { headers, dataRows, totalRows } = useMemo(() => {
    const delim = detectDelimiter(content, fileName);
    const all = parseCsvRows(content, delim);
    if (all.length === 0) return { headers: [], dataRows: [], totalRows: 0 };
    const colCount = Math.max(...all.slice(0, 100).map((r) => r.length));
    const head = Array.from({ length: colCount }, (_, i) => all[0][i] ?? `Col ${i + 1}`);
    const body = all.slice(1).map((r) => Array.from({ length: colCount }, (_, i) => r[i] ?? ""));
    return { headers: head, dataRows: body, totalRows: body.length };
  }, [content, fileName]);

  const visibleRows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    let list = q
      ? dataRows.filter((r) => r.some((cell) => cell.toLowerCase().includes(q)))
      : dataRows;
    if (sortCol !== null) {
      const col = sortCol;
      list = [...list].sort((a, b) => {
        const av = a[col] ?? "";
        const bv = b[col] ?? "";
        const an = Number(av);
        const bn = Number(bv);
        if (av !== "" && bv !== "" && !Number.isNaN(an) && !Number.isNaN(bn)) {
          return sortAsc ? an - bn : bn - an;
        }
        return sortAsc ? av.localeCompare(bv) : bv.localeCompare(av);
      });
    }
    return list.slice(0, 1000);
  }, [dataRows, filter, sortCol, sortAsc]);

  const toggleSort = (colIdx: number) => {
    if (sortCol === colIdx) {
      setSortAsc((v) => !v);
    } else {
      setSortCol(colIdx);
      setSortAsc(true);
    }
  };

  return (
    <div className="csv-viewer">
      <div className="csv-toolbar">
        <div className="csv-search-wrap">
          <Search size={12} className="muted-icon" />
          <input
            className="csv-search-input"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Lọc dữ liệu trong bảng..."
          />
        </div>
        <span className="csv-meta">
          {visibleRows.length} / {totalRows} dòng • {headers.length} cột
        </span>
      </div>
      <div className="csv-table-wrap">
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
            {visibleRows.map((row, rIdx) => (
              <tr key={rIdx}>
                <td className="csv-row-num">{rIdx + 1}</td>
                {row.map((cell, cIdx) => (
                  <td key={cIdx} title={cell}>
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

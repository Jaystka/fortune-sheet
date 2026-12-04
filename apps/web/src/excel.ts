/* Excel (.xlsx) <-> FortuneSheet conversion, based on ExcelJS. Loaded lazily (large dependency). */
type AnyObj = Record<string, any>;

export type FortuneSheet = AnyObj & { id?: string; name: string; celldata?: { r: number; c: number; v: any }[]; data?: any[][] };

const PX_PER_CHAR = 7;
const PT_TO_PX = 4 / 3;

const argbToHex = (argb?: string) => (argb && argb.length >= 6 ? `#${argb.slice(-6)}` : undefined);
const hexToArgb = (hex?: string) => {
  if (!hex) return undefined;
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  return m ? `FF${m[1].toUpperCase()}` : undefined;
};

function cellText(v: any): any {
  if (v == null) return null;
  if (typeof v === "object" && !(v instanceof Date)) {
    if (Array.isArray(v.richText)) return v.richText.map((t: any) => t.text).join("");
    if ("result" in v || "formula" in v || "sharedFormula" in v) return v.result ?? null;
    if ("text" in v) return typeof v.text === "object" ? cellText(v.text) : v.text;
    if ("error" in v) return v.error;
  }
  return v;
}

export async function importXlsx(file: File): Promise<FortuneSheet[]> {
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await file.arrayBuffer());
  const sheets: FortuneSheet[] = [];

  wb.eachSheet((ws, idx) => {
    const celldata: { r: number; c: number; v: any }[] = [];
    const config: AnyObj = {};
    const columnlen: AnyObj = {};
    const rowlen: AnyObj = {};
    const merge: AnyObj = {};
    let maxR = 0;
    let maxC = 0;

    ws.eachRow({ includeEmpty: false }, (row, rn) => {
      if (row.height) rowlen[rn - 1] = Math.round(row.height * PT_TO_PX);
      row.eachCell({ includeEmpty: false }, (cell, cn) => {
        if (cell.isMerged && cell.master !== cell) return; // only the master cell carries content
        const raw: any = cell.value;
        const val = cellText(raw);
        const v: AnyObj = {};
        if (raw && typeof raw === "object" && !(raw instanceof Date) && (raw.formula || raw.sharedFormula)) {
          v.f = `=${raw.formula || ""}`;
          if (!raw.formula) delete v.f;
        }
        if (val instanceof Date) {
          const iso = val.toISOString().slice(0, 10);
          v.v = iso;
          v.m = iso;
          v.ct = { fa: "yyyy-MM-dd", t: "d" };
        } else if (typeof val === "number") {
          v.v = val;
          v.m = String(val);
          v.ct = { fa: cell.numFmt && cell.numFmt !== "General" ? cell.numFmt : "General", t: "n" };
        } else if (typeof val === "boolean") {
          v.v = val ? 1 : 0;
          v.m = val ? "TRUE" : "FALSE";
          v.ct = { fa: "General", t: "b" };
        } else if (val != null) {
          v.v = String(val);
          v.m = String(val);
          v.ct = { fa: "General", t: "g" };
        }
        const f = cell.font || {};
        if (f.bold) v.bl = 1;
        if (f.italic) v.it = 1;
        if (f.underline) v.un = 1;
        if (f.strike) v.cl = 1;
        if (f.size) v.fs = Math.round(f.size);
        if (f.name) v.ff = f.name;
        const fc = argbToHex((f.color as any)?.argb);
        if (fc && fc !== "#000000") v.fc = fc;
        const fill: any = cell.fill;
        if (fill?.type === "pattern" && fill.pattern === "solid") {
          const bg = argbToHex(fill.fgColor?.argb);
          if (bg) v.bg = bg;
        }
        const al = cell.alignment || {};
        if (al.horizontal === "center") v.ht = 0;
        else if (al.horizontal === "left") v.ht = 1;
        else if (al.horizontal === "right") v.ht = 2;
        if (al.vertical === "middle") v.vt = 0;
        else if (al.vertical === "top") v.vt = 1;
        else if (al.vertical === "bottom") v.vt = 2;
        if (al.wrapText) v.tb = "2";
        if (Object.keys(v).length === 0) return;
        celldata.push({ r: rn - 1, c: cn - 1, v });
        maxR = Math.max(maxR, rn);
        maxC = Math.max(maxC, cn);
      });
    });

    const merges: Record<string, any> = (ws as any)._merges || {};
    Object.values(merges).forEach((m: any) => {
      const model = m.model || m;
      const r = model.top - 1;
      const c = model.left - 1;
      const rs = model.bottom - model.top + 1;
      const cs = model.right - model.left + 1;
      merge[`${r}_${c}`] = { r, c, rs, cs };
      const master = celldata.find((d) => d.r === r && d.c === c);
      if (master) master.v.mc = { r, c, rs, cs };
      else celldata.push({ r, c, v: { mc: { r, c, rs, cs } } });
      for (let i = r; i < r + rs; i += 1) {
        for (let j = c; j < c + cs; j += 1) {
          if (i === r && j === c) continue;
          celldata.push({ r: i, c: j, v: { mc: { r, c } } });
        }
      }
      maxR = Math.max(maxR, r + rs);
      maxC = Math.max(maxC, c + cs);
    });

    ws.columns?.forEach((col, i) => {
      if (col?.width) columnlen[i] = Math.round(col.width * PX_PER_CHAR);
    });
    if (Object.keys(columnlen).length) config.columnlen = columnlen;
    if (Object.keys(rowlen).length) config.rowlen = rowlen;
    if (Object.keys(merge).length) config.merge = merge;

    sheets.push({
      name: ws.name || `Sheet${idx}`,
      celldata,
      config,
      order: sheets.length,
      row: Math.max(maxR + 20, 84),
      column: Math.max(maxC + 5, 60),
      status: sheets.length === 0 ? 1 : 0,
    });
  });

  if (!sheets.length) throw new Error("File Excel tidak berisi worksheet.");
  return sheets;
}

function matrixToCells(sheet: FortuneSheet): { r: number; c: number; v: any }[] {
  if (Array.isArray(sheet.data)) {
    const out: { r: number; c: number; v: any }[] = [];
    sheet.data.forEach((row, r) => row?.forEach((v, c) => v != null && out.push({ r, c, v })));
    return out;
  }
  return sheet.celldata || [];
}

export async function exportXlsx(sheets: FortuneSheet[], fileName: string): Promise<void> {
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  const used = new Set<string>();

  sheets.forEach((s, i) => {
    let name = (s.name || `Sheet${i + 1}`).replace(/[\\/?*[\]:]/g, "_").slice(0, 31) || `Sheet${i + 1}`;
    while (used.has(name.toLowerCase())) name = `${name.slice(0, 28)}_${i}`;
    used.add(name.toLowerCase());
    const ws = wb.addWorksheet(name);
    const cfg = s.config || {};

    for (const { r, c, v } of matrixToCells(s)) {
      if (!v) continue;
      if (v.mc && (v.mc.rs === undefined)) continue; // covered by a merge, not the master
      const cell = ws.getCell(r + 1, c + 1);
      const raw = v.v;
      if (typeof v.f === "string" && v.f.startsWith("=")) {
        cell.value = { formula: v.f.slice(1), result: raw ?? undefined } as any;
      } else if (v.ct?.t === "n" && raw !== undefined && raw !== null && raw !== "" && !Number.isNaN(Number(raw))) {
        cell.value = Number(raw);
        if (v.ct.fa && v.ct.fa !== "General") cell.numFmt = v.ct.fa;
      } else if (raw !== undefined && raw !== null) {
        cell.value = v.ct?.t === "b" ? Boolean(Number(raw)) : raw;
      }
      cell.font = {
        bold: v.bl === 1,
        italic: v.it === 1,
        underline: v.un === 1,
        strike: v.cl === 1,
        size: v.fs || undefined,
        name: v.ff && typeof v.ff === "string" ? v.ff : undefined,
        color: hexToArgb(v.fc) ? { argb: hexToArgb(v.fc) } : undefined,
      };
      const bg = hexToArgb(v.bg);
      if (bg) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: bg } };
      const horizontal = ({ 0: "center", 1: "left", 2: "right" } as AnyObj)[v.ht];
      const vertical = ({ 0: "middle", 1: "top", 2: "bottom" } as AnyObj)[v.vt];
      if (horizontal || vertical || v.tb === "2") cell.alignment = { horizontal, vertical, wrapText: v.tb === "2" };
    }

    Object.values<any>(cfg.merge || {}).forEach((m) => {
      try {
        ws.mergeCells(m.r + 1, m.c + 1, m.r + m.rs, m.c + m.cs);
      } catch {
        /* overlapping merge: skip */
      }
    });
    Object.entries<any>(cfg.columnlen || {}).forEach(([i, w]) => {
      ws.getColumn(Number(i) + 1).width = Math.max(2, Number(w) / PX_PER_CHAR);
    });
    Object.entries<any>(cfg.rowlen || {}).forEach(([i, h]) => {
      ws.getRow(Number(i) + 1).height = Number(h) / PT_TO_PX;
    });
  });

  const buf = await wb.xlsx.writeBuffer();
  const blob = new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${fileName.replace(/[\\/:*?"<>|]/g, "_") || "spreadsheet"}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

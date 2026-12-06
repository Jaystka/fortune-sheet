/**
 * Spreadsheet -> structured data engine. Pure TypeScript, no Node/DOM APIs, so the exact same code runs
 * in the browser editor (preview/export) and in the server (integration API export).
 */

export type FieldType = "string" | "integer" | "number" | "boolean" | "date" | "auto";

export type ColumnMapping = {
  /** Column letter ("A") or the header text of the column. */
  column: string;
  field: string;
  type?: FieldType;
  required?: boolean;
  /** Used when the cell is empty (before `required` is evaluated). */
  default?: string | number | boolean | null;
};

export type ExportConfig = {
  sheetName?: string;
  /** Export several worksheets; `true` = entire workbook. Result is then `results[]`. */
  sheetNames?: string[] | true;
  /** A1 notation, e.g. "A2:D100" or "A:D". Defaults to the sheet's used range. */
  range?: string;
  /** 1-based header row. 0/undefined = no header row. */
  headerRow?: number;
  startRow?: number;
  endRow?: number;
  skipEmptyRows?: boolean;
  columns?: ColumnMapping[];
  /** "calculated" (default) exports formula results, "formula" exports the formula text. */
  valueMode?: "calculated" | "formula";
  /** Attach the original formulas as `_formulas` on each record. */
  includeFormulas?: boolean;
};

export type ExportIssue = {
  row: number; // 1-based sheet row
  column: string;
  field?: string;
  code: "required" | "type" | "formula_error" | "formula_not_calculated";
  message: string;
  value?: unknown;
};

export type Records = Record<string, unknown>;

export type SheetExport = {
  sheetName: string;
  range: string;
  headers: string[];
  fields: string[];
  records: Records[];
  /** Source sheet row (1-based) of every entry of `records`. */
  rowNumbers: number[];
  rows: unknown[][];
  issues: ExportIssue[];
  validCount: number;
  invalidCount: number;
  skippedEmpty: number;
};

type CellInput = unknown;
export type SheetLike = {
  name: string;
  celldata?: { r: number; c: number; v: CellInput }[];
  data?: (CellInput | null)[][];
  [k: string]: unknown;
};

const ERROR_RE = /^#(DIV\/0!|N\/A|VALUE!|REF!|NAME\?|NUM!|NULL!|ERROR!|SPILL!|CALC!|GETTING_DATA)/i;

export class ExportConfigError extends Error {}

// ---------- A1 helpers ----------
export function colToIndex(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) {
    const d = ch.charCodeAt(0) - 64;
    if (d < 1 || d > 26) throw new ExportConfigError(`Kolom tidak valid: "${letters}"`);
    n = n * 26 + d;
  }
  return n - 1;
}

export function indexToCol(i: number): string {
  let s = "";
  let n = i + 1;
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export type Range = { r1: number; c1: number; r2: number; c2: number };

export function parseRange(a1: string): Range {
  const m = /^\s*([A-Za-z]{1,3})?(\d+)?\s*(?::\s*([A-Za-z]{1,3})?(\d+)?)?\s*$/.exec(a1);
  if (!m || (!m[1] && !m[2])) throw new ExportConfigError(`Rentang tidak valid: "${a1}"`);
  const c1 = m[1] ? colToIndex(m[1]) : 0;
  const r1 = m[2] ? Number(m[2]) - 1 : 0;
  const hasEnd = a1.includes(":");
  const c2 = hasEnd ? (m[3] ? colToIndex(m[3]) : c1) : c1;
  const r2 = hasEnd ? (m[4] ? Number(m[4]) - 1 : Number.MAX_SAFE_INTEGER) : r1;
  if (r1 < 0 || r2 < r1 || c2 < c1) throw new ExportConfigError(`Rentang tidak valid: "${a1}"`);
  return { r1, c1, r2, c2 };
}

export function formatRange(r: Range): string {
  const end = r.r2 === Number.MAX_SAFE_INTEGER ? "" : String(r.r2 + 1);
  return `${indexToCol(r.c1)}${r.r1 + 1}:${indexToCol(r.c2)}${end}`;
}

// ---------- cell access ----------
type Cell = { v?: unknown; m?: unknown; f?: string; ct?: { t?: string; fa?: string } };

function asCell(raw: CellInput): Cell | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "object" && !Array.isArray(raw)) return raw as Cell;
  return { v: raw };
}

export class SheetGrid {
  private map = new Map<number, Map<number, Cell>>();
  maxRow = -1;
  maxCol = -1;
  constructor(public sheet: SheetLike) {
    const put = (r: number, c: number, raw: CellInput) => {
      const cell = asCell(raw);
      if (!cell) return;
      let row = this.map.get(r);
      if (!row) this.map.set(r, (row = new Map()));
      row.set(c, cell);
      if (isEmptyCell(cell)) return;
      if (r > this.maxRow) this.maxRow = r;
      if (c > this.maxCol) this.maxCol = c;
    };
    // The live editor holds the current state in `data` (its `celldata` may be stale); stored documents only have `celldata`.
    if (Array.isArray(sheet.data) && sheet.data.length) {
      sheet.data.forEach((row, r) => Array.isArray(row) && row.forEach((v, c) => put(r, c, v)));
    } else if (Array.isArray(sheet.celldata)) {
      for (const e of sheet.celldata) if (e && Number.isInteger(e.r) && Number.isInteger(e.c)) put(e.r, e.c, e.v);
    }
  }
  get(r: number, c: number): Cell | undefined {
    return this.map.get(r)?.get(c);
  }
}

function isEmptyCell(cell: Cell | undefined): boolean {
  if (!cell) return true;
  if (cell.f) return false;
  const v = cell.v ?? cell.m;
  return v === undefined || v === null || (typeof v === "string" && v.trim() === "");
}

/** Raw value of a cell according to the value mode; formula errors are surfaced by the caller. */
function rawValue(cell: Cell | undefined, mode: "calculated" | "formula"): unknown {
  if (!cell) return undefined;
  if (mode === "formula" && cell.f) return cell.f;
  const v = cell.v !== undefined && cell.v !== null ? cell.v : cell.m;
  return v === null ? undefined : v;
}

// ---------- type conversion ----------
export function slugField(header: string, fallback: string): string {
  const s = header
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return s || fallback;
}

function excelSerialToISO(n: number): string {
  const ms = Math.round((n - 25569) * 86400 * 1000);
  return new Date(ms).toISOString().slice(0, 10);
}

export function convertValue(
  value: unknown,
  type: FieldType,
  cell?: Cell
): { ok: true; value: unknown } | { ok: false; message: string } {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
    return { ok: true, value: null };
  }
  switch (type) {
    case "string":
      return { ok: true, value: typeof value === "string" ? value.trim() : String(value) };
    case "integer":
    case "number": {
      let n: number;
      if (typeof value === "number") n = value;
      else if (typeof value === "string" && /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(value.trim())) n = Number(value);
      else return { ok: false, message: `"${String(value)}" bukan angka.` };
      if (!Number.isFinite(n)) return { ok: false, message: `"${String(value)}" bukan angka yang valid.` };
      if (type === "integer" && !Number.isInteger(n)) return { ok: false, message: `${n} bukan bilangan bulat.` };
      return { ok: true, value: n };
    }
    case "boolean": {
      if (typeof value === "boolean") return { ok: true, value };
      const t = String(value).trim().toLowerCase();
      if (["true", "ya", "yes", "1", "benar"].includes(t)) return { ok: true, value: true };
      if (["false", "tidak", "no", "0", "salah"].includes(t)) return { ok: true, value: false };
      return { ok: false, message: `"${String(value)}" bukan nilai boolean.` };
    }
    case "date": {
      if (typeof value === "number") {
        if (value > 0 && value < 2958466) return { ok: true, value: excelSerialToISO(value) };
        return { ok: false, message: `${value} bukan tanggal yang valid.` };
      }
      const s = String(value).trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s))) return { ok: true, value: s };
      const m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(s); // dd/mm/yyyy (Indonesian convention)
      if (m) {
        const iso = `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
        if (!Number.isNaN(Date.parse(iso)) && new Date(iso).getUTCDate() === Number(m[1])) return { ok: true, value: iso };
      }
      return { ok: false, message: `"${s}" bukan tanggal yang valid (gunakan YYYY-MM-DD atau DD/MM/YYYY).` };
    }
    default: {
      // auto: keep native JS type, numeric strings stay strings (never guess identifiers like "007")
      void cell;
      return { ok: true, value: typeof value === "string" ? value.trim() : value };
    }
  }
}

// ---------- main export ----------
function usedRange(grid: SheetGrid): Range {
  return { r1: 0, c1: 0, r2: Math.max(0, grid.maxRow), c2: Math.max(0, grid.maxCol) };
}

export function exportSheet(sheet: SheetLike, cfg: ExportConfig = {}): SheetExport {
  const grid = new SheetGrid(sheet);
  const mode = cfg.valueMode ?? "calculated";
  const skipEmpty = cfg.skipEmptyRows !== false;
  const headerRow = cfg.headerRow && cfg.headerRow > 0 ? cfg.headerRow - 1 : -1;
  if (cfg.startRow !== undefined && (!Number.isInteger(cfg.startRow) || cfg.startRow < 1)) {
    throw new ExportConfigError("startRow harus bilangan bulat >= 1.");
  }
  if (cfg.endRow !== undefined && (!Number.isInteger(cfg.endRow) || cfg.endRow < 1)) {
    throw new ExportConfigError("endRow harus bilangan bulat >= 1.");
  }
  const range = cfg.range ? parseRange(cfg.range) : usedRange(grid);
  const lastRow = Math.min(range.r2, cfg.endRow ? cfg.endRow - 1 : Number.MAX_SAFE_INTEGER, Math.max(grid.maxRow, range.r1));
  const firstData = Math.max(range.r1, cfg.startRow ? cfg.startRow - 1 : headerRow >= 0 ? headerRow + 1 : range.r1);
  if (cfg.startRow && cfg.endRow && cfg.endRow < cfg.startRow) throw new ExportConfigError("endRow lebih kecil dari startRow.");

  // headers
  const colIdx: number[] = [];
  for (let c = range.c1; c <= Math.min(range.c2, Math.max(grid.maxCol, range.c1)); c += 1) colIdx.push(c);
  const headers = colIdx.map((c) => {
    if (headerRow < 0) return indexToCol(c);
    const h = rawValue(grid.get(headerRow, c), "calculated");
    return h === undefined || h === null ? "" : String(h).trim();
  });

  // field mapping
  type Field = { c: number; letter: string; field: string; type: FieldType; required: boolean; def?: ColumnMapping["default"] };
  const fields: Field[] = [];
  if (cfg.columns && cfg.columns.length) {
    const seen = new Set<string>();
    for (const m of cfg.columns) {
      if (!m || typeof m.column !== "string" || typeof m.field !== "string" || !m.field) {
        throw new ExportConfigError("Setiap mapping kolom membutuhkan `column` dan `field`.");
      }
      if (seen.has(m.field)) throw new ExportConfigError(`Nama field duplikat: ${m.field}`);
      seen.add(m.field);
      let c: number;
      const ref = m.column.trim();
      const hi = headerRow >= 0 ? headers.findIndex((h) => h.toLowerCase() === ref.toLowerCase()) : -1;
      if (hi >= 0) c = colIdx[hi];
      else if (/^[A-Za-z]{1,3}$/.test(ref)) c = colToIndex(ref);
      else throw new ExportConfigError(`Kolom dengan header "${m.column}" tidak ditemukan.`);
      fields.push({ c, letter: indexToCol(c), field: m.field, type: m.type ?? "auto", required: !!m.required, def: m.default });
    }
  } else {
    const seen = new Set<string>();
    colIdx.forEach((c, i) => {
      if (headerRow >= 0 && !headers[i]) return; // unnamed column: skipped
      let f = headerRow >= 0 ? slugField(headers[i], indexToCol(c).toLowerCase()) : indexToCol(c).toLowerCase();
      while (seen.has(f)) f += "_";
      seen.add(f);
      fields.push({ c, letter: indexToCol(c), field: f, type: "auto", required: false });
    });
  }

  const out: SheetExport = {
    sheetName: sheet.name,
    range: formatRange({ ...range, r2: Math.min(range.r2, lastRow) }),
    headers: fields.map((f) => f.field),
    fields: fields.map((f) => f.field),
    records: [],
    rowNumbers: [],
    rows: [],
    issues: [],
    validCount: 0,
    invalidCount: 0,
    skippedEmpty: 0,
  };

  for (let r = firstData; r <= lastRow; r += 1) {
    if (r === headerRow) continue;
    const cells = fields.map((f) => grid.get(r, f.c));
    const allEmpty = cells.every((c) => isEmptyCell(c));
    if (allEmpty && skipEmpty) {
      out.skippedEmpty += 1;
      continue;
    }
    const rec: Records = {};
    const row: unknown[] = [];
    const formulas: Record<string, string> = {};
    let bad = false;
    fields.forEach((f, i) => {
      const cell = cells[i];
      let raw = rawValue(cell, mode);
      const fail = (code: ExportIssue["code"], message: string) => {
        bad = true;
        out.issues.push({ row: r + 1, column: f.letter, field: f.field, code, message, value: raw });
      };
      if (cell?.f) {
        if (mode === "calculated") {
          const calc = cell.v !== undefined && cell.v !== null ? cell.v : cell.m;
          if (calc === undefined || calc === null || calc === "") {
            fail("formula_not_calculated", `Formula ${cell.f} belum memiliki hasil perhitungan.`);
          }
        }
        formulas[f.field] = cell.f;
      }
      if (typeof raw === "string" && ERROR_RE.test(raw.trim())) {
        fail("formula_error", `Sel ${f.letter}${r + 1} berisi error: ${raw.trim()}`);
        rec[f.field] = null;
        row.push(null);
        return;
      }
      if ((raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) && f.def !== undefined) raw = f.def;
      // date cells stored as serial numbers keep their number; convert only when the field asks for a date
      const conv = convertValue(raw, f.type, cell);
      if (!conv.ok) {
        fail("type", conv.message);
        rec[f.field] = null;
      } else {
        rec[f.field] = conv.value;
        if (f.required && conv.value === null) fail("required", `Kolom ${f.letter} (${f.field}) wajib diisi.`);
      }
      row.push(rec[f.field]);
    });
    if (cfg.includeFormulas && Object.keys(formulas).length) rec._formulas = formulas;
    out.records.push(rec);
    out.rowNumbers.push(r + 1);
    out.rows.push(row);
    if (bad) out.invalidCount += 1;
    else out.validCount += 1;
  }
  return out;
}

export function exportWorkbook(sheets: SheetLike[], cfg: ExportConfig = {}): SheetExport[] {
  let selected: SheetLike[];
  if (cfg.sheetNames === true) selected = sheets;
  else if (Array.isArray(cfg.sheetNames) && cfg.sheetNames.length) {
    selected = cfg.sheetNames.map((n) => {
      const s = sheets.find((x) => x.name === n);
      if (!s) throw new ExportConfigError(`Worksheet "${n}" tidak ditemukan.`);
      return s;
    });
  } else if (cfg.sheetName) {
    const s = sheets.find((x) => x.name === cfg.sheetName);
    if (!s) throw new ExportConfigError(`Worksheet "${cfg.sheetName}" tidak ditemukan.`);
    selected = [s];
  } else selected = sheets.slice(0, 1);
  return selected.map((s) => exportSheet(s, cfg));
}

// ---------- serialisers ----------
export function toCsv(exp: Pick<SheetExport, "headers" | "rows">, opts: { header?: boolean; safe?: boolean; delimiter?: string } = {}): string {
  const d = opts.delimiter ?? ",";
  const esc = (v: unknown) => {
    if (v === null || v === undefined) return "";
    let s = typeof v === "string" ? v : String(v);
    if (opts.safe && /^[=+\-@\t\r]/.test(s) && typeof v === "string") s = `'${s}`;
    return /[",\r\n]/.test(s) || s.includes(d) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines: string[] = [];
  if (opts.header !== false) lines.push(exp.headers.map(esc).join(d));
  for (const r of exp.rows) lines.push(r.map(esc).join(d));
  return lines.join("\r\n");
}

/** Stable JSON used for hashing/comparison (keys sorted). */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

// ---------- import: structured records -> sheet ----------
export type ImportData = {
  sheetName: string;
  columns?: string[];
  records?: Records[];
  /** 2D array alternative to `records`; first row is used as header when `columns` is omitted. */
  rows?: unknown[][];
  /** Write a header row containing `columns` (default true). */
  header?: boolean;
  /** Top-left target cell, default "A1". */
  startCell?: string;
};

export type ImportMode = "createSheet" | "replaceSheet" | "updateSheet" | "replaceRange";

export function buildMatrix(data: ImportData): unknown[][] {
  const header = data.header !== false;
  if (data.records) {
    const cols = data.columns && data.columns.length ? data.columns : [...new Set(data.records.flatMap((r) => Object.keys(r)))];
    const m: unknown[][] = [];
    if (header) m.push([...cols]);
    for (const rec of data.records) m.push(cols.map((c) => (rec[c] === undefined ? null : rec[c])));
    return m;
  }
  if (data.rows) return data.rows.map((r) => [...r]);
  throw new ExportConfigError("`records` atau `rows` wajib diisi.");
}

function toCellValue(v: unknown): Cell | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return { v, m: String(v), ct: { fa: "General", t: "n" } } as Cell;
  if (typeof v === "boolean") return { v: v ? 1 : 0, m: v ? "TRUE" : "FALSE", ct: { fa: "General", t: "b" } } as Cell;
  const s = typeof v === "string" ? v : JSON.stringify(v);
  // strings are always stored as text: never interpreted as formulas (formula injection from host data)
  return { v: s, m: s, ct: { fa: "@", t: "s" } } as Cell;
}

/** Writes `data` into a sheet's celldata. Returns the new celldata plus the number of overwritten non-empty cells. */
export function applyImport(
  sheet: SheetLike | undefined,
  data: ImportData,
  mode: ImportMode
): { celldata: { r: number; c: number; v: unknown }[]; overwritten: number; range: string; rows: number; columns: number } {
  const matrix = buildMatrix(data);
  const start = parseRange(data.startCell || "A1");
  const width = matrix.reduce((w, r) => Math.max(w, r.length), 0);
  const height = matrix.length;
  const keep: { r: number; c: number; v: unknown }[] = [];
  const existing = new SheetGrid(sheet || { name: data.sheetName, celldata: [] });
  let overwritten = 0;
  const inTarget = (r: number, c: number) => r >= start.r1 && r < start.r1 + height && c >= start.c1 && c < start.c1 + width;

  if (sheet && (mode === "updateSheet" || mode === "replaceRange")) {
    for (const e of sheet.celldata || []) {
      if (mode === "replaceRange" && inTarget(e.r, e.c)) {
        if (!isEmptyCell(asCell(e.v) || undefined)) overwritten += 1;
        continue;
      }
      if (mode === "updateSheet" && inTarget(e.r, e.c)) {
        const incoming = matrix[e.r - start.r1]?.[e.c - start.c1];
        if (incoming !== undefined && incoming !== null && incoming !== "") {
          if (!isEmptyCell(asCell(e.v) || undefined)) overwritten += 1;
          continue;
        }
      }
      keep.push(e);
    }
  } else if (sheet && mode === "replaceSheet") {
    overwritten = (sheet.celldata || []).filter((e) => !isEmptyCell(asCell(e.v) || undefined)).length;
  }
  void existing;
  const added: { r: number; c: number; v: unknown }[] = [];
  matrix.forEach((row, ri) =>
    row.forEach((v, ci) => {
      const cell = toCellValue(v);
      if (cell) added.push({ r: start.r1 + ri, c: start.c1 + ci, v: cell });
    })
  );
  const celldata = mode === "replaceSheet" || mode === "createSheet" ? added : [...keep, ...added];
  return {
    celldata,
    overwritten,
    range: formatRange({ r1: start.r1, c1: start.c1, r2: start.r1 + Math.max(height - 1, 0), c2: start.c1 + Math.max(width - 1, 0) }),
    rows: height,
    columns: width,
  };
}

export type ImportOutcome = { sheets: SheetLike[]; overwritten: number; range: string; rows: number; columns: number; created: boolean };

/**
 * Apply structured data to a workbook (pure; the input is not mutated). Used by both the server import endpoint
 * and the in-browser `setData`, so both behave identically.
 */
export function importIntoSheets(sheets: SheetLike[], data: ImportData, mode: ImportMode, newId: () => string): ImportOutcome {
  const copy: SheetLike[] = JSON.parse(JSON.stringify(sheets));
  const existing = copy.find((s) => s.name === data.sheetName);
  if (mode === "createSheet" && existing) throw new ExportConfigError(`Worksheet "${data.sheetName}" sudah ada.`);
  if ((mode === "updateSheet" || mode === "replaceRange") && !existing) {
    throw new ExportConfigError(`Worksheet "${data.sheetName}" tidak ditemukan.`);
  }
  // celldata is the canonical form: fold a live `data` matrix into it first
  if (existing && Array.isArray(existing.data) && existing.data.length) {
    const cd: { r: number; c: number; v: unknown }[] = [];
    existing.data.forEach((row, r) => Array.isArray(row) && row.forEach((v, c) => v !== null && v !== undefined && cd.push({ r, c, v })));
    existing.celldata = cd;
    delete existing.data;
  }
  const res = applyImport(existing, data, mode);
  const need = { row: Math.max(84, res.rows + 20), column: Math.max(60, res.columns + 5) };
  if (existing) {
    existing.celldata = res.celldata;
    existing.row = Math.max(Number(existing.row) || 0, need.row);
    existing.column = Math.max(Number(existing.column) || 0, need.column);
    delete existing.calcChain;
  } else {
    copy.push({ id: newId(), name: data.sheetName, celldata: res.celldata, order: copy.length, row: need.row, column: need.column, config: {}, status: 0 });
  }
  return { sheets: copy, overwritten: res.overwritten, range: res.range, rows: res.rows, columns: res.columns, created: !existing };
}

export type DetectedColumn = { column: string; header: string; field: string };

/** Column letters, header texts and suggested field names for a sheet area (used by the mapping UI). */
export function detectColumns(sheet: SheetLike, cfg: { range?: string; headerRow?: number } = {}): DetectedColumn[] {
  const grid = new SheetGrid(sheet);
  const range = cfg.range ? parseRange(cfg.range) : { r1: 0, c1: 0, r2: Math.max(0, grid.maxRow), c2: Math.max(0, grid.maxCol) };
  const hr = cfg.headerRow && cfg.headerRow > 0 ? cfg.headerRow - 1 : -1;
  const out: DetectedColumn[] = [];
  const seen = new Set<string>();
  for (let c = range.c1; c <= Math.min(range.c2, Math.max(grid.maxCol, range.c1)); c += 1) {
    const h = hr >= 0 ? rawValue(grid.get(hr, c), "calculated") : undefined;
    const header = h === undefined || h === null ? "" : String(h).trim();
    const letter = indexToCol(c);
    let field = header ? slugField(header, letter.toLowerCase()) : letter.toLowerCase();
    while (seen.has(field)) field += "_";
    seen.add(field);
    out.push({ column: letter, header, field });
  }
  return out;
}

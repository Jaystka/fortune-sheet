import { BSON } from "mongodb";
import crypto from "crypto";
import { badRequest, tooLarge } from "./errors";
import type { SheetData } from "./db";

const MAX_SHEETS = 200;
const MAX_DEPTH = 40;
const MAX_NAME = 255;

function scanKeys(v: unknown, depth: number): void {
  if (depth > MAX_DEPTH) throw badRequest("Struktur data terlalu dalam.");
  if (Array.isArray(v)) {
    for (const x of v) scanKeys(x, depth + 1);
  } else if (v && typeof v === "object") {
    for (const k of Object.keys(v as object)) {
      if (k === "__proto__" || k.startsWith("$") || k.includes("\0")) {
        throw badRequest(`Nama properti tidak diizinkan: ${k}`);
      }
      scanKeys((v as Record<string, unknown>)[k], depth + 1);
    }
  }
}

/** Convert a `data` matrix into sparse `celldata`. */
export function matrixToCelldata(data: unknown[][]): { r: number; c: number; v: unknown }[] {
  const out: { r: number; c: number; v: unknown }[] = [];
  for (let r = 0; r < data.length; r += 1) {
    const row = data[r];
    if (!Array.isArray(row)) continue;
    for (let c = 0; c < row.length; c += 1) {
      if (row[c] !== null && row[c] !== undefined) out.push({ r, c, v: row[c] });
    }
  }
  return out;
}

/**
 * Validate and normalise worksheets coming from a client.
 * Accepts sheets with either `celldata` or a `data` matrix; always stores `celldata`.
 */
export function normalizeSheets(input: unknown, maxBytes: number): SheetData[] {
  if (!Array.isArray(input)) throw badRequest("`sheets` harus berupa array.");
  if (input.length < 1) throw badRequest("Dokumen minimal memiliki satu worksheet.");
  if (input.length > MAX_SHEETS) throw badRequest(`Maksimal ${MAX_SHEETS} worksheet per dokumen.`);
  scanKeys(input, 0);

  const seen = new Set<string>();
  const sheets = input.map((raw, i): SheetData => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw badRequest(`Worksheet #${i + 1} tidak valid.`);
    }
    const s = { ...(raw as Record<string, unknown>) };
    let id = s.id;
    if (id === undefined || id === null || id === "") id = crypto.randomUUID();
    id = String(id);
    if (seen.has(id as string)) throw badRequest(`ID worksheet duplikat: ${id}`);
    seen.add(id as string);
    const name = typeof s.name === "string" && s.name.trim() ? s.name.slice(0, MAX_NAME) : `Sheet${i + 1}`;
    if (Array.isArray(s.data)) {
      s.celldata = matrixToCelldata(s.data as unknown[][]);
    }
    delete s.data;
    if (s.celldata === undefined) s.celldata = [];
    if (!Array.isArray(s.celldata)) throw badRequest(`celldata worksheet "${name}" harus array.`);
    delete s._id;
    return { ...s, id: id as string, name };
  });

  assertSize(sheets, maxBytes);
  return sheets;
}

export function sheetsSize(sheets: SheetData[]): number {
  return BSON.calculateObjectSize({ sheets } as unknown as BSON.Document);
}

export function assertSize(sheets: SheetData[], maxBytes: number): number {
  const size = sheetsSize(sheets);
  if (size > maxBytes) {
    throw tooLarge(
      `Ukuran dokumen (${(size / 1048576).toFixed(1)} MB) melebihi batas ${(maxBytes / 1048576).toFixed(0)} MB. ` +
        "Kurangi data atau pecah menjadi beberapa dokumen."
    );
  }
  return size;
}

export function defaultSheets(): SheetData[] {
  return [
    {
      id: crypto.randomUUID(),
      name: "Sheet1",
      celldata: [],
      order: 0,
      row: 84,
      column: 60,
      config: {},
      status: 1,
    },
  ];
}

const OPS = new Set(["replace", "remove", "add", "insertRowCol", "deleteRowCol", "addSheet", "deleteSheet"]);

/** Light structural validation of realtime ops before they are relayed. */
export function validateOps(ops: unknown): asserts ops is Record<string, unknown>[] {
  if (!Array.isArray(ops) || ops.length === 0 || ops.length > 20000) throw badRequest("Op tidak valid.");
  for (const op of ops) {
    if (!op || typeof op !== "object") throw badRequest("Op tidak valid.");
    const o = op as Record<string, unknown>;
    if (typeof o.op !== "string" || !OPS.has(o.op)) throw badRequest("Jenis op tidak dikenal.");
    if (!Array.isArray(o.path)) throw badRequest("Path op tidak valid.");
    if (o.id !== undefined && typeof o.id !== "string") throw badRequest("ID op tidak valid.");
  }
  scanKeys(ops, 0);
}

import {
  applySpreadsheetEdit,
  parseSpreadsheet,
  readSpreadsheetSheet,
  type ParsedSpreadsheet,
} from '../lib/spreadsheet-parser';
import type { SpreadsheetEdit } from '../lib/spreadsheet-model';
import { writeXlsxEdits } from '../lib/spreadsheet-xlsx-writer';

type WorkerRequest =
  | { type: 'load'; requestId: number; bytes: ArrayBuffer; path: string }
  | { type: 'select'; requestId: number; sheetName: string }
  | { type: 'edit'; sheetName: string; row: number; column: number; input: string; version: number }
  | { type: 'serialize'; requestId: number; version: number }
  | { type: 'commit'; version: number; bytes: ArrayBuffer };

let parsed: ParsedSpreadsheet | null = null;
let originalBytes: ArrayBuffer | null = null;
let pendingEdits: SpreadsheetEdit[] = [];

self.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  void handleMessage(event.data);
});

async function handleMessage(request: WorkerRequest): Promise<void> {
  try {
    if (request.type === 'load') {
      originalBytes = request.bytes.slice(0);
      pendingEdits = [];
      parsed = parseSpreadsheet(request.bytes, request.path);
      const firstSheet = parsed.sheetNames[0];
      self.postMessage({
        type: 'loaded',
        requestId: request.requestId,
        sheetNames: parsed.sheetNames,
        sheet: firstSheet ? readSpreadsheetSheet(parsed, firstSheet) : null,
      });
      return;
    }
    if (!parsed) throw new Error('The spreadsheet has not loaded yet.');
    if (request.type === 'edit') {
      const value = applySpreadsheetEdit(
        parsed,
        request.sheetName,
        request.row,
        request.column,
        request.input,
      );
      pendingEdits.push({
        sheetName: request.sheetName,
        row: request.row,
        column: request.column,
        version: request.version,
        value,
      });
      return;
    }
    if (request.type === 'serialize') {
      if (!originalBytes) throw new Error('The original workbook is unavailable.');
      const bytes = await writeXlsxEdits(
        originalBytes,
        pendingEdits.filter((edit) => edit.version <= request.version),
      );
      self.postMessage({
        type: 'serialized',
        requestId: request.requestId,
        version: request.version,
        bytes,
      }, { transfer: [bytes] });
      return;
    }
    if (request.type === 'commit') {
      originalBytes = request.bytes;
      pendingEdits = pendingEdits.filter((edit) => edit.version > request.version);
      return;
    }
    self.postMessage({
      type: 'sheet',
      requestId: request.requestId,
      sheet: readSpreadsheetSheet(parsed, request.sheetName),
    });
  } catch (error) {
    self.postMessage({
      type: 'error',
      requestId: 'requestId' in request ? request.requestId : 0,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

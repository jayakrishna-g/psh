export const SPREADSHEET_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const SPREADSHEET_MAX_ROWS = 50_000;
export const SPREADSHEET_MAX_COLUMNS = 512;
export const SPREADSHEET_MAX_CELLS = 500_000;

export type SpreadsheetSheet = {
  name: string;
  rows: string[][];
  startRow: number;
  startColumn: number;
  totalRows: number;
  totalColumns: number;
  displayedRows: number;
  displayedColumns: number;
  truncated: boolean;
};

export type SpreadsheetEditValue =
  | { kind: 'clear' }
  | { kind: 'formula'; formula: string }
  | { kind: 'value'; value: string | number | boolean };

export type SpreadsheetEdit = {
  sheetName: string;
  row: number;
  column: number;
  version: number;
  value: SpreadsheetEditValue;
};

export function spreadsheetColumnLabel(index: number): string {
  let value = index + 1;
  let label = '';
  while (value > 0) {
    const remainder = (value - 1) % 26;
    label = String.fromCharCode(65 + remainder) + label;
    value = Math.floor((value - 1) / 26);
  }
  return label;
}

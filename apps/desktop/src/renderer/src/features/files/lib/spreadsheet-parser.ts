import {
  read,
  utils,
  type WorkBook,
  type CellObject,
  type WorkSheet,
} from 'xlsx';
import {
  SPREADSHEET_MAX_CELLS,
  SPREADSHEET_MAX_COLUMNS,
  SPREADSHEET_MAX_ROWS,
  type SpreadsheetSheet,
} from './spreadsheet-model';

export type ParsedSpreadsheet = {
  workbook: WorkBook;
  sheetNames: string[];
};

const DELIMITED_TEXT_PATTERN = /\.(?:csv|tsv)$/i;

type DenseWorkSheet = WorkSheet & { '!data'?: Array<Array<CellObject | undefined>> };

function worksheetCell(sheet: WorkSheet, row: number, column: number): CellObject | undefined {
  return (sheet as DenseWorkSheet)['!data']?.[row]?.[column]
    ?? sheet[utils.encode_cell({ r: row, c: column })];
}

function displayCell(cell: CellObject | undefined): string {
  if (!cell) return '';
  if (cell.f) return `=${cell.f}`;
  return utils.format_cell(cell);
}

function setDenseCell(
  sheet: WorkSheet,
  row: number,
  column: number,
  cell: CellObject,
): void {
  const dense = (sheet as DenseWorkSheet)['!data'];
  if (!dense) {
    sheet[utils.encode_cell({ r: row, c: column })] = cell;
    return;
  }
  dense[row] ??= [];
  dense[row][column] = cell;
}

export function parseSpreadsheet(bytes: ArrayBuffer, filePath: string): ParsedSpreadsheet {
  const workbook = read(bytes, {
    type: 'array',
    dense: true,
    raw: DELIMITED_TEXT_PATTERN.test(filePath),
    cellFormula: true,
    cellText: true,
    cellDates: false,
    sheetRows: SPREADSHEET_MAX_ROWS + 1,
  });
  return { workbook, sheetNames: [...workbook.SheetNames] };
}

function worksheetRange(sheet: WorkSheet): { visible: string; full: string } | null {
  const visible = sheet['!ref'];
  if (!visible) return null;
  return {
    visible,
    full: sheet['!fullref'] ?? visible,
  };
}

export function readSpreadsheetSheet(
  parsed: ParsedSpreadsheet,
  sheetName: string,
): SpreadsheetSheet {
  const sheet = parsed.workbook.Sheets[sheetName];
  if (!sheet) throw new Error(`Worksheet "${sheetName}" was not found.`);
  const refs = worksheetRange(sheet);
  if (!refs) {
    return {
      name: sheetName,
      rows: [],
      startRow: 0,
      startColumn: 0,
      totalRows: 0,
      totalColumns: 0,
      displayedRows: 0,
      displayedColumns: 0,
      truncated: false,
    };
  }

  const fullRange = utils.decode_range(refs.full);
  const visibleRange = utils.decode_range(refs.visible);
  const totalRows = Math.max(0, fullRange.e.r - fullRange.s.r + 1);
  const totalColumns = Math.max(0, fullRange.e.c - fullRange.s.c + 1);
  const displayedColumns = Math.min(totalColumns, SPREADSHEET_MAX_COLUMNS);
  const cellBoundedRows = displayedColumns > 0
    ? Math.floor(SPREADSHEET_MAX_CELLS / displayedColumns)
    : 0;
  const displayedRows = Math.min(
    totalRows,
    SPREADSHEET_MAX_ROWS,
    cellBoundedRows,
    Math.max(0, visibleRange.e.r - visibleRange.s.r + 1),
  );

  if (displayedRows === 0 || displayedColumns === 0) {
    return {
      name: sheetName,
      rows: [],
      startRow: visibleRange.s.r,
      startColumn: visibleRange.s.c,
      totalRows,
      totalColumns,
      displayedRows: 0,
      displayedColumns: 0,
      truncated: totalRows > 0 || totalColumns > 0,
    };
  }

  const rows = Array.from({ length: displayedRows }, (_, rowOffset) => (
    Array.from({ length: displayedColumns }, (_, columnOffset) => displayCell(worksheetCell(
      sheet,
      visibleRange.s.r + rowOffset,
      visibleRange.s.c + columnOffset,
    )))
  ));

  return {
    name: sheetName,
    rows,
    startRow: visibleRange.s.r,
    startColumn: visibleRange.s.c,
    totalRows,
    totalColumns,
    displayedRows: rows.length,
    displayedColumns,
    truncated: totalRows > rows.length || totalColumns > displayedColumns,
  };
}

export function applySpreadsheetEdit(
  parsed: ParsedSpreadsheet,
  sheetName: string,
  row: number,
  column: number,
  input: string,
): import('./spreadsheet-model').SpreadsheetEditValue {
  const sheet = parsed.workbook.Sheets[sheetName];
  if (!sheet) throw new Error(`Worksheet "${sheetName}" was not found.`);
  const existing = worksheetCell(sheet, row, column);
  const cell: CellObject = existing ?? { t: 's', v: '' };

  let value: import('./spreadsheet-model').SpreadsheetEditValue;
  if (input === '') {
    value = { kind: 'clear' };
    delete cell.f;
    delete cell.v;
    delete cell.w;
    cell.t = 'z';
  } else if (input.startsWith('=') && input.length > 1) {
    value = { kind: 'formula', formula: input.slice(1) };
    cell.f = value.formula;
    delete cell.v;
    delete cell.w;
  } else if (existing?.t === 'n' && Number.isFinite(Number(input))) {
    value = { kind: 'value', value: Number(input) };
    delete cell.f;
    delete cell.w;
    cell.t = 'n';
    cell.v = value.value;
  } else if (existing?.t === 'b' && /^(?:true|false)$/i.test(input)) {
    value = { kind: 'value', value: input.toLowerCase() === 'true' };
    delete cell.f;
    delete cell.w;
    cell.t = 'b';
    cell.v = value.value;
  } else {
    value = { kind: 'value', value: input };
    delete cell.f;
    delete cell.w;
    cell.t = 's';
    cell.v = input;
  }
  setDenseCell(sheet, row, column, cell);
  return value;
}

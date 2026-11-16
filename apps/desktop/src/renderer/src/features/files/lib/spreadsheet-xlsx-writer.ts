import { Workbook } from '@xlsx/xlsx-populate';
import type { SpreadsheetEdit } from './spreadsheet-model';

export async function writeXlsxEdits(
  originalBytes: ArrayBuffer,
  edits: SpreadsheetEdit[],
): Promise<ArrayBuffer> {
  const workbook = await Workbook.fromData(originalBytes.slice(0));
  for (const edit of edits) {
    const sheet = workbook.sheet(edit.sheetName);
    if (!sheet) throw new Error(`Worksheet "${edit.sheetName}" was not found.`);
    const cell = sheet.cell(edit.row + 1, edit.column + 1);
    if (edit.value.kind === 'clear') {
      cell.clear();
    } else if (edit.value.kind === 'formula') {
      cell.formula(edit.value.formula);
    } else {
      cell.formula(undefined);
      cell.value(edit.value.value);
    }
  }
  return workbook.output('array-buffer');
}

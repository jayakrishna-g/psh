import assert from 'node:assert/strict';
import test from 'node:test';
import { Workbook } from '@xlsx/xlsx-populate';

import { writeXlsxEdits } from '../src/renderer/src/features/files/lib/spreadsheet-xlsx-writer.ts';

test('XLSX cell saves preserve untouched values, formulas, sheets, and styling', async () => {
  const workbook = await Workbook.fromBlank();
  const sheet = workbook.sheet(0);
  assert(sheet);
  sheet.name('Data');
  sheet.cell('A1').value('Styled').style().bold(true);
  sheet.cell('B1').formula('1+1');
  workbook.addSheet('Untouched').cell('A1').value('keep');
  const original = await workbook.output('array-buffer');

  const saved = await writeXlsxEdits(original, [
    {
      sheetName: 'Data',
      row: 1,
      column: 0,
      version: 1,
      value: { kind: 'value', value: 42 },
    },
    {
      sheetName: 'Data',
      row: 0,
      column: 1,
      version: 2,
      value: { kind: 'formula', formula: '2+2' },
    },
  ]);

  const reopened = await Workbook.fromData(saved);
  assert.equal(reopened.sheet('Data')?.cell('A1').value(), 'Styled');
  assert.equal(reopened.sheet('Data')?.cell('A1').style().bold(), true);
  assert.equal(reopened.sheet('Data')?.cell('A2').value(), 42);
  assert.equal(reopened.sheet('Data')?.cell('B1').formula(), '2+2');
  assert.equal(reopened.sheet('Untouched')?.cell('A1').value(), 'keep');
});

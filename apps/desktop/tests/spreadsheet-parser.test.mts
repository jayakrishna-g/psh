import assert from 'node:assert/strict';
import test from 'node:test';
import { TextEncoder } from 'node:util';
import { utils, write } from 'xlsx';

import {
  applySpreadsheetEdit,
  parseSpreadsheet,
  readSpreadsheetSheet,
} from '../src/renderer/src/features/files/lib/spreadsheet-parser.ts';
import { spreadsheetColumnLabel } from '../src/renderer/src/features/files/lib/spreadsheet-model.ts';

test('spreadsheet parser preserves workbook sheets and formatted cell values', () => {
  const workbook = utils.book_new();
  utils.book_append_sheet(workbook, utils.aoa_to_sheet([
    ['Name', 'Score', 'Double'],
    ['Ada', 42, { t: 'n', f: 'B2*2', v: 84 }],
    ['Linus', 7, { t: 'n', f: 'B3*2', v: 14 }],
  ]), 'People');
  utils.book_append_sheet(workbook, utils.aoa_to_sheet([
    ['Project'],
    ['Cairnly'],
  ]), 'Projects');
  const bytes = write(workbook, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;

  const parsed = parseSpreadsheet(bytes, 'sample.xlsx');
  assert.deepEqual(parsed.sheetNames, ['People', 'Projects']);
  const people = readSpreadsheetSheet(parsed, 'People');
  assert.deepEqual(people.rows, [
    ['Name', 'Score', 'Double'],
    ['Ada', '42', '=B2*2'],
    ['Linus', '7', '=B3*2'],
  ]);
  assert.equal(people.totalRows, 3);
  assert.equal(people.totalColumns, 3);
  assert.equal(people.truncated, false);
});

test('spreadsheet edits preserve primitive cell types and formulas in the preview model', () => {
  const workbook = utils.book_new();
  utils.book_append_sheet(workbook, utils.aoa_to_sheet([
    ['Count', 'Ready', 'Formula'],
    [1, true, { t: 'n', f: 'A2+1', v: 2 }],
  ]), 'Sheet1');
  const bytes = write(workbook, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
  const parsed = parseSpreadsheet(bytes, 'sample.xlsx');

  assert.deepEqual(applySpreadsheetEdit(parsed, 'Sheet1', 1, 0, '42'), {
    kind: 'value',
    value: 42,
  });
  assert.deepEqual(applySpreadsheetEdit(parsed, 'Sheet1', 1, 1, 'false'), {
    kind: 'value',
    value: false,
  });
  assert.deepEqual(applySpreadsheetEdit(parsed, 'Sheet1', 1, 2, '=A2*3'), {
    kind: 'formula',
    formula: 'A2*3',
  });
  assert.deepEqual(readSpreadsheetSheet(parsed, 'Sheet1').rows[1], ['42', 'FALSE', '=A2*3']);
});

test('CSV parsing keeps identifier-like values as text', () => {
  const bytes = new TextEncoder().encode('id,name\n001,Ada\n').buffer as ArrayBuffer;
  const parsed = parseSpreadsheet(bytes, 'identifiers.csv');
  const sheet = readSpreadsheetSheet(parsed, parsed.sheetNames[0]);
  assert.deepEqual(sheet.rows, [
    ['id', 'name'],
    ['001', 'Ada'],
  ]);
});

test('spreadsheet column labels follow Excel notation', () => {
  assert.equal(spreadsheetColumnLabel(0), 'A');
  assert.equal(spreadsheetColumnLabel(25), 'Z');
  assert.equal(spreadsheetColumnLabel(26), 'AA');
  assert.equal(spreadsheetColumnLabel(701), 'ZZ');
});

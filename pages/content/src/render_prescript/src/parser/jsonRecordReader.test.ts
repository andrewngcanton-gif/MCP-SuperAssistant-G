// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

// Run: pnpm dlx tsx --test pages/content/src/render_prescript/src/parser/jsonRecordReader.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  parseJsonObjectLenient,
  readJsonObjectRecords,
  stripTrailingCommasOutsideStrings,
} from './jsonRecordReader';

test('readJsonObjectRecords handles multi-line arrays, nested objects, and mixed compact/pretty records', () => {
  const text = [
    '{"type": "function_call_start", "name": "webcodex.read_files", "call_id": 1}',
    '{"type": "parameter", "key": "items", "value": [',
    '  {"path": "a.ts", "start_line": 1, "limit": 100},',
    '  {"path": "b.ts", "meta": {"nested": [1, 2, 3]}}',
    ']}',
    '{"type": "function_call_end", "call_id": 1}',
  ].join('\r\n');

  const res = readJsonObjectRecords(text);
  assert.equal(res.hasUnexpectedText, false);
  assert.equal(res.leadingText, '');
  assert.equal(res.trailingFragment, null);
  assert.equal(res.records.length, 3);
  assert.equal(res.records[0].parsed?.type, 'function_call_start');
  assert.equal(res.records[1].parsed?.type, 'parameter');
  assert.equal(res.records[1].repairedTrailingComma, false);
  assert.equal(Array.isArray(res.records[1].parsed?.value), true);
  assert.equal((res.records[1].parsed?.value as unknown[]).length, 2);
  assert.equal(res.records[2].parsed?.type, 'function_call_end');
});

test('readJsonObjectRecords honors braces, brackets, escaped quotes, backslashes, and literal ,}/,] inside strings', () => {
  const text = String.raw`{"type": "parameter", "key": "code", "value": "const x = {a: [1, 2,], b: \"hi\\\"}\"}; // ,} ,]"}`;
  const res = readJsonObjectRecords(text);
  assert.equal(res.hasUnexpectedText, false);
  assert.equal(res.trailingFragment, null);
  assert.equal(res.records.length, 1);
  assert.equal(res.records[0].repairedTrailingComma, false);
  assert.equal(res.records[0].error, null);
  const val = res.records[0].parsed?.value as string;
  assert.ok(val.includes('[1, 2,]'), 'literal ,] inside string must not be altered');
  assert.ok(val.includes(',}'), 'literal ,} inside string must not be altered');
});

test('stripTrailingCommasOutsideStrings and parseJsonObjectLenient repair single trailing commas without touching strings', () => {
  const withTrailing = `{
    "type": "parameter",
    "key": "items",
    "value": [
      {"path": "a.ts", "note": "keep ,] and ,} inside string",},
      {"path": "b.ts"},
    ],
  }`;

  const parsed = parseJsonObjectLenient(withTrailing);
  assert.equal(parsed.error, null);
  assert.equal(parsed.repairedTrailingComma, true);
  assert.equal(parsed.parsed?.key, 'items');
  const items = parsed.parsed?.value as Array<{ path: string; note?: string }>;
  assert.equal(items.length, 2);
  assert.equal(items[0].note, 'keep ,] and ,} inside string');

  const valid = '{"a": [1, 2], "b": "keep ,}"}';
  const strictParsed = parseJsonObjectLenient(valid);
  assert.equal(strictParsed.error, null);
  assert.equal(strictParsed.repairedTrailingComma, false);
  assert.equal(stripTrailingCommasOutsideStrings(valid), valid);
});

test('parseJsonObjectLenient rejects JSON5 syntax (comments, single quotes) and double/empty commas', () => {
  const invalidCases = [
    '{"a": [1,,]}',
    '{"a": [1, , ]}',
    '{"a": [,]}',
    '{,}',
    '{"a": 1,,}',
    '{"a": 1 // inline comment\n}',
    '{"a": /* block comment */ 1}',
    "{'a': 1}",
    '{"a": \'single\'}',
    '[1, 2, 3]',
  ];

  for (const sample of invalidCases) {
    const res = parseJsonObjectLenient(sample);
    assert.equal(res.parsed, null, `expected null for ${sample}`);
    assert.equal(res.repairedTrailingComma, false, `expected repairedTrailingComma=false for ${sample}`);
    assert.ok(typeof res.error === 'string' && res.error.length > 0, `expected error for ${sample}`);
  }
});

test('readJsonObjectRecords reports leadingText, hasUnexpectedText, trailingFragment, and unparseable balanced records', () => {
  const prefixed = readJsonObjectRecords('json复制代码{"a": 1} trailing');
  assert.equal(prefixed.hasUnexpectedText, true);
  assert.equal(prefixed.leadingText, 'json复制代码');
  assert.equal(prefixed.records.length, 1);
  assert.equal(prefixed.records[0].parsed?.a, 1);
  assert.equal(prefixed.trailingFragment, null);

  const commaBetween = readJsonObjectRecords('{"a": 1}, {"b": 2}');
  assert.equal(commaBetween.hasUnexpectedText, true);
  assert.equal(commaBetween.records.length, 2);

  const streaming = readJsonObjectRecords('{"a": 1}\n{"type": "parameter", "key": "cmd", "value": "echo hi');
  assert.equal(streaming.hasUnexpectedText, false);
  assert.equal(streaming.records.length, 1);
  assert.equal(streaming.trailingFragment, '{"type": "parameter", "key": "cmd", "value": "echo hi');

  const badEscape = readJsonObjectRecords('{"type": "parameter", "key": "re", "value": "/\\s+\\d+/"}'.replace('\\\\s', '\\s'));
  assert.equal(badEscape.records.length, 1);
  assert.equal(badEscape.records[0].parsed, null);
  assert.ok(badEscape.records[0].error !== null);
  assert.ok(badEscape.records[0].raw.includes('"value"'));
});
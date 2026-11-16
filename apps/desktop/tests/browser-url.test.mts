import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveQuery } from '../src/shared/browser-url.ts';

test('empty address opens the local new tab and search honors the chosen engine', () => {
  assert.equal(resolveQuery(''), 'about:blank');
  assert.equal(
    resolveQuery('a & b', 'duckduckgo'),
    'https://duckduckgo.com/?q=a%20%26%20b',
  );
  assert.equal(
    resolveQuery('a & b', 'bing'),
    'https://www.bing.com/search?q=a%20%26%20b',
  );
});

test('scheme-less loopback addresses use HTTP and preserve ports, paths and query strings', () => {
  for (const [input, expected] of [
    ['localhost:3000', 'http://localhost:3000'],
    ['localhost?preview=1#top', 'http://localhost?preview=1#top'],
    ['app.localhost:8080/path', 'http://app.localhost:8080/path'],
    ['127.0.0.1:3000/path?x=1&y=2', 'http://127.0.0.1:3000/path?x=1&y=2'],
    ['127.0.0.2:8080', 'http://127.0.0.2:8080'],
    ['0.0.0.0:3000', 'http://0.0.0.0:3000'],
    ['[::1]:3000/path#top', 'http://[::1]:3000/path#top'],
    ['[0:0:0:0:0:0:0:1]:3000', 'http://[0:0:0:0:0:0:0:1]:3000'],
  ])
    assert.equal(resolveQuery(input), expected, input);
});

test('public and intranet addresses retain their query instead of becoming searches', () => {
  for (const [input, expected] of [
    [
      'example.com/path?tab=preview&mode=1#section',
      'https://example.com/path?tab=preview&mode=1#section',
    ],
    ['192.168.1.20:8080/page', 'https://192.168.1.20:8080/page'],
    ['devserver:8080/page?x=1', 'https://devserver:8080/page?x=1'],
    ['[2001:db8::1]:8080/page', 'https://[2001:db8::1]:8080/page'],
    ['//example.com/path?x=1', 'https://example.com/path?x=1'],
  ])
    assert.equal(resolveQuery(input), expected, input);
});

test('explicit HTTP and HTTPS schemes remain unchanged, including HTTPS loopback', () => {
  assert.equal(
    resolveQuery(' https://localhost:8443/path?x=1#top '),
    'https://localhost:8443/path?x=1#top',
  );
  assert.equal(
    resolveQuery('http://example.com/path'),
    'http://example.com/path',
  );
});

test('search phrases, invalid hosts and script input remain encoded searches', () => {
  for (const [input, expected] of [
    [
      '  how does this work?  ',
      'https://www.google.com/search?q=how%20does%20this%20work%3F',
    ],
    [
      'version 1.2 & examples',
      'https://www.google.com/search?q=version%201.2%20%26%20examples',
    ],
    [
      'example.com:99999',
      'https://www.google.com/search?q=example.com%3A99999',
    ],
    [
      'javascript:alert(1)',
      'https://www.google.com/search?q=javascript%3Aalert(1)',
    ],
  ])
    assert.equal(resolveQuery(input), expected, input);
});

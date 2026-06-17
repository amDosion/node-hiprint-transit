import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  FILE_EXPORT_ERRORS,
  MAX_FILE_EXPORT_BYTES,
  filterPrinters,
  replyTargetMatchesToken,
  tokenMatches,
  validateFileExportTask,
} from '../src/protocol.js';

describe('filterPrinters', () => {
  it('returns an empty list for missing printer lists', () => {
    assert.deepEqual(filterPrinters(undefined, false), []);
    assert.deepEqual(filterPrinters(null, true), []);
  });

  it('keeps only default printers when requested and available', () => {
    const printers = [
      { name: 'A', isDefault: false },
      { name: 'B', isDefault: true },
    ];
    assert.deepEqual(filterPrinters(printers, false), printers);
    assert.deepEqual(filterPrinters(printers, true), [
      { name: 'B', isDefault: true },
    ]);
  });

  it('falls back to the full list when no default printer is marked', () => {
    const printers = [{ name: 'A' }];
    assert.deepEqual(filterPrinters(printers, true), printers);
  });
});

describe('tokenMatches', () => {
  it('matches exact tokens and preserves wildcard semantics', () => {
    assert.equal(tokenMatches('hiprint', 'hiprint'), true);
    assert.equal(tokenMatches('hiprint', 'hiprint-extra'), false);
    assert.equal(tokenMatches('hiprint*', 'hiprint-office'), true);
    assert.equal(tokenMatches('hiprint*', 'hiprint'), false);
    assert.equal(tokenMatches('hiprint*', 'hiprint office'), false);
  });

  it('treats regex metacharacters in configured tokens as literals', () => {
    assert.equal(tokenMatches('hiprint.123', 'hiprint.123'), true);
    assert.equal(tokenMatches('hiprint.123', 'hiprintX123'), false);
    assert.equal(tokenMatches('hiprint+$', 'hiprint+$'), true);
    assert.equal(tokenMatches('hiprint+$', 'hiprinttt'), false);
  });

  it('rejects missing or unreasonably large tokens', () => {
    assert.equal(tokenMatches('', 'anything'), false);
    assert.equal(tokenMatches('hiprint', undefined), false);
    assert.equal(tokenMatches('hiprint', 'x'.repeat(257)), false);
    assert.equal(tokenMatches('x'.repeat(257), 'x'.repeat(257)), false);
  });

  // Canonical, hand-specified expectations that do not depend on the regex
  // reference below, so a future change to wildcardTokenMatch is caught even if
  // the reference were also wrong.
  it('matches canonical wildcard cases with explicit expectations', () => {
    assert.equal(tokenMatches('a*b*c', 'axbxc'), true);
    assert.equal(tokenMatches('a.b*c+d', 'a.b-c+d'), true); // metachars literal
    assert.equal(tokenMatches('*', 'abc'), true);
    assert.equal(tokenMatches('*', 'a b'), false); // whitespace stops a wildcard
    assert.equal(tokenMatches('a**b', 'aXb'), false); // double star needs 2 chars
    assert.equal(tokenMatches('a**b', 'aXYb'), true);
  });
});

// Reference implementation: the original regex-based wildcard match. Used only
// to prove the linear rewrite is behavior-equivalent on non-pathological input.
function regexTokenMatches(configuredToken, candidateToken) {
  if (typeof configuredToken !== 'string' || configuredToken.length === 0) {
    return false;
  }
  if (typeof candidateToken !== 'string' || candidateToken.length === 0) {
    return false;
  }
  if (configuredToken.length > 256 || candidateToken.length > 256) {
    return false;
  }
  const escapeRegExp = (value) => value.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  const pattern = configuredToken.split('*').map(escapeRegExp).join('\\S+');
  return new RegExp(`^${pattern}$`).test(candidateToken);
}

describe('tokenMatches equivalence with the original regex semantics', () => {
  const configs = [
    'hiprint',
    'hiprint*',
    '*hiprint',
    'hi*print',
    'a*b*c',
    'a**b',
    '*',
    '**',
    'a.b*c+d',
    'x*',
    '*y',
    'token*123',
    'a*a*a',
    'b c*d',
    'a* *c',
  ];
  const candidates = [
    'hiprint',
    'hiprint-office',
    'hiprint office',
    'xhiprint',
    'hiXprint',
    'axbxc',
    'aXXb',
    'aXb',
    'abc',
    'a b',
    'x',
    'xy',
    'token-9-123',
    'aaa',
    'aa',
    'a',
    'hi print',
    'a.b-c+d',
    'b cXd',
    'aX c',
    'aXbZc',
  ];

  it('matches the regex result for every config/candidate pair', () => {
    for (const config of configs) {
      for (const candidate of candidates) {
        assert.equal(
          tokenMatches(config, candidate),
          regexTokenMatches(config, candidate),
          `mismatch for config=${JSON.stringify(config)} candidate=${JSON.stringify(candidate)}`,
        );
      }
    }
  });

  it('resists ReDoS for multi-wildcard tokens (returns quickly)', () => {
    // A long non-whitespace run that ultimately fails the trailing literal:
    // the original regex catastrophically backtracks across the five `\S+`
    // groups here, while the linear scan returns immediately. node:test would
    // time out if it hung.
    const evil = 'a*a*a*a*a*a';
    const candidate = 'a'.repeat(251) + 'b';
    assert.equal(tokenMatches(evil, candidate), false);
  });
});

describe('replyTargetMatchesToken', () => {
  const makeSockets = (entries) =>
    new Map(
      entries.map(([id, token]) => [id, { handshake: { auth: { token } } }]),
    );

  it('allows a reply only when the target shares the responder token', () => {
    const sockets = makeSockets([
      ['web-a', 'token-a'],
      ['web-b', 'token-b'],
    ]);
    assert.equal(replyTargetMatchesToken(sockets, 'token-a', 'web-a'), true);
    assert.equal(replyTargetMatchesToken(sockets, 'token-a', 'web-b'), false);
  });

  it('rejects unknown, missing, or non-string reply ids', () => {
    const sockets = makeSockets([['web-a', 'token-a']]);
    assert.equal(replyTargetMatchesToken(sockets, 'token-a', 'gone'), false);
    assert.equal(replyTargetMatchesToken(sockets, 'token-a', ''), false);
    assert.equal(replyTargetMatchesToken(sockets, 'token-a', undefined), false);
    assert.equal(replyTargetMatchesToken(sockets, 'token-a', 123), false);
  });

  it('rejects when the socket registry or handshake is absent', () => {
    assert.equal(replyTargetMatchesToken(undefined, 't', 'id'), false);
    const broken = new Map([['id', {}]]);
    assert.equal(replyTargetMatchesToken(broken, 't', 'id'), false);
  });
});

describe('validateFileExportTask', () => {
  it('accepts valid base64 payloads within the configured limit', () => {
    assert.deepEqual(
      validateFileExportTask({
        size: 5,
        payload: Buffer.from('hello').toString('base64'),
      }),
      { ok: true, declaredBytes: 5, actualBytes: 5 },
    );
  });

  it('rejects payloads whose actual decoded bytes exceed the limit', () => {
    const payload = Buffer.alloc(MAX_FILE_EXPORT_BYTES + 1).toString('base64');
    assert.deepEqual(validateFileExportTask({ size: 1, payload }), {
      ok: false,
      code: FILE_EXPORT_ERRORS.FILE_TOO_LARGE,
      message: 'File export task is too large.',
      declaredBytes: 1,
      actualBytes: MAX_FILE_EXPORT_BYTES + 1,
    });
  });

  it('rejects declared and actual size mismatches', () => {
    assert.deepEqual(
      validateFileExportTask({
        size: 1,
        payload: Buffer.from('hello').toString('base64'),
      }),
      {
        ok: false,
        code: FILE_EXPORT_ERRORS.FILE_SIZE_MISMATCH,
        message: 'Declared file export size does not match payload size.',
        declaredBytes: 1,
        actualBytes: 5,
      },
    );
  });

  it('rejects invalid base64 payloads', () => {
    assert.deepEqual(validateFileExportTask({ payload: 'not base64!' }), {
      ok: false,
      code: FILE_EXPORT_ERRORS.INVALID_PAYLOAD,
      message: 'File export payload must be valid base64.',
      declaredBytes: undefined,
      actualBytes: undefined,
    });
    assert.deepEqual(
      validateFileExportTask({ size: 11, payload: 'not base64!' }),
      {
        ok: false,
        code: FILE_EXPORT_ERRORS.INVALID_PAYLOAD,
        message: 'File export payload must be valid base64.',
        declaredBytes: 11,
        actualBytes: undefined,
      },
    );
  });

  it('rejects missing payload or declared size', () => {
    assert.deepEqual(
      validateFileExportTask({
        payload: Buffer.from('hello').toString('base64'),
      }),
      {
        ok: false,
        code: FILE_EXPORT_ERRORS.INVALID_PAYLOAD,
        message: 'File export payload and size are required.',
        declaredBytes: undefined,
        actualBytes: 5,
      },
    );
    assert.deepEqual(validateFileExportTask({ size: 5 }), {
      ok: false,
      code: FILE_EXPORT_ERRORS.INVALID_PAYLOAD,
      message: 'File export payload and size are required.',
      declaredBytes: 5,
      actualBytes: undefined,
    });
  });

  it('still accepts a valid data-only payload', () => {
    assert.deepEqual(
      validateFileExportTask({
        size: 5,
        data: Buffer.from('hello').toString('base64'),
      }),
      { ok: true, declaredBytes: 5, actualBytes: 5 },
    );
  });

  it('measures every payload field so a large data field cannot bypass the limit', () => {
    const smallPayload = Buffer.from('hi').toString('base64'); // 2 bytes
    const hugeData = Buffer.alloc(MAX_FILE_EXPORT_BYTES + 1).toString('base64');
    const result = validateFileExportTask({
      size: 2,
      payload: smallPayload,
      data: hugeData,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, FILE_EXPORT_ERRORS.FILE_TOO_LARGE);
    // Summed across both fields: 2 + (MAX + 1).
    assert.equal(result.actualBytes, MAX_FILE_EXPORT_BYTES + 3);
  });

  it('sums payload and data so a split oversize transfer is rejected', () => {
    const half = Math.floor(MAX_FILE_EXPORT_BYTES / 2) + 1;
    const field = Buffer.alloc(half).toString('base64');
    const result = validateFileExportTask({
      size: half * 2,
      payload: field,
      data: field,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, FILE_EXPORT_ERRORS.FILE_TOO_LARGE);
    assert.equal(result.actualBytes, half * 2);
  });

  it('rejects when any payload field is not valid base64', () => {
    const validPayload = Buffer.from('hi').toString('base64');
    const result = validateFileExportTask({
      size: 2,
      payload: validPayload,
      data: 'not base64!',
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, FILE_EXPORT_ERRORS.INVALID_PAYLOAD);
  });
});

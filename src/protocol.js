export const MAX_TOKEN_LENGTH = 256;
export const MAX_FILE_EXPORT_BYTES = 50 * 1024 * 1024;

export const FILE_EXPORT_ERRORS = Object.freeze({
  FILE_TOO_LARGE: 'FILE_TOO_LARGE',
  FILE_SIZE_MISMATCH: 'FILE_SIZE_MISMATCH',
  INVALID_PAYLOAD: 'INVALID_PAYLOAD',
});

export function filterPrinters(printerList, defaultPrinterOnly) {
  if (!Array.isArray(printerList)) return [];
  if (!defaultPrinterOnly) return printerList;
  const defaults = printerList.filter((printer) => printer?.isDefault === true);
  return defaults.length > 0 ? defaults : printerList;
}

function isBase64Char(charCode) {
  return (
    (charCode >= 65 && charCode <= 90) ||
    (charCode >= 97 && charCode <= 122) ||
    (charCode >= 48 && charCode <= 57) ||
    charCode === 43 ||
    charCode === 47
  );
}

function base64PaddingLength(value) {
  if (value.endsWith('==')) return 2;
  if (value.endsWith('=')) return 1;
  return 0;
}

function isValidBase64(value) {
  if (value.length % 4 === 1) return false;
  const padding = base64PaddingLength(value);
  for (let index = 0; index < value.length; index++) {
    const charCode = value.charCodeAt(index);
    const isPadding = charCode === 61;
    if (isPadding) {
      if (index < value.length - padding) return false;
      continue;
    }
    if (!isBase64Char(charCode)) return false;
  }
  return true;
}

const WHITESPACE_PATTERN = /\s/;

function isWhitespaceChar(char) {
  return WHITESPACE_PATTERN.test(char);
}

/**
 * Behavior-equivalent to `/^seg0\S+seg1\S+...segN$/`, where every `*` in the
 * configured token expands to one-or-more non-whitespace characters. It is
 * implemented as a linear left-to-right reachability scan instead of a regex
 * so that configured tokens with multiple `*` cannot trigger catastrophic
 * backtracking (ReDoS) in the authentication middleware.
 *
 * @param {string} configuredToken
 * @param {string} candidateToken
 * @returns {boolean}
 */
function wildcardTokenMatch(configuredToken, candidateToken) {
  const segments = configuredToken.split('*');
  if (segments.length === 1) {
    return configuredToken === candidateToken;
  }
  if (!candidateToken.startsWith(segments[0])) {
    return false;
  }

  const length = candidateToken.length;
  // Positions in the candidate we can be at after matching the segments so far.
  let reachable = new Set([segments[0].length]);

  for (let index = 1; index < segments.length; index++) {
    const segment = segments[index];
    const isLast = index === segments.length - 1;
    const next = new Set();

    for (const pos of reachable) {
      // The `*` before this segment must consume one or more non-whitespace
      // characters, so the segment can start anywhere in (pos, runEnd].
      let runEnd = pos;
      while (runEnd < length && !isWhitespaceChar(candidateToken[runEnd])) {
        runEnd++;
      }
      for (let start = pos + 1; start <= runEnd; start++) {
        if (!candidateToken.startsWith(segment, start)) continue;
        const end = start + segment.length;
        if (end > length) continue;
        if (isLast) {
          if (end === length) return true;
        } else {
          next.add(end);
        }
      }
    }

    if (isLast) return false;
    reachable = next;
  }

  return false;
}

export function tokenMatches(configuredToken, candidateToken) {
  if (typeof configuredToken !== 'string' || configuredToken.length === 0) {
    return false;
  }
  if (typeof candidateToken !== 'string' || candidateToken.length === 0) {
    return false;
  }
  if (
    configuredToken.length > MAX_TOKEN_LENGTH ||
    candidateToken.length > MAX_TOKEN_LENGTH
  ) {
    return false;
  }
  return wildcardTokenMatch(configuredToken, candidateToken);
}

/**
 * Whether a reply may be routed to `replyId`. A reply is only allowed when the
 * target socket still exists and was authenticated with the same raw token as
 * the responder, which prevents a client under one token from delivering forged
 * callbacks to sockets under a different token.
 *
 * @param {{ get?: (id: string) => ({ handshake?: { auth?: { token?: string } } } | undefined) }} sockets
 *   The Socket.IO socket registry (`io.sockets.sockets`) or any Map-like with `.get`.
 * @param {string} sToken - The responder's authenticated token.
 * @param {unknown} replyId - The reply target socket id supplied by the client.
 * @returns {boolean}
 */
export function replyTargetMatchesToken(sockets, sToken, replyId) {
  if (typeof replyId !== 'string' || replyId.length === 0) {
    return false;
  }
  const target = sockets?.get?.(replyId);
  return target?.handshake?.auth?.token === sToken;
}

function declaredFileExportBytes(options) {
  const size = Number(options?.size);
  if (Number.isFinite(size) && size >= 0) return size;
  return undefined;
}

function base64DecodedByteLength(value) {
  if (typeof value !== 'string') return undefined;
  const compact = value.replace(/\s+/g, '');
  if (compact.length === 0) return 0;
  if (!isValidBase64(compact)) return null;
  const padding = base64PaddingLength(compact);
  return Math.floor((compact.length * 3) / 4) - padding;
}

function fileExportPayloadBytes(options) {
  // Both `payload` and `data` are forwarded verbatim to the print client, so
  // the byte budget is the SUM of every payload-bearing field present. A single
  // field decodes to exactly its own size (unchanged from before); when both
  // are present, summing prevents splitting an oversized transfer across the
  // two fields to slip past the limit.
  const fields = [];
  if (typeof options?.payload === 'string') fields.push(options.payload);
  if (typeof options?.data === 'string') fields.push(options.data);
  if (fields.length === 0) return undefined;

  let totalBytes = 0;
  for (const field of fields) {
    const bytes = base64DecodedByteLength(field);
    if (bytes === null) return null;
    totalBytes += bytes;
  }
  return totalBytes;
}

export function validateFileExportTask(
  options,
  maxBytes = MAX_FILE_EXPORT_BYTES,
) {
  const declaredBytes = declaredFileExportBytes(options);
  const actualBytes = fileExportPayloadBytes(options);

  if (actualBytes === null) {
    return {
      ok: false,
      code: FILE_EXPORT_ERRORS.INVALID_PAYLOAD,
      message: 'File export payload must be valid base64.',
      declaredBytes,
      actualBytes: undefined,
    };
  }

  if (declaredBytes === undefined || actualBytes === undefined) {
    return {
      ok: false,
      code: FILE_EXPORT_ERRORS.INVALID_PAYLOAD,
      message: 'File export payload and size are required.',
      declaredBytes,
      actualBytes,
    };
  }

  // Both values are guaranteed defined here (the guards above return early on
  // null/undefined), so the size checks compare numbers directly.
  if (declaredBytes > maxBytes || actualBytes > maxBytes) {
    return {
      ok: false,
      code: FILE_EXPORT_ERRORS.FILE_TOO_LARGE,
      message: 'File export task is too large.',
      declaredBytes,
      actualBytes,
    };
  }

  if (declaredBytes !== actualBytes) {
    return {
      ok: false,
      code: FILE_EXPORT_ERRORS.FILE_SIZE_MISMATCH,
      message: 'Declared file export size does not match payload size.',
      declaredBytes,
      actualBytes,
    };
  }

  return {
    ok: true,
    declaredBytes,
    actualBytes,
  };
}

// @vitest-environment node
// (the mail parser needs one realm for its ArrayBuffers, which jsdom does not give it)
import { describe, expect, it } from 'vitest';
import {
  isPgpSignedContentType,
  isPgpSignedNodemailer,
  splitSignedMime,
} from '../../src/utils/pgp-signed-parts';

const SIG = '-----BEGIN PGP SIGNATURE-----\r\n\r\nabc\r\n-----END PGP SIGNATURE-----';

const SIGNED_TYPE =
  'Content-Type: multipart/signed; protocol="application/pgp-signature"; boundary="b1"';

const raw = (contentType: string, part: string) =>
  [
    'From: a@example.com',
    contentType,
    '',
    'preamble',
    '--b1',
    part,
    '--b1',
    'Content-Type: application/pgp-signature',
    '',
    SIG,
    '--b1--',
    '',
  ].join('\r\n');

describe('splitSignedMime', () => {
  it('cuts out the signed part byte for byte, headers included', async () => {
    const part = 'Content-Type: text/plain\r\n\r\nline one  \r\nline two';
    const parts = await splitSignedMime(
      raw(
        'Content-Type: multipart/signed; micalg=pgp-sha256;\r\n protocol="application/pgp-signature"; boundary="b1"',
        part,
      ),
    );
    expect(parts?.signed).toBe(part);
    expect(parts?.signature).toBe(SIG);
  });

  it.each([
    [
      'the signed part',
      raw(SIGNED_TYPE, `Content-Type: text/plain\r\n\r\nsigned${'-'.repeat(200_000)}`),
    ],
    [
      'the signature part',
      raw(SIGNED_TYPE, 'Content-Type: text/plain\r\n\r\nhi').replace(
        SIG,
        '-----BEGIN PGP SIGNATURE-----'.repeat(40_000),
      ),
    ],
  ])('takes time in proportion to the size of %s, whatever is in it', async (_name, message) => {
    const start = performance.now();
    await splitSignedMime(message);
    expect(performance.now() - start).toBeLessThan(3000);
  });

  it('returns null for anything else', async () => {
    expect(
      await splitSignedMime(raw('Content-Type: multipart/mixed; boundary="b1"', 'x')),
    ).toBeNull();
    expect(
      await splitSignedMime(
        raw(
          'Content-Type: multipart/signed; protocol="application/pkcs7-signature"; boundary="b1"',
          'x',
        ),
      ),
    ).toBeNull();
    expect(await splitSignedMime('no headers at all')).toBeNull();
    expect(await splitSignedMime('')).toBeNull();
  });

  //
  // A signed part + signature covers exactly two parts (RFC 3156). The body
  // the reader sees is produced by a full MIME parse of the whole message, so
  // any construction where that parse can pick up bytes outside the single
  // signed part must not be reported as signed — otherwise the signer's
  // identity would be shown over content they never signed.
  //
  const ct = (extra = '') =>
    `Content-Type: multipart/signed; micalg=pgp-sha256; protocol="application/pgp-signature"; boundary="b1"${extra}`;
  const signedPart = 'Content-Type: text/plain\r\n\r\nthe real message';
  const sigPart = ['Content-Type: application/pgp-signature', '', SIG].join('\r\n');
  const injected = 'Content-Type: text/html\r\n\r\n<p>attacker content</p>';

  it('rejects a third body part after the signature', async () => {
    const forged = [
      'From: a@example.com',
      ct(),
      '',
      '--b1',
      signedPart,
      '--b1',
      sigPart,
      '--b1',
      injected,
      '--b1--',
      '',
    ].join('\r\n');
    expect(await splitSignedMime(forged)).toBeNull();
  });

  it('rejects a duplicated boundary= parameter', async () => {
    const forged = [
      'From: a@example.com',
      `${ct()}; boundary="b2"`,
      '',
      '--b1',
      signedPart,
      '--b1',
      sigPart,
      '--b1--',
      '--b2',
      injected,
      '--b2--',
      '',
    ].join('\r\n');
    expect(await splitSignedMime(forged)).toBeNull();
  });

  it('rejects a duplicated top-level Content-Type header', async () => {
    const forged = [
      'From: a@example.com',
      ct(),
      'Content-Type: multipart/mixed; boundary="b2"',
      '',
      '--b1',
      signedPart,
      '--b1',
      sigPart,
      '--b1--',
      '--b2',
      injected,
      '--b2--',
      '',
    ].join('\r\n');
    expect(await splitSignedMime(forged)).toBeNull();
  });

  // The reader's parser against this one: whatever the reader would show from
  // these is not (only) the signed part.
  const message = (...lines: string[]) => ['From: a@example.com', ...lines, ''].join('\r\n');
  const genuine = ['--b1', signedPart, '--b1', sigPart, '--b1--'];
  const html = 'Content-Type: text/html\r\n\r\n<p>attacker content</p>';

  it.each([
    [
      'a second part that is HTML holding the signature',
      message(ct(), '', '--b1', signedPart, '--b1', `${html}<div hidden>${SIG}</div>`, '--b1--'),
    ],
    [
      'a second part with two content types',
      message(
        ct(),
        '',
        '--b1',
        signedPart,
        '--b1',
        `Content-Type: text/html\r\n${sigPart}`,
        '--b1--',
      ),
    ],
    [
      'a second part with no headers',
      message(ct(), '', '--b1', signedPart, '--b1', `\r\nattacker content\r\n${sigPart}`, '--b1--'),
    ],
    [
      'a delimiter that only starts with the boundary',
      message(ct(), '', '--b1x', signedPart, '--b1', html, SIG, '--b1--'),
    ],
    ['a delimiter line ended by CR CR LF', message(ct(), '', `--b1\r\r\n${html}`, ...genuine)],
    [
      'the boundary given in a comment',
      message(
        'Content-Type: multipart/signed; protocol="application/pgp-signature" (; boundary=b1); boundary*0=b2',
        '',
        ...genuine,
        '--b2',
        html,
        '--b2--',
      ),
    ],
    [
      'an escape in the boundary',
      message(
        ct().replace('"b1"', '"b\\1"'),
        '',
        ...genuine.map((l) => l.replace(/^--b1/, '--b\\1')),
        '--b1',
        html,
        '--b1--',
      ),
    ],
    [
      'a content type folded with another whitespace character',
      message(ct(), '\f; boundary=b2', '', ...genuine, '--b2', html, '--b2--'),
    ],
    [
      'a second content type after a byte order mark',
      message(
        ct(),
        'X-A: 1',
        '\uFEFFContent-Type: multipart/mixed; boundary=b2',
        '',
        ...genuine,
        '--b2',
        html,
        '--b2--',
      ),
    ],
    [
      'the same in the signature part',
      message(
        ct(),
        '',
        '--b1',
        signedPart,
        '--b1',
        'Content-Type: application/pgp-signature\r\nX-A: 1\r\n\uFEFFContent-Type: text/html',
        '',
        `<p>attacker content</p>${SIG}`,
        '--b1--',
      ),
    ],
    [
      'a content type folded with a no-break space',
      message(ct(), '\u00a0; boundary=b2', '', ...genuine, '--b2', html, '--b2--'),
    ],
    [
      'a space before the colon of a second content type',
      message(
        ct(),
        'Content-Type : multipart/mixed; boundary=b2',
        '',
        ...genuine,
        '--b2',
        html,
        '--b2--',
      ),
    ],
    [
      'a header line that a bare CR may end',
      message(ct(), 'X-A: 1\rContent-Type: text/html', '', ...genuine),
    ],
    [
      'a delimiter with a space after it, which the API does not take for one',
      message(ct(), '', '--b1', signedPart, '--b1', sigPart, '--b1-- ', '--b1', html, '--b1--'),
    ],
    [
      'a signature part that names a boundary, which the API reads parts from',
      message(
        ct(),
        '',
        '--b1',
        signedPart,
        '--b1',
        sigPart.replace('signature\r\n', 'signature; boundary=b2\r\n'),
        '--b2',
        html,
        '--b2--',
        '--b1--',
      ),
    ],
    ['a part after the closing delimiter', message(ct(), '', ...genuine, '\r--b1', html, '--b1--')],
    ['a line of spaces among the headers', message(ct(), '  ', 'X-A: 1', '', ...genuine)],
    ['a header line without a name', message(ct(), 'attacker content', '', ...genuine)],
    [
      'a boundary inside another quoted parameter',
      message(
        'Content-Type: multipart/signed; protocol="application/pgp-signature; boundary=b1"',
        '',
        ...genuine,
      ),
    ],
    [
      'a boundary that is not ASCII',
      message(
        ct().replace('"b1"', '"b\u00e9"'),
        '',
        ...genuine.map((l) => l.replace(/^--b1/, '--b\u00e9')),
      ),
    ],
    [
      'an encrypted block outside the signed part, which the reader would open',
      message(
        ct(),
        '',
        '-----BEGIN PGP MESSAGE-----',
        '',
        'abc',
        '-----END PGP MESSAGE-----',
        ...genuine,
      ),
    ],
  ])('rejects %s', async (_name, forged) => {
    expect(await splitSignedMime(forged)).toBeNull();
  });

  it('rejects delimiters that only look equal once their bytes are read as text', async () => {
    // The reader of a custom IMAP account parses the bytes: 0xFF is not U+FFFD
    // there, so it shows the last part only
    const latin1 = message(
      ct().replace('"b1"', '"b\xef\xbf\xbd"'),
      '',
      ...genuine.map((l) => l.replace(/^--b1/, '--b\xff')),
      '--b\xef\xbf\xbd',
      html,
      '--b\xef\xbf\xbd--',
    );
    const bytes = Uint8Array.from(latin1, (c) => c.charCodeAt(0));
    expect(await splitSignedMime(new TextDecoder().decode(bytes))).toBeNull();
  });

  it('accepts what mail apps send: other headers, a preamble, attachments', async () => {
    const part = [
      'Content-Type: multipart/mixed; boundary="in"; protected-headers="v1"',
      'Subject: Caf\u00e9',
      '',
      '--in',
      'Content-Type: text/plain; charset=UTF-8; format=flowed',
      'Content-Transfer-Encoding: base64',
      '',
      'aGVsbG8=',
      '--in',
      'Content-Type: application/pdf; name="a.pdf"',
      'Content-Disposition: attachment; filename="a.pdf"',
      'Content-Transfer-Encoding: base64',
      '',
      'JVBERg==',
      '',
      '--in--',
      '',
    ].join('\r\n');
    const parts = await splitSignedMime(
      message(
        'Subject: Caf\u00e9',
        'X-Empty:',
        'Content-Type: multipart/signed; micalg="pgp-sha512";',
        '\tprotocol="application/pgp-signature";',
        ' boundary="----=_Part=_1.2+3"',
        '',
        'This is an OpenPGP/MIME signed message (RFC 4880 and 3156)',
        '------=_Part=_1.2+3',
        part,
        '------=_Part=_1.2+3',
        'Content-Type: application/pgp-signature; name="signature.asc"',
        'Content-Description: OpenPGP digital signature',
        'Content-Disposition: attachment; filename="signature.asc"',
        '',
        SIG,
        '',
        '------=_Part=_1.2+3--',
        'A list footer the reader does not show',
      ),
    );
    expect(parts).toEqual({ signed: part, signature: SIG });
  });

  it('accepts bare LF line endings, and none after the last line', async () => {
    const parts = await splitSignedMime(
      ['From: a@example.com', ct(), '', '--b1', signedPart, '--b1', sigPart, '--b1--'].join('\n'),
    );
    expect(parts?.signed).toBe(signedPart);
    expect(parts?.signature).toBe(SIG);
  });

  it('does not end the signed part at a line that only starts with the boundary', async () => {
    const part = `${signedPart}\r\n--b1x\r\nmore`;
    const parts = await splitSignedMime(message(ct(), '', '--b1', part, '--b1', sigPart, '--b1--'));
    expect(parts?.signed).toBe(part);
  });

  it('still accepts a well-formed two-part message', async () => {
    const ok = [
      'From: a@example.com',
      ct(),
      '',
      '--b1',
      signedPart,
      '--b1',
      sigPart,
      '--b1--',
      '',
    ].join('\r\n');
    const parts = await splitSignedMime(ok);
    expect(parts?.signed).toBe(signedPart);
    expect(parts?.signature).toBe(SIG);
  });
});

describe('isPgpSignedNodemailer', () => {
  it('reads the raw content-type line', () => {
    expect(
      isPgpSignedNodemailer({
        headerLines: [
          {
            key: 'content-type',
            line: 'Content-Type: multipart/signed; protocol="application/pgp-signature"; boundary=x',
          },
        ],
      }),
    ).toBe(true);
  });

  it('falls back to the parsed header', () => {
    expect(
      isPgpSignedNodemailer({
        headers: {
          'content-type': {
            value: 'multipart/signed',
            params: { protocol: 'application/pgp-signature', boundary: 'x' },
          },
        },
      }),
    ).toBe(true);
    expect(isPgpSignedNodemailer({ headers: { 'content-type': { value: 'text/html' } } })).toBe(
      false,
    );
    expect(isPgpSignedNodemailer(null)).toBe(false);
  });

  it('agrees with isPgpSignedContentType on S/MIME', () => {
    expect(isPgpSignedContentType('multipart/signed; protocol="application/pkcs7-signature"')).toBe(
      false,
    );
  });
});

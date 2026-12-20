/**
 * @fileoverview Minimal parseable single-page PDF fixtures for tests. Built by
 * hand rather than mocked so tests exercise the real `unpdf` extraction the
 * service depends on.
 * @module tests/helpers/pdf-fixture
 */

/**
 * Build a minimal single-page PDF carrying `text`. Pass an empty string for
 * the image-only (scanned) case, where a page exists but no text layer does.
 */
export function makePdfBytes(text: string): Uint8Array {
  const stream = text ? `BT /F1 12 Tf 72 720 Td (${text}) Tj ET` : '';
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
    `<</Length ${stream.length}>>\nstream\n${stream}\nendstream`,
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefStart = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return new TextEncoder().encode(body);
}

/** An HTTP 200 `application/pdf` Response holding {@link makePdfBytes}`(text)`. */
export function pdfResponse(text: string): Response {
  return new Response(makePdfBytes(text), {
    status: 200,
    headers: { 'content-type': 'application/pdf' },
  });
}

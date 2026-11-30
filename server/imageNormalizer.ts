import sharp from 'sharp';

export interface NormalizedImageResult {
  buffer: Buffer;
  mimeType: 'image/png';
  width: number;
  height: number;
  originalFormat: string;
}

function isPdfBuffer(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46;
}

function isSvgBuffer(buf: Buffer, mimeType?: string, fileName?: string): boolean {
  const m = (mimeType || '').toLowerCase();
  const f = (fileName || '').toLowerCase();
  if (m === 'image/svg+xml' || f.endsWith('.svg')) return true;
  const head = buf.subarray(0, Math.min(buf.length, 512)).toString('utf8').trimStart();
  return head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'));
}

function isBmpBuffer(buf: Buffer, mimeType?: string, fileName?: string): boolean {
  const m = (mimeType || '').toLowerCase();
  const f = (fileName || '').toLowerCase();
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return true;
  return m === 'image/bmp' || m === 'image/x-ms-bmp' || f.endsWith('.bmp');
}

export function sanitizeSvgText(rawSvg: string): string {
  if (!rawSvg || !rawSvg.trim()) {
    throw new Error('SVG image content is empty.');
  }
  let svg = rawSvg.replace(/^\uFEFF/, '').trim();

  // Strip dangerous executable/embedded tags completely
  svg = svg.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  svg = svg.replace(/<script\b[^>]*\/>/gi, '');
  svg = svg.replace(/<foreignObject\b[^>]*>[\s\S]*?<\/foreignObject>/gi, '');
  svg = svg.replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '');
  svg = svg.replace(/<object\b[^>]*>[\s\S]*?<\/object>/gi, '');
  svg = svg.replace(/<embed\b[^>]*\/?>/gi, '');

  // Strip inline event handlers (onClick, onload, onerror, etc.)
  svg = svg.replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');

  // Strip javascript:, vbscript:, and external network URIs in href/xlink:href/src
  svg = svg.replace(
    /\s+(?:xlink:)?(?:href|src)\s*=\s*(?:"\s*(?:javascript:|vbscript:|https?:|\/\/)[^"]*"|'\s*(?:javascript:|vbscript:|https?:|\/\/)[^']*')/gi,
    ''
  );

  // Strip external url(...) and expression(...) from style attributes and <style> tags
  svg = svg.replace(/url\(\s*['"]?\s*(?:https?:|\/\/|javascript:|vbscript:)[^)]*\)/gi, 'none');
  svg = svg.replace(/expression\s*\([^)]*\)/gi, 'none');
  svg = svg.replace(/@import\b[^;]*;?/gi, '');

  if (!/<svg\b/i.test(svg)) {
    throw new Error('Invalid SVG file: missing <svg> root element.');
  }

  return svg;
}

/**
 * Pure-TS decoder for uncompressed Windows BMP (24-bit BGR, 32-bit BGRA, 8-bit indexed, 1-bit monochrome).
 */
function decodeBmpToRgba(buf: Buffer): { data: Buffer; width: number; height: number } {
  if (buf.length < 54 || buf[0] !== 0x42 || buf[1] !== 0x4d) {
    throw new Error('Invalid BMP header.');
  }
  const pixelOffset = buf.readUInt32LE(10);
  const dibSize = buf.readUInt32LE(14);
  if (dibSize < 40 || buf.length < 14 + dibSize) {
    throw new Error('Unsupported BMP DIB header.');
  }
  const width = buf.readInt32LE(18);
  const rawHeight = buf.readInt32LE(22);
  const absHeight = Math.abs(rawHeight);
  const topDown = rawHeight < 0;
  const bpp = buf.readUInt16LE(28);
  const compression = buf.readUInt32LE(30);

  if (width <= 0 || absHeight <= 0 || width > 8000 || absHeight > 8000) {
    throw new Error(`Invalid BMP dimensions: ${width}x${absHeight}`);
  }
  if (compression !== 0 && !(compression === 3 && (bpp === 32 || bpp === 16))) {
    throw new Error(`Unsupported compressed BMP format (compression=${compression}, bpp=${bpp}).`);
  }

  const rgba = Buffer.alloc(width * absHeight * 4);
  const rowStride = Math.floor((bpp * width + 31) / 32) * 4;

  let paletteOffset = 14 + dibSize;
  const colorsUsed = dibSize >= 36 ? buf.readUInt32LE(46) : 0;

  if (bpp === 24) {
    for (let y = 0; y < absHeight; y += 1) {
      const srcY = topDown ? y : absHeight - 1 - y;
      const rowStart = pixelOffset + srcY * rowStride;
      for (let x = 0; x < width; x += 1) {
        const s = rowStart + x * 3;
        const d = (y * width + x) * 4;
        if (s + 2 >= buf.length) break;
        rgba[d] = buf[s + 2];
        rgba[d + 1] = buf[s + 1];
        rgba[d + 2] = buf[s];
        rgba[d + 3] = 255;
      }
    }
    return { data: rgba, width, height: absHeight };
  }

  if (bpp === 32) {
    let hasNonZeroAlpha = false;
    for (let y = 0; y < absHeight; y += 1) {
      const srcY = topDown ? y : absHeight - 1 - y;
      const rowStart = pixelOffset + srcY * rowStride;
      for (let x = 0; x < width; x += 1) {
        const s = rowStart + x * 4;
        const d = (y * width + x) * 4;
        if (s + 3 >= buf.length) break;
        rgba[d] = buf[s + 2];
        rgba[d + 1] = buf[s + 1];
        rgba[d + 2] = buf[s];
        const a = buf[s + 3];
        if (a !== 0) hasNonZeroAlpha = true;
        rgba[d + 3] = a;
      }
    }
    if (!hasNonZeroAlpha) {
      for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
    }
    return { data: rgba, width, height: absHeight };
  }

  if (bpp === 8 || bpp === 1) {
    const paletteCount = colorsUsed > 0 ? colorsUsed : 1 << bpp;
    for (let y = 0; y < absHeight; y += 1) {
      const srcY = topDown ? y : absHeight - 1 - y;
      const rowStart = pixelOffset + srcY * rowStride;
      for (let x = 0; x < width; x += 1) {
        let idx = 0;
        if (bpp === 8) {
          if (rowStart + x >= buf.length) break;
          idx = buf[rowStart + x];
        } else {
          const bytePos = rowStart + (x >> 3);
          if (bytePos >= buf.length) break;
          idx = (buf[bytePos] >> (7 - (x & 7))) & 1;
        }
        const pOff = paletteOffset + Math.min(idx, paletteCount - 1) * 4;
        const d = (y * width + x) * 4;
        if (pOff + 2 >= buf.length) break;
        rgba[d] = buf[pOff + 2];
        rgba[d + 1] = buf[pOff + 1];
        rgba[d + 2] = buf[pOff];
        rgba[d + 3] = 255;
      }
    }
    return { data: rgba, width, height: absHeight };
  }

  throw new Error(`Unsupported BMP bit depth: ${bpp}-bit.`);
}

export async function normalizeImageForPdfAndVault(
  inputBuffer: Buffer,
  options: { mimeType?: string; fileName?: string; maxWidth?: number; maxHeight?: number } = {}
): Promise<NormalizedImageResult> {
  if (!inputBuffer || inputBuffer.length === 0) {
    throw new Error('Image buffer is empty (0 bytes).');
  }

  const maxW = options.maxWidth ?? 2400;
  const maxH = options.maxHeight ?? 2400;

  if (isPdfBuffer(inputBuffer)) {
    try {
      const pdfRendered = await sharp(inputBuffer, { page: 0, density: 200 })
        .resize({ width: maxW, height: maxH, fit: 'inside', withoutEnlargement: true })
        .png({ compressionLevel: 9 })
        .toBuffer({ resolveWithObject: true });
      return {
        buffer: pdfRendered.data,
        mimeType: 'image/png',
        width: pdfRendered.info.width,
        height: pdfRendered.info.height,
        originalFormat: 'pdf',
      };
    } catch {
      throw new Error(
        'PDF documents cannot be embedded directly as branding images in this runtime. Please convert page 1 to PNG, JPG, WEBP, or SVG.'
      );
    }
  }

  if (isSvgBuffer(inputBuffer, options.mimeType, options.fileName)) {
    const cleanSvg = sanitizeSvgText(inputBuffer.toString('utf8'));
    const svgBuf = Buffer.from(cleanSvg, 'utf8');
    const rendered = await sharp(svgBuf, { density: 300 })
      .resize({ width: maxW, height: maxH, fit: 'inside', withoutEnlargement: true })
      .png({ compressionLevel: 9 })
      .toBuffer({ resolveWithObject: true });
    return {
      buffer: rendered.data,
      mimeType: 'image/png',
      width: rendered.info.width,
      height: rendered.info.height,
      originalFormat: 'svg',
    };
  }

  if (isBmpBuffer(inputBuffer, options.mimeType, options.fileName)) {
    const decoded = decodeBmpToRgba(inputBuffer);
    const rendered = await sharp(decoded.data, {
      raw: { width: decoded.width, height: decoded.height, channels: 4 },
    })
      .resize({ width: maxW, height: maxH, fit: 'inside', withoutEnlargement: true })
      .png({ compressionLevel: 9 })
      .toBuffer({ resolveWithObject: true });
    return {
      buffer: rendered.data,
      mimeType: 'image/png',
      width: rendered.info.width,
      height: rendered.info.height,
      originalFormat: 'bmp',
    };
  }

  try {
    const metadata = await sharp(inputBuffer, { animated: false }).metadata();
    const rendered = await sharp(inputBuffer, { animated: false })
      .rotate() // Apply EXIF orientation automatically
      .resize({ width: maxW, height: maxH, fit: 'inside', withoutEnlargement: true })
      .png({ compressionLevel: 9 })
      .toBuffer({ resolveWithObject: true });

    return {
      buffer: rendered.data,
      mimeType: 'image/png',
      width: rendered.info.width,
      height: rendered.info.height,
      originalFormat: metadata.format || options.mimeType || 'raster',
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Unsupported or corrupted image (${options.fileName || options.mimeType || 'unknown'}): ${msg}`
    );
  }
}

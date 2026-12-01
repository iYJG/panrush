'use strict';
/**
 * qrcode.js — 零依赖 QR Code 生成器（Byte 模式，自动选版本）
 * 用于把扫码登录 URL 编码成二维码矩阵，前端渲染为 SVG。
 * 基于公开的 ISO/IEC 18004 QR 编码标准实现，无第三方依赖。
 */

// 纠错级别：0=L 1=M 2=Q 3=H
const ECC_FORMAT_BITS = [1, 0, 3, 2];

// 每块纠错码字数 [level][version]
const ECC_CODEWORDS_PER_BLOCK = [
  [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
  [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
];
// 纠错块数 [level][version]
const NUM_ERROR_CORRECTION_BLOCKS = [
  [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
  [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
  [-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
];

function getBit(x, i) { return ((x >>> i) & 1) !== 0; }

function numRawDataModules(ver) {
  let result = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const n = Math.floor(ver / 7) + 2;
    result -= (25 * n - 10) * n - 55;
    if (ver >= 7) result -= 36;
  }
  return result;
}
function numDataCodewords(ver, ecl) {
  return Math.floor(numRawDataModules(ver) / 8)
    - ECC_CODEWORDS_PER_BLOCK[ecl][ver] * NUM_ERROR_CORRECTION_BLOCKS[ecl][ver];
}
function charCountBits(ver) {
  if (ver <= 9) return 8;
  if (ver <= 26) return 16;
  return 16;
}

// GF(256) 乘法
function gfMul(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11D);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xFF;
}
function rsDivisor(degree) {
  const result = new Array(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = gfMul(result[j], root);
      if (j + 1 < result.length) result[j] ^= result[j + 1];
    }
    root = gfMul(root, 0x02);
  }
  return result;
}
function rsRemainder(data, divisor) {
  const result = new Array(divisor.length).fill(0);
  for (const b of data) {
    const factor = b ^ result.shift();
    result.push(0);
    for (let i = 0; i < divisor.length; i++) result[i] ^= gfMul(divisor[i], factor);
  }
  return result;
}

function maskFn(mask, x, y) {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5: return (x * y) % 2 + (x * y) % 3 === 0;
    case 6: return ((x * y) % 2 + (x * y) % 3) % 2 === 0;
    case 7: return ((x + y) % 2 + (x * y) % 3) % 2 === 0;
    default: return false;
  }
}

function alignmentPositions(ver) {
  if (ver === 1) return [];
  const n = Math.floor(ver / 7) + 2;
  const size = ver * 4 + 17;
  const step = ver === 32 ? 26 : Math.ceil((ver * 4 + 4) / (n * 2 - 2)) * 2;
  const result = [6];
  for (let pos = size - 7; result.length < n; pos -= step) result.splice(1, 0, pos);
  return result;
}

class QrCode {
  constructor(ver, ecl) {
    this.version = ver;
    this.ecl = ecl;
    this.size = ver * 4 + 17;
    this.modules = Array.from({ length: this.size }, () => new Array(this.size).fill(false));
    this.isFunction = Array.from({ length: this.size }, () => new Array(this.size).fill(false));
  }
  setFunction(x, y, isDark) {
    this.modules[y][x] = isDark;
    this.isFunction[y][x] = true;
  }
  drawFinder(x, y) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        const xx = x + dx, yy = y + dy;
        if (xx >= 0 && xx < this.size && yy >= 0 && yy < this.size) {
          this.setFunction(xx, yy, dist !== 2 && dist !== 4);
        }
      }
    }
  }
  drawAlignment(x, y) {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        this.setFunction(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  }
  drawFormatBits(mask) {
    const data = ECC_FORMAT_BITS[this.ecl] << 3 | mask;
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits = (data << 10 | rem) ^ 0x5412;
    for (let i = 0; i <= 5; i++) this.setFunction(8, i, getBit(bits, i));
    this.setFunction(8, 7, getBit(bits, 6));
    this.setFunction(8, 8, getBit(bits, 7));
    this.setFunction(7, 8, getBit(bits, 8));
    for (let i = 9; i < 15; i++) this.setFunction(14 - i, 8, getBit(bits, i));
    for (let i = 0; i < 8; i++) this.setFunction(this.size - 1 - i, 8, getBit(bits, i));
    for (let i = 8; i < 15; i++) this.setFunction(8, this.size - 15 + i, getBit(bits, i));
    this.setFunction(8, this.size - 8, true);
  }
  drawVersion() {
    let rem = this.version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
    const bits = this.version << 12 | rem;
    for (let i = 0; i < 18; i++) {
      const bit = getBit(bits, i);
      const a = this.size - 11 + i % 3, b = Math.floor(i / 3);
      this.setFunction(a, b, bit);
      this.setFunction(b, a, bit);
    }
  }
  drawFunctionPatterns() {
    for (let i = 0; i < this.size; i++) {
      this.setFunction(6, i, i % 2 === 0);
      this.setFunction(i, 6, i % 2 === 0);
    }
    this.drawFinder(3, 3);
    this.drawFinder(this.size - 4, 3);
    this.drawFinder(3, this.size - 4);
    const align = alignmentPositions(this.version);
    for (let i = 0; i < align.length; i++) {
      for (let j = 0; j < align.length; j++) {
        if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)) continue;
        this.drawAlignment(align[i], align[j]);
      }
    }
    this.drawFormatBits(0);
    if (this.version >= 7) this.drawVersion();
    this.setFunction(8, this.size - 8, true);
  }
  drawCodewords(data) {
    let i = 0;
    for (let right = this.size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < this.size; vert++) {
        for (let j = 0; j < 2; j++) {
          const x = right - j;
          const upward = ((right + 1) & 2) === 0;
          const y = upward ? this.size - 1 - vert : vert;
          if (!this.isFunction[y][x] && i < data.length * 8) {
            this.modules[y][x] = getBit(data[i >>> 3], 7 - (i & 7));
            i++;
          }
        }
      }
    }
  }
  applyMask(mask) {
    for (let y = 0; y < this.size; y++) {
      for (let x = 0; x < this.size; x++) {
        if (!this.isFunction[y][x] && maskFn(mask, x, y)) this.modules[y][x] = !this.modules[y][x];
      }
    }
  }
  penaltyScore() {
    const n = this.size;
    let result = 0;
    const m = this.modules;
    // 规则1：行/列连续同色
    for (let y = 0; y < n; y++) {
      let runColor = false, runLen = 0;
      for (let x = 0; x < n; x++) {
        if (m[y][x] === runColor) {
          runLen++;
          if (runLen === 5) result += 3;
          else if (runLen > 5) result++;
        } else {
          runColor = m[y][x]; runLen = 1;
        }
      }
    }
    for (let x = 0; x < n; x++) {
      let runColor = false, runLen = 0;
      for (let y = 0; y < n; y++) {
        if (m[y][x] === runColor) {
          runLen++;
          if (runLen === 5) result += 3;
          else if (runLen > 5) result++;
        } else {
          runColor = m[y][x]; runLen = 1;
        }
      }
    }
    // 规则2：2x2 同色块
    for (let y = 0; y < n - 1; y++) {
      for (let x = 0; x < n - 1; x++) {
        const c = m[y][x];
        if (m[y][x + 1] === c && m[y + 1][x] === c && m[y + 1][x + 1] === c) result += 3;
      }
    }
    // 规则3：类似定位图形 10111010000 / 00001011101
    const pat1 = [true, false, true, true, true, false, true, false, false, false, false];
    const pat2 = [false, false, false, false, true, false, true, true, true, false, true];
    for (let y = 0; y < n; y++) {
      for (let x = 0; x <= n - 11; x++) {
        let a = true, b = true;
        for (let i = 0; i < 11; i++) {
          if (m[y][x + i] !== pat1[i]) a = false;
          if (m[y][x + i] !== pat2[i]) b = false;
        }
        if (a || b) result += 40;
      }
    }
    for (let x = 0; x < n; x++) {
      for (let y = 0; y <= n - 11; y++) {
        let a = true, b = true;
        for (let i = 0; i < 11; i++) {
          if (m[y + i][x] !== pat1[i]) a = false;
          if (m[y + i][x] !== pat2[i]) b = false;
        }
        if (a || b) result += 40;
      }
    }
    // 规则4：黑白比例偏离 50%
    let dark = 0;
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (m[y][x]) dark++;
    const total = n * n;
    const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
    result += k * 10;
    return result;
  }
  getMatrix() { return this.modules.map((row) => row.slice()); }
}

/** 生成二维码矩阵 */
function encodeMatrix(text, ecl = 0) {
  const data = Buffer.from(String(text), 'utf8');
  let ver = 1;
  for (; ver <= 40; ver++) {
    const cap = numDataCodewords(ver, ecl) - 2 - (charCountBits(ver) + 4 + 7) / 8;
    if (data.length <= Math.floor(cap)) break;
  }
  if (ver > 40) throw new Error('内容过长，无法编码为二维码');

  const ccBits = charCountBits(ver);
  const bits = [];
  const pushBits = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  pushBits(0b0100, 4); // Byte 模式
  pushBits(data.length, ccBits);
  for (const b of data) pushBits(b, 8);

  const dataCapacity = numDataCodewords(ver, ecl) * 8;
  for (let i = 0; i < 4 && bits.length < dataCapacity; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    codewords.push(v & 0xFF);
  }
  for (let pad = 0xEC; codewords.length < numDataCodewords(ver, ecl); pad ^= 0xEC ^ 0x11) {
    codewords.push(pad);
  }

  const numBlocks = NUM_ERROR_CORRECTION_BLOCKS[ecl][ver];
  const eccLen = ECC_CODEWORDS_PER_BLOCK[ecl][ver];
  const rawBlocks = Math.floor(numRawDataModules(ver) / 8);
  const shortBlockLen = Math.floor(rawBlocks / numBlocks) - eccLen;
  const divisor = rsDivisor(eccLen);
  const datBlocks = [], eccBlocks = [];
  let offset = 0;
  for (let i = 0; i < numBlocks; i++) {
    const len = shortBlockLen + (i >= numBlocks - (rawBlocks % numBlocks) ? 1 : 0);
    const blk = codewords.slice(offset, offset + len);
    offset += len;
    datBlocks.push(blk);
    eccBlocks.push(rsRemainder(blk, divisor));
  }

  const allCodewords = [];
  for (let i = 0; i < shortBlockLen + 1; i++) {
    for (const blk of datBlocks) if (i < blk.length) allCodewords.push(blk[i]);
  }
  for (let i = 0; i < eccLen; i++) {
    for (const blk of eccBlocks) allCodewords.push(blk[i]);
  }

  const qr = new QrCode(ver, ecl);
  qr.drawFunctionPatterns();
  qr.drawCodewords(allCodewords);

  let bestMask = 0, bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    qr.applyMask(mask);
    qr.drawFormatBits(mask);
    const score = qr.penaltyScore();
    if (score < bestScore) { bestScore = score; bestMask = mask; }
    qr.applyMask(mask); // 撤销
    qr.drawFormatBits(0);
  }
  qr.applyMask(bestMask);
  qr.drawFormatBits(bestMask);
  return qr.getMatrix();
}

/** 矩阵 → SVG 字符串（白色背景，黑色模块） */
function matrixToSvg(matrix, scale = 6, margin = 2) {
  const n = matrix.length;
  const size = (n + margin * 2) * scale;
  let paths = '';
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (matrix[y][x]) paths += `M${(x + margin) * scale},${(y + margin) * scale}h${scale}v${scale}h-${scale}z`;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${paths}" fill="#000"/></svg>`;
}

/** 直接生成二维码 SVG（data URL 或原始字符串） */
function generate(text, opts = {}) {
  const matrix = encodeMatrix(text, opts.ecl == null ? 0 : opts.ecl);
  const svg = matrixToSvg(matrix, opts.scale || 6, opts.margin == null ? 2 : opts.margin);
  return {
    matrix,
    svg,
    dataUrl: 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64'),
    version: (matrix.length - 17) / 4,
  };
}

module.exports = { encodeMatrix, matrixToSvg, generate };

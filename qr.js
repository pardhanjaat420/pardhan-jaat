/* Pardhan jaat - small self-contained QR encoder (byte mode, EC level M,
 * versions 1-10). ES5 only, no dependencies, works in iOS 12 Safari and Node.
 * Algorithm follows the QR Code 2005 specification (Reed-Solomon over GF(256)).
 */
(function (root) {
  "use strict";

  // Error-correction level M tables, versions 1..10 (index 0 unused).
  var ECC_PER_BLOCK_M = [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
  var NUM_BLOCKS_M    = [-1,  1,  1,  1,  2,  2,  4,  4,  4,  5,  5];
  var ALIGN_POS = [
    [], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
    [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]
  ];
  var MAX_VERSION = 10;

  // ---- GF(256) tables, primitive polynomial x^8+x^4+x^3+x^2+1 (0x11D) ----
  var GF_EXP = new Array(512);
  var GF_LOG = new Array(256);
  (function () {
    var x = 1, i;
    for (i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11D;
    }
    for (i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function reedSolomonDivisor(degree) {
    var result = [], i, j, root = 1;
    for (i = 0; i < degree - 1; i++) result.push(0);
    result.push(1);
    for (i = 0; i < degree; i++) {
      for (j = 0; j < result.length; j++) {
        result[j] = gfMul(result[j], root);
        if (j + 1 < result.length) result[j] ^= result[j + 1];
      }
      root = gfMul(root, 0x02);
    }
    return result;
  }

  function reedSolomonRemainder(data, divisor) {
    var result = [], i, j, factor;
    for (i = 0; i < divisor.length; i++) result.push(0);
    for (i = 0; i < data.length; i++) {
      factor = data[i] ^ result.shift();
      result.push(0);
      for (j = 0; j < divisor.length; j++) {
        result[j] ^= gfMul(divisor[j], factor);
      }
    }
    return result;
  }

  function numRawDataModules(ver) {
    var result = (16 * ver + 128) * ver + 64;
    var numAlign, i;
    if (ver >= 2) {
      numAlign = Math.floor(ver / 7) + 2;
      result -= (25 * numAlign - 10) * numAlign - 55;
      if (ver >= 7) result -= 36;
    }
    return result;
  }

  function numDataCodewords(ver) {
    return Math.floor(numRawDataModules(ver) / 8) -
      ECC_PER_BLOCK_M[ver] * NUM_BLOCKS_M[ver];
  }

  function utf8Bytes(str) {
    var bytes = [], i, c;
    for (i = 0; i < str.length; i++) {
      c = str.charCodeAt(i);
      if (c < 0x80) {
        bytes.push(c);
      } else if (c < 0x800) {
        bytes.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F));
      } else if (c >= 0xD800 && c < 0xDC00 && i + 1 < str.length) {
        var cp = 0x10000 + ((c - 0xD800) << 10) + (str.charCodeAt(++i) - 0xDC00);
        bytes.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3F),
                   0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
      } else {
        bytes.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
      }
    }
    return bytes;
  }

  function getBit(x, i) { return ((x >>> i) & 1) !== 0; }

  function encodeText(text) {
    var bytes = utf8Bytes(text);
    var ver, dataBits, capacity;
    for (ver = 1; ver <= MAX_VERSION; ver++) {
      dataBits = 4 + (ver <= 9 ? 8 : 16) + bytes.length * 8;
      capacity = numDataCodewords(ver) * 8;
      if (dataBits <= capacity) break;
    }
    if (ver > MAX_VERSION) return null; // too long for this encoder

    // Build data bit stream.
    var bits = [];
    function appendBits(val, len) {
      for (var i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    }
    appendBits(0x4, 4);                       // byte mode
    appendBits(bytes.length, ver <= 9 ? 8 : 16);
    for (var i = 0; i < bytes.length; i++) appendBits(bytes[i], 8);
    capacity = numDataCodewords(ver) * 8;
    appendBits(0, Math.min(4, capacity - bits.length)); // terminator
    appendBits(0, (8 - bits.length % 8) % 8);           // byte align
    for (var pad = 0xEC; bits.length < capacity; pad ^= 0xEC ^ 0x11) {
      appendBits(pad, 8);
    }
    var data = [];
    for (i = 0; i < bits.length; i += 8) {
      var b = 0;
      for (var j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
      data.push(b);
    }

    // Split into blocks, add ECC, interleave.
    var numBlocks = NUM_BLOCKS_M[ver];
    var eccLen = ECC_PER_BLOCK_M[ver];
    var totalCodewords = Math.floor(numRawDataModules(ver) / 8);
    var shortBlockLen = Math.floor(totalCodewords / numBlocks);
    var longBlocks = totalCodewords % numBlocks;
    var divisor = reedSolomonDivisor(eccLen);
    var blocks = [], k = 0;
    for (i = 0; i < numBlocks; i++) {
      var datLen = shortBlockLen - eccLen + (i >= numBlocks - longBlocks ? 1 : 0);
      var block = data.slice(k, k + datLen);
      k += datLen;
      var ecc = reedSolomonRemainder(block, divisor);
      if (i < numBlocks - longBlocks) block.push(0); // placeholder for short block
      blocks.push(block.concat(ecc));
    }
    var result = [];
    for (i = 0; i < blocks[0].length; i++) {
      for (j = 0; j < blocks.length; j++) {
        if (i !== shortBlockLen - eccLen || j >= numBlocks - longBlocks) {
          result.push(blocks[j][i]);
        }
      }
    }
    return drawMatrix(ver, result);
  }

  function drawMatrix(ver, data) {
    var size = ver * 4 + 17;
    var modules = [], isFunc = [], x, y, i, j;
    for (y = 0; y < size; y++) {
      modules.push([]);
      isFunc.push([]);
      for (x = 0; x < size; x++) { modules[y].push(false); isFunc[y].push(false); }
    }
    function setFunc(px, py, dark) {
      if (0 <= px && px < size && 0 <= py && py < size) {
        modules[py][px] = dark;
        isFunc[py][px] = true;
      }
    }
    // Timing patterns.
    for (i = 0; i < size; i++) {
      setFunc(6, i, i % 2 === 0);
      setFunc(i, 6, i % 2 === 0);
    }
    // Finder patterns with separators.
    function finder(cx, cy) {
      var dx, dy, dist;
      for (dy = -4; dy <= 4; dy++) {
        for (dx = -4; dx <= 4; dx++) {
          dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFunc(cx + dx, cy + dy, dist !== 2 && dist !== 4);
        }
      }
    }
    finder(3, 3); finder(size - 4, 3); finder(3, size - 4);
    // Alignment patterns.
    var pos = ALIGN_POS[ver];
    for (i = 0; i < pos.length; i++) {
      for (j = 0; j < pos.length; j++) {
        if (!((i === 0 && j === 0) || (i === 0 && j === pos.length - 1) ||
              (i === pos.length - 1 && j === 0))) {
          for (var dy = -2; dy <= 2; dy++) {
            for (var dx = -2; dx <= 2; dx++) {
              setFunc(pos[j] + dx, pos[i] + dy,
                      Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
            }
          }
        }
      }
    }
    // Reserve format bits area (filled later) and dark module.
    for (i = 0; i < 9; i++) { setFunc(8, i, false); setFunc(i, 8, false); }
    for (i = 0; i < 8; i++) { setFunc(size - 1 - i, 8, false); setFunc(8, size - 1 - i, false); }
    setFunc(8, size - 8, true);
    // Version info for version >= 7.
    if (ver >= 7) {
      var rem = ver;
      for (i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >> 11) * 0x1F25);
      var vbits = ver << 12 | rem;
      for (i = 0; i < 18; i++) {
        var bit = getBit(vbits, i);
        setFunc(size - 11 + i % 3, Math.floor(i / 3), bit);
        setFunc(Math.floor(i / 3), size - 11 + i % 3, bit);
      }
    }
    // Place data bits in zigzag, applying mask 2 (column % 3 == 0).
    var mask = 2;
    var bitIdx = 0, totalBits = data.length * 8;
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (var vert = 0; vert < size; vert++) {
        for (j = 0; j < 2; j++) {
          x = right - j;
          var upward = ((right + 1) & 2) === 0;
          y = upward ? size - 1 - vert : vert;
          if (!isFunc[y][x]) {
            var dark = false;
            if (bitIdx < totalBits) {
              dark = getBit(data[Math.floor(bitIdx / 8)], 7 - bitIdx % 8);
              bitIdx++;
            }
            if (x % 3 === 0) dark = !dark; // mask 2
            modules[y][x] = dark;
          }
        }
      }
    }
    // Format bits: EC level M = 0, mask = 2.
    var fdata = (0 << 3) | mask;
    rem = fdata;
    for (i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
    var fbits = ((fdata << 10) | rem) ^ 0x5412;
    function setFormat(px, py, idx) { modules[py][px] = getBit(fbits, idx); }
    for (i = 0; i <= 5; i++) setFormat(8, i, i);
    setFormat(8, 7, 6);
    setFormat(8, 8, 7);
    setFormat(7, 8, 8);
    for (i = 9; i < 15; i++) setFormat(14 - i, 8, i);
    for (i = 0; i < 8; i++) setFormat(size - 1 - i, 8, i);
    for (i = 8; i < 15; i++) setFormat(8, size - 15 + i, i);
    modules[size - 8][8] = true; // dark module

    return { version: ver, size: size, modules: modules };
  }

  function toSvg(qr, scale, border) {
    scale = scale || 6;
    border = (border == null ? 4 : border);
    var dim = (qr.size + border * 2) * scale;
    var d = "", x, y;
    for (y = 0; y < qr.size; y++) {
      for (x = 0; x < qr.size; x++) {
        if (qr.modules[y][x]) {
          d += "M" + ((x + border) * scale) + " " + ((y + border) * scale) +
               "h" + scale + "v" + scale + "h-" + scale + "z";
        }
      }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" width="' + dim +
      '" height="' + dim + '" viewBox="0 0 ' + dim + " " + dim +
      '"><rect width="100%" height="100%" fill="#ffffff"/>' +
      '<path d="' + d + '" fill="#000000"/></svg>';
  }

  function drawToCanvas(qr, canvas, scale, border) {
    scale = scale || 6;
    border = (border == null ? 4 : border);
    var dim = (qr.size + border * 2) * scale;
    canvas.width = dim;
    canvas.height = dim;
    var ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, dim, dim);
    ctx.fillStyle = "#000000";
    for (var y = 0; y < qr.size; y++) {
      for (var x = 0; x < qr.size; x++) {
        if (qr.modules[y][x]) {
          ctx.fillRect((x + border) * scale, (y + border) * scale, scale, scale);
        }
      }
    }
  }

  var api = { encodeText: encodeText, toSvg: toSvg, drawToCanvas: drawToCanvas };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.PardhanQr = api;
})(typeof window !== "undefined" ? window : this);

(function() {
    'use strict';

    const GF_EXP = new Uint8Array(512);
    const GF_LOG = new Uint8Array(256);
    (function initGalois() {
        let x = 1;
        for (let i = 0; i < 255; i++) {
            GF_EXP[i] = x;
            GF_LOG[x] = i;
            x <<= 1;
            if (x & 0x100) x ^= 0x11d;
        }
        for (let i = 255; i < 512; i++) {
            GF_EXP[i] = GF_EXP[i - 255];
        }
    })();

    function gfMul(a, b) {
        if (a === 0 || b === 0) return 0;
        return GF_EXP[GF_LOG[a] + GF_LOG[b]];
    }

    function rsGeneratorPoly(eccCount) {
        let poly = [1];
        for (let i = 0; i < eccCount; i++) {
            const next = new Array(poly.length + 1).fill(0);
            const factor = GF_EXP[i];
            for (let j = 0; j < poly.length; j++) {
                next[j] ^= poly[j];
                next[j + 1] ^= gfMul(poly[j], factor);
            }
            poly = next;
        }
        return poly;
    }

    function rsRemainder(dataBytes, eccCount) {
        const gen = rsGeneratorPoly(eccCount);
        const rem = new Uint8Array(eccCount);
        for (let i = 0; i < dataBytes.length; i++) {
            const factor = dataBytes[i] ^ rem[0];
            rem.copyWithin(0, 1);
            rem[eccCount - 1] = 0;
            if (factor !== 0) {
                for (let j = 0; j < eccCount; j++) {
                    rem[j] ^= gfMul(gen[j + 1], factor);
                }
            }
        }
        return rem;
    }

    // ISO/IEC 18004 Level-L tables for Versions 1..12: [eccPerBlock, groups: [count, dataCodewords], alignCenters]
    const VERSION_SPECS = [
        null,
        [7,  [[1, 19]],           []],
        [10, [[1, 34]],           [6, 18]],
        [15, [[1, 55]],           [6, 22]],
        [20, [[1, 80]],           [6, 26]],
        [26, [[1, 108]],          [6, 30]],
        [18, [[2, 68]],           [6, 34]],
        [20, [[2, 78]],           [6, 22, 38]],
        [24, [[2, 97]],           [6, 24, 42]],
        [30, [[2, 116]],          [6, 26, 46]],
        [18, [[2, 68], [2, 69]],  [6, 28, 50]],
        [20, [[4, 81]],           [6, 30, 54]],
        [24, [[2, 92], [2, 93]],  [6, 32, 58]]
    ];

    function bchEncode(val, dataBits, poly, polyBits) {
        let d = val << (polyBits - 1);
        const totalBits = dataBits + polyBits - 1;
        for (let bit = totalBits - 1; bit >= polyBits - 1; bit--) {
            if ((d >>> bit) & 1) {
                d ^= poly << (bit - (polyBits - 1));
            }
        }
        return (val << (polyBits - 1)) | d;
    }

    function encodeByteData(bytes, version) {
        const spec = VERSION_SPECS[version];
        let totalDataCw = 0;
        for (let g = 0; g < spec[1].length; g++) {
            totalDataCw += spec[1][g][0] * spec[1][g][1];
        }
        const bits = [];
        const pushBits = function(v, len) {
            for (let i = len - 1; i >= 0; i--) bits.push((v >>> i) & 1);
        };
        pushBits(0b0100, 4);
        pushBits(bytes.length, version >= 10 ? 16 : 8);
        for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);
        const maxBits = totalDataCw * 8;
        const termLen = Math.min(4, maxBits - bits.length);
        for (let i = 0; i < termLen; i++) bits.push(0);
        while (bits.length % 8 !== 0) bits.push(0);
        const codewords = [];
        for (let i = 0; i < bits.length; i += 8) {
            let b = 0;
            for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
            codewords.push(b);
        }
        const pad = [0xec, 0x11];
        for (let p = 0; codewords.length < totalDataCw; p++) {
            codewords.push(pad[p & 1]);
        }

        const eccLen = spec[0];
        const blocks = [];
        const eccBlocks = [];
        let offset = 0;
        let maxDataLen = 0;
        for (let g = 0; g < spec[1].length; g++) {
            const count = spec[1][g][0];
            const dataLen = spec[1][g][1];
            maxDataLen = Math.max(maxDataLen, dataLen);
            for (let b = 0; b < count; b++) {
                const slice = codewords.slice(offset, offset + dataLen);
                offset += dataLen;
                blocks.push(slice);
                eccBlocks.push(rsRemainder(slice, eccLen));
            }
        }

        const outBits = [];
        for (let col = 0; col < maxDataLen; col++) {
            for (let b = 0; b < blocks.length; b++) {
                if (col < blocks[b].length) {
                    const cw = blocks[b][col];
                    for (let k = 7; k >= 0; k--) outBits.push((cw >>> k) & 1);
                }
            }
        }
        for (let col = 0; col < eccLen; col++) {
            for (let b = 0; b < eccBlocks.length; b++) {
                const cw = eccBlocks[b][col];
                for (let k = 7; k >= 0; k--) outBits.push((cw >>> k) & 1);
            }
        }
        return outBits;
    }

    function buildBaseMatrix(version) {
        const size = 17 + version * 4;
        const grid = Array.from({ length: size }, function() { return new Int8Array(size).fill(-1); });
        const reserved = Array.from({ length: size }, function() { return new Uint8Array(size); });

        const setMod = function(r, c, val) {
            if (r < 0 || c < 0 || r >= size || c >= size) return;
            grid[r][c] = val ? 1 : 0;
            reserved[r][c] = 1;
        };

        const placeFinder = function(top, left) {
            for (let dr = -1; dr <= 7; dr++) {
                for (let dc = -1; dc <= 7; dc++) {
                    const r = top + dr;
                    const c = left + dc;
                    if (r < 0 || c < 0 || r >= size || c >= size) continue;
                    const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
                    const border = dr === 0 || dr === 6 || dc === 0 || dc === 6;
                    const inner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
                    setMod(r, c, inOuter && (border || inner));
                }
            }
        };
        placeFinder(0, 0);
        placeFinder(0, size - 7);
        placeFinder(size - 7, 0);

        for (let i = 8; i < size - 8; i++) {
            setMod(6, i, (i & 1) === 0);
            setMod(i, 6, (i & 1) === 0);
        }

        const centers = VERSION_SPECS[version][2];
        for (let i = 0; i < centers.length; i++) {
            for (let j = 0; j < centers.length; j++) {
                const cr = centers[i];
                const cc = centers[j];
                // Skip only centers overlapping the three 7x7 finder patterns (never skip centers on row/col 6 timing strips).
                const overlapsFinder = (cr <= 8 && cc <= 8) || (cr <= 8 && cc >= size - 8) || (cr >= size - 8 && cc <= 8);
                if (overlapsFinder) continue;
                for (let dr = -2; dr <= 2; dr++) {
                    for (let dc = -2; dc <= 2; dc++) {
                        setMod(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
                    }
                }
            }
        }

        setMod(size - 8, 8, 1);

        // Reserve format info modules
        for (let i = 0; i < 9; i++) {
            if (i !== 6) {
                reserved[8][i] = 1;
                reserved[i][8] = 1;
            }
        }
        for (let i = 0; i < 8; i++) {
            reserved[8][size - 1 - i] = 1;
            if (i < 7) reserved[size - 1 - i][8] = 1;
        }

        if (version >= 7) {
            const verBits = bchEncode(version, 6, 0x1f25, 13);
            for (let i = 0; i < 18; i++) {
                const bit = (verBits >>> i) & 1;
                const a = Math.floor(i / 3);
                const b = size - 11 + (i % 3);
                setMod(a, b, bit);
                setMod(b, a, bit);
            }
        }

        return { size, grid, reserved };
    }

    const MASK_FNS = [
        function(r, c) { return ((r + c) & 1) === 0; },
        function(r) { return (r & 1) === 0; },
        function(_r, c) { return c % 3 === 0; },
        function(r, c) { return (r + c) % 3 === 0; },
        function(r, c) { return ((Math.floor(r / 2) + Math.floor(c / 3)) & 1) === 0; },
        function(r, c) { return ((r * c) & 1) + ((r * c) % 3) === 0; },
        function(r, c) { return ((((r * c) & 1) + ((r * c) % 3)) & 1) === 0; },
        function(r, c) { return ((((r + c) & 1) + ((r * c) % 3)) & 1) === 0; }
    ];

    function applyFormatInfo(grid, size, maskId) {
        const fmt = bchEncode((0b01 << 3) | maskId, 5, 0x537, 11) ^ 0x5412;
        for (let i = 0; i < 15; i++) {
            const bit = (fmt >>> i) & 1;
            if (i < 6) grid[i][8] = bit;
            else if (i < 8) grid[i + 1][8] = bit;
            else grid[size - 15 + i][8] = bit;

            if (i < 8) grid[8][size - 1 - i] = bit;
            else if (i === 8) grid[8][7] = bit;
            else grid[8][14 - i] = bit;
        }
    }

    function penaltyScore(grid, size) {
        let score = 0;
        for (let r = 0; r < size; r++) {
            let runRow = 1;
            let runCol = 1;
            for (let c = 1; c < size; c++) {
                runRow = grid[r][c] === grid[r][c - 1] ? runRow + 1 : (score += runRow >= 5 ? runRow - 2 : 0, 1);
                runCol = grid[c][r] === grid[c - 1][r] ? runCol + 1 : (score += runCol >= 5 ? runCol - 2 : 0, 1);
            }
            if (runRow >= 5) score += runRow - 2;
            if (runCol >= 5) score += runCol - 2;
        }
        for (let r = 0; r < size - 1; r++) {
            for (let c = 0; c < size - 1; c++) {
                const s = grid[r][c] + grid[r][c + 1] + grid[r + 1][c] + grid[r + 1][c + 1];
                if (s === 0 || s === 4) score += 3;
            }
        }
        let darkCount = 0;
        for (let r = 0; r < size; r++) {
            for (let c = 0; c < size; c++) {
                if (grid[r][c] === 1) darkCount++;
                if (c <= size - 11) {
                    const rowSlice = grid[r];
                    const b =
                        (rowSlice[c] << 10) | (rowSlice[c + 1] << 9) | (rowSlice[c + 2] << 8) | (rowSlice[c + 3] << 7) |
                        (rowSlice[c + 4] << 6) | (rowSlice[c + 5] << 5) | (rowSlice[c + 6] << 4) | (rowSlice[c + 7] << 3) |
                        (rowSlice[c + 8] << 2) | (rowSlice[c + 9] << 1) | rowSlice[c + 10];
                    if (b === 0b10111010000 || b === 0b00001011101) score += 40;
                }
                if (r <= size - 11) {
                    const b =
                        (grid[r][c] << 10) | (grid[r + 1][c] << 9) | (grid[r + 2][c] << 8) | (grid[r + 3][c] << 7) |
                        (grid[r + 4][c] << 6) | (grid[r + 5][c] << 5) | (grid[r + 6][c] << 4) | (grid[r + 7][c] << 3) |
                        (grid[r + 8][c] << 2) | (grid[r + 9][c] << 1) | grid[r + 10][c];
                    if (b === 0b10111010000 || b === 0b00001011101) score += 40;
                }
            }
        }
        const pct = Math.abs((darkCount * 100) / (size * size) - 50);
        score += Math.floor(pct / 5) * 10;
        return score;
    }

    function encodeQrMatrix(text) {
        const bytes = typeof TextEncoder !== 'undefined'
            ? new TextEncoder().encode(String(text || ''))
            : Array.from(unescape(encodeURIComponent(String(text || '')))).map(function(ch) { return ch.charCodeAt(0); });
        let version = 1;
        while (version < VERSION_SPECS.length) {
            const spec = VERSION_SPECS[version];
            let dataCap = 0;
            for (let g = 0; g < spec[1].length; g++) dataCap += spec[1][g][0] * spec[1][g][1];
            const headerBytes = version >= 10 ? 3 : 2;
            if (bytes.length + headerBytes <= dataCap) break;
            version++;
        }
        if (version >= VERSION_SPECS.length) {
            throw new Error('QR payload exceeds max supported size');
        }

        const outBits = encodeByteData(bytes, version);
        const base = buildBaseMatrix(version);
        const size = base.size;

        // Place data bits into unmasked grid once
        let bitIdx = 0;
        let up = true;
        for (let col = size - 1; col > 0; col -= 2) {
            if (col === 6) col--;
            for (let step = 0; step < size; step++) {
                const r = up ? (size - 1 - step) : step;
                for (let dx = 0; dx < 2; dx++) {
                    const c = col - dx;
                    if (!base.reserved[r][c]) {
                        base.grid[r][c] = bitIdx < outBits.length ? outBits[bitIdx++] : 0;
                    }
                }
            }
            up = !up;
        }

        let bestMask = 0;
        let bestScore = Infinity;
        let bestGrid = null;
        for (let m = 0; m < 8; m++) {
            const candidate = base.grid.map(function(row) { return new Int8Array(row); });
            const maskFn = MASK_FNS[m];
            for (let r = 0; r < size; r++) {
                for (let c = 0; c < size; c++) {
                    if (!base.reserved[r][c] && maskFn(r, c)) {
                        candidate[r][c] ^= 1;
                    }
                }
            }
            applyFormatInfo(candidate, size, m);
            const s = penaltyScore(candidate, size);
            if (s < bestScore) {
                bestScore = s;
                bestMask = m;
                bestGrid = candidate;
            }
        }
        return { version, mask: bestMask, size, grid: bestGrid };
    }

    function render(container, text, opts) {
        if (!container) return null;
        const margin = (opts && typeof opts.margin === 'number') ? opts.margin : 4;
        const sizePx = (opts && typeof opts.size === 'number') ? opts.size : 176;
        const mat = encodeQrMatrix(text);
        const total = mat.size + margin * 2;
        const scale = Math.max(3, Math.floor((sizePx * 2) / total));
        const pxSize = total * scale;

        const canvas = document.createElement('canvas');
        canvas.width = pxSize;
        canvas.height = pxSize;
        canvas.setAttribute('role', 'img');
        canvas.setAttribute('aria-label', 'QR Code');
        canvas.style.width = sizePx + 'px';
        canvas.style.height = sizePx + 'px';
        canvas.style.display = 'block';
        canvas.style.imageRendering = 'pixelated';

        const ctx2d = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
        if (ctx2d) {
            ctx2d.fillStyle = '#ffffff';
            ctx2d.fillRect(0, 0, pxSize, pxSize);
            ctx2d.fillStyle = '#111827';
            for (let r = 0; r < mat.size; r++) {
                const row = mat.grid[r];
                for (let c = 0; c < mat.size; c++) {
                    if (row[c] === 1) {
                        ctx2d.fillRect((c + margin) * scale, (r + margin) * scale, scale, scale);
                    }
                }
            }
        }
        container.innerHTML = '';
        container.appendChild(canvas);
        return canvas;
    }

    window.WalnutQrCode = {
        encodeMatrix: encodeQrMatrix,
        render: render
    };
})();

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  type ZipSource,
  createBufferZipSource,
  createFileZipSource,
  listZipEntries,
  readZipEntry,
} from './cardamomZip.ts';
import { getRuntimeConfig } from './runtimeConfig.ts';

const SO_NAME = 'libcardamom.so';
const SYM_PREFIX = 'Java_com_myxlultimate_core_spice_Cardamom_';
const APK_SIG_MAGIC = Buffer.from('APK Sig Block 42', 'ascii');
const V2_ID = 0x7109871a;
const V3_ID = 0xf05368c0;
const V31_ID = 0x1b93ad61;

const MAX_APK_ENTRY_BYTES = 220 * 1024 * 1024;
const MAX_SO_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_CERT_ENTRY_BYTES = 2 * 1024 * 1024;

export interface CardamomKeyResult {
  getter: string;
  value: string | null;
  env_var: string | null;
  env_configured: boolean;
  env_match: boolean | null;
}

export interface CardamomMeta {
  source_file: string;
  abi_requested: string;
  source_apk: string;
  so_path: string;
  so_sha256: string;
  so_size: number;
  cert_source: string;
  cert_subject: string;
  cert_sha256: string;
  iv_variant: string;
  getters_found: number;
  decrypted: number;
  env_matched: number;
  env_compared: number;
  extracted_at: string;
}

export interface CardamomExtractionOutput {
  meta: CardamomMeta;
  keys: CardamomKeyResult[];
}

// ---------------------------------------------------------------------------
// ASN.1 DER / PKCS#7 Certificate Extraction + APK Signing Block v2/v3
// ---------------------------------------------------------------------------

interface DerElement {
  tag: number;
  headerLength: number;
  contentStart: number;
  contentEnd: number;
  totalEnd: number;
}

function readDerElement(buf: Buffer, offset: number, limit = buf.length): DerElement | null {
  if (offset < 0 || offset + 2 > limit) return null;
  const tag = buf[offset];
  // Only single-byte tags are needed for PKCS#7 SignedData structures
  if ((tag & 0x1f) === 0x1f) return null;
  const lenByte = buf[offset + 1];
  let len = 0;
  let hdrLen = 2;

  if ((lenByte & 0x80) === 0) {
    len = lenByte;
  } else {
    const numOctets = lenByte & 0x7f;
    if (numOctets === 0 || numOctets > 4 || offset + 2 + numOctets > limit) return null;
    hdrLen = 2 + numOctets;
    for (let i = 0; i < numOctets; i++) {
      len = len * 256 + buf[offset + 2 + i];
    }
  }

  const contentStart = offset + hdrLen;
  const contentEnd = contentStart + len;
  if (contentEnd > limit) return null;

  return {
    tag,
    headerLength: hdrLen,
    contentStart,
    contentEnd,
    totalEnd: contentEnd,
  };
}

function tryParseX509(der: Buffer): { der: Buffer; subject: string } | null {
  try {
    const cert = new crypto.X509Certificate(der);
    const subject = cert.subject.replace(/\r?\n/g, ', ').trim() || '(tanpa subjek)';
    return { der: Buffer.from(cert.raw), subject };
  } catch {
    return null;
  }
}

function extractCertFromPkcs7Der(pkcs7Der: Buffer): { der: Buffer; subject: string } | null {
  // ContentInfo ::= SEQUENCE { contentType OID, content [0] EXPLICIT SignedData }
  const contentInfo = readDerElement(pkcs7Der, 0);
  if (!contentInfo || contentInfo.tag !== 0x30) return null;

  let pos = contentInfo.contentStart;
  const oidEl = readDerElement(pkcs7Der, pos, contentInfo.contentEnd);
  if (!oidEl) return null;
  pos = oidEl.totalEnd;

  const ctx0 = readDerElement(pkcs7Der, pos, contentInfo.contentEnd);
  if (!ctx0 || ctx0.tag !== 0xa0) return null;

  // SignedData ::= SEQUENCE { version, digestAlgorithms, encapContentInfo, certificates [0] OPTIONAL, ... }
  const signedData = readDerElement(pkcs7Der, ctx0.contentStart, ctx0.contentEnd);
  if (!signedData || signedData.tag !== 0x30) return null;

  let sdPos = signedData.contentStart;
  while (sdPos < signedData.contentEnd) {
    const el = readDerElement(pkcs7Der, sdPos, signedData.contentEnd);
    if (!el) break;
    if (el.tag === 0xa0) {
      // [0] IMPLICIT CertificateSet
      let cPos = el.contentStart;
      while (cPos < el.contentEnd) {
        const certEl = readDerElement(pkcs7Der, cPos, el.contentEnd);
        if (!certEl) break;
        if (certEl.tag === 0x30) {
          const parsed = tryParseX509(pkcs7Der.subarray(cPos, certEl.totalEnd));
          if (parsed) return parsed;
        }
        cPos = certEl.totalEnd;
      }
    }
    sdPos = el.totalEnd;
  }

  return null;
}

async function certFromV1(
  apkSource: ZipSource
): Promise<{ der: Buffer; subject: string; source: string } | null> {
  const entries = await listZipEntries(apkSource);
  for (const entry of entries) {
    if (/^META-INF\/.*\.(RSA|DSA|EC)$/i.test(entry.filename)) {
      try {
        const raw = await readZipEntry(apkSource, entry, MAX_CERT_ENTRY_BYTES);
        const parsed = extractCertFromPkcs7Der(raw);
        if (parsed) {
          return { ...parsed, source: entry.filename };
        }
      } catch {
        continue;
      }
    }
  }
  return null;
}

async function certFromSigningBlock(
  apkSource: ZipSource
): Promise<{ der: Buffer; subject: string; source: string } | null> {
  // APK Signing Block is positioned immediately before the ZIP Central Directory.
  // Search within the last 8 MB window first (covers almost all APKs without full read).
  const windowLen = Math.min(apkSource.size, 8 * 1024 * 1024);
  const windowStart = apkSource.size - windowLen;
  const tail = await apkSource.readSlice(windowStart, windowLen);

  const magicIdx = tail.lastIndexOf(APK_SIG_MAGIC);
  if (magicIdx < 0 || magicIdx + 16 < 24) return null;

  const endInWindow = magicIdx + APK_SIG_MAGIC.length;
  const size2 = Number(tail.readBigUInt64LE(endInWindow - 24));
  if (!Number.isFinite(size2) || size2 < 32 || size2 > 32 * 1024 * 1024) return null;

  const blockEndGlobal = windowStart + endInWindow;
  const blockStartGlobal = blockEndGlobal - 8 - size2;
  if (blockStartGlobal < 0) return null;

  const block = await apkSource.readSlice(blockStartGlobal, blockEndGlobal - blockStartGlobal);
  if (block.length < 32) return null;
  if (Number(block.readBigUInt64LE(0)) !== size2) return null;

  let p = 8;
  const limit = block.length - 24;
  while (p + 12 <= limit) {
    const pairLen = Number(block.readBigUInt64LE(p));
    if (!Number.isFinite(pairLen) || pairLen < 4 || p + 8 + pairLen > limit) break;
    const pid = block.readUInt32LE(p + 8);
    const val = block.subarray(p + 12, p + 8 + pairLen);

    if (pid === V2_ID || pid === V3_ID || pid === V31_ID) {
      try {
        if (val.length >= 16) {
          const sdLen = val.readUInt32LE(4);
          const sd = val.subarray(8, 8 + sdLen);
          let q = 4;
          const digestsLen = sd.readUInt32LE(q);
          q += 4 + digestsLen;
          const certsLen = sd.readUInt32LE(q);
          const certs = sd.subarray(q + 4, q + 4 + certsLen);
          const cLen = certs.readUInt32LE(0);
          const certDer = certs.subarray(4, 4 + cLen);
          const parsed = tryParseX509(certDer);
          if (parsed) {
            return { ...parsed, source: `signing block v2/v3 (0x${pid.toString(16)})` };
          }
        }
      } catch {
        // continue scanning other pairs
      }
    }

    p += 8 + pairLen;
  }

  return null;
}

// ---------------------------------------------------------------------------
// ELF64 Parser + Native AArch64 Literal Decoder
// ---------------------------------------------------------------------------

interface ElfSection {
  name: string;
  type: number;
  flags: number;
  addr: number;
  off: number;
  size: number;
}

interface ElfSymbol {
  name: string;
  value: number;
  size: number;
}

function readCString(buf: Buffer, offset: number): string {
  if (offset < 0 || offset >= buf.length) return '';
  const end = buf.indexOf(0, offset);
  const sliceEnd = end < 0 ? Math.min(buf.length, offset + 512) : end;
  return buf.subarray(offset, sliceEnd).toString('utf8');
}

function parseElf64Sections(data: Buffer): Record<string, ElfSection> {
  if (
    data.length < 64 ||
    data[0] !== 0x7f ||
    data[1] !== 0x45 ||
    data[2] !== 0x4c ||
    data[3] !== 0x46
  ) {
    throw new Error('Berkas .so bukan ELF yang valid.');
  }
  if (data[4] !== 2) {
    throw new Error('Arsitektur ELF bukan 64-bit (ELF64). Pilih ABI arm64-v8a.');
  }
  if (data[5] !== 1) {
    throw new Error('Endianness ELF bukan little-endian.');
  }
  const eMachine = data.readUInt16LE(0x12);
  if (eMachine !== 183) {
    throw new Error(`Arsitektur mesin ELF (${eMachine}) bukan AArch64 (arm64-v8a).`);
  }

  const eShoff = Number(data.readBigUInt64LE(0x28));
  const eShentsize = data.readUInt16LE(0x3a);
  const eShnum = data.readUInt16LE(0x3c);
  const eShstrndx = data.readUInt16LE(0x3e);

  if (eShoff <= 0 || eShnum === 0 || eShoff + eShnum * eShentsize > data.length) {
    throw new Error('Header section ELF64 tidak valid.');
  }

  const raw: Array<Omit<ElfSection, 'name'> & { nameOff: number }> = [];
  for (let i = 0; i < eShnum; i++) {
    const o = eShoff + i * eShentsize;
    raw.push({
      nameOff: data.readUInt32LE(o),
      type: data.readUInt32LE(o + 4),
      flags: Number(data.readBigUInt64LE(o + 8)),
      addr: Number(data.readBigUInt64LE(o + 16)),
      off: Number(data.readBigUInt64LE(o + 24)),
      size: Number(data.readBigUInt64LE(o + 32)),
    });
  }

  const strtab = raw[eShstrndx];
  if (!strtab) {
    throw new Error('Section .shstrtab ELF64 tidak ditemukan.');
  }

  const out: Record<string, ElfSection> = {};
  for (const s of raw) {
    const name = readCString(data, strtab.off + s.nameOff);
    out[name] = {
      name,
      type: s.type,
      flags: s.flags,
      addr: s.addr,
      off: s.off,
      size: s.size,
    };
  }
  return out;
}

function readDynJavaSymbols(
  data: Buffer,
  secs: Record<string, ElfSection>,
  prefix: string
): ElfSymbol[] {
  const dynsym = secs['.dynsym'];
  const dynstr = secs['.dynstr'];
  if (!dynsym || !dynstr) return [];

  const syms: ElfSymbol[] = [];
  const count = Math.floor(dynsym.size / 24);
  for (let i = 0; i < count; i++) {
    const o = dynsym.off + i * 24;
    if (o + 24 > data.length) break;
    const stName = data.readUInt32LE(o);
    const stValue = Number(data.readBigUInt64LE(o + 8));
    const stSize = Number(data.readBigUInt64LE(o + 16));
    const nm = readCString(data, dynstr.off + stName);
    if (nm.startsWith(prefix) && stValue > 0) {
      syms.push({ name: nm, value: stValue, size: stSize });
    }
  }
  syms.sort((a, b) => a.value - b.value);
  return syms;
}

function signExtend(val: number, bits: number): number {
  const shift = 32 - bits;
  return (val << shift) >> shift;
}

// Decode 32-bit AArch64 logical bitmask immediate used by ORR W0, WZR, #imm (alias MOV W0, #imm)
function decodeBitmaskImm32(imms: number, immr: number): number | null {
  const inverted = (~imms) & 0x3f;
  let len = -1;
  for (let bit = 5; bit >= 1; bit--) {
    if ((inverted & (1 << bit)) !== 0) {
      len = bit;
      break;
    }
  }
  if (len < 1) return null;
  const esize = 1 << len;
  const levels = esize - 1;
  const s = imms & levels;
  const r = immr & levels;
  if (s === levels) return null;

  const welem = (1n << BigInt(s + 1)) - 1n;
  const mask = (1n << BigInt(esize)) - 1n;
  const shift = BigInt(r);
  const rotated = ((welem >> shift) | (welem << (BigInt(esize) - shift))) & mask;

  let result = 0n;
  for (let pos = 0; pos < 32; pos += esize) {
    result |= rotated << BigInt(pos);
  }
  return Number(result & 0xffffffffn);
}

function decodeArm64GetterLiterals(
  data: Buffer,
  secs: Record<string, ElfSection>,
  syms: ElfSymbol[]
): Map<string, { va: number; literal: string }> {
  const text = secs['.text'];
  const rodata = secs['.rodata'];
  if (!text || !rodata) {
    throw new Error('Section .text atau .rodata tidak ditemukan di libcardamom.so.');
  }

  const roLo = rodata.addr;
  const roHi = rodata.addr + rodata.size;
  const allSecs = Object.values(secs);

  const readUtf8Cstr = (va: number): string | null => {
    if (!Number.isFinite(va) || va < roLo || va >= roHi) return null;
    const o = rodata.off + (va - rodata.addr);
    if (o < 0 || o >= data.length) return null;
    const end = data.indexOf(0, o);
    if (end < 0 || end - o > 8192) return null;
    try {
      const dec = new TextDecoder('utf-8', { fatal: true });
      const str = dec.decode(data.subarray(o, end));
      return str.length > 0 ? str : null;
    } catch {
      return null;
    }
  };

  const readQword = (va: number): number | null => {
    if (!Number.isFinite(va)) return null;
    for (const s of allSecs) {
      if (va >= s.addr && va < s.addr + s.size) {
        const o = s.off + (va - s.addr);
        if (o >= 0 && o + 8 <= data.length) {
          return Number(data.readBigUInt64LE(o));
        }
      }
    }
    return null;
  };

  const result = new Map<string, { va: number; literal: string }>();

  for (let idx = 0; idx < syms.length; idx++) {
    const sym = syms[idx];
    const codeStart = text.off + (sym.value - text.addr);
    const fallbackSpan =
      idx + 1 < syms.length ? Math.min(256, Math.max(16, syms[idx + 1].value - sym.value)) : 192;
    const fnSize = sym.size > 0 ? sym.size : fallbackSpan;
    if (codeStart < 0 || codeStart + fnSize > data.length) continue;

    const insnCount = Math.floor(fnSize / 4);
    const insns: number[] = [];
    for (let j = 0; j < insnCount; j++) {
      insns.push(data.readUInt32LE(codeStart + j * 4));
    }

    // 1. Cari MOV w0, #imm diikuti BL (ukuran alokasi operator new)
    let alloc: number | null = null;
    for (let j = 0; j + 1 < insns.length; j++) {
      const cur = insns[j];
      const nxt = insns[j + 1];
      const isBl = ((nxt & 0xfc000000) >>> 0) === 0x94000000;
      if (!isBl) continue;

      if (((cur & 0xffe0001f) >>> 0) === 0x52800000) {
        // MOVZ W0, #imm16, LSL #(hw*16)
        const hw = (cur >>> 21) & 0x3;
        const imm16 = (cur >>> 5) & 0xffff;
        alloc = (imm16 << (hw * 16)) >>> 0;
      } else if (((cur & 0xffc003ff) >>> 0) === 0x320003e0) {
        // ORR W0, WZR, #bitmask
        const immr = (cur >>> 16) & 0x3f;
        const imms = (cur >>> 10) & 0x3f;
        const decoded = decodeBitmaskImm32(imms, immr);
        if (decoded !== null) {
          alloc = decoded;
        }
      }
    }

    // 2. Cari pola ADRP+ADD / ADR / ADRP+LDR menuju string literal .rodata
    const cands: Array<{ va: number; literal: string }> = [];
    let adrp: { reg: number; page: bigint } | null = null;

    for (let j = 0; j < insns.length; j++) {
      const insn = insns[j];
      const pc = BigInt(sym.value + j * 4);

      if (((insn & 0x9f000000) >>> 0) === 0x90000000) {
        // ADRP Xd, #page
        const immlo = (insn >>> 29) & 0x3;
        const immhi = (insn >>> 5) & 0x7ffff;
        const signed21 = signExtend((immhi << 2) | immlo, 21);
        const page = (pc & ~0xfffn) + (BigInt(signed21) << 12n);
        const rd = insn & 0x1f;
        adrp = { reg: rd, page };
      } else if (((insn & 0x9f000000) >>> 0) === 0x10000000) {
        // ADR Xd, #imm
        const immlo = (insn >>> 29) & 0x3;
        const immhi = (insn >>> 5) & 0x7ffff;
        const signed21 = signExtend((immhi << 2) | immlo, 21);
        const va = Number(pc + BigInt(signed21));
        const lit = readUtf8Cstr(va);
        if (lit) cands.push({ va, literal: lit });
      } else if (((insn & 0xff800000) >>> 0) === 0x91000000 && adrp) {
        // ADD Xd, Xn, #imm12{, lsl #12}
        const sh = (insn >>> 22) & 0x1;
        const imm12 = (insn >>> 10) & 0xfff;
        const rn = (insn >>> 5) & 0x1f;
        const rd = insn & 0x1f;
        if (rn === adrp.reg || rd === adrp.reg) {
          const offset = sh ? imm12 << 12 : imm12;
          const va = Number(adrp.page) + offset;
          const lit = readUtf8Cstr(va);
          if (lit) cands.push({ va, literal: lit });
        }
      } else if (((insn & 0xffc00000) >>> 0) === 0xf9400000 && adrp) {
        // LDR Xt, [Xn{, #pimm*8}]
        const imm12 = (insn >>> 10) & 0xfff;
        const rn = (insn >>> 5) & 0x1f;
        if (rn === adrp.reg) {
          const slotVa = Number(adrp.page) + imm12 * 8;
          const tgt = readQword(slotVa);
          if (tgt !== null) {
            const lit = readUtf8Cstr(tgt);
            if (lit) cands.push({ va: tgt, literal: lit });
          }
        }
      } else if (((insn & 0xff000000) >>> 0) === 0x58000000) {
        // LDR Xt, #label (PC-relative 64-bit literal load)
        const imm19 = signExtend((insn >>> 5) & 0x7ffff, 19);
        const slotVa = Number(pc) + imm19 * 4;
        const tgt = readQword(slotVa);
        if (tgt !== null) {
          const lit = readUtf8Cstr(tgt);
          if (lit) cands.push({ va: tgt, literal: lit });
        }
      }
    }

    const uniq: Array<{ va: number; literal: string }> = [];
    for (const c of cands) {
      if (!uniq.some((u) => u.literal === c.literal)) {
        uniq.push(c);
      }
    }
    if (uniq.length === 0) continue;

    const fit = alloc
      ? uniq.filter((c) => {
          const byteLen = Buffer.byteLength(c.literal, 'utf8') + 1;
          return byteLen >= alloc - 24 && byteLen <= alloc + 1;
        })
      : [];

    const picked = (fit.length > 0 ? fit : uniq)[0];
    result.set(sym.name.slice(SYM_PREFIX.length), picked);
  }

  return result;
}

// ---------------------------------------------------------------------------
// AES-256-CBC Decryption (mirrors your-cardamom)
// ---------------------------------------------------------------------------

function sha256Hex(str: string): string {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function decodeBase64Flexible(raw: string): Buffer | null {
  const s = raw.trim();
  if (!s) return null;
  const normalizedUrl = s.replace(/-/g, '+').replace(/_/g, '/');
  const pad = '='.repeat((4 - (normalizedUrl.length % 4)) % 4);
  const candidate = normalizedUrl + pad;
  if (!/^[A-Za-z0-9+/=]+$/.test(candidate)) return null;
  try {
    return Buffer.from(candidate, 'base64');
  } catch {
    return null;
  }
}

function decryptLiteral(literal: string, ivStr: string, encKey: string): string | null {
  const key = Buffer.from(sha256Hex(encKey).slice(0, 32), 'utf8');
  const iv = Buffer.from(sha256Hex(ivStr).slice(0, 16), 'utf8');
  const ct = decodeBase64Flexible(literal);
  if (!ct || ct.length === 0 || ct.length % 16 !== 0) return null;

  try {
    const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
    const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const text = decoder.decode(pt);
    if (!text) return null;
    // Reject obvious binary garbage with control bytes
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
        return null;
      }
    }
    return text;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Safe Server-Side Env Matching (never leaks raw process.env secrets!)
// ---------------------------------------------------------------------------

const TRACKED_ENV_VARS = [
  'API_KEY',
  'ENCRYPTED_FIELD_KEY',
  'XDATA_KEY',
  'AES_KEY_ASCII',
  'AX_FP_KEY',
  'AX_API_SIG_KEY',
  'X_API_BASE_SECRET',
  'CIRCLE_MSISDN_KEY',
  'BASIC_AUTH',
  'BASE_API_URL',
  'BASE_CIAM_URL',
  'UA',
] as const;

function sha256Digest(val: string): Buffer {
  return crypto.createHash('sha256').update(val, 'utf8').digest();
}

function safeEqualString(a: string, b: string): boolean {
  return crypto.timingSafeEqual(sha256Digest(a), sha256Digest(b));
}

function normalizeCandidateForEnv(envKey: string, val: string): string {
  const t = val.trim();
  if (envKey === 'BASE_API_URL' || envKey === 'BASE_CIAM_URL') {
    return t.replace(/\/+$/, '');
  }
  if (envKey === 'BASIC_AUTH') {
    return t.replace(/^Basic\s+/i, '');
  }
  return t;
}

export function guessEnvVarByGetter(getter: string): string | null {
  const norm = getter.replace(/[^a-z0-9]/gi, '').toLowerCase();
  if (norm.includes('ciam') && norm.includes('url')) return 'BASE_CIAM_URL';
  if ((norm.includes('baseapi') || norm.includes('apiurl')) && norm.includes('url')) return 'BASE_API_URL';
  if (norm.includes('basicauth')) return 'BASIC_AUTH';
  if (norm.includes('axfp') || (norm.includes('fingerprint') && norm.includes('key'))) return 'AX_FP_KEY';
  if (norm.includes('axapisig') || norm.includes('ciamsig')) return 'AX_API_SIG_KEY';
  if (norm.includes('encryptedfield') || norm.includes('fieldkey')) return 'ENCRYPTED_FIELD_KEY';
  if (norm.includes('xapibasesecret') || norm.includes('apisecret') || norm.includes('basesecret')) {
    return 'X_API_BASE_SECRET';
  }
  if (norm.includes('xdatakey') || norm.includes('aeskey')) return 'XDATA_KEY';
  if (norm.includes('circlemsisdn') || norm.includes('msisdnkey')) return 'CIRCLE_MSISDN_KEY';
  if (norm === 'getapikey' || norm === 'apikey' || norm === 'getxapikey') return 'API_KEY';
  if (norm.includes('useragent') || norm === 'getua' || norm === 'ua') return 'UA';
  return null;
}

export function evaluateEnvMatches(
  pairs: Array<{ getter: string; value: string | null }>
): { keys: CardamomKeyResult[]; envMatched: number; envCompared: number } {
  const activeEnvs = TRACKED_ENV_VARS.map((name) => ({
    name,
    raw: (getRuntimeConfig(name) || '').trim(),
  })).filter((e) => e.raw.length > 0);

  let envMatched = 0;
  let envCompared = 0;

  const keys: CardamomKeyResult[] = pairs.map(({ getter, value }) => {
    if (!value) {
      const guessed = guessEnvVarByGetter(getter);
      const configured = Boolean(guessed && activeEnvs.some((e) => e.name === guessed));
      return {
        getter,
        value: null,
        env_var: guessed,
        env_configured: configured,
        env_match: configured ? false : null,
      };
    }

    // 1. Check exact match against any active me-web runtime key (timing-safe)
    for (const envEntry of activeEnvs) {
      const normEnv = normalizeCandidateForEnv(envEntry.name, envEntry.raw);
      const normVal = normalizeCandidateForEnv(envEntry.name, value);
      if (normEnv && normVal && safeEqualString(normEnv, normVal)) {
        envMatched += 1;
        envCompared += 1;
        return {
          getter,
          value,
          env_var: envEntry.name === 'AES_KEY_ASCII' ? 'XDATA_KEY' : envEntry.name,
          env_configured: true,
          env_match: true,
        };
      }
    }

    // 2. Fallback to heuristic getter -> env variable mapping
    const guessed = guessEnvVarByGetter(getter);
    if (guessed) {
      const envVal = (getRuntimeConfig(guessed) || '').trim();
      if (envVal.length > 0) {
        envCompared += 1;
        return {
          getter,
          value,
          env_var: guessed,
          env_configured: true,
          env_match: false,
        };
      }
      return {
        getter,
        value,
        env_var: guessed,
        env_configured: false,
        env_match: null,
      };
    }

    return {
      getter,
      value,
      env_var: null,
      env_configured: false,
      env_match: null,
    };
  });

  return { keys, envMatched, envCompared };
}

// ---------------------------------------------------------------------------
// Main Extraction Pipeline (from uploaded .xapk / .apk / .apks / .apkmirror)
// ---------------------------------------------------------------------------

interface ApkHandle {
  name: string;
  source: ZipSource;
}

export async function extractCardamomFromFile(
  filePath: string,
  originalFileName: string,
  abiPref = 'arm64-v8a'
): Promise<CardamomExtractionOutput> {
  const safeAbi = abiPref.replace(/[^a-zA-Z0-9._-]/g, '') || 'arm64-v8a';
  const fh = await fs.open(filePath, 'r');

  try {
    const stat = await fh.stat();
    const outerSource = createFileZipSource(fh, stat.size);
    const outerEntries = await listZipEntries(outerSource);

    const innerApkEntries = outerEntries.filter((e) => e.filename.toLowerCase().endsWith('.apk'));
    const apkHandles: ApkHandle[] = [];

    if (innerApkEntries.length === 0) {
      // Standalone .apk archive
      apkHandles.push({
        name: path.basename(originalFileName) || 'app.apk',
        source: outerSource,
      });
    } else {
      for (const apkEntry of innerApkEntries) {
        if (apkEntry.compressionMethod === 0) {
          // STORE-compressed inner APK: read local header once and wrap slice without copying whole APK into RAM
          const hdr = await outerSource.readSlice(apkEntry.localHeaderOffset, 30);
          if (hdr.length >= 30 && hdr.readUInt32LE(0) === 0x04034b50) {
            const nameLen = hdr.readUInt16LE(26);
            const extraLen = hdr.readUInt16LE(28);
            const start = apkEntry.localHeaderOffset + 30 + nameLen + extraLen;
            const len = apkEntry.compressedSize;
            apkHandles.push({
              name: apkEntry.filename,
              source: {
                size: len,
                readSlice: (off, sliceLen) =>
                  outerSource.readSlice(start + Math.max(0, off), Math.min(sliceLen, Math.max(0, len - off))),
              },
            });
            continue;
          }
        }
        // Fallback: deflate-compressed inner APK
        const buf = await readZipEntry(outerSource, apkEntry, MAX_APK_ENTRY_BYTES);
        apkHandles.push({
          name: apkEntry.filename,
          source: createBufferZipSource(buf),
        });
      }
    }

    // 1. Ekstrak sertifikat penandatangan dari APK mana pun
    let cert: { der: Buffer; subject: string; source: string } | null = null;
    for (const apk of apkHandles) {
      const v1 = await certFromV1(apk.source);
      if (v1) {
        cert = { ...v1, source: `${apk.name} :: ${v1.source}` };
        break;
      }
      const blk = await certFromSigningBlock(apk.source);
      if (blk) {
        cert = { ...blk, source: `${apk.name} :: ${blk.source}` };
        break;
      }
    }

    if (!cert) {
      throw new Error('Tidak menemukan sertifikat penandatangan (v1 PKCS#7 atau Signing Block v2/v3) di APK mana pun.');
    }

    const encKey = cert.der.toString('base64').replace(/\n/g, '');
    const certSha256 = crypto.createHash('sha256').update(cert.der).digest('hex');

    // 2. Temukan libcardamom.so (prioritaskan ABI pilihan)
    const foundLibs: Array<{ apkName: string; soPath: string; source: ZipSource; entry: Awaited<ReturnType<typeof listZipEntries>>[number] }> = [];
    for (const apk of apkHandles) {
      try {
        const entries = await listZipEntries(apk.source);
        for (const e of entries) {
          if (e.filename.endsWith(`/${SO_NAME}`) || e.filename === SO_NAME) {
            foundLibs.push({ apkName: apk.name, soPath: e.filename, source: apk.source, entry: e });
          }
        }
      } catch {
        continue;
      }
    }

    if (foundLibs.length === 0) {
      throw new Error(`${SO_NAME} tidak ditemukan di dalam arsip APK.`);
    }

    foundLibs.sort((a, b) => {
      const aMatch = a.soPath.includes(`/${safeAbi}/`) ? 0 : 1;
      const bMatch = b.soPath.includes(`/${safeAbi}/`) ? 0 : 1;
      if (aMatch !== bMatch) return aMatch - bMatch;
      // Prefer arm64-v8a as second fallback if user selected something missing
      const a64 = a.soPath.includes('/arm64-v8a/') ? 0 : 1;
      const b64 = b.soPath.includes('/arm64-v8a/') ? 0 : 1;
      return a64 - b64;
    });

    const chosen = foundLibs[0];
    const soBytes = await readZipEntry(chosen.source, chosen.entry, MAX_SO_ENTRY_BYTES);
    const soSha256 = crypto.createHash('sha256').update(soBytes).digest('hex');

    // 3. Parse ELF64 + dekode literal AArch64 pada simbol Cardamom
    const secs = parseElf64Sections(soBytes);
    const syms = readDynJavaSymbols(soBytes, secs, SYM_PREFIX);
    if (syms.length === 0) {
      throw new Error(`Tidak ditemukan simbol JNI ${SYM_PREFIX}* di dalam ${chosen.soPath}.`);
    }

    const literals = decodeArm64GetterLiterals(soBytes, secs, syms);
    if (literals.size === 0) {
      throw new Error('Tidak ditemukan literal string pada fungsi getter Cardamom.');
    }

    // 4. Dekripsi AES-256-CBC menggunakan 3 varian IV dan pilih hasil terbanyak
    const variants: Array<{ label: string; ivStr: string }> = [
      { label: 'encode(key).take(10)', ivStr: encKey.slice(0, 10) },
      { label: 'encode(key) penuh', ivStr: encKey },
      { label: 'encode(key)[-10:]', ivStr: encKey.slice(-10) },
    ];

    let best: {
      label: string;
      good: number;
      pairs: Array<{ getter: string; value: string | null }>;
    } | null = null;

    const sortedEntries = [...literals.entries()].sort((a, b) => a[0].localeCompare(b[0]));

    for (const variant of variants) {
      const pairs = sortedEntries.map(([getter, info]) => ({
        getter,
        value: decryptLiteral(info.literal, variant.ivStr, encKey),
      }));
      const good = pairs.reduce((acc, p) => acc + (p.value ? 1 : 0), 0);
      if (!best || good > best.good) {
        best = { label: variant.label, good, pairs };
      }
    }

    const winner = best!;
    const { keys, envMatched, envCompared } = evaluateEnvMatches(winner.pairs);

    const meta: CardamomMeta = {
      source_file: originalFileName,
      abi_requested: safeAbi,
      source_apk: chosen.apkName,
      so_path: chosen.soPath,
      so_sha256: soSha256,
      so_size: soBytes.length,
      cert_source: cert.source,
      cert_subject: cert.subject,
      cert_sha256: certSha256,
      iv_variant: winner.label,
      getters_found: literals.size,
      decrypted: winner.good,
      env_matched: envMatched,
      env_compared: envCompared,
      extracted_at: new Date().toISOString(),
    };

    return { meta, keys };
  } finally {
    await fh.close();
  }
}

// ---------------------------------------------------------------------------
// Export Formatters (JSON / TXT / .ENV)
// ---------------------------------------------------------------------------

export function formatCardamomJson(meta: CardamomMeta, keys: CardamomKeyResult[]): string {
  return JSON.stringify(
    {
      meta: {
        source_xapk: meta.source_file,
        source_apk: meta.source_apk,
        so_path: meta.so_path,
        so_sha256: meta.so_sha256,
        so_size: meta.so_size,
        cert_source: meta.cert_source,
        cert_subject: meta.cert_subject,
        cert_sha256: meta.cert_sha256,
        iv_variant: meta.iv_variant,
        getters_found: meta.getters_found,
        decrypted: meta.decrypted,
        extracted_at: meta.extracted_at,
      },
      keys: keys.map((k) => ({
        getter: k.getter,
        value: k.value,
      })),
    },
    null,
    2
  );
}

export function formatCardamomTxt(meta: CardamomMeta, keys: CardamomKeyResult[]): string {
  const lines = [
    `# sumber : ${meta.source_file}`,
    `# .so    : ${meta.so_path} (sha256 ${meta.so_sha256})`,
    `# cert   : ${meta.cert_subject} (sha256 ${meta.cert_sha256})`,
    `# iv     : ${meta.iv_variant}`,
    '',
  ];
  for (const k of keys) {
    lines.push(k.getter);
    lines.push(`    ${k.value ?? '(gagal)'}`);
    lines.push('');
  }
  return lines.join('\n');
}

export function formatCardamomEnv(meta: CardamomMeta, keys: CardamomKeyResult[]): string {
  const lines = [`# sha256 ${meta.so_path}: ${meta.so_sha256}`];
  for (const k of keys) {
    const varName = k.getter.replace(/[^A-Za-z0-9]/g, '_').toUpperCase();
    const safeVal = (k.value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    lines.push(`${varName}="${safeVal}"`);
  }
  return `${lines.join('\n')}\n`;
}

export function parseCardamomConfigImport(
  rawText: string,
  fileName = 'env.json'
): CardamomExtractionOutput {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error('Konten JSON atau .env tidak boleh kosong.');
  }

  const pairs: Array<{ getter: string; value: string | null }> = [];
  let metaMeta: Record<string, unknown> | null = null;

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error('Format JSON tidak valid. Periksa tanda kutip dan koma.');
    }

    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      if (obj.meta && typeof obj.meta === 'object') {
        metaMeta = obj.meta as Record<string, unknown>;
      }
      if (Array.isArray(obj.keys)) {
        // Format cardamom-keys.json: { meta?, keys: [{ getter, value }] }
        for (const item of obj.keys) {
          if (item && typeof item === 'object') {
            const rec = item as Record<string, unknown>;
            const getter = typeof rec.getter === 'string' ? rec.getter.trim() : '';
            const val = rec.value == null ? null : String(rec.value);
            if (getter) pairs.push({ getter, value: val });
          }
        }
      } else {
        // Format env.json datar: { API_KEY: "...", ... } atau { env: { ... } }
        const sourceObj =
          obj.env && typeof obj.env === 'object' && !Array.isArray(obj.env)
            ? (obj.env as Record<string, unknown>)
            : obj;
        for (const [k, v] of Object.entries(sourceObj)) {
          if (v === null || v === undefined) continue;
          if (typeof v === 'object') continue;
          pairs.push({ getter: k.trim(), value: String(v) });
        }
      }
    } else if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          const getter = typeof rec.getter === 'string' ? rec.getter.trim() : '';
          const val = rec.value == null ? null : String(rec.value);
          if (getter) pairs.push({ getter, value: val });
        }
      }
    }
  } else {
    // Format .env baris per baris: KEY="value" atau KEY=value
    for (const rawLine of trimmed.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const cleanedLine = line.startsWith('export ') ? line.slice(7).trim() : line;
      const eq = cleanedLine.indexOf('=');
      if (eq <= 0) continue;
      const key = cleanedLine.slice(0, eq).trim();
      let val = cleanedLine.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
      ) {
        val = val.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      }
      if (key) {
        pairs.push({ getter: key, value: val });
      }
    }
  }

  if (pairs.length === 0) {
    throw new Error(
      'Tidak ditemukan pasangan kunci di dalam berkas. Gunakan format env.json, cardamom-keys.json, atau .env.'
    );
  }

  // Canonicalize direct env var names (e.g., API_KEY, XDATA_KEY) so evaluateEnvMatches maps them cleanly
  const { keys } = evaluateEnvMatches(pairs);
  const normalizedKeys: CardamomKeyResult[] = keys.map((k) => {
    if (k.env_var) return k;
    const upper = k.getter.toUpperCase();
    if (
      (TRACKED_ENV_VARS as readonly string[]).includes(upper)
    ) {
      const mapped = upper === 'AES_KEY_ASCII' ? 'XDATA_KEY' : upper;
      const cur = (getRuntimeConfig(mapped) || '').trim();
      const matched = cur.length > 0 && k.value ? safeEqualString(normalizeCandidateForEnv(mapped, cur), normalizeCandidateForEnv(mapped, k.value)) : null;
      return {
        ...k,
        env_var: mapped,
        env_configured: cur.length > 0,
        env_match: matched,
      };
    }
    return k;
  });

  const nonNullCount = normalizedKeys.filter((k) => Boolean(k.value)).length;
  const finalMatched = normalizedKeys.filter((k) => k.env_match === true).length;
  const finalCompared = normalizedKeys.filter((k) => k.env_match !== null).length;
  const contentSha = crypto.createHash('sha256').update(trimmed, 'utf8').digest('hex');

  const meta: CardamomMeta = {
    source_file: path.basename(fileName) || 'env.json',
    abi_requested: 'import',
    source_apk: String(metaMeta?.source_apk || 'manual-import'),
    so_path: String(metaMeta?.so_path || 'env.json / manual'),
    so_sha256: String(metaMeta?.so_sha256 || contentSha),
    so_size: Buffer.byteLength(trimmed, 'utf8'),
    cert_source: String(metaMeta?.cert_source || 'manual-import'),
    cert_subject: String(metaMeta?.cert_subject || 'Impor Konfigurasi JSON / .ENV'),
    cert_sha256: String(metaMeta?.cert_sha256 || contentSha),
    iv_variant: String(metaMeta?.iv_variant || 'manual-import'),
    getters_found: normalizedKeys.length,
    decrypted: nonNullCount,
    env_matched: finalMatched,
    env_compared: finalCompared,
    extracted_at: new Date().toISOString(),
  };

  return { meta, keys: normalizedKeys };
}


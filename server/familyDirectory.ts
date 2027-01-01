import fs from 'node:fs';
import path from 'node:path';
import type { FamilyCodeEntry } from './types.ts';

let cachedDirectory: FamilyCodeEntry[] | null = null;

function parseCsvLine(line: string): [string, string] | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  // Match quoted CSV pair: "name","uuid"
  const quoted = trimmed.match(/^"((?:[^"]|"")*)"\s*,\s*"((?:[^"]|"")*)"$/);
  if (quoted) {
    const name = quoted[1].replace(/""/g, '"').trim();
    const code = quoted[2].replace(/""/g, '"').trim();
    if (name && code) return [name, code];
  }

  // Fallback unquoted pair
  const commaIdx = trimmed.lastIndexOf(',');
  if (commaIdx <= 0) return null;
  const name = trimmed.slice(0, commaIdx).replace(/^"|"$/g, '').trim();
  const code = trimmed.slice(commaIdx + 1).replace(/^"|"$/g, '').trim();
  if (!name || !code) return null;
  return [name, code];
}

export function getFamilyDirectory(forceReload = false): FamilyCodeEntry[] {
  if (cachedDirectory && !forceReload) {
    return cachedDirectory;
  }

  const candidatePaths = [
    path.resolve(process.cwd(), 'public/assets/aistudio/dump_0209030d.txt'),
    path.resolve(process.cwd(), 'assets/aistudio/dump_0209030d.txt'),
  ];

  const filePath = candidatePaths.find((p) => fs.existsSync(p));
  if (!filePath) {
    cachedDirectory = [];
    return cachedDirectory;
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  const seenCodes = new Set<string>();
  const nameCounts = new Map<string, number>();
  const parsed: Array<{ name: string; family_code: string }> = [];

  for (const line of raw.split(/\r?\n/)) {
    const pair = parseCsvLine(line);
    if (!pair) continue;
    const [name, familyCode] = pair;
    const key = familyCode.toLowerCase();
    if (seenCodes.has(key)) continue;
    seenCodes.add(key);
    parsed.push({ name, family_code: familyCode });
    nameCounts.set(name.toLowerCase(), (nameCounts.get(name.toLowerCase()) ?? 0) + 1);
  }

  const runningNameIdx = new Map<string, number>();
  cachedDirectory = parsed.map((item) => {
    const low = item.name.toLowerCase();
    const totalSame = nameCounts.get(low) ?? 1;
    const idx = (runningNameIdx.get(low) ?? 0) + 1;
    runningNameIdx.set(low, idx);
    return {
      name: item.name,
      family_code: item.family_code,
      duplicate_index: totalSame > 1 ? idx : null,
      duplicate_total: totalSame,
    };
  });

  return cachedDirectory;
}

export function searchFamilyDirectory(query: string): FamilyCodeEntry[] {
  const all = getFamilyDirectory();
  const q = query.trim().toLowerCase();
  if (!q) return all;
  return all.filter(
    (entry) =>
      entry.name.toLowerCase().includes(q) || entry.family_code.toLowerCase().includes(q)
  );
}

export function findFamilyDirectoryEntry(familyCode: string): FamilyCodeEntry | null {
  const target = familyCode.trim().toLowerCase();
  if (!target) return null;
  return getFamilyDirectory().find((e) => e.family_code.toLowerCase() === target) ?? null;
}

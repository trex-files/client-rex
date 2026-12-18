#!/usr/bin/env node
// test-manifest-sign.mjs — pruebas de manifest-sign.mjs (sin red, clave temporal).
//   node tools/test-manifest-sign.mjs
// Cubre: firma/verificacion, alteracion, CRLF, texto despues de la firma, y que el
// PARSER VIEJO del launcher (port literal de ParseVersionTxt de master) lee lo mismo
// con y sin las lineas nuevas (compatibilidad con los launchers ya instalados).
// La verificacion C++ (ManifestVerify.cpp + Monocypher) se cruzo contra estos mismos
// manifests el 2026-12-16 (ver fase0/03-launcher.md).

import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { signManifestText, verifyManifestText, parseManifest } from './manifest-sign.mjs';

let fails = 0;
const check = (cond, name) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}`); if (!cond) fails++; };

// Port literal de ParseVersionTxt + ParsePatchValue (Updater.cpp en master, launcher viejo).
function oldParse(body) {
  const out = { latest: 0, full: null, patches: [] };
  let gotLatest = false; let gotFull = false;
  for (let line of body.split('\n')) {
    line = line.replace(/[\r \t]+$/, '');
    const start = line.search(/[^ \t]/);
    if (start < 0) continue;
    line = line.slice(start);
    if (line[0] === '#') continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).replace(/[ \t]+$/, '');
    const value = line.slice(eq + 1).replace(/^[ \t]+/, '');
    const pv = (v) => {
      const p1 = v.indexOf('|');
      if (p1 < 0) return null;
      const p2 = v.indexOf('|', p1 + 1);
      return { url: v.slice(0, p1), crc: parseInt(p2 < 0 ? v.slice(p1 + 1) : v.slice(p1 + 1, p2), 16) || 0,
        size: p2 < 0 ? 0 : (parseInt(v.slice(p2 + 1), 10) || 0) };
    };
    if (key === 'latest') { out.latest = parseInt(value, 10) || 0; gotLatest = true; }
    else if (key === 'full') { const e = pv(value); if (e) { out.full = e; gotFull = true; } }
    else if (key.length > 6 && key.startsWith('patch.')) {
      const v = parseInt(key.slice(6), 10) || 0;
      if (v > 0) { const e = pv(value); if (e) out.patches.push({ version: v, ...e }); }
    }
  }
  out.patches.sort((a, b) => a.version - b.version);
  return gotLatest && gotFull ? out : null;
}

const { privateKey } = generateKeyPairSync('ed25519');
const pub = createPublicKey(privateKey);
const other = createPublicKey(generateKeyPairSync('ed25519').privateKey);

const unsigned = [
  '# RexMU Launcher — manifest',
  '',
  'latest=45',
  'full=https://dl.rexmu.online/patches/FullPatch.zip|14db4285|220',
  'patch.44=https://dl.rexmu.online/patches/Patch44.zip|5d3d440e|5350956',
  'patch.45=https://dl.rexmu.online/patches/Patch45.zip|0badc0de|1234',
  '',
].join('\r\n');
const withHashes = unsigned +
  'sha256.full=' + 'a'.repeat(64) + '\n' +
  'sha256.45=' + 'b'.repeat(64) + '\n';
const signed = signManifestText(withHashes, privateKey);

check(verifyManifestText(signed, pub).ok, 'firma valida');
check(!verifyManifestText(signed, other).ok, 'otra clave -> invalida');
check(!verifyManifestText(signed.replace('latest=45', 'latest=46'), pub).ok, 'alterado -> invalida');
check(!verifyManifestText(signed.replace('b'.repeat(64), 'c'.repeat(64)), pub).ok, 'sha256 alterado -> invalida');
check(verifyManifestText(signed.replace(/\n/g, '\r\n'), pub).ok, 'CRLF -> sigue valida');
check(!verifyManifestText(signed + 'latest=99\n', pub).ok, 'linea despues de la firma -> rechazada');
check(!verifyManifestText(withHashes, pub).ok, 'sin firma -> rechazada');
check(verifyManifestText(signManifestText(signed, privateKey), pub).ok, 're-firmar es idempotente');

const a = oldParse(unsigned.replace(/\r/g, ''));
const b = oldParse(signed);
check(a && b && JSON.stringify(a) === JSON.stringify(b), 'parser VIEJO: mismo resultado con y sin sha256/signature');

const m = parseManifest(verifyManifestText(signed, pub).signedPart);
check(m.full.sha256 === 'a'.repeat(64) && m.patches.get(45).sha256 === 'b'.repeat(64) && !m.patches.get(44).sha256,
  'parser nuevo: huellas asociadas');

console.log(fails ? `FALLARON ${fails}` : 'TODO OK');
process.exit(fails ? 1 : 0);

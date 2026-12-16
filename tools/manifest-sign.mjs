#!/usr/bin/env node
// manifest-sign.mjs — firma Ed25519 + huellas SHA-256 del version.txt del launcher PC.
//
// Contrato con el launcher NUEVO (Source/8.Tools/Launcher/ManifestVerify.cpp, Updater.cpp):
//
//   latest=N
//   full=<url>|<crc32>|<size>
//   patch.K=<url>|<crc32>|<size>
//   sha256.full=<64 hex>             huella del zip del full
//   sha256.K=<64 hex>                huella del PatchK.zip
//   signature=ed25519:<128 hex>      SIEMPRE la ultima linea
//
//   mensaje firmado = "REXMU-PC-MANIFEST-V1\n" + (todo lo anterior a la linea
//   signature=, sin '\r'). Despues de la firma solo puede haber espacio en blanco.
//
// Compatibilidad con el launcher VIEJO (ParseVersionTxt de master): solo entiende
// las keys `latest`, `full` y las que empiezan con `patch.`; todo lo demas se ignora
// en silencio. Por eso las keys nuevas son `sha256.*` y `signature` (NO `patch.K.sha256`,
// que el parser viejo confundiria con un patch.K). Ver test-manifest-sign.mjs.
//
// La clave privada NUNCA va al repo. Se pasa por:
//   --key <ruta.pem>            o
//   REX_MANIFEST_KEY_FILE=<ruta.pem>
// (PEM PKCS#8 de Ed25519, la genera gen-manifest-key.mjs; vive en
// ~/Desktop/rex-project/secure/).
//
// CLI:
//   node manifest-sign.mjs sign   --in version.txt [--zips-dir <dir>] [--out <f>] [--key <pem>]
//        Agrega las sha256 que falten calculandolas de los zips de --zips-dir (busca por el
//        nombre de archivo de la URL; verifica que CRC y tamano coincidan con el manifest) y firma.
//        Sin --out, reescribe --in.
//   node manifest-sign.mjs verify --in version.txt (--pub <hex> | --pub-file <f> | --key <pem>)
//        Verifica firma y formato. Exit 0 = valido.

import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { readFileSync, writeFileSync, existsSync, createReadStream } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SIG_CONTEXT = 'REXMU-PC-MANIFEST-V1\n';
const SIG_PREFIX = 'signature=ed25519:';

// --- claves -------------------------------------------------------------------

export function loadPrivateKey(keyPath) {
  const p = keyPath || process.env.REX_MANIFEST_KEY_FILE;
  if (!p) return null;
  if (!existsSync(p)) throw new Error(`no existe la clave privada: ${p}`);
  const key = createPrivateKey(readFileSync(p));
  if (key.asymmetricKeyType !== 'ed25519') throw new Error(`la clave ${p} no es Ed25519`);
  return key;
}

// Clave publica a partir de 32 bytes crudos (hex), de una privada o de un PEM publico.
export function publicKeyFromHex(hex) {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('la clave publica debe ser 64 hex');
  const raw = Buffer.from(hex, 'hex');
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' });
}

export function rawPublicKeyHex(keyObj) {
  const pub = keyObj.type === 'private' ? createPublicKey(keyObj) : keyObj;
  const jwk = pub.export({ format: 'jwk' });
  return Buffer.from(jwk.x, 'base64url').toString('hex');
}

// --- formato ------------------------------------------------------------------

// Quita '\r' y cualquier linea signature= (re-firmar es idempotente). Garantiza '\n' final.
export function canonicalUnsigned(text) {
  let t = text.replace(/^﻿/, '').replace(/\r/g, '');
  t = t.split('\n').filter((l) => !l.startsWith('signature=')).join('\n');
  t = t.replace(/\n+$/, '') + '\n';
  return t;
}

export function signManifestText(text, privateKey) {
  const body = canonicalUnsigned(text);
  const sig = sign(null, Buffer.concat([Buffer.from(SIG_CONTEXT, 'utf8'), Buffer.from(body, 'utf8')]), privateKey);
  return body + SIG_PREFIX + sig.toString('hex') + '\n';
}

// Misma logica que ManifestVerify.cpp. Devuelve { ok, reason, signedPart }.
export function verifyManifestText(text, publicKey) {
  const canon = text.replace(/\r/g, '');
  let sigStart = -1;
  const p = canon.lastIndexOf('\nsignature=');
  if (p >= 0) sigStart = p + 1;
  else if (canon.startsWith('signature=')) sigStart = 0;
  if (sigStart < 0) return { ok: false, reason: 'sin firma' };
  const lineEnd = canon.indexOf('\n', sigStart);
  const sigLine = (lineEnd < 0 ? canon.slice(sigStart) : canon.slice(sigStart, lineEnd)).replace(/[ \t]+$/, '');
  if (lineEnd >= 0 && /[^ \t\n]/.test(canon.slice(lineEnd))) return { ok: false, reason: 'contenido despues de la firma' };
  if (!sigLine.startsWith(SIG_PREFIX)) return { ok: false, reason: 'algoritmo desconocido' };
  const hex = sigLine.slice(SIG_PREFIX.length);
  if (!/^[0-9a-fA-F]{128}$/.test(hex)) return { ok: false, reason: 'firma mal formada' };
  const signedPart = canon.slice(0, sigStart);
  const ok = verify(null, Buffer.concat([Buffer.from(SIG_CONTEXT, 'utf8'), Buffer.from(signedPart, 'utf8')]),
    publicKey, Buffer.from(hex, 'hex'));
  return ok ? { ok: true, signedPart } : { ok: false, reason: 'firma invalida' };
}

// Parser con las mismas reglas que Updater.cpp (nuevo). Devuelve
// { latest, full:{url,crc,size,sha256}, patches: Map<K,{url,crc,size,sha256}> }.
export function parseManifest(text) {
  const out = { latest: null, full: null, patches: new Map(), sha: new Map() };
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    const entry = () => {
      const [url, crc = '', size = ''] = value.split('|');
      return { url, crc: crc.toLowerCase(), size: Number(size || 0) };
    };
    if (key === 'latest') out.latest = parseInt(value, 10);
    else if (key === 'full') out.full = entry();
    else if (key.startsWith('sha256.')) out.sha.set(key.slice(7), value.toLowerCase());
    else if (key.startsWith('patch.')) {
      const k = parseInt(key.slice(6), 10);
      if (k > 0 && value.includes('|')) out.patches.set(k, entry());
    }
  }
  if (out.full) out.full.sha256 = out.sha.get('full') || null;
  for (const [k, e] of out.patches) e.sha256 = out.sha.get(String(k)) || null;
  return out;
}

// --- huellas ------------------------------------------------------------------

export async function hashFile(path) {
  const sha = createHash('sha256');
  let crc = 0;
  let size = 0;
  await new Promise((res, rej) => {
    createReadStream(path)
      .on('data', (chunk) => { sha.update(chunk); crc = crc32(chunk, crc); size += chunk.length; })
      .on('end', res).on('error', rej);
  });
  return { sha256: sha.digest('hex'), crc32: (crc >>> 0).toString(16).padStart(8, '0'), size };
}

// Agrega `sha256.<id>=` para cada entrada del manifest que no lo tenga, calculandolo
// del zip en zipsDir (nombre = basename de la URL). Verifica CRC y tamano contra el
// manifest antes de confiar en el archivo local. Devuelve { text, missing: [ids] }.
export async function addMissingHashes(text, zipsDir, log = console) {
  const m = parseManifest(text);
  const add = [];
  const missing = [];
  const entries = [];
  if (m.full) entries.push(['full', m.full]);
  for (const k of [...m.patches.keys()].sort((a, b) => a - b)) entries.push([String(k), m.patches.get(k)]);
  for (const [id, e] of entries) {
    if (e.sha256) continue;
    const local = zipsDir ? join(zipsDir, basename(new URL(e.url).pathname)) : null;
    if (!local || !existsSync(local)) { missing.push(id); continue; }
    const h = await hashFile(local);
    if ((e.crc && e.crc !== '0' && e.crc !== '00000000' && h.crc32 !== e.crc.padStart(8, '0')) ||
        (e.size && h.size !== e.size)) {
      throw new Error(`${local}: no coincide con el manifest (crc ${h.crc32} vs ${e.crc}, size ${h.size} vs ${e.size}). ` +
        `No se firma un zip que no es el publicado.`);
    }
    add.push(`sha256.${id}=${h.sha256}`);
    log.log(`manifest-sign: sha256.${id} <- ${basename(local)}`);
  }
  let body = canonicalUnsigned(text);
  if (add.length) body += add.join('\n') + '\n';
  return { text: body, missing };
}

// --- CLI ----------------------------------------------------------------------

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { args._.push(a); continue; }
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) { args[a.slice(2)] = true; continue; }
    args[a.slice(2)] = v; i++;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  const die = (msg) => { console.error(`manifest-sign: ERROR: ${msg}`); process.exit(1); };
  if (!args.in) die('falta --in <version.txt>');
  const text = readFileSync(args.in, 'utf8');

  if (cmd === 'sign') {
    const key = loadPrivateKey(args.key);
    if (!key) die('falta la clave privada: --key <pem> o REX_MANIFEST_KEY_FILE');
    const { text: withHashes, missing } = await addMissingHashes(text, args['zips-dir']);
    if (missing.includes('full')) die('el full no tiene sha256 y su zip no esta en --zips-dir: el launcher nuevo no podria instalar nada.');
    for (const id of missing) {
      console.warn(`manifest-sign: AVISO: patch.${id} sin sha256 (zip no encontrado): el launcher nuevo NO lo usa y cae al full.`);
    }
    const signed = signManifestText(withHashes, key);
    const check = verifyManifestText(signed, createPublicKey(key));
    if (!check.ok) die(`autoverificacion fallo: ${check.reason}`);
    const out = args.out || args.in;
    writeFileSync(out, signed);
    console.log(`manifest-sign: firmado ${out} (clave publica ${rawPublicKeyHex(key)})`);
    return;
  }

  if (cmd === 'verify') {
    let pub;
    if (args.pub) pub = publicKeyFromHex(args.pub);
    else if (args['pub-file']) pub = publicKeyFromHex(readFileSync(args['pub-file'], 'utf8').trim());
    else if (args.key || process.env.REX_MANIFEST_KEY_FILE) pub = createPublicKey(loadPrivateKey(args.key));
    else die('falta --pub <hex>, --pub-file <f> o --key <pem>');
    const r = verifyManifestText(text, pub);
    if (!r.ok) die(`NO valido: ${r.reason}`);
    const m = parseManifest(r.signedPart);
    if (!m.latest || !m.full) die('firma valida pero faltan latest/full');
    if (!m.full.sha256) die('firma valida pero falta sha256.full');
    const noSha = [...m.patches.entries()].filter(([, e]) => !e.sha256).map(([k]) => k);
    console.log(`manifest-sign: OK latest=${m.latest} patches=${m.patches.size}` +
      (noSha.length ? ` (sin sha256, el launcher nuevo los ignora: ${noSha.join(',')})` : ''));
    return;
  }

  die('uso: manifest-sign.mjs sign|verify --in <version.txt> ...');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(`manifest-sign: ERROR: ${e.message}`); process.exit(1); });
}

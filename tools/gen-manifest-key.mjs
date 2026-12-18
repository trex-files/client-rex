#!/usr/bin/env node
// gen-manifest-key.mjs — genera el par de claves Ed25519 que firma el version.txt del launcher PC.
//
// Lo corre Fer UNA vez:
//   node tools/gen-manifest-key.mjs --out ~/Desktop/rex-project/secure \
//        [--header <mu-sourcecode>/Source/8.Tools/Launcher/ManifestKey.h]
//
// Escribe:
//   <out>/rex-pc-manifest-ed25519.pem      PRIVADA (PKCS#8, permisos 600). NUNCA al repo.
//   <out>/rex-pc-manifest-ed25519.pub.hex  publica, 64 hex (se puede compartir/commitear)
// y, con --header, reescribe ManifestKey.h del launcher con la clave publica embebida.
//
// No pisa una clave existente (rotarla deja a TODOS los launchers firmados sin updates
// hasta que reinstalen): para eso hay que borrar el .pem a mano a conciencia.
// Hacer backup del .pem fuera de la PC (ej. gestor de contrasenas / pendrive cifrado):
// si se pierde, no se puede publicar ningun parche para los launchers nuevos.

import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync, existsSync, mkdirSync, chmodSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { rawPublicKeyHex } from './manifest-sign.mjs';

function die(msg) { console.error(`gen-manifest-key: ERROR: ${msg}`); process.exit(1); }

const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const outDir = opt('out');
const header = opt('header');
if (!outDir) die('falta --out <carpeta segura> (ej. ~/Desktop/rex-project/secure)');

const privPath = join(resolve(outDir), 'rex-pc-manifest-ed25519.pem');
const pubPath = join(resolve(outDir), 'rex-pc-manifest-ed25519.pub.hex');
if (existsSync(privPath)) die(`ya existe ${privPath}; no se pisa una clave en uso.`);

mkdirSync(resolve(outDir), { recursive: true, mode: 0o700 });
const { privateKey } = generateKeyPairSync('ed25519');
writeFileSync(privPath, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
chmodSync(privPath, 0o600);
const pubHex = rawPublicKeyHex(privateKey);
writeFileSync(pubPath, pubHex + '\n');
const keyId = `ed25519-${pubHex.slice(0, 16)}-${new Date().toISOString().slice(0, 10)}`;

console.log(`privada : ${privPath} (600, NO commitear, hacer backup fuera de la PC)`);
console.log(`publica : ${pubPath}`);
console.log(`pub hex : ${pubHex}`);
console.log(`key id  : ${keyId}`);

if (header) {
  if (!existsSync(header)) die(`no existe ${header}`);
  const bytes = Buffer.from(pubHex, 'hex');
  const rows = [];
  for (let i = 0; i < 32; i += 8) {
    rows.push('\t' + [...bytes.subarray(i, i + 8)].map((b) => `0x${b.toString(16).padStart(2, '0')}`).join(', ') + ',');
  }
  let src = readFileSync(header, 'utf8');
  src = src.replace(/#define REX_MANIFEST_KEY_ID "[^"]*"/, `#define REX_MANIFEST_KEY_ID "${keyId}"`);
  src = src.replace(/static const unsigned char kManifestPublicKey\[32\] = \{[\s\S]*?\};/,
    `static const unsigned char kManifestPublicKey[32] = {\n${rows.join('\n')}\n};`);
  writeFileSync(header, src);
  console.log(`header  : ${header} actualizado (commitearlo: la clave PUBLICA si va al repo)`);
}

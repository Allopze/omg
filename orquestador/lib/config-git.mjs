// Lectura de la configuración de git sin ejecutar git: sirve cuando la configuración puede estar comprometida
// (un filtro o un textconv plantado se ejecutaría con tus permisos en cuanto corriera git add o git status).
//
// El parser es deliberadamente simple: alcanza para nombrar las claves que cambiaron y para encontrar las que
// hacen que git ejecute programas. La detección de cambios de integridad no depende de él (compara el texto).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Valor de una línea de configuración: comillas, escapes, comentarios al final y continuación con "\". */
function leerValor(resto, siguientes) {
  let valor = '';
  let comillas = false;
  let pendienteEspacio = '';
  let texto = resto;
  for (;;) {
    let i = 0;
    let continua = false;
    for (; i < texto.length; i++) {
      const c = texto[i];
      if (c === '\\') {
        if (i === texto.length - 1) {
          continua = true;
          break;
        }
        const s = texto[++i];
        valor += pendienteEspacio + ({ n: '\n', t: '\t', b: '\b' }[s] ?? s);
        pendienteEspacio = '';
      } else if (c === '"') {
        valor += pendienteEspacio;
        pendienteEspacio = '';
        comillas = !comillas;
      } else if (!comillas && (c === '#' || c === ';')) {
        break;
      } else if (!comillas && (c === ' ' || c === '\t')) {
        if (valor) pendienteEspacio += ' '; // git convierte cada espacio o tab en un espacio
      } else {
        valor += pendienteEspacio + c;
        pendienteEspacio = '';
      }
    }
    if (!continua || !siguientes.length) break;
    texto = siguientes.shift();
  }
  return valor;
}

/**
 * Entradas de un archivo de configuración de git, en orden: { clave, valor }. La clave va como la entiende git:
 * sección y nombre en minúsculas, subsección tal cual (`branch.Main.remote`). Una clave sin "=" vale null (true).
 */
export function parsearConfigGit(texto) {
  const lineas = String(texto ?? '').replace(/^﻿/, '').replace(/\r\n/g, '\n').split('\n');
  const entradas = [];
  let seccion = null;
  while (lineas.length) {
    let linea = lineas.shift();
    const cab = linea.match(/^\s*\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\](.*)$/);
    if (cab) {
      const nombre = cab[1].toLowerCase();
      seccion = cab[2] !== undefined ? `${nombre}.${cab[2].replace(/\\(.)/g, '$1')}` : nombre;
      linea = cab[3];
    }
    const kv = linea.match(/^\s*([A-Za-z][A-Za-z0-9-]*)\s*(=\s*(.*))?$/);
    if (!kv || seccion === null) continue;
    const valor = kv[2] === undefined ? null : leerValor(kv[3] ?? '', lineas);
    entradas.push({ clave: `${seccion}.${kv[1].toLowerCase()}`, valor });
  }
  return entradas;
}

export function leerConfigGit(ruta) {
  try {
    return parsearConfigGit(fs.readFileSync(ruta, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Nombres de las claves que aparecieron, cambiaron de valor o desaparecieron entre dos lecturas. Solo nombres:
 * los valores pueden traer credenciales (una URL con token, un http.extraHeader).
 */
export function diferenciaClaves(antes, despues) {
  const agrupar = (entradas) => {
    const m = new Map();
    for (const e of entradas ?? []) m.set(e.clave, [...(m.get(e.clave) ?? []), e.valor]);
    return m;
  };
  const a = agrupar(antes);
  const d = agrupar(despues);
  const cambios = [];
  for (const [clave, valores] of d) {
    if (!a.has(clave)) cambios.push(`+${clave}`);
    else if (JSON.stringify(a.get(clave)) !== JSON.stringify(valores)) cambios.push(`~${clave}`);
  }
  for (const clave of a.keys()) if (!d.has(clave)) cambios.push(`-${clave}`);
  return cambios;
}

// Claves con las que git ejecuta un programa (o carga otra configuración) en operaciones locales comunes:
// add, status, diff, commit, checkout, merge, fetch. Lista heurística: `orq aceptar` no depende de ella para
// commitear sin ejecutar nada; sirve para que no quede plantado algo que correría en tu próximo git.
const CLAVES_QUE_EJECUTAN = [
  /^filter\..+\.(clean|smudge|process)$/,
  /^diff\..+\.(textconv|command)$/, /^diff\.external$/,
  /^merge\..+\.driver$/,
  /^core\.(fsmonitor|hookspath|sshcommand|gitproxy|pager|editor|askpass|alternaterefscommand|worktree)$/,
  /^sequence\.editor$/, /^interactive\.difffilter$/,
  /^hook\./, /^gpg\./, /^credential\.(.+\.)?helper$/,
  /^include\.path$/, /^includeif\..+\.path$/,
  /^uploadpack\.packobjectshook$/, /^remote\..+\.(uploadpack|receivepack)$/,
  /^(difftool|mergetool|man|browser)\..+\.(cmd|path)$/,
  /^protocol\.(.+\.)?allow$/, /^pager\./,
];

export function claveEjecuta({ clave, valor }) {
  const c = clave.toLowerCase();
  if (/^alias\./.test(c)) return typeof valor === 'string' && valor.trim().startsWith('!');
  if (/^submodule\..+\.update$/.test(c)) return typeof valor === 'string' && valor.trim().startsWith('!');
  return CLAVES_QUE_EJECUTAN.some((re) => re.test(c));
}

const expandir = (p, base) => {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return path.resolve(base, p);
};

/**
 * Claves que ejecutan programas en la configuración del repo: la común (.git/config), la del worktree
 * (config.worktree) y los archivos que incluyen (include.path e includeIf.*.path, sin evaluar la condición).
 * Devuelve [{ archivo, clave, valor }]. No incluye ~/.gitconfig: ahí suelen estar tus helpers y git-lfs.
 */
export function ejecutablesConfigRepo(comun, gitdirWorktree = null) {
  const encontradas = [];
  const vistos = new Set();
  const recorrer = (archivo, profundidad) => {
    const real = path.resolve(archivo);
    if (vistos.has(real) || profundidad > 5) return;
    vistos.add(real);
    const entradas = leerConfigGit(real);
    if (!entradas) return;
    for (const e of entradas) {
      if (!claveEjecuta(e)) continue;
      encontradas.push({ archivo: real, clave: e.clave, valor: e.valor });
      if ((e.clave === 'include.path' || /^includeif\..+\.path$/i.test(e.clave)) && typeof e.valor === 'string') {
        recorrer(expandir(e.valor, path.dirname(real)), profundidad + 1);
      }
    }
  };
  recorrer(path.join(comun, 'config'), 0);
  if (gitdirWorktree) recorrer(path.join(gitdirWorktree, 'config.worktree'), 0);
  return encontradas;
}

/** Hooks instalados (sin los .sample que crea git init) en una carpeta de hooks. */
export function hooksInstalados(dir) {
  try {
    return fs.readdirSync(dir).filter((n) => !n.endsWith('.sample')).sort();
  } catch {
    return [];
  }
}

/** Línea base de lo que ejecuta programas en el repo: se guarda al crear el worktree y la compara `orq aceptar`. */
export function lineaBaseEjecutable(comun, gitdirWorktree = null) {
  return {
    claves: ejecutablesConfigRepo(comun, gitdirWorktree).map((e) => `${e.clave}=${e.valor ?? ''}`).sort(),
    hooks: hooksInstalados(path.join(comun, 'hooks')),
  };
}

/** Carpeta de git del worktree según su archivo .git ("gitdir: ..."), sin ejecutar git; null si no es válido. */
export function gitdirDeWorktree(rutaWorktree) {
  try {
    const texto = fs.readFileSync(path.join(rutaWorktree, '.git'), 'utf8');
    const m = texto.match(/^gitdir:\s*(.+?)\s*$/m);
    return m ? path.resolve(rutaWorktree, m[1]) : null;
  } catch {
    return null;
  }
}

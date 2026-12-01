// Instantánea del worktree sin git: rutas con tamaño, fecha y modo. Sirve para listar lo que cambió un intento
// cuando orq no pudo commitear (p. ej. cambió la configuración de git y no debe volver a ejecutar git status).

import fs from 'node:fs';
import path from 'node:path';

// No se recorren: el .git de cualquier nivel (un repo anidado se lista como carpeta) y carpetas de dependencias
// o cachés que git suele ignorar y que pueden tener cientos de miles de archivos.
const NO_RECORRER = new Set([
  '.git', 'node_modules', '.venv', 'venv', '__pycache__', '.next', '.nuxt', '.turbo', '.cache', '.gradle', 'Pods', 'DerivedData',
]);

/** Map de ruta relativa → firma. Las carpetas no recorridas aparecen como "<ruta>/" con su propia firma. */
export function instantaneaArbol(dir) {
  const firmas = new Map();
  const recorrer = (rel) => {
    let nombres;
    try {
      nombres = fs.readdirSync(path.join(dir, rel));
    } catch {
      return;
    }
    for (const nombre of nombres) {
      const r = rel ? path.join(rel, nombre) : nombre;
      let info;
      try {
        info = fs.lstatSync(path.join(dir, r));
      } catch {
        continue;
      }
      if (nombre === '.git' && !info.isDirectory()) continue; // el .git de un worktree (lo vigila integridad)
      if (info.isDirectory()) {
        if (NO_RECORRER.has(nombre)) firmas.set(`${r}/`, 'carpeta');
        else recorrer(r);
      } else if (info.isSymbolicLink()) {
        let destino = '';
        try { destino = fs.readlinkSync(path.join(dir, r)); } catch { /* ignorar */ }
        firmas.set(r, `enlace:${destino}`);
      } else {
        firmas.set(r, `${info.size}:${info.mtimeMs}:${info.mode & 0o111 ? 'x' : '-'}`);
      }
    }
  };
  recorrer('');
  return firmas;
}

/** Rutas que aparecieron, cambiaron o desaparecieron entre dos instantáneas, ordenadas. */
export function diferenciaInstantaneas(antes, despues, { excluir = [] } = {}) {
  const fuera = (r) => excluir.some((e) => r === e || r.startsWith(e.endsWith('/') ? e : `${e}/`));
  const cambios = new Set();
  for (const [r, firma] of despues) if (antes.get(r) !== firma) cambios.add(r);
  for (const r of antes.keys()) if (!despues.has(r)) cambios.add(r);
  return [...cambios].filter((r) => !fuera(r)).sort();
}

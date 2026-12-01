// orq aceptar <tarea> [--confiar-config] [--nota TEXTO]
//
// Commitea en la rama de la tarea los cambios que quedaron sin commit en su worktree: típicamente un intento
// que terminó con código 5 (integridad) y que el usuario revisó y confirmó como falso positivo.
//
// Antes de commitear, sin ejecutar git sobre lo que pudo tocar el agente:
//   - el .git del worktree sigue apuntando a su carpeta en .git/worktrees y el worktree sigue en su rama;
//   - la configuración de git que ejecuta programas (filtros, textconv, hooks, fsmonitor, sshCommand, include…)
//     y los hooks instalados son los mismos que al crear el worktree; si no, se niega salvo --confiar-config.
// El commit se arma con plumbing (hash-object --no-filters, un índice temporal, write-tree, commit-tree y
// update-ref): no corre hooks ni filtros, aunque la configuración los tuviera.
//
// Códigos: 0 commiteado (o no había nada) · 1 no se pudo (p. ej. archivos con filtro) · 2 uso · 5 integridad.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseArgs } from 'node:util';
import {
  ErrorOrquestador, SALIDA, archivosFueraDeRutas, archivosDeConfiguracion,
} from '../lib/registro.mjs';
import { registroEfectivo, rutasLogs } from '../lib/config.mjs';
import { git, raizRepo, leerJsonl, agregarLinea, nuevoId, archivosDelDiff } from '../lib/util.mjs';
import { buscarTarea } from '../lib/tareas.mjs';
import { worktreeDeTarea, adquirirLock, liberarLock, guardarMeta } from '../lib/worktree-tarea.mjs';
import { gitdirDeWorktree, lineaBaseEjecutable, ejecutablesConfigRepo } from '../lib/config-git.mjs';

export const AYUDA = [
  'Uso: orq aceptar <tarea> [--confiar-config] [--nota TEXTO]',
  '',
  'Commitea en la rama de la tarea lo que quedó sin commit en su worktree (p. ej. un intento que terminó',
  'con código 5 y que el usuario confirmó como falso positivo). Úsalo solo con esa confirmación.',
  '',
  'Antes de commitear comprueba, sin ejecutar git sobre lo que tocó el agente, que el worktree sigue',
  'apuntando a su repo y a su rama, y que la configuración de git que ejecuta programas (filtros, textconv,',
  'hooks, fsmonitor, sshCommand, include...) es la misma que al crear el worktree. El commit no corre hooks',
  'ni filtros.',
  '',
  'Opciones:',
  '  --confiar-config   Commitea aunque esa configuración haya cambiado (después de revisarla con el usuario);',
  '                     pasa a ser la nueva línea base de la tarea.',
  '  --nota TEXTO       Se agrega al mensaje del commit y al log.',
  '  -h, --help         Muestra esta ayuda.',
  '',
  'Códigos de salida: 0 commiteado (o nada que commitear) · 1 no se pudo · 2 uso · 5 integridad',
  '',
].join('\n');

const resumirLista = (xs, n = 8) => (xs.length > n ? `${xs.slice(0, n).join(', ')} y ${xs.length - n} más` : xs.join(', '));

function leer(ruta) {
  try {
    return fs.readFileSync(ruta, 'utf8');
  } catch {
    return null;
  }
}

function real(ruta) {
  try {
    return fs.realpathSync(ruta);
  } catch {
    return path.resolve(ruta);
  }
}

/** Id de objeto de un blob como lo calcula git (sha1 o sha256 según el repo). */
function idBlob(contenido, formato) {
  return crypto.createHash(formato === 'sha256' ? 'sha256' : 'sha1')
    .update(`blob ${contenido.length}\0`).update(contenido).digest('hex');
}

/** El worktree sigue siendo el de la tarea: su .git apunta a .git/worktrees/<x> del repo y está en su rama. */
function verificarWorktree(wt, comun) {
  const problemas = [];
  const gitdir = gitdirDeWorktree(wt.ruta);
  if (!gitdir || real(path.dirname(gitdir)) !== real(path.join(comun, 'worktrees'))) {
    problemas.push(`El archivo .git del worktree no apunta a ${path.join(comun, 'worktrees')} (apunta a ${gitdir ?? 'nada legible'}).`);
    return { gitdir: null, problemas };
  }
  const commondir = leer(path.join(gitdir, 'commondir'))?.trim();
  if (!commondir || real(path.resolve(gitdir, commondir)) !== real(comun)) {
    problemas.push(`${path.join(gitdir, 'commondir')} no apunta al repo (${commondir ?? 'ilegible'}).`);
  }
  const head = leer(path.join(gitdir, 'HEAD'))?.trim();
  if (head !== `ref: refs/heads/${wt.rama}`) {
    problemas.push(`El worktree no está en su rama ${wt.rama} (HEAD: ${head ?? 'ilegible'}).`);
  }
  return { gitdir, problemas };
}

/** Lo que cambió el worktree respecto de `head`, leído del sistema de archivos (git no lee contenido). */
function cambiosDelWorktree(wt, raiz, head) {
  const formato = git(['rev-parse', '--show-object-format'], raiz, { permitirFallo: true }) || 'sha1';
  const modoArchivo = git(['config', '--bool', 'core.fileMode'], raiz, { permitirFallo: true }) !== 'false';
  const enHead = new Map();
  for (const linea of git(['ls-tree', '-r', '-z', '--full-tree', head], raiz, { crudo: true }).split('\0').filter(Boolean)) {
    const tab = linea.indexOf('\t');
    const [modo, , id] = linea.slice(0, tab).split(' ');
    enHead.set(linea.slice(tab + 1), { modo, id });
  }
  // Sin seguimiento (respetando .gitignore) y lo que el agente haya dejado en el índice con git add.
  const sinSeguimiento = git(['ls-files', '-z', '--others', '--exclude-standard'], wt.ruta, { crudo: true }).split('\0').filter(Boolean);
  const enIndice = git(['ls-files', '-z', '--cached'], wt.ruta, { crudo: true }).split('\0').filter(Boolean);
  const anidados = sinSeguimiento.filter((r) => r.endsWith('/'));
  const excluido = (r) => (wt.excluir ?? []).some((e) => {
    const base = e.replace(/\/$/, '');
    return r === base || r.startsWith(`${base}/`);
  });

  const candidatos = new Set([...enHead.keys(), ...sinSeguimiento.filter((r) => !r.endsWith('/')), ...enIndice]);
  const cambios = [];
  for (const ruta of [...candidatos].sort()) {
    if (excluido(ruta)) continue;
    const h = enHead.get(ruta);
    if (h?.modo === '160000') continue; // submódulo: no se toca
    const abs = path.join(wt.ruta, ruta);
    let info = null;
    try {
      info = fs.lstatSync(abs);
    } catch { /* borrado */ }
    if (!info || info.isDirectory()) {
      if (h) cambios.push({ ruta, borrar: true });
      continue;
    }
    let contenido;
    let modo;
    if (info.isSymbolicLink()) {
      contenido = Buffer.from(fs.readlinkSync(abs));
      modo = '120000';
    } else if (info.isFile()) {
      contenido = fs.readFileSync(abs);
      const ejecutable = modoArchivo ? Boolean(info.mode & 0o111) : h?.modo === '100755';
      modo = ejecutable ? '100755' : '100644';
    } else continue; // sockets, fifos
    const id = idBlob(contenido, formato);
    if (h && h.id === id && h.modo === modo) continue;
    cambios.push({ ruta, modo, id, contenido });
  }
  return { cambios, anidados, formato };
}

/** Rutas con atributo `filter` (git-lfs y similares): commitearlas sin el filtro dejaría el contenido crudo. */
function conFiltro(cwd, rutas) {
  if (!rutas.length) return [];
  const salida = git(['check-attr', '-z', '--stdin', 'filter'], cwd, { crudo: true, entrada: `${rutas.join('\0')}\0` });
  const partes = salida.split('\0');
  const encontradas = [];
  for (let i = 0; i + 2 < partes.length; i += 3) {
    if (!['unspecified', 'unset'].includes(partes[i + 2])) encontradas.push(partes[i]);
  }
  return encontradas;
}

export async function ejecutar(argv = []) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'confiar-config': { type: 'boolean', default: false },
      nota: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    process.stdout.write(AYUDA);
    return SALIDA.OK;
  }
  if (positionals.length !== 1) throw new ErrorOrquestador('Uso: orq aceptar <tarea> [--confiar-config] [--nota TEXTO]');

  const raiz = raizRepo();
  const logs = rutasLogs();
  const { registro } = registroEfectivo(raiz);
  const previa = buscarTarea(leerJsonl(logs.jsonl), raiz, positionals[0]);
  if (!previa) throw new ErrorOrquestador(`No hay una tarea "${positionals[0]}" en este repo. orq estado lista las tareas abiertas.`);
  if (!previa.intentos.some((e) => e.worktree)) {
    throw new ErrorOrquestador(`La tarea ${previa.tarea} es de un rol de solo lectura: no tiene worktree que commitear.`);
  }

  const lock = adquirirLock(logs, previa.tarea);
  try {
    const wt = worktreeDeTarea(raiz, logs, previa);
    const comun = path.resolve(raiz, git(['rev-parse', '--git-common-dir'], raiz));
    const lineas = [`worktree: ${wt.ruta} (rama ${wt.rama})`];

    // 1. El worktree sigue siendo el de la tarea (esto no se puede saltar con --confiar-config).
    const { gitdir, problemas } = verificarWorktree(wt, comun);
    if (problemas.length) {
      lineas.push(`⚠ INTEGRIDAD: no se commiteó nada; revisa el worktree con el usuario.\n  - ${problemas.join('\n  - ')}`);
      process.stdout.write(`${lineas.join('\n')}\n`);
      return SALIDA.INTEGRIDAD;
    }

    // 2. Configuración de git que ejecuta programas y hooks: los mismos que al crear el worktree.
    const actual = lineaBaseEjecutable(comun, gitdir);
    const base = wt.configEjecutable;
    const nuevas = actual.claves.filter((c) => !base?.claves?.includes(c));
    const hooksNuevos = actual.hooks.filter((h) => !base?.hooks?.includes(h));
    if (nuevas.length || hooksNuevos.length) {
      const detalle = [
        ...ejecutablesConfigRepo(comun, gitdir)
          .filter((e) => nuevas.includes(`${e.clave}=${e.valor ?? ''}`))
          .map((e) => `${e.clave} = ${String(e.valor ?? '').slice(0, 160)}  (${e.archivo})`),
        ...hooksNuevos.map((h) => `hook ${path.join(comun, 'hooks', h)}`),
      ];
      const motivo = base
        ? 'Apareció o cambió configuración de git que ejecuta programas desde que se creó el worktree:'
        : 'La tarea no tiene línea base (su worktree es de una versión anterior de orq). Esta configuración de git ejecuta programas:';
      if (!values['confiar-config']) {
        lineas.push(
          `⚠ INTEGRIDAD: no se commiteó nada. ${motivo}\n  - ${detalle.join('\n  - ')}\n` +
            'Revísalo con el usuario. Si es suyo (p. ej. git-lfs o husky), repite con --confiar-config; si no, quítalo antes de usar git en este repo.',
        );
        process.stdout.write(`${lineas.join('\n')}\n`);
        return SALIDA.INTEGRIDAD;
      }
      lineas.push(`aviso: --confiar-config: se acepta esta configuración de git y queda como línea base:\n  - ${detalle.join('\n  - ')}`);
    }

    // 3. Cambios del worktree respecto de la punta de la rama, sin filtros.
    const head = git(['rev-parse', '--verify', `refs/heads/${wt.rama}^{commit}`], raiz);
    const { cambios, anidados, formato } = cambiosDelWorktree(wt, raiz, head);
    const alertas = [];
    if (anidados.length) alertas.push(`Hay repos git anidados en el worktree (${resumirLista(anidados)}): no se commitean.`);
    if (!cambios.length) {
      lineas.push('No hay cambios sin commit en el worktree: no se hizo commit.');
      if (alertas.length) lineas.push(`alertas:\n  - ${alertas.join('\n  - ')}`);
      process.stdout.write(`${lineas.join('\n')}\n`);
      return SALIDA.OK;
    }
    const filtrados = conFiltro(wt.ruta, cambios.filter((c) => !c.borrar).map((c) => c.ruta));
    if (filtrados.length) {
      throw new ErrorOrquestador(
        `Estos archivos tienen un filtro de git (p. ej. git-lfs) y orq aceptar no ejecuta filtros: ${resumirLista(filtrados)}.\n` +
          'No se commiteó nada. Revisa la configuración de git con el usuario y commitéalos a mano.',
        1,
      );
    }

    // 4. Commit con plumbing en un índice temporal: nada ejecuta hooks ni filtros.
    const ultima = previa.ultima;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orq-aceptar-'));
    let commit;
    try {
      const env = { GIT_INDEX_FILE: path.join(tmp, 'index') };
      for (const c of cambios) {
        if (c.borrar) continue;
        const id = git(['hash-object', '-w', '--no-filters', '--stdin'], raiz, { entrada: c.contenido });
        if (id !== c.id) throw new ErrorOrquestador(`git calculó otro id para ${c.ruta} (${id} y no ${c.id}): no se commiteó nada.`, 1);
      }
      git(['read-tree', head], raiz, { env });
      const cero = '0'.repeat(formato === 'sha256' ? 64 : 40);
      const info = cambios.map((c) => (c.borrar ? `0 ${cero}\t${c.ruta}` : `${c.modo} ${c.id}\t${c.ruta}`)).join('\0');
      git(['update-index', '-z', '--index-info'], raiz, { env, entrada: `${info}\0` });
      const arbol = git(['write-tree'], raiz, { env });
      const mensaje = `aceptar(${ultima.rol}): intento ${ultima.intento ?? '?'} [${ultima.id}]${values.nota ? `\n\n${values.nota}` : ''}`;
      commit = git([
        '-c', `user.name=orquestador (${ultima.modelo ?? 'orq'})`, '-c', 'user.email=orquestador@local',
        'commit-tree', arbol, '-p', head, '-m', mensaje,
      ], raiz);
      git(['update-ref', '-m', 'orq aceptar', `refs/heads/${wt.rama}`, commit, head], raiz);
      // El índice del worktree pasa a ser el del nuevo commit; sus archivos no se tocan.
      git(['read-tree', commit], wt.ruta);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    // La configuración aceptada (o la primera que se mira) pasa a ser la línea base.
    if (values['confiar-config'] || !base) {
      wt.configEjecutable = actual;
      guardarMeta(logs, previa.tarea, wt, raiz);
    }

    // 5. Las mismas alertas que delegar después de commitear.
    const r = registro.roles[previa.rol] ?? {};
    const archivos = archivosDelDiff([head, commit], raiz);
    const acumulados = archivosDelDiff([`${wt.base}..${wt.rama}`], raiz);
    if (r.max_archivos && acumulados.length > r.max_archivos) {
      alertas.push(`La rama modifica ${acumulados.length} archivos; el límite del rol es ${r.max_archivos}.`);
    }
    const fuera = archivosFueraDeRutas(acumulados, r.rutas_permitidas);
    if (fuera.length) alertas.push(`Archivos fuera de ${r.rutas_permitidas.join(', ')}: ${fuera.join(', ')}.`);
    const config = archivosDeConfiguracion(archivos);
    if (config.length) alertas.push(`El commit toca configuración de agentes, CI o git (${config.join(', ')}): revísala con cuidado antes de integrar.`);

    agregarLinea(logs.jsonl, {
      tipo: 'aceptacion', id: nuevoId('aceptar'), tarea: previa.tarea, intento_id: ultima.id, fecha: new Date().toISOString(),
      repo: path.basename(raiz), raiz, rama: wt.rama, commit, archivos, alertas,
      confiar_config: values['confiar-config'], nota: values.nota ?? null,
    });

    lineas.push(
      `✔ commit ${commit.slice(0, 12)} en ${wt.rama} (sin hooks ni filtros): ${archivos.length} archivo(s) del intento ${ultima.id}`,
      `archivos: ${archivos.join(', ')}`,
    );
    if (alertas.length) lineas.push(`alertas:\n  - ${alertas.join('\n  - ')}`);
    lineas.push(
      `revisar: git diff ${wt.base.slice(0, 12)}...${wt.rama}`,
      `probar en el sandbox: orq validar ${previa.tarea} [-- comando]`,
      `registrar revisión: orq revision ${ultima.id} aprobado|ajustado|corregido [--nota "..."]`,
    );
    process.stdout.write(`${lineas.join('\n')}\n`);
    return SALIDA.OK;
  } finally {
    liberarLock(lock);
  }
}
